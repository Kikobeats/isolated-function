'use strict'

const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} = require('node:fs')
const { setTimeout } = require('node:timers/promises')
const { execFile, execFileSync } = require('node:child_process')
const { promisify } = require('node:util')
const { createServer } = require('node:http')
const { createServer: createTcpServer } = require('node:net')
const { once } = require('node:events')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { getEnvironmentData } = require('node:worker_threads')
const { buildSync } = require('esbuild')
const test = require('ava')

const createGuardedInstaller = require('../../src/compile/guarded-installer')
const guardedThread = require('../../src/compile/guarded-thread')
const createIsolatedFunction = require('../..')

const LOOPBACK = '127.0.0.1'
const THREAD = require.resolve('../fixtures/fetch-in-threads')

const isPublic = address => ![LOOPBACK, '::1'].includes(address)

process.env.UPM_STORE = mkdtempSync(join(tmpdir(), 'guarded-install-store-'))
test.after.always(() => rmSync(process.env.UPM_STORE, { recursive: true, force: true }))

const temporaryDir = t => {
  const dir = mkdtempSync(join(tmpdir(), 'guarded-install-'))
  t.teardown(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const tarball = (t, pkg, code = `module.exports = '${pkg.name}'`) => {
  const dir = temporaryDir(t)
  execFileSync('mkdir', [join(dir, 'package')])
  writeFileSync(
    join(dir, 'package', 'package.json'),
    JSON.stringify({ version: '1.0.0', main: 'index.js', ...pkg })
  )
  writeFileSync(join(dir, 'package', 'index.js'), code)
  execFileSync('tar', ['-czf', join(dir, 'pkg.tgz'), '-C', dir, 'package'], {
    env: { ...process.env, COPYFILE_DISABLE: '1' }
  })
  return readFileSync(join(dir, 'pkg.tgz'))
}

const serve = async (t, answer) => {
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    answer(req, res)
  })
  server.listen(0, LOOPBACK)
  await once(server, 'listening')
  t.teardown(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address()
  return { port, requests, url: `http://${LOOPBACK}:${port}` }
}

const firstRequest = async ({ requests }) => {
  while (requests.length === 0) await setTimeout(10)
}

const projectDir = t => {
  const dir = temporaryDir(t)
  writeFileSync(join(dir, 'package.json'), '{}\n')
  return dir
}

const trackThreads = t => {
  const threads = []
  const track = worker => threads.push(worker)
  process.on('worker', track)
  t.teardown(() => process.off('worker', track))
  return threads
}

const send = bytes => (req, res) => res.end(bytes)

const instance = (t, options) => {
  const isolatedFunction = createIsolatedFunction({ tmpdir: temporaryDir(t), ...options })
  t.teardown(() => isolatedFunction.teardown())
  return isolatedFunction
}

const requireOf = specifier => `() => require('${specifier}')`

const installedIn = (dir, name) =>
  readdirSync(dir).some(entry => existsSync(join(dir, entry, 'node_modules', name)))

const run = async (isolatedFunction, specifier) =>
  (await isolatedFunction(requireOf(specifier))()).value

const startThread = (t, ssrf) => {
  const worker = guardedThread(THREAD, ssrf)
  t.teardown(() => worker.terminate())
  return async message => {
    worker.postMessage(message)
    const [answer] = await once(worker, 'message')
    return answer
  }
}

test('without installSsrf › a tarball on loopback installs', async t => {
  const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  t.is(await run(instance(t), `local-pkg@${server.url}/pkg.tgz`), 'local-pkg')
})

const MODES = [
  ['without installSsrf', {}],
  ['installSsrf', { installSsrf: () => true }]
]

for (const [mode, options] of MODES) {
  test(`${mode} › a hung install delays only the calls that share its tmpdir`, async t => {
    const silent = await serve(t, () => {})
    const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
    const isolatedFunction = instance(t, options)
    const runIn = (tmpdir, specifier) => isolatedFunction(requireOf(specifier), { tmpdir })()

    let hungSettled = false
    runIn(temporaryDir(t), `hung-pkg@${silent.url}/pkg.tgz`)
      .catch(() => {})
      .finally(() => {
        hungSettled = true
      })
    await firstRequest(silent)

    const tmpdir = temporaryDir(t)
    const { value } = await runIn(tmpdir, `local-pkg@${server.url}/pkg.tgz`)
    t.is(value, 'local-pkg')
    t.false(hungSettled)
    t.true(installedIn(tmpdir, 'local-pkg'))
  })
}

test('a call that names no tmpdir installs into the one of its instance', async t => {
  const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  const tmpdir = temporaryDir(t)
  const code = requireOf(`local-pkg@${server.url}/pkg.tgz`)
  const { value } = await instance(t, { tmpdir })(code, { tmpdir: undefined })()
  t.is(value, 'local-pkg')
  t.true(installedIn(tmpdir, 'local-pkg'))
})

test('the tmpdir of a call is a non-empty string', t => {
  const isolatedFunction = instance(t)
  for (const tmpdir of ['', 42, null]) {
    t.throws(() => isolatedFunction(() => 1, { tmpdir }), {
      instanceOf: TypeError,
      message: 'Expected `tmpdir` to be a non-empty string'
    })
  }
})

test('the tmpdir of an instance is not checked for code that installs nothing', async t => {
  for (const tmpdir of ['', null]) {
    const { value } = await createIsolatedFunction({ tmpdir })(() => 1)()
    t.is(value, 1)
  }
})

test('installSsrf › refuses a tarball on a literal address', async t => {
  const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  const isolatedFunction = instance(t, { installSsrf: isPublic })
  await t.throwsAsync(run(isolatedFunction, `local-pkg@${server.url}/pkg.tgz`), {
    message: /^Tarball /
  })
  t.deepEqual(server.requests, [])
})

test('installSsrf › refuses a name that resolves to a refused address', async t => {
  const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  const isolatedFunction = instance(t, { installSsrf: isPublic })
  await t.throwsAsync(run(isolatedFunction, `local-pkg@http://localhost:${server.port}/pkg.tgz`), {
    message: /^Tarball /
  })
  t.deepEqual(server.requests, [])
})

test('installSsrf › refuses a redirect to a refused address', async t => {
  const target = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  const origin = await serve(t, (req, res) => {
    res.writeHead(302, { location: `${target.url}/pkg.tgz` })
    res.end()
  })
  const isolatedFunction = instance(t, { installSsrf: (address, port) => port !== target.port })
  await t.throwsAsync(run(isolatedFunction, `local-pkg@${origin.url}/pkg.tgz`), {
    message: /^Tarball /
  })
  t.true(origin.requests.length > 0)
  t.deepEqual(target.requests, [])
})

test('installSsrf › refuses the url of a nested dependency, and the next install works', async t => {
  const target = await serve(t, send(tarball(t, { name: 'inner' })))
  const origin = await serve(
    t,
    send(tarball(t, { name: 'outer', dependencies: { inner: `${target.url}/pkg.tgz` } }))
  )
  const isolatedFunction = instance(t, { installSsrf: (address, port) => port !== target.port })
  await t.throwsAsync(run(isolatedFunction, `outer@${origin.url}/pkg.tgz`), {
    message: /^Tarball /
  })
  t.true(origin.requests.length > 0)
  t.deepEqual(target.requests, [])
  t.is(await isolatedFunction("() => require('is-number@7.0.0')(42)")().then(r => r.value), true)
})

test('installSsrf › installs a tarball from an allowed address, registry packages and aliases', async t => {
  const server = await serve(t, send(tarball(t, { name: 'local-pkg' })))
  const asked = new Set()
  const isolatedFunction = instance(t, {
    installSsrf: (address, port) => {
      asked.add(port)
      return true
    }
  })
  t.is(await run(isolatedFunction, `local-pkg@${server.url}/pkg.tgz`), 'local-pkg')
  const { value } = await isolatedFunction(
    "() => [require('is-number@7.0.0')(42), require('numeric@npm:is-number@6.0.0')(42)]"
  )()
  t.deepEqual(value, [true, true])
  t.deepEqual([...asked].sort(), [443, server.port].sort())
})

test('installSsrf › also decides on the registry', async t => {
  const ports = new Set()
  const isolatedFunction = instance(t, {
    installSsrf: (address, port) => {
      ports.add(port)
      return false
    }
  })
  await t.throwsAsync(run(isolatedFunction, 'is-odd@3.0.1'), { message: /registry\.npmjs\.org/ })
  t.deepEqual([...ports], [443])
})

test('installSsrf › a throw or a value other than true refuses', async t => {
  const server = await serve(t, send('ok'))
  const refused = 'ERESERVEDADDRESSRANGE'
  const throws = startThread(t, () => {
    throw new Error('boom')
  })
  t.is((await throws({ url: server.url })).value, refused)
  const truthy = startThread(t, () => 1)
  t.is((await truthy({ url: server.url })).value, refused)
  t.deepEqual(server.requests, [])
})

test('installSsrf › a thread started inside the install thread is checked too', async t => {
  const server = await serve(t, send('ok'))
  const refuses = startThread(t, isPublic)
  t.is((await refuses({ url: server.url, inNestedThread: true })).value, 'ERESERVEDADDRESSRANGE')
  t.deepEqual(server.requests, [])
  const allows = startThread(t, () => true)
  t.is((await allows({ url: server.url, inNestedThread: true })).value, 'ok')
  t.is((await allows({ url: '', inNestedThread: true })).value, 'idle')
})

const listen = async t => {
  const connections = []
  const server = createTcpServer(socket => {
    let received = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => (received += chunk))
    connections.push(once(socket, 'end').then(() => received))
  })
  server.listen(0, LOOPBACK)
  await once(server, 'listening')
  t.teardown(() => server.close())
  return { port: server.address().port, connections }
}

test('installSsrf › holds a write made while the host decides', async t => {
  const server = await listen(t)
  const ask = startThread(t, () => true)
  t.is((await ask({ connect: [server.port, LOOPBACK] })).value, 'connected')
  while (server.connections.length === 0) await setTimeout(10)
  t.deepEqual(await Promise.all(server.connections), ['ping'])
})

test('installSsrf › a socket destroyed while the host decides is not dialed', async t => {
  const server = await listen(t)
  const ask = startThread(t, () => true)
  t.is((await ask({ abandon: [server.port, LOOPBACK] })).value, 'connected')
  await setTimeout(200)
  t.is(server.connections.length, 1)
})

test('installSsrf › dials what it checked when the options change afterwards', async t => {
  const checked = await listen(t)
  const other = await listen(t)
  const ask = startThread(t, () => true)
  const rewrite = { port: checked.port, host: LOOPBACK, rewritten: { port: other.port } }
  t.is((await ask({ rewrite })).value, 'connected')
  while (checked.connections.length + other.connections.length === 0) await setTimeout(10)
  t.deepEqual([checked.connections.length, other.connections.length], [1, 0])
})

test('installSsrf › refuses a lookup that answers with no address', async t => {
  const ask = startThread(t, () => true)
  const { value } = await ask({ url: 'http://empty.test', answers: [[]] })
  t.is(value, 'ERESERVEDADDRESSRANGE')
})

test('installSsrf › reports a lookup that fails', async t => {
  const ask = startThread(t, () => true)
  const { value } = await ask({ url: 'http://unresolvable.test', answers: ['EAI_AGAIN'] })
  t.is(value, 'EAI_AGAIN')
})

test('installSsrf › leaves the environment data of the host as it was', t => {
  startThread(t, () => true)
  t.is(getEnvironmentData(guardedThread.CHANNEL), undefined)
})

test('installSsrf › dials the address it checked, without a second lookup', async t => {
  const server = await serve(t, send('ok'))
  const asked = []
  const ask = startThread(t, address => {
    asked.push(address)
    return true
  })
  const { value, lookups } = await ask({
    url: `http://rebinding.test:${server.port}`,
    answers: [[{ address: LOOPBACK, family: 4 }], [{ address: '192.0.2.1', family: 4 }]]
  })
  t.deepEqual({ value, lookups, asked }, { value: 'ok', lookups: 1, asked: [LOOPBACK] })
})

test('installSsrf › refuses a name when any of its addresses is refused', async t => {
  const server = await serve(t, send('ok'))
  const ask = startThread(t, address => address === LOOPBACK)
  const { value } = await ask({
    url: `http://mixed.test:${server.port}`,
    answers: [
      [
        { address: LOOPBACK, family: 4 },
        { address: '10.0.0.1', family: 4 }
      ]
    ]
  })
  t.is(value, 'ERESERVEDADDRESSRANGE')
  t.deepEqual(server.requests, [])
})

test('installSsrf › keeps the code of an install error', async t => {
  const installer = createGuardedInstaller(() => true)
  t.teardown(installer.close)
  await t.throwsAsync(
    installer.add(['is-number@99.0.0'], { dir: projectDir(t), minReleaseAge: 0 }),
    { code: 'ETARGET', message: /^No matching version found/ }
  )
})

test('installSsrf › keeps the cause and the other properties of an install error', async t => {
  const installer = createGuardedInstaller(isPublic)
  t.teardown(installer.close)
  const add = spec => installer.add([spec], { dir: projectDir(t), minReleaseAge: 0 })
  const unknown = await t.throwsAsync(add('is-number@99.0.0'))
  t.truthy(unknown.wanted)
  const refused = await t.throwsAsync(add(`local-pkg@http://${LOOPBACK}:1/pkg.tgz`))
  t.truthy(refused.cause.message)
})

test('installSsrf › decides on every form of connect, and refuses a local socket', async t => {
  const server = await serve(t, send('ok'))
  const asked = []
  const ask = startThread(t, (address, port) => {
    asked.push(address)
    return port === server.port
  })
  const connect = async (...args) => (await ask({ connect: args })).value
  t.is(await connect(server.port, LOOPBACK), 'connected')
  t.is(await connect({ port: server.port, host: LOOPBACK }), 'connected')
  t.deepEqual(asked, [LOOPBACK, LOOPBACK])
  t.not(await connect(server.port), 'ERESERVEDADDRESSRANGE')
  t.true(asked.length > 2)
  t.is(await connect(1, LOOPBACK), 'ERESERVEDADDRESSRANGE')
  t.is(await connect('/tmp/isolated-function.sock'), 'ERESERVEDADDRESSRANGE')
})

const inHost = async (flags, script, env) => {
  const source = `
    const guardedThread = require(${JSON.stringify(
      require.resolve('../../src/compile/guarded-thread')
    )})
    const worker = guardedThread(${JSON.stringify(THREAD)}, () => true)
    worker.once('message', ({ value }) => {
      console.log(JSON.stringify(value))
      worker.terminate()
    })
    ${script}
  `
  const { stdout } = await promisify(execFile)('node', [...flags, '-e', source], {
    env: { ...process.env, ...env },
    timeout: 30000
  })
  return JSON.parse(stdout)
}

const testWithEnvProxy = process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
  ? test
  : test.skip

testWithEnvProxy('installSsrf › the thread keeps the connection flags of the host', async t => {
  const flags = [
    '--use-env-proxy',
    '--no-use-env-proxy',
    '--use-system-ca',
    '--no-use-system-ca',
    '--network-family-autoselection',
    '--enable-network-family-autoselection',
    '--no-network-family-autoselection',
    '--insecure-http-parser',
    '--tls-min-v1.2',
    '--tls-max-v1.3',
    '--dns-result-order=ipv4first',
    '--network-family-autoselection-attempt-timeout',
    '1000',
    '--max-http-header-size',
    '32000',
    '--dns_result_order',
    'ipv4first'
  ]
  const execArgv = await inHost(['--expose-gc', ...flags], 'worker.postMessage({ execArgv: true })')
  t.deepEqual(execArgv.slice(0, -2), flags)
  t.is(execArgv.at(-2), '--require')
})

testWithEnvProxy(
  'installSsrf › the thread sends requests through the proxy the host was told to use',
  async t => {
    const proxy = await serve(t, send('via proxy'))
    const value = await inHost(
      ['--use-env-proxy'],
      "worker.postMessage({ url: 'http://registry.invalid/' })",
      { HTTP_PROXY: proxy.url, http_proxy: proxy.url, NO_PROXY: '', no_proxy: '' }
    )
    t.is(value, 'via proxy')
  }
)

const interruptInstall = async (t, lockOwner) => {
  const threads = trackThreads(t)
  const installer = createGuardedInstaller(() => true)
  t.teardown(installer.close)
  const dir = projectDir(t)
  const locks = ['.upm.editing', join('node_modules', '.upm.linking')].map(name => join(dir, name))
  mkdirSync(join(dir, 'node_modules'))
  const silent = await serve(t, () => {})
  const interrupted = installer.add([`local-pkg@${silent.url}/pkg.tgz`], { dir, minReleaseAge: 0 })
  await firstRequest(silent)
  for (const lock of locks) writeFileSync(lock, `${lockOwner} token\n`)
  await Promise.all([
    t.throwsAsync(interrupted, { message: 'The install thread stopped' }),
    threads[0].terminate()
  ])
  return { installer, dir, locks }
}

test.serial('installSsrf › an install after the thread died starts another', async t => {
  const { installer, dir, locks } = await interruptInstall(t, process.pid)
  t.deepEqual(locks.filter(existsSync), [])
  const { added } = await installer.add(['is-number@7.0.0'], { dir, minReleaseAge: 0 })
  t.is(added[0].name, 'is-number')
})

test.serial('installSsrf › the lock of another process is left alone', async t => {
  const { locks } = await interruptInstall(t, process.ppid)
  t.deepEqual(locks.filter(existsSync), locks)
})

test.serial('installSsrf › a thread that fails is replaced at once, and reused', async t => {
  const threads = trackThreads(t)
  const installer = createGuardedInstaller(() => true)
  t.teardown(installer.close)
  const add = spec => installer.add([spec], { dir: projectDir(t), minReleaseAge: 0 })
  const silent = await serve(t, () => {})
  const interrupted = add(`local-pkg@${silent.url}/pkg.tgz`)
  await firstRequest(silent)
  const rejected = t.throwsAsync(interrupted, { message: 'thread failure' })
  threads[0].emit('error', new Error('thread failure'))
  const next = add('is-number@7.0.0')
  await threads[0].terminate()
  await rejected
  await next
  await add('is-number@7.0.0')
  t.is(threads.length, 2)
})

test.serial('installSsrf › teardown waits for a thread that failed and has not exited', async t => {
  const threads = trackThreads(t)
  const installer = createGuardedInstaller(() => true)
  const silent = await serve(t, () => {})
  const interrupted = installer.add([`local-pkg@${silent.url}/pkg.tgz`], {
    dir: projectDir(t),
    minReleaseAge: 0
  })
  await firstRequest(silent)
  const rejected = t.throwsAsync(interrupted, { message: 'thread failure' })
  threads[0].emit('error', new Error('thread failure'))
  await installer.close()
  t.is(threads[0].threadId, -1)
  await rejected
})

test.serial('installSsrf › teardown rejects an install queued behind another instance', async t => {
  const silent = await serve(t, () => {})
  const tmpdir = temporaryDir(t)
  const options = { tmpdir, installSsrf: () => true }
  const [ahead, queued] = [instance(t, options), instance(t, options)]
  const stopped = { message: 'The install thread stopped' }
  const install = isolatedFunction =>
    t.throwsAsync(run(isolatedFunction, `local-pkg@${silent.url}/pkg.tgz`), stopped)

  const first = install(ahead)
  await firstRequest(silent)
  const second = install(queued)
  await queued.teardown()
  await second
  const late = install(queued)
  await late
  await ahead.teardown()
  await first
})

test.serial('installSsrf › two spellings of one tmpdir share a queue', async t => {
  const threads = trackThreads(t)
  const silent = await serve(t, () => {})
  const tmpdir = temporaryDir(t)
  const first = instance(t, { tmpdir, installSsrf: () => true })
  const alias = join(temporaryDir(t), 'alias')
  symlinkSync(tmpdir, alias)
  const second = instance(t, { tmpdir: alias, installSsrf: () => true })
  const stopped = { message: 'The install thread stopped' }
  const install = isolatedFunction =>
    t.throwsAsync(run(isolatedFunction, `local-pkg@${silent.url}/pkg.tgz`), stopped)

  const running = install(first)
  await firstRequest(silent)
  const queued = install(second)
  await setTimeout(200)
  t.is(threads.length, 1)
  await second.teardown()
  await queued
  await first.teardown()
  await running
})

test.serial('installSsrf › teardown stops running, queued and unstarted installs', async t => {
  const threads = trackThreads(t)
  const silent = await serve(t, () => {})
  const stopped = { message: 'The install thread stopped' }
  const install = isolatedFunction =>
    t.throwsAsync(run(isolatedFunction, `local-pkg@${silent.url}/pkg.tgz`), stopped)

  const busy = instance(t, { installSsrf: () => true })
  const calls = [install(busy), install(busy)]
  await firstRequest(silent)
  await busy.teardown()
  await Promise.all(calls)

  const unstarted = instance(t, { installSsrf: () => true })
  const call = install(unstarted)
  await unstarted.teardown()
  await call

  t.is(threads.length, 1)
  t.is(threads[0].threadId, -1)
})

test.serial('installSsrf › a message for an install already settled is ignored', async t => {
  const threads = trackThreads(t)
  const installer = createGuardedInstaller(() => true)
  t.teardown(installer.close)
  await installer.add(['is-number@7.0.0'], { dir: projectDir(t), minReleaseAge: 0 })
  t.notThrows(() => threads[0].emit('message', { id: 1, result: {} }))
})

test('a host bundled into one file loads', t => {
  const dir = temporaryDir(t)
  const outfile = join(dir, 'host.js')
  buildSync({
    stdin: {
      contents: `require(${JSON.stringify(require.resolve('../..'))})(); console.log('loaded')`,
      resolveDir: __dirname
    },
    bundle: true,
    platform: 'node',
    external: ['esbuild', 'upm'],
    logLevel: 'silent',
    outfile
  })
  symlinkSync(join(__dirname, '../../node_modules'), join(dir, 'node_modules'))
  t.is(execFileSync('node', [outfile], { encoding: 'utf8' }).trim(), 'loaded')
})

test('installSsrf › an idle install thread does not keep the process alive', t => {
  const script = `
    const createGuardedInstaller = require(${JSON.stringify(
      require.resolve('../../src/compile/guarded-installer')
    )})
    const dir = ${JSON.stringify(temporaryDir(t))}
    require('fs').writeFileSync(dir + '/package.json', '{}')
    const installer = createGuardedInstaller(() => true)
    const install = () => installer.add(['is-number@7.0.0'], { dir, minReleaseAge: 0 })
    install()
      .then(() => install())
      .then(() => console.log('installed twice'))
  `
  t.is(
    execFileSync('node', ['-e', script], { encoding: 'utf8', timeout: 30000 }).trim(),
    'installed twice'
  )
})

test('installSsrf › has to be a synchronous function', t => {
  for (const installSsrf of [true, null, async () => true]) {
    t.throws(() => createIsolatedFunction({ installSsrf }), {
      instanceOf: TypeError,
      message: 'Expected `installSsrf` to be a synchronous function'
    })
  }
})
