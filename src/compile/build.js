'use strict'

const { realpathSync } = require('fs')
const esbuild = require('esbuild')
const path = require('path')

const { isBuiltinModule } = require('./detect-dependencies')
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

const GUARDED = Object.freeze({})

const literalSpecifiers = content => {
  const specifiers = new Set()
  walkSpecifiers(content, specifier => specifiers.add(specifier))
  return specifiers
}

const isRuntimeModule = specifier => specifier.startsWith('node:') || isBuiltinModule(specifier)

const isPathSpecifier = specifier =>
  path.isAbsolute(specifier) || /^\.\.?(?:[\\/]|$)/.test(specifier)

const realpathOf = file => {
  try {
    return realpathSync.native(file)
  } catch {}
}

const asPrefix = dir => (dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`)

const prefixesOf = dirs =>
  dirs.flatMap(dir => {
    const real = realpathOf(dir)
    return real ? [...new Set([asPrefix(path.resolve(dir)), asPrefix(real)])] : []
  })

const END = Symbol('end')

const trieOf = prefixes => {
  const root = new Map()
  for (const prefix of prefixes) {
    let node = root
    for (const char of prefix) {
      if (node.has(END)) break
      if (!node.has(char)) node.set(char, new Map())
      node = node.get(char)
    }
    node.clear()
    node.set(END, true)
  }
  return root
}

const escapeChar = char => (/[\\^$.*+?()[\]{}|/-]/.test(char) ? `\\${char}` : char)

const divergingFrom = node => {
  const chars = [...node.keys()]
  const branches = ['$', `[^${chars.map(escapeChar).join('')}]`]
  for (const [char, child] of node) {
    if (!child.has(END)) branches.push(`${escapeChar(char)}${divergingFrom(child)}`)
  }
  return `(?:${branches.join('|')})`
}

const outsideOf = prefixes =>
  prefixes.length ? new RegExp(`^${divergingFrom(trieOf(prefixes))}`) : /.*/

const refuse = text => ({ errors: [{ text }] })

const OUTSIDE = 'resolves outside the install directory'

const guardReads = ({ entry, specifiers, cwd, nodePaths }) => ({
  name: 'isolated-function:guard-reads',
  setup (build) {
    const readable = prefixesOf([cwd, ...nodePaths])
    const isReadable = file => readable.some(prefix => file.startsWith(prefix))
    const isCallerFile = ({ importer, namespace }) =>
      namespace !== 'file' || !path.isAbsolute(importer) || !isReadable(importer)
    const callerFiles = new Set()

    const resolveForCaller = async args => {
      const resolved = await build.resolve(args.path, {
        importer: args.importer,
        kind: args.kind,
        namespace: args.namespace,
        resolveDir: args.resolveDir,
        with: args.with,
        pluginData: GUARDED
      })
      if (resolved.errors.length) return
      if (!resolved.external && resolved.namespace === 'file') callerFiles.add(resolved.path)
      return resolved
    }

    build.onResolve({ filter: /.*/ }, args => {
      if (args.pluginData === GUARDED || isRuntimeModule(args.path)) return
      const fromEntry = args.importer === entry
      if (fromEntry && !specifiers.has(args.path)) {
        return refuse(`Dependency '${args.path}' must be required with a string literal`)
      }
      if (!fromEntry && isCallerFile(args)) return resolveForCaller(args)
      if (isPathSpecifier(args.path) && !isReadable(path.resolve(args.resolveDir, args.path))) {
        return refuse(`Dependency '${args.path}' ${OUTSIDE}`)
      }
    })

    build.onLoad({ filter: outsideOf(readable), namespace: 'file' }, args =>
      callerFiles.has(args.path) ? undefined : refuse(`A dependency import ${OUTSIDE}`)
    )
  }
})

module.exports = ({ content, cwd, nodePaths = [], esbuild: esbuildOpts = {} } = {}) => {
  const entry = path.resolve(cwd, ENTRY)
  return esbuild.build({
    bundle: true,
    write: false,
    platform: 'node',
    legalComments: 'eof',
    target: 'node24',
    nodePaths,
    ...MINIFY,
    ...esbuildOpts,
    preserveSymlinks: false,
    stdin: {
      contents: content,
      resolveDir: path.dirname(entry),
      sourcefile: ENTRY
    },
    plugins: [
      guardReads({ entry, specifiers: literalSpecifiers(content), cwd, nodePaths }),
      ...(esbuildOpts.plugins ?? [])
    ]
  })
}
