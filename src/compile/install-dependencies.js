'use strict'

const { existsSync, readFileSync, realpathSync, writeFileSync } = require('fs')
const { parseSpec } = require('upm/resolver')
const upm = require('upm')
const path = require('path')

const parseSpecifier = require('./parse-specifier')
const { isBuiltinModule } = require('./detect-dependencies')
const { matchesPattern } = require('./read-guard')

const {
  DependencyConflictError,
  DependencyNameError,
  DependencyUnallowedError
} = require('../errors')

const ensurePackageJson = cwd => {
  try {
    writeFileSync(path.join(cwd, 'package.json'), '{}\n', { flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
}

const extractPackageName = dependency => parseSpecifier(dependency).name

const aliasVersion = version =>
  version.replace(/[^A-Za-z0-9.]/g, char => `_${char.codePointAt(0).toString(16)}_`)

const aliasName = (name, version) => {
  const versionPart = aliasVersion(version)
  if (name.startsWith('@')) {
    const slash = name.indexOf('/')
    const pkg = name.slice(slash + 1)
    return `${name.slice(0, slash)}/${pkg.length}-${pkg}-${versionPart}`
  }
  return `${name.length}-${name}-${versionPart}`
}

const planDependencies = dependencies => {
  const groups = new Map()
  for (const dependency of dependencies) {
    const name = extractPackageName(dependency)
    const specs = groups.get(name)
    if (specs) {
      if (!specs.includes(dependency)) specs.push(dependency)
    } else groups.set(name, [dependency])
  }

  const install = []
  const requireAs = new Map()

  for (const [name, specs] of groups) {
    const latest = `${name}@latest`
    const concrete = specs.filter(spec => spec !== latest)
    if (concrete.length > 1 && specs.includes(latest)) {
      throw new DependencyConflictError(name, [latest, ...concrete])
    }
    if (concrete.length <= 1) {
      install.push(concrete[0] || latest)
      for (const spec of specs) requireAs.set(spec, name)
      continue
    }
    for (const spec of concrete) {
      const version = spec.slice(name.length + 1)
      const alias = aliasName(name, version)
      install.push(`${alias}@npm:${name}@${version}`)
      requireAs.set(spec, alias)
    }
  }

  return { install, requireAs }
}

const readManifest = dir => {
  try {
    return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
  } catch {}
}

const NOT_A_REGISTRY_VERSION = /[:/]/

const aliasSpec = (alias, name, version) =>
  NOT_A_REGISTRY_VERSION.test(version) ? `${alias}@${version}` : `${alias}@npm:${name}@${version}`

const planExportingBuiltins = (requireAs, { cwd, nodePaths, overridden = [] }) => {
  const install = []
  const aliases = new Map()
  for (const [spec, mod] of requireAs) {
    if (!isBuiltinModule(mod) || overridden.some(pattern => matchesPattern(mod, pattern))) continue
    const manifest = [path.join(cwd, 'node_modules'), ...nodePaths]
      .map(dir => readManifest(path.join(dir, mod)))
      .find(Boolean)
    if (manifest?.exports === undefined) continue
    const version = spec.slice(mod.length + 1)
    const alias = aliasName(mod, version)
    install.push(aliasSpec(alias, mod, version))
    aliases.set(spec, alias)
  }
  return { install, aliases }
}

const samePackageDir = (dir, name) => dir.endsWith(`${path.sep}${name.split('/').join(path.sep)}`)

const isPackageName = name => {
  try {
    return extractPackageName(name) === name
  } catch {
    return false
  }
}

const packageLink = (from, name) => {
  const link = path.join(from, 'node_modules', name)
  const parent = path.dirname(from)
  return existsSync(link) || parent === from ? link : packageLink(parent, name)
}

const dependencyClosure = (cwd, mods) => {
  const root = `${realpathSync.native(path.join(cwd, 'node_modules'))}${path.sep}`
  const pending = mods.map(mod => packageLink(cwd, mod))
  const visited = new Set()
  const packages = []
  while (pending.length) {
    try {
      const dir = realpathSync.native(pending.pop())
      if (visited.has(dir) || !dir.startsWith(root)) continue
      visited.add(dir)
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
      packages.push({ dir, name: pkg.name, version: pkg.version })
      const dependencies = {
        ...pkg.dependencies,
        ...pkg.optionalDependencies,
        ...pkg.peerDependencies
      }
      for (const name of Object.keys(dependencies).filter(isPackageName)) {
        pending.push(packageLink(dir, name))
      }
    } catch {}
  }
  return packages
}

// esbuild dedupes modules that resolve to the same file. An npm alias is a second
// copy of a version another package may already depend on, so point the alias at that copy.
const bundleAliases = (cwd, requireAs) => {
  const aliased = [...requireAs].filter(([spec, mod]) => mod !== extractPackageName(spec))
  if (aliased.length === 0) return {}
  const packages = dependencyClosure(cwd, [...requireAs.values()])
  const alias = {}
  for (const [, mod] of aliased) {
    let own
    try {
      own = realpathSync.native(path.join(cwd, 'node_modules', mod))
    } catch {
      continue
    }
    const installed = packages.find(pkg => pkg.dir === own)
    if (!installed) continue
    const copies = packages.filter(
      pkg => pkg.dir !== own && pkg.name === installed.name && pkg.version === installed.version
    )
    const shared = copies.find(pkg => samePackageDir(pkg.dir, installed.name)) || copies[0]
    if (shared) alias[mod] = shared.dir
  }
  return alias
}

const installsFromHost = dependency => {
  const { type, fetchSpec } = parseSpec(dependency)
  return type === 'link' || type === 'workspace' || fetchSpec.startsWith('file:')
}

const isInstallable = dependency => {
  if (dependency.includes(' ')) return false
  try {
    return !installsFromHost(dependency)
  } catch {
    return false
  }
}

const validateDependencies = (dependencies, allowed) => {
  for (const dependency of dependencies) {
    if (!isInstallable(dependency)) {
      throw new DependencyNameError(dependency)
    }
  }

  if (!allowed) return

  for (const dependency of dependencies) {
    const packageName = extractPackageName(dependency)
    if (!allowed.includes(packageName)) {
      throw new DependencyUnallowedError(packageName)
    }
  }
}

const addPackages = async ({ install, cwd, installer = upm }) => {
  ensurePackageJson(cwd)
  return installer.add(install, { dir: cwd, minReleaseAge: 0 })
}

module.exports = async ({ dependencies, cwd, allow = {}, installer }) => {
  validateDependencies(dependencies, allow.dependencies)
  const { install } = planDependencies(dependencies)
  return addPackages({ install, cwd, installer })
}

module.exports.addPackages = addPackages
module.exports.planExportingBuiltins = planExportingBuiltins

module.exports.validateDependencies = validateDependencies
module.exports.extractPackageName = extractPackageName
module.exports.planDependencies = planDependencies
module.exports.bundleAliases = bundleAliases
