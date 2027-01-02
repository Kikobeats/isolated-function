'use strict'

const path = require('node:path')

const READ_SCOPE = 'fs-read='

/* Each function here is copied into the child as source, so it can only use
   what it is given. They run before any other code, which can replace every
   built-in later, so they keep the built-ins they need. */

/* The module loader looks a file up before the permission model refuses to read
   it, so a file that exists and one that does not fail differently. Here every
   file the code may not read is missing, with one error. */
const guardModules = ({ readScopes, isReadable, isPrefix }) => {
  const Module = require('node:module')
  const { basename, dirname, join, sep } = require('node:path')
  const { fileURLToPath, pathToFileURL } = require('node:url')
  const { readFileSync } = require('node:fs')
  const { _nodeModulePaths, _resolveFilename, _stat, isBuiltin } = Module
  const { endsWith, indexOf, slice, split } = String.prototype
  const { join: joinParts } = Array.prototype
  const NativeSet = Set
  const { keys } = Object
  const { isArray } = Array
  const { parse } = JSON
  const ParseURL = URL
  const hrefOf = Object.getOwnPropertyDescriptor(ParseURL.prototype, 'href').get
  const apply = Reflect.apply
  const NativeError = Error

  /* An import looks a file up without asking, at the path it reads off a URL,
     so the code must not be able to change what is read. */
  if (readScopes.length > 0) {
    Object.defineProperty(ParseURL.prototype, Symbol.toPrimitive, { value: undefined })
    Object.freeze(ParseURL.prototype)
  }

  const IS_DIRECTORY = 1
  const IS_MISSING = -2
  const ONLY_REQUIRE = 'isolated-function:'

  const leadsToScope = dir => {
    for (let index = 0; index < readScopes.length; index++) {
      if (isPrefix(join(dir, sep), readScopes[index])) return true
    }
    return false
  }

  const stat = file => {
    if (isReadable(file)) return _stat(file)
    return leadsToScope(file) ? IS_DIRECTORY : IS_MISSING
  }

  const isPath = request =>
    request[0] === '.' || request[0] === '/' || apply(indexOf, request, [':']) !== -1

  const missing = (code, request) => {
    const error = new NativeError(
      isPath(request) ? 'Cannot find module' : `Cannot find module '${request}'`
    )
    error.code = code
    return error
  }

  const readableOrMissing = (code, request, resolve, isAllowed = isReadable) => {
    if (readScopes.length > 0) {
      try {
        const resolved = resolve()
        if (isAllowed(resolved)) return resolved
      } catch {}
    }
    throw missing(code, request)
  }

  const fileOfURL = (url, parentURL) => {
    try {
      return fileURLToPath(apply(hrefOf, new ParseURL(url, parentURL), []))
    } catch {}
  }

  const readablePackageJSON = (file, isInstalled) => {
    let found
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const candidate = join(dir, 'package.json')
      if (isReadable(candidate) && _stat(candidate) === 0) found = candidate
      const isRoot = isInstalled ? basename(dirname(dir)) === 'node_modules' : found !== undefined
      if (isRoot || dir === dirname(dir)) return found
    }
  }

  const matches = (name, conditions) => {
    for (let index = 0; index < conditions.length; index++) {
      if (name === conditions[index]) return true
    }
    return name === 'default'
  }

  const targetFor = (value, conditions) => {
    if (typeof value === 'string') {
      return value[0] === '#' || isPrefix('node:', value) ? undefined : value
    }
    if (!value) return value
    const names = keys(value)
    for (let index = 0; index < names.length; index++) {
      if (isArray(value) || matches(names[index], conditions)) {
        const target = targetFor(value[names[index]], conditions)
        if (target !== undefined) return target
      }
    }
  }

  /* The keys of `imports` can hold a `*`, and the longest one that fits wins. */
  const patternFor = (imports, request) => {
    const names = keys(imports)
    let best
    for (let index = 0; index < names.length; index++) {
      const name = names[index]
      const star = apply(indexOf, name, ['*'])
      if (star === -1 || request.length < name.length) continue
      if (best && (star - best.star || name.length - best.name.length) <= 0) continue
      const tail = apply(slice, name, [star + 1])
      if (!isPrefix(apply(slice, name, [0, star]), request)) continue
      if (!apply(endsWith, request, [tail])) continue
      const match = apply(slice, request, [star, request.length - tail.length])
      best = { name, star, match }
    }
    return best
  }

  /* Node looks the package of a `#` name up without asking, so the name is
     translated here, from a package.json the code may read. */
  const importedTarget = (request, from, conditions) => {
    const scope = readablePackageJSON(from, false)
    const { imports } = parse(readFileSync(scope, 'utf8'))
    const pattern = imports[request] === undefined ? patternFor(imports, request) : undefined
    let target = targetFor(imports[pattern ? pattern.name : request], conditions)
    if (pattern) target = apply(joinParts, apply(split, target, ['*']), [pattern.match])
    return isPrefix('./', target) ? join(dirname(scope), target) : target
  }

  /* The resolver of `import` looks files up without `Module._stat`, and code can
     tell what it met. So it only gets a path the code may read, and every other
     lookup goes through the resolver of `require`. */
  const resolveAsRequire = (request, parentURL, conditions) => {
    const from = fileOfURL(parentURL) ?? parentURL
    const target = request[0] === '#' ? importedTarget(request, from, conditions) : request
    const parent = new Module(from)
    parent.filename = from
    parent.paths = _nodeModulePaths(dirname(from))
    const options = { conditions: new NativeSet(conditions) }
    return apply(_resolveFilename, Module, [target, parent, false, options])
  }

  const isImport = ({ conditions }) => {
    for (let index = 0; index < conditions?.length; index++) {
      if (conditions[index] === 'import') return true
    }
    return false
  }

  Module._stat = stat

  Module._resolveFilename = (specifier, ...args) => {
    const text = `${specifier}`
    const request = isPrefix(ONLY_REQUIRE, text) ? apply(slice, text, [ONLY_REQUIRE.length]) : text
    if (isBuiltin(request)) return request
    return readableOrMissing(
      'MODULE_NOT_FOUND',
      request,
      () => {
        if (request[0] !== '#') return apply(_resolveFilename, Module, [request, ...args])
        const target = importedTarget(request, args[0].filename, ['require', 'node'])
        return apply(_resolveFilename, Module, [target, ...args])
      },
      resolved => isBuiltin(resolved) || isReadable(resolved)
    )
  }

  /* A package that names itself is the one the file asking is in. */
  const ownPackageJSON = (request, parentURL) => {
    const scope = readablePackageJSON(fileOfURL(parentURL), false)
    if (!scope) return
    const { name } = parse(readFileSync(scope, 'utf8'))
    if (request === name || isPrefix(`${name}/`, request)) return scope
  }

  const findPackage = (request, parentURL) => {
    if (isPath(request)) {
      const file = fileOfURL(request, parentURL)
      if (isReadable(file) && _stat(file) < 0) throw new NativeError()
      return readablePackageJSON(file, false)
    }
    if (isBuiltin(request)) throw new NativeError()
    const own = ownPackageJSON(request, parentURL)
    if (own) return own
    const file = resolveAsRequire(request, parentURL, ['node', 'import'])
    return readablePackageJSON(file, apply(indexOf, file, [`${sep}node_modules${sep}`]) !== -1)
  }

  Module.findPackageJSON = (specifier, base) => {
    const request = `${specifier}`
    const parentURL = base === undefined ? request : `${base}`
    return readableOrMissing(
      'ERR_MODULE_NOT_FOUND',
      request,
      () => findPackage(request, parentURL),
      found => found === undefined || isReadable(found)
    )
  }

  Module.registerHooks({
    resolve (specifier, context, next) {
      const request = `${specifier}`
      if (isBuiltin(request) || isPrefix('node:', request) || isPrefix('data:', request)) {
        return next(request, context)
      }
      const code = isImport(context) ? 'ERR_MODULE_NOT_FOUND' : 'MODULE_NOT_FOUND'
      /* A hook cannot tell a require from an import. To an import this prefix is
         a URL it does not look up; `Module._resolveFilename` takes it off. */
      const load = () => {
        const parentURL = `${context.parentURL}`
        if (isPath(request) && isReadable(fileOfURL(request, parentURL))) {
          return next(request, { ...context, parentURL })
        }
        try {
          const required = next(`${ONLY_REQUIRE}${request}`, context)
          if (!isPrefix(ONLY_REQUIRE, required.url)) return required
        } catch {}
        const file = resolveAsRequire(request, parentURL, context.conditions)
        const url = isBuiltin(file) ? `node:${file}` : apply(hrefOf, pathToFileURL(file), [])
        return { url, shortCircuit: true }
      }
      const isAllowed = ({ url }) => isPrefix('node:', url) || isReadable(fileURLToPath(url))
      return readableOrMissing(code, request, load, isAllowed)
    }
  })
}

/* The permission model has no say on the path of a Unix socket. Binding one
   creates a file, so it needs the same grant as writing one. */
const guardSockets = ({ isReadable, isWritable }) => {
  const { EACCES } = require('node:os').constants.errno
  const { defineProperty, getPrototypeOf } = Object
  const { normalize } = require('node:path')
  const apply = Reflect.apply

  /* The host reads the output from a pipe, which is the class of every socket
     with a path. */
  const { _handle: output } = process.stdout
  if (output?.constructor.name !== 'Pipe') throw new Error('Expected the output to be a pipe')
  const pipe = getPrototypeOf(output)
  const { bind, connect } = pipe
  const isAbstract = name => name[0] === '\0'

  /* The system walks `..` through directories that have to exist, which a
     check of the path does not. */
  const nameOf = rawName => {
    const name = `${rawName}`
    return isAbstract(name) ? name : normalize(name)
  }

  pipe.bind = function (rawName, ...args) {
    const name = nameOf(rawName)
    if (!isAbstract(name) && !isWritable(name)) return -EACCES
    return apply(bind, this, [name, ...args])
  }

  pipe.connect = function (req, rawName) {
    const name = nameOf(rawName)
    if (isAbstract(name) || isReadable(name)) return apply(connect, this, [req, name])
    const { oncomplete } = req
    defineProperty(req, 'oncomplete', {
      __proto__: null,
      configurable: false,
      enumerable: true,
      writable: false,
      value (status, ...args) {
        return apply(oncomplete, this, [status === 0 ? 0 : -EACCES, ...args])
      }
    })
    const status = apply(connect, this, [req, name])
    return status ? -EACCES : status
  }
}

/* On Linux the system certificates are read from the path in these variables,
   and nothing checks that path. */
const guardCertificates = () => {
  const tls = require('node:tls')
  const { env } = process
  const { getCACertificates } = tls
  tls.getCACertificates = type => {
    const store = type === undefined ? undefined : `${type}`
    delete env.SSL_CERT_FILE
    delete env.SSL_CERT_DIR
    return getCACertificates(store)
  }
}

const install = ({ readScopes, hidesHost, guards }) => {
  const { permission, platform } = process
  const has = permission.has.bind(permission)
  const { startsWith } = String.prototype
  const apply = Reflect.apply
  const isPrefix = (prefix, text) => apply(startsWith, text, [prefix])
  const isReadable = file => typeof file === 'string' && has('fs.read', file)
  const isWritable = file => has('fs.write', file)

  if (hidesHost) process.execPath = process.argv[0] = 'node'
  if (platform !== 'win32') guards.guardSockets({ isReadable, isWritable })
  if (has('fs.read')) return
  if (platform !== 'darwin' && platform !== 'win32') guards.guardCertificates()
  guards.guardModules({ readScopes, isReadable, isPrefix })
}

const GUARDS_SOURCE = `{guardModules:${guardModules},guardSockets:${guardSockets},guardCertificates:${guardCertificates}}`

/* A function that only computes, or only reaches the network, has no use for
   the directory and the binary the host runs from. */
const needsHost = permissions => permissions.some(permission => permission !== 'net')

const readScopesOf = permissions =>
  permissions
    .filter(permission => permission.startsWith(READ_SCOPE))
    .map(permission => path.resolve(permission.slice(READ_SCOPE.length)))

/* Strict, so a stack trace cannot hand the code a function from in here. */
const preludeFor = permissions => {
  const readScopes = JSON.stringify(readScopesOf(permissions))
  return `;(() => {'use strict';(${install})({readScopes:${readScopes},hidesHost:${!needsHost(
    permissions
  )},guards:${GUARDS_SOURCE}})})();\n`
}

module.exports = { needsHost, preludeFor }
