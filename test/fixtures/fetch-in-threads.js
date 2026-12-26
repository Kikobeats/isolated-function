'use strict'

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads')
const dns = require('node:dns')
const net = require('node:net')

const request = async url => {
  try {
    const response = await fetch(url)
    return await response.text()
  } catch (error) {
    return error.cause?.code ?? error.code ?? error.message
  }
}

const dial = args =>
  new Promise(resolve => {
    const socket = new net.Socket()
    socket.on('error', error => resolve(error.code))
    socket.connect(...args, () => {
      socket.destroy()
      resolve('connected')
    })
  })

const answer = async ({ url, answers, inNestedThread, connect, execArgv }) => {
  if (execArgv) return { value: process.execArgv }
  if (connect) return { value: await dial(connect) }
  let lookups = 0
  if (answers) {
    dns.lookup = (hostname, options, callback) => callback(null, answers[lookups++])
  }
  const value = await (inNestedThread ? nested(url) : request(url))
  return { value, lookups }
}

const nested = url =>
  new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { url } })
    worker.once('message', resolve)
    worker.once('error', reject)
  })

if (!isMainThread && workerData?.url) {
  request(workerData.url).then(value => parentPort.postMessage(value))
} else {
  parentPort.on('message', async message => parentPort.postMessage(await answer(message)))
}
