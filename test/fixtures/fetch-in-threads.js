'use strict'

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads')
const dns = require('node:dns')

const request = async url => {
  try {
    const response = await fetch(url)
    return await response.text()
  } catch (error) {
    return error.cause?.code ?? error.code ?? error.message
  }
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
  parentPort.on('message', async ({ url, answers, inNestedThread }) => {
    let lookups = 0
    if (answers) {
      dns.lookup = (hostname, options, callback) => callback(null, answers[lookups++])
    }
    const value = await (inNestedThread ? nested(url) : request(url))
    parentPort.postMessage({ value, lookups })
  })
}
