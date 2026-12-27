'use strict'

const { readFileSync, rmSync } = require('node:fs')
const { deserializeError } = require('serialize-error')
const path = require('node:path')

const guardedThread = require('./guarded-thread')

const WORKER = path.join(__dirname, 'install-worker.js')

const UPM_LOCKS = ['.upm.editing', path.join('node_modules', '.upm.linking')]

const stoppedError = () => new Error('The install thread stopped')

const assertSsrf = ssrf => {
  if (typeof ssrf !== 'function' || ssrf.constructor.name === 'AsyncFunction') {
    throw new TypeError('Expected `installSsrf` to be a synchronous function')
  }
}

/* upm takes a lock as abandoned when the process it names is gone. A thread
   that died leaves one naming this process, which upm waits a minute for. */
const releaseLocks = dir => {
  for (const lock of UPM_LOCKS) {
    const file = path.join(dir, lock)
    try {
      if (parseInt(readFileSync(file, 'utf8'), 10) === process.pid) rmSync(file)
    } catch {}
  }
}

/* One thread serves every install of an instance: starting it and loading upm
   is paid once, and its warm registry connections are reused. */
module.exports = ssrf => {
  assertSsrf(ssrf)
  const workers = new Set()
  const waiting = new Set()
  let current
  let closed = false

  const start = () => {
    const worker = guardedThread(WORKER, ssrf)
    const thread = { worker, pending: new Map() }
    workers.add(worker)

    const take = id => {
      const install = thread.pending.get(id)
      thread.pending.delete(id)
      if (thread.pending.size === 0) worker.unref()
      return install
    }

    const abandon = error => {
      if (current === thread) current = undefined
      for (const id of [...thread.pending.keys()]) {
        const { dir, reject } = take(id)
        releaseLocks(dir)
        reject(error)
      }
    }

    worker.on('message', ({ id, result, error }) => {
      const install = take(id)
      if (error) install?.reject(deserializeError(error))
      else install?.resolve(result)
    })
    let failure
    worker.on('error', error => {
      failure = error
      if (current === thread) current = undefined
    })
    worker.on('exit', () => {
      workers.delete(worker)
      abandon(failure ?? stoppedError())
    })
    return thread
  }

  let count = 0

  const add = (specs, options) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(stoppedError())
      current ??= start()
      const { worker, pending } = current
      const id = ++count
      pending.set(id, { dir: options.dir, resolve, reject })
      worker.ref()
      worker.postMessage({ id, specs, options })
    })

  const whileOpen = install =>
    new Promise((resolve, reject) => {
      install.then(resolve, reject).finally(() => waiting.delete(reject))
      if (closed) return reject(stoppedError())
      waiting.add(reject)
    })

  const close = async () => {
    closed = true
    for (const reject of waiting) reject(stoppedError())
    await Promise.all([...workers].map(worker => worker.terminate()))
  }

  return { add, whileOpen, close }
}
