'use strict'

const guardedThread = require('./guarded-thread')

const WORKER = require.resolve('./install-worker')

const toError = ({ name, message, stack, code }) => {
  const error = Object.assign(new Error(message), { name, stack })
  if (code !== undefined) error.code = code
  return error
}

const assertSsrf = ssrf => {
  if (typeof ssrf !== 'function' || ssrf.constructor.name === 'AsyncFunction') {
    throw new TypeError('Expected `installSsrf` to be a synchronous function')
  }
}

/* One thread serves every install of an instance: starting it and loading upm
   is paid once, and its warm registry connections are reused. */
module.exports = ssrf => {
  assertSsrf(ssrf)
  let current

  const start = () => {
    const worker = guardedThread(WORKER, ssrf)
    const thread = { worker, pending: new Map() }

    const settle = (id, action, value) => {
      const install = thread.pending.get(id)
      thread.pending.delete(id)
      if (thread.pending.size === 0) worker.unref()
      install[action](value)
    }

    const abandon = error => {
      if (current === thread) current = undefined
      for (const id of [...thread.pending.keys()]) settle(id, 'reject', error)
    }

    worker.on('message', ({ id, result, error }) =>
      error ? settle(id, 'reject', toError(error)) : settle(id, 'resolve', result)
    )
    worker.on('error', abandon)
    worker.on('exit', () => abandon(new Error('The install thread stopped')))
    return thread
  }

  let count = 0

  const add = (specs, options) =>
    new Promise((resolve, reject) => {
      current ??= start()
      const { worker, pending } = current
      const id = ++count
      pending.set(id, { resolve, reject })
      worker.ref()
      worker.postMessage({ id, specs, options })
    })

  const close = async () => {
    await current?.worker.terminate()
  }

  return { add, close }
}
