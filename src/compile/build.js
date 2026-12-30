'use strict'

const esbuild = require('esbuild')
const path = require('path')

const createReadGuard = require('./read-guard')
const builtinNamed = require('./builtin-named')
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

const literalSpecifiers = content => {
  const specifiers = new Set()
  walkSpecifiers(content, specifier => specifiers.add(specifier))
  return specifiers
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
    absWorkingDir: process.cwd(),
    nodePaths,
    ...MINIFY,
    ...esbuildOpts,
    preserveSymlinks: false,
    sourcesContent: false,
    metafile: true,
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
      plugins: [
        guard.plugin,
        ...(esbuildOpts.plugins ?? []).map(guard.trustCallerPlugin),
        builtinNamed(entry)
      ]
    })
    .then(guard.verify, guard.redact)
}
