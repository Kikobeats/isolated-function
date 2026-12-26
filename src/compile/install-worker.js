'use strict'

const { parentPort } = require('node:worker_threads')
const { serializeError } = require('serialize-error')
const { add } = require('upm')

parentPort.on('message', async ({ id, specs, options }) => {
  try {
    parentPort.postMessage({ id, result: await add(specs, options) })
  } catch (error) {
    parentPort.postMessage({ id, error: serializeError(error) })
  }
})
