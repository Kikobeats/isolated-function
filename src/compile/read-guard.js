'use strict'

const { readFileSync, realpathSync } = require('fs')
const { fileURLToPath } = require('url')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')
const outsideFilter = require('./outside-filter')

const OUTSIDE = 'resolves outside the install directory'

const SOURCE_MAP_COMMENT = /\/[/*][#@][ \t]*sourceMappingURL=([^\s*]+)/g

const URL_SPECIFIER = /^(?:data|https?):/

const miscased = name => {
  const either = char => (char === '_' ? char : `[${char}${char.toUpperCase()}]`)
  const chars = [...name]
  return chars.flatMap((char, index) =>
    char === '_'
      ? []
      : [chars.map((other, at) => (at === index ? char.toUpperCase() : either(other))).join('')]
  )
}

const MISCASED_MODULES = new RegExp(`[\\\\/](?:${miscased('node_modules').join('|')})[\\\\/]`)

class CallerResolve {
  constructor (pluginData) {
    this.pluginData = pluginData
  }
}

const isRuntimeModule = specifier => specifier.startsWith('node:') || isBuiltinModule(specifier)

const isPathSpecifier = specifier =>
  path.isAbsolute(specifier) || /^\.\.?(?:[\\/]|$)/.test(specifier)

const climbsOut = specifier =>
  !URL_SPECIFIER.test(specifier) && path.posix.normalize(specifier).split('/')[0] === '..'

const withoutSuffix = specifier => specifier.replace(/(?<=.)[?#].*$/s, '')

const packageName = specifier => {
  const segments = specifier.split('/')
  const name = segments.slice(0, specifier.startsWith('@') ? 2 : 1)
  if (name.some(segment => segment === '' || segment === '.' || segment === '..')) return
  return name.join('/')
}

const matchesPattern = (specifier, pattern) => {
  const [head, tail] = pattern.split('*')
  return tail === undefined
    ? specifier === pattern || specifier.startsWith(`${pattern}/`)
    : specifier.length >= head.length + tail.length &&
      specifier.startsWith(head) &&
      specifier.endsWith(tail)
}

const realpathOf = file => {
  try {
    return realpathSync.native(file)
  } catch {}
}

const realpathOfTarget = file =>
  realpathOf(file) ??
  path.join(realpathOf(path.dirname(file)) ?? path.dirname(file), path.basename(file))

const asPrefix = dir => path.join(dir, path.sep)

const prefixesOf = dirs =>
  dirs.flatMap(dir => {
    const real = realpathOf(dir)
    return real ? [...new Set([asPrefix(path.resolve(dir)), asPrefix(real)])] : []
  })

const startsWithAny = (file, prefixes) => prefixes.some(prefix => file.startsWith(prefix))

const isAtOrUnder = (file, root) =>
  file === root ||
  file.startsWith(asPrefix(root)) ||
  (file.slice(0, file.length - path.extname(file).length) === root && !realpathOf(root))

const once = compute => {
  let cached
  return () => (cached ??= compute())
}

const findPackageDir = (from, name) => {
  const dir = path.join(from, 'node_modules', name)
  const parent = path.dirname(from)
  if (realpathOf(dir) || parent === from) return dir
  return findPackageDir(parent, name)
}

const sourceMapTarget = (url, dir) => {
  try {
    return url.startsWith('file:') ? fileURLToPath(url) : path.resolve(dir, decodeURIComponent(url))
  } catch {
    return path.resolve(dir, url)
  }
}

module.exports = ({ entry, specifiers, cwd, options }) => {
  const rawBase = options.absWorkingDir ?? process.cwd()
  const base = realpathOf(rawBase) ?? rawBase
  const install = prefixesOf([cwd])
  const callerFiles = new Set()
  const sharedPackages = new Set()
  const sharedNames = new Set()
  let live = options

  const nodePaths = () => (live.nodePaths ?? []).map(dir => path.resolve(base, dir))
  const currentPrefixes = () => [...install, ...prefixesOf(nodePaths())]
  const readable = once(currentPrefixes)
  const isInstalled = file => startsWithAny(file, install)
  const isReadable = file => startsWithAny(file, readable())

  const aliasKey = specifier =>
    Object.keys(live.alias ?? {}).find(key => matchesPattern(specifier, key))

  const aliasRoots = once(() =>
    Object.values(live.alias ?? {}).map(target => {
      if (isPathSpecifier(target)) return realpathOfTarget(path.resolve(base, target))
      const name = packageName(target)
      return name && realpathOfTarget(findPackageDir(base, name))
    })
  )

  const isCallerPath = file =>
    callerFiles.has(file) ||
    [...sharedPackages, ...aliasRoots()].some(root => root && isAtOrUnder(file, root))

  const isAllowed = file => isReadable(file) || isCallerPath(file)

  const isCallerImport = ({ importer, namespace, resolveDir }) =>
    namespace !== 'file' || !isInstalled(importer) || !isInstalled(asPrefix(resolveDir))

  const entersInstall = ({ path: specifier, resolveDir }) => {
    const key = aliasKey(specifier)
    const target = key ? live.alias[key] + specifier.slice(key.length) : specifier
    return isPathSpecifier(target)
      ? isInstalled(path.resolve(key ? base : resolveDir, target))
      : isInstalled(asPrefix(resolveDir))
  }

  const leavesInstall = ({ path: specifier, resolveDir }) =>
    [specifier, withoutSuffix(specifier)].some(candidate =>
      isPathSpecifier(candidate)
        ? !isReadable(path.resolve(resolveDir, candidate))
        : climbsOut(candidate)
    )

  const isExternal = specifier =>
    (live.external ?? []).some(pattern => matchesPattern(specifier, pattern))

  const sharePackage = specifier => {
    const name = !isPathSpecifier(specifier) && packageName(specifier)
    if (!name || sharedNames.has(name)) return
    sharedNames.add(name)
    for (const dir of nodePaths()) {
      const real = realpathOf(path.join(dir, name))
      if (real) sharedPackages.add(real)
    }
  }

  const trust = ({ path: file, namespace, external }) => {
    if (!external && (namespace || 'file') === 'file') callerFiles.add(file)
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

  const refuse = subject => ({ errors: [{ text: `${subject} ${OUTSIDE}` }] })

  const refuseImport = () => refuse('A dependency import')

  const refuseOutsideSourceMap = file => {
    const dir = path.dirname(file)
    for (const [, url] of readFileSync(file, 'utf8').matchAll(SOURCE_MAP_COMMENT)) {
      if (url.startsWith('data:')) continue
      const target = sourceMapTarget(url, dir)
      if (!isAllowed(realpathOfTarget(target))) return refuseImport()
    }
  }

  const plugin = {
    name: 'isolated-function:guard-reads',
    setup (build) {
      live = build.initialOptions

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
        if (!entersInstall(args)) trust(resolved)
        return resolved
      }

      build.onResolve({ filter: /.*/ }, args => {
        if (args.pluginData instanceof CallerResolve || isRuntimeModule(args.path)) return
        const fromEntry = args.importer === entry
        if (fromEntry && !specifiers.has(args.path)) {
          return {
            errors: [{ text: `Dependency '${args.path}' must be required with a string literal` }]
          }
        }
        if (isExternal(args.path)) return
        sharePackage(args.path)
        if (!fromEntry && isCallerImport(args)) return resolveForCaller(args)
        if (leavesInstall(args)) return refuse(`Dependency '${args.path}'`)
      })

      build.onLoad({ filter: outsideFilter(currentPrefixes()), namespace: 'file' }, args =>
        isAllowed(args.path) ? undefined : refuseImport()
      )

      build.onLoad({ filter: MISCASED_MODULES, namespace: 'file' }, args =>
        isInstalled(args.path) ? refuseImport() : undefined
      )

      if (live.sourcemap) {
        build.onLoad({ filter: /.*/, namespace: 'file' }, args =>
          isInstalled(args.path) ? refuseOutsideSourceMap(args.path) : undefined
        )
      }
    }
  }

  const quotesHostFile = ({ location, notes = [] }) =>
    [location, ...notes.map(note => note.location)].some(quoted => {
      if (!quoted) return false
      const file = path.resolve(base, quoted.file)
      const real = realpathOf(file)
      const isTsconfig = options.tsconfig && file === path.resolve(base, options.tsconfig)
      return real !== undefined && !isTsconfig && !isAllowed(real)
    })

  const redact = error => {
    const messages = [...(error.errors ?? []), ...(error.warnings ?? [])]
    if (!messages.some(quotesHostFile)) throw error
    const { errors } = refuseImport()
    throw Object.assign(new Error(`Build failed: ${errors[0].text}`), { errors, warnings: [] })
  }

  return { plugin, trustCallerPlugin, redact }
}
