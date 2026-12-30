'use strict'

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} = require('fs')
const { execSync } = require('child_process')
const { tmpdir } = require('os')
const { dirname, join, relative, sep } = require('path')
const test = require('ava')

const {
  DependencyConflictError,
  DependencyNameError,
  DependencyUnallowedError
} = require('../../src/errors')
const installDependencies = require('../../src/compile/install-dependencies')
const compile = require('../../src/compile')
const isolatedFunction = require('../..')()

const run = promise => Promise.resolve(promise).then(({ value }) => value)

test('allow.dependencies › allows trusted dependencies', async t => {
  const fn = isolatedFunction(
    emoji => {
      const isEmoji = require('is-standard-emoji@1.0.0')
      return isEmoji(emoji)
    },
    { allow: { dependencies: ['is-standard-emoji'] } }
  )

  t.is(await run(fn('🙌')), true)
  t.is(await run(fn('foo')), false)
})

test('allow.dependencies › blocks untrusted dependencies', async t => {
  const fn = isolatedFunction(
    emoji => {
      const isEmoji = require('is-standard-emoji@1.0.0')
      return isEmoji(emoji)
    },
    { allow: { dependencies: ['lodash', 'axios'] } }
  )

  const error = await t.throwsAsync(fn('🙌'))

  t.true(error instanceof DependencyUnallowedError)
  t.is(error.message, "Dependency 'is-standard-emoji' is not in the allowed list")
  t.is(error.dependency, 'is-standard-emoji')
})

test('allow.dependencies › allows scoped packages', async t => {
  const fn = isolatedFunction(
    () => {
      const timeSpan = require('@kikobeats/time-span')
      return typeof timeSpan
    },
    { allow: { dependencies: ['@kikobeats/time-span'] } }
  )

  t.is(await run(fn()), 'function')
})

test('allow.dependencies › blocks untrusted scoped packages', async t => {
  const fn = isolatedFunction(
    () => {
      const timeSpan = require('@kikobeats/time-span')
      return typeof timeSpan
    },
    { allow: { dependencies: ['lodash'] } }
  )

  const error = await t.throwsAsync(fn())

  t.true(error instanceof DependencyUnallowedError)
  t.is(error.message, "Dependency '@kikobeats/time-span' is not in the allowed list")
  t.is(error.dependency, '@kikobeats/time-span')
})

test('allow.dependencies › works without restriction when not provided', async t => {
  const fn = isolatedFunction(emoji => {
    const isEmoji = require('is-standard-emoji@1.0.0')
    return isEmoji(emoji)
  })

  t.is(await run(fn('🙌')), true)
})

test('allow.dependencies › handles multiple dependencies', async t => {
  {
    const fn = isolatedFunction(
      () => {
        const isEmoji = require('is-standard-emoji@1.0.0')
        const isNumber = require('is-number')
        return isEmoji('🙌') && isNumber(42)
      },
      { allow: { dependencies: ['is-standard-emoji', 'is-number'] } }
    )

    t.is(await run(fn()), true)
  }
  {
    const fn = isolatedFunction(
      () => {
        const isEmoji = require('is-standard-emoji@1.0.0')
        const isNumber = require('is-number')
        return isEmoji('🙌') && isNumber(42)
      },
      { allow: { dependencies: ['is-standard-emoji'] } }
    )

    const error = await t.throwsAsync(fn())
    t.true(error instanceof DependencyUnallowedError)
    t.is(error.dependency, 'is-number')
  }
})

test('allow.dependencies › blocks invalid package names with spaces', async t => {
  const fn = isolatedFunction(
    () => {
      const _ = require('lodash@latest express')
      return typeof _
    },
    { allow: { dependencies: ['lodash'] } }
  )

  const error = await t.throwsAsync(fn())

  t.true(error instanceof DependencyNameError)
  t.is(error.dependency, 'lodash@latest express')
  t.true(error.message.includes('not a valid npm package name'))
})

const readVersion = (cwd, name) =>
  JSON.parse(readFileSync(join(cwd, 'node_modules', name, 'package.json'), 'utf8')).version

const freshDir = t => {
  const cwd = mkdtempSync(join(tmpdir(), 'isolated-fn-install-'))
  t.teardown(() => rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

test('install resolves @latest past minimum release age', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  await installDependencies({ dependencies: ['xml-urls@latest'], cwd })

  const latest = execSync('npm view xml-urls version', { encoding: 'utf8' }).trim()
  t.is(readVersion(cwd, 'xml-urls'), latest)
})

test.serial('install ignores a minimum release age from npm config', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)
  const previous = process.env.npm_config_min_release_age
  process.env.npm_config_min_release_age = '36500'
  t.teardown(() => {
    if (previous === undefined) delete process.env.npm_config_min_release_age
    else process.env.npm_config_min_release_age = previous
  })

  await installDependencies({ dependencies: ['is-number@latest'], cwd })

  const latest = execSync('npm view is-number version', { encoding: 'utf8' }).trim()
  t.is(readVersion(cwd, 'is-number'), latest)
})

test('install into an empty directory creates its package.json', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  await installDependencies({ dependencies: ['is-number@7.0.0'], cwd })

  const { dependencies } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  t.deepEqual(dependencies, { 'is-number': '7.0.0' })
  t.is(readVersion(cwd, 'is-number'), '7.0.0')
})

test('install keeps dependencies already installed in the directory', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  await installDependencies({ dependencies: ['is-number@7.0.0'], cwd })
  await installDependencies({ dependencies: ['is-standard-emoji@1.0.0'], cwd })

  t.is(readVersion(cwd, 'is-number'), '7.0.0')
  t.is(readVersion(cwd, 'is-standard-emoji'), '1.0.0')
})

test('two versions of one package install as npm aliases', t => {
  const { install, requireAs } = installDependencies.planDependencies([
    'is-number@5.0.0',
    'is-number@6.0.0'
  ])

  t.deepEqual(install, [
    '9-is-number-5.0.0@npm:is-number@5.0.0',
    '9-is-number-6.0.0@npm:is-number@6.0.0'
  ])
  t.is(requireAs.get('is-number@5.0.0'), '9-is-number-5.0.0')
  t.is(requireAs.get('is-number@6.0.0'), '9-is-number-6.0.0')
})

test('caret and tilde ranges get different alias names', t => {
  const { install } = installDependencies.planDependencies(['is-number@^6.0.0', 'is-number@~6.0.0'])

  t.deepEqual(install, [
    '9-is-number-_5e_6.0.0@npm:is-number@^6.0.0',
    '9-is-number-_7e_6.0.0@npm:is-number@~6.0.0'
  ])
})

test('a package name does not collide with a longer name plus a shorter version', t => {
  const ranged = installDependencies.planDependencies(['foo@1.0.0-2.0.0', 'foo@2.0.0'])
  const prefixed = installDependencies.planDependencies(['foo-1.0.0@2.0.0', 'foo-1.0.0@3.0.0'])
  const rangedAlias = ranged.install.find(spec => spec.includes('1.0.0-2.0.0')).split('@npm:')[0]
  const prefixedAlias = prefixed.install.find(spec => spec.endsWith('@2.0.0')).split('@npm:')[0]

  t.not(rangedAlias, prefixedAlias)
})

test('a versionless require mixed with two versions is rejected', async t => {
  const error = await t.throwsAsync(
    installDependencies({
      dependencies: ['is-number@latest', 'is-number@5.0.0', 'is-number@6.0.0'],
      cwd: join(tmpdir(), 'isolated-fn-conflict-should-not-exist')
    })
  )

  t.true(error instanceof DependencyConflictError)
  t.is(error.dependency, 'is-number')
})

test('install prefers the explicit version when a package is required twice', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  await installDependencies({ dependencies: ['is-number@latest', 'is-number@6.0.0'], cwd })

  t.is(readVersion(cwd, 'is-number'), '6.0.0')
})

test('bundles one copy of a version another package already depends on', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  const { content } = await compile(
    () => {
      const five = require('is-number@5.0.0')
      const six = require('is-number@6.0.0')
      const odd = require('is-odd@3.0.1')
      return five(1) && six(1) && odd(1)
    },
    {
      tmpdir: cwd,
      esbuild: { minifyWhitespace: false, minifySyntax: false, legalComments: 'none' }
    }
  )

  t.is(content.split('number - number').length - 1, 1)
  t.is(content.split('num - num + 1').length - 1, 1)
})

const writePackage = (dir, pkg) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  return realpathSync.native(dir)
}

const storePackage = (cwd, entry, folder, pkg) =>
  writePackage(join(cwd, 'node_modules', '.upm', entry, 'node_modules', folder), pkg)

const link = (target, path) => {
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(relative(realpathSync.native(dirname(path)), target), path)
}

const linkTop = (cwd, folder, dir) => link(dir, join(cwd, 'node_modules', folder))

const storeWithTwoMs = (t, cwd = freshDir(t)) => {
  for (const version of ['2.1.2', '2.0.0']) {
    const folder = `2-ms-${version}`
    linkTop(
      cwd,
      folder,
      storePackage(cwd, `${folder}@${version}-a`, folder, { name: 'ms', version })
    )
  }
  const other = storePackage(cwd, 'other@1.0.0-a', 'other', {
    name: 'other',
    version: '1.0.0',
    dependencies: { ms: '2.1.2' }
  })
  const otherMs = storePackage(cwd, 'ms@2.1.2-a', 'ms', { name: 'ms', version: '2.1.2' })
  link(otherMs, join(dirname(other), 'ms'))
  linkTop(cwd, 'other', other)
  return cwd
}

const aliasesFor = (cwd, dependencies) =>
  installDependencies.bundleAliases(
    cwd,
    installDependencies.planDependencies(dependencies).requireAs
  )

test('bundleAliases ignores copies the function does not depend on', t => {
  const cwd = storeWithTwoMs(t)

  t.deepEqual(aliasesFor(cwd, ['ms@2.1.2', 'ms@2.0.0']), {})
})

test('bundleAliases points an alias at the copy its dependency uses', t => {
  const cwd = storeWithTwoMs(t)
  const debug = storePackage(cwd, 'debug@4.3.4-z', 'debug', {
    name: 'debug',
    version: '4.3.4',
    dependencies: { ms: '2.1.2' }
  })
  const debugMs = storePackage(cwd, 'ms@2.1.2-z', 'ms', { name: 'ms', version: '2.1.2' })
  link(debugMs, join(dirname(debug), 'ms'))
  linkTop(cwd, 'debug', debug)

  t.deepEqual(aliasesFor(cwd, ['debug@4.3.4', 'ms@2.1.2', 'ms@2.0.0']), { '2-ms-2.1.2': debugMs })
})

test('bundleAliases follows optional dependencies of a scoped package', t => {
  const cwd = storeWithTwoMs(t)
  const wrap = storePackage(cwd, '@scope+wrap@1.0.0-z', '@scope/wrap', {
    name: '@scope/wrap',
    version: '1.0.0',
    optionalDependencies: { ms: '2.1.2' }
  })
  const wrapMs = storePackage(cwd, 'ms@2.1.2-z', 'ms', { name: 'ms', version: '2.1.2' })
  link(wrapMs, join(dirname(dirname(wrap)), 'ms'))
  linkTop(cwd, '@scope/wrap', wrap)

  t.deepEqual(aliasesFor(cwd, ['@scope/wrap@1.0.0', 'ms@2.1.2', 'ms@2.0.0']), {
    '2-ms-2.1.2': wrapMs
  })
})

test('bundleAliases walks transitive dependencies through a cycle', t => {
  const cwd = storeWithTwoMs(t)
  const first = storePackage(cwd, 'first@1.0.0-z', 'first', {
    name: 'first',
    version: '1.0.0',
    dependencies: { second: '1.0.0' }
  })
  const second = storePackage(cwd, 'second@1.0.0-z', 'second', {
    name: 'second',
    version: '1.0.0',
    dependencies: { first: '1.0.0', ms: '2.1.2' }
  })
  const secondMs = storePackage(cwd, 'ms@2.1.2-z', 'ms', { name: 'ms', version: '2.1.2' })
  link(second, join(dirname(first), 'second'))
  link(first, join(dirname(second), 'first'))
  link(secondMs, join(dirname(second), 'ms'))
  linkTop(cwd, 'first', first)

  t.deepEqual(aliasesFor(cwd, ['first@1.0.0', 'ms@2.1.2', 'ms@2.0.0']), { '2-ms-2.1.2': secondMs })
})

test('bundleAliases follows peer dependencies', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)
  const dependencies = ['use-sync-external-store@1.2.0', 'react@18.3.1', 'react@17.0.2']
  await installDependencies({ dependencies, cwd })
  const store = realpathSync.native(join(cwd, 'node_modules', 'use-sync-external-store'))
  const peer = realpathSync.native(join(dirname(store), 'react'))

  t.deepEqual(aliasesFor(cwd, dependencies), { '5-react-18.3.1': peer })
})

test('bundleAliases finds copies bundled inside a package', t => {
  const cwd = storeWithTwoMs(t)
  const host = storePackage(cwd, 'host@1.0.0-z', 'host', {
    name: 'host',
    version: '1.0.0',
    dependencies: { inner: '1.0.0' }
  })
  writePackage(join(host, 'node_modules', 'inner'), {
    name: 'inner',
    version: '1.0.0',
    dependencies: { ms: '2.1.2' }
  })
  const bundledMs = writePackage(join(host, 'node_modules', 'ms'), { name: 'ms', version: '2.1.2' })
  linkTop(cwd, 'host', host)

  t.deepEqual(aliasesFor(cwd, ['host@1.0.0', 'ms@2.1.2', 'ms@2.0.0']), { '2-ms-2.1.2': bundledMs })
})

test('bundleAliases ignores dependency names that are paths', t => {
  const cwd = storeWithTwoMs(t)
  const outside = writePackage(join(freshDir(t), 'outside'), { name: 'ms', version: '2.1.2' })
  const host = storePackage(cwd, 'host@1.0.0-z', 'host', {})
  writePackage(join(host, 'node_modules', 'inner', 'fixture'), { name: 'ms', version: '2.1.2' })
  linkTop(cwd, 'host', host)

  const pathFromHost = dir => relative(join(host, 'node_modules'), dir)
  const otherMs = realpathSync.native(
    join(cwd, 'node_modules', '.upm', 'other@1.0.0-a', 'node_modules', 'ms')
  )

  for (const name of [pathFromHost(outside), pathFromHost(otherMs), 'inner/fixture']) {
    writePackage(host, { name: 'host', version: '1.0.0', dependencies: { [name]: '1.0.0' } })
    t.deepEqual(aliasesFor(cwd, ['host@1.0.0', 'ms@2.1.2', 'ms@2.0.0']), {}, name)
  }
})

test('bundleAliases ignores copies outside the install directory', t => {
  const project = freshDir(t)
  const cwd = storeWithTwoMs(t, join(project, 'deps'))
  const outside = writePackage(join(project, 'node_modules', 'ms'), {
    name: 'ms',
    version: '2.1.2'
  })
  const host = storePackage(cwd, 'host@1.0.0-z', 'host', {
    name: 'host',
    version: '1.0.0',
    dependencies: { ms: '2.1.2' }
  })
  linkTop(cwd, 'host', host)
  const aliases = () => aliasesFor(cwd, ['host@1.0.0', 'ms@2.1.2', 'ms@2.0.0'])

  t.deepEqual(aliases(), {}, 'ancestor node_modules')
  link(outside, join(dirname(host), 'ms'))
  t.deepEqual(aliases(), {}, 'link leading outside')
})

const testCaseInsensitive = existsSync(__filename.toUpperCase()) ? test : test.skip

testCaseInsensitive('bundleAliases keeps a copy reached through another path casing', t => {
  const cwd = storeWithTwoMs(t, join(freshDir(t), 'deps'))
  const debug = storePackage(cwd, 'debug@4.3.4-z', 'debug', {
    name: 'debug',
    version: '4.3.4',
    dependencies: { ms: '2.1.2' }
  })
  const debugMs = storePackage(cwd, 'ms@2.1.2-z', 'ms', { name: 'ms', version: '2.1.2' })
  link(debugMs, join(dirname(debug), 'ms'))
  symlinkSync(
    debug.replace(`${sep}deps${sep}`, `${sep}DEPS${sep}`),
    join(cwd, 'node_modules', 'debug')
  )
  const otherCasing = join(dirname(cwd), 'DEPS')

  for (const dir of [cwd, otherCasing]) {
    t.deepEqual(aliasesFor(dir, ['debug@4.3.4', 'ms@2.1.2', 'ms@2.0.0']), { '2-ms-2.1.2': debugMs })
  }
})

test('bundleAliases skips a dependency that is missing or has a broken manifest', t => {
  const cwd = storeWithTwoMs(t)
  const debug = storePackage(cwd, 'debug@4.3.4-z', 'debug', {
    name: 'debug',
    version: '4.3.4',
    dependencies: { missing: '1.0.0', ms: '2.1.2', broken: '1.0.0' }
  })
  const debugMs = storePackage(cwd, 'ms@2.1.2-z', 'ms', { name: 'ms', version: '2.1.2' })
  const broken = storePackage(cwd, 'broken@1.0.0-z', 'broken', {})
  writeFileSync(join(broken, 'package.json'), '{')
  link(debugMs, join(dirname(debug), 'ms'))
  link(broken, join(dirname(debug), 'broken'))
  linkTop(cwd, 'debug', debug)

  t.deepEqual(aliasesFor(cwd, ['debug@4.3.4', 'ms@2.1.2', 'ms@2.0.0']), { '2-ms-2.1.2': debugMs })
})

const onlyInstallDir = (t, dir) => {
  const entries = readdirSync(dir)
  t.is(entries.length, 1)
  return join(dir, entries[0])
}

test('runs code requiring two versions of one package', async t => {
  t.timeout(30_000)
  const shared = freshDir(t)
  const fn = isolatedFunction(
    () => {
      const five = require('is-number@5.0.0')
      const six = require('is-number@6.0.0')
      return five(1) && six(2)
    },
    { tmpdir: shared }
  )

  t.is(await run(fn()), true)
  const cwd = onlyInstallDir(t, shared)
  t.is(readVersion(cwd, '9-is-number-5.0.0'), '5.0.0')
  t.is(readVersion(cwd, '9-is-number-6.0.0'), '6.0.0')
})

const versionOf = (shared, specifier, options) =>
  run(
    isolatedFunction(`() => require('${specifier}/package.json').version`, {
      tmpdir: shared,
      ...options
    })()
  )

const nodePathsWith = (t, version) => {
  const dir = freshDir(t)
  mkdirSync(join(dir, 'is-number'))
  writeFileSync(
    join(dir, 'is-number', 'package.json'),
    JSON.stringify({ name: 'is-number', version, main: 'index.js' })
  )
  writeFileSync(join(dir, 'is-number', 'index.js'), "module.exports = () => 'nodePaths copy'")
  return dir
}

test('calls that install different versions at the same time each load their own', async t => {
  t.timeout(60_000)
  const shared = freshDir(t)

  const versions = await Promise.all([
    versionOf(shared, 'is-number@6.0.0'),
    versionOf(shared, 'is-number@7.0.0')
  ])

  t.deepEqual(versions, ['6.0.0', '7.0.0'])
})

for (const specifier of ['is-number', 'is-number@7.0.0']) {
  test(`\`${specifier}\` loads the nodePaths copy after another call installed is-number@6.0.0`, async t => {
    t.timeout(60_000)
    const shared = freshDir(t)
    const nodePaths = nodePathsWith(t, '7.0.0')
    t.is(await versionOf(shared, 'is-number@6.0.0'), '6.0.0')

    const fn = require('../..')({ tmpdir: shared, nodePaths: [nodePaths] })(
      `() => require('${specifier}')()`
    )

    t.is(await run(fn()), 'nodePaths copy')
  })
}

test('calls that require the same packages share one install', async t => {
  t.timeout(60_000)
  const shared = freshDir(t)

  await compile("() => [require('is-number@7.0.0'), require('ms@2.1.3')]", { tmpdir: shared })
  await compile("() => [require('ms@2.1.3'), require('is-number@7.0.0')]", { tmpdir: shared })

  onlyInstallDir(t, shared)
})

test('runs code requiring a package with and without a version', async t => {
  const fn = isolatedFunction(() => {
    const pinned = require('is-number@7.0.0')
    const floating = require('is-number')
    return pinned(1) && floating(2)
  })

  t.is(await run(fn()), true)
})

test('install rejects a package missing from the registry', async t => {
  t.timeout(30_000)
  const cwd = freshDir(t)

  const error = await t.throwsAsync(
    installDependencies({ dependencies: ['isolated-function-missing-package-zzz'], cwd })
  )
  t.is(error.code, 'E404')
})

test('allow.dependencies › blocks invalid package names even without allow list', async t => {
  const fn = isolatedFunction(() => {
    const _ = require('lodash@latest express')
    return typeof _
  })

  const error = await t.throwsAsync(fn())

  t.true(error instanceof DependencyNameError)
  t.is(error.dependency, 'lodash@latest express')
})
