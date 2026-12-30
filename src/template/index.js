'use strict'

const SERIALIZE_ERROR = require('./serialize-error')
const hostChannel = require('./host-channel')

module.exports = (snippet, { hostMethods } = {}) => `;(send => {
  process.stdout.write = function () {}
  const sampleMemory = () => {
    try {
      const {rss, heapUsed, external} = process.memoryUsage()
      return {total: rss, heap: heapUsed, external}
    } catch {
      return {}
    }
  }
  const baseline = sampleMemory().total
  const memory = () => {
    const sample = sampleMemory()
    if (sample.total === undefined || baseline === undefined) return sample
    return {...sample, used: Math.max(0, sample.total - baseline)}
  }
  const sampleCpu = () => {
    try {
      const {user, system} = process.cpuUsage()
      return (user + system) / 1000
    } catch {
      return 0
    }
  }
  const phases = Object.create(null)
  const OWNED = ['install', 'build', 'spawn', 'run', 'total']
  let accounted = 0
  let depth = 0
  let busySince = 0
  const record = (name, ms) => { if (!OWNED.includes(name)) phases[name] = (phases[name] || 0) + ms }
  globalThis.__isolated_time = async (name, thunk) => {
    if (OWNED.includes(name)) return thunk()
    const at = performance.now()
    if (depth === 0) busySince = at
    depth++
    try { return await thunk() } finally {
      depth--
      record(name, performance.now() - at)
      /* The union of the intervals a span was open, so overlapping siblings
         count once between them and a nested one is not counted again. */
      if (depth === 0) accounted += performance.now() - busySince
    }
  }
  const reportedPhases = () => Object.keys(phases).length ? phases : undefined
  const serializeError = ${SERIALIZE_ERROR}
  const exit = process.exit.bind(process)
  const disconnect = process.disconnect?.bind(process)
  const closeChannel = () => { if (process.connected) disconnect() }
  const { writeSync } = process.getBuiltinModule('fs')
  /* A crash must end the process before any queued callback runs, so its
     report cannot wait for a stream. A full pipe answers EAGAIN until the host reads. */
  const writeAll = (fd, text) => {
    let pending = Buffer.from(text)
    while (pending.length > 0) {
      try {
        pending = pending.subarray(writeSync(fd, pending))
      } catch (error) {
        if (error.code !== 'EAGAIN') throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1)
      }
    }
  }
  let responded = false
  const respond = (isFulfilled, value, run, logs, write = send) => {
    const response = JSON.stringify({isFulfilled, logging: logs, value, profiling: {cpu: sampleCpu(), memory: memory(), run, accounted, phases: reportedPhases()}})
    responded = true
    write(response)
  }

  /* https://github.com/Kikobeats/null-prototype-object */
  const logging = new (/* @__PURE__ */ (() => { let e = function(){}; return e.prototype = Object.create(null), Object.freeze(e.prototype), e })());
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) {
    console[method] = function (...args) {
      logging[method] === undefined ? logging[method] = [args] : logging[method].push(args)
    }
  }

  const respondError = (error, run, write) => {
    const attempt = (failure, logs, otherwise) => {
      try {
        respond(false, serializeError(failure), run, logs, write)
      } catch (cause) {
        otherwise(cause)
      }
    }
    attempt(error, logging, () =>
      attempt(error, {}, cause =>
        attempt(cause, {}, () =>
          respond(false, serializeError(new TypeError('The error cannot be converted to JSON')), run, {}, write))))
  }

  const traceOf = error => {
    try {
      const stack = error?.stack
      return typeof stack === 'string' ? stack : process.getBuiltinModule('util').inspect(error)
    } catch {
      return 'The error cannot be printed'
    }
  }

  let t0
  let crashed = false
  const reportCrash = error => {
    if (crashed) return
    crashed = true
    let exitCode = 1
    try {
      closeChannel()
      if (responded) {
        writeAll(2, traceOf(error) + '\\n')
      } else {
        respondError(error, performance.now() - t0, response => writeAll(1, response))
        exitCode = 0
      }
    } catch (cause) {
      writeAll(2, traceOf(cause) + '\\n')
    } finally {
      /* An exit listener that throws stops the first call; the second skips the listeners. */
      try { exit(exitCode) } finally { exit(exitCode) }
    }
  }
  process.on('uncaughtException', reportCrash)
  const isSnippetCrashListener = (event, listener) => event === 'uncaughtException' && listener !== reportCrash
  process.on('newListener', (event, listener) => {
    if (isSnippetCrashListener(event, listener)) process.off(event, reportCrash)
  })
  process.on('removeListener', (event, listener) => {
    if (isSnippetCrashListener(event, listener) && process.listenerCount(event) === 0) process.on(event, reportCrash)
  })

  return Promise.resolve().then(async () => {
    const args = JSON.parse(globalThis.__isolated_args)
${hostMethods ? hostChannel.source(hostMethods) : ''}

    let value
    let failure
    let isFulfilled = false
    t0 = performance.now()
    try {
      value = await (${snippet.toString()})(...args)
      isFulfilled = true
    } catch (error) {
      failure = error
    }
    ${hostMethods ? `${hostChannel.CLOSE_HOST}()` : ''}
    closeChannel()
    const run = performance.now() - t0
    isFulfilled ? respond(true, value, run, logging) : respondError(failure, run)
  })
  .catch(error => respondError(error, 0))
})(process.stdout.write.bind(process.stdout))`
