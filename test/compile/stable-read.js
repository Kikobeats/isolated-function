'use strict'

const { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } = require('fs')
const { tmpdir } = require('os')
const { setTimeout } = require('timers/promises')
const path = require('path')
const test = require('ava')

const stableRead = require('../../src/compile/stable-read')

const installDir = t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'isolated-fn-stable-'))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(path.join(dir, 'node_modules'))
  return dir
}

const state = dir => path.join(dir, 'node_modules', '.upm.json')
const lock = dir => path.join(dir, 'node_modules', '.upm.linking')

const relink = dir => {
  writeFileSync(`${state(dir)}.tmp`, String(process.hrtime.bigint()))
  renameSync(`${state(dir)}.tmp`, state(dir))
}

const counted = read => {
  const reader = async () => read(++reader.count)
  reader.count = 0
  return reader
}

for (const [title, prepare] of [
  ['that no install wrote to', () => {}],
  ['that is linked', relink],
  [
    'that is linked under a lock left behind',
    dir => {
      relink(dir)
      writeFileSync(lock(dir), '1\n')
    }
  ]
]) {
  test(`reads once a directory ${title}`, async t => {
    const dir = installDir(t)
    prepare(dir)
    const read = counted(() => 'content')

    t.is(await stableRead(dir, read), 'content')
    t.is(read.count, 1)
  })
}

test('throws the error of a read of an unchanged directory', async t => {
  const read = counted(() => {
    throw new Error('broken snippet')
  })

  await t.throwsAsync(stableRead(installDir(t), read), { message: 'broken snippet' })
  t.is(read.count, 1)
})

for (const [title, outcome] of [
  ['returned', () => 'first'],
  [
    'threw',
    () => {
      throw new Error('first')
    }
  ]
]) {
  test(`reads again when the directory was relinked while a read that ${title} ran`, async t => {
    const dir = installDir(t)
    relink(dir)
    const read = counted(count => {
      if (count > 1) return 'second'
      relink(dir)
      return outcome()
    })

    t.is(await stableRead(dir, read), 'second')
    t.is(read.count, 2)
  })
}

test('does not read while the directory is being linked', async t => {
  const dir = installDir(t)
  writeFileSync(lock(dir), '1\n')
  const read = counted(() => 'content')

  const content = stableRead(dir, read)
  await setTimeout(100)
  t.is(read.count, 0)
  relink(dir)

  t.is(await content, 'content')
  t.is(read.count, 1)
})

test('gives up on a directory that never stops changing', async t => {
  t.timeout(60_000)
  const dir = installDir(t)

  await t.throwsAsync(
    stableRead(dir, async () => relink(dir)),
    { message: /kept changing/ }
  )
})

test('reads again when the same state file was moved away and back', async t => {
  const dir = installDir(t)
  relink(dir)
  await setTimeout(20)
  const read = counted(count => {
    if (count > 1) return 'second'
    renameSync(state(dir), `${state(dir)}.aside`)
    renameSync(`${state(dir)}.aside`, state(dir))
    return 'first'
  })

  t.is(await stableRead(dir, read), 'second')
})
