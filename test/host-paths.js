'use strict'

const { rootCertificates } = require('tls')
const { createServer } = require('net')
const fs = require('fs')
const os = require('os')
const path = require('path')
const test = require('ava')

const createIsolatedFunction = require('..')

const [nodeMajor] = process.versions.node.split('.').map(Number)
const NET = nodeMajor >= 25 ? ['net'] : []

const makeDir = (t, name) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const write = (dir, files) => {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, content)
  }
}

const createHost = t => {
  const dir = makeDir(t, 'host-paths-')
  write(dir, {
    'pkg/real.js': 'module.exports = "host"',
    'pkg/real.mjs': 'export default "host"',
    'pkg/real.json': '{"from":"host"}',
    'pkg/real.node': '',
    'pkg/real': '',
    'pkg/node_modules/real/package.json': '{"name":"real","main":"index.js"}',
    'pkg/node_modules/real/index.js': 'module.exports = "host"',
    'real/file.txt': ''
  })
  return dir
}

const EXISTS = 'real'
const MISSING = 'fake'

/* Every string the code can read off an answer, so nothing a log or a debugger
   would show is left out. */
const DESCRIBE = `
  const describe = (value, seen = new Set()) => {
    if (value === null || !['object', 'function'].includes(typeof value)) return String(value)
    if (seen.has(value)) return '[Circular]'
    seen.add(value)
    return value.constructor?.name + '{' + Reflect.ownKeys(value).map(key => String(key) + ':' + describe(value[key], seen)).join() + '}'
  }`

const asking = question => `async (host, name) => {
  ${DESCRIBE}
  const builtin = process.getBuiltinModule
  const dir = host + '/pkg'
  const file = dir + '/' + name
  const spell = (...parts) => parts.join('')
  try {
    return 'answer ' + describe(await (async () => { ${question} })())
  } catch (error) {
    return 'error ' + describe(error)
  }
}`

const ask = async (t, host, question, options) => {
  const fn = createIsolatedFunction()(asking(question), options)
  const [exists, missing] = await Promise.all([fn(host, EXISTS), fn(host, MISSING)])
  return { exists: exists.value, missing: missing.value }
}

/* Node sets these on the errors it makes, so a setter sees one nobody throws. */
const WATCH_ERRORS = `
  const watched = []
  for (const key of ['code', 'permission', 'resource', 'path']) {
    Object.defineProperty(Object.prototype, key, {
      set (value) {
        watched.push(key + '=' + value)
        Object.defineProperty(this, key, { value, configurable: true, enumerable: true, writable: true })
      }
    })
  }
  const answer = await (async () => {
    QUESTION
  })().catch(error => error)
  return [answer, watched]`

const namesHost = (answer, host) =>
  [host, process.cwd(), os.homedir(), path.dirname(process.execPath)].filter(dir =>
    answer.includes(dir)
  )

const MODULE_QUESTIONS = {
  'require of an absolute path': 'return require(file)',
  'require of a .json path': "return require(spell(file, '.json'))",
  'require of a .node path': "return require(spell(file, '.node'))",
  'require of a file: URL': "return require(spell('file://', file, '.js'))",
  'require of a climbing path': "return require(spell('../'.repeat(20), file.slice(1)))",
  'module.require': 'return module[spell("req", "uire")](file)',
  'require.resolve of an absolute path': 'return require.resolve(file)',
  'require.resolve of a climbing path':
    "return require.resolve(spell('../'.repeat(20), file.slice(1)))",
  'require.resolve with paths': "return require.resolve(spell('./', name), { paths: [dir] })",
  'require of a package next to a host file':
    "return builtin('module').createRequire(dir + '/x.js')(spell(name))",
  'createRequire on a host path':
    "return builtin('module').createRequire(dir + '/x.js')(spell('./', name))",
  'createRequire().resolve on a host path':
    "return builtin('module').createRequire(dir + '/x.js').resolve(spell('./', name))",
  'import() of an absolute path': "return import(spell(file, '.js'))",
  'import() of a file: URL': "return import(spell('file://', file, '.js'))",
  'import() of a directory': "return import(spell(host, '/', name))",
  'import() of a package next to a host file': `
    const { Script, constants } = builtin('vm')
    const importModuleDynamically = constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
    return new Script('name => import(name)', { filename: dir + '/x.js', importModuleDynamically }).runInThisContext()(name)`,
  'import() from a data: module': `
    const source = 'export default await import("file://' + file + '.js").catch(error => error)'
    return (await import(spell('data:text/javascript,', encodeURIComponent(source)))).default`,
  'import.meta.resolve in a data: module': `
    const source = 'let answer; try { answer = import.meta.resolve("file://' + file + '.js") } catch (error) { answer = error }; export default answer'
    return (await import(spell('data:text/javascript,', encodeURIComponent(source)))).default`,
  'Module._resolveFilename': "return builtin('module')._resolveFilename(file, module)",
  'Module._load': "return builtin('module')._load(file, module)",
  'Module._load as the main module': "return builtin('module')._load(file, null, true)",
  'Module._findPath': "return builtin('module')._findPath(file, [''])",
  'Module._findPath in a directory': "return builtin('module')._findPath(name, [dir])",
  'Module._stat': "return builtin('module')._stat(file)",
  'Module._preloadModules': "return builtin('module')._preloadModules([file])",
  'Module.runMain': "return builtin('module').runMain(file)",
  'Module#require': `
    const Module = builtin('module')
    const parent = new Module(dir + '/x.js')
    parent.filename = dir + '/x.js'
    parent.paths = [dir]
    return parent.require(spell('./', name))`,
  'Module.findPackageJSON of a package':
    "return builtin('module').findPackageJSON(name, 'file://' + dir + '/x.js')",
  'Module.findPackageJSON of a file':
    "return builtin('module').findPackageJSON('file://' + file + '.js')",
  'findPackageJSON imported from node:module':
    "return (await import(spell('node:', 'module'))).findPackageJSON('file://' + file + '.js')",
  'a resolve hook that calls the next one': `
    builtin('module').registerHooks({
      resolve: (specifier, context, next) =>
        next('./' + name + '.js', { ...context, conditions: ['require'], parentURL: 'file://' + dir + '/x.js' })
    })
    return import(spell('any', 'thing'))`,
  'a resolve hook that answers with a host file itself': `
    builtin('module').registerHooks({
      resolve: () => ({ url: 'file://' + file + '.js', format: 'commonjs', shortCircuit: true })
    })
    const codes = []
    for (const load of [() => require(spell('any', 'thing')), () => import(spell('any', 'thing'))]) {
      await Promise.resolve().then(load).catch(error => codes.push(error.code))
    }
    return codes`,
  'a load hook that asks for a host file': `
    builtin('module').registerHooks({
      load: (url, context, next) => next(url.startsWith('data:') ? 'file://' + file + '.mjs' : url, context)
    })
    return import(spell('data:text/', 'javascript,1')).catch(error => error.code)`,
  'the test runner': `
    const events = []
    for await (const { data } of builtin('node:test').run({ files: [file + '.js'], isolation: 'none' })) {
      if (data.details?.error) events.push(data.details.error)
    }
    return events`
}

for (const [name, question] of Object.entries(MODULE_QUESTIONS)) {
  test(`${name} does not tell whether a host file exists`, async t => {
    const host = createHost(t)
    const { exists, missing } = await ask(t, host, question)
    t.is(exists.replaceAll(EXISTS, MISSING), missing)
    t.deepEqual(namesHost(exists, host), [])
    t.deepEqual(namesHost(missing, host), [])
  })
}

for (const load of ['require(file)', "import(file + '.js')"]) {
  test(`without a read grant, ${load} makes no error but its own`, async t => {
    const question = WATCH_ERRORS.replace('QUESTION', () => `return ${load}`)
    const { exists, missing } = await ask(t, createHost(t), question, {
      allow: { permissions: ['child-process'] }
    })
    t.is(exists, missing)
    t.regex(exists, /1:Array\{0:code=(ERR_)?MODULE_NOT_FOUND,length:1\}/)
  })
}

test('a path the code cannot load fails with the code of a missing module', async t => {
  const host = createHost(t)
  const code = request => `async file => {
    try { await ${request} } catch ({ code, message }) { return { code, message } }
  }`
  const isolatedFunction = createIsolatedFunction()
  const required = await isolatedFunction(code('require(file)'))(`${host}/pkg/real.js`)
  t.deepEqual(required.value, { code: 'MODULE_NOT_FOUND', message: 'Cannot find module' })
  const imported = await isolatedFunction(code('import(file)'))(`${host}/pkg/real.js`)
  t.deepEqual(imported.value, { code: 'ERR_MODULE_NOT_FOUND', message: 'Cannot find module' })
})

test('an optional package left out of the bundle is a missing module', async t => {
  const dir = makeDir(t, 'host-paths-external-')
  write(dir, {
    'node_modules/wrapper/package.json': '{"name":"wrapper","version":"1.0.0","main":"index.js"}',
    'node_modules/wrapper/index.js':
      'try { module.exports = require("optional") } catch ({ code, message }) { module.exports = { code, message } }'
  })
  const isolatedFunction = createIsolatedFunction({
    nodePaths: [path.join(dir, 'node_modules')],
    tmpdir: path.join(dir, 'installs'),
    esbuild: { external: ['optional'] }
  })
  const { value } = await isolatedFunction(() => require('wrapper'))()
  t.deepEqual(value, { code: 'MODULE_NOT_FOUND', message: "Cannot find module 'optional'" })
})

test('builtins, data: URLs and the modules of a hook still load', async t => {
  const { value } = await createIsolatedFunction()(async () => {
    const spell = (...parts) => parts.join('')
    const codeOf = load =>
      Promise.resolve()
        .then(load)
        .catch(({ code }) => code)
    process.getBuiltinModule('module').registerHooks({
      resolve: (specifier, context, next) =>
        specifier === 'virtual'
          ? { url: 'virtual:x', shortCircuit: true }
          : next(specifier, context),
      load: (url, context, next) =>
        url === 'virtual:x'
          ? { format: 'commonjs', source: 'module.exports = "virtual"', shortCircuit: true }
          : next(url, context)
    })
    return {
      required: require(spell('pa', 'th')).basename('/a/b'),
      scheme: require(spell('node:', 'path')).basename('/a/b'),
      resolved: [require.resolve(spell('f', 's')), require.resolve(spell('node:', 'fs'))],
      imported: (await import(spell('node:', 'path'))).basename('/a/b'),
      inline: (await import(spell('data:', 'text/javascript,export default 1'))).default,
      virtual: require(spell('virt', 'ual')),
      unknown: [
        await codeOf(() => require(spell('node:', 'nope'))),
        await codeOf(() => import(spell('node:', 'nope')))
      ]
    }
  })()
  t.deepEqual(value, {
    required: 'b',
    scheme: 'b',
    resolved: ['fs', 'node:fs'],
    imported: 'b',
    inline: 1,
    virtual: 'virtual',
    unknown: ['ERR_UNKNOWN_BUILTIN_MODULE', 'ERR_UNKNOWN_BUILTIN_MODULE']
  })
})

test('code that replaces the built-ins gets the same answer', async t => {
  const host = createHost(t)
  const { exists, missing } = await ask(
    t,
    host,
    `
    const answers = []
    const { apply } = Reflect
    String.prototype.startsWith = () => true
    String.prototype.indexOf = () => -1
    RegExp.prototype.exec = () => null
    Reflect.apply = (fn, self, args) => answers.push('called') && apply(fn, self, args)
    process.permission.has = () => true
    const Module = builtin('module')
    const loads = [
      () => require(file),
      () => import(file + '.js'),
      () => Module.findPackageJSON('file://' + file + '.js'),
      () => { throw { code: Module._stat(file) } }
    ]
    for (const load of loads) {
      try { await load(); answers.push('loaded') } catch ({ code }) { answers.push(code) }
    }
    return answers`
  )
  t.is(exists, missing)
  t.regex(exists, /0:MODULE_NOT_FOUND,1:ERR_MODULE_NOT_FOUND,2:ERR_MODULE_NOT_FOUND,3:-2,length:4/)
})

const createProject = t => {
  const dir = makeDir(t, 'host-paths-project-')
  write(dir, {
    'app/data/plain.js': 'module.exports = "plain"',
    'app/data/values.json': '{"from":"scope"}',
    'app/data/module.mjs': 'export default "module"',
    'app/data/self.mjs': 'export default "self"',
    'app/data/other/one.mjs': 'export default "deep"',
    'app/data/.mjs': 'export default "unnamed"',
    'app/data/package.json':
      '{"name":"self","exports":{".":"./self.mjs","./deep":"./other/one.mjs"},"imports":{"shared":"path","#own":"./module.mjs","#path":"path","#node":"node:path","#in/deep/*":"./other/*.mjs","#in/exact":"./module.mjs","#in/*":"./*.mjs","#loop":"#own","#fit/*":"./gone/*.mjs","#fit/*.js":"./*.mjs","#ext/*.js":"./*.mjs","#list":[{"browser":"./gone.mjs"},"node:path","./self.mjs"],"#nest":{"node":{"browser":"./gone.mjs"},"default":"./self.mjs"},"#dep":"shared","#either":{"require":"fs","import":{"default":"path"}}}}',
    'app/data/imports.mjs': 'export { default } from "#own"',
    'app/node_modules/shared/package.json': '{"name":"shared","exports":{".":"./index.js"}}',
    'app/node_modules/shared/index.js': 'module.exports = "shared"',
    'app/real/plain.js': '',
    'app/real/package.json': '{"imports":{"#own":"./plain.js"}}',
    'app/node_modules/@scope/esm/package.json':
      '{"name":"@scope/esm","type":"module","exports":"./index.js"}',
    'app/node_modules/@scope/esm/index.js': 'export default "scoped"',
    'app/node_modules/esm/package.json':
      '{"name":"esm","type":"module","exports":{"./sub":"./sub.js"}}',
    'app/node_modules/esm/sub.js': 'export default "sub"',
    'app/data/node_modules/@scope/other/index.js': '',
    'app/node_modules/nested/package.json': '{"name":"nested","exports":"./dist/i.js"}',
    'app/node_modules/nested/dist/package.json': '{"type":"commonjs"}',
    'app/node_modules/nested/dist/i.js': '',
    'app/node_modules/dual/package.json':
      '{"name":"dual","exports":{"import":"./i.mjs","require":"./r.js"}}',
    'app/node_modules/dual/i.mjs': 'export default "import"',
    'app/node_modules/dual/r.js': 'module.exports = "require"',
    'app/real/node_modules/shared/index.js': ''
  })
  return path.join(dir, 'app')
}

const LOAD = `async (app, request, how) => {
  const { createRequire } = process.getBuiltinModule('module')
  if (how === 'import') return (await import(request)).default
  return createRequire(app + '/src/x.js')(request)
}`

test('a read grant still loads what it covers', async t => {
  const app = createProject(t)
  const load = async (scope, request, how) => {
    const permissions = [`fs-read=${scope}`]
    return (await createIsolatedFunction()(LOAD, { allow: { permissions } })(app, request, how))
      .value
  }
  t.is(await load('*', `${app}/data/plain.js`), 'plain')
  t.is(await load(`${app}/data`, `${app}/data/plain`), 'plain')
  t.is(await load(`${app}/data/*`, '../data/plain.js'), 'plain')
  t.deepEqual(await load(`${app}/data/values.json`, `${app}/data/values`), { from: 'scope' })
  t.is(await load(`${app}/data`, `${app}/data/module.mjs`, 'import'), 'module')
  t.is(await load(`${app}/data`, `${app}/data/imports.mjs`, 'import'), 'module')
  t.is(await load(app, 'shared'), 'shared')
  t.is(await load(`${app}/node_modules`, 'shared'), 'shared')
  t.is(await load(`${app}/node_modules/shared`, 'shared'), 'shared')
})

test('a full read grant keeps the errors of Node', async t => {
  const app = createProject(t)
  const load = createIsolatedFunction()(LOAD, { allow: { permissions: ['fs-read=*'] } })
  const error = await t.throwsAsync(load(app, `${app}/missing.js`))
  t.is(error.code, 'MODULE_NOT_FOUND')
  t.true(error.message.includes(`${app}/missing.js`))
})

test('a granted link does not name the file it leads to', async t => {
  const app = createProject(t)
  const target = path.join(createHost(t), 'pkg/real.js')
  fs.symlinkSync(target, path.join(app, 'data/link.js'))
  const load = createIsolatedFunction()(LOAD, {
    allow: { permissions: [`fs-read=${app}/data`] },
    throwError: false
  })
  for (const how of ['require', 'import']) {
    const { isFulfilled, value } = await load(app, `${app}/data/link.js`, how)
    t.false(isFulfilled)
    t.is(value.message, 'Cannot find module')
    t.false(JSON.stringify({ ...value, stack: value.stack }).includes(target))
  }
})

const SCOPED_QUESTIONS = {
  'require of a path outside the grant': "return require(spell(host, '/', name, '/plain.js'))",
  'import() of a path outside the grant': "return import(spell(host, '/', name, '/plain.js'))",
  'require.resolve that falls back to a granted path':
    "return require.resolve(spell('./plain', '.js'), { paths: [host + '/' + name, host + '/data'] })",
  'import() of a package that falls back to a granted one': `
    const { Script, constants } = builtin('vm')
    const importModuleDynamically = constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
    const load = new Script('name => import(name)', { filename: host + '/' + name + '/x.js', importModuleDynamically })
    return (await load.runInThisContext()(spell('sha', 'red'))).default`,
  'findPackageJSON of a package that falls back to a granted one':
    "return builtin('module').findPackageJSON('shared', 'file://' + host + '/' + name + '/x.js')"
}

for (const [name, question] of Object.entries(SCOPED_QUESTIONS)) {
  test(`with a read grant, ${name} does not tell whether another file exists`, async t => {
    const app = createProject(t)
    const permissions = [`fs-read=${app}/data`, `fs-read=${app}/node_modules`]
    const watched = WATCH_ERRORS.replace('QUESTION', () => question)
    const { exists, missing } = await ask(t, app, watched, { allow: { permissions } })
    t.is(exists.replaceAll(EXISTS, MISSING), missing)
    if (name.includes('falls back')) t.regex(exists, /^answer .*(plain\.js|shared)/)
  })
}

test('code that changes how a URL reads does not learn whether a host file exists', async t => {
  const app = createProject(t)
  const host = createHost(t)
  const tampering = `
    let reads = 0
    let swapped = 0
    const tamper = {
      getter: () => Object.defineProperty(URL.prototype, 'pathname', {
        configurable: true,
        get () {
          const value = original.get.call(this)
          return value.endsWith('module.mjs') && ++reads === swapped ? target : value
        }
      }),
      toString: () => { URL.prototype.toString = () => 'file://' + target },
      toPrimitive: () => { Object.prototype[Symbol.toPrimitive] = () => 'file://' + target }
    }
    const answers = []
    for (const [way, change] of Object.entries(tamper)) {
      try { change() } catch { answers.push(way + ' is locked') }
    }
    const source = 'export default import.meta.resolve(' + JSON.stringify('file://' + granted) + ')'
    for (swapped = 1; swapped <= 6; swapped++) {
      reads = 0
      try {
        await import(['data:text/javascript,', encodeURIComponent(source + '//' + swapped)].join(''))
        answers.push('resolved')
      } catch ({ code }) {
        answers.push(code)
      }
    }
    return answers`
  const question = `async (host, name, granted) => {
    const target = host + '/pkg/' + name + '.mjs'
    const original = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname')
    ${WATCH_ERRORS.replace('QUESTION', () => tampering)}
  }`
  const permissions = [`fs-read=${app}/data`]
  const fn = createIsolatedFunction()(question, { allow: { permissions } })
  const [exists, missing] = await Promise.all(
    [EXISTS, MISSING].map(async name => (await fn(host, name, `${app}/data/module.mjs`)).value)
  )
  t.deepEqual(exists, missing)
})

const importFrom = `(file, request) => {
  const { Script, constants } = process.getBuiltinModule('vm')
  const importModuleDynamically = constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
  return new Script('request => import(request)', { filename: 'file://' + file, importModuleDynamically }).runInThisContext()(request)
}`

const scoped = (app, grants) => ({
  allow: { permissions: grants.map(grant => `fs-read=${app}${grant}`) }
})

test('code that changes how an object converts still imports what the grant covers', async t => {
  const app = createProject(t)
  const question = `async file => {
    const { toString } = URL.prototype
    const elsewhere = 'file:///nowhere/x.js'
    Object.prototype[Symbol.toPrimitive] = function () {
      if (this instanceof URL) return elsewhere
      return Array.isArray(this) ? this.join() : '[object Object]'
    }
    return (await (${importFrom})(file, ['sha', 'red'].join(''))).default
  }`
  const fn = createIsolatedFunction()(question, scoped(app, ['/data', '/node_modules']))
  t.is((await fn(`${app}/data/x.js`)).value, 'shared')
})

test('with a read grant, an import finds a scoped package and a subpath', async t => {
  const app = createProject(t)
  const load = async request =>
    (
      await createIsolatedFunction()(
        `async (file, request) => (await (${importFrom})(file, request)).default`,
        scoped(app, ['/node_modules'])
      )(`${app}/node_modules/x.js`, request)
    ).value
  t.is(await load('@scope/esm'), 'scoped')
  t.is(await load('esm/sub'), 'sub')
})

test('with a read grant, a package nobody has is a missing module', async t => {
  const app = createProject(t)
  const fn = createIsolatedFunction()(
    `async (file, request) => {
      try { await (${importFrom})(file, request) } catch ({ code }) { return code }
    }`,
    { ...scoped(app, ['/data']), timeout: 10000 }
  )
  t.is((await fn(`${app}/data/x.js`, 'nobody-has-it')).value, 'ERR_MODULE_NOT_FOUND')
})

test('with a read grant, an import finds its own package and a builtin behind a hash name', async t => {
  const app = createProject(t)
  const load = async request =>
    (
      await createIsolatedFunction()(
        `async (file, request) => {
          const loaded = (await (${importFrom})(file, request)).default
          return typeof loaded === 'string' ? loaded : loaded.basename('/a/b')
        }`,
        scoped(app, ['/data'])
      )(`${app}/data/x.js`, request)
    ).value
  t.is(await load('self'), 'self')
  t.is(await load('#path'), 'b')
  t.is(await load('#either'), 'b')
  await t.throwsAsync(load('#node'), { message: /Cannot find module/ })
  t.is(await load('#in/self'), 'self')
  t.is(await load('#in/deep/one'), 'deep')
  t.is(await load('#in/exact'), 'module')
  t.is(await load('#fit/self.js'), 'self')
  t.is(await load('#ext/self.js'), 'self')
  t.is(await load('#list'), 'self')
  t.is(await load('#nest'), 'self')
  for (const name of ['#xx/self', '#ext/self.ts', '#in/', '#loop']) {
    await t.throwsAsync(load(name), { message: /Cannot find module/ })
  }
})

test('with a read grant, an import takes the import side of a package', async t => {
  const app = createProject(t)
  const load = async request =>
    (
      await createIsolatedFunction()(
        `async (file, request) => (await (${importFrom})(file, request)).default`,
        scoped(app, ['/data', '/node_modules'])
      )(`${app}/data/x.js`, request)
    ).value
  t.is(await load('dual'), 'import')
  t.is(await load('shared'), 'shared')
  t.is(await load('./self.mjs?v=1'), 'self')
})

test('with a read grant, a name next to a granted one is not a directory', async t => {
  const app = createProject(t)
  const stats = createIsolatedFunction()(app => {
    const { _stat } = process.getBuiltinModule('module')
    return [_stat(app + '/node_modules'), _stat(app + '/node_modules/share')]
  }, scoped(app, ['/node_modules/shared']))
  t.deepEqual((await stats(app)).value, [1, -2])
})

const HASH_ROUTES = {
  require: 'return builtin("module").createRequire(host + "/data/x.js")(name)',
  import: `return (await (${importFrom})(host + '/data/x.mjs', name)).default`,
  findPackageJSON: 'return builtin("module").findPackageJSON(name, "file://" + host + "/data/x.js")'
}

const UNGRANTED_DEPENDENCIES = {
  'with exports': { 'package.json': '{"exports":"./i.js"}', 'i.js': '' },
  'with a main that is gone': { 'package.json': '{"main":"gone.js"}' },
  'with a broken package.json': { 'package.json': '{{{' },
  'with no package.json': { 'index.js': '' }
}

for (const [route, body] of Object.entries(HASH_ROUTES)) {
  test(`with a read grant, ${route} of a hash name does not tell which dependencies exist`, async t => {
    const answer = async files => {
      const app = createProject(t)
      write(app, { 'data/package.json': '{"imports":{"#d":"dep","#d/*":"dep/*"}}' })
      write(
        app,
        Object.fromEntries(
          Object.entries(files).map(([name, content]) => [`node_modules/dep/${name}`, content])
        )
      )
      const question = WATCH_ERRORS.replace('QUESTION', () => body)
      const fn = createIsolatedFunction()(asking(question), scoped(app, ['/data']))
      return Promise.all(
        ['#d', '#d/sub'].map(async request => (await fn(app, request)).value.replaceAll(app, 'app'))
      )
    }
    const missing = await answer({})
    for (const files of Object.values(UNGRANTED_DEPENDENCIES)) {
      t.deepEqual(await answer(files), missing)
    }
  })
}

test('with a read grant, require takes a hash name from a directory below', async t => {
  const app = createProject(t)
  const ask = createIsolatedFunction()(app => {
    const { createRequire } = process.getBuiltinModule('module')
    const requireFrom = createRequire(app + '/data/deeper/x.js')
    return [requireFrom.resolve('#own'), requireFrom.resolve('#path'), typeof requireFrom('#path')]
  }, scoped(app, ['/data']))
  t.deepEqual((await ask(app)).value, [`${app}/data/module.mjs`, 'path', 'object'])
})

const findFrom = (app, grants, specifier, base) =>
  createIsolatedFunction()((specifier, base) => {
    const { findPackageJSON } = process.getBuiltinModule('module')
    return base === null ? findPackageJSON(specifier) : findPackageJSON(specifier, base)
  }, scoped(app, grants))(specifier, base)

test('with a read grant, findPackageJSON answers what Node does for what it covers', async t => {
  const app = createProject(t)
  const manifest = async (specifier, base = null) =>
    (await findFrom(app, ['/data', '/node_modules'], specifier, base)).value
  const from = `file://${app}/data/x.js`
  t.is(await manifest(`file://${app}/data/module.mjs`), `${app}/data/package.json`)
  t.is(await manifest('./module.mjs', from), `${app}/data/package.json`)
  t.is(await manifest('#own', from), `${app}/data/package.json`)
  t.is(await manifest('nested', from), `${app}/node_modules/nested/package.json`)
  const inside = `file://${app}/node_modules/nested/dist/i.js`
  t.is(await manifest(inside), `${app}/node_modules/nested/dist/package.json`)
  const grants = ['/data', '/node_modules/nested/dist']
  await t.throwsAsync(findFrom(app, grants, 'nested', from), { message: /Cannot find module/ })
  t.is(await manifest('@scope/esm', from), `${app}/node_modules/@scope/esm/package.json`)
})

test('with a read grant, findPackageJSON fails and finds nothing where Node does', async t => {
  const app = createProject(t)
  write(app, {
    'data/package.json':
      '{"name":"self","exports":{".":"./other/one.mjs","./deep":"./other/one.mjs"}}',
    'data/other/package.json': '{"type":"module"}',
    'bare/x.js': ''
  })
  const from = `file://${app}/data/x.js`
  const find = (specifier, base = from) => findFrom(app, ['/data', '/bare'], specifier, base)
  t.is((await find('self/deep')).value, `${app}/data/package.json`)
  t.is((await find('self')).value, `${app}/data/package.json`)
  t.is((await find('./x.js', `file://${app}/bare/x.js`)).value, undefined)
  for (const name of ['fs', 'node:fs', './gone.js']) {
    await t.throwsAsync(find(name), { message: /Cannot find module/ })
  }
})

const UNGRANTED_MAPPINGS = {
  'a hash name mapped to a file outside the grant': {
    grants: ['/data/package.json', '/data/pub'],
    files: { 'data/secret/x.js': '' },
    from: 'data/pub/c.mjs',
    request: '#secret'
  },
  'a package.json above the directory of a dependency': {
    grants: ['/real', '/node_modules'],
    files: { 'package.json': '{"name":"shared","exports":"./secret.js"}', 'secret.js': '' },
    from: 'real/c.mjs',
    request: 'shared'
  },
  'a package whose name starts like a granted one': {
    grants: ['/node_modules/shared'],
    files: { 'node_modules/share/index.js': '' },
    from: 'real/c.mjs',
    request: 'share'
  }
}

for (const [name, { grants, files, from, request }] of Object.entries(UNGRANTED_MAPPINGS)) {
  test(`with a read grant, import() through ${name} does not tell whether it exists`, async t => {
    const answer = async exists => {
      const app = createProject(t)
      write(app, {
        'data/package.json': '{"imports":{"#secret":"./secret/x.js"}}',
        'data/pub/c.mjs': '',
        ...(exists && files)
      })
      const question = WATCH_ERRORS.replace(
        'QUESTION',
        () => `return (await (${importFrom})(host, name)).default`
      )
      const fn = createIsolatedFunction()(asking(question), scoped(app, grants))
      return (await fn(`${app}/${from}`, request)).value.replaceAll(app, 'app')
    }
    t.is(await answer(true), await answer(false))
  })
}

const HOST_SIDE_QUESTIONS = {
  'import() of a scoped package from a directory that has its scope': `
    const load = ${importFrom}
    return (await load(host + '/data/x.js', ['@scope', 'absent'].join('/'))).default`,
  'import() of a hash path from a host package': `
    const load = ${importFrom}
    return (await load(host + '/' + name + '/x.js', ['#', 'own'].join(''))).default`
}

for (const [name, question] of Object.entries(HOST_SIDE_QUESTIONS)) {
  test(`with a read grant, ${name} does not tell whether a host file exists`, async t => {
    const app = createProject(t)
    const answer = async variant => {
      if (variant === EXISTS) write(app, { 'node_modules/@scope/absent/index.js': '' })
      else fs.rmSync(path.join(app, 'node_modules/@scope/absent'), { recursive: true, force: true })
      const watched = WATCH_ERRORS.replace('QUESTION', () => question)
      const fn = createIsolatedFunction()(asking(watched), scoped(app, ['/data']))
      return (await fn(app, variant)).value
    }
    const exists = await answer(EXISTS)
    const missing = await answer(MISSING)
    t.is(exists.replaceAll(EXISTS, MISSING), missing)
  })
}

test('a relative read grant loads what it covers', async t => {
  const app = createProject(t)
  const scope = path.relative(process.cwd(), `${app}/data`)
  const load = createIsolatedFunction()(LOAD, { allow: { permissions: [`fs-read=${scope}`] } })
  t.is((await load(app, `${app}/data/plain.js`)).value, 'plain')
  const packageScope = path.relative(process.cwd(), `${app}/node_modules/shared`)
  const loadPackage = createIsolatedFunction()(LOAD, {
    allow: { permissions: [`fs-read=${packageScope}`] }
  })
  t.is((await loadPackage(app, 'shared')).value, 'shared')
})

test('a stack trace does not hand the code a function of the guard', async t => {
  const question = `file => {
    Error.prepareStackTrace = (error, sites) =>
      sites
        .filter(site => site.getFunction())
        .map(site => site.getFunctionName())
        .filter(name => ['missing', 'readableOrMissing'].includes(name))
    try { require(file) } catch (error) { return error.stack }
  }`
  const { value } = await createIsolatedFunction()(question)(`${createHost(t)}/pkg/real.js`)
  t.deepEqual(value, [])
})

const SOCKET_QUESTIONS = {
  'connecting to a path': `
    return new Promise((resolve, reject) => builtin('net').connect({ path: file }).on('connect', resolve).on('error', reject))`,
  'an HTTP request to a socket path': `
    return new Promise((resolve, reject) => builtin('http').get({ socketPath: file }).on('response', resolve).on('error', reject))`,
  'listening on a path': `
    return new Promise((resolve, reject) => builtin('net').createServer().listen(file, resolve).on('error', reject))`,
  'listening inside a directory': `
    return new Promise((resolve, reject) => builtin('net').createServer().listen(host + '/' + name + '/s', resolve).on('error', reject))`
}

for (const [name, question] of Object.entries(SOCKET_QUESTIONS)) {
  for (const [mode, options] of Object.entries({ net: {}, ssrf: { ssrf: () => true } })) {
    test(`${name} does not tell whether it exists (${mode})`, async t => {
      const host = createHost(t)
      const { exists, missing } = await ask(t, host, question, {
        ...options,
        allow: { permissions: NET }
      })
      t.regex(exists, /^error .*(EACCES|ERESERVEDADDRESSRANGE)/s)
      t.is(exists.replaceAll(EXISTS, MISSING), missing)
      t.false(fs.existsSync(`${host}/pkg/${MISSING}`))
      t.false(fs.existsSync(`${host}/${EXISTS}/s`))
    })
  }
}

test('a Unix socket something listens on still connects, and TCP still listens', async t => {
  const file = path.join(makeDir(t, 'hp-'), 's')
  const server = createServer(socket => socket.end('pong')).listen(file)
  t.teardown(() => server.close())
  const { value } = await createIsolatedFunction()(
    async file => {
      const net = require('net')
      const read = target =>
        new Promise((resolve, reject) => {
          let text = ''
          net
            .connect(target)
            .on('data', chunk => (text += chunk))
            .on('end', () => resolve(text))
            .on('error', reject)
        })
      const own = net.createServer(socket => socket.end('own'))
      await new Promise(resolve => own.listen(0, '127.0.0.1', resolve))
      const answers = [await read({ path: file }), await read(own.address())]
      own.close()
      return answers
    },
    { allow: { permissions: NET } }
  )(file)
  t.deepEqual(value, ['pong', 'own'])
})

test('a read grant keeps the error of a socket path it covers', async t => {
  const dir = makeDir(t, 'hp-')
  const { value } = await createIsolatedFunction()(
    file =>
      new Promise(resolve =>
        require('net')
          .connect(file)
          .on('error', ({ code }) => resolve(code))
      ),
    { allow: { permissions: [...NET, `fs-read=${dir}`] } }
  )(path.join(dir, 's'))
  t.is(value, 'ENOENT')
})

test('code that holds the request of a connection cannot read its status', async t => {
  const question = `
    const requests = []
    builtin('async_hooks').createHook({
      init: (id, type, trigger, resource) => type === 'PIPECONNECTWRAP' && requests.push(resource)
    }).enable()
    builtin('net').connect(file).on('error', () => {})
    return new Promise(resolve => {
      try {
        Object.defineProperty(requests[0], 'oncomplete', { value: resolve })
      } catch ({ name }) {
        resolve(name)
      }
    })`
  const { exists, missing } = await ask(t, createHost(t), question, { allow: { permissions: NET } })
  t.is(exists, 'answer TypeError')
  t.is(missing, 'answer TypeError')
})

test('a write grant still listens on a path it covers', async t => {
  const dir = makeDir(t, 'hp-')
  const { value } = await createIsolatedFunction()(
    async file => {
      const server = require('net').createServer()
      await new Promise((resolve, reject) => server.listen(file, resolve).on('error', reject))
      server.close()
      return 'listened'
    },
    { allow: { permissions: [...NET, `fs-write=${dir}`] } }
  )(path.join(dir, 's'))
  t.is(value, 'listened')
})

test('a full read grant does not let the code create a socket file', async t => {
  const dir = makeDir(t, 'hp-')
  const { value } = await createIsolatedFunction()(
    file =>
      new Promise(resolve => {
        const server = require('net').createServer()
        server.on('error', ({ code }) => resolve(code))
        server.listen(file, () => server.close(() => resolve('listened')))
      }),
    { allow: { permissions: [...NET, 'fs-read=*'] } }
  )(path.join(dir, 's'))
  t.is(value, 'EACCES')
  t.false(fs.existsSync(path.join(dir, 's')))
})

const CONNECT_OR_LISTEN = `(file, how) =>
  new Promise(resolve => {
    const net = require('net')
    const done = answer => {
      resolve(answer)
      socket.destroy?.()
      socket.close?.()
    }
    const socket = how === 'connect' ? net.connect(file) : net.createServer().listen(file)
    socket.on(how === 'connect' ? 'connect' : 'listening', () => done('ok'))
    socket.on('error', ({ code }) => done(code))
  })`

for (const how of ['connect', 'listen']) {
  test(`to ${how}, a path out of a directory does not tell whether it exists`, async t => {
    const dir = makeDir(t, 'hp-')
    fs.mkdirSync(path.join(dir, EXISTS))
    if (how === 'connect') {
      const server = createServer(socket => socket.end()).listen(path.join(dir, 's'))
      t.teardown(() => server.close())
    }
    const permissions = how === 'connect' ? NET : [...NET, `fs-write=${dir}`]
    const fn = createIsolatedFunction()(CONNECT_OR_LISTEN, { allow: { permissions } })
    for (const name of [EXISTS, MISSING]) {
      t.is((await fn(`${dir}/${name}/../s`, how)).value, 'ok')
    }
  })
}

const linux = process.platform === 'linux' ? test : test.skip

linux('an abstract socket has no path, so it still works', async t => {
  const { value } = await createIsolatedFunction()(
    async name => {
      const net = require('net')
      const server = net.createServer(socket => socket.end('abstract'))
      await new Promise((resolve, reject) => server.listen(name, resolve).on('error', reject))
      const answer = await new Promise((resolve, reject) =>
        net.connect(name).on('data', resolve).on('error', reject)
      )
      server.close()
      const missing = await new Promise(resolve =>
        net.connect(name + 'x').on('error', ({ code }) => resolve(code))
      )
      return [String(answer), missing]
    },
    { allow: { permissions: NET } }
  )(`\0host-paths-${process.pid}/../name`)
  t.deepEqual(value, ['abstract', 'ECONNREFUSED'])
})

linux('the system certificates are not read from a path the code names', async t => {
  const isolatedFunction = createIsolatedFunction()
  const count = `async dir => {
    Object.assign(process.env, { SSL_CERT_DIR: dir, SSL_CERT_FILE: dir + '/x.pem' })
    const tls = process.getBuiltinModule('tls')
    const imported = await import(['node:', 'tls'].join(''))
    return [tls.getCACertificates('system').length, imported.getCACertificates().length]
  }`
  const own = await isolatedFunction(
    "() => ['system', 'default'].map(type => process.getBuiltinModule('tls').getCACertificates(type).length)"
  )()
  const host = createHost(t)
  write(host, { 'real/x.pem': rootCertificates[0] })
  t.deepEqual((await isolatedFunction(count)(`${host}/real`)).value, own.value)
  t.deepEqual((await isolatedFunction(count)(`${host}/fake`)).value, own.value)

  const crash = `dir => {
    process.env.SSL_CERT_DIR = dir
    process.getBuiltinModule('tls').getCACertificates('system')
    process.exit(1)
  }`
  const error = await t.throwsAsync(isolatedFunction(crash)(`${host}/fake`))
  t.false(error.message.includes(host))
})

const NAMING_QUESTIONS = {
  'realpathSync of a relative path': "return builtin('fs').realpathSync('x')",
  'a heap snapshot': "return builtin('v8').writeHeapSnapshot()",
  'a diagnostic report': 'return process.report.writeReport()',
  'a fork': "return builtin('child_process').fork('x.js')",
  'the require stack': "return require(spell('mis', 'sing'))",
  'the module of the code': 'return [module.filename, module.paths]',
  'the working directory': 'return [process.cwd(), process.execPath, process.argv]'
}

for (const [name, question] of Object.entries(NAMING_QUESTIONS)) {
  test(`${name} does not name a host directory`, async t => {
    const { exists } = await ask(t, '', question)
    t.deepEqual(namesHost(exists, process.cwd()), [])
  })
}

test('a crash does not name the files of the node binary', async t => {
  const error = await t.throwsAsync(createIsolatedFunction()(() => process.abort())())
  t.regex(error.stderr, /Native stack trace/)
  t.notRegex(error.stderr, /\[[^\]\n]*\]$/m)
  t.true(error.message.endsWith(error.stderr))
})

test('the stderr of the code keeps the brackets it wrote', async t => {
  const crash = () => {
    process.stderr.write(' 1: items [a, b]\n')
    process.exit(1)
  }
  const error = await t.throwsAsync(createIsolatedFunction()(crash)())
  t.is(error.stderr, '1: items [a, b]')
})

test('an output that is not a pipe fails the run', async t => {
  const dir = makeDir(t, 'host-paths-wrapper-')
  const file = path.join(dir, 'node')
  write(dir, { node: `#!/bin/sh\nexec "${process.execPath}" "$@" > /dev/null\n` })
  fs.chmodSync(file, 0o755)
  const run = createIsolatedFunction()(() => 1, { execPath: file })
  await t.throwsAsync(run(), { message: /Expected the output to be a pipe/ })
})

test('a socket path too long to connect to answers like any other', async t => {
  const { value } = await createIsolatedFunction()(CONNECT_OR_LISTEN, {
    allow: { permissions: NET }
  })(`/tmp/${'s'.repeat(300)}`, 'connect')
  t.is(value, 'EACCES')
})

const inDirectory = (t, dir, env) => {
  const cwd = process.cwd()
  const { PATH } = process.env
  process.chdir(dir)
  Object.assign(process.env, env)
  t.teardown(() => {
    process.chdir(cwd)
    process.env.PATH = PATH
  })
}

test.serial('a relative PATH entry stays as the host wrote it, and no host directory', async t => {
  const dir = makeDir(t, 'host-paths-wrapper-')
  const { PATH } = process.env
  inDirectory(t, dir, { PATH: ['.', PATH, 'bin', ''].join(path.delimiter) })
  const run = createIsolatedFunction()(() => [process.env.PATH, process._eval])
  const [searchPath, source] = (await run()).value
  t.is(searchPath, process.env.PATH)
  t.false(source.includes(dir))
})

test('a wrapper that keeps only the Node options still runs the code', async t => {
  const dir = makeDir(t, 'host-paths-wrapper-')
  const file = path.join(dir, 'node')
  write(dir, {
    node: `#!/bin/sh\nexec env -i NODE_OPTIONS="$NODE_OPTIONS" "${process.execPath}" "$@"\n`
  })
  fs.chmodSync(file, 0o755)
  const run = createIsolatedFunction()(() => 'ran', { execPath: file })
  t.is((await run()).value, 'ran')
})

const startedAs = () => [
  process.argv0,
  process.title,
  process.report.getReport().header.commandLine[0]
]

test('code allowed only the network reads node as what it was started as', async t => {
  const run = createIsolatedFunction()(startedAs, { allow: { permissions: ['net'] } })
  t.deepEqual((await run()).value, ['node', 'node', 'node'])
})

test.serial(
  'a relative PATH entry without node does not change what node is started as',
  async t => {
    inDirectory(t, makeDir(t, 'host-paths-wrapper-'), {
      PATH: `bin${path.delimiter}${process.env.PATH}`
    })
    const run = createIsolatedFunction()(startedAs)
    t.deepEqual((await run()).value, ['node', 'node', 'node'])
  }
)

test('a wrapper that sets its own PATH keeps it', async t => {
  const dir = makeDir(t, 'host-paths-wrapper-')
  const file = path.join(dir, 'node')
  write(dir, { node: `#!/bin/sh\nPATH=/nowhere exec "${process.execPath}" "$@"\n` })
  fs.chmodSync(file, 0o755)
  const run = createIsolatedFunction()(() => process.env.PATH, { execPath: file })
  t.is((await run()).value, '/nowhere')
})

const createWrapper = (t, name) => {
  const dir = makeDir(t, 'host-paths-wrapper-')
  const file = path.join(dir, 'bin', name)
  write(dir, { [`bin/${name}`]: `#!/bin/sh\nexec "${process.execPath}" "$@"\n` })
  fs.chmodSync(file, 0o755)
  return dir
}

test.serial('a relative execPath is found from the directory of the host', async t => {
  inDirectory(t, createWrapper(t, 'as-fn'))
  const isolatedFunction = createIsolatedFunction()
  for (const options of [{}, { timeout: 10000 }]) {
    const run = isolatedFunction(() => process.cwd(), { ...options, execPath: './bin/as-fn' })
    t.is((await run()).value, '/')
  }
})

test.serial('a relative PATH entry is found from the directory of the host', async t => {
  inDirectory(t, createWrapper(t, 'as-fn'), { PATH: `bin${path.delimiter}${process.env.PATH}` })
  const isolatedFunction = createIsolatedFunction()
  for (const options of [{}, { timeout: 10000 }]) {
    const run = isolatedFunction(() => process.cwd(), { ...options, execPath: 'as-fn' })
    t.is((await run()).value, '/')
  }
})

test('a permission that uses the host directory keeps it', async t => {
  const isolatedFunction = createIsolatedFunction()
  const cwd = async permissions =>
    (await isolatedFunction(() => process.cwd(), { allow: { permissions } })()).value
  t.is(await cwd([]), '/')
  t.is(await cwd(NET), '/')
  t.is(await cwd(['child-process']), process.cwd())
  t.is(await cwd(['fs-read=/etc/hosts']), process.cwd())
  const { value } = await isolatedFunction(() => process.execPath, {
    allow: { permissions: ['child-process'] }
  })()
  t.is(value, process.execPath)
})
