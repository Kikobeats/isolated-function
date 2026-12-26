'use strict'

const {
  BroadcastChannel,
  SHARE_ENV,
  Worker,
  getEnvironmentData,
  setEnvironmentData
} = require('node:worker_threads')
const { randomUUID } = require('node:crypto')
const path = require('node:path')

const CHANNEL = 'isolated-function:install-guard'
const GUARD = path.join(__dirname, 'install-guard.js')

const withEnvironmentData = (key, value, fn) => {
  const previous = getEnvironmentData(key)
  setEnvironmentData(key, value)
  try {
    return fn()
  } finally {
    setEnvironmentData(key, previous)
  }
}

const decide = (ssrf, address, port) => {
  try {
    return ssrf(address, port) === true
  } catch {
    return false
  }
}

/* The thread and every thread it starts preload the guard: a worker inherits
   both `execArgv` and the environment data of the thread that starts it. */
module.exports = (file, ssrf) => {
  const name = `${CHANNEL}:${randomUUID()}`
  const channel = new BroadcastChannel(name)
  channel.unref()
  channel.onmessage = ({ data: { id, address, port } }) => {
    if (id === undefined) return
    channel.postMessage({ answerTo: id, allowed: decide(ssrf, address, port) })
  }

  const worker = withEnvironmentData(
    CHANNEL,
    name,
    () => new Worker(file, { env: SHARE_ENV, execArgv: ['--require', GUARD] })
  )
  worker.once('exit', () => channel.close())
  return worker
}

module.exports.CHANNEL = CHANNEL
