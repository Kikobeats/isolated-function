'use strict'

const { setImmediate } = require('node:timers/promises')
const test = require('ava')

const createKeyedQueue = require('../../src/compile/keyed-queue')

const recorder = () => {
  const queue = createKeyedQueue()
  const started = []
  const add = (key, name) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    const result = queue.run(key, () => {
      started.push(name)
      return promise
    })
    return { result, resolve, reject }
  }
  return { queue, started, add }
}

test('tasks of one key run one at a time, in order', async t => {
  const { started, add } = recorder()
  const first = add('a', 'first')
  const second = add('a', 'second')
  await setImmediate()
  t.deepEqual(started, ['first'])

  first.resolve(1)
  t.is(await first.result, 1)
  await setImmediate()
  t.deepEqual(started, ['first', 'second'])
  second.resolve(2)
  t.is(await second.result, 2)
})

test('a task that never settles holds up only its key', async t => {
  const { started, add } = recorder()
  add('a', 'hung')
  add('a', 'behind')
  add('b', 'other').resolve()
  await setImmediate()
  t.deepEqual(started, ['hung', 'other'])
})

test('a task added while a later one runs waits for it', async t => {
  const { started, add } = recorder()
  const first = add('a', 'first')
  const second = add('a', 'second')
  first.resolve()
  await setImmediate()

  add('a', 'third')
  await setImmediate()
  t.deepEqual(started, ['first', 'second'])
  second.resolve()
  await setImmediate()
  t.deepEqual(started, ['first', 'second', 'third'])
})

test('a task that rejects does not stop the next one', async t => {
  const { started, add } = recorder()
  const first = add('a', 'first')
  add('a', 'second')
  first.reject(new Error('failed'))
  await t.throwsAsync(first.result, { message: 'failed' })
  await setImmediate()
  t.deepEqual(started, ['first', 'second'])
})

test('a key is forgotten once its last task settles', async t => {
  const { queue, add } = recorder()
  const fulfilled = add('a', 'fulfilled')
  const rejected = add('b', 'rejected')
  t.is(queue.size, 2)

  fulfilled.resolve()
  rejected.reject(new Error('failed'))
  await Promise.allSettled([fulfilled.result, rejected.result])
  await setImmediate()
  t.is(queue.size, 0)
})
