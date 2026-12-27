'use strict'

/* These functions are copied into the child as source, so each one can only
   use what it is given.

   Code in the child can replace any built-in and watch any promise or tick, so
   these keep the built-ins they need, and no callback they hand out approves
   anything: each one reads the decision again. The decision is enforced on the
   native handles, where every connection, datagram and query ends. */

const createDecisions = ({ ask, denied, isIP, isListed }) => {
  const nextTick = process.nextTick
  const MAX_PORT = 65535
  const decisions = { __proto__: null }
  const approvedPeers = { __proto__: null }

  const createLatch = () => ({ settled: false, refusal: undefined, first: null, last: null })

  const settle = (latch, refusal) => {
    latch.settled = true
    latch.refusal = refusal
    for (let waiter = latch.first; waiter !== null; waiter = waiter.next) nextTick(waiter.run)
    latch.first = latch.last = null
  }

  const whenSettled = (latch, run) => {
    if (latch.settled) return nextTick(run)
    const waiter = { run, next: null }
    if (latch.last === null) latch.first = waiter
    else latch.last.next = waiter
    latch.last = waiter
  }

  const askAndRecord = (address, port, hostname, done) => {
    ask(address, port, hostname, (allow, askedAddress, askedPort) => {
      if (allow === true) {
        const peer = `${askedAddress}\0${askedPort}`
        approvedPeers[peer] = approvedPeers[`${peer}\0${hostname}`] = true
      }
      done(allow)
    })
  }

  const isApproved = (address, port) => approvedPeers[`${address}\0${port}`] === true

  const isReachableAs = (address, port, hostname) =>
    approvedPeers[`${address}\0${port}\0${hostname}`] === true

  /* A refusal is forgotten once its callers have it, so the next one asks again. */
  const decide = (address, port, hostname) => {
    const key = `${address}\0${port}\0${hostname}`
    if (decisions[key]) return decisions[key]
    const decision = (decisions[key] = createLatch())
    const refuse = code => {
      delete decisions[key]
      settle(decision, code)
    }
    if (!isListed(hostname, port)) {
      ask(denied, 0, hostname, () => refuse('EOUTGOINGREQUEST'))
    } else {
      askAndRecord(address, port, hostname, allow => {
        if (allow === true) return settle(decision)
        refuse('ERESERVEDADDRESSRANGE')
      })
    }
    return decision
  }

  const isPeer = (address, port) => isIP(address) !== 0 && port <= MAX_PORT

  return {
    askAndRecord,
    createLatch,
    decide,
    isApproved,
    isListed,
    isPeer,
    isReachableAs,
    settle,
    whenSettled
  }
}

const createReplace = () => {
  const { defineProperty } = Object
  const apply = Reflect.apply

  /* Node assigns `send6` over `send` on an IPv6 handle, which a read-only
     property on the prototype would refuse. */
  return (proto, name, guard) => {
    const native = proto[name]
    const guarded = guard((handle, args) => apply(native, handle, args))
    defineProperty(proto, name, {
      __proto__: null,
      configurable: false,
      enumerable: true,
      get: () => guarded,
      set (value) {
        defineProperty(this, name, {
          __proto__: null,
          configurable: true,
          enumerable: true,
          writable: true,
          value
        })
      }
    })
  }
}

const guardStreams = ({ decisions, replace }) => {
  const { isApproved } = decisions
  const { Socket } = require('node:net')
  const { EACCES } = require('node:os').constants.errno
  const { getPrototypeOf } = Object

  const protoOfDial = options => {
    const sample = new Socket()
    sample.on('error', () => {})
    sample.connect(options)
    const handle = sample._handle
    sample.destroy()
    return handle && getPrototypeOf(handle)
  }

  const guardConnect = native =>
    function (req, rawAddress, rawPort) {
      const address = `${rawAddress}`
      const port = rawPort >>> 0
      return isApproved(address, port) ? native(this, [req, address, port]) : -EACCES
    }

  /* The lookup never answers, so this creates a TCP handle and dials nothing. */
  const tcp = protoOfDial({ host: 'sample.invalid', port: 1, lookup: () => {} })
  for (const name of ['connect', 'connect6']) replace(tcp, name, guardConnect)

  /* Without the net permission there is no handle left, and no way to dial one. */
  const pipe = protoOfDial({ path: '/nonexistent/sample' })
  if (pipe) replace(pipe, 'connect', () => () => -EACCES)
}

const guardDatagrams = ({ decisions, refused, replace }) => {
  const { createLatch, decide, isApproved, isListed, isPeer, isReachableAs, settle, whenSettled } =
    decisions
  const { Socket, createSocket } = require('node:dgram')
  const { EACCES, ECANCELED, EINVAL } = require('node:os').constants.errno
  const { defineProperty, getOwnPropertySymbols, getPrototypeOf, setPrototypeOf } = Object
  const apply = Reflect.apply
  const ADDRESSED_SEND_ARGS = 6
  const toNumber = Number
  const { get, set } = WeakMap.prototype
  const BIND_STATE_UNBOUND = 0

  const symbolOf = (object, name) =>
    getOwnPropertySymbols(object).find(symbol => symbol.description === name)

  const sample = createSocket('udp4')
  const STATE = symbolOf(sample, 'state symbol')
  const sampleHandle = sample[STATE].handle
  const OWNER = symbolOf(sampleHandle, 'owner_symbol')
  const proto = getPrototypeOf(sampleHandle)
  sample.close()

  const fail = (handle, req, error) => {
    if (typeof req.callback === 'function') return req.callback(error)
    const socket = handle[OWNER]
    if (socket && socket.listenerCount('error') > 0) socket.emit('error', error)
  }

  const unsent = new WeakMap()
  const unsentOf = handle => apply(get, unsent, [handle])

  const hold = handle => {
    const held = unsentOf(handle) || { count: 0, latch: createLatch() }
    held.count++
    apply(set, unsent, [handle, held])
    return () => {
      if (--held.count > 0) return
      apply(set, unsent, [handle, undefined])
      settle(held.latch)
    }
  }

  /* A connected handle refuses a send that names its address. */
  const afterSends = (handle, run) => {
    const held = unsentOf(handle)
    if (held) whenSettled(held.latch, run)
    else run()
  }

  const guardSend = native =>
    function (...args) {
      if (args.length !== ADDRESSED_SEND_ARGS) return native(this, args)

      const { 0: req, 1: buffers, 2: count, 3: rawPort, 4: rawAddress, 5: hasCallback } = args
      const address = `${rawAddress}`
      const port = rawPort >>> 0
      if (!isPeer(address, port)) return -EINVAL

      const list = setPrototypeOf([], null)
      for (let index = 0; index < count; index++) list[index] = buffers[index]

      const send = () => native(this, [req, list, count, port, address, hasCallback])
      const name = req.address || address
      if (isReachableAs(address, port, name)) return send()

      const decision = decide(address, port, name)
      const release = hold(this)
      whenSettled(decision, () => {
        release()
        if (!isReachableAs(address, port, name)) {
          return fail(this, req, refused(name, decision.refusal))
        }
        const status = this.fd < 0 ? -ECANCELED : send()
        if (status === 0 || typeof req.oncomplete !== 'function') return
        if (status > 0) req.oncomplete(0, status - 1)
        else req.oncomplete(status)
      })
      return 0
    }

  const guardConnect = native =>
    function (rawAddress, rawPort) {
      const address = `${rawAddress}`
      const port = rawPort >>> 0
      if (!isPeer(address, port)) return -EINVAL
      return isApproved(address, port) ? native(this, [address, port]) : -EACCES
    }

  for (const name of ['send', 'send6']) replace(proto, name, guardSend)
  for (const name of ['connect', 'connect6']) replace(proto, name, guardConnect)
  for (const name of ['addMembership', 'addSourceSpecificMembership']) {
    replace(proto, name, () => () => -EACCES)
  }

  /* The native connect answers at once, so the host is asked before it, while
     the name is being resolved. This only asks: the native guard decides. */
  const connect = Socket.prototype.connect
  const connectAfterAsking = function (...args) {
    const handle = this[STATE] && this[STATE].handle
    if (!handle) return apply(connect, this, args)

    const port = toNumber(args[0])
    let lookedUp = false
    const askDuring = (run, ownLookups = 0) => {
      const { lookup } = handle
      handle.lookup = (name, done) => {
        if (ownLookups-- > 0) return lookup(name, done)
        lookedUp = true
        lookup(name, (error, address) => {
          if (error || !isPeer(address, port)) return done(error, address)
          const decision = decide(address, port, name || address)
          whenSettled(decision, () => {
            const { refusal } = decision
            const error = refusal ? refused(name || address, refusal) : null
            afterSends(handle, () => done(error, address))
          })
        })
      }
      try {
        return run()
      } finally {
        handle.lookup = lookup
      }
    }

    /* An unbound socket looks up its own address first. Unless that answers at
       once, the connect is queued until it has. */
    const ownLookups = this[STATE].bindState === BIND_STATE_UNBOUND ? 1 : 0
    const result = askDuring(() => apply(connect, this, args), ownLookups)
    if (!lookedUp) {
      const { queue } = this[STATE]
      const last = queue.length - 1
      const queued = queue[last]
      queue[last] = () => askDuring(queued)
    }
    return result
  }

  /* `connectSync` takes an address as it is, so `hosts` has to list that
     address. The native guard cannot tell it from a resolved name. */
  const { connectSync } = Socket.prototype
  if (connectSync) {
    defineProperty(Socket.prototype, 'connectSync', {
      __proto__: null,
      configurable: false,
      enumerable: true,
      value (port, address) {
        const peer = address || (this.type === 'udp4' ? '127.0.0.1' : '::1')
        if (!isListed(peer, toNumber(port))) {
          decide(peer, toNumber(port), peer)
          throw refused(peer, 'EOUTGOINGREQUEST')
        }
        return apply(connectSync, this, [port, address])
      },
      writable: false
    })
  }

  defineProperty(Socket.prototype, 'connect', {
    __proto__: null,
    configurable: false,
    enumerable: true,
    value: connectAfterAsking,
    writable: false
  })
}

const guardResolvers = ({ decisions, isIP, replace }) => {
  const { createLatch, decide, isPeer, settle, whenSettled } = decisions
  const { Resolver } = require('node:dns')
  const { EINVAL } = require('node:os').constants.errno
  const { getOwnPropertyNames, getPrototypeOf, setPrototypeOf } = Object
  const apply = Reflect.apply
  const { get, set } = WeakMap.prototype
  const CANCELLED = 'ECANCELLED'
  /* What c-ares answers to new servers while queries are pending. */
  const SERVERS_BUSY = -1000
  const DNS_PORT = 53

  const gates = new WeakMap()
  const gateOf = channel => apply(get, gates, [channel])
  const setGate = (channel, gate) => apply(set, gates, [channel, gate])

  const sampleHandle = new Resolver()._handle
  const proto = getPrototypeOf(sampleHandle)
  const systemServers = { __proto__: null }
  for (const [address, port] of sampleHandle.getServers() || []) {
    systemServers[`${address}\0${port}`] = true
  }

  const copyServers = servers => {
    const copy = setPrototypeOf([], null)
    for (let index = 0; index < servers.length; index++) {
      const { 1: rawAddress, 2: rawPort } = servers[index]
      const address = `${rawAddress}`
      const port = rawPort >>> 0 || DNS_PORT
      if (!isPeer(address, port)) return
      copy[index] = [isIP(address), address, port]
    }
    return copy
  }

  const askForServers = servers => {
    let checks = null
    for (let index = 0; index < servers.length; index++) {
      const { 1: address, 2: port } = servers[index]
      if (systemServers[`${address}\0${port}`]) continue
      checks = { decision: decide(address, port, address), next: checks }
    }
    return checks
  }

  /* `undefined` while the host has not answered for every server. */
  const answerOf = checks => {
    let refusal = null
    for (let check = checks; check !== null; check = check.next) {
      if (!check.decision.settled) return
      refusal = check.decision.refusal || refusal
    }
    return { refusal }
  }

  const createBatch = () => ({ waiting: 0, cancelled: false })

  /* The gate stands until the last query it holds is sent. */
  const release = (channel, gate) => {
    if (gateOf(channel) === gate && gate.batch.waiting === 0) setGate(channel, undefined)
  }

  const guardSetServers = native =>
    function (requested) {
      const servers = copyServers(requested)
      if (!servers) return -EINVAL

      const current = gateOf(this)
      if (current && current.batch.waiting > 0) return SERVERS_BUSY

      const checks = askForServers(servers)
      if (checks === null) {
        setGate(this, undefined)
        return native(this, [servers])
      }

      /* Until the host answers, the channel holds no server a query could reach. */
      const busy = native(this, [setPrototypeOf([], null)])
      if (busy !== 0) return busy

      const gate = { servers, latch: createLatch(), batch: createBatch() }
      const { latch } = gate
      setGate(this, gate)
      const open = () => {
        const answer = answerOf(checks)
        if (!answer) return
        if (answer.refusal) return settle(latch, answer.refusal)
        if (gateOf(this) === gate) native(this, [servers])
        settle(latch)
        release(this, gate)
      }
      for (let check = checks; check !== null; check = check.next) {
        whenSettled(check.decision, open)
      }
      return 0
    }

  const guardGetServers = native =>
    function () {
      const gate = gateOf(this)
      if (!gate) return native(this, [])
      const servers = []
      for (let index = 0; index < gate.servers.length; index++) {
        const { 1: address, 2: port } = gate.servers[index]
        servers[index] = [address, port]
      }
      return servers
    }

  const guardQuery = native =>
    function (...args) {
      const gate = gateOf(this)
      if (!gate) return native(this, args)
      const { latch, batch } = gate
      batch.waiting++
      whenSettled(latch, () => {
        batch.waiting--
        const failure = batch.cancelled ? CANCELLED : latch.refusal || native(this, args)
        if (!latch.refusal) release(this, gate)
        if (failure) args[0].oncomplete(failure)
      })
      return 0
    }

  const guardCancel = native =>
    function () {
      const gate = gateOf(this)
      if (gate) {
        gate.batch.cancelled = true
        gate.batch = createBatch()
      }
      return native(this, [])
    }

  replace(proto, 'setServers', guardSetServers)
  replace(proto, 'getServers', guardGetServers)
  replace(proto, 'cancel', guardCancel)
  for (const name of getOwnPropertyNames(proto)) {
    if (name.startsWith('query') || name === 'getHostByAddr') replace(proto, name, guardQuery)
  }
}

module.exports = {
  createDecisions,
  createReplace,
  guardDatagrams,
  guardResolvers,
  guardStreams
}
