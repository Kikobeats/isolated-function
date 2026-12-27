'use strict'

const { mkdirSync, readFileSync, realpathSync } = require('fs')
const path = require('path')

const transformDependencies = require('./transform-dependencies')
const installDependencies = require('./install-dependencies')
const detectDependencies = require('./detect-dependencies')
const timeSpan = require('@kikobeats/time-span')()
const template = require('../template')
const build = require('./build')

const DEFAULT_TMPDIR = path.join(require('os').tmpdir(), 'isolated-fn-deps')

const installQueues = new Map()

const enqueueInstall = (tmpdir, options) => {
  const dir = realpathSync.native(tmpdir)
  const pending = installQueues.get(dir) || Promise.resolve()
  const next = pending.then(() => installDependencies({ ...options, cwd: tmpdir }))
  const tail = next
    .catch(() => {})
    .then(() => {
      if (installQueues.get(dir) === tail) installQueues.delete(dir)
    })
  installQueues.set(dir, tail)
  return options.installer ? options.installer.whileOpen(next) : next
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

  if (allDependencies.length) {
    content = transformDependencies(content, plan.requireAs)
    mkdirSync(tmpdir, { recursive: true })
  }

  if (dependencies.length) {
    const elapsed = timeSpan()
    await enqueueInstall(tmpdir, { dependencies, allow, installer })
    phases.install = elapsed()
  }

  const cwd = allDependencies.length ? tmpdir : process.cwd()
  const alias = { ...installDependencies.bundleAliases(cwd, plan.requireAs), ...esbuild?.alias }
  const elapsed = timeSpan()
  const result = await build({
    content,
    cwd,
    nodePaths,
    esbuild: Object.keys(alias).length ? { ...esbuild, alias } : esbuild
  })
  phases.build = elapsed()
  content = result.outputFiles[0].text

  return { content, phases }
}

module.exports.DEFAULT_TMPDIR = DEFAULT_TMPDIR
module.exports.detectDependencies = detectDependencies
module.exports.transformDependencies = transformDependencies
