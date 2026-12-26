'use strict'

const dns = require('node:dns')
const net = require('node:net')

const {
  createDecisions,
  createReplace,
  guardDatagrams,
  guardResolvers,
  guardStreams
} = require('./egress-handles')

const METHOD = '__ssrf'
const HOST_DENIED = '*'
const NESTED = new Set(['child-process', 'child_process', 'worker'])

const hostKey = (host, port) => {
  if (typeof host !== 'string' || host.length === 0 || port == null || port === '') return ''
  const authority = net.isIP(host) === 6 ? `[${host}]` : host
  try {
    return `${new URL(`http://${authority}`).hostname}\0${port}`
  } catch {
    return ''
  }
}

const resolveAddresses = hostname =>
  new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true }, (error, records) => {
      if (error) reject(error)
      else resolve(records.map(record => String(record.address).toLowerCase()))
    })
  })

/* The isolate can read its own heap, so the signing key stays on the host.
   The child receives only the public half, which can check a dial and cannot approve one. */
const createKeys = () => {
  const { generateKeyPairSync } = require('node:crypto')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'pem' }) }
}

function dialPayload (address, port, allow) {
  return `${address}\0${port ?? ''}\0${allow === true}`
}

const signDecision = (privateKey, address, port, allow) => {
  const { sign } = require('node:crypto')
  const value = allow === true
  return {
    allow: value,
    sig: sign(null, Buffer.from(dialPayload(address, port, value)), privateKey).toString('base64')
  }
}

const signedAnswer = (privateKey, ssrf) => (address, port) => {
  let allowed = false
  try {
    allowed = ssrf(address, port) === true
  } catch {}
  return signDecision(privateKey, address, port, allowed)
}

/* install and what it is given are copied in as source. The child cannot require this file. */
const install = ({ method, publicKey, hosts, denied, encode, handles }) => {
  const net = require('node:net')
  const dns = require('node:dns')
  const { verify } = require('node:crypto')
  const isIP = net.isIP
  const dnsLookup = dns.lookup
  const ParseURL = globalThis.URL
  const apply = Reflect.apply
  const { isInteger } = Number
  const hostnameOf = Object.getOwnPropertyDescriptor(ParseURL.prototype, 'hostname').get
  const encoder = new TextEncoder()
  const encodeText = encoder.encode
  const bytesOf = text => apply(encodeText, encoder, [text])
  /* Node reads options such as `padding` off the key it is given. Without a
     prototype, code that defines one on Object.prototype never sees the key. */
  const key = { __proto__: null, key: bytesOf(publicKey), format: 'pem' }
  const request = process.send.bind(process)
  const pending = { __proto__: null }
  let id = 0

  const verified = (address, port, allow, signature) => {
    if (typeof signature !== 'string' || signature.length === 0) return false
    try {
      return verify(
        null,
        bytesOf(encode(address, port, allow)),
        key,
        Buffer.from(signature, 'base64')
      )
    } catch {
      return false
    }
  }

  const settle = (waiting, allow) => {
    delete pending[waiting.id]
    waiting.done(allow, waiting.address, waiting.port)
  }

  process.on('message', reply => {
    if (!reply) return
    const { id, failed, value } = reply
    const waiting = pending[id]
    if (!waiting) return
    if (failed === true) return settle(waiting, false)
    if (value === null || typeof value !== 'object') return
    const { allow, sig } = value
    if (!verified(waiting.address, waiting.port, allow === true, sig)) return
    settle(waiting, allow === true)
  })

  const portOf = port => {
    if (port == null || port === '') return null
    if (typeof port === 'number' && isInteger(port) && port >= 0 && port <= 65535) {
      return port
    }
    if (typeof port === 'string' && port.trim() !== '') {
      const value = +port
      if (value === value >>> 0 && value <= 65535) return value
    }
    return typeof port === 'number' ? port : `${port}`
  }

  const check = (address, port, hostname, done) => {
    /* Read once, so what is asked, verified and recorded is one value. */
    const waiting = { id: --id, address: `${address}`, port: portOf(port), done }
    pending[waiting.id] = waiting
    const refuse = error => {
      if (error) settle(waiting, false)
    }
    try {
      request(
        { id: waiting.id, method, args: [waiting.address, waiting.port, hostname ?? null] },
        refuse
      )
    } catch (error) {
      refuse(error)
    }
  }

  const dialKey = (host, port) => {
    const parsed = portOf(port)
    if (parsed == null || typeof host !== 'string' || host.length === 0) return ''
    const authority = isIP(host) === 6 ? `[${host}]` : host
    try {
      return `${apply(hostnameOf, new ParseURL(`http://${authority}`), [])}\0${parsed}`
    } catch {
      return ''
    }
  }

  const allowed = { __proto__: null }
  for (const entry of Array.isArray(hosts) ? hosts : []) {
    allowed[dialKey(entry.host, entry.port)] = true
  }
  const limited = Array.isArray(hosts)

  const refused = (host, code = 'ERESERVEDADDRESSRANGE') =>
    Object.assign(
      new Error(
        code === 'ERESERVEDADDRESSRANGE'
          ? `The url \`${host}\` is not resolving to unicast IP address`
          : `The url \`${host}\` is a cross-origin request`
      ),
      { code }
    )

  const describe = args => {
    const head = args[0]
    const options = Array.isArray(head)
      ? head[0]
      : head !== null && typeof head === 'object'
        ? head
        : null
    let host
    let port
    let path
    if (options) {
      host = options.host
      port = options.port
      path = options.path
    } else if (typeof head === 'string') {
      path = head
    } else {
      port = head
      host = typeof args[1] === 'string' ? args[1] : undefined
    }
    if (typeof host === 'string' && host.startsWith('[') && host.endsWith(']')) {
      host = host.slice(1, -1)
    }
    return { options, host, port, path }
  }

  const isListed = (host, port) => !limited || allowed[dialKey(host, port)] === true
  const decisions = handles.createDecisions({ ask: check, denied, isIP, isListed })
  const ask = (address, port, hostname) =>
    new Promise(resolve => decisions.askAndRecord(address, port, hostname, resolve))

  const orig = net.Socket.prototype.connect
  function connect (...args) {
    const described = describe(args)
    const host = described.host ?? 'localhost'
    const { options, port, path } = described
    const deny = () => {
      process.nextTick(() => {
        if (!this.destroyed) this.destroy(refused(path || host || ''))
      })
      return this
    }
    const fail = () => {
      if (!this.destroyed) this.destroy(refused(host))
    }
    const block = () => {
      this.connecting = true
      const stop = () => {
        if (!this.destroyed) this.destroy(refused(host, 'EOUTGOINGREQUEST'))
      }
      ask(denied, 0).then(stop, stop)
      return this
    }

    if (path) return deny()

    if (!isListed(host, port)) return block()

    // The options object stays with the caller. A getter, or a write after
    // connect() returns, can point it at another address once the check has
    // passed. Dial a copy that keeps the host and port that were checked.
    const proceed = extra => {
      const approved = { ...options, host, port, ...extra }
      delete approved.path
      const head = args[0]
      let cb
      if (Array.isArray(head)) cb = typeof head[1] === 'function' ? head[1] : undefined
      else if (typeof args[1] === 'function') cb = args[1]
      else if (typeof args[2] === 'function') cb = args[2]
      return orig.apply(this, [approved, cb])
    }

    if (isIP(host)) {
      // The caller can write as soon as connect() returns. Buffer that write
      // until the host answers, the way a DNS lookup already does.
      this.connecting = true
      ask(host, port, host).then(answer => {
        if (answer !== true || this.destroyed) return fail()
        this.connecting = false
        proceed()
      }, fail)
      return this
    }

    const previous = (options && options.lookup) || dnsLookup
    const lookup = (hostname, lookupOptions, callback) => {
      previous(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
        if (error) return callback(error)
        const list = Array.isArray(addresses) ? addresses : [{ address: addresses }]
        if (list.length === 0) return callback(refused(hostname))
        Promise.all(list.map(entry => ask(entry.address, port, hostname)))
          .then(answers => {
            if (answers.some(answer => answer !== true)) return callback(refused(hostname))
            if (lookupOptions && lookupOptions.all) return callback(null, list)
            callback(null, list[0].address, list[0].family)
          })
          .catch(() => callback(refused(hostname)))
      })
    }

    return proceed({ lookup })
  }

  const replace = handles.createReplace()
  handles.guardStreams({ decisions, replace })
  handles.guardDatagrams({ decisions, refused, replace })
  handles.guardResolvers({ decisions, isIP, replace })

  Object.defineProperty(net.Socket.prototype, 'connect', {
    configurable: false,
    enumerable: true,
    value: connect,
    writable: false
  })
}

const HANDLES_SOURCE = `{${Object.entries({
  createDecisions,
  createReplace,
  guardDatagrams,
  guardResolvers,
  guardStreams
})
  .map(([name, fn]) => `${name}:${fn}`)
  .join(',')}}`

/* Strict, so a stack trace cannot hand the code a function from in here. */
const preludeFor = (publicKey, hosts) => {
  const values = [METHOD, publicKey, hosts ?? null, HOST_DENIED].map(value => JSON.stringify(value))
  return `;(() => {'use strict';(${install})({method:${values[0]},publicKey:${values[1]},hosts:${values[2]},denied:${values[3]},encode:${dialPayload},handles:${HANDLES_SOURCE}})})();\n`
}

const assertCanCheck = (ssrf, { permissions = [], hostMethods } = {}) => {
  if (ssrf !== undefined && typeof ssrf !== 'function') {
    throw new TypeError('Expected `ssrf` to be a function')
  }
  if (typeof ssrf === 'function' && ssrf.constructor?.name === 'AsyncFunction') {
    throw new TypeError('Expected `ssrf` to return a boolean')
  }
  if (typeof ssrf !== 'function') return
  if (permissions.some(permission => NESTED.has(permission))) {
    throw new TypeError(
      'Expected `ssrf` not to be combined with worker or child-process permissions'
    )
  }
  if (hostMethods?.includes(METHOD)) {
    throw new TypeError(`Expected \`host\` not to expose \`${METHOD}\``)
  }
}

const start = (ssrf, hosts) => {
  const { privateKey, publicKey } = createKeys()
  const decide = signedAnswer(privateKey, ssrf)
  const allowed =
    hosts == null
      ? null
      : new Set(hosts.map(entry => hostKey(entry.host, String(Number(entry.port)))))
  let seen = false
  const answer = async (address, port, hostname) => {
    if (address === HOST_DENIED) {
      seen = true
      return signDecision(privateKey, address, port, false)
    }
    if (allowed) {
      const named =
        typeof hostname === 'string' && !net.isIP(hostname) && allowed.has(hostKey(hostname, port))
      if (named) {
        let records
        try {
          records = await resolveAddresses(hostname)
        } catch {
          return signDecision(privateKey, address, port, false)
        }
        if (!records.includes(String(address).toLowerCase())) {
          return signDecision(privateKey, address, port, false)
        }
      } else if (!allowed.has(hostKey(String(address), port))) {
        seen = true
        return signDecision(privateKey, address, port, false)
      }
    }
    return decide(address, port)
  }
  return { prelude: preludeFor(publicKey, hosts), answer, blocked: () => seen }
}

module.exports = { METHOD, assertCanCheck, start }
