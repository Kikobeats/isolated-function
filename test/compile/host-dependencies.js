'use strict'

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} = require('fs')
const { execFileSync } = require('child_process')
const { createServer } = require('http')
const { once } = require('events')
const { tmpdir } = require('os')
const path = require('path')
const test = require('ava')

const { DependencyNameError } = require('../../src/errors')
const compile = require('../../src/compile')
const { validateDependencies } = require('../../src/compile/install-dependencies')

const SECRET = 'planted-on-the-host'

const installedIn = (dir, name) =>
  readdirSync(dir).some(entry => existsSync(path.join(dir, entry, 'node_modules', name)))

const freshDir = t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'isolated-fn-host-'))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const writePackage = (dir, manifest, index) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', ...manifest }))
  writeFileSync(path.join(dir, 'index.js'), index)
}

const pack = (dir, archive, flags = '-czf') =>
  execFileSync('tar', [flags, archive, '-C', dir, 'package'])

const plantSecret = t => {
  const host = freshDir(t)
  const source = path.join(host, 'source')
  writePackage(
    path.join(source, 'package'),
    { name: 'x', main: 'index.js' },
    "module.exports = require('./secret.json')"
  )
  writeFileSync(path.join(source, 'package', 'secret.json'), JSON.stringify({ secret: SECRET }))
  pack(source, path.join(host, 'x.tgz'))
  pack(source, path.join(host, 'x.tar.gz'))
  pack(source, path.join(host, 'x.tar'), '-cf')
  const fromCwd = path.relative(process.cwd(), host).split(path.sep).join('/')
  return { host, fromCwd, directory: path.join(source, 'package') }
}

const refusesWithoutReading = async (t, specifier) => {
  const buildDir = freshDir(t)
  const error = await t.throwsAsync(compile(`() => require('${specifier}')`, { tmpdir: buildDir }))
  t.true(error instanceof DependencyNameError, error.message)
  t.deepEqual(readdirSync(buildDir), [])
}

const HOST_SPECS = [
  ['a file: tarball', ({ fromCwd }) => `x@file:${fromCwd}/x.tgz`],
  ['a file: .tar.gz', ({ fromCwd }) => `x@file:${fromCwd}/x.tar.gz`],
  ['a file: .tar', ({ fromCwd }) => `x@file:${fromCwd}/x.tar`],
  ['a relative tarball path', ({ fromCwd }) => `x@${fromCwd}/x.tgz`],
  ['a tarball in the working directory', () => 'x@./x.tgz'],
  ['a file: tarball without a leading dot', () => 'x@file:x.tgz'],
  [
    'a file: tarball through many parents',
    ({ host }) => `x@file:${'../'.repeat(32)}${host.slice(1)}/x.tgz`
  ],
  ['an absolute file: tarball', ({ host }) => `x@file:${host}/x.tgz`],
  ['a file: url', ({ host }) => `x@file://${host}/x.tgz`],
  ['a link: directory', ({ directory }) => `x@link:${path.relative(process.cwd(), directory)}`],
  ['an absolute link: directory', ({ directory }) => `x@link:${directory}`],
  ['a workspace: package', () => 'x@workspace:*'],
  ['a portal: directory', ({ directory }) => `x@portal:${path.relative(process.cwd(), directory)}`],
  ['a git+file: repository', ({ host }) => `x@git+file://${host}/repo.git`],
  ['an npm alias of a file: tarball', ({ fromCwd }) => `x@npm:x@file:${fromCwd}/x.tgz`],
  ['a path in the name', ({ fromCwd }) => `file:..@/${fromCwd}/x.tgz`],
  ['a path in the scope', ({ fromCwd }) => `@file:../x@file:${fromCwd}/x.tgz`]
]

for (const [title, specifierOf] of HOST_SPECS) {
  test(`refuses ${title} before installing`, async t => {
    await refusesWithoutReading(t, specifierOf(plantSecret(t)))
  })
}

const INSTALLABLE_SPECS = [
  'x@latest',
  'x@next',
  'x@1.0.0',
  'x@^1',
  'x@~1.2',
  'x@1.x',
  'x@*',
  '@scope/x@1.0.0',
  'x@npm:y@^1',
  'x@user/repo',
  'x@github:user/repo',
  'x@gitlab:user/repo',
  'x@bitbucket:user/repo',
  'x@http://example.com/x.tgz',
  'x@https://example.com/x.tgz'
]

for (const specifier of INSTALLABLE_SPECS) {
  test(`accepts ${specifier}`, t => {
    t.notThrows(() => validateDependencies([specifier]))
  })
}

test('refuses a range with spaces that upm would parse', t => {
  t.throws(() => validateDependencies(['x@^1 || ^2']), { instanceOf: DependencyNameError })
})

const serve = async (t, files) => {
  const server = createServer((req, res) => {
    const file = files[req.url]
    if (!file) return res.writeHead(404).end()
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(readFileSync(file))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.teardown(() => server.close())
  return `http://127.0.0.1:${server.address().port}`
}

test('installs a tarball url', async t => {
  t.timeout(60_000)
  const { host } = plantSecret(t)
  const origin = await serve(t, { '/x.tgz': path.join(host, 'x.tgz') })

  const { content } = await compile(`() => require('x@${origin}/x.tgz')`, {
    tmpdir: freshDir(t)
  })

  t.true(content.includes(SECRET))
})

for (const [title, dependencyOf] of [
  ['file: tarball', ({ fromCwd }) => `file:${fromCwd}/x.tgz`],
  ['link: directory', ({ directory }) => `link:${path.relative(process.cwd(), directory)}`]
]) {
  test(`a tarball url cannot depend on a ${title}`, async t => {
    t.timeout(60_000)
    const planted = plantSecret(t)
    const parent = path.join(freshDir(t), 'parent')
    writePackage(
      path.join(parent, 'package'),
      { name: 'parent', main: 'index.js', dependencies: { x: dependencyOf(planted) } },
      "module.exports = require('x')"
    )
    pack(parent, path.join(parent, 'parent.tgz'))
    const origin = await serve(t, { '/parent.tgz': path.join(parent, 'parent.tgz') })
    const buildDir = freshDir(t)

    const error = await t.throwsAsync(
      compile(`() => require('parent@${origin}/parent.tgz')`, { tmpdir: buildDir })
    )

    t.is(error.code, 'EINVALIDSPEC')
    t.regex(error.message, /can be a dependency of the root or a workspace only/)
    t.false(installedIn(buildDir, 'x'))
  })
}
