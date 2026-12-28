'use strict'

const { realpathSync } = require('fs')
const esbuild = require('esbuild')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')
const walkSpecifiers = require('./walk-specifiers')

const ENTRY = 'index.js'

const MINIFY = (() => {
  return process.env.ISOLATED_FUNCTIONS_MINIFY === 'false'
    ? {}
    : {
        minifyWhitespace: true,
        minifyIdentifiers: false,
        minifySyntax: true
      }
})()

class CallerResolve {
  constructor (pluginData) {
    this.pluginData = pluginData
  }
}

const literalSpecifiers = content => {
  const specifiers = new Set()
  walkSpecifiers(content, specifier => specifiers.add(specifier))
  return specifiers
}

const isRuntimeModule = specifier => specifier.startsWith('node:') || isBuiltinModule(specifier)

const isPathSpecifier = specifier =>
  path.isAbsolute(specifier) || /^\.\.?(?:[\\/]|$)/.test(specifier)

const climbsOut = specifier => path.posix.normalize(specifier).split('/')[0] === '..'

const realpathOf = file => {
  try {
    return realpathSync.native(file)
  } catch {}
}

const asPrefix = dir => (dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)

const prefixesOf = dirs =>
  dirs.flatMap(dir => {
    const real = realpathOf(dir)
    return real ? [...new Set([asPrefix(path.resolve(dir)), asPrefix(real)])] : []
  })

const escapeChar = char => (/[\\^$.*+?()[\]{}|/-]/.test(char) ? `\\${char}` : char)

const literal = chars => chars.map(escapeChar).join('')

const divergingWithin = chars => {
  if (chars.length === 1) return `$|[^${literal(chars)}]`
  const head = chars.slice(0, chars.length >> 1)
  return `${divergingWithin(head)}|(${literal(head)}(?:${divergingWithin(
    chars.slice(head.length)
  )}))`
}

const sharedLength = ([first, ...rest]) => {
  let length = 0
  while (length < first.length && rest.every(chars => chars[length] === first[length])) length++
  return length
}

const isExhausted = tails => tails.some(tail => tail.length === 0)

const divergingFrom = prefixes => {
  const length = sharedLength(prefixes)
  if (length > 0) {
    const shared = prefixes[0].slice(0, length)
    const tails = prefixes.map(chars => chars.slice(length))
    const within = divergingWithin(shared)
    return isExhausted(tails) ? within : `${within}|(${literal(shared)}(?:${divergingFrom(tails)}))`
  }
  const heads = [...new Set(prefixes.map(([head]) => head))]
  const branches = heads.flatMap(head => {
    const tails = prefixes.filter(chars => chars[0] === head).map(chars => chars.slice(1))
    return isExhausted(tails) ? [] : [`${escapeChar(head)}(?:${divergingFrom(tails)})`]
  })
  return [`$|[^${literal(heads)}]`, ...branches].join('|')
}

const outsideOf = prefixes =>
  prefixes.length ? new RegExp(`^(?:${divergingFrom(prefixes.map(prefix => [...prefix]))})`) : /.*/

const refuse = text => ({ errors: [{ text }] })

const OUTSIDE = 'resolves outside the install directory'

const createReadGuard = ({ entry, specifiers, cwd, options }) => {
  const base = options.absWorkingDir ?? process.cwd()
  const readable = prefixesOf([
    cwd,
    ...(options.nodePaths ?? []).map(dir => path.resolve(base, dir))
  ])
  const isReadable = file => readable.some(prefix => file.startsWith(prefix))
  const callerFiles = new Set(
    options.tsconfig ? [realpathOf(path.resolve(base, options.tsconfig))] : []
  )
  const aliases = Object.keys(options.alias ?? {})

  const isCallerFile = ({ importer, namespace }) =>
    namespace !== 'file' || !path.isAbsolute(importer) || !isReadable(importer)

  const isCallerAlias = specifier =>
    !specifier.split('/').includes('..') &&
    aliases.some(alias => specifier === alias || specifier.startsWith(`${alias}/`))

  const leavesInstall = ({ path: specifier, resolveDir }) =>
    isPathSpecifier(specifier)
      ? !isReadable(path.resolve(resolveDir, specifier))
      : climbsOut(specifier)

  const trust = ({ path: file, namespace, external }) => {
    if (file && !external && (namespace || 'file') === 'file') callerFiles.add(file)
  }

  const trustCallerPlugin = plugin => ({
    name: plugin.name,
    setup: build =>
      plugin.setup({
        ...build,
        onResolve: (filter, callback) =>
          build.onResolve(filter, async args => {
            const resolved = await callback(
              args.pluginData instanceof CallerResolve
                ? { ...args, pluginData: args.pluginData.pluginData }
                : args
            )
            if (resolved) trust(resolved)
            return resolved
          })
      })
  })

  const plugin = {
    name: 'isolated-function:guard-reads',
    setup (build) {
      const resolveForCaller = async args => {
        const resolved = await build.resolve(args.path, {
          importer: args.importer,
          kind: args.kind,
          namespace: args.namespace,
          resolveDir: args.resolveDir,
          with: args.with,
          pluginData: new CallerResolve(args.pluginData)
        })
        if (resolved.errors.length) return
        trust(resolved)
        return resolved
      }

      build.onResolve({ filter: /.*/ }, args => {
        if (args.pluginData instanceof CallerResolve || isRuntimeModule(args.path)) return
        const fromEntry = args.importer === entry
        if (fromEntry && !specifiers.has(args.path)) {
          return refuse(`Dependency '${args.path}' must be required with a string literal`)
        }
        if (isCallerAlias(args.path) || (!fromEntry && isCallerFile(args))) {
          return resolveForCaller(args)
        }
        if (leavesInstall(args)) return refuse(`Dependency '${args.path}' ${OUTSIDE}`)
      })

      build.onLoad({ filter: outsideOf(readable), namespace: 'file' }, args =>
        callerFiles.has(args.path) ? undefined : refuse(`A dependency import ${OUTSIDE}`)
      )
    }
  }

  const quotesHostFile = ({ location, notes = [] }) =>
    [location, ...notes.map(note => note.location)].some(quoted => {
      if (!quoted) return false
      const file = path.resolve(base, quoted.file)
      const real = realpathOf(file)
      return (
        real !== undefined && !isReadable(real) && !callerFiles.has(file) && !callerFiles.has(real)
      )
    })

  const redact = error => {
    const messages = [...(error.errors ?? []), ...(error.warnings ?? [])]
    if (!messages.some(quotesHostFile)) throw error
    const text = `A dependency import ${OUTSIDE}`
    throw Object.assign(new Error(`Build failed: ${text}`), { errors: [{ text }], warnings: [] })
  }

  return { plugin, trustCallerPlugin, redact }
}

module.exports = ({ content, cwd, nodePaths = [], esbuild: esbuildOpts = {} } = {}) => {
  const entry = path.resolve(cwd, ENTRY)
  const options = {
    bundle: true,
    write: false,
    platform: 'node',
    legalComments: 'eof',
    target: 'node24',
    logLevel: 'silent',
    nodePaths,
    ...MINIFY,
    ...esbuildOpts,
    preserveSymlinks: false,
    sourcesContent: false,
    stdin: {
      contents: content,
      resolveDir: path.dirname(entry),
      sourcefile: ENTRY
    }
  }
  const guard = createReadGuard({
    entry,
    specifiers: literalSpecifiers(content),
    cwd,
    options
  })
  return esbuild
    .build({
      ...options,
      plugins: [guard.plugin, ...(esbuildOpts.plugins ?? []).map(guard.trustCallerPlugin)]
    })
    .catch(guard.redact)
}
