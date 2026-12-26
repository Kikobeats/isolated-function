'use strict'

const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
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

const send = bytes => (req, res) => res.end(bytes)

const instance = (t, options) => {
  const isolatedFunction = createIsolatedFunction({ tmpdir: temporaryDir(t), ...options })
  t.teardown(() => isolatedFunction.teardown())
  return isolatedFunction
}

const requireOf = specifier => `() => require('${specifier}')`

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
  await t.throwsAsync(
    run(isolatedFunction, `local-pkg@http://localhost:${server.port}/pkg.tgz`),
    { message: /^Tarball / }
  )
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
  const dir = temporaryDir(t)
  writeFileSync(join(dir, 'package.json'), '{}\n')
  await t.throwsAsync(installer.add(['is-number@99.0.0'], { dir, minReleaseAge: 0 }), {
    code: 'ETARGET',
    message: /^No matching version found/
  })
})

test('installSsrf › an install after the thread stopped starts another', async t => {
  const installer = createGuardedInstaller(() => true)
  t.teardown(installer.close)
  const dir = temporaryDir(t)
  writeFileSync(join(dir, 'package.json'), '{}\n')
  const interrupted = installer.add(['is-number@7.0.0'], { dir, minReleaseAge: 0 })
  await Promise.all([
    t.throwsAsync(interrupted, { message: 'The install thread stopped' }),
    installer.close()
  ])
  const { added } = await installer.add(['is-number@7.0.0'], { dir, minReleaseAge: 0 })
  t.is(added[0].name, 'is-number')
})

test('installSsrf › an idle install thread does not keep the process alive', t => {
  const script = `
    const createGuardedInstaller = require(${JSON.stringify(
      require.resolve('../../src/compile/guarded-installer')
    )})
    const dir = ${JSON.stringify(temporaryDir(t))}
    require('fs').writeFileSync(dir + '/package.json', '{}')
    createGuardedInstaller(() => true)
      .add(['is-number@7.0.0'], { dir, minReleaseAge: 0 })
      .then(({ added }) => console.log(added[0].name))
  `
  t.is(
    execFileSync('node', ['-e', script], { encoding: 'utf8', timeout: 30000 }).trim(),
    'is-number'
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
