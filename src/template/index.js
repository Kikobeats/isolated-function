'use strict'

const SERIALIZE_ERROR = require('./serialize-error')
const hostChannel = require('./host-channel')

module.exports = (snippet, { hostMethods } = {}) => `;(send => {
  process.stdout.write = function () {}
  const baseline = process.memoryUsage().rss
  const memory = () => { const m = process.memoryUsage(); return {total: m.rss, used: Math.max(0, m.rss - baseline), heap: m.heapUsed, external: m.external} }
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
  const writeStderr = process.stderr.write.bind(process.stderr)
  let responded = false
  const respond = (isFulfilled, value, run, logs, done) => {
    const {user, system} = process.cpuUsage()
    const response = JSON.stringify({isFulfilled, logging: logs, value, profiling: {cpu: (user + system) / 1000, memory: memory(), run, accounted, phases: reportedPhases()}})
    if (responded) return
    responded = true
    send(response, done)
  }

  /* https://github.com/Kikobeats/null-prototype-object */
  const logging = new (/* @__PURE__ */ (() => { let e = function(){}; return e.prototype = Object.create(null), Object.freeze(e.prototype), e })());
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) {
    console[method] = function (...args) {
      logging[method] === undefined ? logging[method] = [args] : logging[method].push(args)
    }
  }

  const closeChannel = () => { if (process.connected) disconnect() }

  const respondError = (error, run, done) => {
    const attempt = (failure, logs, otherwise) => {
      try {
        respond(false, serializeError(failure), run, logs, done)
      } catch (cause) {
        otherwise(cause)
      }
    }
    attempt(error, logging, () =>
      attempt(error, {}, cause =>
        attempt(cause, {}, () =>
          attempt(new TypeError('The error cannot be converted to JSON'), {}))))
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
    if (!responded) {
      closeChannel()
      return respondError(error, performance.now() - t0, () => exit(0))
    }
    writeStderr(traceOf(error) + '\\n', () => exit(1))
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
