'use strict'

const { existsSync, readdirSync, readFileSync, realpathSync, statSync } = require('fs')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')
const outsideFilter = require('./outside-filter')

const OUTSIDE = 'resolves outside the install directory'

const SOURCE_MAP_COMMENT = /\/[/*][#@][ \t]*sourceMappingURL=(\S+?)(?=(?:\*\/)?(?:\s|$))/g

const PLAIN_RELATIVE_PATH = /^(?:\.\.?\/|[\w@+-][\w.@+-]*\/)*[\w@+-][\w.@+-]*(?:\?[\w.=&-]*)?$/

const VIRTUAL_SEGMENT = /(?:^|[\\/])(?:__virtual__|\$\$virtual)(?:[\\/]|$)/

const SYNTHETIC_INPUT = /^(?:<|\(disabled\)|[\w-]{2,}:|[\w-]:(?![\\/]))/

const DEFAULT_RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.css', '.json']

const ZIP_MEMBER = /\.zip[\\/]/

const ZIP_SEGMENTS = /\.zip(?=[\\/])/g

const LABEL_SUFFIX = /[?#]| with \{/g

const REMOTE_OR_INLINE_URL = /^(?:data|https?):/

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
  !REMOTE_OR_INLINE_URL.test(specifier) && path.posix.normalize(specifier).split('/')[0] === '..'

const withoutSuffix = specifier => specifier.replace(/(?<=.)[?#].*$/s, '')

const packageName = specifier =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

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

const isWithin = (file, roots) => {
  if (roots.has(file)) return true
  const parent = path.dirname(file)
  return parent !== file && isWithin(parent, roots)
}

const once = compute => {
  let cached
  return () => (cached ??= compute())
}

const findPackageDir = (from, name) => {
  const dir = path.join(from, 'node_modules', name)
  const parent = path.dirname(from)
  if (existsSync(dir) || parent === from) return dir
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

const isFile = file => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

const isInsideArchive = file =>
  Array.from(file.matchAll(ZIP_SEGMENTS), ({ index }) => file.slice(0, index + 4)).some(isFile)

const labelledPaths = label => [
  label,
  ...Array.from(label.matchAll(LABEL_SUFFIX), ({ index }) => label.slice(0, index))
]

const stringLeaves = value => {
  if (typeof value === 'string') return [value]
  return Object.values(value ?? {}).flatMap(stringLeaves)
}

const manifestImports = dir => {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).imports
  } catch {}
}

const targetsOfSubpath = (imports, specifier) =>
  Object.entries(imports ?? {}).flatMap(([key, value]) => {
    if (!matchesPattern(specifier, key)) return []
    const [head, tail] = key.split('*')
    const matched =
      tail === undefined ? '' : specifier.slice(head.length, -tail.length || undefined)
    return stringLeaves(value).map(target => target.replaceAll('*', matched))
  })

const findManifestDir = from => {
  const parent = path.dirname(from)
  if (isFile(path.join(from, 'package.json')) || parent === from) return from
  return findManifestDir(parent)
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
  const callerRoots = new Set()
  let live = options

  const nodePaths = () => (live.nodePaths ?? []).map(dir => path.resolve(base, dir))
  const currentPrefixes = () => [...install, ...prefixesOf(nodePaths())]
  const readable = once(currentPrefixes)
  const isInstalled = file => startsWithAny(file, install)
  const isReadable = file => startsWithAny(file, readable())

  const isAliased = specifier =>
    Object.keys(live.alias ?? {}).some(key => matchesPattern(specifier, key))

  const fileFor = (file, isTarget) => {
    const extensions = live.resolveExtensions ?? DEFAULT_RESOLVE_EXTENSIONS
    const candidates = [file, ...extensions.map(extension => file + extension)]
    return candidates.find(isTarget) ?? file
  }

  const packageDirs = new Map()

  const findPackage = (from, name) => {
    const local = findPackageDir(from, name)
    if (existsSync(local)) return local
    return (
      nodePaths()
        .map(dir => path.join(dir, name))
        .find(existsSync) ?? local
    )
  }

  const packageDirOf = (from, name) => {
    const key = `${from}\0${name}`
    if (!packageDirs.has(key)) packageDirs.set(key, findPackage(from, name))
    return packageDirs.get(key)
  }

  const configuredRoots = once(() => {
    const aliased = Object.values(live.alias ?? {}).map(target =>
      realpathOfTarget(
        isPathSpecifier(target)
          ? fileFor(path.resolve(base, target), existsSync)
          : findPackageDir(base, packageName(target))
      )
    )
    return new Set([...aliased, ...nodePaths().flatMap(linkedPackages)])
  })

  const isCallerPath = file =>
    callerFiles.has(file) || isWithin(file, configuredRoots()) || isWithin(file, callerRoots)

  const isAllowed = file => isReadable(file) || isCallerPath(file)

  const isCallerImport = ({ importer, resolveDir }) =>
    !importer || !isInstalled(asPrefix(resolveDir))

  const trustPath = target => {
    if (isAllowed(target)) return
    const real = realpathOf(fileFor(target, isFile))
    if (real) callerRoots.add(real)
  }

  const trustPackageOf = ({ path: specifier, resolveDir }) => {
    const dir = packageDirOf(resolveDir, packageName(specifier))
    const real = realpathOf(dir)
    if (real) callerRoots.add(real)
    return real !== undefined
  }

  const trustSubpathImport = ({ path: specifier, resolveDir }) => {
    const dir = findManifestDir(resolveDir)
    for (const target of targetsOfSubpath(manifestImports(dir), specifier)) {
      if (target.startsWith('.')) trustPath(path.resolve(dir, target))
      else trustPackageOf({ path: target, resolveDir: dir })
    }
  }

  const leavesInstall = ({ path: specifier, resolveDir }) =>
    VIRTUAL_SEGMENT.test(specifier) ||
    [specifier, specifier.replaceAll('\\', '/')]
      .flatMap(spelling => [spelling, withoutSuffix(spelling)])
      .some(candidate =>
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
    if (REMOTE_OR_INLINE_URL.test(url)) return false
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

      const resolveUnfound = async args => {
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

      const trustCallerImport = args => {
        if (!args.resolveDir || isAliased(args.path)) return
        if (args.path.startsWith('#')) return trustSubpathImport(args)
        if (isPathSpecifier(args.path)) {
          return trustPath(path.resolve(args.resolveDir, withoutSuffix(args.path)))
        }
        if (!trustPackageOf(args)) return resolveUnfound(args)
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
        if (!fromEntry && isCallerImport(args)) return trustCallerImport(args)
        if (leavesInstall(args)) return refuse(`Dependency '${args.path}'`)
      })

      build.onLoad({ filter: outsideFilter(currentPrefixes()), namespace: 'file' }, args =>
        isAllowed(args.path) ? undefined : refuseImport()
      )

      build.onLoad({ filter: MISCASED_MODULES, namespace: 'file' }, args =>
        isInstalled(args.path) ? refuseImport() : undefined
      )

      build.onLoad({ filter: ZIP_MEMBER, namespace: 'file' }, args =>
        isInstalled(args.path) && isInsideArchive(args.path) ? refuseImport() : undefined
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

  const isOutsideFile = (label, realpathOfFile) => {
    const files = labelledPaths(label).map(spelling => path.resolve(base, spelling))
    if (files.some(file => VIRTUAL_SEGMENT.test(file))) return true
    let found = false
    for (const file of files) {
      if (file === entry || callerFiles.has(file)) {
        found = true
        continue
      }
      const real = realpathOfFile(file)
      if (!real || !isFile(real)) continue
      if (!isAllowed(real)) return true
      found = true
    }
    return !found
  }

  const quotesHostFile = ({ location, notes = [] }) =>
    [location, ...notes.map(note => note.location)].some(quoted => {
      if (!quoted || SYNTHETIC_INPUT.test(quoted.file)) return false
      const isTsconfig =
        options.tsconfig && path.resolve(base, quoted.file) === path.resolve(base, options.tsconfig)
      return !isTsconfig && isOutsideFile(quoted.file, realpathOf)
    })

  const failure = () => {
    const { errors } = refuseImport()
    return Object.assign(new Error(`Build failed: ${errors[0].text}`), { errors, warnings: [] })
  }

  const redact = error => {
    const messages = [...(error.errors ?? []), ...(error.warnings ?? [])]
    throw messages.some(quotesHostFile) ? failure() : error
  }

  const verify = result => {
    const realpathOfFile = createRealpathOfFile()
    const outside = Object.keys(result.metafile.inputs).some(
      input => !SYNTHETIC_INPUT.test(input) && isOutsideFile(input, realpathOfFile)
    )
    if (outside) throw failure()
    return result
  }

  return { plugin, trustCallerPlugin, redact, verify }
}
