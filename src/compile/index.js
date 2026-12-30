'use strict'

const { mkdirSync, readFileSync, realpathSync } = require('fs')
const path = require('path')

const transformDependencies = require('./transform-dependencies')
const installDependencies = require('./install-dependencies')
const detectDependencies = require('./detect-dependencies')
const timeSpan = require('@kikobeats/time-span')()
const createKeyedQueue = require('./keyed-queue')
const template = require('../template')
const build = require('./build')

const DEFAULT_TMPDIR = path.join(require('os').tmpdir(), 'isolated-fn-deps')

const installs = createKeyedQueue()

const enqueueInstall = (tmpdir, options, run = installDependencies) => {
  const install = installs.run(realpathSync.native(tmpdir), () => run({ ...options, cwd: tmpdir }))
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

  if (allDependencies.length) mkdirSync(tmpdir, { recursive: true })

  if (dependencies.length) {
    const elapsed = timeSpan()
    await enqueueInstall(tmpdir, { dependencies, allow, installer })
    phases.install = elapsed()
  }

  if (allDependencies.length) {
    const { install, aliases } = installDependencies.planExportingBuiltins(plan.requireAs, {
      cwd: tmpdir,
      nodePaths,
      overridden: [...Object.keys(esbuild?.alias ?? {}), ...(esbuild?.external ?? [])]
    })
    if (install.length) {
      const elapsed = timeSpan()
      await enqueueInstall(tmpdir, { install, installer }, installDependencies.addPackages)
      phases.install += elapsed()
    }
    content = transformDependencies(content, plan.requireAs, aliases)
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
