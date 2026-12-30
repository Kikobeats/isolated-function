'use strict'

const { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } = require('fs')
const { tmpdir } = require('os')
const { dirname, join, relative } = require('path')
const test = require('ava')

const compile = require('../../src/compile')

const freshDir = t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'isolated-fn-builtin-')))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const writeFiles = (dir, files) => {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), content)
  }
}

const manifest = (name, extra) => JSON.stringify({ name, version: '1.0.0', ...extra })

const exportingPackage = {
  'events/package.json': manifest('events', {
    exports: {
      '.': {
        browser: './browser.js',
        custom: './custom.js',
        module: './module.js',
        node: './node.js'
      },
      './sub': './sub.js'
    }
  }),
  'events/node.js': "module.exports = 'from-node'",
  'events/browser.js': "module.exports = 'from-browser'",
  'events/custom.js': "module.exports = 'from-custom'",
  'events/module.js': "module.exports = 'from-module'",
  'events/sub.js': "module.exports = 'from-sub'",
  'events/index.js': "module.exports = 'from-index'",
  'assert/package.json': manifest('assert', { exports: { './strict': './s.js' } }),
  'assert/s.js': "module.exports = 'from-strict'"
}

const compileFromNodePaths = async (t, files, code, esbuild) => {
  const nodePath = freshDir(t)
  writeFiles(nodePath, files)
  const { content } = await compile(code, {
    tmpdir: freshDir(t),
    nodePaths: [nodePath],
    esbuild
  })
  return content
}

test('bundles the exports root and subpath of a versioned builtin name', async t => {
  const content = await compileFromNodePaths(
    t,
    exportingPackage,
    "() => [require('events@1.0.0'), require('events@1.0.0/sub'), require('assert@1.0.0/strict')]"
  )

  t.true(content.includes('from-module'))
  t.true(content.includes('from-sub'))
  t.true(content.includes('from-strict'))
  t.false(content.includes('from-index'))
  t.false(content.includes('from-browser'))
})

test('applies the caller conditions to a versioned builtin name', async t => {
  const content = await compileFromNodePaths(t, exportingPackage, "() => require('events@1.0.0')", {
    conditions: ['custom']
  })

  t.true(content.includes('from-custom'))
})

for (const [title, esbuild] of [
  ['the caller sets no conditions', undefined],
  ['the caller conditions match nothing', { conditions: ['unused'] }]
]) {
  test(`picks the node condition when ${title}`, async t => {
    const content = await compileFromNodePaths(
      t,
      {
        'events/package.json': manifest('events', {
          exports: { '.': { node: './node.js', default: './default.js' } }
        }),
        'events/node.js': "module.exports = 'from-node'",
        'events/default.js': "module.exports = 'from-default'"
      },
      "() => require('events@1.0.0')",
      esbuild
    )

    t.true(content.includes('from-node'))
  })
}

test('applies the import condition to a versioned builtin name', async t => {
  const content = await compileFromNodePaths(
    t,
    {
      'events/package.json': manifest('events', {
        exports: { '.': { import: './import.mjs', require: './require.js' } }
      }),
      'events/import.mjs': "export default 'from-import'",
      'events/require.js': "module.exports = 'from-require'"
    },
    "async () => (await import('events@1.0.0')).default"
  )

  t.true(content.includes('from-import'))
  t.false(content.includes('from-require'))
})

test('resolves relative paths from the caller working directory', async t => {
  const absWorkingDir = freshDir(t)
  writeFiles(join(absWorkingDir, 'packages'), exportingPackage)

  const { content } = await compile("() => require('events@1.0.0')", {
    tmpdir: freshDir(t),
    installer: { add: async () => {}, whileOpen: install => install },
    esbuild: { absWorkingDir, nodePaths: ['packages'] }
  })

  t.true(content.includes('from-module'))
})

test('reports a versioned builtin name whose exports have no root', async t => {
  const error = await t.throwsAsync(
    compileFromNodePaths(t, exportingPackage, "() => require('assert@1.0.0')")
  )

  t.regex(error.message, /Could not resolve "assert\/"/)
})

test('keeps esbuild alias on a versioned builtin name', async t => {
  const dir = freshDir(t)
  writeFiles(dir, { 'shim.js': "module.exports = 'from-shim'" })

  const content = await compileFromNodePaths(t, exportingPackage, "() => require('events@1.0.0')", {
    alias: { events: join(dir, 'shim.js') }
  })

  t.true(content.includes('from-shim'))
})

test('follows esbuild alias to another package that declares exports', async t => {
  const content = await compileFromNodePaths(
    t,
    {
      ...exportingPackage,
      'other/package.json': manifest('other', { exports: { '.': './e.js' } }),
      'other/e.js': "module.exports = 'from-other'"
    },
    "() => require('events@1.0.0')",
    { alias: { events: 'other' } }
  )

  t.true(content.includes('from-other'))
})

test('keeps esbuild external on a versioned builtin name', async t => {
  const content = await compileFromNodePaths(t, exportingPackage, "() => require('events@1.0.0')", {
    external: ['ev*']
  })

  t.true(content.includes('require("events/")'))
})

test('leaves the slash specifier of a dependency to esbuild', async t => {
  const error = await t.throwsAsync(
    compileFromNodePaths(
      t,
      {
        ...exportingPackage,
        'wrapper/package.json': manifest('wrapper'),
        'wrapper/index.js': "module.exports = require('buffer/')",
        'buffer/package.json': manifest('buffer', { exports: { '.': './e.js' } }),
        'buffer/e.js': "module.exports = 'from-exports'"
      },
      "() => require('wrapper@1.0.0')"
    )
  )

  t.regex(error.message, /Could not resolve "buffer\/"/)
})

const SECRET = 'planted-on-the-host'

const escapes = {
  'a main field that climbs out': (packageDir, secret) =>
    writeFiles(packageDir, {
      'package.json': manifest('events', { main: relative(packageDir, secret) })
    }),
  'a linked entry file': (packageDir, secret) => {
    writeFiles(packageDir, { 'package.json': manifest('events') })
    symlinkSync(secret, join(packageDir, 'index.js'))
  }
}

for (const [title, plant] of Object.entries(escapes)) {
  test(`refuses ${title} behind a versioned builtin name`, async t => {
    const nodePath = freshDir(t)
    const secret = join(freshDir(t), 'secret.js')
    writeFileSync(secret, `module.exports = '${SECRET}'`)
    plant(join(nodePath, 'events'), secret)

    const error = await t.throwsAsync(
      compile("() => require('events@1.0.0')", { tmpdir: freshDir(t), nodePaths: [nodePath] })
    )

    t.regex(error.message, /resolves outside the install directory/)
    t.false(error.message.includes(SECRET))
  })
}
