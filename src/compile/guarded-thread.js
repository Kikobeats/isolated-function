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

const CONNECTION_FLAG =
  /^--((no-)?(use-env-proxy|use-system-ca|(enable-)?network-family-autoselection|insecure-http-parser)|tls-(min|max)-v1\.\d|(dns-result-order|network-family-autoselection-attempt-timeout|max-http-header-size)(=.*)?)$/

const FLAG_AWAITING_VALUE =
  /^--(dns-result-order|network-family-autoselection-attempt-timeout|max-http-header-size)$/

const connectionFlags = argv => {
  const names = argv.map(arg => arg.replaceAll('_', '-'))
  return argv.filter(
    (_, index) =>
      CONNECTION_FLAG.test(names[index]) || FLAG_AWAITING_VALUE.test(names[index - 1])
  )
}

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
   both `execArgv` and the environment data of the thread that starts it. Node
   refuses some of the host's flags for a worker, so only those that change how
   a connection is made are passed on. */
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
    () => {
      const execArgv = [...connectionFlags(process.execArgv), '--require', GUARD]
      return new Worker(file, { env: SHARE_ENV, execArgv })
    }
  )
  worker.once('exit', () => channel.close())
  return worker
}

module.exports.CHANNEL = CHANNEL
