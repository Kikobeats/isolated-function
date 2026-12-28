'use strict'

const { readdirSync, readFileSync, realpathSync } = require('fs')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')
const outsideFilter = require('./outside-filter')

const OUTSIDE = 'resolves outside the install directory'

const SOURCE_MAP_COMMENT = /\/[/*][#@][ \t]*sourceMappingURL=(\S+?)(?=(?:\*\/)?(?:\s|$))/g

const PLAIN_RELATIVE_PATH = /^(?:\.\.?\/|[\w@+-][\w.@+-]*\/)*[\w@+-][\w.@+-]*(?:\?[\w.=&-]*)?$/

const UNREAD_SOURCE_MAP = /^(?:data|https?):/

const VIRTUAL_SEGMENT = /(?:^|[\\/])(?:__virtual__|\$\$virtual)(?:[\\/]|$)/

const SYNTHETIC_INPUT = /^(?:<|\(disabled\)|[\w-]+:)/

const URL_SPECIFIER = /^(?:data|https?):/

const miscased = name => {
  const either = char => (char === 's' ? '[sSſ]' : `[${char}${char.toUpperCase()}]`)
  const chars = [...name]
  const uppercased = chars.flatMap((char, index) =>
    char === '_'
      ? []
      : [
          chars
            .map((other, at) =>
              at === index ? char.toUpperCase() : other === '_' ? '_' : either(other)
            )
            .join('')
        ]
  )
  return [...uppercased, name.replace('s', 'ſ')]
}

const MISCASED_MODULES = new RegExp(`[\\\\/](?:${miscased('node_modules').join('|')})[\\\\/]`)

class CallerResolve {
  constructor (callerData) {
    this.callerData = callerData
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

const regularFiles = dir => {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    return new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  } catch {
    return new Set()
  }
}

const createRealpathOfFile = () => {
  const directories = new Map()
  return file => {
    const dir = path.dirname(file)
    const name = path.basename(file)
    let directory = directories.get(dir)
    if (!directory) {
      directory = { real: realpathOf(dir), files: regularFiles(dir) }
      directories.set(dir, directory)
    }
    return directory.files.has(name) ? path.join(directory.real, name) : realpathOf(file)
  }
}

const linkedPackages = dir => {
  try {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const child = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) return realpathOf(child) ?? []
      return entry.isDirectory() && entry.name.startsWith('@') ? linkedPackages(child) : []
    })
  } catch {
    return []
  }
}

module.exports = ({ entry, specifiers, cwd, options }) => {
  const rawBase = options.absWorkingDir ?? process.cwd()
  const base = realpathOf(rawBase) ?? rawBase
  const install = prefixesOf([cwd])
  const callerFiles = new Set()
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

  const linkedRoots = once(() => nodePaths().flatMap(linkedPackages))

  const isCallerPath = file =>
    callerFiles.has(file) ||
    aliasRoots().some(root => root && isAtOrUnder(file, root)) ||
    linkedRoots().some(root => isAtOrUnder(file, root))

  const isAllowed = file => isReadable(file) || isCallerPath(file)

  const isCallerImport = ({ importer, resolveDir }) =>
    !importer || !isInstalled(asPrefix(resolveDir))

  const entersInstall = ({ path: specifier, resolveDir }) => {
    const key = aliasKey(specifier)
    const target = key ? live.alias[key] + specifier.slice(key.length) : specifier
    return isPathSpecifier(target)
      ? isInstalled(path.resolve(key ? base : resolveDir, target))
      : isInstalled(asPrefix(resolveDir))
  }

  const leavesInstall = ({ path: specifier, resolveDir }) =>
    VIRTUAL_SEGMENT.test(specifier) ||
    [specifier, withoutSuffix(specifier), specifier.replaceAll('\\', '/')].some(candidate =>
      isPathSpecifier(candidate)
        ? !isReadable(path.resolve(resolveDir, candidate))
        : climbsOut(candidate)
    )

  const isExternal = specifier =>
    (live.external ?? []).some(pattern => matchesPattern(specifier, pattern))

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
                ? { ...args, pluginData: args.pluginData.callerData }
                : args
            )
            if (resolved) trust(resolved)
            return resolved
          })
      })
  })

  const refuse = subject => ({ errors: [{ text: `${subject} ${OUTSIDE}` }] })

  const refuseImport = () => refuse('A dependency import')

  const isOutsideSourceMap = (url, dir) => {
    if (UNREAD_SOURCE_MAP.test(url)) return false
    if (!PLAIN_RELATIVE_PATH.test(url) || VIRTUAL_SEGMENT.test(url)) return true
    return [url, url.split('?')[0]].some(
      candidate => !isAllowed(realpathOfTarget(path.resolve(dir, candidate)))
    )
  }

  const refuseOutsideSourceMap = file => {
    const dir = path.dirname(file)
    for (const [, url] of readFileSync(file, 'utf8').matchAll(SOURCE_MAP_COMMENT)) {
      if (isOutsideSourceMap(url, dir)) return refuseImport()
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
          isInstalled(args.path) && !callerFiles.has(args.path)
            ? refuseOutsideSourceMap(args.path)
            : undefined
        )
      }
    }
  }

  const quotesHostFile = ({ location, notes = [] }) =>
    [location, ...notes.map(note => note.location)].some(quoted => {
      if (!quoted || SYNTHETIC_INPUT.test(quoted.file)) return false
      const file = path.resolve(base, quoted.file)
      if (VIRTUAL_SEGMENT.test(file)) return true
      const isTsconfig = options.tsconfig && file === path.resolve(base, options.tsconfig)
      if (file === entry || isTsconfig || callerFiles.has(file)) return false
      const real = realpathOf(file)
      return real === undefined || !isAllowed(real)
    })

  const failure = () => {
    const { errors } = refuseImport()
    return Object.assign(new Error(`Build failed: ${errors[0].text}`), { errors, warnings: [] })
  }

  const redact = error => {
    const messages = [...(error.errors ?? []), ...(error.warnings ?? [])]
    throw messages.some(quotesHostFile) ? failure() : error
  }

  const loadedFromOutside = realpathOfFile => input => {
    if (SYNTHETIC_INPUT.test(input)) return false
    const file = path.resolve(base, input)
    if (file === entry || callerFiles.has(file)) return false
    const real = realpathOfFile(file)
    return VIRTUAL_SEGMENT.test(file) || real === undefined || !isAllowed(real)
  }

  const verify = result => {
    const inputs = Object.keys(result.metafile.inputs)
    if (inputs.some(loadedFromOutside(createRealpathOfFile()))) throw failure()
    return result
  }

  return { plugin, trustCallerPlugin, redact, verify }
}
