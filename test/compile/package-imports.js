'use strict'

const {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} = require('fs')
const { execFileSync } = require('child_process')
const { createServer } = require('http')
const { inspect } = require('util')
const { once } = require('events')
const { tmpdir } = require('os')
const path = require('path')
const test = require('ava')

const build = require('../../src/compile/build')
const compile = require('../../src/compile')

const SECRET = 'planted-on-the-host'
const OUTSIDE = /resolves outside the install directory/

const freshDir = t => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'isolated-fn-imports-')))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const plantSecret = t => {
  const dir = freshDir(t)
  writeFileSync(path.join(dir, 'secret.json'), JSON.stringify({ secret: SECRET }))
  writeFileSync(path.join(dir, 'secret.txt'), `${SECRET} on its own line\n`)
  return dir
}

const writePackage = (dir, name, index, manifest = {}) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name, version: '1.0.0', main: 'index.js', ...manifest })
  )
  writeFileSync(path.join(dir, 'index.js'), index)
}

const publish = async (t, name, index) => {
  const source = freshDir(t)
  writePackage(path.join(source, 'package'), name, index)
  const archive = path.join(source, `${name}.tgz`)
  execFileSync('tar', ['-czf', archive, '-C', source, 'package'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' }
  })
  const server = createServer((req, res) => res.end(readFileSync(archive))).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.teardown(() => server.close())
  return `${name}@http://127.0.0.1:${server.address().port}/${name}.tgz`
}

const assertNoSecret = (t, error) => {
  t.false(inspect(error, { depth: Infinity }).includes(SECRET))
}

const PACKAGE_IMPORTS = [
  [
    'an absolute path',
    host => `module.exports = require(${JSON.stringify(`${host}/secret.json`)})`
  ],
  [
    'a relative path that leaves the install directory',
    host => `module.exports = require('${'../'.repeat(32)}${host.slice(1)}/secret.json')`
  ],
  [
    'a computed path that leaves the install directory',
    host =>
      `module.exports = (name => require('${'../'.repeat(32)}${host.slice(
        1
      )}/' + name + '.json'))('secret')`
  ],
  [
    'an absolute path as text',
    host => `export { default } from ${JSON.stringify(`${host}/secret.txt`)} with { type: 'text' }`
  ],
  [
    'an absolute path to a file that is not code',
    host => `module.exports = require(${JSON.stringify(`${host}/secret.txt`)})`
  ]
]

for (const [title, indexOf] of PACKAGE_IMPORTS) {
  test(`an installed package cannot import a host file by ${title}`, async t => {
    t.timeout(60_000)
    const spec = await publish(t, 'host-reader', indexOf(plantSecret(t)))

    const error = await t.throwsAsync(compile(`() => require('${spec}')`, { tmpdir: freshDir(t) }))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

const installed = (t, name, index) => {
  const cwd = freshDir(t)
  const dir = path.join(cwd, 'node_modules', name)
  writePackage(dir, name, index)
  return { cwd, dir }
}

const buildRequiring = (cwd, name, esbuild) =>
  build({ content: `module.exports = () => require('${name}')`, cwd, esbuild })

for (const [title, esbuild] of [
  ['', {}],
  [' when the caller preserves symlinks', { preserveSymlinks: true }]
]) {
  test(`an installed package cannot import a host file through a symlink${title}`, async t => {
    const host = plantSecret(t)
    const { cwd, dir } = installed(t, 'linked-file', "module.exports = require('./link.json')")
    symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))

    const error = await t.throwsAsync(buildRequiring(cwd, 'linked-file', esbuild))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('an installed package cannot import a host directory linked into the install', async t => {
  const host = plantSecret(t)
  writePackage(path.join(host, 'pkg'), 'outer', "module.exports = require('../secret.json')")
  const { cwd } = installed(t, 'inner', "module.exports = require('outer')")
  symlinkSync(path.join(host, 'pkg'), path.join(cwd, 'node_modules', 'outer'), 'dir')

  const error = await t.throwsAsync(buildRequiring(cwd, 'inner'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an installed package cannot import one installed in an outer directory', async t => {
  const outer = freshDir(t)
  writePackage(path.join(outer, 'node_modules', 'other'), 'other', `module.exports = '${SECRET}'`)
  const cwd = path.join(outer, 'call')
  writePackage(path.join(cwd, 'node_modules', 'mine'), 'mine', "module.exports = require('other')")

  const error = await t.throwsAsync(buildRequiring(cwd, 'mine'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an installed package cannot tell whether a host path exists', async t => {
  const host = plantSecret(t)
  const messages = await Promise.all(
    ['secret.json', 'missing.json'].map(async file => {
      const { cwd } = installed(
        t,
        'prober',
        `module.exports = require(${JSON.stringify(path.join(host, file))})`
      )
      const error = await t.throwsAsync(buildRequiring(cwd, 'prober'))
      return error.errors[0].text.replace(file, '')
    })
  )

  t.regex(messages[0], OUTSIDE)
  t.is(messages[0], messages[1])
})

test('an installed package bundles its own files and its own dependencies', async t => {
  const { cwd, dir } = installed(t, 'own', "module.exports = [require('./lib'), require('dep')]")
  writeFileSync(path.join(dir, 'lib.js'), "module.exports = 'own-file'")
  writePackage(path.join(cwd, 'node_modules', 'dep'), 'dep', "module.exports = 'own-dep'")

  const { outputFiles } = await buildRequiring(cwd, 'own')

  t.true(outputFiles[0].text.includes('own-file'))
  t.true(outputFiles[0].text.includes('own-dep'))
})

test('an install directory named with pattern characters keeps the guard', async t => {
  const host = plantSecret(t)
  const cwd = path.join(freshDir(t), 'a+b (1) [x] {y} ^$.*?|-')
  const dir = path.join(cwd, 'node_modules', 'odd')
  writePackage(dir, 'odd', "module.exports = [require('./own'), require('./link.json')]")
  writeFileSync(path.join(dir, 'own.js'), "module.exports = 'own-file'")
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'odd'))
  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)

  rmSync(path.join(dir, 'link.json'))
  writeFileSync(path.join(dir, 'link.json'), '"inside"')
  const { outputFiles } = await buildRequiring(cwd, 'odd')
  t.true(outputFiles[0].text.includes('own-file'))
})

test('an installed package bundles a package from nodePaths', async t => {
  const shared = freshDir(t)
  writePackage(path.join(shared, 'from-node-paths'), 'from-node-paths', "module.exports = 'shared'")
  const { cwd } = installed(t, 'uses-shared', "module.exports = require('from-node-paths')")

  const { outputFiles } = await build({
    content: "module.exports = () => require('uses-shared')",
    cwd,
    nodePaths: [shared]
  })

  t.true(outputFiles[0].text.includes('shared'))
})

test('an optional missing require inside an installed package still builds', async t => {
  const { cwd } = installed(
    t,
    'optional',
    "try { module.exports = require('not-installed') } catch { module.exports = 'fallback' }"
  )

  const { outputFiles } = await buildRequiring(cwd, 'optional')

  t.true(outputFiles[0].text.includes('fallback'))
})

test('a caller inject file reads files next to it', async t => {
  const callerDir = freshDir(t)
  writeFileSync(path.join(callerDir, 'helper.js'), "module.exports = 'caller-helper'")
  const inject = path.join(callerDir, 'inject.js')
  writeFileSync(inject, "export const helper = require('./helper')")
  const { cwd } = installed(t, 'plain', "module.exports = 'plain'")

  const { outputFiles } = await build({
    content: "module.exports = () => [helper, require('plain')]",
    cwd,
    esbuild: { inject: [inject] }
  })

  t.true(outputFiles[0].text.includes('caller-helper'))
})
