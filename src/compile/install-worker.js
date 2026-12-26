'use strict'

const { parentPort } = require('node:worker_threads')
const { add } = require('upm')

parentPort.on('message', async ({ id, specs, options }) => {
  try {
    parentPort.postMessage({ id, result: await add(specs, options) })
  } catch ({ name, message, stack, code }) {
    parentPort.postMessage({ id, error: { name, message, stack, code } })
  }
})
