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
      socket.end()
      resolve('connected')
    })
    socket.write('ping')
  })

const abandonThenDial = args => {
  const abandoned = new net.Socket()
  abandoned.connect(...args)
  abandoned.destroy()
  return dial(args)
}

const rewriteThenDial = ({ port, host, rewritten }) => {
  const options = { port, host }
  const dialed = dial([options])
  Object.assign(options, rewritten)
  return dialed
}

const answer = async ({ url, answers, inNestedThread, connect, abandon, rewrite, execArgv }) => {
  if (execArgv) return { value: process.execArgv }
  if (connect) return { value: await dial(connect) }
  if (rewrite) return { value: await rewriteThenDial(rewrite) }
  if (abandon) return { value: await abandonThenDial(abandon) }
  let lookups = 0
  if (answers) {
    dns.lookup = (hostname, options, callback) => {
      const records = answers[lookups++]
      if (typeof records !== 'string') return callback(null, records)
      callback(Object.assign(new Error(records), { code: records }))
    }
  }
  const value = await (inNestedThread ? nested(url) : request(url))
  return { value, lookups }
}

const nested = url =>
  new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { url } })
    let value
    worker.once('message', message => {
      value = message
    })
    worker.once('error', reject)
    worker.once('exit', () => resolve(value))
  })

if (!isMainThread && workerData && 'url' in workerData) {
  const value = workerData.url ? request(workerData.url) : Promise.resolve('idle')
  value.then(result => parentPort.postMessage(result))
} else {
  parentPort.on('message', async message => parentPort.postMessage(await answer(message)))
}
