'use strict'

const { existsSync, readdirSync, readFileSync, realpathSync, statSync } = require('fs')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')

const OUTSIDE = 'resolves outside the install directory'

const LONGEST_SOURCE_MAP_PATH = 4096

const SOURCE_MAP_COMMENT = new RegExp(
  `/([/*])[#@][ \\t]*sourceMappingURL=(?=([^ \\t\\n\\v\\f\\r]{1,${LONGEST_SOURCE_MAP_PATH + 1}}))`,
  'g'
)

const PLAIN_RELATIVE_PATH = /^(?:[\w.@+~!(),-]+\/)*[\w.@+~!(),-]+(?:\?[\w.=&-]*)?$/

const HAS_SEPARATOR_OR_SCHEME = /[/\\:]/

const VIRTUAL_SEGMENT = /(?:^|[\\/])(?:__virtual__|\$\$virtual)(?:[\\/]|$)/

const SYNTHETIC_INPUT = /^(?:<|\(disabled\)|[\w-]{2,}:|[\w-]:(?![\\/]))/

const GLOB_WILDCARD = '*'

const DEFAULT_RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.css', '.json']

const ZIP_SEGMENTS = /\.zip(?=[\\/])/g

const LABEL_SUFFIX = /[?#]| with \{/g

const ATTACKER_INPUT = /^<data:/

const REMOTE_OR_INLINE_URL = /^(?:data|https?):/

const percentDecoded = url => {
  try {
    return decodeURIComponent(url)
  } catch {}
}

const PERCENT_ESCAPE = /(%[\da-f]{2})/i

const dataUrlSource = url => {
  const comma = url.indexOf(',')
  const body = url.slice(comma + 1)
  if (url.slice(0, comma).endsWith(';base64')) return Buffer.from(body, 'base64').toString()
  const bytes = body
    .split(PERCENT_ESCAPE)
    .map((part, index) => (index % 2 ? Buffer.from(part.slice(1), 'hex') : Buffer.from(part)))
  return Buffer.concat(bytes).toString()
}

const isMiscasedNodeModules = segment =>
  segment !== 'node_modules' && segment.toUpperCase() === 'NODE_MODULES'

const goesThroughMiscasedNodeModules = file =>
  file.split(/[\\/]/).slice(0, -1).some(isMiscasedNodeModules)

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

const isFile = file => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

const realpathOf = file => {
  try {
    return realpathSync.native(file)
  } catch {}
}

const archiveOf = file =>
  Array.from(file.matchAll(ZIP_SEGMENTS), ({ index }) => file.slice(0, index + 4)).find(isFile)

const realpathOfMember = file => {
  const archive = archiveOf(file)
  return archive && realpathOf(archive) + file.slice(archive.length)
}

const realpathOfTarget = file =>
  realpathOf(file) ??
  realpathOfMember(file) ??
  path.join(realpathOf(path.dirname(file)) ?? path.dirname(file), path.basename(file))

const asPrefix = dir => path.join(dir, path.sep)

const prefixesOf = dirs =>
  dirs.flatMap(dir => {
    const real = realpathOf(dir) ?? realpathOfMember(dir)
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

const PLAIN_FILE_NAME = /^[\w.-]*\w$/

const foldedName = name => name.normalize('NFC').toLowerCase()

const listDirectory = dir => {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    return {
      files: new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name)),
      names: new Set(entries.map(entry => foldedName(entry.name)))
    }
  } catch {
    return { files: new Set(), names: new Set() }
  }
}

const createRealpathOfFile = () => {
  const directories = new Map()
  return file => {
    const dir = path.dirname(file)
    const name = path.basename(file)
    let directory = directories.get(dir)
    if (!directory) {
      directory = { real: realpathOf(dir), ...listDirectory(dir) }
      directories.set(dir, directory)
    }
    if (!directory.names.has(foldedName(name))) return undefined
    return directory.files.has(name) ? path.join(directory.real, name) : realpathOf(file)
  }
}

const labelledPaths = label => [
  label,
  ...Array.from(label.matchAll(LABEL_SUFFIX), ({ index }) => label.slice(0, index))
]

const memoizeByKey = compute => {
  const results = new Map()
  return key => {
    if (!results.has(key)) results.set(key, compute(key))
    return results.get(key)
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
  const packageDirs = install.map(prefix => path.join(prefix, 'node_modules', path.sep))
  const callerFiles = new Set()
  const authoredDirs = new Map()
  const outsideLoads = new Set()
  const aliasedSubpaths = new Set()
  let live = options

  const nodePaths = () => (live.nodePaths ?? []).map(dir => path.resolve(base, dir))
  const nodePathPrefixes = once(() => prefixesOf(nodePaths()))
  const readable = once(() => [...install, ...nodePathPrefixes()])
  const isInstalled = file => startsWithAny(file, install)
  const isReadable = file => startsWithAny(file, readable())

  const aliasFile = file => {
    const extensions = live.resolveExtensions ?? DEFAULT_RESOLVE_EXTENSIONS
    if (isFile(file)) return file
    return extensions.map(extension => file + extension).find(isFile) ?? file
  }

  const unresolvedAliasPath = target => {
    if (isPathSpecifier(target)) return path.resolve(base, target)
    const name = packageName(target)
    return path.join(findPackageDir(base, name), target.slice(name.length))
  }

  const aliasedPath = target => aliasFile(unresolvedAliasPath(target))

  const exportedRoots = new Set()

  const trustExportedSubpath = async (build, target) => {
    const name = packageName(target)
    const packageDir = realpathOfTarget(findPackageDir(base, name))
    for (const kind of ['require-call', 'import-statement']) {
      const { path: file, errors } = await build.resolve(target, { kind, resolveDir: base })
      if (errors.length === 0 && file.startsWith(asPrefix(packageDir))) exportedRoots.add(file)
    }
  }

  const configuredRoots = once(() => {
    const aliased = Object.values(live.alias ?? {}).map(target =>
      realpathOfTarget(aliasedPath(target))
    )
    return new Set([...aliased, ...exportedRoots, ...nodePaths().flatMap(linkedPackages)])
  })

  const isPackageFile = file => startsWithAny(file, packageDirs)
  const isCallerConfigured = file =>
    callerFiles.has(file) || isWithin(file, configuredRoots()) || isWithin(file, aliasedSubpaths)
  const isCallerSource = file =>
    file !== undefined &&
    !isPackageFile(file) &&
    (isCallerConfigured(file) || startsWithAny(file, nodePathPrefixes()))

  const isAllowed = file => isReadable(file) || isCallerConfigured(file)

  const isHostImport = ({ importer, resolveDir }) =>
    !importer || isCallerSource(importer) || (resolveDir && !isInstalled(asPrefix(resolveDir)))

  const aliasKeyOf = specifier =>
    Object.keys(live.alias ?? {})
      .filter(pattern => matchesPattern(specifier, pattern))
      .sort((one, other) => other.length - one.length)[0]

  const aliasedTarget = specifier => {
    const key = aliasKeyOf(specifier)
    return key ? { target: live.alias[key] + specifier.slice(key.length), from: base } : {}
  }

  const trustAliasedSubpath = specifier => {
    const key = aliasKeyOf(specifier)
    if (!key) return
    const directory = unresolvedAliasPath(live.alias[key])
    const subpath = withoutSuffix(specifier).slice(key.length)
    const file = realpathOfTarget(aliasFile(directory + subpath))
    if (file.startsWith(asPrefix(realpathOfTarget(directory)))) aliasedSubpaths.add(file)
  }

  const packageDirOf = (from, name) => {
    const local = findPackageDir(from, name)
    if (existsSync(local)) return local
    return (
      nodePaths()
        .map(dir => path.join(dir, name))
        .find(existsSync) ?? local
    )
  }

  const entersInstall = (specifier, importerDir) => {
    const { target = specifier, from = importerDir } = aliasedTarget(specifier)
    return isInstalled(
      isPathSpecifier(target) ? path.resolve(from, target) : packageDirOf(from, packageName(target))
    )
  }

  const isUnplaced = (specifier, importerDir) => {
    const { target = specifier, from = importerDir } = aliasedTarget(specifier)
    return (
      isInstalled(asPrefix(importerDir)) &&
      !isPathSpecifier(target) &&
      !existsSync(packageDirOf(from, packageName(target)))
    )
  }

  const leavesInstall = ({ path: specifier, resolveDir }) =>
    VIRTUAL_SEGMENT.test(specifier) ||
    (!REMOTE_OR_INLINE_URL.test(specifier) && goesThroughMiscasedNodeModules(specifier)) ||
    [specifier, specifier.replaceAll('\\', '/')]
      .flatMap(spelling => [spelling, withoutSuffix(spelling)])
      .some(candidate =>
        isPathSpecifier(candidate)
          ? !isReadable(path.resolve(resolveDir, candidate))
          : climbsOut(candidate)
      )

  const isExternal = specifier =>
    (live.external ?? []).some(pattern => matchesPattern(specifier, pattern))

  const passedThrough = new Set()

  const trust = ({ path: file, namespace, external }) => {
    if (!external && (namespace || 'file') === 'file' && !passedThrough.has(file)) {
      callerFiles.add(file)
    }
  }

  const resolveForPlugin = build => async (specifier, options) => {
    const result = await build.resolve(specifier, options)
    const resolveDir = options?.resolveDir
    if (resolveDir && isInstalled(asPrefix(resolveDir))) passedThrough.add(result.path)
    return result
  }

  const entryPointSpecifier = specifier =>
    !isPathSpecifier(specifier) && isFile(path.resolve(base, specifier))
      ? `./${specifier}`
      : specifier

  const trustCallerPlugin = plugin => ({
    name: plugin.name,
    setup: build =>
      plugin.setup({
        ...build,
        resolve: resolveForPlugin(build),
        onResolve: (filter, callback) =>
          build.onResolve(filter, async args => {
            const resolved = await callback(args)
            if (resolved) trust(resolved)
            return resolved
          }),
        onLoad: (filter, callback) =>
          build.onLoad(filter, async args => {
            const loaded = await callback(args)
            const { resolveDir } = loaded ?? {}
            if (resolveDir && !isInstalled(asPrefix(resolveDir))) {
              authoredDirs.set(args.path, resolveDir)
            }
            return loaded
          })
      })
  })

  const refuse = subject => ({ errors: [{ text: `${subject} ${OUTSIDE}` }] })

  const refuseImport = () => refuse('A dependency import')

  const isOutsideSourceMap = (url, dir) => {
    if (REMOTE_OR_INLINE_URL.test(url)) return false
    if (url.length > LONGEST_SOURCE_MAP_PATH) return true
    const decoded = percentDecoded(url)
    if (decoded === undefined || VIRTUAL_SEGMENT.test(decoded)) return true
    if (HAS_SEPARATOR_OR_SCHEME.test(decoded) && !PLAIN_RELATIVE_PATH.test(decoded)) return true
    return [decoded, decoded.split(/[?#]/)[0]].some(
      candidate => !isAllowed(realpathOfTarget(path.resolve(dir, candidate)))
    )
  }

  const refuseOutsideSourceMap = (source, dir) => {
    const listing = once(() => listDirectory(dir))
    const namesNothing = url =>
      url.length <= LONGEST_SOURCE_MAP_PATH &&
      PLAIN_FILE_NAME.test(url) &&
      !listing().names.has(foldedName(url))
    for (const [, opener, run] of source.matchAll(SOURCE_MAP_COMMENT)) {
      const url = opener === '*' ? run.split('*/', 1)[0] : run
      if (!namesNothing(url) && isOutsideSourceMap(url, dir)) return refuseImport()
    }
  }

  const plugin = {
    name: 'isolated-function:guard-reads',
    setup (build) {
      live = build.initialOptions

      build.onStart(async () => {
        for (const specifier of live.inject ?? []) {
          const entryPoint = entryPointSpecifier(specifier)
          const resolved = await build.resolve(entryPoint, {
            kind: 'entry-point',
            resolveDir: base
          })
          if (!entersInstall(entryPoint, base) || isInstalled(resolved.path)) trust(resolved)
        }
        for (const target of Object.values(live.alias ?? {})) {
          await trustExportedSubpath(build, target)
        }
      })

      build.onResolve({ filter: /.*/ }, args => {
        if (isRuntimeModule(args.path)) return
        const fromEntry = args.importer === entry
        if (fromEntry && !specifiers.has(args.path)) {
          return {
            errors: [{ text: `Dependency '${args.path}' must be required with a string literal` }]
          }
        }
        if (isExternal(args.path)) return
        trustAliasedSubpath(args.path)
        if (!fromEntry && isHostImport(args)) return
        if (leavesInstall(args)) return refuse(`Dependency '${args.path}'`)
      })

      const entryDir = path.dirname(entry)
      const checkSourceMaps = (sourceOf, dir) =>
        live.sourcemap ? refuseOutsideSourceMap(sourceOf(), dir) : undefined

      build.onStart(() => checkSourceMaps(() => live.stdin.contents, entryDir))

      build.onLoad({ filter: /.*/, namespace: 'dataurl' }, args =>
        checkSourceMaps(() => dataUrlSource(args.path), entryDir)
      )

      build.onLoad({ filter: /.*/, namespace: 'file' }, ({ path: file }) => {
        if (!isAllowed(file)) outsideLoads.add(path.relative(base, file).split(path.sep).join('/'))
        if (!isInstalled(file)) return
        if (goesThroughMiscasedNodeModules(file) || archiveOf(file)) return refuseImport()
        if (isCallerSource(file) || (callerFiles.has(file) && !isFile(file))) return
        return checkSourceMaps(() => readFileSync(file, 'utf8'), path.dirname(file))
      })
    }
  }

  const isVirtualLabel = label =>
    SYNTHETIC_INPUT.test(label) &&
    !labelledPaths(label).some(
      spelling => outsideLoads.has(spelling) || isFile(path.resolve(base, spelling))
    )

  const isOutsideFile = (label, realpathOfFile) => {
    const files = labelledPaths(label).map(spelling => path.resolve(base, spelling))
    if (files.some(file => VIRTUAL_SEGMENT.test(file))) return true
    let found = false
    for (const file of files) {
      if (file === entry || callerFiles.has(file)) {
        found = true
        continue
      }
      const member = realpathOfMember(file)
      const real = member ?? realpathOfFile(file)
      if (!member && (!real || !isFile(real))) continue
      if (!isAllowed(real)) return true
      found = true
    }
    return !found
  }

  const isTsconfig = file =>
    options.tsconfig !== undefined &&
    realpathOfTarget(path.resolve(base, file)) ===
      realpathOfTarget(path.resolve(base, options.tsconfig))

  const quotesHostFile = ({ location, notes = [] }, isHostsOwn = () => false) =>
    [location, ...notes.map(note => note.location)].some(quoted => {
      if (!quoted || isVirtualLabel(quoted.file) || isHostsOwn(quoted.file)) return false
      const isCallerConfig = isTsconfig(quoted.file) && !outsideLoads.has(quoted.file)
      return !isCallerConfig && isOutsideFile(quoted.file, realpathOf)
    })

  const failure = () => {
    const { errors } = refuseImport()
    return Object.assign(new Error(`Build failed: ${errors[0].text}`), { errors, warnings: [] })
  }

  const redact = error => {
    const messages = [...(error.errors ?? []), ...(error.warnings ?? [])]
    const namesHostFile = ({ text = '' }) =>
      Array.from(outsideLoads).some(label => text.includes(label))
    const leaks = messages.some(message => quotesHostFile(message) || namesHostFile(message))
    throw leaks ? failure() : error
  }

  const loadedFileOf = label => {
    const [whole, ...cuts] = labelledPaths(label).map(spelling => path.resolve(base, spelling))
    return [...cuts, whole].find(file => authoredDirs.has(file) || isFile(file))
  }

  const describeInput =
    realpathOfFile =>
      ([label, { imports }]) => {
        const file = loadedFileOf(label)
        const dir = authoredDirs.get(file) ?? path.dirname(file ?? path.resolve(base, label))
        const isEntry = path.resolve(base, label) === entry
        const real = file && realpathOfFile(file)
        const isHost =
        !isEntry &&
        !ATTACKER_INPUT.test(label) &&
        (SYNTHETIC_INPUT.test(label) ||
          authoredDirs.has(file) ||
          isCallerSource(file) ||
          (real !== undefined && !isInstalled(real)))
        const globDirs = imports
          .filter(({ path: target, external }) => external && target.includes(GLOB_WILDCARD))
          .map(({ path: target }) => {
            const fixed = target.slice(0, target.indexOf(GLOB_WILDCARD))
            const fixedDir = fixed.slice(0, fixed.lastIndexOf('/') + 1)
            return asPrefix(realpathOfTarget(path.resolve(dir, fixedDir)))
          })
        const edges = imports
          .filter(({ external }) => !external)
          .map(({ path: target, original = target }) => {
            const leadsIn = () => entersInstall(original, dir) || isUnplaced(original, dir)
            return { target, isHost: isHost && (SYNTHETIC_INPUT.test(label) || !leadsIn()) }
          })
        return { label, isEntry, isHost, globDirs, edges }
      }

  const verify = result => {
    const realpathOfFile = createRealpathOfFile()
    const inputs = Object.entries(result.metafile.inputs).map(describeInput(realpathOfFile))
    const edges = inputs.flatMap(input => input.edges)
    const hostImported = new Set(edges.filter(edge => edge.isHost).map(edge => edge.target))
    const hostGlobDirs = inputs.filter(input => input.isHost).flatMap(input => input.globDirs)

    const isOutsideTarget = memoizeByKey(
      target => !isVirtualLabel(target) && isOutsideFile(target, realpathOfFile)
    )

    const isHostsOwn = label =>
      hostImported.has(label) ||
      startsWithAny(realpathOfFile(path.resolve(base, label)) ?? '', hostGlobDirs)

    const globsOutside = ({ isEntry, isHost, globDirs }) =>
      !isHost && globDirs.some(dir => isEntry || !isAllowed(path.join(dir, GLOB_WILDCARD)))

    const outside =
      edges.some(edge => !edge.isHost && isOutsideTarget(edge.target)) ||
      inputs.some(globsOutside) ||
      inputs.some(({ label }) => isOutsideTarget(label) && !isHostsOwn(label))
    const warnsOfHostFile = (result.warnings ?? []).some(warning =>
      quotesHostFile(warning, isHostsOwn)
    )
    if (outside || warnsOfHostFile) throw failure()
    return result
  }

  return { plugin, trustCallerPlugin, redact, verify }
}

module.exports.matchesPattern = matchesPattern
