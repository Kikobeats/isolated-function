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
  const { dirname, join } = require('node:path')
  const { fileURLToPath, pathToFileURL } = require('node:url')
  const { _resolveFilename, _stat, findPackageJSON, isBuiltin } = Module
  const { indexOf, slice } = String.prototype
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
      if (isPrefix(`${dir}/`, readScopes[index])) return true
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

  const readableOrMissing = (code, request, resolve, fileOf = file => file) => {
    if (readScopes.length > 0) {
      try {
        const resolved = resolve()
        if (isReadable(fileOf(resolved))) return resolved
      } catch {}
    }
    throw missing(code, request)
  }

  const fileOfURL = (url, parentURL) => {
    try {
      return fileURLToPath(apply(hrefOf, new ParseURL(url, parentURL), []))
    } catch {}
  }

  const packageNameOf = request => {
    const scopeEnd = request[0] === '@' ? apply(indexOf, request, ['/']) + 1 : 0
    const end = apply(indexOf, request, ['/', scopeEnd])
    return end === -1 ? request : apply(slice, request, [0, end])
  }

  const nearestPackageParent = (request, parentURL) => {
    const parent = fileOfURL(parentURL)
    if (parent === undefined) return
    const name = packageNameOf(request)
    for (let dir = dirname(parent); ; dir = dirname(dir)) {
      if (stat(join(dir, 'node_modules', name)) === IS_DIRECTORY) {
        return apply(hrefOf, pathToFileURL(join(dir, 'index.js')), [])
      }
      if (dir === dirname(dir)) return
    }
  }

  /* An import looks files up without `Module._stat`, and code can watch the
     errors it makes through a setter on a prototype. So this finds a parent
     from which the import only meets files the code may read, if there is one. */
  const importParent = (request, parentURL) => {
    if (isPath(request)) return isReadable(fileOfURL(request, parentURL)) ? parentURL : undefined
    if (request[0] === '#') return isReadable(fileOfURL(parentURL)) ? parentURL : undefined
    return nearestPackageParent(request, parentURL)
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
    return readableOrMissing('MODULE_NOT_FOUND', request, () =>
      apply(_resolveFilename, Module, [request, ...args])
    )
  }

  Module.findPackageJSON = (specifier, base) => {
    const request = `${specifier}`
    return readableOrMissing('ERR_MODULE_NOT_FOUND', request, () => {
      const parentURL = importParent(request, `${base}`)
      return parentURL && findPackageJSON(request, parentURL)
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
        const parentURL = importParent(request, `${context.parentURL}`)
        return parentURL
          ? next(request, { ...context, parentURL })
          : next(`${ONLY_REQUIRE}${request}`, context)
      }
      return readableOrMissing(code, request, load, ({ url }) => fileURLToPath(url))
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
  if (platform === 'linux') guards.guardCertificates()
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
