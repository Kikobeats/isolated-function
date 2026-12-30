'use strict'

const esbuild = require('esbuild')

const SLASH_PROBE = Symbol('isolated-function:slash-probe')

const resolveThroughExports = async (specifier, { resolveDir, kind }, options) => {
  const { absWorkingDir, alias, conditions, nodePaths } = options
  let resolved
  await esbuild.build({
    absWorkingDir,
    alias,
    conditions: conditions ? [...conditions, 'node'] : ['node', 'module'],
    nodePaths,
    bundle: true,
    write: false,
    platform: 'neutral',
    logLevel: 'silent',
    plugins: [
      {
        name: 'isolated-function:resolve-package',
        setup: build =>
          build.onStart(async () => {
            resolved = await build.resolve(specifier, { resolveDir, kind })
          })
      }
    ]
  })
  return resolved
}

module.exports = entry => ({
  name: 'isolated-function:builtin-named',
  setup (build) {
    build.onResolve({ filter: /\/$/ }, async args => {
      const { path, importer, kind, resolveDir, pluginData } = args
      if (pluginData === SLASH_PROBE || importer !== entry) return
      const probe = { importer, kind, resolveDir, pluginData: SLASH_PROBE }
      if ((await build.resolve(path, probe)).errors.length === 0) return
      const resolved = await resolveThroughExports(path.slice(0, -1), args, build.initialOptions)
      if (resolved.errors.length === 0) return { path: resolved.path }
    })
  }
})
