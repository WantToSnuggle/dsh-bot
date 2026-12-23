// Regression coverage for message jumps into offscreen lazy GroupReplies:
// a View result / palette target inside a historical round must wake and load that
// round (or use its settled cache), wait for it to mount, and highlight the row,
// while other offscreen rounds in the same room stay untouched.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const flush = () => new Promise(resolve => setImmediate(resolve))
const FAR_RECT = { top: 3000, bottom: 3160, left: 0, right: 400 }

function makeRoomReact(defaultRect) {
  const instances = new Map()
  let root = null
  let tree = null
  let dirty = false
  let rendering = false
  let committing = false
  let active = null
  let layoutQueue = []
  let effectQueue = []

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const schedule = () => {
    dirty = true
    if (rendering || committing) return
    renderRoot()
  }
  const slot = (init) => {
    const index = active.idx
    active.idx += 1
    if (!(index in active.hooks)) active.hooks[index] = init()
    return active.hooks[index]
  }
  const useEffect = (kind, effect, deps) => {
    const hook = slot(() => ({ deps: undefined, cleanup: undefined }))
    if (deps !== undefined && sameDeps(hook.deps, deps)) return
    const run = () => {
      if (typeof hook.cleanup === 'function') hook.cleanup()
      hook.deps = deps
      const cleanup = effect()
      hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
    if (kind === 'layout') active.pendingLayout.push(run)
    else active.pendingEffects.push(run)
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => {
      if (props?.ref && typeof props.ref === 'object') {
        props.ref.current = { parentElement: null, childNodes: [], closest: () => null, querySelector: () => null, querySelectorAll: () => [], getBoundingClientRect: () => defaultRect }
      }
      return { type, props: { ...props, children: children.flat(Infinity) }, key: props?.key }
    },
    createContext: (initial) => {
      const ctx = { value: initial }
      ctx.Provider = ({ value, children }) => { ctx.value = value; return children }
      return ctx
    },
    useContext: ctx => ctx.value,
    useId: () => 'test-id',
    useCallback: fn => fn,
    useMemo: make => make(),
    memo: fn => fn,
    useRef: (initial) => slot(() => ({ current: initial })),
    useState: (initial) => {
      const hook = slot(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [hook.value, (value) => {
        const next = typeof value === 'function' ? value(hook.value) : value
        if (Object.is(next, hook.value)) return
        hook.value = next
        schedule()
      }]
    },
    useEffect: (effect, deps) => useEffect('effect', effect, deps),
    useLayoutEffect: (effect, deps) => useEffect('layout', effect, deps),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }

  const renderNode = (node, path, seen) => {
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}[${index}]`, seen))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.key ?? ''}`
      seen.add(key)
      let instance = instances.get(key)
      if (!instance) {
        instance = { hooks: [], idx: 0, pendingLayout: [], pendingEffects: [] }
        instances.set(key, instance)
      }
      const previous = active
      active = instance
      instance.idx = 0
      instance.pendingLayout = []
      instance.pendingEffects = []
      let out
      try {
        out = node.type(node.props)
      } finally {
        active = previous
      }
      const expanded = renderNode(out, key, seen)
      layoutQueue.push(...instance.pendingLayout)
      effectQueue.push(...instance.pendingEffects)
      return expanded
    }
    const children = node.props?.children ?? node.children ?? []
    return {
      ...node,
      props: {
        ...node.props,
        children: renderNode(children, `${path}/${node.type ?? 'node'}`, seen),
      },
    }
  }

  const cleanupInstance = (instance) => {
    for (const hook of instance.hooks) {
      if (hook && typeof hook.cleanup === 'function') hook.cleanup()
    }
  }
  const renderRoot = () => {
    if (!root) return
    let passes = 0
    do {
      dirty = false
      rendering = true
      layoutQueue = []
      effectQueue = []
      const seen = new Set()
      tree = renderNode({ type: root.component, props: root.props, key: '' }, 'root', seen)
      const stale = []
      for (const key of instances.keys()) {
        if (!seen.has(key)) stale.push(key)
      }
      for (const key of stale) {
        cleanupInstance(instances.get(key))
        instances.delete(key)
      }
      rendering = false
      committing = true
      for (const run of layoutQueue) run()
      for (const run of effectQueue) run()
      committing = false
    } while (dirty && (passes += 1) < 20)
  }

  return {
    react,
    mount(component, props) {
      root = { component, props }
      renderRoot()
      return {
        get tree() { return tree },
        unmount() {
          for (const instance of instances.values()) cleanupInstance(instance)
          instances.clear()
          root = null
          tree = null
        },
      }
    },
  }
}

function makeClock() {
  let now = 0
  let seq = 0
  const timers = new Map()
  const setTimeout = (fn, ms = 0) => {
    const id = (seq += 1)
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn })
    return id
  }
  const clearTimeout = (id) => { timers.delete(id) }
  const advance = async (ms) => {
    const until = now + ms
    for (;;) {
      let nextId = null
      let nextTask = null
      for (const [id, task] of timers) {
        if (task.at > until) continue
        if (nextTask === null || task.at < nextTask.at || (task.at === nextTask.at && id < nextId)) {
          nextId = id
          nextTask = task
        }
      }
      if (nextTask === null) break
      timers.delete(nextId)
      now = Math.max(now, nextTask.at)
      nextTask.fn()
      await flush()
    }
    now = until
    await flush()
  }
  return { setTimeout, clearTimeout, advance, now: () => now }
}

async function loadLazyJump({ defaultRect = FAR_RECT } = {}) {
  const bundled = await build({
    stdin: {
      contents: `
        export { GroupReplies, settledRows } from './src/client/transcript-grouping.js'
        export { jumpToMessageThroughHistory, messageAnchor, messageJumpTarget } from './src/client/message-jump.js'
      `,
      resolveDir: PLUGIN,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const clock = makeClock()
  const RealDate = Date
  class FakeDate extends RealDate {
    constructor(...args) {
      super(...(args.length > 0 ? args : [clock.now()]))
    }
    static now() { return clock.now() }
  }
  const observers = []
  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback
      this.options = options
      this.targets = new Set()
      observers.push(this)
    }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
  }
  const doc = { hidden: false, documentElement: { clientHeight: 800, dataset: {} } }
  const win = { innerHeight: 800 }
  const mini = makeRoomReact(defaultRect)
  const platform = {
    react: mini.react,
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': {
      MarkdownText: ({ text }) => text,
      writeClipboard: () => Promise.resolve(true),
    },
  }
  const mod = { exports: {} }
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    window: win,
    document: doc,
    IntersectionObserver: FakeIntersectionObserver,
    queueMicrotask,
    setImmediate,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    Date: FakeDate,
    AbortController,
    AbortSignal,
    console,
    require: (name) => {
      if (name in platform) return platform[name]
      throw new Error(`unexpected require ${name}`)
    },
  })
  return { api: mod.exports, mount: mini.mount, clock, observers }
}

function makeDom(getTree, events) {
  const wrappers = new WeakMap()
  const collect = (node, out = []) => {
    if (Array.isArray(node)) {
      for (const child of node) collect(child, out)
      return out
    }
    if (!node || typeof node !== 'object') return out
    if (typeof node.props?.['data-bt-message-id'] === 'string') out.push(node)
    collect(node.props?.children, out)
    return out
  }
  const wrap = (node) => {
    let row = wrappers.get(node)
    if (row) return row
    const props = node.props ?? {}
    const classes = new Set()
    row = {
      getAttribute: name => (props[name] === undefined ? null : String(props[name])),
      textContent: Array.isArray(props.children) ? props.children.join('') : String(props.children ?? ''),
      querySelector: () => null,
      querySelectorAll: () => [],
      scrollIntoView(options) { events.scrolls.push({ id: props['data-bt-message-id'], ids: props['data-bt-message-ids'], options }) },
      classList: {
        add(name) {
          classes.add(name)
          if (name === 'bt-message-jump') events.highlights.push({ id: props['data-bt-message-id'], ids: props['data-bt-message-ids'] })
        },
        remove(name) { classes.delete(name) },
        contains: name => classes.has(name),
      },
      getBoundingClientRect: () => ({ top: 100, bottom: 140, left: 0, right: 400 }),
      ownerDocument: { defaultView: { innerHeight: 800 } },
      parentElement: null,
    }
    wrappers.set(node, row)
    return row
  }
  return {
    querySelectorAll(selector) {
      const rows = collect(getTree())
      let matched = rows
      if (selector === '[data-bt-message-session]') {
        matched = rows.filter(node => typeof node.props?.['data-bt-message-session'] === 'string')
      } else if (selector !== '[data-bt-message-id]') {
        const match = /^\[data-bt-message-turn="(-?\d+)"\]$/.exec(selector)
        matched = match ? rows.filter(node => String(node.props?.['data-bt-message-turn']) === match[1]) : []
      }
      return matched.map(wrap)
    },
  }
}

const writer = { id: 'writer', name: 'Writer', color: 'blue' }
const room = { id: 'room', name: 'Ops', members: ['writer'], admin: 'writer' }
const roster = {
  bots: [writer],
  byId: { writer },
  rooms: [room],
  roomsById: { room },
  revision: 1,
}
const pagingDone = { ready: () => true, hasMore: () => false, loading: () => false, loadOlder() {} }

function relayContent(range) {
  return [{ type: 'text', text: JSON.stringify(range) }]
}

function makeParts(api) {
  return {
    GroupMessage: ({ anchorSessionId, messageId, messageIds, texts }) => ({
      type: 'div',
      props: {
        className: 'bt-group-message-stub',
        ...api.messageAnchor(anchorSessionId, undefined, 'response', messageId, messageIds),
        texts,
        children: [Array.from(texts ?? []).join('|')],
      },
    }),
    EarlierUser: ({ row }) => ({
      type: 'div',
      props: { className: 'bt-earlier-user-stub', text: row?.text, children: [row?.text ?? ''] },
    }),
    Shimmer: () => null,
    workPhrase: () => '',
  }
}

function RowRoom({ rows }) {
  return rows.map(entry => ({
    type: entry.api.GroupReplies,
    key: entry.callId,
    props: {
      sessionId: 'room',
      callId: entry.callId,
      done: true,
      content: relayContent(entry.range),
      roster,
      actions: entry.actions,
      parts: entry.parts,
    },
  }))
}

const rowContains = (row, messageId) => row.id === messageId
  || (typeof row.ids === 'string' && row.ids.split(' ').includes(messageId))

const countPlaceholders = (node) => {
  let count = 0
  const walk = (value) => {
    if (Array.isArray(value)) { for (const child of value) walk(child); return }
    if (!value || typeof value !== 'object') return
    if (value.props?.className === 'bt-group-replies-placeholder') count += 1
    walk(value.props?.children)
  }
  walk(node)
  return count
}
const messageIdsInTree = (node) => {
  const ids = []
  const walk = (value) => {
    if (Array.isArray(value)) { for (const child of value) walk(child); return }
    if (!value || typeof value !== 'object') return
    if (typeof value.props?.['data-bt-message-id'] === 'string') ids.push(value.props['data-bt-message-id'])
    if (typeof value.props?.['data-bt-message-ids'] === 'string') ids.push(...value.props['data-bt-message-ids'].split(' '))
    walk(value.props?.children)
  }
  walk(node)
  return [...new Set(ids)]
}

test('View result jump activates only the offscreen GroupReplies range containing line:<seq>', async () => {
  const { api, mount, clock } = await loadLazyJump()
  api.settledRows.clear()
  const events = { scrolls: [], highlights: [] }
  const calls = []
  const actions = {
    roomProgress: async () => [],
    groupRows: async (...args) => {
      calls.push(args)
      await new Promise(resolve => clock.setTimeout(resolve, 160))
      return {
        rows: [
          { botId: 'writer', roomSeq: args[1], text: `First ${args[1]}`, time: 1 },
          { botId: 'writer', roomSeq: args[1] + 1, text: `Target ${args[1] + 1}`, time: 2 },
        ],
        open: false,
        active: false,
      }
    },
  }
  const parts = makeParts(api)
  const mounted = mount(RowRoom, {
    rows: [
      { api, callId: 'call-10', range: { from: 10 }, actions, parts },
      { api, callId: 'call-20', range: { from: 20 }, actions, parts },
    ],
  })
  await flush()
  assert.equal(calls.length, 0, 'opening the room leaves every offscreen range lazy')
  assert.equal(countPlaceholders(mounted.tree), 2)
  assert.deepEqual(messageIdsInTree(mounted.tree), [])

  const dom = makeDom(() => mounted.tree, events)
  const outcomes = []
  const target = api.messageJumpTarget('room', { group: true, role: 'response', messageId: 'line:21' })
  api.jumpToMessageThroughHistory(dom, target, () => 'room', () => true, pagingDone, {
    settleMs: 100,
    revealTimeoutMs: 2000,
    onFinished: outcome => outcomes.push(outcome),
  })
  await clock.advance(0)
  assert.deepEqual(calls, [['room', 20, undefined, undefined]], 'only the range containing line:21 wakes')
  await clock.advance(100)
  assert.deepEqual(outcomes, [], 'the jump waits past settleMs while the lazy row is still loading')
  assert.equal(calls.length, 1, 'the unrelated offscreen range still makes no request')
  await clock.advance(120)
  assert.deepEqual(outcomes, ['found'])
  assert.equal(calls.length, 1, 'the jump does not wake any other range')
  assert.equal(countPlaceholders(mounted.tree), 1, 'the unrelated offscreen range stays a placeholder')
  assert.deepEqual(messageIdsInTree(mounted.tree).sort(), ['line:20', 'line:21'])
  assert.ok(events.scrolls.some(item => rowContains(item, 'line:21')), 'the target row is scrolled into view')
  assert.equal(events.highlights.length, 1)
  assert.ok(rowContains(events.highlights[0], 'line:21'))
  mounted.unmount()
})

test('message search target in a cached offscreen GroupReplies renders without refetching', async () => {
  const { api, mount, clock } = await loadLazyJump()
  api.settledRows.clear()
  api.settledRows.set('room:30::', {
    rows: [
      { botId: 'writer', roomSeq: 30, text: 'Older reply', time: 1 },
      { botId: 'writer', roomSeq: 31, text: 'Needle result', time: 2 },
    ],
    open: false,
    active: false,
  })
  let calls = 0
  const actions = {
    roomProgress: async () => [],
    groupRows: async () => { calls += 1; return { rows: [], open: false, active: false } },
  }
  const parts = makeParts(api)
  const mounted = mount(RowRoom, {
    rows: [{ api, callId: 'call-30', range: { from: 30 }, actions, parts }],
  })
  await flush()
  assert.equal(calls, 0)
  assert.equal(countPlaceholders(mounted.tree), 1)
  assert.deepEqual(messageIdsInTree(mounted.tree), [])

  const events = { scrolls: [], highlights: [] }
  const dom = makeDom(() => mounted.tree, events)
  const outcomes = []
  const target = api.messageJumpTarget('room', {
    group: true,
    role: 'response',
    messageId: 'line:31',
    snippet: 'Needle result',
  })
  api.jumpToMessageThroughHistory(dom, target, () => 'room', () => true, pagingDone, {
    settleMs: 0,
    revealTimeoutMs: 2000,
    onFinished: outcome => outcomes.push(outcome),
  })
  await clock.advance(60)
  assert.equal(calls, 0, 'a cached offscreen range wakes without another group-rows request')
  assert.deepEqual(outcomes, ['found'])
  assert.equal(countPlaceholders(mounted.tree), 0)
  assert.deepEqual(messageIdsInTree(mounted.tree).sort(), ['line:30', 'line:31'])
  assert.ok(events.scrolls.some(item => rowContains(item, 'line:31')))
  assert.equal(events.highlights.length, 1)
  assert.ok(rowContains(events.highlights[0], 'line:31'))
  mounted.unmount()
})
