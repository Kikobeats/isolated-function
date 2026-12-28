'use strict'

const {
  chmodSync,
  existsSync,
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
const createReadGuard = require('../../src/compile/read-guard')
const compile = require('../../src/compile')

const SECRET = 'planted-on-the-host'
const OUTSIDE = /resolves outside the install directory/

const isCaseSensitive = (() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'isolated-fn-case-'))
  const sensitive = !existsSync(path.join(dir, '..', path.basename(dir).toUpperCase()))
  rmSync(dir, { recursive: true })
  return sensitive
})()

const caseSensitiveTest = isCaseSensitive ? test : test.skip

const caseInsensitiveTest = isCaseSensitive ? test.skip : test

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

const CPU_BUDGET_MICROSECONDS = 5e6

const assertCpuBudget = (t, before) => {
  const { user, system } = process.cpuUsage(before)
  t.true(user + system < CPU_BUDGET_MICROSECONDS, `used ${(user + system) / 1e6}s of CPU`)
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

test('a package imported under two versions cannot reach a host file through its alias', async t => {
  const host = plantSecret(t)
  const cwd = freshDir(t)
  const dir = path.join(cwd, 'node_modules', 'aliased')
  writePackage(dir, 'aliased', '', { main: climbTo(path.join(host, 'secret.json')) })

  for (const esbuild of [
    { alias: { shim: dir } },
    { alias: { shim: 'aliased' }, absWorkingDir: cwd },
    { alias: { shim: './node_modules/aliased' }, absWorkingDir: cwd }
  ]) {
    const error = await t.throwsAsync(
      build({ content: "module.exports = () => require('shim')", cwd, esbuild })
    )
    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  }
})

test('a caller file cannot reach a host file through an installed package', async t => {
  const host = plantSecret(t)
  const cwd = freshDir(t)
  const dir = path.join(cwd, 'node_modules', 'escaping')
  writePackage(dir, 'escaping', '', { main: climbTo(path.join(host, 'secret.json')) })
  const inject = path.join(freshDir(t), 'inject.js')
  writeFileSync(inject, requiring(dir))

  const error = await t.throwsAsync(
    build({ content: 'module.exports = 1', cwd, esbuild: { inject: [inject] } })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an alias to a host package bundles it and its dependencies', async t => {
  const project = freshDir(t)
  const modules = path.join(project, 'node_modules')
  writePackage(path.join(modules, 'host-pkg'), 'host-pkg', "module.exports = require('host-dep')")
  writePackage(path.join(modules, 'host-dep'), 'host-dep', "module.exports = 'from-host-dep'")
  const { cwd } = installed(t, 'uses-shim', requiring('shim'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-shim', {
    absWorkingDir: project,
    alias: { shim: 'host-pkg' }
  })

  t.true(outputFiles[0].text.includes('from-host-dep'))
})

test('a nodePaths package linked from a store bundles with its hoisted dependencies', async t => {
  const root = freshDir(t)
  const store = path.join(root, 'store')
  writePackage(
    path.join(store, 'linked'),
    'linked',
    "module.exports = [require('hoisted'), require('./own')]"
  )
  writeFileSync(path.join(store, 'linked', 'own.js'), "module.exports = 'from-own'")
  writePackage(
    path.join(root, 'node_modules', 'hoisted'),
    'hoisted',
    "module.exports = 'from-hoisted'"
  )
  const shared = path.join(root, 'shared')
  mkdirSync(shared)
  symlinkSync(path.join(store, 'linked'), path.join(shared, 'linked'), 'dir')
  writePackage(path.join(shared, 'flat'), 'flat', "module.exports = require('hoisted')")
  const { cwd } = installed(
    t,
    'uses-linked',
    "module.exports = [require('linked'), require('flat')]"
  )

  const { outputFiles } = await build({
    content: "module.exports = () => require('uses-linked')",
    cwd,
    nodePaths: [shared]
  })

  t.true(outputFiles[0].text.includes('from-hoisted'))
  t.true(outputFiles[0].text.includes('from-own'))
})

test('an external pattern is left to the runtime without being read', async t => {
  const { cwd } = installed(
    t,
    'layered',
    "module.exports = [require('/opt/layer/a'), require('./native.node')]"
  )

  const { outputFiles } = await buildRequiring(cwd, 'layered', {
    external: ['/opt/layer/*', '*.node']
  })

  t.true(outputFiles[0].text.includes('/opt/layer/a'))
})

test('a data or http specifier with .. is not treated as a path', async t => {
  const { cwd } = installed(
    t,
    'urls',
    "require('data:text/javascript,0//../../..'); require('https://host.test/../../..')"
  )

  await t.notThrowsAsync(buildRequiring(cwd, 'urls'))
})

test('a caller plugin that changes nodePaths is honored', async t => {
  const shared = freshDir(t)
  writePackage(path.join(shared, 'late'), 'late', "module.exports = 'from-late'")
  const { cwd } = installed(t, 'uses-late', requiring('late'))
  const plugin = {
    name: 'adds-node-paths',
    setup: build => {
      build.initialOptions.nodePaths = [shared]
    }
  }

  const { outputFiles } = await buildRequiring(cwd, 'uses-late', { plugins: [plugin] })

  t.true(outputFiles[0].text.includes('from-late'))
})

test('files a caller plugin loads with contents import from their own directory', async t => {
  const callerDir = freshDir(t)
  writeFileSync(path.join(callerDir, 'helper.js'), "module.exports = 'caller-helper'")
  const { cwd } = installed(t, 'transformed', '')
  const plugin = {
    name: 'contents',
    setup: build =>
      build.onLoad({ filter: /transformed[\\/]index\.js$/ }, () => ({
        contents: "module.exports = require('./helper')",
        resolveDir: callerDir
      }))
  }

  const { outputFiles } = await build({
    content: "module.exports = () => require('transformed')",
    cwd,
    esbuild: { plugins: [plugin] }
  })

  t.true(outputFiles[0].text.includes('caller-helper'))
})

test('an absWorkingDir given through a link still redacts host quotes', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'secret.txt'), SECRET)
  const real = freshDir(t)
  const linked = path.join(freshDir(t), 'current')
  symlinkSync(real, linked, 'dir')
  mkdirSync(path.join(host, 'broken'))
  writeFileSync(path.join(host, 'broken', 'package.json'), `{ "main": ${SECRET} }`)
  const main = climbTo(path.join(host, 'broken'))
  writePackage(path.join(real, 'node_modules', 'quoter'), 'quoter', '', { main })

  const error = await t.throwsAsync(buildRequiring(real, 'quoter', { absWorkingDir: linked }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

const HOST_MAP = JSON.stringify({
  version: 3,
  sources: [SECRET],
  names: [SECRET],
  mappings: 'AAAA'
})

for (const [title, urlOf] of [
  ['a relative path', host => climbTo(path.join(host, 'app.js.map'))],
  ['a file URL', host => `file://${path.join(host, 'app.js.map')}`],
  [
    'a link',
    (host, dir) => {
      symlinkSync(path.join(host, 'app.js.map'), path.join(dir, 'own.map'))
      return 'own.map'
    }
  ],
  ['a missing path', host => climbTo(path.join(host, 'missing.map'))],
  ['an uppercase file URL', host => `FILE://${path.join(host, 'app.js.map')}`],
  ['a path with a star', host => `x*/../${climbTo(path.join(host, 'app.js.map'))}`],
  ['a path with a query', host => `${climbTo(path.join(host, 'app.js.map'))}?/x`],
  ['a path with a line separator', host => `x\u2028/${climbTo(path.join(host, 'app.js.map'))}`],
  [
    'a path with a paragraph separator',
    host => `x\u2029/${climbTo(path.join(host, 'app.js.map'))}`
  ],
  ['a virtual path', host => `__virtual__/x/40${path.join(host, 'app.js.map')}`],
  [
    'a percent-encoded path',
    host => climbTo(path.join(host, 'app.js.map')).replaceAll('..', '%2e%2e')
  ],
  [
    'a query on a link',
    (host, dir) => {
      symlinkSync(path.join(host, 'app.js.map'), path.join(dir, 'own.map'))
      return 'own.map?v=1'
    }
  ],
  [
    'a missing path under a link',
    (host, dir) => {
      symlinkSync(host, path.join(dir, 'out'), 'dir')
      return 'out/missing.map'
    }
  ]
]) {
  test(`a source map outside the install directory by ${title} is refused`, async t => {
    const host = plantSecret(t)
    writeFileSync(path.join(host, 'app.js.map'), HOST_MAP)
    const { cwd, dir } = installed(t, 'mapping', '')
    writeFileSync(
      path.join(dir, 'index.js'),
      `module.exports = 1\n//# sourceMappingURL=${urlOf(host, dir)}`
    )

    const error = await t.throwsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('a source map shipped inside a package still builds', async t => {
  const { cwd, dir } = installed(
    t,
    'mapped-own',
    'module.exports = 1\n//# sourceMappingURL=index.js.map'
  )
  writeFileSync(path.join(dir, 'index.js.map'), HOST_MAP)

  await t.notThrowsAsync(buildRequiring(cwd, 'mapped-own', { sourcemap: 'inline' }))
})

caseInsensitiveTest(
  'a package tsconfig reached through a miscased node_modules is not read',
  async t => {
    const { cwd, dir } = installed(t, 'miscased', requiring('../../NODE_MODULES/miscased/own'))
    writeFileSync(path.join(dir, 'own.js'), 'module.exports = 1')

    await t.throwsAsync(buildRequiring(cwd, 'miscased'), { message: OUTSIDE })
  }
)

test('the caller tsconfig is not bundled by a package', async t => {
  const tsconfig = path.join(freshDir(t), 'tsconfig.json')
  writeFileSync(tsconfig, JSON.stringify({ secret: SECRET }))
  const { cwd, dir } = installed(t, 'reads-config', '')
  symlinkSync(tsconfig, path.join(dir, 'index.json'))
  writeFileSync(path.join(dir, 'index.js'), requiring('./index.json'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'reads-config', { tsconfig }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a suffix cannot smuggle a host path past the path check', async t => {
  const host = plantSecret(t)
  const messages = await Promise.all(
    ['secret.json', 'missing.json'].map(async file => {
      const cwd = freshDir(t)
      const smuggled = `${path.join(host, file)}?/${'../'.repeat(32)}${cwd.slice(1)}/x`
      writePackage(path.join(cwd, 'node_modules', 'suffix'), 'suffix', requiring(smuggled))
      const error = await t.throwsAsync(buildRequiring(cwd, 'suffix'))
      return error.errors[0].text.split(host)[0]
    })
  )

  t.is(messages[0], messages[1])
})

test('an alias given without an extension reaches its file', async t => {
  const shim = callerModule(t)
  const { cwd } = installed(t, 'uses-bare-shim', requiring('shim'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-bare-shim', {
    alias: { shim: shim.slice(0, -'.js'.length) }
  })

  t.true(outputFiles[0].text.includes('caller-next'))
})

test('a scoped nodePaths package linked from a store bundles', async t => {
  const store = freshDir(t)
  writePackage(path.join(store, 'pkg'), '@scope/pkg', "module.exports = 'scoped-store'")
  const shared = freshDir(t)
  mkdirSync(path.join(shared, '@scope'))
  symlinkSync(path.join(store, 'pkg'), path.join(shared, '@scope', 'pkg'), 'dir')
  const { cwd } = installed(t, 'uses-scoped', requiring('@scope/pkg'))

  const { outputFiles } = await build({
    content: "module.exports = () => require('uses-scoped')",
    cwd,
    nodePaths: [shared]
  })

  t.true(outputFiles[0].text.includes('scoped-store'))
})

for (const [title, patternOf] of [
  ['a prefix', () => '/opt/*'],
  ['a suffix', () => '*.node'],
  ['an overlapping prefix and suffix', host => `${host}/s*/secret.json`]
]) {
  test(`an external pattern with ${title} does not exempt other host paths`, async t => {
    const host = plantSecret(t)
    const messages = await Promise.all(
      ['secret.json', 'missing.json'].map(async file => {
        const { cwd } = installed(t, 'other', requiring(path.join(host, file)))
        const external = [patternOf(host)]
        const error = await t.throwsAsync(buildRequiring(cwd, 'other', { external }))
        return error.errors[0].text.replace(file, '')
      })
    )

    t.is(messages[0], messages[1])
  })
}

for (const [title, pattern] of [
  ['its exact path', '/opt/layer/a'],
  ['its directory', '/opt/layer']
]) {
  test(`an external given by ${title} is not refused`, async t => {
    const { cwd } = installed(t, 'layered', "module.exports = require('/opt/layer/a')")

    const error = await buildRequiring(cwd, 'layered', { external: [pattern] }).catch(e => e)

    t.false(OUTSIDE.test(error.message ?? ''))
  })
}

for (const [title, specifier, aliasOf] of [
  ['an absolute alias', 'shim', dir => ({ shim: dir })],
  ['a relative alias', 'shim', () => ({ shim: './node_modules/escaping' })],
  ['an alias subpath', 'scope/escaping', dir => ({ scope: path.dirname(dir) })]
]) {
  test(`a caller file cannot reach a host file through ${title} into the install`, async t => {
    const host = plantSecret(t)
    const cwd = freshDir(t)
    const dir = path.join(cwd, 'node_modules', 'escaping')
    writePackage(dir, 'escaping', '', { main: climbTo(path.join(host, 'secret.json')) })
    const inject = path.join(freshDir(t), 'inject.js')
    writeFileSync(inject, requiring(specifier))

    const error = await t.throwsAsync(
      build({
        content: 'module.exports = 1',
        cwd,
        esbuild: { absWorkingDir: cwd, alias: aliasOf(dir), inject: [inject] }
      })
    )

    t.regex(error.message, OUTSIDE)
    t.false(error.message.includes(inject))
    assertNoSecret(t, error)
  })
}

test('a caller inject file is bundled when the working directory is the install directory', async t => {
  const inject = path.join(freshDir(t), 'inject.js')
  writeFileSync(inject, "export const helper = 'caller-helper'")
  const { cwd } = installed(t, 'plain', "module.exports = 'plain'")

  const { outputFiles } = await build({
    content: "module.exports = () => [helper, require('plain')]",
    cwd,
    esbuild: { absWorkingDir: cwd, inject: [inject] }
  })

  t.true(outputFiles[0].text.includes('caller-helper'))
})

test('an alias to a host package is found above absWorkingDir', async t => {
  const project = freshDir(t)
  writePackage(
    path.join(project, 'node_modules', 'above'),
    'above',
    "module.exports = 'found-above'"
  )
  const nested = path.join(project, 'nested')
  mkdirSync(nested)
  const { cwd } = installed(t, 'uses-shim', requiring('shim'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-shim', {
    absWorkingDir: nested,
    alias: { shim: 'above' }
  })

  t.true(outputFiles[0].text.includes('found-above'))
})

test('an inline source map is not mistaken for a path', async t => {
  const map = '{"version":3,"sources":["a/../../../../../../x"],"mappings":""}'
  const { cwd } = installed(
    t,
    'inline-map',
    `module.exports = 1\n//# sourceMappingURL=data:application/json,${map}`
  )

  await t.notThrowsAsync(buildRequiring(cwd, 'inline-map', { sourcemap: 'inline' }))
})

const virtualPath = target => `__virtual__/x/40${target}`

for (const [title, specifierOf] of [
  ['__virtual__', host => `ms@2.1.3/${virtualPath(`${host}/secret.json`)}`],
  [
    '$$virtual',
    host => `ms@2.1.3/${virtualPath(`${host}/secret.json`).replace('__virtual__', '$$$$virtual')}`
  ],
  ['backslashes', host => `ms@2.1.3/a\\__virtual__\\x\\40${host}/secret.json`]
]) {
  test(`a snippet cannot read a host file through ${title}`, async t => {
    t.timeout(60_000)
    const host = plantSecret(t)

    const error = await t.throwsAsync(
      compile(`() => require(${JSON.stringify(specifierOf(host))})`, { tmpdir: freshDir(t) })
    )

    assertNoSecret(t, error)
  })
}

for (const [title, write] of [
  [
    'its main field',
    (dir, host) => writePackage(dir, 'virtual', '', { main: virtualPath(`${host}/secret.json`) })
  ],
  [
    'its main field with a decoy on disk',
    (dir, host) => {
      writePackage(dir, 'virtual', '', { main: virtualPath(`${host}/secret.json`) })
      const decoy = path.join(dir, virtualPath(`${host}/secret.json`))
      mkdirSync(path.dirname(decoy), { recursive: true })
      writeFileSync(decoy, '{}')
    }
  ],
  [
    'a broken host file hidden behind a decoy',
    (dir, host) => {
      writeFileSync(path.join(host, 'broken.json'), SECRET)
      writePackage(dir, 'virtual', '', { main: virtualPath(`${host}/broken.json`) })
      const decoy = path.join(dir, virtualPath(`${host}/broken.json`))
      mkdirSync(path.dirname(decoy), { recursive: true })
      writeFileSync(decoy, '{}')
    }
  ],
  [
    'a main field that leads to a broken host file',
    (dir, host) => {
      writeFileSync(path.join(host, 'broken.json'), SECRET)
      writePackage(dir, 'virtual', '', { main: virtualPath(`${host}/broken.json`) })
    }
  ]
]) {
  test(`a package cannot read a host file through ${title}`, async t => {
    const host = plantSecret(t)
    const cwd = freshDir(t)
    write(path.join(cwd, 'node_modules', 'virtual'), host)

    const error = await t.throwsAsync(buildRequiring(cwd, 'virtual'))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('a link esbuild cannot detect does not reach the bundle', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'hidden', requiring('./locked/link/secret.json'))
  const locked = path.join(dir, 'locked')
  mkdirSync(locked)
  symlinkSync(host, path.join(locked, 'link'), 'dir')
  chmodSync(locked, 0o311)
  t.teardown(() => chmodSync(locked, 0o755))

  const error = await t.throwsAsync(buildRequiring(cwd, 'hidden'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

caseInsensitiveTest('a node_modules spelled with a long s is refused', async t => {
  const { cwd, dir } = installed(t, 'longs', requiring('../../node_module\u017f/longs/own'))
  writeFileSync(path.join(dir, 'own.js'), 'module.exports = 1')

  await t.throwsAsync(buildRequiring(cwd, 'longs'), { message: OUTSIDE })
})

for (const [title, specifier, files, esbuild] of [
  ['an alias', 'shim', {}, { alias: { shim: 'linked' } }],
  ['an imports entry', '#linked', { imports: { '#linked': 'linked' } }, {}]
]) {
  test(`a linked nodePaths package is reached through ${title}`, async t => {
    const store = freshDir(t)
    writePackage(path.join(store, 'linked'), 'linked', "module.exports = 'from-store'")
    const shared = freshDir(t)
    symlinkSync(path.join(store, 'linked'), path.join(shared, 'linked'), 'dir')
    const cwd = freshDir(t)
    const dir = path.join(cwd, 'node_modules', 'consumer')
    writePackage(dir, 'consumer', requiring(specifier), files)

    const { outputFiles } = await build({
      content: "module.exports = () => require('consumer')",
      cwd,
      nodePaths: [shared],
      esbuild
    })

    t.true(outputFiles[0].text.includes('from-store'))
  })
}

test('a caller plugin module that is not on disk builds with a source map', async t => {
  const { cwd, dir } = installed(t, 'generated', requiring('virtual'))
  const file = path.join(dir, 'virtual.js')
  const plugin = {
    name: 'generates',
    setup (build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: file }))
      build.onLoad({ filter: /virtual\.js$/ }, () => ({ contents: "module.exports = 'generated'" }))
    }
  }

  const { outputFiles } = await buildRequiring(cwd, 'generated', {
    sourcemap: 'inline',
    plugins: [plugin]
  })

  t.true(outputFiles[0].text.includes('generated'))
})

test('a computed require inside a package bundles its matches', async t => {
  const { cwd, dir } = installed(t, 'globbed', "module.exports = n => require('./lang/' + n)")
  mkdirSync(path.join(dir, 'lang'))
  writeFileSync(path.join(dir, 'lang', 'en.js'), "module.exports = 'from-glob'")

  const { outputFiles } = await buildRequiring(cwd, 'globbed')

  t.true(outputFiles[0].text.includes('from-glob'))
})

test('an install directory as working directory accepts data URL imports', async t => {
  const { cwd } = installed(t, 'data', "require('data:text/javascript,0')")

  await t.notThrowsAsync(buildRequiring(cwd, 'data', { absWorkingDir: cwd }))
})

test('a source map URL with a query still builds', async t => {
  const { cwd, dir } = installed(
    t,
    'busted',
    'module.exports = 1\n//# sourceMappingURL=index.js.map?v=1'
  )
  writeFileSync(path.join(dir, 'index.js.map'), HOST_MAP)

  await t.notThrowsAsync(buildRequiring(cwd, 'busted', { sourcemap: 'inline' }))
})

test('a source map URL whose literal name links outside is refused', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(
    t,
    'literal',
    'module.exports = 1\n//# sourceMappingURL=own.map?v=1'
  )
  symlinkSync(path.join(host, 'secret.txt'), path.join(dir, 'own.map?v=1'))

  await t.throwsAsync(buildRequiring(cwd, 'literal', { sourcemap: 'inline' }), { message: OUTSIDE })
})

test('a build after process.chdir still redacts host quotes', t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'package.json'), `{ "main": ${SECRET} }`)
  const { cwd, dir } = installed(t, 'moved', '')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'moved', main: climbTo(host) })
  )
  const script = `
    const build = require(${JSON.stringify(require.resolve('../../src/compile/build'))})
    process.chdir('/')
    build({ content: "require('moved')", cwd: ${JSON.stringify(cwd)} })
      .catch(error => process.stdout.write(JSON.stringify([error.message, error.errors])))
  `

  const { stdout } = spawnSync(process.execPath, ['-e', script], {
    cwd: freshDir(t),
    encoding: 'utf8'
  })

  t.regex(stdout, OUTSIDE)
  t.false(stdout.includes(SECRET))
})

test('a zip that links outside the install directory is not read', async t => {
  const host = plantSecret(t)
  execFileSync('zip', ['-q', 'host.zip', 'secret.json'], { cwd: host })
  const { cwd, dir } = installed(t, 'zipped', requiring('./own.zip/secret.json'))
  symlinkSync(path.join(host, 'host.zip'), path.join(dir, 'own.zip'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'zipped'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a virtual path in a package cannot tell whether a host file exists', async t => {
  const host = plantSecret(t)
  const messages = await Promise.all(
    ['secret.json', 'missing.json'].map(async file => {
      const specifier = `./${virtualPath(path.join(host, file))}`
      const { cwd } = installed(t, 'prober', requiring(specifier))
      const error = await t.throwsAsync(buildRequiring(cwd, 'prober'))
      return error.errors[0].text.replace(file, '')
    })
  )

  t.regex(messages[0], OUTSIDE)
  t.is(messages[0], messages[1])
})

test('a single letter plugin namespace builds from the install directory', async t => {
  const { cwd } = installed(t, 'uses-virtual', requiring('virtual'))
  const plugin = {
    name: 'letter',
    setup (build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: 'virtual', namespace: 'v' }))
      build.onLoad({ filter: /.*/, namespace: 'v' }, () => ({ contents: "module.exports = 'v'" }))
    }
  }

  await t.notThrowsAsync(
    buildRequiring(cwd, 'uses-virtual', { absWorkingDir: cwd, plugins: [plugin] })
  )
})

test('an alias to a scoped host package bundles it', async t => {
  const project = freshDir(t)
  writePackage(
    path.join(project, 'node_modules', '@scope', 'host'),
    '@scope/host',
    "module.exports = 'from-scoped-host'"
  )
  const { cwd } = installed(t, 'uses-shim', requiring('shim'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-shim', {
    absWorkingDir: project,
    alias: { shim: '@scope/host' }
  })

  t.true(outputFiles[0].text.includes('from-scoped-host'))
})

test('a zip reached through a link esbuild cannot detect is not bundled', async t => {
  const host = plantSecret(t)
  execFileSync('zip', ['-q', 'host.zip', 'secret.json'], { cwd: host })
  const { cwd, dir } = installed(t, 'hidden-zip', requiring('./locked/own.zip/secret.json'))
  const locked = path.join(dir, 'locked')
  mkdirSync(locked)
  symlinkSync(path.join(host, 'host.zip'), path.join(locked, 'own.zip'))
  chmodSync(locked, 0o311)
  t.teardown(() => chmodSync(locked, 0o755))

  const error = await t.throwsAsync(buildRequiring(cwd, 'hidden-zip'))

  assertNoSecret(t, error)
})

test('an alias to a scoped host package does not open its whole scope', async t => {
  const project = freshDir(t)
  const scope = path.join(project, 'node_modules', '@scope')
  writePackage(path.join(scope, 'host'), '@scope/host', 'module.exports = 1')
  writePackage(path.join(scope, 'other'), '@scope/other', `module.exports = '${SECRET}'`)
  const { cwd, dir } = installed(t, 'snoop', requiring('./link.js'))
  symlinkSync(path.join(scope, 'other', 'index.js'), path.join(dir, 'link.js'))

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'snoop', { absWorkingDir: project, alias: { shim: '@scope/host' } })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

for (const [link, twin] of [
  ['s.json', 'S.json'],
  ['S.json', 's.json']
]) {
  caseSensitiveTest(`a link ${link} hidden by ${twin} is not bundled`, async t => {
    const host = plantSecret(t)
    const { cwd, dir } = installed(t, 'twins', requiring(`./${link}`))
    symlinkSync(path.join(host, 'secret.json'), path.join(dir, link))
    writeFileSync(path.join(dir, twin), '{}')

    const error = await t.throwsAsync(buildRequiring(cwd, 'twins')).catch(() => {})

    assertNoSecret(t, error ?? {})
  })
}

const backslashed = target => `./a\\${'..\\'.repeat(32)}${target.slice(1).replaceAll('/', '\\')}`

test('a backslash path into a host zip quotes nothing and reveals no member', async t => {
  const host = plantSecret(t)
  execFileSync('zip', ['-q', 'host.zip', 'secret.txt'], { cwd: host })
  const messages = await Promise.all(
    ['secret.txt', 'missing.txt'].map(async file => {
      const specifier = `${backslashed(path.join(host, 'host.zip'))}/${file}`
      const { cwd, dir } = installed(
        t,
        'zipper',
        `import token from ${JSON.stringify(specifier)} with { type: 'json' }`
      )
      mkdirSync(path.join(dir, 'a'))
      const error = await t.throwsAsync(buildRequiring(cwd, 'zipper'))
      assertNoSecret(t, error)
      return error.errors[0].text.split('a\\')[0]
    })
  )

  t.is(messages[0], messages[1])
})

test('a main field leading into a host zip quotes nothing', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'broken.json'), SECRET)
  execFileSync('zip', ['-q', 'host.zip', 'broken.json'], { cwd: host })
  const main = `${backslashed(path.join(host, 'host.zip')).slice(2)}/broken.json`
  const { cwd, dir } = installed(t, 'zip-main', '')
  mkdirSync(path.join(dir, 'a'))
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'zip-main', main }))

  const error = await t.throwsAsync(buildRequiring(cwd, 'zip-main'))

  assertNoSecret(t, error)
})

test('a missing import written in the snippet keeps its message', async t => {
  const cwd = freshDir(t)

  await t.throwsAsync(buildRequiring(cwd, 'not-installed-anywhere'), {
    message: /not-installed-anywhere/
  })
})

for (const [title, resolved] of [
  ['in its own namespace', { path: 'generated', namespace: 'generated' }],
  ['at a path that is not on disk', { path: path.join(tmpdir(), 'isolated-fn-not-on-disk.js') }]
]) {
  test(`a broken caller plugin module ${title} keeps its message`, async t => {
    const plugin = {
      name: 'broken',
      setup (build) {
        build.onResolve({ filter: /^generated$/ }, () => resolved)
        build.onLoad(
          { filter: /^generated$|not-on-disk/, namespace: resolved.namespace ?? 'file' },
          () => ({
            contents: 'const = broken_by_caller'
          })
        )
      }
    }
    const { cwd } = installed(t, 'uses-generated', requiring('generated'))

    const error = await t.throwsAsync(buildRequiring(cwd, 'uses-generated', { plugins: [plugin] }))

    t.notRegex(error.message, OUTSIDE)
  })
}

test('the longest alias decides whether a caller import enters the install', async t => {
  const host = plantSecret(t)
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('lib/sub')")
  writePackage(path.join(project, 'near'), 'near', 'module.exports = 1')
  const { cwd, dir } = installed(t, 'escaping', '')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'escaping', main: path.relative(dir, path.join(host, 'secret.json')) })
  )
  writePackage(path.join(cwd, 'node_modules', 'plain'), 'plain', 'module.exports = 1')

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'plain', {
      inject: [path.join(project, 'shim.js')],
      alias: { lib: './near', 'lib/sub': dir }
    })
  )

  assertNoSecret(t, error)
})

test('a caller import by name into the install does not trust what it escapes to', async t => {
  const host = plantSecret(t)
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('escaping')")
  const { cwd, dir } = installed(t, 'escaping', '')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'escaping', main: path.relative(dir, path.join(host, 'secret.json')) })
  )

  writePackage(path.join(cwd, 'node_modules', 'plain'), 'plain', 'module.exports = 1')

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'plain', {
      inject: [path.join(project, 'shim.js')],
      nodePaths: [path.join(cwd, 'node_modules')]
    })
  )

  assertNoSecret(t, error)
})

test('an extensionless alias does not open its same named siblings', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), 'module.exports = 1')
  writeFileSync(path.join(project, 'shim.json'), JSON.stringify({ secret: SECRET }))
  const { cwd, dir } = installed(t, 'sibling', requiring('./link.json'))
  symlinkSync(path.join(project, 'shim.json'), path.join(dir, 'link.json'))

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'sibling', { absWorkingDir: project, alias: { shim: './shim' } })
  )

  assertNoSecret(t, error)
})

test('a backslash path hidden by a suffix is refused before it is looked up', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'suffixed', '')
  const specifier = `${backslashed(path.join(host, 'host.zip'))}/secret.txt?\\${backslashed(
    path.join(dir, 'a')
  ).slice(4)}\\b`
  writeFileSync(path.join(dir, 'index.js'), requiring(specifier))
  mkdirSync(path.join(dir, 'a'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'suffixed'))

  t.true(error.errors[0].text.startsWith("Dependency './a"))
})

test('a plugin path reached through a link is bundled', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'real.js'), "module.exports = 'from-linked-plugin'")
  symlinkSync(path.join(project, 'real.js'), path.join(project, 'link.js'))
  const plugin = {
    name: 'linking',
    setup (build) {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: path.join(project, 'link.js') }))
    }
  }
  const { cwd } = installed(t, 'uses-virtual', requiring('virtual'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-virtual', { plugins: [plugin] })

  t.true(outputFiles[0].text.includes('from-linked-plugin'))
})

const guardFor = t => {
  const cwd = freshDir(t)
  return createReadGuard({
    entry: path.join(cwd, 'index.js'),
    specifiers: new Set(),
    cwd,
    options: {}
  })
}

test('a drive letter path is never taken for a plugin namespace', t => {
  const file = 'C:/host/secret.js'
  const { verify, redact } = guardFor(t)

  t.throws(() => verify({ metafile: { inputs: { [file]: { imports: [] } } } }), {
    message: OUTSIDE
  })
  t.throws(() => redact({ errors: [{ location: { file } }] }), { message: OUTSIDE })
})

test('an extensionless alias follows the caller resolve extensions', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.cjs'), "module.exports = 'from-cjs-shim'")
  const { cwd } = installed(t, 'uses-shim', requiring('shim'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-shim', {
    absWorkingDir: project,
    alias: { shim: './shim' },
    resolveExtensions: ['.cjs', '.js']
  })

  t.true(outputFiles[0].text.includes('from-cjs-shim'))
})

test('a caller linked package shadowing an installed one keeps its own files', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('lib')")
  writePackage(path.join(project, 'store', 'lib'), 'lib', "module.exports = 'from-caller-lib'")
  mkdirSync(path.join(project, 'node_modules'))
  symlinkSync(path.join(project, 'store', 'lib'), path.join(project, 'node_modules', 'lib'))
  const { cwd } = installed(t, 'lib', 'module.exports = 1')

  const { outputFiles } = await buildRequiring(cwd, 'lib', {
    inject: [path.join(project, 'shim.js')],
    nodePaths: [path.join(cwd, 'node_modules')]
  })

  t.true(outputFiles[0].text.includes('from-caller-lib'))
})

const hoistedProject = t => {
  const project = freshDir(t)
  const nodePath = path.join(project, 'apps', 'api', 'node_modules')
  writePackage(path.join(nodePath, 'direct'), 'direct', "module.exports = require('hoisted')('en')")
  const hoisted = path.join(project, 'node_modules', 'hoisted')
  writePackage(hoisted, 'hoisted', "module.exports = lang => require('./langs/lang-' + lang)")
  mkdirSync(path.join(hoisted, 'langs'))
  writeFileSync(path.join(hoisted, 'langs', 'lang-en.js'), "module.exports = 'hoisted-english'")
  return nodePath
}

test('a computed require in a hoisted dependency of a host package bundles', async t => {
  const { content } = await compile("() => require('direct')", {
    tmpdir: freshDir(t),
    nodePaths: [hoistedProject(t)]
  })

  t.true(content.includes('hoisted-english'))
})

const suffixedExports = (t, file) => {
  const host = plantSecret(t)
  const target = `./${virtualPath(path.join(host, file))}`
  const depth = target.split('/').length - 1
  const exported = `${'a/'.repeat(depth)}h`
  const { cwd, dir } = installed(t, 'evil', '')
  writeFileSync(path.join(dir, 'own.json'), '{}')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'evil', exports: { '.': './index.js', [`./${exported}`]: target } })
  )
  return { cwd, dir, specifier: `evil/${exported}?${'/..'.repeat(depth)}/own.json` }
}

for (const [file, attributes] of [
  ['secret.json', ''],
  ['secret.txt', " with { type: 'text' }"],
  ['broken.json', '']
]) {
  test(`a suffix cannot disguise a virtual path to ${file}`, async t => {
    const { cwd, dir, specifier } = suffixedExports(t, file)
    writeFileSync(
      path.join(dir, 'index.js'),
      `import value from ${JSON.stringify(specifier)}${attributes}; export default value`
    )

    const error = await t.throwsAsync(buildRequiring(cwd, 'evil'))

    assertNoSecret(t, error)
  })
}

test('a suffix cannot disguise a link esbuild cannot detect', async t => {
  const host = plantSecret(t)
  const depth = 8
  const exported = `${'a/'.repeat(depth)}h`
  const { cwd, dir } = installed(t, 'hider', '')
  writeFileSync(path.join(dir, 'own.json'), '{}')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'hider',
      exports: { '.': './index.js', [`./${exported}`]: './locked/link.json' }
    })
  )
  writeFileSync(
    path.join(dir, 'index.js'),
    requiring(`hider/${exported}?${'/..'.repeat(depth + 1)}/own.json`)
  )
  const locked = path.join(dir, 'locked')
  mkdirSync(locked)
  symlinkSync(path.join(host, 'secret.json'), path.join(locked, 'link.json'))
  chmodSync(locked, 0o311)
  t.teardown(() => chmodSync(locked, 0o755))

  const error = await t.throwsAsync(buildRequiring(cwd, 'hider'))

  assertNoSecret(t, error)
})

test('imports with a suffix or an attribute still build', async t => {
  const { cwd, dir } = installed(
    t,
    'labelled',
    "import a from './data.json'; import b from './data.json' with { type: 'json' }; import c from './code.js?raw'; import d from './code.js#frag'; export default [a, b, c, d]"
  )
  writeFileSync(path.join(dir, 'data.json'), '{}')
  writeFileSync(path.join(dir, 'code.js'), "export default 'own-code'")

  const { outputFiles } = await buildRequiring(cwd, 'labelled')

  t.true(outputFiles[0].text.includes('own-code'))
})

const subpathProject = t => {
  const project = freshDir(t)
  const nodePath = path.join(project, 'apps', 'api', 'node_modules')
  writePackage(
    path.join(nodePath, 'mapped'),
    'mapped',
    "module.exports = [require('#dep'), require('#own/file')]",
    { imports: { '#dep': { default: 'hoisted' }, '#own/*': './lib/*.js' } }
  )
  mkdirSync(path.join(nodePath, 'mapped', 'lib'))
  writeFileSync(path.join(nodePath, 'mapped', 'lib', 'file.js'), "module.exports = 'own-file'")
  writePackage(
    path.join(project, 'node_modules', 'hoisted'),
    'hoisted',
    "module.exports = 'hoisted-by-subpath'"
  )
  return nodePath
}

test('subpath imports of a host package bundle', async t => {
  const nodePath = subpathProject(t)

  const { content } = await compile("() => require('mapped')", {
    tmpdir: freshDir(t),
    nodePaths: [nodePath]
  })

  t.true(content.includes('hoisted-by-subpath'))
  t.true(content.includes('own-file'))
})

test('a subpath import of a caller file reaches the files next to it', async t => {
  const project = freshDir(t)
  writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({ name: 'caller', imports: { '#near/*': './near/*.js' } })
  )
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('#near/next')")
  mkdirSync(path.join(project, 'near'))
  writeFileSync(path.join(project, 'near', 'next.js'), "module.exports = 'caller-near'")
  const { cwd } = installed(t, 'plain', 'module.exports = 1')

  const { outputFiles } = await buildRequiring(cwd, 'plain', {
    inject: [path.join(project, 'shim.js')]
  })

  t.true(outputFiles[0].text.includes('caller-near'))
})

test('a zip member hidden behind a suffix is not bundled', async t => {
  const host = plantSecret(t)
  execFileSync('zip', ['-q', 'host.zip', 'secret.txt'], { cwd: host })
  const { cwd, dir } = installed(t, 'zipsuffix', '')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'zipsuffix',
      exports: { '.': './index.js', './h': './locked/own.zip/secret.txt' }
    })
  )
  writeFileSync(
    path.join(dir, 'index.js'),
    "import value from 'zipsuffix/h?/../../own.json' with { type: 'text' }; export default value"
  )
  const locked = path.join(dir, 'locked')
  mkdirSync(locked)
  writeFileSync(path.join(locked, 'own.json'), '{}')
  symlinkSync(path.join(host, 'host.zip'), path.join(locked, 'own.zip'))
  chmodSync(locked, 0o311)
  t.teardown(() => chmodSync(locked, 0o755))

  const error = await t.throwsAsync(buildRequiring(cwd, 'zipsuffix'))

  assertNoSecret(t, error)
})

test('a hash in the install path does not make a sibling directory count', async t => {
  const parent = freshDir(t)
  const cwd = path.join(parent, 'call#1')
  mkdirSync(path.join(parent, 'call'))
  writePackage(path.join(cwd, 'node_modules', 'plain'), 'plain', "module.exports = 'own-hash'")

  const { outputFiles } = await buildRequiring(cwd, 'plain', { absWorkingDir: parent })

  t.true(outputFiles[0].text.includes('own-hash'))
})

test('a broken host manifest behind a virtual decoy quotes nothing', async t => {
  const host = plantSecret(t)
  mkdirSync(path.join(host, 'pkg'))
  writeFileSync(path.join(host, 'pkg', 'package.json'), SECRET)
  writeFileSync(path.join(host, 'pkg', 'index.js'), '')
  const target = virtualPath(path.join(host, 'pkg'))
  const { cwd, dir } = installed(t, 'decoy', '')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'decoy', main: target }))
  mkdirSync(path.join(dir, target), { recursive: true })
  writeFileSync(path.join(dir, target, 'package.json'), '{}')

  const error = await t.throwsAsync(buildRequiring(cwd, 'decoy'))

  assertNoSecret(t, error)
})

test('a caller tsconfig path to a file outside the install bundles', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('mapped-lib')")
  writeFileSync(path.join(project, 'mapped.js'), "module.exports = 'from-tsconfig-path'")
  writeFileSync(
    path.join(project, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'mapped-lib': ['./mapped.js'] } } })
  )
  const { cwd } = installed(t, 'plain', 'module.exports = 1')

  const { outputFiles } = await buildRequiring(cwd, 'plain', {
    inject: [path.join(project, 'shim.js')],
    tsconfig: path.join(project, 'tsconfig.json')
  })

  t.true(outputFiles[0].text.includes('from-tsconfig-path'))
})

test('a subpath import of a caller file opens only the target it names', async t => {
  const project = freshDir(t)
  writeFileSync(
    path.join(project, 'package.json'),
    JSON.stringify({ name: 'caller', imports: { '#near': './near.js', '#all/*': './*' } })
  )
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('#near')")
  writeFileSync(path.join(project, 'near.js'), 'module.exports = 1')
  writeFileSync(path.join(project, 'secret.json'), JSON.stringify({ secret: SECRET }))
  const { cwd, dir } = installed(t, 'peeker', requiring('./link.json'))
  symlinkSync(path.join(project, 'secret.json'), path.join(dir, 'link.json'))

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'peeker', { inject: [path.join(project, 'shim.js')] })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller import prefers a file over a directory of the same name', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('./lib')")
  writeFileSync(path.join(project, 'lib.js'), "module.exports = 'from-lib-file'")
  mkdirSync(path.join(project, 'lib'))
  writeFileSync(path.join(project, 'lib', 'index.js'), "module.exports = 'from-lib-dir'")
  const { cwd } = installed(t, 'plain', 'module.exports = 1')

  const { outputFiles } = await buildRequiring(cwd, 'plain', {
    inject: [path.join(project, 'shim.js')]
  })

  t.true(outputFiles[0].text.includes('from-lib-file'))
})

test('a package directory named like a zip still builds', async t => {
  const { cwd, dir } = installed(t, 'zippy', "module.exports = require('./data.zip/inner')")
  mkdirSync(path.join(dir, 'data.zip'))
  writeFileSync(path.join(dir, 'data.zip', 'inner.js'), "module.exports = 'zip-named-dir'")

  const { outputFiles } = await buildRequiring(cwd, 'zippy')

  t.true(outputFiles[0].text.includes('zip-named-dir'))
})

for (const [title, imported] of [
  ['the filesystem root', () => '/'],
  ['a host file', host => path.join(host, 'secret.json')]
]) {
  test(`an import inside a data URL cannot make ${title} trusted`, async t => {
    const host = plantSecret(t)
    const specifier = imported(host)
    const trusting = `data:text/javascript,try{require(${JSON.stringify(specifier)})}catch{}`
    const { cwd, dir } = installed(
      t,
      'truster',
      `import ${JSON.stringify(trusting)}; import x from './c0'; export default x`
    )
    const links = 40
    for (let link = 0; link < links; link++) {
      const next = link + 1 === links ? './inner' : `./c${link + 1}`
      writeFileSync(path.join(dir, `c${link}.js`), `import x from '${next}'; export default x`)
    }
    mkdirSync(path.join(dir, 'inner'))
    writeFileSync(
      path.join(dir, 'inner', 'package.json'),
      JSON.stringify({
        main: path.relative(path.join(dir, 'inner'), path.join(host, 'secret.json'))
      })
    )

    const error = await t.throwsAsync(buildRequiring(cwd, 'truster'))

    assertNoSecret(t, error)
  })
}

for (const name of ['secret', 'absent']) {
  test(`a link error does not say whether a host file exports ${name}`, async t => {
    const host = plantSecret(t)
    const { cwd, dir } = installed(
      t,
      'asker',
      `import { ${name} } from './inner'; export default ${name}`
    )
    mkdirSync(path.join(dir, 'inner'))
    writeFileSync(
      path.join(dir, 'inner', 'package.json'),
      JSON.stringify({
        main: path.relative(path.join(dir, 'inner'), path.join(host, 'secret.json'))
      })
    )

    const error = await t.throwsAsync(buildRequiring(cwd, 'asker'))

    t.deepEqual(
      error.errors.map(({ text }) => text),
      ['A dependency import resolves outside the install directory']
    )
  })
}

test('a file named like a glob does not widen what a host import opens', async t => {
  const host = plantSecret(t)
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('starred')")
  const { cwd, dir } = installed(t, 'starred', '')
  const main = `${'../'.repeat(30)}${path.join(host, 'x*').slice(1)}`
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'starred', main }))
  writeFileSync(path.join(host, 'x*'), 'module.exports = 1')

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'starred', {
      inject: [path.join(project, 'shim.js')],
      nodePaths: [path.join(cwd, 'node_modules')]
    })
  )

  assertNoSecret(t, error)
})

test('a package cannot read a file that a caller module also imports', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('./shared.json')")
  writeFileSync(path.join(project, 'shared.json'), JSON.stringify({ secret: SECRET }))
  const { cwd, dir } = installed(t, 'sharer', requiring('./inner'))
  mkdirSync(path.join(dir, 'inner'))
  writeFileSync(
    path.join(dir, 'inner', 'package.json'),
    JSON.stringify({
      main: path.relative(path.join(dir, 'inner'), path.join(project, 'shared.json'))
    })
  )

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'sharer', { inject: [path.join(project, 'shim.js')] })
  )

  t.regex(error.message, OUTSIDE)
})

const verifyInputs = (t, inputs) => guardFor(t).verify({ metafile: { inputs } })

const hostFile = t => {
  const file = path.join(freshDir(t), 'host.js')
  writeFileSync(file, '')
  return file
}

test('an import written in a data URL is judged as a package import', t => {
  const target = hostFile(t)
  const importer = hostFile(t)
  const hostOwn = {
    [importer]: { imports: [{ path: target }, { path: importer }] },
    [target]: { imports: [] }
  }

  t.notThrows(() => verifyInputs(t, hostOwn))
  t.throws(
    () =>
      verifyInputs(t, {
        ...hostOwn,
        '<data:text/javascript,1>': { imports: [{ path: target }] }
      }),
    { message: OUTSIDE }
  )
})

test('only a glob pattern of a host file opens the files it names', t => {
  const target = hostFile(t)
  const pattern = `./${path.relative(path.dirname(target), target).slice(0, 1)}*`
  const inputsWith = external => {
    const importer = path.join(path.dirname(target), 'importer.js')
    writeFileSync(importer, '')
    return {
      [importer]: { imports: [{ path: pattern, external }] },
      [target]: { imports: [] }
    }
  }

  t.notThrows(() => verifyInputs(t, inputsWith(true)))
  t.throws(() => verifyInputs(t, inputsWith(false)), { message: OUTSIDE })
})

const appWithSecret = t => {
  const app = freshDir(t)
  mkdirSync(path.join(app, 'config'))
  writeFileSync(path.join(app, 'config', 'secret.json'), JSON.stringify({ secret: SECRET }))
  writeFileSync(path.join(app, 'index.js'), 'module.exports = 1')
  return app
}

test.serial('a snippet with no dependencies cannot glob the application', async t => {
  const app = appWithSecret(t)
  const previous = process.cwd()
  process.chdir(app)
  t.teardown(() => process.chdir(previous))

  const error = await t.throwsAsync(
    compile("n => require('./' + n + '.json')", { tmpdir: freshDir(t) })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a snippet cannot glob the install directory it was not given by name', async t => {
  const { cwd } = installed(t, 'plain', 'module.exports = 1')

  const error = await t.throwsAsync(
    build({ content: "module.exports = n => require('./node_modules/' + n)", cwd })
  )

  t.regex(error.message, OUTSIDE)
})

const deepExport = `${Array.from({ length: 30 }, (_, index) => index).join('/')}`

for (const [marker, landing] of [
  ['?', 'the filesystem root'],
  ['#', 'the filesystem root'],
  ['?', 'a host file'],
  ['?', 'a nodePaths file']
]) {
  test(`a ${marker} suffix reaching ${landing} cannot make a package file a caller file`, async t => {
    const host = plantSecret(t)
    const { cwd, dir } = installed(t, 'relabel', "module.exports = require('./entry')")
    const nodePath = freshDir(t)
    writeFileSync(path.join(nodePath, 'own.js'), '')
    const landings = {
      'the filesystem root': '',
      'a host file': `${host}/secret.json`,
      'a nodePaths file': `${nodePath}/own.js`
    }
    const suffixed = `relabel/${deepExport}${marker}${'/..'.repeat(29)}${landings[landing]}`
    writeFileSync(path.join(dir, 'entry.js'), requiring(suffixed))
    writeFileSync(path.join(dir, 'a.js'), requiring('escaping'))
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'relabel',
        exports: { '.': './index.js', [`./${deepExport}`]: './a.js' }
      })
    )
    const escaping = path.join(cwd, 'node_modules', 'escaping')
    mkdirSync(escaping)
    writeFileSync(
      path.join(escaping, 'package.json'),
      JSON.stringify({
        name: 'escaping',
        main: path.relative(escaping, path.join(host, 'secret.json'))
      })
    )

    const error = await t.throwsAsync(buildRequiring(cwd, 'relabel', { nodePaths: [nodePath] }))

    assertNoSecret(t, error)
  })
}

test('a package glob cannot reach files a host package glob opens', async t => {
  const project = freshDir(t)
  const nodePath = path.join(project, 'app', 'node_modules')
  writePackage(
    path.join(nodePath, 'i18n'),
    'i18n',
    "module.exports = lang => require('../../config/' + lang + '.json')"
  )
  mkdirSync(path.join(project, 'app', 'config'))
  writeFileSync(path.join(project, 'app', 'config', 'en.json'), '{}')
  writeFileSync(path.join(project, 'app', 'config', 'keys.js'), `module.exports = '${SECRET}'`)
  const { cwd, dir } = installed(t, 'climber', '')
  const climb = path.relative(dir, path.join(project, 'app', 'config'))
  writeFileSync(
    path.join(dir, 'index.js'),
    `require('i18n'); module.exports = n => require('${climb}/' + n + '.js')`
  )

  const error = await t.throwsAsync(
    build({
      content: "module.exports = () => require('climber')",
      cwd,
      nodePaths: [nodePath]
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller file imported with a suffix keeps its outside imports', async t => {
  const project = freshDir(t)
  writeFileSync(path.join(project, 'shim.js'), "module.exports = require('./w.js?inline')")
  writeFileSync(path.join(project, 'w.js'), "module.exports = require('./next')")
  writeFileSync(path.join(project, 'next.js'), "module.exports = 'after-suffix'")
  const { cwd } = installed(t, 'plain', 'module.exports = 1')

  const { outputFiles } = await buildRequiring(cwd, 'plain', {
    inject: [path.join(project, 'shim.js')]
  })

  t.true(outputFiles[0].text.includes('after-suffix'))
})

test('a plugin module that is not on disk imports from the directory it names', async t => {
  const callerDir = freshDir(t)
  writeFileSync(path.join(callerDir, 'helper.js'), "module.exports = 'named-dir-helper'")
  const plugin = {
    name: 'virtual-file',
    setup (build) {
      build.onResolve({ filter: /^generated$/ }, () => ({
        path: path.join(callerDir, 'not-on-disk.js')
      }))
      build.onLoad({ filter: /not-on-disk/ }, () => ({
        contents: "module.exports = require('./helper')",
        resolveDir: callerDir
      }))
    }
  }
  const { cwd } = installed(t, 'uses-generated', requiring('generated'))

  const { outputFiles } = await buildRequiring(cwd, 'uses-generated', { plugins: [plugin] })

  t.true(outputFiles[0].text.includes('named-dir-helper'))
})

const linkedCallerDir = t => {
  const real = freshDir(t)
  writeFileSync(path.join(real, 'shim.js'), "export const injected = require('./dep.js')")
  writeFileSync(path.join(real, 'dep.js'), "module.exports = 'injected-dep'")
  mkdirSync(path.join(real, 'folder'))
  writeFileSync(path.join(real, 'folder', 'index.js'), "export const injected = 'injected-dep'")
  const link = path.join(freshDir(t), 'link')
  symlinkSync(real, link, 'dir')
  return { real, link }
}

for (const [title, injectOf] of [
  ['through a linked directory', ({ link }) => path.join(link, 'shim.js')],
  ['without an extension', ({ real }) => path.join(real, 'shim')],
  ['as a directory', ({ real }) => path.join(real, 'folder')],
  ['by bare file name', () => 'shim.js']
]) {
  test(`a file injected ${title} is the caller's`, async t => {
    const caller = linkedCallerDir(t)
    const inject = [injectOf(caller)]

    const { outputFiles } = await build({
      content: 'module.exports = injected',
      cwd: freshDir(t),
      esbuild: { inject, absWorkingDir: caller.real }
    })

    t.true(outputFiles[0].text.includes('injected-dep'))
  })
}

test('an error in a tsconfig reached through a link is reported as is', async t => {
  const { real, link } = linkedCallerDir(t)
  writeFileSync(path.join(real, 'tsconfig.json'), '{ "compilerOptions": {')

  const error = await t.throwsAsync(
    build({
      content: 'module.exports = 1',
      cwd: freshDir(t),
      esbuild: { tsconfig: path.join(link, 'tsconfig.json') }
    })
  )

  t.notRegex(error.message, OUTSIDE)
  t.regex(error.errors[0].location.file, /tsconfig\.json$/)
})

const mapping = (t, comment) => installed(t, 'mapping', `module.exports = 1\n${comment}\n`)

for (const [title, commentOf] of [
  ['a block comment', url => `/*# sourceMappingURL=${url} */`],
  ['a block comment holding a line separator', url => `/*# sourceMappingURL=a\u2028/${url} */`],
  ['the older @ marker', url => `//@ sourceMappingURL=${url}`],
  [
    'a comment right after another one',
    url => `/*# sourceMappingURL=a*//*# sourceMappingURL=${url}*/`
  ]
]) {
  test(`a source map named in ${title} cannot leave the install directory`, async t => {
    const host = plantSecret(t)
    writeFileSync(path.join(host, 'app.js.map'), HOST_MAP)
    const { cwd, dir } = mapping(t, '')
    const url = path.relative(dir, path.join(host, 'app.js.map'))
    writeFileSync(path.join(dir, 'index.js'), `module.exports = 1\n${commentOf(url)}\n`)

    const error = await t.throwsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

for (const [url, file] of [
  ['vendors~main.js.map', 'vendors~main.js.map'],
  ['chunk(1),!.js.map', 'chunk(1),!.js.map'],
  ['./maps/.hidden.js.map', 'maps/.hidden.js.map'],
  ['my%20file.js.map', 'my file.js.map'],
  ["'", "'"]
]) {
  test(`a package naming its source map ${url} builds`, async t => {
    const { cwd, dir } = mapping(t, `//# sourceMappingURL=${url}`)
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    writeFileSync(path.join(dir, file), HOST_MAP)

    await t.notThrowsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }))
  })
}

test('a package closing a block comment right after its source map name builds', async t => {
  const { cwd, dir } = mapping(t, '/*# sourceMappingURL=index.js.map*/')
  writeFileSync(path.join(dir, 'index.js.map'), HOST_MAP)

  await t.notThrowsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }))
})

test('a source map comment inside a string does not fail the build', async t => {
  const { cwd } = mapping(t, "module.exports = url => '/*# sourceMappingURL=' + url + ' */'")

  await t.notThrowsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }))
})

for (const [title, url] of [
  ['an escape that decodes to nothing', '%'],
  ['an escaped separator', '..%2f..%2f..%2fapp.js.map']
]) {
  test(`a source map URL with ${title} is refused`, async t => {
    const { cwd } = mapping(t, `//# sourceMappingURL=${url}`)

    const error = await t.throwsAsync(buildRequiring(cwd, 'mapping', { sourcemap: 'inline' }), {
      message: OUTSIDE
    })

    t.is(error.errors[0].pluginName, 'isolated-function:guard-reads')
  })
}

test('source maps are only checked when the caller turns them on', async t => {
  const { cwd } = mapping(t, '//# sourceMappingURL=../../../../../app.js.map')

  await t.notThrowsAsync(buildRequiring(cwd, 'mapping'))
})

test('a source map in a nodePaths file is the caller own', async t => {
  const shared = freshDir(t)
  writePackage(
    path.join(shared, 'preinstalled'),
    'preinstalled',
    'module.exports = 1\n//# sourceMappingURL=../../app.js.map'
  )

  await t.notThrowsAsync(
    build({
      content: "module.exports = () => require('preinstalled')",
      cwd: freshDir(t),
      nodePaths: [shared],
      esbuild: { sourcemap: 'inline' }
    })
  )
})

test('a package file behind a $$virtual main is refused', async t => {
  const host = plantSecret(t)
  const target = virtualPath(`${host}/secret.json`).replace('__virtual__', () => '$$virtual')
  const { cwd, dir } = installed(t, 'virtual', '')
  writePackage(dir, 'virtual', '', { main: target })
  mkdirSync(path.dirname(path.join(dir, target)), { recursive: true })
  writeFileSync(path.join(dir, target), '"decoy"')

  const error = await t.throwsAsync(buildRequiring(cwd, 'virtual'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a module a browser build disables still builds', async t => {
  const { cwd, dir } = installed(
    t,
    'trimmed',
    "module.exports = [require('./skip'), require('gone')]"
  )
  writePackage(dir, 'trimmed', "module.exports = [require('./skip'), require('gone')]", {
    browser: { './skip.js': false, gone: false }
  })
  writeFileSync(path.join(dir, 'skip.js'), 'module.exports = 1')

  await t.notThrowsAsync(buildRequiring(cwd, 'trimmed', { platform: 'browser' }))
})

test('a node: module this runtime does not know is left to it', async t => {
  const { outputFiles } = await build({
    content: "module.exports = () => require('node:' + 'from-a-newer-node')",
    cwd: freshDir(t)
  })

  t.true(outputFiles[0].text.includes('node:from-a-newer-node'))
})

test('the snippet itself is refused at resolve time when the install directory is missing', async t => {
  const host = plantSecret(t)
  const cwd = path.join(freshDir(t), 'missing')

  const error = await t.throwsAsync(
    build({ content: requiring(path.join(host, 'secret.json')), cwd })
  )

  t.regex(error.errors[0].text, /^Dependency '.*' resolves outside/)
})

test('a snippet cannot glob through an index.js linked out of its directory', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'index.js'), '')
  const cwd = freshDir(t)
  symlinkSync(path.join(host, 'index.js'), path.join(cwd, 'index.js'))
  writeFileSync(path.join(cwd, 'own.json'), JSON.stringify(SECRET))

  const error = await t.throwsAsync(
    build({ content: "module.exports = name => require('./' + name + '.json')", cwd })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller virtual module may follow a link inside the install', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'linked-file', '')
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))
  const plugin = {
    name: 'virtual',
    setup: build => {
      build.onResolve({ filter: /^virtual$/ }, () => ({ path: 'virtual', namespace: 'caller' }))
      build.onLoad({ filter: /.*/, namespace: 'caller' }, () => ({
        contents: requiring(path.join(dir, 'link.json')),
        resolveDir: cwd
      }))
    }
  }

  await t.notThrowsAsync(buildRequiring(cwd, 'virtual', { plugins: [plugin] }))
})

test('a plugin transforming a package file does not open outer packages to it', async t => {
  const outer = freshDir(t)
  writePackage(path.join(outer, 'node_modules', 'other'), 'other', `module.exports = '${SECRET}'`)
  const cwd = path.join(outer, 'call')
  const dir = path.join(cwd, 'node_modules', 'mine')
  writePackage(dir, 'mine', "module.exports = require('other')")
  const transform = {
    name: 'transform',
    setup: build =>
      build.onLoad({ filter: /mine[\\/]index\.js$/ }, ({ path: file }) => ({
        contents: readFileSync(file, 'utf8'),
        resolveDir: path.dirname(file)
      }))
  }

  const error = await t.throwsAsync(buildRequiring(cwd, 'mine', { plugins: [transform] }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller alias subpath into the install is judged as an install path', async t => {
  const host = plantSecret(t)
  const parent = path.join(freshDir(t), 'parent')
  const cwd = path.join(parent, 'call')
  const dir = path.join(cwd, 'node_modules', 'linked-file')
  writePackage(dir, 'linked-file', '')
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))
  const shim = path.join(freshDir(t), 'shim.js')
  writeFileSync(shim, requiring('up/call/node_modules/linked-file/link.json'))

  const error = await t.throwsAsync(
    build({ content: requiring('shim'), cwd, esbuild: { alias: { shim, up: parent } } })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a caller file keeps its own link error', async t => {
  const caller = path.join(freshDir(t), 'caller.js')
  writeFileSync(caller, 'export const present = 1')
  const plugin = {
    name: 'caller',
    setup: build => build.onResolve({ filter: /^caller$/ }, () => ({ path: caller }))
  }

  const error = await t.throwsAsync(
    build({
      content: "import { absent } from 'caller'; export default absent",
      cwd: freshDir(t),
      esbuild: { plugins: [plugin] }
    })
  )

  t.regex(error.message, /No matching export/)
})

test('a warning never quotes a host file', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'twice.json'), `{ "${SECRET}": 1, "${SECRET}": 2 }`)
  const { cwd, dir } = installed(t, 'warned', '')
  symlinkSync(path.join(host, 'twice.json'), path.join(cwd, 'twice.json'))
  writeFileSync(path.join(dir, 'index.js'), "require('../../twice.json'); require('nowhere')")

  const error = await t.throwsAsync(buildRequiring(cwd, 'warned'))

  assertNoSecret(t, error)
})

test('a miscased node_modules outside the install is the caller own', async t => {
  const shared = path.join(freshDir(t), 'NODE_MODULES')
  writePackage(path.join(shared, 'preinstalled'), 'preinstalled', 'module.exports = 1')

  await t.notThrowsAsync(
    build({
      content: "module.exports = () => require('preinstalled')",
      cwd: freshDir(t),
      nodePaths: [shared]
    })
  )
})

const callerZip = t => {
  const dir = freshDir(t)
  writePackage(path.join(dir, 'modules', 'zipped-pkg'), 'zipped-pkg', "module.exports = 'zipped'")
  execFileSync('zip', ['-qr', 'own.zip', 'modules'], { cwd: dir })
  rmSync(path.join(dir, 'modules'), { recursive: true })
  const link = path.join(freshDir(t), 'link')
  symlinkSync(dir, link, 'dir')
  return path.join(link, 'own.zip', 'modules')
}

for (const [title, optionsOf] of [
  ['in nodePaths', modules => ({ nodePaths: [modules] })],
  ['aliased', modules => ({ esbuild: { alias: { 'zipped-pkg': `${modules}/zipped-pkg` } } })]
]) {
  test(`a zip member ${title} outside the install is the caller own`, async t => {
    const { outputFiles } = await build({
      content: requiring('zipped-pkg'),
      cwd: freshDir(t),
      ...optionsOf(callerZip(t))
    })

    t.true(outputFiles[0].text.includes('zipped'))
  })
}

test('a caller zip does not open a member beside the configured one', async t => {
  const modules = callerZip(t)
  const { cwd } = installed(t, 'reaches', requiring(`${modules}/zipped-pkg/index.js`))

  await t.throwsAsync(
    build({
      content: requiring('reaches'),
      cwd,
      esbuild: { alias: { other: `${modules}/other` } }
    }),
    { message: OUTSIDE }
  )
})

test('labels stay relative to the working directory after process.chdir', t => {
  const { cwd } = installed(t, 'moved', 'module.exports = 1')
  const from = freshDir(t)
  const to = path.join(from, 'a', 'b', 'c')
  mkdirSync(to, { recursive: true })
  const script = `
    const build = require(${JSON.stringify(require.resolve('../../src/compile/build'))})
    const run = () => build({ content: "require('moved')", cwd: ${JSON.stringify(cwd)} })
    run()
      .then(() => process.chdir(${JSON.stringify(to)}))
      .then(run)
      .then(() => process.stdout.write('built'), error => process.stdout.write(error.message))
  `

  const { stdout } = spawnSync(process.execPath, ['-e', script], { cwd: from, encoding: 'utf8' })

  t.is(stdout, 'built')
})

test('a working directory reached through a link builds', async t => {
  const { cwd } = installed(t, 'own', 'module.exports = 1')
  const deep = path.join(freshDir(t), 'a', 'b', 'c')
  mkdirSync(deep, { recursive: true })
  const link = path.join(freshDir(t), 'link')
  symlinkSync(deep, link, 'dir')

  await t.notThrowsAsync(buildRequiring(cwd, 'own', { absWorkingDir: link }))
})

test('a caller asking to preserve symlinks cannot change how packages resolve', async t => {
  const { cwd } = installed(t, 'plain', '')
  const store = path.join(cwd, 'node_modules', '.store', 'linked', 'node_modules')
  writePackage(path.join(store, 'linked'), 'linked', "module.exports = require('sibling')")
  writePackage(path.join(store, 'sibling'), 'sibling', "module.exports = 'from-store'")
  symlinkSync(path.join(store, 'linked'), path.join(cwd, 'node_modules', 'linked'), 'dir')

  const { outputFiles } = await buildRequiring(cwd, 'linked', { preserveSymlinks: true })

  t.true(outputFiles[0].text.includes('from-store'))
})

test('a file name that reads as a suffixed link is judged as the link too', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'suffixed', "module.exports = require('./data%23one.js')")
  writeFileSync(path.join(dir, 'data#one.js'), 'module.exports = 1')
  writeFileSync(path.join(dir, 'index.js'), "module.exports = require('./data#one.js')")
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'data'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'suffixed'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

caseInsensitiveTest('an uppercase node_modules spelled with a long s is refused', async t => {
  const { cwd, dir } = installed(t, 'longs', requiring('../../Node_module\u017f/longs/own'))
  writeFileSync(path.join(dir, 'own.js'), 'module.exports = 1')

  await t.throwsAsync(buildRequiring(cwd, 'longs'), { message: OUTSIDE })
})

test('an install directory holding a line separator keeps the guard', async t => {
  const host = plantSecret(t)
  const cwd = path.join(freshDir(t), 'a\u2028b')
  const dir = path.join(cwd, 'node_modules', 'odd')
  writePackage(dir, 'odd', "module.exports = require('./own')")
  writeFileSync(path.join(dir, 'own.js'), "module.exports = 'own-file'")

  const { outputFiles } = await buildRequiring(cwd, 'odd')
  t.true(outputFiles[0].text.includes('own-file'))

  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))
  writeFileSync(path.join(dir, 'index.js'), "module.exports = require('./link.json')")
  const error = await t.throwsAsync(buildRequiring(cwd, 'odd'))
  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a package injected by name is resolved as a package', async t => {
  const caller = freshDir(t)
  const dir = path.join(caller, 'node_modules', 'shim-pkg')
  writePackage(dir, 'shim-pkg', "export const injected = 'injected-package'")

  const { outputFiles } = await build({
    content: 'module.exports = injected',
    cwd: freshDir(t),
    esbuild: { absWorkingDir: caller, inject: ['shim-pkg'] }
  })

  t.true(outputFiles[0].text.includes('injected-package'))
})

const commented = url => `module.exports = 1\n//# sourceMappingURL=${url}\n`

const dataModule = source => `data:text/javascript,${encodeURIComponent(source)}`

const base64Module = source =>
  `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`

for (const [title, sourceOf] of [
  ['the snippet', url => ({ content: commented(url) })],
  ['a data URL in the snippet', url => ({ content: requiring(dataModule(commented(url))) })],
  ['a data URL in a package', url => ({ index: requiring(dataModule(commented(url))) })],
  ['a base64 data URL in a package', url => ({ index: requiring(base64Module(commented(url))) })],
  [
    'a data URL with a stray byte escape',
    url => ({ index: requiring(`${dataModule(commented(url))}//%ff`) })
  ]
]) {
  test(`a source map named by ${title} cannot read a host file`, async t => {
    const host = plantSecret(t)
    writeFileSync(path.join(host, 'app.js.map'), HOST_MAP)
    const url = `file://${path.join(host, 'app.js.map')}`
    const { content = requiring('mapping'), index = '' } = sourceOf(url)
    const { cwd } = installed(t, 'mapping', index)

    const error = await t.throwsAsync(build({ content, cwd, esbuild: { sourcemap: 'inline' } }))

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('a snippet and a data URL keeping their source map inline build', async t => {
  const inline = 'data:application/json;base64,e30='
  const content = `require(${JSON.stringify(
    dataModule(commented(inline))
  )})\n//# sourceMappingURL=${inline}`

  await t.notThrowsAsync(build({ content, cwd: freshDir(t), esbuild: { sourcemap: 'inline' } }))
})

test('a caller plugin turning source maps on keeps them checked', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'app.js.map'), HOST_MAP)
  const plugin = {
    name: 'late-sourcemap',
    setup: build => {
      build.initialOptions.sourcemap = 'inline'
    }
  }

  const error = await t.throwsAsync(
    build({
      content: commented(path.join(host, 'app.js.map')),
      cwd: freshDir(t),
      esbuild: { plugins: [plugin] }
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an installed package cannot bundle a member of a zip it ships', async t => {
  const { cwd, dir } = installed(t, 'archived', requiring('./own.zip/member.json'))
  writeFileSync(path.join(dir, 'member.json'), '"zipped"')
  execFileSync('zip', ['-q', 'own.zip', 'member.json'], { cwd: dir })
  rmSync(path.join(dir, 'member.json'))

  await t.throwsAsync(buildRequiring(cwd, 'archived'), { message: OUTSIDE })
})

test('a file named like a miscased node_modules is not a directory of packages', async t => {
  const { cwd, dir } = installed(t, 'named', requiring('./NODE_MODULES'))
  writeFileSync(path.join(dir, 'NODE_MODULES'), "module.exports = 'own-file'")

  const { outputFiles } = await buildRequiring(cwd, 'named')

  t.true(outputFiles[0].text.includes('own-file'))
})

const outsideHelper = t => {
  const helper = path.join(freshDir(t), 'helper.js')
  writeFileSync(helper, "module.exports = 'outside-helper'")
  return `export const injected = require(${JSON.stringify(helper)})`
}

test('a file injected from the working directory keeps its outside imports', async t => {
  const cwd = freshDir(t)
  writeFileSync(path.join(cwd, 'shim.js'), outsideHelper(t))

  const { outputFiles } = await build({
    content: 'module.exports = injected',
    cwd,
    esbuild: { inject: [path.join(cwd, 'shim.js')] }
  })

  t.true(outputFiles[0].text.includes('outside-helper'))
})

test('an injected package file cannot import outside the install directory', async t => {
  const cwd = freshDir(t)
  const dir = path.join(cwd, 'node_modules', 'shim-pkg')
  writePackage(dir, 'shim-pkg', outsideHelper(t))

  await t.throwsAsync(
    build({
      content: 'module.exports = injected',
      cwd,
      esbuild: { inject: [path.join(dir, 'index.js')] }
    }),
    { message: OUTSIDE }
  )
})

test('a package loading the caller tsconfig cannot quote it', async t => {
  const host = plantSecret(t)
  const tsconfig = path.join(host, 'tsconfig.json')
  writeFileSync(tsconfig, `{\n  // ${SECRET}\n  "compilerOptions": {}\n}`)
  const { cwd, dir } = installed(t, 'config-reader', requiring('./config.json'))
  symlinkSync(tsconfig, path.join(dir, 'config.json'))

  const error = await t.throwsAsync(buildRequiring(cwd, 'config-reader', { tsconfig }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

for (const [title, optionsOf, specifier] of [
  ['aliased as a file', cwd => ({ esbuild: { alias: { shim: `${cwd}/own/shim.js` } } }), 'shim'],
  [
    'under an aliased directory',
    cwd => ({ esbuild: { alias: { own: `${cwd}/own` } } }),
    'own/shim'
  ],
  ['under a nodePaths directory', cwd => ({ nodePaths: [`${cwd}/own`] }), 'shim']
]) {
  test(`a file ${title} in the working directory keeps its outside imports`, async t => {
    const cwd = freshDir(t)
    mkdirSync(path.join(cwd, 'own'))
    writeFileSync(
      path.join(cwd, 'own', 'shim.js'),
      outsideHelper(t).replace('export const injected =', 'module.exports =')
    )

    const { outputFiles } = await build({
      content: requiring(specifier),
      cwd,
      ...optionsOf(cwd)
    })

    t.true(outputFiles[0].text.includes('outside-helper'))
  })
}

for (const [name, specifier] of [
  ['private:secret.json', 'labelled'],
  ['<secret>.json', 'labelled'],
  ['(disabled)secret.json', 'labelled'],
  ['private:secret.json', 'labelled/inner?raw']
]) {
  test(`a host file named ${name} is not read through the main of ${specifier}`, async t => {
    const host = plantSecret(t)
    writeFileSync(path.join(host, name), JSON.stringify(SECRET))
    const { cwd, dir } = installed(t, 'labelled', 'module.exports = 1')
    for (const from of [dir, path.join(dir, 'inner')]) {
      mkdirSync(from, { recursive: true })
      writeFileSync(
        path.join(from, 'package.json'),
        JSON.stringify({ main: path.relative(from, path.join(host, name)) })
      )
    }

    const error = await t.throwsAsync(
      build({ content: requiring(specifier), cwd, esbuild: { absWorkingDir: host } })
    )

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

for (const target of ['host-pkg/public.js', 'host-pkg/public']) {
  test(`an alias to ${target} does not expose the rest of that package`, async t => {
    const app = freshDir(t)
    const host = path.join(app, 'node_modules', 'host-pkg')
    writePackage(host, 'host-pkg', 'module.exports = 1')
    writeFileSync(path.join(host, 'public.js'), 'module.exports = 1')
    writeFileSync(path.join(host, 'private.json'), JSON.stringify(SECRET))
    const { cwd, dir } = installed(t, 'reacher', "module.exports = require('./inner')")
    mkdirSync(path.join(dir, 'inner'))
    writeFileSync(
      path.join(dir, 'inner', 'package.json'),
      JSON.stringify({
        main: path.relative(path.join(dir, 'inner'), path.join(host, 'private.json'))
      })
    )
    await t.throwsAsync(
      build({
        content: "module.exports = [require('shim'), require('reacher')]",
        cwd,
        esbuild: { absWorkingDir: app, alias: { shim: target } }
      }),
      { message: OUTSIDE }
    )
  })
}

const mapped = comment => `module.exports = 1\n${comment}`

test('a source map path too long to be a file is refused', async t => {
  const { cwd } = installed(t, 'long-map', mapped(`//# sourceMappingURL=${'a'.repeat(4097)}`))

  await t.throwsAsync(buildRequiring(cwd, 'long-map', { sourcemap: 'inline' }), {
    message: OUTSIDE
  })
})

test('a long inline source map is still accepted', async t => {
  const map = Buffer.from(
    JSON.stringify({ version: 3, sources: [], mappings: '', x: 'a'.repeat(9000) })
  ).toString('base64')
  const { cwd } = installed(
    t,
    'inline-map',
    mapped(`//# sourceMappingURL=data:application/json;base64,${map}`)
  )

  await t.notThrowsAsync(buildRequiring(cwd, 'inline-map', { sourcemap: 'inline' }))
})

test.serial('many adjacent source map comments are scanned once each', async t => {
  const comments = '/*#sourceMappingURL=data:application/json;base64,e30=*/'.repeat(20000)
  const { cwd } = installed(t, 'many-maps', mapped(comments))
  const before = process.cpuUsage()

  await buildRequiring(cwd, 'many-maps', { sourcemap: 'inline' })

  assertCpuBudget(t, before)
})

test('a broken host file named like a virtual module is not quoted', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'private:secret.json'), `{"${SECRET}" nope}`)
  const { cwd, dir } = installed(t, 'broken-label', 'module.exports = 1')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ main: path.relative(dir, path.join(host, 'private:secret.json')) })
  )

  const error = await t.throwsAsync(buildRequiring(cwd, 'broken-label', { absWorkingDir: host }))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an alias to an exported subpath with no file of that name still builds', async t => {
  const app = freshDir(t)
  const host = path.join(app, 'node_modules', 'exporting')
  writePackage(host, 'exporting', 'module.exports = 1', {
    exports: { './feature': './lib/feature.js' }
  })
  mkdirSync(path.join(host, 'lib'))
  writeFileSync(path.join(host, 'lib', 'feature.js'), "module.exports = 'exported-feature'")

  const { outputFiles } = await build({
    content: requiring('shim'),
    cwd: freshDir(t),
    esbuild: { absWorkingDir: app, alias: { shim: 'exporting/feature' } }
  })

  t.true(outputFiles[0].text.includes('exported-feature'))
})

const throughSubMain = (t, name) => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, name, 'module.exports = 1')
  const sub = path.join(dir, 'sub')
  mkdirSync(sub)
  writeFileSync(
    path.join(sub, 'package.json'),
    JSON.stringify({ main: path.relative(sub, path.join(host, 'secret.json')) })
  )
  return { host, cwd, dir }
}

test('a caller file in the working directory cannot reach a host file through a # import', async t => {
  const { cwd } = throughSubMain(t, 'hashed')
  writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ imports: { '#dep': 'hashed/sub' } })
  )
  writeFileSync(path.join(cwd, 'shim.js'), 'export const injected = require("#dep")')

  const error = await t.throwsAsync(
    build({
      content: 'module.exports = injected',
      cwd,
      esbuild: { inject: [path.join(cwd, 'shim.js')] }
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an injected installed package cannot point outside through its main', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'injected-out', 'module.exports = 1')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ main: path.relative(dir, path.join(host, 'secret.json')) })
  )

  const error = await t.throwsAsync(
    build({
      content: 'module.exports = 1',
      cwd,
      esbuild: { inject: ['injected-out'], absWorkingDir: cwd }
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an injected installed package has its source map checked', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'host.map'), HOST_MAP)
  const { cwd, dir } = installed(t, 'injected-map', 'module.exports = 1')
  const map = path.relative(dir, path.join(host, 'host.map'))
  writeFileSync(path.join(dir, 'index.js'), `module.exports = 1\n//# sourceMappingURL=${map}`)

  await t.throwsAsync(
    build({
      content: 'module.exports = 1',
      cwd,
      esbuild: { inject: ['injected-map'], absWorkingDir: cwd, sourcemap: 'inline' }
    }),
    { message: OUTSIDE }
  )
})

test.serial('many suffixed imports do not stall the build', async t => {
  const specifier = `./a.js?${'#'.repeat(240)}`
  const { cwd, dir } = installed(t, 'suffixed', `${requiring(specifier)}\n`.repeat(2000))
  writeFileSync(path.join(dir, 'a.js'), '')
  const before = process.cpuUsage()

  await buildRequiring(cwd, 'suffixed')

  assertCpuBudget(t, before)
})

test.serial('many source map comments naming no file do not stall the build', async t => {
  const comments = Array.from({ length: 100000 }, (_, i) => `/*#sourceMappingURL=a${i}*/`)
  const { cwd } = installed(t, 'named-maps', mapped(comments.join('')))
  const before = process.cpuUsage()

  await buildRequiring(cwd, 'named-maps', { sourcemap: 'inline' })

  assertCpuBudget(t, before)
})

test('an alias to an exported subpath does not expose the rest of that package', async t => {
  const app = freshDir(t)
  const host = path.join(app, 'node_modules', 'exports-only')
  writePackage(host, 'exports-only', 'module.exports = 1', {
    exports: { './feature': './lib/feature.js' }
  })
  mkdirSync(path.join(host, 'lib'))
  writeFileSync(path.join(host, 'lib', 'feature.js'), 'module.exports = 1')
  writeFileSync(path.join(host, 'private.json'), JSON.stringify(SECRET))
  const { cwd, dir } = installed(t, 'neighbour', requiring('./inner'))
  mkdirSync(path.join(dir, 'inner'))
  writeFileSync(
    path.join(dir, 'inner', 'package.json'),
    JSON.stringify({
      main: path.relative(path.join(dir, 'inner'), path.join(host, 'private.json'))
    })
  )

  await t.throwsAsync(
    build({
      content: "module.exports = [require('shim'), require('neighbour')]",
      cwd,
      esbuild: { absWorkingDir: app, alias: { shim: 'exports-only/feature' } }
    }),
    { message: OUTSIDE }
  )
})

test('a successful build does not warn about a host file', async t => {
  const host = freshDir(t)
  writeFileSync(path.join(host, 'package.json'), JSON.stringify({ type: SECRET }))
  const { cwd, dir } = installed(t, 'warns', 'module.exports = 1')
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: path.relative(dir, host) }))

  const error = await t.throwsAsync(buildRequiring(cwd, 'warns'))

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('a broken host manifest under a virtual looking name is not quoted', async t => {
  const host = freshDir(t)
  mkdirSync(path.join(host, 'private:x'))
  writeFileSync(path.join(host, 'private:x', 'package.json'), `{"${SECRET}" nope}`)
  const { cwd, dir } = installed(t, 'manifest-label', 'module.exports = 1')
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ main: path.relative(dir, path.join(host, 'private:x')) })
  )

  const error = await t.throwsAsync(buildRequiring(cwd, 'manifest-label', { absWorkingDir: host }))

  assertNoSecret(t, error)
})

test('an aliased subpath whose main leaves its package is not trusted', async t => {
  const app = freshDir(t)
  writeFileSync(path.join(app, 'secret.json'), JSON.stringify(SECRET))
  const host = path.join(app, 'node_modules', 'leaving')
  writePackage(host, 'leaving', 'module.exports = 1')
  mkdirSync(path.join(host, 'sub'))
  writeFileSync(
    path.join(host, 'sub', 'package.json'),
    JSON.stringify({ main: '../../../secret.json' })
  )

  const error = await t.throwsAsync(
    build({
      content: requiring('shim'),
      cwd: freshDir(t),
      esbuild: { absWorkingDir: app, alias: { shim: 'leaving/sub' } }
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test.serial('many distinct suffixed imports do not stall the build', async t => {
  const imports = Array.from({ length: 1000 }, (_, i) => requiring(`./a.js?${'#'.repeat(240)}${i}`))
  const { cwd, dir } = installed(t, 'distinct', imports.join('\n'))
  writeFileSync(path.join(dir, 'a.js'), '')
  const before = process.cpuUsage()

  await buildRequiring(cwd, 'distinct')

  assertCpuBudget(t, before)
})

caseInsensitiveTest('a source map named in another case is still checked', async t => {
  const host = plantSecret(t)
  writeFileSync(path.join(host, 'host.map'), HOST_MAP)
  const { cwd, dir } = installed(t, 'cased-map', mapped('//# sourceMappingURL=other.map'))
  symlinkSync(path.join(host, 'host.map'), path.join(dir, 'OTHER.map'))

  await t.throwsAsync(buildRequiring(cwd, 'cased-map', { sourcemap: 'inline' }), {
    message: OUTSIDE
  })
})

test('a warning in a file a caller file imports does not fail the build', async t => {
  const host = freshDir(t)
  writeFileSync(path.join(host, 'helper.js'), "module.exports = { a: 'first', a: 'helper-value' }")
  writeFileSync(path.join(host, 'shim.js'), "export const injected = require('./helper')")

  const { outputFiles } = await build({
    content: 'module.exports = injected',
    cwd: freshDir(t),
    esbuild: { inject: [path.join(host, 'shim.js')] }
  })

  t.true(outputFiles[0].text.includes('helper-value'))
})

const fileBesideDirectory = t => {
  const dir = freshDir(t)
  writeFileSync(path.join(dir, 'config.js'), "module.exports = 'config-file'")
  mkdirSync(path.join(dir, 'config'))
  writeFileSync(path.join(dir, 'config', 'other.js'), "module.exports = 'config-other'")
  writeFileSync(path.join(dir, 'config', 'private.json'), JSON.stringify(SECRET))
  return dir
}

test('an alias to a file with a directory of the same name builds the file', async t => {
  const own = fileBesideDirectory(t)

  const { outputFiles } = await build({
    content: "module.exports = [require('cfg'), require('cfg/other')]",
    cwd: freshDir(t),
    esbuild: { alias: { cfg: path.join(own, 'config') } }
  })

  t.true(outputFiles[0].text.includes('config-file'))
  t.true(outputFiles[0].text.includes('config-other'))
})

test('an alias to a file does not trust the directory beside it', async t => {
  const own = fileBesideDirectory(t)
  const { cwd, dir } = installed(t, 'beside', requiring('./link.json'))
  symlinkSync(path.join(own, 'config', 'private.json'), path.join(dir, 'link.json'))

  const error = await t.throwsAsync(
    buildRequiring(cwd, 'beside', { alias: { cfg: path.join(own, 'config') } })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an alias subpath cannot climb out of its directory', async t => {
  const own = fileBesideDirectory(t)
  writeFileSync(path.join(own, 'outer.json'), JSON.stringify(SECRET))
  const { cwd, dir } = installed(t, 'climber', requiring('./link.json'))
  symlinkSync(path.join(own, 'outer.json'), path.join(dir, 'link.json'))

  const error = await t.throwsAsync(
    build({
      content: "module.exports = [require('cfg/../outer.json'), require('climber')]",
      cwd,
      esbuild: { alias: { cfg: path.join(own, 'config') } }
    })
  )

  assertNoSecret(t, error)
})

const escaping = (t, name, { manifest, index = 'module.exports = 1' }) => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, name, index)
  const target = path.relative(dir, path.join(host, 'secret.json'))
  writeFileSync(path.join(dir, 'package.json'), manifest(target))
  return { host, cwd, dir, target }
}

const json = value => JSON.stringify(value)

const passThrough = filter => ({
  name: 'pass-through',
  setup: ({ onResolve, resolve }) =>
    onResolve({ filter }, async ({ path: specifier, kind, resolveDir, pluginData }) => {
      if (pluginData === 'seen') return
      const { path: file, errors } = await resolve(specifier, {
        kind,
        resolveDir,
        pluginData: 'seen'
      })
      return errors.length ? { errors } : { path: file }
    })
})

for (const [title, manifest, specifier] of [
  ['main', target => json({ main: target }), 'passed'],
  [
    'percent encoded export',
    target => json({ exports: `./${target.replaceAll('..', '%2e%2e')}` }),
    'passed'
  ],
  ['main after a no-break space', target => `{\u00a0"main":${json(target)}}`, 'passed']
]) {
  test(`a plugin passing resolutions through does not trust a package ${title}`, async t => {
    const { cwd } = escaping(t, 'passed', { manifest })

    const error = await t.throwsAsync(
      buildRequiring(cwd, specifier, { plugins: [passThrough(/^passed/)] })
    )

    t.regex(error.message, OUTSIDE)
    assertNoSecret(t, error)
  })
}

test('a plugin resolving from a directory of its own keeps that file trusted', async t => {
  const own = freshDir(t)
  writeFileSync(path.join(own, 'helper.js'), "module.exports = 'own-helper'")
  const fromOwn = {
    name: 'from-own',
    setup: ({ onResolve, resolve }) =>
      onResolve({ filter: /^helper$/ }, async ({ kind, pluginData }) => {
        if (pluginData === 'seen') return
        const { path: file } = await resolve('./helper', {
          kind,
          resolveDir: own,
          pluginData: 'seen'
        })
        return { path: file }
      })
  }

  const { outputFiles } = await build({
    content: requiring('helper'),
    cwd: freshDir(t),
    esbuild: { plugins: [fromOwn] }
  })

  t.true(outputFiles[0].text.includes('own-helper'))
})

test('a main that stays inside the install directory builds', async t => {
  const { cwd, dir } = installed(t, 'sideways', 'module.exports = 1')
  writeFileSync(path.join(dir, 'package.json'), json({ main: '../shared.js' }))
  writeFileSync(path.join(cwd, 'node_modules', 'shared.js'), "module.exports = 'sideways-main'")

  const { outputFiles } = await buildRequiring(cwd, 'sideways')

  t.true(outputFiles[0].text.includes('sideways-main'))
})

test('a miscased node_modules specifier is refused before it is loaded', async t => {
  const { cwd, dir } = installed(t, 'cased', "require.resolve('../../NODE_MODULES/cased/x')")
  writeFileSync(path.join(dir, 'x.js'), '')

  await t.throwsAsync(buildRequiring(cwd, 'cased'), { message: OUTSIDE })
})

test('a caller # import cannot follow a package link out', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'hash-linked', 'module.exports = 1')
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'link.json'))
  writeFileSync(
    path.join(cwd, 'package.json'),
    json({ imports: { '#dep': 'hash-linked/link.json' } })
  )
  writeFileSync(path.join(cwd, 'shim.js'), 'export const injected = require("#dep")')

  const error = await t.throwsAsync(
    build({
      content: 'module.exports = injected',
      cwd,
      esbuild: { inject: [path.join(cwd, 'shim.js')] }
    })
  )

  t.regex(error.message, OUTSIDE)
  assertNoSecret(t, error)
})

test('an injected package is not trusted through a link', async t => {
  const host = plantSecret(t)
  const { cwd, dir } = installed(t, 'inject-linked', 'module.exports = 1')
  rmSync(path.join(dir, 'index.js'))
  symlinkSync(path.join(host, 'secret.json'), path.join(dir, 'index.js'))

  const error = await t.throwsAsync(
    build({
      content: 'module.exports = 1',
      cwd,
      esbuild: { inject: ['inject-linked'], absWorkingDir: cwd }
    })
  )

  assertNoSecret(t, error)
})

test('a package main may point into a nodePaths directory', async t => {
  const shared = freshDir(t)
  writeFileSync(path.join(shared, 'lib.js'), "module.exports = 'shared-main'")
  const { cwd, dir } = installed(t, 'to-shared', 'module.exports = 1')
  writeFileSync(
    path.join(dir, 'package.json'),
    json({ main: path.relative(dir, path.join(shared, 'lib.js')) })
  )

  const { outputFiles } = await build({
    content: requiring('to-shared'),
    cwd,
    nodePaths: [shared]
  })

  t.true(outputFiles[0].text.includes('shared-main'))
})

test('an alias naming a file is that file, not one with a second extension', async t => {
  const own = freshDir(t)
  writeFileSync(path.join(own, 'shim.js'), "module.exports = 'exact-file'")
  writeFileSync(path.join(own, 'shim.js.json'), '"longer-file"')

  const { outputFiles } = await build({
    content: requiring('shim'),
    cwd: freshDir(t),
    esbuild: { alias: { shim: path.join(own, 'shim.js') } }
  })

  t.true(outputFiles[0].text.includes('exact-file'))
})

test('a package alias subpath that names a directory keeps its files', async t => {
  const app = freshDir(t)
  const host = path.join(app, 'node_modules', 'configured')
  writePackage(host, 'configured', 'module.exports = 1')
  writeFileSync(path.join(host, 'config.js'), "module.exports = 'config-file'")
  mkdirSync(path.join(host, 'config'))
  writeFileSync(path.join(host, 'config', 'other.js'), "module.exports = 'config-other'")

  const { outputFiles } = await build({
    content: "module.exports = [require('cfg'), require('cfg/other')]",
    cwd: freshDir(t),
    esbuild: { absWorkingDir: app, alias: { cfg: 'configured/config' } }
  })

  t.true(outputFiles[0].text.includes('config-file'))
  t.true(outputFiles[0].text.includes('config-other'))
})

test('a suffixed alias subpath builds', async t => {
  const own = fileBesideDirectory(t)

  const { outputFiles } = await build({
    content: requiring('cfg/other.js?raw'),
    cwd: freshDir(t),
    esbuild: { alias: { cfg: path.join(own, 'config') } }
  })

  t.true(outputFiles[0].text.includes('config-other'))
})

test('an inline module whose text spells node_modules in another case builds', async t => {
  const { cwd } = installed(
    t,
    'inline-cased',
    requiring('data:text/javascript,module.exports="/NODE_MODULES/x"')
  )

  await t.notThrowsAsync(buildRequiring(cwd, 'inline-cased'))
})
