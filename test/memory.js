'use strict'

const { spawnSync } = require('node:child_process')
const test = require('ava')

const template = require('../src/template')
const isolatedFunction = require('..')()

const DENIED = 'EACCES: permission denied, uv_resident_set_memory'

const denyMemoryUsage = `process.memoryUsage = () => { throw new Error('${DENIED}') }`

test('a failed memory reading keeps the error of the function', async t => {
  const fn = isolatedFunction(`() => { ${denyMemoryUsage}; throw new TypeError('oops') }`)

  await t.throwsAsync(fn(), { name: 'TypeError', message: 'oops' })
})

test('a failed memory reading keeps the value of the function', async t => {
  const fn = isolatedFunction(`() => { ${denyMemoryUsage}; return 'done' }`)

  const { isFulfilled, value, profiling } = await fn()

  t.true(isFulfilled)
  t.is(value, 'done')
  t.deepEqual(profiling.memory, {})
})

const DENIED_CPU = 'EACCES: permission denied, uv_getrusage'

const denyCpuUsage = `process.cpuUsage = () => { throw new Error('${DENIED_CPU}') }`

test('a failed cpu reading keeps the error of the function', async t => {
  const fn = isolatedFunction(`() => { ${denyCpuUsage}; throw new TypeError('oops') }`)

  await t.throwsAsync(fn(), { name: 'TypeError', message: 'oops' })
})

test('a failed cpu reading keeps the value of the function', async t => {
  const fn = isolatedFunction(`() => { ${denyCpuUsage}; return 'done' }`)

  const { isFulfilled, value, profiling } = await fn()

  t.true(isFulfilled)
  t.is(value, 'done')
  t.is(profiling.cpu, 0)
})

const runTemplate = prelude => {
  const input = `${prelude}\nglobalThis.__isolated_args = '[]'\n${template(() => 'done')}`
  const { stdout } = spawnSync(process.execPath, ['-'], { input, encoding: 'utf8' })
  return JSON.parse(stdout)
}

test('a memory reading that fails before the function runs omits only what needs it', t => {
  const onlyFirstReadingFails = `const read = process.memoryUsage
process.memoryUsage = () => {
  process.memoryUsage = read
  throw new Error('${DENIED}')
}`

  const { isFulfilled, value, profiling } = runTemplate(onlyFirstReadingFails)

  t.true(isFulfilled)
  t.is(value, 'done')
  t.deepEqual(Object.keys(profiling.memory).sort(), ['external', 'heap', 'total'])
})
