'use strict'

const {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync
} = require('fs')
const { createHash } = require('crypto')
const path = require('path')

const transformDependencies = require('./transform-dependencies')
const installDependencies = require('./install-dependencies')
const detectDependencies = require('./detect-dependencies')
const timeSpan = require('@kikobeats/time-span')()
const createKeyedQueue = require('./keyed-queue')
const stableRead = require('./stable-read')
const template = require('../template')
const build = require('./build')

const DEFAULT_TMPDIR = path.join(require('os').tmpdir(), 'isolated-fn-installs')

const INSTALL_DIR_KEY_LENGTH = 16

const installs = createKeyedQueue()

const installDirOf = (tmpdir, dependencies) => {
  const key = createHash('sha256')
    .update([...new Set(dependencies)].sort().join('\n'))
    .digest('hex')
    .slice(0, INSTALL_DIR_KEY_LENGTH)
  return path.join(tmpdir, key)
}

const createInstallDir = (tmpdir, cwd) => {
  mkdirSync(cwd, { recursive: true })
  const npmrc = path.join(tmpdir, '.npmrc')
  if (!existsSync(npmrc)) return
  try {
    symlinkSync(path.join('..', '.npmrc'), path.join(cwd, '.npmrc'))
  } catch (error) {
    if (error.code === 'EPERM') return copyFileSync(npmrc, path.join(cwd, '.npmrc'))
    if (error.code !== 'EEXIST') throw error
  }
}

const enqueueInstall = (cwd, options) => {
  const install = installs.run(realpathSync.native(cwd), () =>
    installDependencies({ ...options, cwd })
  )
  return options.installer ? options.installer.whileOpen(install) : install
}

module.exports = async (
  snippet,
  { tmpdir = DEFAULT_TMPDIR, allow = {}, nodePaths = [], esbuild, hostMethods, installer } = {}
) => {
  let content = template(snippet, { hostMethods })
  const phases = { install: 0 }

  const allDependencies = detectDependencies(content)
  installDependencies.validateDependencies(allDependencies, allow.dependencies)
  const plan = installDependencies.planDependencies(allDependencies)
  const dependencies = nodePaths.length
    ? allDependencies.filter(dep => {
      const name = installDependencies.extractPackageName(dep)
      if (plan.requireAs.get(dep) !== name) return true
      const version = dep.slice(name.length + 1)
      for (const np of nodePaths) {
        try {
          const pkg = JSON.parse(readFileSync(path.join(np, name, 'package.json'), 'utf8'))
          if (version === 'latest') return false
          return pkg.version !== version
        } catch {}
      }
      return true
    })
    : allDependencies

  const cwd = allDependencies.length ? installDirOf(tmpdir, dependencies) : process.cwd()

  if (allDependencies.length) {
    content = transformDependencies(content, plan.requireAs)
    createInstallDir(tmpdir, cwd)
  }

  if (dependencies.length) {
    const elapsed = timeSpan()
    await enqueueInstall(cwd, { dependencies, allow, installer })
    phases.install = elapsed()
  }

  const bundle = async () => {
    const alias = { ...installDependencies.bundleAliases(cwd, plan.requireAs), ...esbuild?.alias }
    return build({
      content,
      cwd,
      nodePaths,
      esbuild: Object.keys(alias).length ? { ...esbuild, alias } : esbuild
    })
  }
  const elapsed = timeSpan()
  const result = await (dependencies.length ? stableRead(cwd, bundle) : bundle())
  phases.build = elapsed()
  content = result.outputFiles[0].text

  return { content, phases }
}

module.exports.DEFAULT_TMPDIR = DEFAULT_TMPDIR
module.exports.detectDependencies = detectDependencies
module.exports.transformDependencies = transformDependencies
