'use strict'

const { createHash } = require('crypto')
const { createServer } = require('http')
const { execFileSync } = require('child_process')
const {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} = require('fs')
const { once } = require('events')
const { tmpdir } = require('os')
const { setTimeout } = require('timers/promises')
const zlib = require('zlib')
const path = require('path')
const test = require('ava')

process.env.UPM_STORE = mkdtempSync(path.join(tmpdir(), 'isolated-fn-store-'))

const compile = require('../../src/compile')

const COMPILE = require.resolve('../../src/compile')

const inChildProcess = (script, env) =>
  execFileSync(
    process.execPath,
    ['-e', `const compile = () => require(${JSON.stringify(COMPILE)})\n${script}`],
    { env: { ...process.env, ...env }, encoding: 'utf8' }
  )

const freshDir = t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'isolated-fn-dir-'))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const tarEntry = (name, content) => {
  const header = Buffer.alloc(512)
  const octal = (value, offset, length) =>
    header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset)
  header.write(name)
  octal(0o644, 100, 8)
  octal(content.length, 124, 12)
  octal(0, 136, 12)
  header.fill(' ', 148, 156)
  header.write('0', 156)
  header.write('ustar\x0000', 257)
  octal(
    header.reduce((sum, byte) => sum + byte, 0),
    148,
    7
  )
  const body = Buffer.alloc(Math.ceil(content.length / 512) * 512)
  content.copy(body)
  return Buffer.concat([header, body])
}

const tarballOf = (name, version) =>
  zlib.gzipSync(
    Buffer.concat([
      tarEntry('package/package.json', Buffer.from(JSON.stringify({ name, version }))),
      tarEntry('package/index.js', Buffer.from(`module.exports = '${name}@${version}'`)),
      Buffer.alloc(1024)
    ])
  )

const registry = async (t, name) => {
  const published = ['1.0.0']
  const server = createServer((req, res) => {
    const tarball = /-(\d+\.\d+\.\d+)\.tgz$/.exec(req.url)
    if (tarball) return res.end(tarballOf(name, tarball[1]))
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: published[published.length - 1] },
        versions: Object.fromEntries(
          published.map(version => [
            version,
            {
              name,
              version,
              dist: {
                tarball: `${url}/${name}-${version}.tgz`,
                integrity: `sha512-${createHash('sha512')
                  .update(tarballOf(name, version))
                  .digest('base64')}`
              }
            }
          ])
        )
      })
    )
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.teardown(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const dir = freshDir(t)
  writeFileSync(path.join(dir, '.npmrc'), `registry=${url}/\n`)
  return { dir, publish: version => published.push(version) }
}

const onlyInstallDir = dir => {
  const [installDir, ...rest] = readdirSync(dir).filter(entry => entry !== '.npmrc')
  if (rest.length) throw new Error('Expected one install directory')
  return path.join(dir, installDir)
}

const duringFirstBuild = task => {
  const builds = { count: 0 }
  const plugin = {
    name: 'during-first-build',
    setup: build =>
      build.onStart(async () => {
        if (++builds.count === 1) await task()
      })
  }
  return { builds, esbuild: { plugins: [plugin] } }
}

test('the `.npmrc` of the directory applies to every install directory in it', async t => {
  const { dir } = await registry(t, 'from-npmrc')

  const { content } = await compile("() => require('from-npmrc')", { tmpdir: dir })

  t.regex(content, /from-npmrc@1\.0\.0/)
  t.is(
    readFileSync(path.join(onlyInstallDir(dir), '.npmrc'), 'utf8'),
    readFileSync(path.join(dir, '.npmrc'), 'utf8')
  )
})

test('a build is redone when another call upgrades its packages while it runs', async t => {
  const { dir, publish } = await registry(t, 'upgraded')
  const snippet = "() => require('upgraded')"
  const { builds, esbuild } = duringFirstBuild(async () => {
    publish('1.0.1')
    await compile(snippet, { tmpdir: dir })
  })

  const { content } = await compile(snippet, { tmpdir: dir, esbuild })

  t.is(builds.count, 2)
  t.regex(content, /upgraded@1\.0\.1/)
})

test('a build waits for an install that is relinking its packages', async t => {
  const { dir } = await registry(t, 'relinked')
  const snippet = "() => require('relinked')"
  await compile(snippet, { tmpdir: dir })
  const modules = path.join(onlyInstallDir(dir), 'node_modules')
  const move = (from, to) => renameSync(path.join(modules, from), path.join(modules, to))
  let relinked
  const { esbuild } = duringFirstBuild(async () => {
    writeFileSync(path.join(modules, '.upm.linking'), `${process.pid}\n`)
    move('.upm.json', '.upm.json.old')
    move('relinked', 'relinked.old')
    relinked = setTimeout(100).then(() => {
      move('relinked.old', 'relinked')
      move('.upm.json.old', '.upm.json')
      rmSync(path.join(modules, '.upm.linking'))
    })
  })

  const { content } = await compile(snippet, { tmpdir: dir, esbuild })
  await relinked

  t.regex(content, /relinked@1\.0\.0/)
})

test('the default directory skips the flat node_modules an older version left', t => {
  const home = freshDir(t)
  const stale = path.join(home, 'isolated-fn-deps', 'node_modules', 'is-number')
  const nodePaths = freshDir(t)
  const held = path.join(nodePaths, 'is-number')
  for (const [dir, origin] of [
    [stale, 'stale copy'],
    [held, 'nodePaths copy']
  ]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'package.json'), '{ "name": "is-number", "version": "7.0.0" }')
    writeFileSync(path.join(dir, 'index.js'), `module.exports = '${origin}'`)
  }
  const script = `compile()("() => require('is-number')", { nodePaths: [${JSON.stringify(
    nodePaths
  )}] }).then(({ content }) => process.stdout.write(content))`

  const content = inChildProcess(script, { TMPDIR: home })

  t.regex(content, /nodePaths copy/)
})

test('copies the `.npmrc` where a symlink is not permitted', async t => {
  const { dir } = await registry(t, 'copied-npmrc')
  const script = `require('fs').symlinkSync = () => {
    throw Object.assign(new Error('not permitted'), { code: 'EPERM' })
  }
  compile()("() => 1 || require('copied-npmrc')", {
    tmpdir: ${JSON.stringify(dir)},
    installer: { add: async () => {}, whileOpen: install => install }
  }).catch(() => {})`

  inChildProcess(script)

  const copy = path.join(onlyInstallDir(dir), '.npmrc')
  t.false(lstatSync(copy).isSymbolicLink())
  t.is(readFileSync(copy, 'utf8'), readFileSync(path.join(dir, '.npmrc'), 'utf8'))
})

test('a directory without a `.npmrc` gets none in its install directories', async t => {
  const dir = freshDir(t)

  await compile("() => require('is-number@7.0.0')", { tmpdir: dir })

  t.false(readdirSync(onlyInstallDir(dir)).includes('.npmrc'))
})

test('a call that installs nothing does not wait on the directory it runs in', t => {
  const project = freshDir(t)
  mkdirSync(path.join(project, 'node_modules'))
  writeFileSync(path.join(project, 'node_modules', '.upm.linking'), '1\n')
  const script = `process.chdir(${JSON.stringify(project)})
  compile()('() => 1').then(() => process.stdout.write('compiled'))`

  t.is(inChildProcess(script), 'compiled')
})

test('a call without dependencies builds in the current directory', async t => {
  const resolveDirs = []
  const plugin = {
    name: 'record-resolve-dir',
    setup: build =>
      build.onResolve({ filter: /^path$/ }, ({ resolveDir }) => {
        resolveDirs.push(resolveDir)
      })
  }

  await compile("() => require('path').sep", {
    tmpdir: freshDir(t),
    esbuild: { plugins: [plugin] }
  })

  t.deepEqual(resolveDirs, [process.cwd()])
})

test('`teardown` removes every install directory', async t => {
  const dir = freshDir(t)
  const isolatedFunction = require('../..')({ tmpdir: dir })
  for (const specifier of ['is-number@7.0.0', 'ms@2.1.3']) {
    await isolatedFunction(`() => require('${specifier}/package.json').version`)()
  }
  t.is(readdirSync(dir).length, 2)

  await isolatedFunction.teardown()

  t.false(existsSync(dir))
})
