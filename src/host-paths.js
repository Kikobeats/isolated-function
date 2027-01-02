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
  const { indexOf, slice } = String.prototype
  const NativeSet = Set
  const { keys } = Object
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

  /* The resolver of `import` looks files up without `Module._stat`, and code can
     tell what it met. So it only gets a path the code may read, and every other
     lookup goes through the resolver of `require`. */
  const resolveAsRequire = (request, parentURL, conditions) => {
    const from = fileOfURL(parentURL) ?? parentURL
    const parent = new Module(from)
    parent.filename = from
    parent.paths = _nodeModulePaths(dirname(from))
    const target = isPrefix('file:', request) ? fileURLToPath(request) : request
    const options = { conditions: new NativeSet(conditions) }
    return apply(_resolveFilename, Module, [target, parent, false, options])
  }

  const readablePackageJSON = (file, isInstalled) => {
    let found
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      const candidate = join(dir, 'package.json')
      if (isReadable(candidate) && _stat(candidate) === 0) found = candidate
      const isRoot = isInstalled ? basename(dirname(dir)) === 'node_modules' : found !== undefined
      if ((isRoot && found !== undefined) || dir === dirname(dir)) return found
    }
  }

  const isImport = ({ conditions }) => {
    for (let index = 0; index < conditions?.length; index++) {
      if (conditions[index] === 'import') return true
    }
    return false
  }

  const targetFor = (conditional, conditions) => {
    const names = keys(conditional)
    for (let index = 0; index < names.length; index++) {
      for (let at = 0; at < conditions.length; at++) {
        if (names[index] === conditions[at] || names[index] === 'default') {
          return conditional[names[index]]
        }
      }
    }
  }

  /* `import` takes a `#` name mapped to a builtin, and `require` refuses it. */
  const builtinBehind = (request, parentURL, conditions) => {
    const scope = request[0] === '#' && readablePackageJSON(fileOfURL(parentURL), false)
    if (!scope) return
    let target = parse(readFileSync(scope, 'utf8')).imports?.[request]
    while (typeof target === 'object' && target) target = targetFor(target, conditions)
    if (typeof target === 'string' && isBuiltin(target)) return target
  }

  Module._stat = stat

  Module._resolveFilename = (specifier, ...args) => {
    const text = `${specifier}`
    const request = isPrefix(ONLY_REQUIRE, text) ? apply(slice, text, [ONLY_REQUIRE.length]) : text
    if (isBuiltin(request)) return request
    return readableOrMissing('MODULE_NOT_FOUND', request, () =>
      apply(_resolveFilename, Module, [request, ...args])
    )
  }

  Module.findPackageJSON = (specifier, base) => {
    const request = `${specifier}`
    return readableOrMissing('ERR_MODULE_NOT_FOUND', request, () => {
      const parentURL = base === undefined ? request : `${base}`
      if (isPath(request)) return readablePackageJSON(fileOfURL(request, parentURL), false)
      const file = resolveAsRequire(request, parentURL, ['node', 'import'])
      return readablePackageJSON(file, apply(indexOf, file, [`${sep}node_modules${sep}`]) !== -1)
    })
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
        const { conditions } = context
        const file =
          builtinBehind(request, parentURL, conditions) ??
          resolveAsRequire(request, parentURL, conditions)
        const url = isBuiltin(file)
          ? isPrefix('node:', file)
            ? file
            : `node:${file}`
          : apply(hrefOf, pathToFileURL(file), [])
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

const install = ({ readScopes, hidesHost, searchPath, guards }) => {
  const { permission, platform } = process
  const has = permission.has.bind(permission)
  const { startsWith } = String.prototype
  const apply = Reflect.apply
  const isPrefix = (prefix, text) => apply(startsWith, text, [prefix])
  const isReadable = file => typeof file === 'string' && has('fs.read', file)
  const isWritable = file => has('fs.write', file)

  if (hidesHost) process.execPath = process.argv[0] = 'node'
  if (searchPath) {
    const { launched, written } = searchPath
    process.env.PATH = process.env.PATH.replace(launched, () => written)
  }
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
const preludeFor = (permissions, searchPath) => {
  const readScopes = JSON.stringify(readScopesOf(permissions))
  return `;(() => {'use strict';(${install})({readScopes:${readScopes},hidesHost:${!needsHost(
    permissions
  )},searchPath:${JSON.stringify(searchPath)},guards:${GUARDS_SOURCE}})})();\n`
}

module.exports = { needsHost, preludeFor }
