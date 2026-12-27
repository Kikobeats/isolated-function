'use strict'

const { BroadcastChannel, getEnvironmentData, threadId } = require('node:worker_threads')
const dns = require('node:dns')
const net = require('node:net')

const { CHANNEL } = require('./guarded-thread')

const channel = new BroadcastChannel(getEnvironmentData(CHANNEL))
channel.unref()

const pending = new Map()
let count = 0

channel.onmessage = ({ data: { answerTo, allowed } }) => {
  pending.get(answerTo)?.(allowed)
  pending.delete(answerTo)
  if (pending.size === 0) channel.unref()
}

const isAllowed = (address, port) =>
  new Promise(resolve => {
    const id = `${threadId}:${++count}`
    pending.set(id, resolve)
    channel.ref()
    channel.postMessage({ id, address, port })
  })

const refusal = host =>
  Object.assign(new Error(`The url \`${host}\` is not resolving to unicast IP address`), {
    code: 'ERESERVEDADDRESSRANGE'
  })

const guardedLookup = (lookup, port) => (hostname, options, callback) =>
  lookup(hostname, { ...options, all: true }, async (error, records) => {
    if (error) return callback(error)
    if (records.length === 0) return callback(refusal(hostname))
    const answers = await Promise.all(records.map(({ address }) => isAllowed(address, port)))
    if (!answers.every(Boolean)) return callback(refusal(hostname))
    if (options.all) return callback(null, records)
    callback(null, records[0].address, records[0].family)
  })

const { connect } = net.Socket.prototype

net.Socket.prototype.connect = function (...args) {
  const [options, onConnect] = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args)

  if (options.path) {
    process.nextTick(() => this.destroy(refusal(options.path)))
    return this
  }

  const { host, port } = options
  const checked = { ...options, host, port }

  if (!net.isIP(host)) {
    const lookup = guardedLookup(options.lookup ?? dns.lookup, Number(port))
    return connect.call(this, { ...checked, lookup }, onConnect)
  }

  this.connecting = true
  isAllowed(host, Number(port)).then(allowed => {
    if (this.destroyed) return
    if (!allowed) return this.destroy(refusal(host))
    connect.call(this, checked, onConnect)
  })
  return this
}
