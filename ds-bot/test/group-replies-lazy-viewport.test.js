// GroupReplies viewport gate: offscreen historical rounds must not fire group-rows,
// room-progress polls, or compressed-preview recovery until they come near the viewport,
// then load once and reuse the settled row cache across remounts.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const flush = () => new Promise(resolve => setImmediate(resolve))
const FAR_RECT = { top: 3000, bottom: 3160, left: 0, right: 400 }
const NEAR_RECT = { top: 100, bottom: 260, left: 0, right: 400 }

function makeStatefulReact(defaultRect) {
  const states = []
  const refs = []
  const effectSlots = []
  const layoutSlots = []
  let stateIdx = 0
  let refIdx = 0
  let effectIdx = 0
  let layoutIdx = 0
  let pendingEffects = []
  let pendingLayout = []
  let root = null
  let dirty = false
  let rendering = false
  let committing = false

  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b)
    && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const schedule = () => {
    dirty = true
    if (rendering || committing) return
    renderRoot()
  }
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => {
      if (props?.ref && typeof props.ref === 'object') {
        const node = {
          parentElement: null,
          getBoundingClientRect: () => defaultRect,
        }
        props.ref.current = node
      }
      return { type, props: { ...props, children: children.flat(Infinity) } }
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
    useRef: (initial) => {
      const index = refIdx
      refIdx += 1
      if (!(index in refs)) refs[index] = { current: initial }
      return refs[index]
    },
    useState: (initial) => {
      const index = stateIdx
      stateIdx += 1
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (value) => {
        const next = typeof value === 'function' ? value(states[index]) : value
        if (Object.is(next, states[index])) return
        states[index] = next
        schedule()
      }]
    },
    useEffect: (effect, deps) => {
      const index = effectIdx
      effectIdx += 1
      const slot = effectSlots[index]
      if (slot && sameDeps(slot.deps, deps)) return
      pendingEffects.push({ index, effect, deps })
    },
    useLayoutEffect: (effect, deps) => {
      const index = layoutIdx
      layoutIdx += 1
      const slot = layoutSlots[index]
      if (slot && sameDeps(slot.deps, deps)) return
      pendingLayout.push({ index, effect, deps })
    },
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  }
  const commit = () => {
    committing = true
    for (const { index, effect, deps } of pendingLayout.splice(0)) {
      layoutSlots[index]?.cleanup?.()
      const cleanup = effect()
      layoutSlots[index] = { cleanup: typeof cleanup === 'function' ? cleanup : undefined, deps }
    }
    for (const { index, effect, deps } of pendingEffects.splice(0)) {
      effectSlots[index]?.cleanup?.()
      const cleanup = effect()
      effectSlots[index] = { cleanup: typeof cleanup === 'function' ? cleanup : undefined, deps }
    }
    committing = false
  }
  const renderRoot = () => {
    if (!root) return
    let passes = 0
    do {
      dirty = false
      rendering = true
      stateIdx = 0
      refIdx = 0
      effectIdx = 0
      layoutIdx = 0
      pendingEffects = []
      pendingLayout = []
      root.tree = root.component(root.props)
      rendering = false
      commit()
    } while (dirty && (passes += 1) < 20)
  }
  return {
    react,
    mount(component, props) {
      root = { component, props, tree: null }
      renderRoot()
      return {
        get tree() { return root?.tree },
        rerender(next) {
          if (!root) return
          if (next) root.props = next
          dirty = true
          renderRoot()
        },
        unmount() {
          for (const slot of layoutSlots) slot?.cleanup?.()
          for (const slot of effectSlots) slot?.cleanup?.()
          root = null
          states.length = 0
          refs.length = 0
          effectSlots.length = 0
          layoutSlots.length = 0
        },
      }
    },
  }
}

async function loadGroupReplies({ defaultRect = FAR_RECT } = {}) {
  const bundled = await build({
    stdin: {
      contents: "export { GroupReplies, settledRows } from './src/client/transcript-grouping.js'",
      resolveDir: PLUGIN,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const observers = []
  class FakeIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback
      this.options = options
      this.targets = new Set()
      this.disconnected = false
      observers.push(this)
    }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.disconnected = true; this.targets.clear() }
    emit(target, isIntersecting) { this.callback([{ target, isIntersecting }]) }
  }
  const timers = new Map()
  let timerSeq = 0
  const doc = { hidden: false, documentElement: { clientHeight: 800, dataset: {} } }
  const win = { innerHeight: 800 }
  const mod = { exports: {} }
  const mini = makeStatefulReact(defaultRect)
  const platform = {
    react: mini.react,
    'react-dom': { createPortal: node => node },
    '@deepseek-ai/dsh-client-ui-primitives': {
      MarkdownText: ({ text }) => text,
      writeClipboard: () => Promise.resolve(true),
    },
  }
  runInNewContext(bundled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    window: win,
    document: doc,
    IntersectionObserver: FakeIntersectionObserver,
    queueMicrotask,
    setImmediate,
    setTimeout: (fn, ms) => {
      const id = (timerSeq += 1)
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout: (id) => { timers.delete(id) },
    AbortController,
    AbortSignal,
    console,
    require: (name) => {
      if (name in platform) return platform[name]
      throw new Error(`unexpected require ${name}`)
    },
  })
  return { api: mod.exports, mount: mini.mount, observers, timers }
}

function find(node, match) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, match)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (!node || typeof node !== 'object') return undefined
  if (match(node)) return node
  return find(node.props?.children, match)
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

function props(parts, over = {}) {
  return {
    sessionId: 'room',
    callId: 'call-1',
    done: true,
    content: '',
    roster,
    actions: {},
    parts,
    ...over,
  }
}

function makeParts() {
  return {
    GroupMessage: function GroupMessage() { return null },
    EarlierUser: function EarlierUser() { return null },
    Shimmer: function Shimmer() { return null },
    workPhrase: () => '',
  }
}

test('offscreen GroupReplies waits for the viewport before fetching or rendering rows', async () => {
  const { api, mount, observers } = await loadGroupReplies({ defaultRect: FAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  const calls = []
  const actions = {
    roomProgress: async () => { throw new Error('settled rows must not poll progress') },
    groupRows: async (...args) => {
      calls.push(args)
      return { rows: [{ botId: 'writer', text: 'History' }], open: false, active: false }
    },
  }
  const mounted = mount(api.GroupReplies, props(parts, { content: [{ type: 'text', text: JSON.stringify({ from: 10, to: 12 }) }], actions }))
  await flush()
  assert.equal(calls.length, 0, 'offscreen row makes no group-rows request')
  const placeholder = find(mounted.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder, 'offscreen row shows a placeholder')
  assert.equal(placeholder.props.style.height, 160)
  assert.equal(find(mounted.tree, node => node.type === parts.GroupMessage), undefined, 'offscreen row renders no messages')
  assert.equal(observers.length, 1)
  const observer = observers[0]
  assert.equal(observer.options.rootMargin, '600px 0px')
  const node = placeholder.props.ref.current
  assert.ok(observer.targets.has(node))

  observer.emit(node, false)
  await flush()
  assert.equal(calls.length, 0, 'a non-intersecting event keeps the row offscreen')

  observer.emit(node, true)
  await flush()
  assert.equal(calls.length, 1, 'the row fetches once when it comes near')
  assert.deepEqual(calls[0], ['room', 10, 12, undefined])
  assert.equal(observer.disconnected, true, 'the one-shot observer is released')
  const message = find(mounted.tree, item => item.type === parts.GroupMessage)
  assert.ok(message, 'the near row renders its messages')
  assert.deepEqual(Array.from(message.props.texts), ['History'])
  mounted.rerender()
  await flush()
  assert.equal(calls.length, 1, 'staying near keeps the loaded row without another request')
  mounted.unmount()
})

test('a cached closed range renders when near without refetching after remount', async () => {
  const { api, mount, observers } = await loadGroupReplies({ defaultRect: FAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  api.settledRows.set('room:10:12:', {
    rows: [{ botId: 'writer', text: 'Cached history' }],
    open: false,
    active: false,
  })
  let calls = 0
  const actions = {
    roomProgress: async () => [],
    groupRows: async () => { calls += 1; return { rows: [], open: false, active: false } },
  }
  const mounted = mount(api.GroupReplies, props(parts, { content: [{ type: 'text', text: JSON.stringify({ from: 10, to: 12 }) }], actions }))
  await flush()
  assert.equal(calls, 0)
  assert.equal(find(mounted.tree, node => node.type === parts.GroupMessage), undefined)
  const placeholder = find(mounted.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder)
  observers[0].emit(placeholder.props.ref.current, true)
  await flush()
  assert.equal(calls, 0, 'a cached closed range does not ask the host again')
  const message = find(mounted.tree, item => item.type === parts.GroupMessage)
  assert.ok(message)
  assert.deepEqual(Array.from(message.props.texts), ['Cached history'])
  mounted.unmount()
})

test('summarized replies fold while the round is still active, and summary-less rows stay full', async () => {
  const { api, mount, observers, timers } = await loadGroupReplies({ defaultRect: FAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  let active = true
  let rowsCalls = 0
  const actions = {
    roomProgress: async () => { throw new Error('settled relay row polls group rows, not room progress') },
    groupRows: async () => {
      rowsCalls += 1
      return {
        rows: [
          { botId: 'writer', text: 'Summary\n\nFull detail', summary: 'Summary', roomSeq: 5 },
          { botId: 'writer', text: 'Interim progress without summary', roomSeq: 6 },
        ],
        open: true,
        active,
      }
    },
  }
  const mounted = mount(api.GroupReplies, props(parts, {
    content: [{ type: 'text', text: JSON.stringify({ from: 10, anchor: 'round-a' }) }],
    actions,
  }))
  await flush()
  const placeholder = find(mounted.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder)
  observers.at(-1).emit(placeholder.props.ref.current, true)
  await flush()
  assert.equal(rowsCalls, 1)
  const liveMessage = () => find(mounted.tree, item => item.type === parts.GroupMessage)
  assert.deepEqual(
    Array.from(liveMessage().props.summaries),
    ['Summary', undefined],
    'active round folds rows that already carry a summary and leaves summary-less rows expanded',
  )
  assert.deepEqual(Array.from(liveMessage().props.texts), ['Summary\n\nFull detail', 'Interim progress without summary'])

  active = false
  const pending = [...timers.entries()].at(-1)
  assert.ok(pending, 'the open round keeps polling for its finish')
  timers.delete(pending[0])
  await pending[1].fn()
  await flush()
  assert.equal(rowsCalls, 2)
  assert.deepEqual(Array.from(liveMessage().props.summaries), ['Summary', undefined], 'summaries stay aligned after the round finishes')
  mounted.unmount()
  assert.equal(timers.size, 0)
})

test('offscreen unsettled and legacy-preview rows defer their subscriptions until near', async () => {
  const { api, mount, observers, timers } = await loadGroupReplies({ defaultRect: FAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()

  // Unsettled row: no room-progress poll while offscreen.
  let progressCalls = 0
  const liveActions = {
    roomProgress: async () => {
      progressCalls += 1
      return [{ callId: 'call-live', replies: [{ botId: 'writer', text: 'Live reply' }], speaking: [] }]
    },
    openGroupActivity() {},
  }
  const live = mount(api.GroupReplies, props(parts, { callId: 'call-live', done: false, content: '', actions: liveActions }))
  await flush()
  assert.equal(progressCalls, 0, 'offscreen unsettled row does not poll room progress')
  let placeholder = find(live.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder)
  observers.at(-1).emit(placeholder.props.ref.current, true)
  await flush()
  assert.equal(progressCalls, 1, 'the near unsettled row starts one shared poller')
  const liveMessage = find(live.tree, item => item.type === parts.GroupMessage)
  assert.ok(liveMessage)
  assert.deepEqual(Array.from(liveMessage.props.texts), ['Live reply'])
  assert.deepEqual(Array.from(liveMessage.props.summaries), [undefined], 'summary-less live progress stays full')
  live.unmount()
  assert.equal(timers.size, 0, 'unmounting the near row clears its poller timer')

  // Live progress rows with a persisted summary fold; rows without one stay full.
  const layeredLive = mount(api.GroupReplies, props(parts, {
    callId: 'call-live',
    done: false,
    content: '',
    actions: {
      roomProgress: async () => [{
        callId: 'call-live',
        replies: [
          { botId: 'writer', text: 'Summary\n\nFull detail', summary: 'Summary' },
          { botId: 'writer', text: 'Live progress without summary' },
        ],
        speaking: [],
      }],
      openGroupActivity() {},
    },
  }))
  await flush()
  placeholder = find(layeredLive.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder)
  observers.at(-1).emit(placeholder.props.ref.current, true)
  await flush()
  const streamingMessage = find(layeredLive.tree, item => item.type === parts.GroupMessage)
  assert.ok(streamingMessage)
  assert.deepEqual(Array.from(streamingMessage.props.summaries), ['Summary', undefined], 'live rows fold only when a summary exists')
  layeredLive.unmount()
  assert.equal(timers.size, 0)

  // Legacy compressed-preview result: no groupRelayReplies call while offscreen.
  let recoveryCalls = 0
  const previewActions = {
    groupRows: async () => ({ rows: [], open: false, active: false }),
    groupRelayReplies: async (sessionId, preview) => {
      recoveryCalls += 1
      assert.equal(sessionId, 'room')
      assert.equal(preview, '{"replies":[{"botId":"writer","text":"Preview"}]}')
      return [{ botId: 'writer', text: 'Recovered reply' }]
    },
  }
  const previewContent = '{"replies":[{"botId":"writer","text":"Preview"}]}\n\n[save-token #abc123 compressed: 100 -> 50 bytes]'
  const legacy = mount(api.GroupReplies, props(parts, { content: [{ type: 'text', text: previewContent }], actions: previewActions }))
  await flush()
  assert.equal(recoveryCalls, 0, 'offscreen compressed preview does not recover rows')
  placeholder = find(legacy.tree, node => node.props?.className === 'bt-group-replies-placeholder')
  assert.ok(placeholder)
  observers.at(-1).emit(placeholder.props.ref.current, true)
  await flush()
  assert.equal(recoveryCalls, 1, 'the near compressed preview recovers rows once')
  const recoveredMessage = find(legacy.tree, item => item.type === parts.GroupMessage)
  assert.ok(recoveredMessage)
  assert.deepEqual(Array.from(recoveredMessage.props.texts), ['Recovered reply'])
  legacy.unmount()
})

test('a row already near the viewport loads immediately without an observer wait', async () => {
  const { api, mount, observers } = await loadGroupReplies({ defaultRect: NEAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  const calls = []
  const actions = {
    roomProgress: async () => [],
    groupRows: async (...args) => {
      calls.push(args)
      return { rows: [{ botId: 'writer', text: 'Near reply' }], open: false, active: false }
    },
  }
  const mounted = mount(api.GroupReplies, props(parts, { content: [{ type: 'text', text: JSON.stringify({ from: 20, to: 22 }) }], actions }))
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(find(mounted.tree, node => node.props?.className === 'bt-group-replies-placeholder'), undefined)
  const message = find(mounted.tree, item => item.type === parts.GroupMessage)
  assert.ok(message)
  assert.deepEqual(Array.from(message.props.texts), ['Near reply'])
  assert.equal(observers.length, 0, 'a visible row never creates an observer')
  mounted.unmount()
})

test('a settled open range does not refetch when the quiet scope activates, but a new roster revision does', async () => {
  const { api, mount, timers } = await loadGroupReplies({ defaultRect: NEAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  const calls = []
  const actions = {
    roomProgress: async () => [],
    groupRows: async (...args) => {
      calls.push(args)
      return { rows: [{ botId: 'writer', text: 'Settled' }], open: true, active: false, speaking: [] }
    },
  }
  const base = props(parts, { content: [{ type: 'text', text: JSON.stringify({ from: 30, to: 34 }) }], actions })
  const mounted = mount(api.GroupReplies, base)
  await flush()
  assert.equal(calls.length, 1, 'first open settles and flips into the quiet scope')
  mounted.rerender()
  await flush()
  assert.equal(calls.length, 1, 'entering the same quiet revision does not refetch the same range')
  assert.equal(timers.size, 0, 'a settled quiet row schedules no poll')
  mounted.rerender({ ...base, roster: { ...roster, revision: 2 } })
  await flush()
  assert.equal(calls.length, 2, 'a new roster revision still refreshes the quiet range')
  mounted.unmount()
})

test('row summaries line up with their reply texts and legacy rows carry none', async () => {
  const { api, mount } = await loadGroupReplies({ defaultRect: NEAR_RECT })
  api.settledRows.clear()
  const parts = makeParts()
  const actions = {
    roomProgress: async () => [],
    groupRows: async () => ({
      rows: [
        { botId: 'writer', text: 'Summary line\n\nDetail line', summary: 'Summary line' },
        { botId: 'writer', text: 'Older plain reply' },
      ],
      open: false,
      active: false,
    }),
  }
  const mounted = mount(api.GroupReplies, props(parts, { content: [{ type: 'text', text: JSON.stringify({ from: 40, to: 42 }) }], actions }))
  await flush()
  const message = find(mounted.tree, item => item.type === parts.GroupMessage)
  assert.ok(message)
  assert.deepEqual(Array.from(message.props.texts), ['Summary line\n\nDetail line', 'Older plain reply'])
  assert.deepEqual(Array.from(message.props.summaries), ['Summary line', undefined])
  mounted.unmount()
})
