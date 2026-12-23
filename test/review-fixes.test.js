// Regressions for the findings from the four code-review reports.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CdpConnection,
  CdpError,
  FailureKind,
  PageSessions,
  clipJsonBytes,
  fitJsonToBytes,
  pressKey,
  runChecks,
  selectOption,
  typeText,
  waitFor,
} from '../lib/cdp.js'
import { BrowserSession, apply, __test as indexTest } from '../lib/index.js'
import { discover } from '../lib/discover.js'

class FakeSocket {
  constructor() {
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    this.responder = null
  }

  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }

  emit(type, event = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event)
  }

  open() {
    this.readyState = 1
    this.emit('open')
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }

  send(data) {
    const message = JSON.parse(data)
    this.sent.push(message)
    if (this.responder !== null) {
      const outcome = this.responder(message)
      queueMicrotask(() => {
        if (outcome && typeof outcome === 'object' && 'error' in outcome) {
          this.emit('message', { data: JSON.stringify({ id: message.id, error: outcome.error }) })
        } else {
          this.emit('message', { data: JSON.stringify({ id: message.id, result: outcome }) })
        }
      })
    }
  }

  event(method, params, sessionId) {
    this.emit('message', { data: JSON.stringify({ method, params, sessionId }) })
  }
}

async function attached(responder = () => ({})) {
  const socket = new FakeSocket()
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'S1' }
    return responder(message)
  }
  const connection = new CdpConnection('ws://x/devtools/browser/rf', {
    callTimeoutMs: 1000,
    socketFactory: () => socket,
  })
  const pending = connection.open({ timeoutMs: 500 })
  socket.open()
  await pending
  const pages = new PageSessions(connection, { dialogPolicy: 'ignore' })
  const session = await pages.acquire('T1')
  return { socket, connection, pages, session }
}

const until = async (predicate, timeoutMs = 3000) => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('condition not reached in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('JSON budget helpers keep serialized output within the byte cap', () => {
  for (const raw of ['"'.repeat(30_000), '\u0001'.repeat(30_000), '😀'.repeat(8_000)]) {
    const out = fitJsonToBytes({ value: raw }, 24_000)
    assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= 24_000)
    assert.equal(out.truncated, true)
  }
  const clipped = clipJsonBytes('a😀zzz', 8)
  assert.ok(Buffer.byteLength(JSON.stringify(clipped), 'utf8') <= 8)
  assert.equal(clipped.endsWith('…'), true)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(clipped), false)
})

test('ref handles continue after more than REF_LIMIT numbers have been issued', async () => {
  const { session } = await attached()
  let previous = null
  for (let round = 0; round < 10; round += 1) {
    const nodes = session.setRefs(
      Array.from({ length: 100 }, (_, index) => ({
        role: 'button',
        name: `b${index}`,
        backendDOMNodeId: round * 100 + index + 1,
      })),
    )
    assert.equal(nodes[0].ref === null, false)
    assert.equal(nodes.length, 100)
    assert.notEqual(nodes[0].ref, previous)
    previous = nodes[0].ref
  }
})

test('keyboard chords produce shifted text and keep the right modifier bits', async () => {
  const { socket, connection } = await attached()
  const events = () => socket.sent.filter((m) => m.method === 'Input.dispatchKeyEvent').map((m) => m.params)

  await typeText(connection, 'S1', 'A')
  assert.equal(events()[0].key, 'A')
  assert.equal(events()[0].modifiers, 8)
  assert.equal(events()[1].modifiers, 8)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Shift+1')
  assert.equal(events()[0].type, 'keyDown')
  assert.equal(events()[0].key, '!')
  assert.equal(events()[0].text, '!')
  assert.equal(events()[0].modifiers, 8)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Ctrl+Shift+A')
  assert.equal(events()[0].type, 'rawKeyDown')
  assert.equal(events()[0].key, 'A')
  assert.equal(events()[0].modifiers, 10)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Alt+A')
  assert.equal(events()[0].type, 'rawKeyDown')
  assert.equal(events()[0].key, 'a')
  assert.equal(events()[0].modifiers, 1)

  socket.sent.length = 0
  await pressKey(connection, 'S1', 'Shift+Enter')
  assert.equal(events()[0].type, 'keyDown')
  assert.equal(events()[0].key, 'Enter')
  assert.equal(events()[0].text, '\r')
  assert.equal(events()[0].modifiers, 8)
})

test('multi-select rejects missing options without mutating the selection', async () => {
  const options = [
    { value: 'a', label: 'A', selected: true },
    { value: 'b', label: 'B', selected: false },
  ]
  let events = 0
  const select = {
    tagName: 'SELECT',
    multiple: true,
    options,
    value: '',
    dispatchEvent: () => {
      events += 1
    },
  }
  const connection = {
    async send(method, params) {
      assert.equal(method, 'Runtime.evaluate')
      const value = new Function('document', 'Event', `return ${params.expression}`)(
        { querySelector: () => select },
        class FakeEvent {},
      )
      return { result: { value } }
    },
  }
  await assert.rejects(
    selectOption(connection, 'S1', { selector: '#s', values: ['a', 'nope'] }),
    (error) => error instanceof CdpError && /no option matching/.test(error.message) && error.missing?.[0] === 'nope',
  )
  assert.equal(options[0].selected, true)
  assert.equal(events, 0)
})

test('javascriptDialogClosed clears a pending dialog', async () => {
  const { socket, session } = await attached()
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'sure?' }, session.sessionId)
  assert.notEqual(session.pendingDialog(), null)
  socket.event('Page.javascriptDialogClosed', { result: false }, session.sessionId)
  assert.equal(session.pendingDialog(), null)
  assert.equal(session.dialogEntries()[0].closedByUser, true)

  // A failed answer keeps the pending record for a retry.
  socket.event('Page.javascriptDialogOpening', { type: 'confirm', message: 'again?' }, session.sessionId)
  socket.responder = (message) => {
    if (message.method === 'Target.attachToTarget') return { sessionId: 'S2' }
    if (message.method === 'Page.handleJavaScriptDialog') {
      return { error: { code: -1, message: 'dialog already gone' } }
    }
    return {}
  }
  await assert.rejects(session.answerPendingDialog({ accept: true }), /dialog already gone/)
  assert.notEqual(session.pendingDialog(), null)
})

test('wait selector gone requires the document to leave loading and clamps pollMs', async () => {
  let expression = null
  const connection = {
    async send(method, params) {
      expression = params.expression
      return { result: { value: { ok: true, waitedMs: 0 } } }
    },
  }
  await waitFor(connection, 'S1', { selector: '#spinner', gone: true, timeoutMs: 100, pollMs: 1e9 })
  assert.match(expression, /readyState !== 'loading'/)
  assert.match(expression, /setTimeout\(r, 1000\)/)
})

test('assert rejects malformed click objects and oversized waitMs per check', async () => {
  const connection = {
    async send() {
      throw new Error('should not evaluate malformed checks')
    },
  }
  const badClick = await runChecks(connection, 'S1', [
    { name: 'bad-click', type: 'js', expression: 'true', click: {} },
  ])
  assert.equal(badClick[0].ok, false)
  assert.match(badClick[0].error, /assert click/)

  const badWait = await runChecks(connection, 'S1', [
    { name: 'bad-wait', type: 'js', expression: 'true', waitMs: 6_000 },
  ])
  assert.equal(badWait[0].ok, false)
  assert.match(badWait[0].error, /waitMs/)

  await assert.rejects(
    runChecks(connection, 'S1', [{ name: 'huge-wait', type: 'js', expression: 'true', waitMs: 3_600_000 }]),
    /total wait/,
  )
  await assert.rejects(
    runChecks(
      connection,
      'S1',
      Array.from({ length: 7 }, (_, index) => ({
        name: `slow-${index}`,
        type: 'js',
        expression: 'true',
        waitMs: 5_000,
      })),
    ),
    /total wait/,
  )
})

test('waitForOpen refuses a socket that closed before the next approval poll', async () => {
  const socket = new FakeSocket()
  const connection = new CdpConnection('ws://x/devtools/browser/closed', { socketFactory: () => socket })
  await assert.rejects(
    connection.open({ timeoutMs: 5 }),
    (error) => error instanceof CdpError && error.kind === FailureKind.AwaitingApproval,
  )
  socket.open()
  await new Promise((resolve) => setImmediate(resolve))
  socket.close()
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(
    connection.waitForOpen({ timeoutMs: 20 }),
    (error) => error instanceof CdpError && error.kind === FailureKind.Unreachable,
  )
  let notified = 0
  connection.onClose(() => {
    notified += 1
  })
  assert.equal(notified, 1)
})

test('disconnect cancels an in-flight handshake and keeps ownership cleared', async () => {
  const sockets = []
  class StubSocket extends FakeSocket {
    constructor() {
      super()
      sockets.push(this)
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-cancel-'))
  const server = createServer((req, res) => {
    res.statusCode = 404
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await writeFile(join(dir, 'DevToolsActivePort'), `${server.address().port}\n/devtools/browser/fake\n`)
    const previous = globalThis.WebSocket
    globalThis.WebSocket = StubSocket
    const session = new BrowserSession(
      {},
      { dataDir: dir, ports: [], autoConnect: false, idleDisconnectMs: 0 },
    )
    try {
      const connecting = session.connect()
      await until(() => sockets.length === 1)
      await session.disconnect()
      assert.equal(session.state, 'disconnected')
      assert.equal(sockets[0].readyState, 3)
      sockets[0].open()
      await new Promise((resolve) => setTimeout(resolve, 25))
      assert.equal(session.state, 'disconnected')
      await connecting.catch(() => {})
    } finally {
      await session.dispose().catch(() => {})
      globalThis.WebSocket = previous
    }
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('upload and shot containment resolve junctions and accept names starting with two dots', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'dsh-cdp-link-'))
  try {
    const root = join(base, 'root')
    const outside = join(base, 'outside')
    const shots = join(root, 'shots')
    await mkdir(root, { recursive: true })
    await mkdir(outside, { recursive: true })
    await mkdir(shots, { recursive: true })
    await writeFile(join(outside, 'secret.txt'), 'secret')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    try {
      await symlink(outside, join(root, 'upload-link'), linkType)
      await symlink(outside, join(shots, 'shot-link'), linkType)
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOSYS'].includes(error.code)) {
        t.skip(`symlink/junction unavailable: ${error.code}`)
        return
      }
      throw error
    }
    const session = { shotDir: shots, config: { uploadRoots: [root] } }
    assert.throws(
      () => indexTest.resolveUploadPath(session, join(root, 'upload-link', 'secret.txt')),
      /outside every allowed upload root/,
    )
    assert.throws(() => indexTest.resolveShotDir(session, 'shot-link'), /escapes the screenshot dir/)
    assert.equal(indexTest.resolveShotDir(session, '..shots'), join(shots, '..shots'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('request source checks reject cross-site browser requests but allow CLI callers', () => {
  const check = indexTest.isAllowedRequestSource
  assert.equal(check({ headers: { host: '127.0.0.1:3080' } }), true)
  assert.equal(
    check({ headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' } }),
    true,
  )
  assert.equal(check({ headers: { host: '127.0.0.1:3080', origin: 'http://evil.example' } }), false)
  assert.equal(check({ headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(check({ headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-site' } }), false)
  assert.equal(check({ headers: { host: '127.0.0.1:3080', origin: 'null' } }), false)
})

test('an explicit dataDir does not probe other HTTP debug ports', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-pinned-'))
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end('{"webSocketDebuggerUrl":"ws://127.0.0.1/devtools/browser/other"}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const originalFetch = globalThis.fetch
  let fetches = 0
  globalThis.fetch = async (...args) => {
    fetches += 1
    return originalFetch(...args)
  }
  try {
    const { candidates } = await discover({
      explicitDataDir: dir,
      ports: [port],
      includeHttp: true,
      platform: 'linux',
      env: {},
    })
    assert.equal(candidates.length, 0)
    assert.equal(fetches, 0)
  } finally {
    globalThis.fetch = originalFetch
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('network list and detail stay inside their byte budgets with one huge record', async () => {
  const { socket, session } = await attached((message) => {
    if (message.method === 'Network.getResponseBody') {
      return { body: 'x'.repeat(10_000), base64Encoded: false }
    }
    return {}
  })
  socket.event(
    'Network.requestWillBeSent',
    {
      requestId: 'R1',
      timestamp: 1,
      request: { method: 'GET', url: `https://example.test/?q=${'a'.repeat(10_000)}` },
    },
    session.sessionId,
  )
  const list = session.networkList({ limit: 100, maxBytes: 1000 })
  assert.ok(Buffer.byteLength(JSON.stringify(list), 'utf8') <= 1000)
  const detail = await session.networkDetail(1, { maxTotalBytes: 1000 })
  assert.ok(Buffer.byteLength(JSON.stringify(detail), 'utf8') <= 1000)
})

test('settleMs is finite and bounded', () => {
  assert.equal(indexTest.resolveSettleMs(undefined), 400)
  assert.equal(indexTest.resolveSettleMs(250), 250)
  assert.throws(() => indexTest.resolveSettleMs(Infinity), /settleMs/)
  assert.throws(() => indexTest.resolveSettleMs(-1), /settleMs/)
  assert.throws(() => indexTest.resolveSettleMs(20_000), /settleMs/)
})

test('HTTP route enforces source, method, content type and remapped discovery', async () => {
  const routes = new Map()
  const disposers = []
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject() {},
    logger: { warn() {} },
  }
  apply(ctx, { routePath: '/custom-cdp', autoConnect: false })
  assert.ok(routes.has('/custom-cdp'))
  assert.ok(routes.has('/api/dsh-cdp'))
  const invoke = async (path, req) => {
    const res = {
      status: null,
      body: null,
      writeHead(status) {
        this.status = status
      },
      end(body) {
        this.body = body
      },
    }
    await routes.get(path).handler(req, res)
    return { status: res.status, body: JSON.parse(res.body) }
  }
  try {
    const discovery = await invoke('/api/dsh-cdp', {
      method: 'GET',
      url: '/api/dsh-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080' },
    })
    assert.equal(discovery.status, 200)
    assert.equal(discovery.body.routePath, '/custom-cdp')
    assert.equal(discovery.body.idleDisconnectMs, 1_800_000)

    const blocked = await invoke('/custom-cdp', {
      method: 'GET',
      url: '/custom-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', origin: 'http://evil.example' },
    })
    assert.equal(blocked.status, 403)

    const getStop = await invoke('/custom-cdp', {
      method: 'GET',
      url: '/custom-cdp?cmd=stop',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(getStop.status, 405)

    const status = await invoke('/custom-cdp', {
      method: 'GET',
      url: '/custom-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
    })
    assert.equal(status.status, 200)
    assert.equal(status.body.status.routePath, '/custom-cdp')
    assert.equal(status.body.status.idleDisconnectMs, 1_800_000)

    const plain = await invoke('/custom-cdp', {
      method: 'POST',
      url: '/custom-cdp?cmd=status',
      headers: { host: '127.0.0.1:3080', 'content-type': 'text/plain' },
    })
    assert.equal(plain.status, 415)
  } finally {
    for (const dispose of disposers) await dispose()
  }
})

test('client discovers a remapped route and releases its locale registration', async () => {
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  let loaded = null
  globalThis.window = {
    __ModuleLoader__: {
      load(registration) {
        loaded = registration.factory(() => ({
          useState: () => [null, () => {}],
          useEffect: () => {},
          useLayoutEffect: () => {},
          useCallback: (fn) => fn,
          useRef: () => ({ current: null }),
        }))
      },
    },
  }
  try {
    await import('../lib/client.js?review-client-test')
    assert.notEqual(loaded, null)
    const effects = []
    const localeRegistrations = []
    const ctx = {
      effect(fn, label) {
        const dispose = fn()
        effects.push({ label, dispose })
        return dispose
      },
      locale: {
        register(namespace) {
          localeRegistrations.push(namespace)
          return () => localeRegistrations.push(`disposed:${namespace}`)
        },
      },
      slots: {
        inject() {},
        register() {
          return () => {}
        },
      },
    }
    loaded.apply(ctx)
    assert.deepEqual(localeRegistrations, ['dsh-cdp'])
    const localeEffect = effects.find((entry) => entry.label === 'dsh-cdp: locale')
    assert.ok(localeEffect)
    localeEffect.dispose()
    assert.deepEqual(localeRegistrations, ['dsh-cdp', 'disposed:dsh-cdp'])

    const calls = []
    globalThis.fetch = async (url) => {
      calls.push(url)
      if (calls.length === 1) {
        return { async json() { return { ok: true, routePath: '/custom-cdp', idleDisconnectMs: 123_000 } } }
      }
      return {
        async json() {
          return {
            ok: true,
            status: { state: 'connected', routePath: '/custom-cdp', idleDisconnectMs: 123_000 },
          }
        },
      }
    }
    await loaded.__test.store.refresh()
    assert.deepEqual(calls, ['/api/dsh-cdp?cmd=status', '/custom-cdp?cmd=status'])
    assert.equal(loaded.__test.store.route, '/custom-cdp')
    assert.equal(loaded.__test.store.status.state, 'connected')
    assert.equal(loaded.__test.store.status.idleDisconnectMs, 123_000)
  } finally {
    globalThis.window = previousWindow
    globalThis.fetch = previousFetch
  }
})
