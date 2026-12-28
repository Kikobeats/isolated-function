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
const { execFileSync, spawnSync } = require('child_process')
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
  const reported = [error, error.errors, error.warnings]
  t.false(inspect(reported, { depth: Infinity }).includes(SECRET))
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

test('directories that do not exist are ignored', async t => {
  const missing = path.join(freshDir(t), 'missing')

  await t.notThrowsAsync(build({ content: 'module.exports = 1', cwd: missing }))
  await t.notThrowsAsync(
    build({ content: 'module.exports = 1', cwd: freshDir(t), nodePaths: [missing] })
  )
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

const requiring = name => `module.exports = require(${JSON.stringify(name)})`

const callerModule = t => {
  const dir = freshDir(t)
  writeFileSync(path.join(dir, 'shim.js'), "module.exports = require('./next')")
  writeFileSync(path.join(dir, 'next.js'), "module.exports = 'caller-next'")
  return path.join(dir, 'shim.js')
}

const resolvingPlugin = file => ({
  name: 'caller-resolver',
  setup: build => build.onResolve({ filter: /^shim$/ }, () => ({ path: file }))
})

const CALLER_ADDITIONS = [
  ['alias', shim => ({ alias: { shim } })],
  ['alias subpath', shim => ({ alias: { scope: path.dirname(shim) } }), 'scope/shim'],
  ['plugin', shim => ({ plugins: [resolvingPlugin(shim)] })]
]

for (const [title, optionsOf, specifier = 'shim'] of CALLER_ADDITIONS) {
  test(`a file added by a caller ${title} is bundled`, async t => {
    const { cwd } = installed(t, 'uses-shim', requiring(specifier))

    const { outputFiles } = await buildRequiring(cwd, 'uses-shim', optionsOf(callerModule(t)))

    t.true(outputFiles[0].text.includes('caller-next'))
  })
}

test('a caller alias does not let a subpath climb out of its target', async t => {
  const host = plantSecret(t)
  const target = path.join(host, 'target')
  mkdirSync(target)
  const { cwd } = installed(t, 'climber', requiring('scope/../secret.json'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'climber', { alias: { scope: target } }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

for (const [title, result] of [
  ['another namespace', { namespace: 'virtual' }],
  ['an external module', { external: true }]
]) {
  test(`a host path a caller plugin resolves as ${title} stays unreadable`, async t => {
    const file = path.join(plantSecret(t), 'secret.json')
    const plugin = {
      name: 'resolves-elsewhere',
      setup (build) {
        build.onResolve({ filter: /^shim$/ }, () => ({ path: file, ...result }))
        build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({ contents: '' }))
      }
    }
    const { cwd, dir } = installed(t, 'sneaky', "require('shim'); require('./link.json')")
    symlinkSync(file, path.join(dir, 'link.json'))

    const error = await t.throwsAsync(buildRequiring(cwd, 'sneaky', { plugins: [plugin] }))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('a caller virtual module named inside the install directory reads caller files', async t => {
  const callerDir = freshDir(t)
  writeFileSync(path.join(callerDir, 'helper.js'), "module.exports = 'caller-helper'")
  const { cwd, dir } = installed(t, 'uses-virtual', requiring('virtual'))
  const plugin = {
    name: 'virtual',
    setup (build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: dir, namespace: 'virtual' }))
      build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
        contents: `module.exports = require(${JSON.stringify(path.join(callerDir, 'helper.js'))})`,
        resolveDir: callerDir
      }))
    }
  }

  const { outputFiles } = await buildRequiring(cwd, 'uses-virtual', { plugins: [plugin] })

  t.true(outputFiles[0].text.includes('caller-helper'))
})

test('an optional missing require inside a caller file still builds', async t => {
  const inject = path.join(freshDir(t), 'inject.js')
  writeFileSync(inject, "try { require('not-installed') } catch {}")
  const { cwd } = installed(t, 'plain', "module.exports = 'plain'")

  await t.notThrowsAsync(buildRequiring(cwd, 'plain', { inject: [inject] }))
})

test('an install directory reached through a link keeps both spellings readable', async t => {
  const real = freshDir(t)
  const cwd = path.join(freshDir(t), 'linked')
  symlinkSync(real, cwd, 'dir')
  const dir = path.join(cwd, 'node_modules', 'spelled')
  writePackage(dir, 'spelled', '')
  writeFileSync(path.join(dir, 'own.js'), "module.exports = 'own-file'")

  for (const base of [cwd, real]) {
    writeFileSync(
      path.join(dir, 'index.js'),
      requiring(path.join(base, 'node_modules', 'spelled', 'own.js'))
    )
    const { outputFiles } = await buildRequiring(cwd, 'spelled')
    t.true(outputFiles[0].text.includes('own-file'))
  }
})

test('a build error inside the install directory keeps its message', async t => {
  const { cwd } = installed(t, 'broken', "module.exports = require('not-installed')")

  await t.throwsAsync(buildRequiring(cwd, 'broken'), { message: /not-installed/ })
})

test('an esbuild option error keeps its message', async t => {
  const { cwd } = installed(t, 'plain', "module.exports = 'plain'")

  await t.throwsAsync(buildRequiring(cwd, 'plain', { nodePaths: undefined, target: 'nope' }), {
    message: /nope/
  })
})

test('a build error never quotes a host file named in a note', async t => {
  const host = plantSecret(t)
  writePackage(path.join(host, 'pkg'), 'linked', '', { exports: { '.': `./${SECRET}.js` } })
  const { cwd } = installed(t, 'noted', "module.exports = require('linked/nope')")
  symlinkSync(path.join(host, 'pkg'), path.join(cwd, 'node_modules', 'linked'), 'dir')

  const error = await t.throwsAsync(buildRequiring(cwd, 'noted'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller plugin receives its own pluginData', async t => {
  const seen = []
  const plugin = {
    name: 'virtual',
    setup (build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: 'virtual', namespace: 'virtual' }))
      build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
        contents: "export * from 'child'",
        pluginData: 'from-load'
      }))
      build.onResolve({ filter: /^child$/ }, ({ pluginData }) => {
        seen.push(pluginData)
        return { path: 'child', namespace: 'child' }
      })
      build.onLoad({ filter: /.*/, namespace: 'child' }, () => ({ contents: 'export const a = 1' }))
    }
  }
  const { cwd } = installed(t, 'uses-virtual', requiring('virtual'))

  await buildRequiring(cwd, 'uses-virtual', { plugins: [plugin] })

  t.deepEqual(seen, ['from-load'])
})

for (const [title, optionsOf] of [
  ['esbuild.nodePaths', shared => ({ nodePaths: [shared] })],
  [
    'esbuild.nodePaths relative to absWorkingDir',
    shared => ({ absWorkingDir: path.dirname(shared), nodePaths: [path.basename(shared)] })
  ]
]) {
  test(`an installed package bundles a package from ${title}`, async t => {
    const shared = freshDir(t)
    writePackage(path.join(shared, 'from-option'), 'from-option', "module.exports = 'by-option'")
    const { cwd } = installed(t, 'uses-option', requiring('from-option'))

    const { outputFiles } = await buildRequiring(cwd, 'uses-option', optionsOf(shared))

    t.true(outputFiles[0].text.includes('by-option'))
  })
}

test('only the listed directories are readable among ones sharing a name prefix', async t => {
  const root = freshDir(t)
  const [a, ab, abc, ac] = ['a', 'ab', 'abc', 'ac'].map(name => {
    const dir = path.join(root, name)
    mkdirSync(dir)
    writeFileSync(path.join(dir, 'file.js'), `module.exports = 'in-${name}'`)
    return dir
  })
  const { cwd, dir } = installed(t, 'neighbors', '')
  const link = target => {
    rmSync(path.join(dir, 'index.js'))
    symlinkSync(path.join(target, 'file.js'), path.join(dir, 'index.js'))
    return build({
      content: "module.exports = () => require('neighbors')",
      cwd,
      nodePaths: [a, ab]
    })
  }

  for (const readable of [a, ab]) {
    const { outputFiles } = await link(readable)
    t.true(outputFiles[0].text.includes(`in-${path.basename(readable)}`))
  }
  for (const refused of [abc, ac, root]) {
    if (refused === root) writeFileSync(path.join(root, 'file.js'), '')
    await t.throwsAsync(link(refused), { message: OUTSIDE })
  }
})

test('a very long install directory path builds and keeps the guard', async t => {
  const host = plantSecret(t)
  const cwd = path.join(freshDir(t), ...Array(4).fill('d'.repeat(200)))
  const dir = path.join(cwd, 'node_modules', 'deep')
  writePackage(dir, 'deep', "module.exports = 'deep-file'")

  const { outputFiles } = await buildRequiring(cwd, 'deep')
  t.true(outputFiles[0].text.includes('deep-file'))

  writeFileSync(path.join(dir, 'index.js'), requiring(path.join(host, 'secret.json')))
  await t.throwsAsync(buildRequiring(cwd, 'deep'), { message: OUTSIDE })
})

test('an installed package imports its own files through a bare path with ..', async t => {
  const { cwd, dir } = installed(t, 'dotted', requiring('dotted/lib/../own'))
  writeFileSync(path.join(dir, 'own.js'), "module.exports = 'own-file'")

  const { outputFiles } = await buildRequiring(cwd, 'dotted')

  t.true(outputFiles[0].text.includes('own-file'))
})

test('a bare path with .. cannot tell whether a host path exists', async t => {
  const host = plantSecret(t)
  const messages = await Promise.all(
    ['secret.json', 'missing.json'].map(async file => {
      const climb = `prober/${'../'.repeat(32)}${host.slice(1)}/${file}`
      const { cwd } = installed(t, 'prober', requiring(climb))
      const error = await t.throwsAsync(buildRequiring(cwd, 'prober'))
      return error.errors[0].text.replace(file, '')
    })
  )

  t.regex(messages[0], OUTSIDE)
  t.is(messages[0], messages[1])
})

const climbTo = target => `${'../'.repeat(32)}${target.slice(1)}`

const HOST_QUOTES = [
  [
    'a main field',
    ({ dir, host }) => writePackage(dir, 'quoter', '', { main: climbTo(`${host}/broken`) })
  ],
  [
    'a linked package.json',
    ({ dir, host }) => {
      writePackage(dir, 'quoter', requiring('./sub'))
      mkdirSync(path.join(dir, 'sub'))
      symlinkSync(path.join(host, 'secret.txt'), path.join(dir, 'sub', 'package.json'))
    }
  ],
  [
    'a warning from a linked tsconfig',
    ({ dir, host }) => {
      const linked = path.join(host, 'typed')
      writePackage(linked, 'quoter', '', { main: 'index.ts' })
      writeFileSync(path.join(linked, 'index.ts'), 'export default 1')
      writeFileSync(
        path.join(linked, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: SECRET } })
      )
      mkdirSync(path.dirname(dir), { recursive: true })
      symlinkSync(linked, dir, 'dir')
    }
  ],
  [
    'a source map',
    ({ dir, host }) =>
      writePackage(
        dir,
        'quoter',
        `require('not-installed')\n//# sourceMappingURL=${climbTo(`${host}/secret.txt`)}`
      ),
    { sourcemap: 'inline' }
  ]
]

for (const [title, write, esbuild] of HOST_QUOTES) {
  test(`a build error never quotes a host file reached through ${title}`, async t => {
    const host = plantSecret(t)
    mkdirSync(path.join(host, 'broken'))
    writeFileSync(path.join(host, 'broken', 'package.json'), `{ "main": ${SECRET} }`)
    writeFileSync(path.join(host, 'secret.txt'), SECRET)
    const cwd = freshDir(t)
    write({ dir: path.join(cwd, 'node_modules', 'quoter'), host })

    const error = await t.throwsAsync(buildRequiring(cwd, 'quoter', esbuild))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

for (const [title, fileOf, optionsOf] of [
  ['inject file', 'inject.js', file => ({ inject: [file] })],
  ['tsconfig', 'tsconfig.json', file => ({ tsconfig: file })],
  [
    'tsconfig given relative to absWorkingDir',
    'tsconfig.json',
    file => ({ absWorkingDir: path.dirname(file), tsconfig: path.basename(file) })
  ]
]) {
  test(`a broken caller ${title} is still quoted in the build error`, async t => {
    const file = path.join(freshDir(t), fileOf)
    writeFileSync(file, '{ broken-by-caller')
    const { cwd } = installed(t, 'plain', "module.exports = require('not-installed')")

    const error = await t.throwsAsync(buildRequiring(cwd, 'plain', optionsOf(file)))

    t.true(inspect(error.errors.concat(error.warnings), { depth: Infinity }).includes('broken'))
    t.notRegex(error.message, OUTSIDE)
  })
}

test('a source map cannot copy a host file into the bundle', async t => {
  const host = plantSecret(t)
  const map = { version: 3, sources: [path.join(host, 'secret.txt')], mappings: 'AAAA', names: [] }
  const encoded = Buffer.from(JSON.stringify(map)).toString('base64')
  const { cwd } = installed(
    t,
    'mapped',
    `module.exports = 1\n//# sourceMappingURL=data:application/json;base64,${encoded}`
  )

  const { outputFiles } = await buildRequiring(cwd, 'mapped', {
    sourcemap: 'inline',
    sourcesContent: true
  })

  const [, inline] = outputFiles[0].text.match(/base64,([A-Za-z0-9+/=]+)/)
  t.false(Buffer.from(inline, 'base64').toString().includes(SECRET))
})

test('a failed build prints nothing on stderr', t => {
  const script = `
    const build = require(${JSON.stringify(require.resolve('../../src/compile/build'))})
    build({ content: "module.exports = require('nope')", cwd: process.cwd() }).catch(() => {})
  `

  const { stderr } = spawnSync(process.execPath, ['-e', script], {
    cwd: freshDir(t),
    encoding: 'utf8'
  })

  t.is(stderr, '')
})
