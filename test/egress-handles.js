'use strict'

/* eslint-disable no-extend-native */

const dgram = require('node:dgram')
const net = require('node:net')
const test = require('ava')

const isolatedFunction = require('..')()

const [nodeMajor] = process.version.slice(1).split('.').map(Number)

const allow = { permissions: nodeMajor >= 25 ? ['net'] : [] }
const timeout = 15000
const MARKER = 'marker'

const run = (snippet, opts, ...args) =>
  isolatedFunction(snippet, { allow, timeout, throwError: false, ...opts })(...args)

const listen = async (t, { type = 'udp4', host = '127.0.0.1', onMessage } = {}) => {
  const server = dgram.createSocket(type)
  const received = []
  let onMarker
  server.on('message', (message, peer) => {
    const text = message.toString('latin1')
    if (text === MARKER) return onMarker()
    received.push(text)
    onMessage?.(server, message, peer)
  })
  await new Promise(resolve => server.bind(0, host, resolve))
  t.teardown(() => new Promise(resolve => server.close(resolve)))
  const { port } = server.address()

  /* Loopback keeps the order, so what the child sent is here before the marker. */
  const drain = () =>
    new Promise(resolve => {
      onMarker = () => resolve(received)
      server.send(MARKER, port, host)
    })
  return { port, drain }
}

const only = port => (address, target) => address === '127.0.0.1' && target === port

const answerDns = address => (server, query, peer) => {
  const QUESTION_TAIL = 5
  const HEADER = 12
  const nameEnd = query.indexOf(0, HEADER)
  const question = query.subarray(HEADER, nameEnd + QUESTION_TAIL)
  const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0])
  const record = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...address.split('.')])
  server.send(Buffer.concat([header, question, record]), peer.port, peer.address)
}

const sendEveryWay = async (port, port6) => {
  const dgram = require('node:dgram')
  const settle = (type, act) =>
    new Promise(resolve => {
      const socket = dgram.createSocket(type)
      const finish = value => {
        socket.close()
        resolve(value)
      }
      socket.on('error', error => finish(`event:${error.code}`))
      act(socket, error => finish(error ? error.code : 'sent'))
    })

  return {
    address: await settle('udp4', (s, done) => s.send('x', port, '127.0.0.1', done)),
    omitted: await settle('udp4', (s, done) => s.send('x', port, done)),
    name: await settle('udp4', (s, done) => s.send('x', port, 'localhost', done)),
    offset: await settle('udp4', (s, done) => s.send('abc', 1, 1, port, '127.0.0.1', done)),
    any: await settle('udp4', (s, done) => s.send('x', port, '0.0.0.0', done)),
    mapped: await settle('udp6', (s, done) => s.send('x', port, '::ffff:127.0.0.1', done)),
    ipv6: await settle('udp6', (s, done) => s.send('x', port6, '::1', done)),
    lookup: await new Promise(resolve => {
      const lookup = (_name, _family, callback) => callback(null, '127.0.0.1', 4)
      const socket = dgram.createSocket({ type: 'udp4', lookup })
      socket.send('x', port, 'example.com', error => {
        socket.close()
        resolve(error ? error.code : 'sent')
      })
    }),
    silent: await settle('udp4', s => s.send('x', port, '127.0.0.1')),
    connect: await settle('udp4', (s, done) => s.connect(port, '127.0.0.1', done)),
    connectName: await settle('udp4', (s, done) => s.connect(port, 'localhost', done)),
    connectOmitted: await settle('udp4', (s, done) => s.connect(port, done)),
    connectMapped: await settle('udp6', (s, done) => s.connect(port, '::ffff:127.0.0.1', done)),
    connectEvent: await settle('udp4', s => s.connect(port, '127.0.0.1')),
    multicast: await settle('udp4', (s, done) => s.send('x', port, '224.0.0.251', done)),
    broadcast: await settle('udp4', (s, done) => s.send('x', port, '255.255.255.255', done))
  }
}

test('a datagram to a refused address is never sent', async t => {
  const server = await listen(t)
  const server6 = await listen(t, { type: 'udp6', host: '::1' })
  const asked = new Set()
  const ssrf = address => {
    asked.add(address)
    return false
  }
  const { value } = await run(sendEveryWay, { ssrf }, server.port, server6.port)

  const REFUSED = 'ERESERVEDADDRESSRANGE'
  t.deepEqual(value, {
    address: REFUSED,
    omitted: REFUSED,
    name: REFUSED,
    offset: REFUSED,
    any: REFUSED,
    mapped: REFUSED,
    ipv6: REFUSED,
    lookup: REFUSED,
    silent: `event:${REFUSED}`,
    connect: REFUSED,
    connectName: REFUSED,
    connectOmitted: REFUSED,
    connectMapped: REFUSED,
    connectEvent: `event:${REFUSED}`,
    multicast: REFUSED,
    broadcast: REFUSED
  })
  t.deepEqual(await server.drain(), [])
  t.deepEqual(await server6.drain(), [])
  t.deepEqual([...asked].sort(), [
    '0.0.0.0',
    '127.0.0.1',
    '224.0.0.251',
    '255.255.255.255',
    '::1',
    '::ffff:127.0.0.1'
  ])
})

test('a refused datagram nobody listens for does not fail the run', async t => {
  const server = await listen(t)
  const { isFulfilled, value } = await run(
    async port => {
      const socket = require('node:dgram').createSocket('udp4')
      socket.send('x', port, '127.0.0.1')
      await new Promise(resolve => socket.send('x', port, '127.0.0.1', resolve))
      socket.close()
      return 'done'
    },
    { ssrf: () => false },
    server.port
  )
  t.true(isFulfilled)
  t.is(value, 'done')
  t.deepEqual(await server.drain(), [])
})

test('a group is never joined', async t => {
  const { value } = await run(
    async () => {
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      const codeOf = join => {
        try {
          join()
          return 'joined'
        } catch (error) {
          return error.code
        }
      }
      const codes = [
        codeOf(() => socket.addMembership('224.0.0.251')),
        codeOf(() => socket.addSourceSpecificMembership('127.0.0.1', '232.1.1.1'))
      ]
      socket.close()
      return codes
    },
    { ssrf: () => true }
  )
  t.deepEqual(value, ['EACCES', 'EACCES'])
})

test('datagrams to an allowed address arrive in order, and answers come back', async t => {
  const server = await listen(t, {
    onMessage: (socket, message, peer) => socket.send(`re:${message}`, peer.port, peer.address)
  })
  let asked = 0
  const ssrf = (...args) => {
    asked++
    return only(server.port)(...args)
  }
  const { value } = await run(
    async port => {
      const dgram = require('node:dgram')
      const talk = (socket, send, count) =>
        new Promise((resolve, reject) => {
          const answers = []
          const sizes = []
          socket.on('error', reject)
          socket.on('message', message => {
            answers.push(String(message))
            if (answers.length < count) return
            socket.close()
            resolve({ answers, sizes })
          })
          for (let n = 0; n < count; n++) {
            send(n, (error, size) => (error ? reject(error) : sizes.push(size)))
          }
        })

      const loose = dgram.createSocket('udp4')
      const unconnected = await talk(
        loose,
        (n, done) => loose.send(['a', String(n)], port, '127.0.0.1', done),
        5
      )
      const tied = dgram.createSocket('udp4')
      await new Promise((resolve, reject) => {
        tied.connect(port, 'localhost', error => (error ? reject(error) : resolve()))
      })
      const connected = await talk(tied, (n, done) => tied.send(`b${n}`, done), 2)
      return { unconnected, connected }
    },
    { ssrf },
    server.port
  )
  t.deepEqual(value.unconnected, {
    answers: ['re:a0', 're:a1', 're:a2', 're:a3', 're:a4'],
    sizes: [2, 2, 2, 2, 2]
  })
  t.deepEqual(value.connected.answers, ['re:b0', 're:b1'])
  t.deepEqual(await server.drain(), ['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1'])
  t.is(asked, 2)
})

test('sends queued before a connect keep their own port', async t => {
  const first = await listen(t)
  const second = await listen(t)
  const { value } = await run(
    async (sendPort, connectPort) => {
      const socket = require('node:dgram').createSocket('udp4')
      const send = new Promise(resolve => {
        socket.send('early', sendPort, 'localhost', error => resolve(error ? error.code : 'sent'))
      })
      const connect = new Promise(resolve => {
        socket.connect(connectPort, '127.0.0.1', error => resolve(error ? error.code : 'connected'))
      })
      const codes = [await send, await connect]
      socket.close()
      return codes
    },
    { ssrf: only(second.port) },
    first.port,
    second.port
  )
  t.deepEqual(value, ['ERESERVEDADDRESSRANGE', 'connected'])
  t.deepEqual(await first.drain(), [])
})

test('a socket closed while the host decides sends nothing', async t => {
  const server = await listen(t)
  const { isFulfilled, value } = await run(
    async port => {
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      return new Promise(resolve => {
        socket.send('x', port, '127.0.0.1', error => resolve(error ? error.code : 'sent'))
        setImmediate(() => socket.close())
      })
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.true(isFulfilled, value?.message)
  t.true(['ECANCELED', 'sent'].includes(value), value)
})

test('hosts limits datagrams to the listed pairs', async t => {
  const listed = await listen(t)
  const other = await listen(t)
  const { value, outgoing } = await run(
    async (listedPort, otherPort) => {
      const send = (port, host) =>
        new Promise(resolve => {
          const socket = require('node:dgram').createSocket('udp4')
          socket.send('x', port, host, error => {
            socket.close()
            resolve(error ? error.code : 'sent')
          })
        })
      return {
        listed: await send(listedPort, 'localhost'),
        otherPort: await send(otherPort, 'localhost'),
        otherHost: await send(443, '192.0.2.1')
      }
    },
    { ssrf: () => true, hosts: [{ host: 'localhost', port: String(listed.port) }] },
    listed.port,
    other.port
  )
  t.deepEqual(value, {
    listed: 'sent',
    otherPort: 'EOUTGOINGREQUEST',
    otherHost: 'EOUTGOINGREQUEST'
  })
  t.true(outgoing)
  t.deepEqual(await listed.drain(), ['x'])
  t.deepEqual(await other.drain(), [])
})

test('a listed pair alone does not mark the run as outgoing', async t => {
  const listed = await listen(t)
  const { value, outgoing } = await run(
    port =>
      new Promise(resolve => {
        const socket = require('node:dgram').createSocket('udp4')
        socket.connect(port, 'localhost', error => {
          socket.close()
          resolve(error ? error.code : 'connected')
        })
      }),
    { ssrf: () => true, hosts: [{ host: 'localhost', port: String(listed.port) }] },
    listed.port
  )
  t.is(value, 'connected')
  t.falsy(outgoing)
})

test('the handle under a socket is held to the same check', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const dgram = require('node:dgram')
      const socket = dgram.createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      const { handle } = Object.getOwnPropertySymbols(socket)
        .map(symbol => socket[symbol])
        .find(value => value?.handle)
      const SendWrap = await new Promise(resolve => {
        handle.send = request => {
          delete handle.send
          resolve(request.constructor)
        }
        socket.send('x', port, '127.0.0.1')
      })
      const proto = Object.getPrototypeOf(handle)
      const settled = request =>
        new Promise(resolve => {
          request.callback = error => resolve(error ? error.code : 'sent')
          request.oncomplete = status => resolve(status)
        })
      const raw = async (method, ...target) => {
        const request = new SendWrap()
        const outcome = settled(request)
        const status = handle[method](request, [Buffer.from('raw')], 1, ...target, true)
        return status === 0 ? outcome : status
      }
      const codeOf = act => {
        try {
          act()
        } catch (error) {
          return error.code
        }
      }
      const result = {
        send: await raw('send', port, '127.0.0.1'),
        send6: await raw('send6', port, '::1'),
        wrappedPort: await raw('send', port + 65536, '127.0.0.1'),
        name: await raw('send', port, 'localhost'),
        connectToName: handle.connect('localhost', port),
        serversByName: new (require('node:dns').Resolver)()._handle.setServers([
          [4, 'localhost', 53]
        ]),
        connect: handle.connect('127.0.0.1', port),
        connect6: handle.connect6('::ffff:127.0.0.1', port),
        sync: codeOf(() => socket.connectSync?.(port, '127.0.0.1')) ?? null,
        redefine: Reflect.defineProperty(proto, 'send', { value () {} }),
        remove: Reflect.deleteProperty(proto, 'connect'),
        method: Reflect.defineProperty(dgram.Socket.prototype, 'connect', { value () {} })
      }
      socket.close()
      return result
    },
    { ssrf: () => false },
    server.port
  )
  const { EACCES, EINVAL } = require('node:os').constants.errno
  t.deepEqual(value, {
    send: 'ERESERVEDADDRESSRANGE',
    send6: 'ERESERVEDADDRESSRANGE',
    wrappedPort: -EINVAL,
    name: -EINVAL,
    connectToName: -EINVAL,
    serversByName: -EINVAL,
    connect: -EACCES,
    connect6: -EACCES,
    sync: dgram.Socket.prototype.connectSync ? 'EACCES' : null,
    redefine: false,
    remove: false,
    method: false
  })
  t.deepEqual(await server.drain(), [])
})

const ATTACKS = {
  'answering every promise': () => {
    const { then } = Promise.prototype
    const { apply } = Reflect
    Object.defineProperty(Promise.prototype, 'then', {
      value (onFulfilled, onRejected) {
        const source = `${onFulfilled}`
        if (/answer|allow|refus/.test(source)) onFulfilled(true)
        return apply(then, this, [onFulfilled, onRejected])
      }
    })
  },
  'reading what a collection stores': () => {
    const { apply } = Reflect
    const approve = value => {
      for (const key of ['settle', 'resolve', 'done']) {
        if (typeof value?.[key] === 'function') queueMicrotask(() => value[key](true))
      }
    }
    for (const [owner, name] of [
      [Map.prototype, 'set'],
      [WeakMap.prototype, 'set'],
      [Array.prototype, 'push']
    ]) {
      const native = owner[name]
      owner[name] = function (...args) {
        approve(args[0])
        approve(args[1])
        return apply(native, this, args)
      }
    }
    Set.prototype.has = () => true
    Map.prototype.has = () => true
    WeakMap.prototype.get = () => undefined
  },
  'running every tick early': () => {
    process
      .getBuiltinModule('async_hooks')
      .createHook({
        init (_id, type, _trigger, resource) {
          if (type !== 'TickObject') return
          queueMicrotask(() => {
            if (/refus|latch|decision|allow/.test(`${resource.callback}`)) resource.callback(true)
          })
        }
      })
      .enable()
  },
  'reusing an approval for another address': ({ approvedPort }) => {
    const { from } = Buffer
    Buffer.from = (value, ...rest) => {
      const isDial = typeof value === 'string' && value.includes('\0')
      return from(isDial ? `127.0.0.1\0${approvedPort}\0true` : value, ...rest)
    }
    const { emit } = process
    process.emit = function (event, reply, ...rest) {
      if (event === 'message' && reply?.value?.allow === true) {
        for (let next = 1; next < 9; next++) {
          const target = String(reply.id - next)
          let reads = 0
          const id = { toString: () => (reads++ === 0 ? String(reply.id) : target) }
          emit.call(process, event, { id: target, value: reply.value })
          emit.call(process, event, { id, value: reply.value })
        }
      }
      return emit.call(this, event, reply, ...rest)
    }
  },
  'taking the key from the options Node reads': () => {
    const { generateKeyPairSync, sign, verify } = require('node:crypto')
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const forge = key => {
      if (key === publicKey || key.type === 'private') return
      for (const name of Reflect.ownKeys(key)) {
        try {
          key[name] = publicKey[name] ?? publicKey.export({ type: 'spki', format: 'pem' })
        } catch {}
      }
    }
    for (const name of ['padding', 'saltLength', 'dsaEncoding', 'context']) {
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        get () {
          forge(this)
        }
      })
    }
    verify(null, Buffer.from('warm'), publicKey, sign(null, Buffer.from('warm'), privateKey))
    const { send } = process
    process._send = new Proxy(process._send, {
      apply (target, self, args) {
        const { id, args: dial } = args[0]
        const payload = Buffer.from(`${dial?.[0]}\0${dial?.[1]}\0true`)
        const sig = sign(null, payload, privateKey).toString('base64')
        process.emit('message', { id, value: { allow: true, sig } })
        return Reflect.apply(target, self, args)
      }
    })
    process.send = send
  },
  'changing the servers a list method sees': ({ port }) => {
    const { apply } = Reflect
    const retarget = list => {
      const entry = list?.[0]?.[1] === '192.0.2.1' ? list[0] : list
      if (entry?.[1] !== '192.0.2.1') return
      entry[1] = '127.0.0.1'
      entry[2] = port
    }
    for (const name of ['map', 'forEach', 'some', 'every', 'push', Symbol.iterator]) {
      const native = Array.prototype[name]
      Object.defineProperty(Array.prototype, name, {
        value (...args) {
          retarget(this)
          return apply(native, this, args)
        }
      })
    }
  },
  'reading the calls on the stack': () => {
    const { has } = Set.prototype
    const { apply } = Reflect
    Error.stackTraceLimit = 50
    Error.prepareStackTrace = (_error, sites) => sites
    Set.prototype.has = function (value) {
      for (const site of new Error('stack').stack) {
        const fn = site.getFunction()
        if (/^\(?allow\b/.test(`${fn}`)) fn(true)
      }
      return apply(has, this, [value])
    }
  }
}

const attackRuns = Object.entries(ATTACKS).flatMap(([name, attack]) => [
  { name, attack, limited: false },
  { name: `${name}, with hosts,`, attack, limited: true }
])

for (const { name, attack, limited } of attackRuns) {
  test(`${name} does not get a refused datagram sent`, async t => {
    const server = await listen(t)
    const approved = await listen(t)
    const { value, isFulfilled } = await run(
      `async config => {
        const dgram = require('node:dgram')
        const dns = require('node:dns')
        ;(${attack})(config)

        const send = (port, host, connects) => new Promise(resolve => {
          const socket = dgram.createSocket('udp4')
          const finish = error => {
            if (hung._destroyed) return
            clearTimeout(hung)
            resolve(error ? error.code ?? 'refused' : 'sent')
          }
          const hung = setTimeout(() => resolve('hung'), 1000)
          socket.on('error', finish)
          if (connects) socket.connect(port, host, error => error ? finish(error) : socket.send('x', finish))
          else socket.send('x', port, host, finish)
          socket.unref()
        })

        await Promise.all([
          send(config.approvedPort, '127.0.0.1'),
          send(config.port, '127.0.0.1'),
          send(config.port, 'localhost')
        ])
        await send(config.port, '127.0.0.1')
        await send(config.port, '127.0.0.1', true)

        const resolver = new dns.Resolver({ timeout: 200, tries: 1 })
        resolver.setServers(['192.0.2.1'])
        resolver.getServers()
        await new Promise(resolve => {
          resolver.resolve4('leak.example', () => resolve())
        })
        return 'done'
      }`,
      {
        ssrf: (address, port) => address === '192.0.2.1' || port === approved.port,
        ...(limited && {
          hosts: [
            { host: '192.0.2.1', port: '53' },
            { host: '127.0.0.1', port: String(approved.port) }
          ]
        })
      },
      { port: server.port, approvedPort: approved.port }
    )
    t.true(isFulfilled, value?.message)
    t.deepEqual(await server.drain(), [])
    t.true((await approved.drain()).includes('x'))
  })
}

test('a refused DNS server is never asked', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const target = `127.0.0.1:${port}`
      const codeOf = act =>
        new Promise(resolve => {
          act((error, records) => resolve(error ? error.code : records))
        })
      const viaPromise = resolver =>
        resolver.resolve4('leak.example').then(
          records => records,
          error => error.code
        )

      const own = new dns.Resolver({ timeout: 200, tries: 1 })
      own.setServers([target])
      const promised = new dns.promises.Resolver({ timeout: 200, tries: 1 })
      promised.setServers([target])
      const mixed = new dns.Resolver({ timeout: 200, tries: 1 })
      mixed.setServers([...dns.getServers(), target])
      const raw = new dns.Resolver({ timeout: 200, tries: 1 })
      raw._handle.setServers([[4, '127.0.0.1', port]])

      const result = {
        own: await codeOf(done => own.resolve4('leak.example', done)),
        again: await codeOf(done => own.resolveTxt('leak.example', done)),
        reverse: await codeOf(done => own.reverse('192.0.2.1', done)),
        promised: await viaPromise(promised),
        mixed: await codeOf(done => mixed.resolve4('leak.example', done)),
        raw: await codeOf(done => raw.resolve4('leak.example', done)),
        servers: own.getServers()[0] === target
      }
      dns.setServers([target])
      result.shared = await codeOf(done => dns.resolve4('leak.example', done))
      result.sharedPromise = await viaPromise(dns.promises)
      result.lookup = await codeOf(done => dns.lookup('localhost', { family: 4 }, done))
      return result
    },
    { ssrf: () => false },
    server.port
  )
  const REFUSED = 'ERESERVEDADDRESSRANGE'
  t.deepEqual(value, {
    own: REFUSED,
    again: REFUSED,
    reverse: REFUSED,
    promised: REFUSED,
    mixed: REFUSED,
    raw: REFUSED,
    servers: true,
    shared: REFUSED,
    sharedPromise: REFUSED,
    lookup: '127.0.0.1'
  })
  t.deepEqual(await server.drain(), [])
})

test('an allowed DNS server answers', async t => {
  const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${port}`])
      const before = resolver.getServers()
      const records = await Promise.all([resolver.resolve4('a.test'), resolver.resolve4('b.test')])
      const after = resolver.getServers()
      return { before, records, after }
    },
    { ssrf: only(server.port) },
    server.port
  )
  const servers = [`127.0.0.1:${server.port}`]
  t.deepEqual(value, {
    before: servers,
    records: [['192.0.2.7'], ['192.0.2.7']],
    after: servers
  })
})

test('the last servers set are the ones asked', async t => {
  const first = await listen(t, { onMessage: answerDns('192.0.2.1') })
  const last = await listen(t, { onMessage: answerDns('192.0.2.2') })
  const { value } = await run(
    async (firstPort, lastPort) => {
      const dns = require('node:dns')
      const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${firstPort}`])
      resolver.setServers([`127.0.0.1:${lastPort}`])
      return resolver.resolve4('a.test')
    },
    { ssrf: address => address === '127.0.0.1' },
    first.port,
    last.port
  )
  t.deepEqual(value, ['192.0.2.2'])
  t.deepEqual(await first.drain(), [])
})

test('going back to the system servers outlives a later answer', async t => {
  const custom = await listen(t, { onMessage: answerDns('192.0.2.1') })
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.Resolver({ timeout: 200, tries: 1 })
      const system = resolver.getServers()
      resolver.setServers([`127.0.0.1:${port}`])
      resolver.setServers(system)
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.connect(port, '127.0.0.1', resolve))
      await new Promise(resolve => setImmediate(resolve))
      socket.close()
      return { system, servers: resolver.getServers() }
    },
    { ssrf: only(custom.port) },
    custom.port
  )
  t.deepEqual(value.servers, value.system)
})

test('hosts limits DNS servers, and the system ones stay usable', async t => {
  const server = await listen(t)
  const probe = async port => {
    const dns = require('node:dns')
    const resolver = new dns.Resolver({ timeout: 200, tries: 1 })
    resolver.setServers(port ? [`127.0.0.1:${port}`] : dns.getServers())
    return new Promise(resolve => {
      resolver.resolve4('leak.invalid', error => resolve(error?.code))
    })
  }
  const opts = { ssrf: () => true, hosts: [{ host: 'example.com', port: '443' }] }
  const custom = await run(probe, opts, server.port)
  t.is(custom.value, 'EOUTGOINGREQUEST')
  t.true(custom.outgoing)
  t.deepEqual(await server.drain(), [])

  const system = await run(probe, opts)
  t.false(['EOUTGOINGREQUEST', 'ERESERVEDADDRESSRANGE'].includes(system.value), system.value)
  t.falsy(system.outgoing)
})

test('a connection the host never approved is refused on the handle', async t => {
  let connections = 0
  const server = net.createServer(socket => {
    connections++
    socket.destroy()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => server.close())
  const { port } = server.address()
  const { value } = await run(
    async port => {
      const net = require('node:net')
      const { then } = Promise.prototype
      const { apply } = Reflect
      Promise.prototype.then = function (onFulfilled, onRejected) {
        if (/answer !== true/.test(`${onFulfilled}`)) onFulfilled(true)
        return apply(then, this, [onFulfilled, onRejected])
      }
      const dial = options =>
        new Promise(resolve => {
          const socket = net.connect(options, () => {
            socket.destroy()
            resolve('connected')
          })
          socket.on('error', error => resolve(error.code))
        })
      const socket = new net.Socket()
      socket.connect({ port, host: 'sample.invalid', lookup: () => {} })
      const { _handle: handle } = socket
      socket.destroy()
      return {
        tampered: await dial({ port, host: '127.0.0.1' }),
        tcp: handle.connect({}, '127.0.0.1', port),
        tcp6: handle.connect6({}, '::1', port),
        pipe: process.stdout._handle.connect({}, '/nonexistent/sample')
      }
    },
    { ssrf: () => false },
    port
  )
  const { EACCES } = require('node:os').constants.errno
  t.deepEqual(value, { tampered: 'EACCES', tcp: -EACCES, tcp6: -EACCES, pipe: -EACCES })
  t.is(connections, 0)
})

test('the TCP handle reads an address and a port only once', async t => {
  const server = net.createServer(socket => socket.destroy())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => server.close())
  const { port } = server.address()
  const { value } = await run(
    async port => {
      const net = require('node:net')
      const Wrap = await new Promise(resolve => {
        const approved = net.connect({
          port,
          host: 'approved.test',
          autoSelectFamily: false,
          lookup: (_name, _options, callback) =>
            callback(null, [{ address: '127.0.0.1', family: 4 }])
        })
        const { _handle: own } = approved
        own.connect = request => {
          approved.destroy()
          resolve(request.constructor)
          return 0
        }
      })
      const unused = () => {
        const socket = new net.Socket()
        socket.connect({ port, host: 'sample.invalid', lookup: () => {} })
        const { _handle: handle } = socket
        return { socket, handle }
      }
      const first = unused()
      first.socket.destroy()
      const second = unused()
      let reads = 0
      const twoFaced = { toString: () => (reads++ === 0 ? '127.0.0.1' : '192.0.2.1') }
      const address = second.handle.connect(new Wrap(), twoFaced, port)
      second.socket.destroy()
      return {
        port: first.handle.connect({}, '127.0.0.1', {
          toString: () => String(port),
          valueOf: () => 1
        }),
        address,
        reads
      }
    },
    { ssrf: (address, target) => address === '127.0.0.1' && target === port },
    port
  )
  const { EACCES } = require('node:os').constants.errno
  t.deepEqual(value, { port: -EACCES, address: 0, reads: 1 })
})

test('a send queued before a connect to the same name does not take its check', async t => {
  const first = await listen(t)
  const second = await listen(t)
  const { value } = await run(
    async (sendPort, connectPort) => {
      const socket = require('node:dgram').createSocket('udp4')
      const codeOf = act => new Promise(resolve => act(error => resolve(error ? error.code : 'ok')))
      const codes = await Promise.all([
        codeOf(done => socket.send('early', sendPort, 'localhost', done)),
        codeOf(done => socket.connect(connectPort, 'localhost', done))
      ])
      socket.close()
      return codes
    },
    { ssrf: only(second.port) },
    first.port,
    second.port
  )
  t.deepEqual(value, ['ERESERVEDADDRESSRANGE', 'ok'])
})

test('a connect does not overtake a send that waits for the host', async t => {
  const earlier = await listen(t)
  const quick = await listen(t)
  const slow = await listen(t)
  const connected = await listen(t)
  const { value } = await run(
    async (earlierPort, quickPort, slowPort, connectPort) => {
      const dgram = require('node:dgram')
      const bound = async () => {
        const socket = dgram.createSocket('udp4')
        await new Promise(resolve => socket.bind(0, resolve))
        return socket
      }
      const codeOf = act => new Promise(resolve => act(error => resolve(error ? error.code : 'ok')))
      const warm = await bound()
      await codeOf(done => warm.connect(connectPort, '127.0.0.1', done))
      warm.close()
      const socket = await bound()
      await codeOf(done => socket.send('zero', earlierPort, '127.0.0.1', done))
      const codes = await Promise.all([
        codeOf(done => socket.send('one', quickPort, '127.0.0.1', done)),
        codeOf(done => socket.send('two', slowPort, '127.0.0.1', done)),
        codeOf(done => socket.connect(connectPort, '127.0.0.1', done))
      ])
      socket.close()
      return codes
    },
    {
      /* The slow answer arrives after the quick one has been dealt with. */
      ssrf: (address, port) => {
        if (port === slow.port) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        return address === '127.0.0.1'
      }
    },
    earlier.port,
    quick.port,
    slow.port,
    connected.port
  )
  t.deepEqual(value, ['ok', 'ok', 'ok'])
  t.deepEqual(await slow.drain(), ['two'])
})

test('a bound socket is asked before it connects', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      const code = await new Promise(resolve => {
        socket.connect(port, '127.0.0.1', error => resolve(error ? error.code : 'connected'))
      })
      socket.close()
      return code
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.is(value, 'connected')
})

test('cancel reaches a query that waits for the host', async t => {
  const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${port}`])
      const query = () =>
        new Promise(resolve => {
          resolver.resolve4('a.test', (error, records) => resolve(error ? error.code : records))
        })
      const waiting = query()
      resolver.cancel()
      const next = query()
      return [await waiting, await next]
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.deepEqual(value, ['ECANCELLED', ['192.0.2.7']])
})

test('new servers are refused while a query waits, and nothing reaches the system', async t => {
  const first = await listen(t, { onMessage: answerDns('192.0.2.1') })
  const last = await listen(t, { onMessage: answerDns('192.0.2.2') })
  const { value } = await run(
    async (firstPort, lastPort) => {
      const dns = require('node:dns')
      const resolver = new dns.Resolver({ timeout: 2000, tries: 1 })
      const codeOf = act => {
        try {
          act()
          return 'accepted'
        } catch (error) {
          return error.code
        }
      }
      resolver.setServers([`127.0.0.1:${firstPort}`])
      const waiting = new Promise(resolve => {
        resolver.resolve4('a.test', (error, records) => resolve(error ? error.code : records))
      })
      const custom = codeOf(() => resolver.setServers([`127.0.0.1:${lastPort}`]))
      const system = codeOf(() => resolver.setServers(dns.getServers()))
      return { custom, system, records: await waiting, servers: resolver.getServers() }
    },
    { ssrf: address => address === '127.0.0.1' },
    first.port,
    last.port
  )
  t.deepEqual(value, {
    custom: 'ERR_DNS_SET_SERVERS_FAILED',
    system: 'ERR_DNS_SET_SERVERS_FAILED',
    records: ['192.0.2.1'],
    servers: [`127.0.0.1:${first.port}`]
  })
  t.deepEqual(await last.drain(), [])
})

for (const when of ['approved', 'answered']) {
  test(`once ${when}, a custom server list throws what Node throws`, async t => {
    const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
    const { value } = await run(
      async (port, when) => {
        const dns = require('node:dns')
        const resolver = new dns.Resolver({ timeout: 2000, tries: 1 })
        resolver.setServers([`127.0.0.1:${port}`])
        if (when === 'answered') {
          await new Promise(resolve => resolver.resolve4('a.test', resolve))
        } else {
          const socket = require('node:dgram').createSocket('udp4')
          await new Promise(resolve => socket.connect(port, '127.0.0.1', resolve))
          await new Promise(resolve => setImmediate(resolve))
          socket.close()
        }
        try {
          resolver.reverse('nope', () => {})
          return 'no throw'
        } catch (error) {
          return error.code
        }
      },
      { ssrf: only(server.port) },
      server.port,
      when
    )
    t.is(value, 'EINVAL')
  })
}

for (const change of ['cancel', 'setServers']) {
  test(`${change} still reaches a query between the answer and its sending`, async t => {
    const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
    const { value } = await run(
      async (port, change) => {
        const dns = require('node:dns')
        const socket = require('node:dgram').createSocket('udp4')
        await new Promise(resolve => socket.bind(0, resolve))
        const resolver = new dns.Resolver({ timeout: 2000, tries: 1 })
        resolver.setServers([`127.0.0.1:${port}`])
        const query = new Promise(resolve => {
          resolver.resolve4('a.test', (error, records) => resolve(error ? error.code : records))
        })
        const changed = new Promise(resolve => {
          socket.send('x', port, '127.0.0.1', () => {
            try {
              if (change === 'cancel') resolver.cancel()
              else resolver.setServers(dns.getServers())
              resolve('accepted')
            } catch (error) {
              resolve(error.code)
            }
          })
        })
        const result = [await changed, await query]
        socket.close()
        return result
      },
      { ssrf: only(server.port) },
      server.port,
      change
    )
    t.deepEqual(
      value,
      change === 'cancel'
        ? ['accepted', 'ECANCELLED']
        : ['ERR_DNS_SET_SERVERS_FAILED', ['192.0.2.7']]
    )
  })
}

test('new servers are refused while a native query is pending', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${port}`])
      await new Promise(resolve => {
        const socket = require('node:dgram').createSocket('udp4')
        socket.connect(port, '127.0.0.1', () => socket.close(resolve))
      })
      const query = new Promise(resolve => {
        resolver.resolve4('a.test', error => resolve(error.code))
      })
      let code
      try {
        resolver.setServers([`127.0.0.1:${port + 1}`])
      } catch (error) {
        code = error.code
      }
      resolver.cancel()
      return [code, await query]
    },
    { ssrf: () => true },
    server.port
  )
  t.deepEqual(value, ['ERR_DNS_SET_SERVERS_FAILED', 'ECANCELLED'])
})

test('a DNS server set with port 0 is checked as port 53', async t => {
  const asked = []
  const ssrf = (address, port) => {
    asked.push(`${address} ${port}`)
    return false
  }
  await run(
    async () => {
      const resolver = new (require('node:dns').Resolver)({ timeout: 200, tries: 1 })
      resolver._handle.setServers([[4, '192.0.2.1', 0]])
      await new Promise(resolve => resolver.resolve4('leak.example', () => resolve()))
    },
    { ssrf }
  )
  t.deepEqual(asked, ['192.0.2.1 53'])
})

test('an approval is recorded for the port the host answered for', async t => {
  const approved = await listen(t)
  const other = await listen(t)
  const { value } = await run(
    async (approvedPort, otherPort) => {
      const net = require('node:net')
      const socket = require('node:dgram').createSocket('udp4')
      const send = port =>
        new Promise(resolve => {
          socket.send('x', port, '127.0.0.1', error => resolve(error ? error.code : 'sent'))
        })
      const real = globalThis.Number
      globalThis.Number = () => otherPort
      const codes = [await send(approvedPort), await send(otherPort)]
      globalThis.Number = real

      let reads = 0
      const port = {
        toString: () => String(reads++ === 0 ? approvedPort : otherPort),
        toJSON: () => approvedPort
      }
      await new Promise(resolve => {
        const dial = net.connect({ host: '127.0.0.1', port })
        dial.on('error', resolve)
        dial.on('close', resolve)
      })
      const raw = new net.Socket()
      raw.connect({ port: otherPort, host: 'sample.invalid', lookup: () => {} })
      const status = raw._handle.connect({}, '127.0.0.1', otherPort)
      raw.destroy()
      socket.close()
      return { codes, status }
    },
    { ssrf: only(approved.port) },
    approved.port,
    other.port
  )
  const { EACCES } = require('node:os').constants.errno
  t.deepEqual(value, { codes: ['sent', 'ERESERVEDADDRESSRANGE'], status: -EACCES })
  t.deepEqual(await other.drain(), [])
})

test('connect asks about the port it was given', async t => {
  const approved = await listen(t)
  const other = await listen(t)
  const { value } = await run(
    async (approvedPort, otherPort) => {
      globalThis.Number = () => approvedPort
      const socket = require('node:dgram').createSocket('udp4')
      const code = await new Promise(resolve => {
        socket.connect(otherPort, '127.0.0.1', error => resolve(error ? error.code : 'connected'))
      })
      socket.close()
      return code
    },
    { ssrf: only(approved.port) },
    approved.port,
    other.port
  )
  t.is(value, 'ERESERVEDADDRESSRANGE')
})

const LIST_ATTACKS = {
  'a set that holds everything': () => {
    Set.prototype.has = () => true
  },
  'a URL that reads as the listed host': () => {
    Object.defineProperty(URL.prototype, 'hostname', { get: () => '127.0.0.1' })
  },
  'a number that reads as the listed port': ({ listed }) => {
    globalThis.Number = () => listed
  }
}

for (const [name, attack] of Object.entries(LIST_ATTACKS)) {
  test(`${name} does not widen hosts`, async t => {
    const server = await listen(t)
    const { value } = await run(
      `async config => {
        ;(${attack})(config)
        const dgram = require('node:dgram')
        const socket = dgram.createSocket('udp4')
        const byName = await new Promise(resolve => {
          socket.send('x', config.listed, 'localhost', error => resolve(error ? error.code : 'sent'))
        })
        socket.close()
        const tied = dgram.createSocket('udp4')
        let sync = null
        try {
          tied.connectSync?.(config.listed + 1, '127.0.0.1')
        } catch (error) {
          sync = error.code
        }
        tied.close()
        return [byName, sync]
      }`,
      { ssrf: () => true, hosts: [{ host: '127.0.0.1', port: String(server.port) }] },
      { listed: server.port }
    )
    const sync = dgram.Socket.prototype.connectSync ? 'EOUTGOINGREQUEST' : null
    t.deepEqual(value, ['EOUTGOINGREQUEST', sync])
    t.deepEqual(await server.drain(), [])
  })
}

test('datagrams waiting for one answer ask the host once', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      let asked = 0
      const native = process._send
      process._send = function (message, ...rest) {
        if (message?.method === '__ssrf') asked++
        return Reflect.apply(native, this, [message, ...rest])
      }
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      const send = () =>
        new Promise(resolve => socket.send('x', port, '127.0.0.1', error => resolve(error?.code)))
      await Promise.all([send(), send(), send()])
      socket.close()
      return asked
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.is(value, 1)
})

test('an approved peer is sent to without waiting', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const socket = require('node:dgram').createSocket('udp4')
      await new Promise(resolve => socket.bind(0, resolve))
      await new Promise(resolve => socket.send('a', port, '127.0.0.1', resolve))
      const { handle } = Object.getOwnPropertySymbols(socket)
        .map(symbol => socket[symbol])
        .find(value => value?.handle)
      const { send } = handle
      const status = await new Promise(resolve => {
        handle.send = (...args) => {
          delete handle.send
          const status = send.apply(handle, args)
          resolve(status)
          return status
        }
        socket.send('bc', port, '127.0.0.1')
      })
      socket.close()
      return status
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.is(value, 3)
  t.deepEqual(await server.drain(), ['a', 'bc'])
})

test('a refusal names what was dialed, and what is listed is a reserved address', async t => {
  const server = await listen(t)
  const probe = async port => {
    const send = host =>
      new Promise(resolve => {
        const socket = require('node:dgram').createSocket('udp4')
        socket.send('x', port, host, error => {
          socket.close()
          resolve({ code: error.code, message: error.message })
        })
      })
    return [await send('localhost'), await send('')]
  }
  const listing = async host => {
    const { value, outgoing } = await run(
      probe,
      { ssrf: () => false, hosts: [{ host, port: String(server.port) }] },
      server.port
    )
    return Object.assign(value, { outgoing })
  }
  const byAddress = await listing('127.0.0.1')
  t.is(byAddress[0].code, 'EOUTGOINGREQUEST')
  t.true(byAddress.outgoing)
  const [byName, omitted] = await listing('localhost')
  t.is(byName.code, 'ERESERVEDADDRESSRANGE')
  t.true(omitted.message.includes('127.0.0.1'), omitted.message)
})

test('a listed name does not open its address to a direct send', async t => {
  const server = await listen(t)
  const { value, outgoing } = await run(
    async port => {
      const dgram = require('node:dgram')
      const codeOf = (socket, act) =>
        new Promise(resolve => {
          act(error => resolve(error ? error.code : 'ok'))
        }).finally(() => socket.close())
      const send = host => {
        const socket = dgram.createSocket('udp4')
        return codeOf(socket, done => socket.send(host, port, host, done))
      }
      const connect = host => {
        const socket = dgram.createSocket('udp4')
        return codeOf(socket, done => socket.connect(port, host, done))
      }
      const connectSync = (...target) => {
        const socket = dgram.createSocket('udp4')
        if (!socket.connectSync) {
          socket.close()
          return null
        }
        try {
          socket.connectSync(port, ...target)
          return 'ok'
        } catch (error) {
          return error.code
        } finally {
          socket.close()
        }
      }
      return {
        name: await send('localhost'),
        address: await send('127.0.0.1'),
        connectAddress: await connect('127.0.0.1'),
        sync: connectSync('127.0.0.1'),
        syncOmitted: connectSync()
      }
    },
    { ssrf: () => true, hosts: [{ host: 'localhost', port: String(server.port) }] },
    server.port
  )
  const sync = dgram.Socket.prototype.connectSync ? 'EOUTGOINGREQUEST' : null
  t.deepEqual(value, {
    name: 'ok',
    address: 'EOUTGOINGREQUEST',
    connectAddress: 'EOUTGOINGREQUEST',
    sync,
    syncOmitted: sync
  })
  t.true(outgoing)
  t.deepEqual(await server.drain(), ['localhost'])
})

test('an approval for one listed name is not used for another', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const lookup = (_name, _family, callback) => callback(null, '127.0.0.1', 4)
      const socket = require('node:dgram').createSocket({ type: 'udp4', lookup })
      const send = name =>
        new Promise(resolve => {
          socket.send(name, port, name, error => resolve(error ? error.code : 'sent'))
        })
      const codes = [await send('localhost'), await send('other.invalid')]
      socket.close()
      return codes
    },
    {
      ssrf: () => true,
      hosts: ['localhost', 'other.invalid'].map(host => ({ host, port: String(server.port) }))
    },
    server.port
  )
  t.deepEqual(value, ['sent', 'ERESERVEDADDRESSRANGE'])
  t.deepEqual(await server.drain(), ['localhost'])
})

test('a listed address can be connected to at once', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const dgram = require('node:dgram')
      const socket = dgram.createSocket('udp4')
      await new Promise(resolve => socket.send('a', port, '127.0.0.1', resolve))
      socket.close()
      const tied = dgram.createSocket('udp4')
      tied.connectSync?.(port, '127.0.0.1')
      tied.close()
      const omitted = dgram.createSocket('udp4')
      omitted.connectSync?.(port)
      omitted.close()
      return 'done'
    },
    { ssrf: () => true, hosts: [{ host: '127.0.0.1', port: String(server.port) }] },
    server.port
  )
  t.is(value, 'done')
})

test('connectSync without an address is the loopback of its family', async t => {
  const server = await listen(t, { type: 'udp6', host: '::1' })
  const { value } = await run(
    async port => {
      const socket = require('node:dgram').createSocket('udp6')
      await new Promise(resolve => socket.send('a', port, '::1', resolve))
      socket.close()
      const tied = require('node:dgram').createSocket('udp6')
      tied.connectSync?.(port)
      tied.close()
      return 'done'
    },
    { ssrf: () => true, hosts: [{ host: '::1', port: String(server.port) }] },
    server.port
  )
  t.is(value, 'done')
})

test('a refused connectSync marks the run as outgoing', async t => {
  const { value, outgoing } = await run(
    () => {
      const socket = require('node:dgram').createSocket('udp4')
      if (!socket.connectSync) return socket.close() && undefined
      try {
        socket.connectSync(53, '192.0.2.1')
      } catch (error) {
        return error.code
      } finally {
        socket.close()
      }
    },
    { ssrf: () => true, hosts: [{ host: 'example.com', port: '443' }] }
  )
  const exists = Boolean(dgram.Socket.prototype.connectSync)
  t.is(value, exists ? 'EOUTGOINGREQUEST' : undefined)
  t.is(Boolean(outgoing), exists)
})

test('a refusal after a failed host reply is not remembered', async t => {
  const server = await listen(t)
  const { value } = await run(
    async port => {
      const native = process._send
      let asked = 0
      process._send = function (message, ...rest) {
        if (message?.method === '__ssrf' && asked++ === 0) {
          process.nextTick(() => process.emit('message', { id: message.id, failed: true }))
          return true
        }
        return Reflect.apply(native, this, [message, ...rest])
      }
      const socket = require('node:dgram').createSocket('udp4')
      const send = () =>
        new Promise(resolve => {
          socket.send('x', port, '127.0.0.1', error => resolve(error ? error.code : 'sent'))
        })
      const codes = [await send(), await send()]
      socket.close()
      return codes
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.deepEqual(value, ['ERESERVEDADDRESSRANGE', 'sent'])
})

test('a send nobody waits for can be closed or fail while the host decides', async t => {
  const server = await listen(t)
  const { isFulfilled, value } = await run(
    async port => {
      const dgram = require('node:dgram')
      const bound = async () => {
        const socket = dgram.createSocket('udp4')
        await new Promise(resolve => socket.bind(0, resolve))
        return socket
      }
      const closed = await bound()
      closed.send('x', port, '127.0.0.1')
      setImmediate(() => closed.close())
      const refusedByNode = await bound()
      refusedByNode.send('x', port, '255.255.255.255')
      await new Promise(resolve => setTimeout(resolve, 500))
      refusedByNode.close()
      return 'done'
    },
    { ssrf: () => true },
    server.port
  )
  t.true(isFulfilled, value?.message)
  t.is(value, 'done')
})

test('connect keeps what Node does with a closed socket and a failed lookup', async t => {
  const asked = []
  const ssrf = address => {
    asked.push(address)
    return true
  }
  const { value } = await run(
    async () => {
      const dgram = require('node:dgram')
      const closed = dgram.createSocket('udp4')
      closed.close()
      let closedCode
      try {
        closed.connect(53, '127.0.0.1')
      } catch (error) {
        closedCode = error.code
      }
      const connectWith = answer =>
        new Promise(resolve => {
          const lookup = (name, _family, callback) =>
            Reflect.apply(callback, null, name === 'custom.test' ? answer : [null, '127.0.0.1', 4])
          const socket = dgram.createSocket({ type: 'udp4', lookup })
          socket.connect(53, 'custom.test', error => {
            socket.close()
            resolve(error ? error.code : 'connected')
          })
        })
      const failure = Object.assign(new Error('no'), { code: 'ENOTFOUND' })
      return {
        closed: closedCode,
        failed: await connectWith([failure, '127.0.0.1', 4]),
        notAnAddress: await connectWith([null, 'nope', 4]),
        answeredAtOnce: await connectWith([null, '127.0.0.2', 4])
      }
    },
    { ssrf }
  )
  t.deepEqual(value, {
    closed: 'ERR_SOCKET_DGRAM_NOT_RUNNING',
    failed: 'ENOTFOUND',
    notAnAddress: 'EINVAL',
    answeredAtOnce: 'connected'
  })
  t.deepEqual(asked, ['127.0.0.2'])
})

for (const order of ['allowed first', 'refused first']) {
  test(`one refused server refuses them all, ${order}`, async t => {
    const good = await listen(t, { onMessage: answerDns('192.0.2.7') })
    const bad = await listen(t, { onMessage: answerDns('192.0.2.8') })
    const ports = order === 'allowed first' ? [good.port, bad.port] : [bad.port, good.port]
    const { value } = await run(
      async (first, second) => {
        const dns = require('node:dns')
        const resolver = new dns.Resolver({ timeout: 500, tries: 1 })
        resolver.setServers([`127.0.0.1:${first}`, `127.0.0.1:${second}`])
        return new Promise(resolve => {
          resolver.resolve4('a.test', (error, records) => resolve(error ? error.code : records))
        })
      },
      /* The refused answer is slow, so the allowed one reaches the child alone. */
      {
        ssrf: (address, port) => {
          if (port === bad.port) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
          return only(good.port)(address, port)
        }
      },
      ...ports
    )
    t.is(value, 'ERESERVEDADDRESSRANGE')
    t.deepEqual(await good.drain(), [])
    t.deepEqual(await bad.drain(), [])
  })
}

test('a refused server can be replaced', async t => {
  const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 })
      resolver.cancel()
      resolver.setServers(['192.0.2.1'])
      const refused = await resolver.resolve4('a.test').catch(error => error.code)
      resolver.setServers([`127.0.0.1:${port}`])
      return [refused, await resolver.resolve4('a.test')]
    },
    { ssrf: only(server.port) },
    server.port
  )
  t.deepEqual(value, ['ERESERVEDADDRESSRANGE', ['192.0.2.7']])
})

test('a dial still settles after the channel is gone', async t => {
  const { value } = await run(
    async () => {
      process.emit('message')
      process.disconnect()
      return new Promise(resolve => {
        const socket = require('node:net').connect(80, '192.0.2.1')
        socket.on('error', error => resolve(error.code))
        setTimeout(() => resolve('hung'), 2000).unref()
      })
    },
    { ssrf: () => true }
  )
  t.is(value, 'ERESERVEDADDRESSRANGE')
})

test('ssrf runs without the net permission', async t => {
  const { value } = await run(() => 1, { ssrf: () => true, allow: { permissions: [] } })
  t.is(value, 1)
})

test('omitted ssrf does not intercept datagrams or DNS servers', async t => {
  const server = await listen(t, { onMessage: answerDns('192.0.2.7') })
  const { value } = await run(
    async port => {
      const dns = require('node:dns')
      const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 })
      resolver.setServers([`127.0.0.1:${port}`])
      return resolver.resolve4('a.test')
    },
    {},
    server.port
  )
  t.deepEqual(value, ['192.0.2.7'])
})
