import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createProgressiveController,
  gateProgressive,
  isLiveNode,
  progressiveDecision,
  progressivePlan,
  progressiveSkeleton,
  ProgressiveSkeleton,
} from '../src/client/progressive-render.js'
import { createRoomHistoryController, roomHistoryPlan } from '../src/client/room-history.js'
import { findMessageRow, jumpToMessageThroughHistory, messageJumpTarget } from '../src/client/message-jump.js'
import { createSource } from '../src/client/sources.js'
import { CONVERSATION_CSS } from '../src/client/styles.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const node = (turn, overrides = {}) => ({
  kind: 'assistant-step',
  visibility: 'visible',
  location: { kind: 'turn', turn: { turn } },
  data: { blocks: [{ kind: 'text', text: `message ${turn}` }] },
  ...overrides,
})

const snapshotOf = (turns) => {
  const entries = turns.map(turn => [`n:${turn}`, node(turn)])
  const order = entries.map(([key]) => key)
  const map = new Map(entries)
  return {
    order,
    nodes: {
      get: key => map.get(key),
      values: () => map.values(),
      set: (key, value) => {
        if (!map.has(key)) order.push(key)
        map.set(key, value)
      },
      has: key => map.has(key),
    },
  }
}

const clockOf = () => {
  const state = {
    now: 0,
    seq: 1,
    timers: new Map(),
    frames: new Map(),
  }
  state.nowFn = () => state.now
  state.setTimeout = (fn, delay = 0) => {
    const id = state.seq++
    state.timers.set(id, { fn, due: state.now + Math.max(0, Number(delay) || 0) })
    return id
  }
  state.clearTimeout = (id) => { state.timers.delete(id) }
  state.requestAnimationFrame = (fn) => {
    const id = state.seq++
    state.frames.set(id, fn)
    return id
  }
  state.cancelAnimationFrame = (id) => { state.frames.delete(id) }
  state.flushFrame = () => {
    if (state.frames.size === 0) return false
    const entries = [...state.frames.values()]
    state.frames.clear()
    for (const fn of entries) fn(state.now)
    return true
  }
  state.flushTimers = () => {
    let ran = 0
    for (;;) {
      const due = [...state.timers.entries()]
        .filter(([, timer]) => timer.due <= state.now)
        .sort((a, b) => a[1].due - b[1].due)
      if (due.length === 0) break
      for (const [id, timer] of due) {
        if (!state.timers.has(id)) continue
        state.timers.delete(id)
        ran += 1
        timer.fn()
      }
    }
    return ran
  }
  state.advance = (ms) => {
    state.now += Math.max(0, ms)
    return state.flushTimers()
  }
  state.stepBatch = () => {
    state.flushFrame()
    state.flushTimers()
  }
  return state
}

const fakeResizeObserver = () => {
  const observers = []
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
      this.disconnected = false
      observers.push(this)
    }
    observe(target) {
      if (!this.disconnected) this.targets.add(target)
    }
    unobserve(target) {
      this.targets.delete(target)
    }
    disconnect() {
      this.disconnected = true
      this.targets.clear()
    }
    trigger() {
      if (!this.disconnected && this.targets.size > 0) {
        this.callback([...this.targets].map(target => ({ target })), this)
      }
    }
  }
  const active = () => observers.filter(observer => !observer.disconnected)
  return {
    ResizeObserver: FakeResizeObserver,
    active,
    targetCount: () => active().reduce((sum, observer) => sum + observer.targets.size, 0),
    trigger: () => {
      for (const observer of [...observers]) {
        if (!observer.disconnected) observer.trigger()
      }
    },
  }
}

const clampScroller = (env, { top, contentHeight, clientHeight = 500 }) => {
  let scrollTop = top
  let height = contentHeight
  Object.defineProperty(env.scroller, 'scrollHeight', { get: () => { env.metricsReads.height += 1; return height }, configurable: true })
  Object.defineProperty(env.scroller, 'clientHeight', { get: () => { env.metricsReads.client += 1; return clientHeight }, configurable: true })
  Object.defineProperty(env.scroller, 'scrollTop', {
    get: () => { env.metricsReads.top += 1; return scrollTop },
    set: (value) => {
      scrollTop = Math.max(0, Math.min(Number(value) || 0, Math.max(0, height - clientHeight)))
    },
    configurable: true,
  })
  return {
    setHeight: (value) => { height = value },
    setTop: (value) => { scrollTop = value },
    getHeight: () => height,
    getTop: () => scrollTop,
    gap: () => height - scrollTop - clientHeight,
  }
}

const rooms = {
  roomsById: {
    'room-1': { id: 'room-1', sessionId: 'room-1' },
    'room-2': { id: 'room-2', sessionId: 'room-2' },
  },
  bots: [{ id: 'bot-1', sessionId: 'bot-1' }],
}

const setupController = (t, {
  main = 'room-1',
  turns = [1, 2, 3, 4, 5, 6, 7, 8],
  expanded = false,
  snapshot = null,
  emptyTarget = false,
  roomHistoryState = null,
  viewportMargin = 40,
  mountHoldMs = 120,
  targetTimeoutMs = 500,
  resizeObserver = null,
  initialTop = 500,
} = {}) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="scroll" data-bt-scroll><div id="flow" data-bt-flow></div></div></body></html>', { url: 'http://localhost/' })
  const document = dom.window.document
  const flow = document.querySelector('#flow')
  flow.innerHTML = turns.map(turn => `<div class="flowItem" data-bt-flow-key="n:${turn}" data-chat-turn="${turn}"></div>`).join('')
  const scroller = document.querySelector('#scroll')
  const rectOf = (top, bottom = top + 40) => ({ top, bottom, left: 0, right: 320, width: 320, height: bottom - top, x: 0, y: top, toJSON() {} })
  scroller.getBoundingClientRect = () => rectOf(0, 500)
  for (const row of flow.querySelectorAll('.flowItem')) {
    row.getBoundingClientRect = () => rectOf(600 + Number(row.getAttribute('data-chat-turn')) * 10)
  }
  let scrollTop = initialTop
  let extraHeight = 0
  const baseHeight = 1000
  const metricsReads = { top: 0, height: 0, client: 0 }
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => { metricsReads.top += 1; return scrollTop },
    set: (value) => { scrollTop = Number(value) || 0 },
    configurable: true,
  })
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => { metricsReads.height += 1; return baseHeight + extraHeight },
    configurable: true,
  })
  Object.defineProperty(scroller, 'clientHeight', {
    get: () => { metricsReads.client += 1; return 500 },
    configurable: true,
  })
  const listenerCounts = new Map()
  const rawAdd = document.addEventListener.bind(document)
  const rawRemove = document.removeEventListener.bind(document)
  document.addEventListener = (type, listener, options) => {
    listenerCounts.set(type, (listenerCounts.get(type) ?? 0) + 1)
    return rawAdd(type, listener, options)
  }
  document.removeEventListener = (type, listener, options) => {
    listenerCounts.set(type, (listenerCounts.get(type) ?? 0) - 1)
    return rawRemove(type, listener, options)
  }
  const userListenerTypes = ['keydown', 'pointerdown', 'pointerup', 'pointercancel', 'touchmove', 'touchend', 'touchcancel']
  const userListeners = () => userListenerTypes.reduce((sum, type) => sum + (listenerCounts.get(type) ?? 0), 0)
  const clock = clockOf()
  const roster = createSource(rooms)
  const sessions = createSource({})
  const surface = createSource({ mode: 'bot' })
  const target1 = createSource(emptyTarget ? null : (snapshot ?? snapshotOf(turns)))
  const target2 = createSource(snapshotOf([1, 2]))
  const plan = roomHistoryPlan(target1.getSnapshot())
  const roomHistory = createSource(roomHistoryState ?? {
    active: true,
    sessionId: 'room-1',
    roomId: 'room-1',
    ready: true,
    expanded,
    hiddenTurns: plan?.hiddenTurns ?? new Set(),
    hiddenCount: plan?.hiddenCount ?? 0,
    foldable: plan?.foldable ?? false,
    totalTurns: plan?.totalTurns ?? 0,
  })
  let mainId = main
  const controller = createProgressiveController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    roomHistory,
    targetFor: id => id === 'room-1' ? target1 : id === 'room-2' ? target2 : undefined,
    document,
    now: clock.nowFn,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    viewportMargin,
    mountHoldMs,
    targetTimeoutMs,
    ...(resizeObserver ? { ResizeObserver: resizeObserver } : {}),
  })
  const moveRows = (map) => {
    for (const [turn, rect] of map) {
      const row = flow.querySelector(`[data-bt-flow-key="n:${turn}"]`)
      if (row) row.getBoundingClientRect = () => rectOf(rect.top, rect.bottom)
    }
  }
  const setScrollHeightExtra = (value) => { extraHeight = value }
  const getScrollTop = () => scrollTop
  const stop = controller.start()
  t.after(() => { stop(); dom.window.close() })
  return {
    dom,
    document,
    flow,
    scroller,
    roster,
    sessions,
    surface,
    target1,
    target2,
    roomHistory,
    controller,
    clock,
    stop,
    moveRows,
    setScrollHeightExtra,
    getScrollTop,
    metricsReads,
    resetMetricsReads: () => { metricsReads.top = 0; metricsReads.height = 0; metricsReads.client = 0 },
    scrollListeners: () => listenerCounts.get('scroll') ?? 0,
    wheelListeners: () => listenerCounts.get('wheel') ?? 0,
    userListeners,
    listenerCounts,
    setMain: (id) => { mainId = id },
    triggerRefresh: () => sessions.set({ tick: clock.now }),
  }
}

test('progressive plan and decision render skeleton first, hidden turns stay hidden, active turns show', () => {
  const snap = snapshotOf([1, 2, 3, 4, 5, 6, 7, 8])
  const plan = progressivePlan(snap)
  assert.deepEqual(plan.turns, [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(plan.recentTurns, [4, 5, 6, 7, 8])
  assert.equal(plan.hiddenCount, 3)
  assert.equal(plan.turnByKey.get('n:5'), 5)

  const base = {
    active: true,
    sessionId: 'room-1',
    roomId: 'room-1',
    ready: false,
    fallback: false,
    expanded: false,
    hiddenTurns: plan.hiddenTurns,
    activeTurns: new Set(),
    pendingCount: 5,
  }
  const recentNode = node(8)
  const hiddenNode = node(1)
  assert.equal(progressiveDecision(base, 'room-1', recentNode, 'assistant'), 'skeleton')
  assert.equal(progressiveDecision(base, 'room-1', hiddenNode, 'assistant'), 'hide')
  assert.equal(progressiveDecision(base, 'room-2', recentNode, 'assistant'), 'skeleton')
  assert.equal(progressiveDecision(base, 'room-2', recentNode, 'assistant'), 'skeleton')
  assert.equal(progressiveDecision({ ...base, expanded: true }, 'room-1', hiddenNode, 'assistant'), 'skeleton')
  const ready = { ...base, ready: true, activeTurns: new Set([8]) }
  assert.equal(progressiveDecision(ready, 'room-1', recentNode, 'assistant'), 'show')
  assert.equal(progressiveDecision(ready, 'room-1', node(7), 'assistant'), 'skeleton')
  assert.equal(progressiveDecision({ ...ready, fallback: true }, 'room-1', node(7), 'assistant'), 'show')
  const running = node(7, { data: { status: 'running', blocks: [] } })
  assert.equal(isLiveNode(running, 'assistant'), true)
  assert.equal(progressiveDecision(ready, 'room-1', running, 'assistant'), 'show')
  const runningTool = { kind: 'tool-call', visibility: 'visible', location: { kind: 'turn', turn: { turn: 7 } }, data: { root: { kind: 'tool-call', name: 'bash', phase: 'start' } } }
  assert.equal(progressiveDecision(ready, 'room-1', runningTool, 'tool'), 'show')
  const settledTool = { ...runningTool, data: { root: { kind: 'tool-result', name: 'bash', phase: 'result' } } }
  assert.equal(progressiveDecision(ready, 'room-1', settledTool, 'tool'), 'skeleton')

  const skeleton = progressiveSkeleton({ kind: 'user', data: { content: 'hello world' } }, 'user')
  assert.equal(skeleton.align, 'right')
  assert.ok(skeleton.height >= 34)
  const toolSkel = progressiveSkeleton({ kind: 'tool-call', data: { root: { kind: 'tool-call', name: 'group_relay' } } }, 'tool')
  assert.equal(toolSkel.height, 160)
  const rendered = ProgressiveSkeleton({ plan: skeleton, kind: 'user' })
  assert.equal(rendered.props['aria-hidden'], 'true')
  assert.equal(rendered.props['data-bt-progressive-skeleton'], 'user')
  assert.equal(rendered.props['data-bt-message-id'], undefined)

  const Inner = ({ node: n }) => n
  const Gated = gateProgressive(Inner, 'assistant')
  const roomState = {
    active: true,
    sessionId: 'room-1',
    roomId: 'room-1',
    ready: true,
    expanded: false,
    hiddenTurns: plan.hiddenTurns,
    hiddenCount: 3,
    foldable: true,
    totalTurns: 8,
  }
  const useRoomHistory = selector => selector(roomState)
  const props = (state, n = recentNode) => ({
    sessionId: 'room-1',
    node: n,
    useRoomHistory,
    useProgressive: selector => selector(state),
  })
  const hiddenOut = Gated(props(base, hiddenNode))
  assert.equal(hiddenOut, null)
  const skeletonOut = Gated(props(base))
  assert.equal(skeletonOut.type, ProgressiveSkeleton)
  assert.equal(skeletonOut.props.plan.height > 0, true)
  const shownOut = Gated(props(ready))
  assert.equal(shownOut.type, 'div')
  assert.equal(shownOut.props.className, 'bt-prog-reveal bt-prog-in')
  assert.equal(shownOut.props['data-bt-progressive-reveal'], 'assistant')
  assert.equal(shownOut.props.children.type, Inner)
  const otherChat = Gated({ sessionId: 'bot-1', node: recentNode, useRoomHistory })
  assert.equal(otherChat.type, Inner)
})

test('framework becomes ready before content; default recent window activates all visible turns in one batch', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  const activePublications = []
  env.controller.source.subscribe(() => {
    const state = read()
    if (state.activeTurns.size > 0) {
      activePublications.push({
        size: state.activeTurns.size,
        pending: state.pendingCount,
        turns: [...state.activeTurns].sort((a, b) => a - b),
      })
    }
  })
  assert.equal(read().active, true)
  assert.equal(read().ready, true)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  assert.equal(env.clock.frames.size, 1)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.clock.flushFrame(), true)
  assert.equal(env.clock.timers.size, 1)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(env.clock.flushTimers() >= 1, true)
  assert.deepEqual(activePublications, [{ size: 5, pending: 0, turns: [4, 5, 6, 7, 8] }], 'one publication / commit reveals the whole recent window')
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(read().expanded, false)
  for (const turn of [4, 5, 6, 7, 8]) {
    assert.equal(progressiveDecision(read(), 'room-1', node(turn), 'assistant'), 'show')
  }
  assert.equal(progressiveDecision(read(), 'room-1', node(1), 'assistant'), 'hide')
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1, 'sticky bottom monitor stays attached until the reader leaves the bottom')
  env.clock.stepBatch()
  assert.equal(activePublications.length, 1, 'no extra reveal frame or timer follows the single batch')
})

test('fewer than five recent turns all activate in the same single batch', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  const read = () => env.controller.source.getSnapshot()
  let activePublications = 0
  env.controller.source.subscribe(() => {
    if (read().activeTurns.size > 0) activePublications += 1
  })
  assert.equal(read().pendingCount, 3)
  assert.equal(read().activeTurns.size, 0)
  env.clock.flushFrame()
  assert.equal(read().activeTurns.size, 0)
  env.clock.flushTimers()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 2, 3])
  assert.equal(read().pendingCount, 0)
  assert.equal(activePublications, 1)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
})

test('slow rAF still activates the default recent window in one batch', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  let activePublications = 0
  env.controller.source.subscribe(() => {
    if (read().activeTurns.size > 0) activePublications += 1
  })
  env.clock.advance(200)
  assert.equal(env.clock.flushFrame(), true)
  assert.equal(env.clock.timers.size, 1)
  assert.equal(env.clock.flushTimers() >= 1, true)
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(activePublications, 1)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('slow rAF switches expanded old-history batches to timer pacing without changing order', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  const read = () => env.controller.source.getSnapshot()
  env.clock.advance(200)
  assert.equal(env.clock.flushFrame(), true)
  assert.equal(env.clock.flushTimers() >= 1, true)
  assert.deepEqual([...read().activeTurns], [8])
  assert.equal(env.clock.frames.size, 0)
  const order = [8]
  for (let i = 0; i < 7; i += 1) {
    assert.equal(env.clock.timers.size, 1)
    env.clock.advance(16)
    const active = [...read().activeTurns]
    order.push(active[active.length - 1])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4, 3, 2, 1])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('all five recent gates reveal with bt-prog-in while hooks stay unconditional', (t) => {
  const env = setupController(t)
  env.clock.stepBatch()
  const state = env.controller.source.getSnapshot()
  const roomState = env.roomHistory.getSnapshot()
  const Inner = ({ node: n }) => n
  const Gated = gateProgressive(Inner, 'assistant')
  const render = (progressiveState, turn) => {
    const calls = []
    const out = Gated({
      sessionId: 'room-1',
      node: node(turn),
      useRoomHistory: selector => {
        calls.push('room')
        return selector(roomState)
      },
      useProgressive: selector => {
        calls.push('progressive')
        return selector(progressiveState)
      },
    })
    return { out, calls }
  }
  for (const turn of [4, 5, 6, 7, 8]) {
    const { out, calls } = render(state, turn)
    assert.equal(out.type, 'div')
    assert.equal(out.props.className, 'bt-prog-reveal bt-prog-in')
    assert.equal(out.props['data-bt-progressive-reveal'], 'assistant')
    assert.deepEqual(calls, ['room', 'progressive'], `turn ${turn} calls both hooks once`)
  }
  const hidden = render(state, 1)
  assert.equal(hidden.out, null)
  assert.deepEqual(hidden.calls, ['room', 'progressive'], 'hidden renders still call both hooks')
  const skeleton = render({ ...state, activeTurns: new Set() }, 4)
  assert.equal(skeleton.out.type, ProgressiveSkeleton)
  assert.deepEqual(skeleton.calls, ['room', 'progressive'], 'skeleton renders still call both hooks')
  const fallback = render({ ...state, fallback: true }, 4)
  assert.equal(fallback.out.type, 'div')
  assert.equal(fallback.out.props.className, 'bt-prog-reveal bt-prog-in')
  assert.equal(fallback.out.props.children.type, Inner)
  assert.deepEqual(fallback.calls, ['room', 'progressive'], 'fallback renders still call both hooks')
  assert.ok(CONVERSATION_CSS.includes('.bt-prog-reveal,.bt-prog-in{display:block;min-width:0;animation:bt-prog-in '))
  assert.ok(CONVERSATION_CSS.includes('body:is([data-bt-effects=reduced],[data-bt-effects=off]) :is(.bt-prog-reveal,.bt-prog-in,.bt-room-history-label){animation:none}'))
  assert.ok(CONVERSATION_CSS.includes('.bt-prog-reveal,.bt-prog-in,.bt-room-history-label{animation:bt-fade-in .12s ease-out}'))
})

test('bottom anchoring keeps the scroller pinned after a batch grows content', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  const read = () => env.controller.source.getSnapshot()
  env.controller.source.subscribe(() => {
    env.setScrollHeightExtra(env.controller.source.getSnapshot().activeTurns.size * 100)
  })
  assert.equal(read().pendingCount, 3)
  env.clock.stepBatch()
  assert.equal(read().pendingCount, 0)
  assert.equal(env.getScrollTop(), 1300)
})

test('expanded old history prioritizes viewport then fills offscreen turns newest to oldest without scrolling', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  env.moveRows(new Map([
    [1, { top: 100, bottom: 140 }],
    [2, { top: 1000, bottom: 1040 }],
    [3, { top: 1300, bottom: 1340 }],
    [4, { top: 180, bottom: 220 }],
    [5, { top: 220, bottom: 260 }],
    [6, { top: 260, bottom: 300 }],
    [7, { top: 300, bottom: 340 }],
    [8, { top: 340, bottom: 380 }],
  ]))
  const read = () => env.controller.source.getSnapshot()
  const order = []
  for (let i = 0; i < 8; i += 1) {
    const before = new Set(read().activeTurns)
    env.clock.stepBatch()
    const added = [...read().activeTurns].filter(turn => !before.has(turn))
    assert.equal(added.length, 1, 'each batch yields after activating one turn')
    order.push(added[0])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4, 1, 3, 2])
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('scrolling preempts a queued background batch with viewport-priority turns', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  const read = () => env.controller.source.getSnapshot()
  env.clock.stepBatch()
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [7, 8])
  assert.equal(env.clock.frames.size, 1)

  env.moveRows(new Map([[2, { top: 100, bottom: 140 }]]))
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(env.clock.frames.size, 1)
  env.clock.stepBatch()
  assert.equal(read().activeTurns.has(2), true)
  assert.equal(read().activeTurns.has(6), false, 'queued offscreen turn yields to the newly visible turn')

  const rest = []
  while (read().pendingCount > 0) {
    const before = new Set(read().activeTurns)
    env.clock.stepBatch()
    rest.push([...read().activeTurns].find(turn => !before.has(turn)))
  }
  assert.deepEqual(rest, [6, 5, 4, 3, 1])
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('background old-history batches keep bottom scroll anchoring', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  const read = () => env.controller.source.getSnapshot()
  let contentHeight = 1000
  let top = 500
  Object.defineProperty(env.scroller, 'scrollHeight', { get: () => contentHeight, configurable: true })
  Object.defineProperty(env.scroller, 'scrollTop', {
    get: () => top,
    set: (value) => { top = Math.max(0, Math.min(Number(value) || 0, contentHeight - 500)) },
    configurable: true,
  })
  env.controller.source.subscribe(() => {
    contentHeight = 1000 + read().activeTurns.size * 100
  })
  for (let i = 0; i < 8; i += 1) env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(top, 1300)
  assert.equal(contentHeight - top - 500, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('near-bottom initial position stays pinned across skeleton-to-content growth', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 451, contentHeight: 1000 })
  assert.equal(scroll.gap(), 49)
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  for (let i = 0; i < 8; i += 1) {
    env.clock.stepBatch()
    assert.equal(scroll.gap(), 0, `batch ${i + 1} stays pinned to bottom`)
  }
  assert.equal(read().pendingCount, 0)
  assert.equal(scroll.getTop(), 1300)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
  assert.equal(env.wheelListeners(), 1)
})

test('near-bottom attach pins an early gap before the first batch', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 451, contentHeight: 1000 })
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 8)
  assert.equal(scroll.gap(), 49)
  observer.trigger()
  assert.equal(scroll.gap(), 0)
  assert.equal(scroll.getTop(), 500)
})

test('near-bottom attach reads scroll metrics once', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  assert.equal(env.metricsReads.top, 1)
  assert.equal(env.metricsReads.height, 1)
  assert.equal(env.metricsReads.client, 1)
})

test('a batch reads scroll metrics once for capture and once for restore', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  const read = () => env.controller.source.getSnapshot()
  env.controller.source.subscribe(() => {
    env.setScrollHeightExtra(read().activeTurns.size * 100)
  })
  env.resetMetricsReads()
  env.clock.stepBatch()
  assert.equal(read().pendingCount, 0)
  assert.equal(env.getScrollTop(), 1300)
  assert.equal(env.metricsReads.top, 2)
  assert.equal(env.metricsReads.height, 2)
  assert.equal(env.metricsReads.client, 2)
})

test('a scroll pin reads scroll metrics once', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.resetMetricsReads()
  scroll.setHeight(1500)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0)
  assert.equal(env.metricsReads.top, 1)
  assert.equal(env.metricsReads.height, 1)
  assert.equal(env.metricsReads.client, 1)
})

test('ResizeObserver pins the scroller when content grows asynchronously while at bottom', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  assert.equal(observer.active().length, 1)
  assert.equal(observer.active()[0].targets.has(env.flow), true)
  env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  scroll.setHeight(1600)
  assert.equal(scroll.gap(), 600)
  observer.trigger()
  assert.equal(scroll.gap(), 0)
  assert.equal(scroll.getTop(), 1100)
  while (read().pendingCount > 0) env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  assert.equal(observer.active().length, 1)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
  assert.equal(env.wheelListeners(), 1)
})

test('late layout growth after the final batch stays pinned until the user scrolls up', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  while (read().pendingCount > 0) env.clock.stepBatch()
  assert.equal(read().pendingCount, 0)
  assert.equal(scroll.gap(), 0)
  assert.equal(observer.active().length, 1)
  assert.equal(env.scrollListeners(), 1)
  scroll.setHeight(1700)
  assert.equal(scroll.gap(), 700)
  observer.trigger()
  assert.equal(scroll.gap(), 0, 'late lazy bubbles must not leave the reader above the bottom')
  assert.equal(scroll.getTop(), 1200)
  scroll.setTop(900)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  scroll.setHeight(1900)
  observer.trigger()
  assert.equal(scroll.gap(), 0, 'shell/browser scroll adjustment is still pinned while sticky')
  const wheel = new env.dom.window.Event('wheel', { bubbles: true, cancelable: true })
  Object.defineProperty(wheel, 'deltaY', { value: -120 })
  env.scroller.dispatchEvent(wheel)
  assert.equal(observer.active().length, 0)
  assert.equal(env.wheelListeners(), 0)
  assert.equal(env.scrollListeners(), 1, 'passive scroll listener remains to re-arm at the bottom')
  scroll.setTop(900)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  scroll.setHeight(2200)
  observer.trigger()
  assert.equal(scroll.getTop(), 900, 'after explicit scroll-up, later growth must not pull back')
  assert.equal(scroll.gap(), 800)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
})

test('pre-restore top position does not lock sticky bottom off before shell returns to bottom', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4], expanded: true, resizeObserver: observer.ResizeObserver, initialTop: 0 })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 0, contentHeight: 1000 })
  assert.equal(scroll.gap(), 500)
  observer.trigger()
  assert.equal(scroll.getTop(), 0, 'an initial top frame before shell restore must not be pinned')
  scroll.setTop(451)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0, 'shell near-bottom restore captures and pins sticky bottom')
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    assert.equal(scroll.gap(), 0)
  }
  assert.equal(scroll.getTop(), 900)
  assert.equal(observer.active().length, 1)
})

test('first batch at pre-restore top does not lock sticky off when shell restores near bottom later', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver, initialTop: 0 })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 0, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  env.clock.stepBatch()
  assert.equal(read().activeTurns.size, 1)
  assert.equal(scroll.getTop(), 0, 'first batch runs before the shell restores the scroller')
  assert.ok(scroll.gap() > 100)
  scroll.setTop(scroll.getHeight() - 500 - 49)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0, 'shell near-bottom restore arms sticky and pins')
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    assert.equal(scroll.gap(), 0)
  }
  assert.equal(observer.active().length, 1)
  assert.equal(env.scrollListeners(), 1)
  assert.equal(env.wheelListeners(), 1)
  scroll.setHeight(scroll.getHeight() + 400)
  assert.equal(scroll.gap(), 400)
  observer.trigger()
  assert.equal(scroll.gap(), 0, 'late lazy growth stays pinned after an early pre-restore batch')
})

test('scrolling back to bottom after an explicit scroll-up re-arms sticky for late growth', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  while (read().pendingCount > 0) env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  assert.equal(observer.active().length, 1)
  assert.equal(env.scrollListeners(), 1)
  assert.equal(env.wheelListeners(), 1)
  const wheel = new env.dom.window.Event('wheel', { bubbles: true, cancelable: true })
  Object.defineProperty(wheel, 'deltaY', { value: -120 })
  env.scroller.dispatchEvent(wheel)
  assert.equal(observer.active().length, 0)
  assert.equal(env.wheelListeners(), 0)
  assert.equal(env.userListeners(), 0)
  assert.equal(env.scrollListeners(), 1, 'passive listener stays for re-arm')
  scroll.setTop(600)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  scroll.setHeight(2000)
  observer.trigger()
  assert.equal(scroll.getTop(), 600, 'after scroll-up, growth must not pull back')
  scroll.setTop(1500)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0)
  assert.equal(observer.active().length, 1, 're-armed at bottom')
  assert.equal(env.wheelListeners(), 1)
  assert.ok(env.userListeners() > 0)
  scroll.setHeight(2400)
  observer.trigger()
  assert.equal(scroll.gap(), 0, 'late growth after re-arm stays pinned')
})

test('external turn-rail scroll releases sticky while shell anchor and content clicks stay pinned', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  while (read().pendingCount > 0) env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  const row = env.flow.querySelector('[data-bt-flow-key="n:1"]')
  row.dispatchEvent(new env.dom.window.Event('pointerdown', { bubbles: true }))
  row.dispatchEvent(new env.dom.window.Event('click', { bubbles: true }))
  const outside = env.document.createElement('button')
  outside.textContent = 'Composer action'
  env.document.body.appendChild(outside)
  outside.dispatchEvent(new env.dom.window.Event('pointerdown', { bubbles: true }))
  outside.dispatchEvent(new env.dom.window.Event('click', { bubbles: true }))
  scroll.setHeight(scroll.getHeight() + 200)
  scroll.setTop(scroll.getTop() - 150)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0, 'content clicks and shell anchor adjustments stay pinned')
  const rail = env.document.createElement('button')
  rail.textContent = 'Jump to turn 4'
  env.scroller.appendChild(rail)
  rail.dispatchEvent(new env.dom.window.Event('pointerdown', { bubbles: true }))
  scroll.setTop(700)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.getTop(), 700, 'turn-rail navigation is not pulled back')
  assert.equal(observer.active().length, 0)
  assert.equal(env.wheelListeners(), 0)
  assert.equal(env.scrollListeners(), 1)
  scroll.setHeight(scroll.getHeight() + 300)
  observer.trigger()
  assert.equal(scroll.getTop(), 700)
})

test('user scrolling up during background fill is not pulled back to bottom', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  env.clock.stepBatch()
  env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  scroll.setTop(650)
  const wheel = new env.dom.window.Event('wheel', { bubbles: true, cancelable: true })
  Object.defineProperty(wheel, 'deltaY', { value: -120 })
  env.scroller.dispatchEvent(wheel)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.getTop(), 650)
  for (let i = 0; i < 6; i += 1) {
    env.clock.stepBatch()
    assert.ok(scroll.gap() > 100, `batch ${i + 3} must not pull the user back to bottom`)
  }
  assert.equal(read().pendingCount, 0)
  assert.equal(scroll.getTop(), 650)
  scroll.setHeight(scroll.getHeight() + 300)
  observer.trigger()
  assert.equal(scroll.getTop(), 650)
})

test('shell or browser scroll adjustment during growth does not release the bottom anchor', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  let extraHeight = 0
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100 + extraHeight)
  })
  for (let i = 0; i < 3; i += 1) env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  extraHeight = 400
  scroll.setHeight(scroll.getHeight() + extraHeight)
  scroll.setTop(scroll.getTop() - 150)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.gap(), 0, 'programmatic scrollTop decrease must not count as user scroll-up')
  for (let i = 3; i < 8; i += 1) {
    env.clock.stepBatch()
    assert.equal(scroll.gap(), 0, `batch ${i + 1} stays pinned to bottom`)
  }
  assert.equal(read().pendingCount, 0)
  assert.equal(scroll.getTop(), scroll.getHeight() - 500)
})

test('scrollbar drag and keyboard scroll-up release bottom anchoring without pull-back', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  env.clock.stepBatch()
  env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  env.scroller.dispatchEvent(new env.dom.window.Event('pointerdown', { bubbles: true }))
  scroll.setTop(620)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  assert.equal(scroll.getTop(), 620)
  env.document.dispatchEvent(new env.dom.window.Event('pointerup', { bubbles: true }))
  for (let i = 0; i < 3; i += 1) env.clock.stepBatch()
  assert.ok(scroll.gap() > 100, 'scrollbar drag must not be pulled back to bottom')
  assert.equal(scroll.getTop(), 620)
  scroll.setHeight(scroll.getHeight() + 300)
  observer.trigger()
  assert.equal(scroll.getTop(), 620)

  const keyObserver = fakeResizeObserver()
  const keyEnv = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: keyObserver.ResizeObserver })
  const keyRead = () => keyEnv.controller.source.getSnapshot()
  const keyScroll = clampScroller(keyEnv, { top: 500, contentHeight: 1000 })
  keyEnv.controller.source.subscribe(() => {
    keyScroll.setHeight(1000 + keyRead().activeTurns.size * 100)
  })
  keyEnv.clock.stepBatch()
  keyEnv.clock.stepBatch()
  assert.equal(keyScroll.gap(), 0)
  keyEnv.scroller.dispatchEvent(new keyEnv.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
  keyScroll.setTop(650)
  keyEnv.scroller.dispatchEvent(new keyEnv.dom.window.Event('scroll'))
  assert.equal(keyScroll.getTop(), 650)
  for (let i = 0; i < 3; i += 1) keyEnv.clock.stepBatch()
  assert.ok(keyScroll.gap() > 100, 'keyboard scroll-up must not be pulled back to bottom')
  keyScroll.setHeight(keyScroll.getHeight() + 300)
  keyObserver.trigger()
  assert.equal(keyScroll.getTop(), 650)
})

test('touch scroll-up during background fill is not pulled back to bottom', (t) => {
  const observer = fakeResizeObserver()
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: observer.ResizeObserver })
  const read = () => env.controller.source.getSnapshot()
  const scroll = clampScroller(env, { top: 500, contentHeight: 1000 })
  env.controller.source.subscribe(() => {
    scroll.setHeight(1000 + read().activeTurns.size * 100)
  })
  env.clock.stepBatch()
  env.clock.stepBatch()
  assert.equal(scroll.gap(), 0)
  const touchMove = new env.dom.window.Event('touchmove', { bubbles: true })
  env.flow.dispatchEvent(touchMove)
  scroll.setTop(640)
  env.scroller.dispatchEvent(new env.dom.window.Event('scroll'))
  const touchEnd = new env.dom.window.Event('touchend', { bubbles: true })
  Object.defineProperty(touchEnd, 'touches', { value: [] })
  env.document.dispatchEvent(touchEnd)
  assert.equal(scroll.getTop(), 640)
  for (let i = 0; i < 3; i += 1) env.clock.stepBatch()
  assert.ok(scroll.gap() > 100)
  assert.equal(scroll.getTop(), 640)
})

test('gesture listeners and ResizeObserver are released on explicit scroll-up; collapse, switch, and stop clear all listeners', (t) => {
  const completeObserver = fakeResizeObserver()
  const completeEnv = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: completeObserver.ResizeObserver })
  assert.equal(completeObserver.active().length, 1)
  assert.ok(completeEnv.wheelListeners() > 0)
  assert.ok(completeEnv.userListeners() > 0)
  for (let i = 0; i < 8; i += 1) completeEnv.clock.stepBatch()
  assert.equal(completeEnv.controller.source.getSnapshot().pendingCount, 0)
  assert.equal(completeObserver.active().length, 1, 'sticky monitor remains for late layout growth')
  assert.ok(completeEnv.wheelListeners() > 0)
  assert.ok(completeEnv.userListeners() > 0)
  assert.equal(completeEnv.scrollListeners(), 1)
  const releaseWheel = new completeEnv.dom.window.Event('wheel', { bubbles: true, cancelable: true })
  Object.defineProperty(releaseWheel, 'deltaY', { value: -120 })
  completeEnv.scroller.dispatchEvent(releaseWheel)
  assert.equal(completeObserver.active().length, 0)
  assert.equal(completeEnv.wheelListeners(), 0)
  assert.equal(completeEnv.userListeners(), 0)
  assert.equal(completeEnv.scrollListeners(), 1, 'passive scroll listener remains for bottom re-arm')

  const collapseObserver = fakeResizeObserver()
  const collapseEnv = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: collapseObserver.ResizeObserver })
  for (let i = 0; i < 5; i += 1) collapseEnv.clock.stepBatch()
  assert.equal(collapseObserver.active().length, 1)
  collapseEnv.roomHistory.set({ ...collapseEnv.roomHistory.getSnapshot(), expanded: false })
  assert.equal(collapseEnv.controller.source.getSnapshot().pendingCount, 0)
  assert.equal(collapseObserver.active().length, 0)
  assert.equal(collapseEnv.wheelListeners(), 0)
  assert.equal(collapseEnv.userListeners(), 0)
  assert.equal(collapseEnv.scrollListeners(), 0)

  const switchObserver = fakeResizeObserver()
  const switchEnv = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: switchObserver.ResizeObserver })
  for (let i = 0; i < 3; i += 1) switchEnv.clock.stepBatch()
  assert.equal(switchObserver.active().length, 1)
  switchEnv.controller.begin('room-2', null)
  assert.equal(switchObserver.active().length, 0)
  assert.equal(switchEnv.wheelListeners(), 0)
  assert.equal(switchEnv.userListeners(), 0)
  assert.equal(switchEnv.scrollListeners(), 0)

  const stopObserver = fakeResizeObserver()
  const stopEnv = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true, resizeObserver: stopObserver.ResizeObserver })
  for (let i = 0; i < 3; i += 1) stopEnv.clock.stepBatch()
  assert.equal(stopObserver.active().length, 1)
  stopEnv.stop()
  assert.equal(stopObserver.active().length, 0)
  assert.equal(stopEnv.wheelListeners(), 0)
  assert.equal(stopEnv.scrollListeners(), 0)
})

test('collapsing drops hidden active and pending turns; re-expanding fills viewport-first again', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  env.moveRows(new Map([
    [1, { top: 100, bottom: 140 }],
    [2, { top: 140, bottom: 180 }],
    [3, { top: 180, bottom: 220 }],
    [4, { top: 220, bottom: 260 }],
    [5, { top: 260, bottom: 300 }],
    [6, { top: 300, bottom: 340 }],
    [7, { top: 340, bottom: 380 }],
    [8, { top: 380, bottom: 420 }],
  ]))
  const read = () => env.controller.source.getSnapshot()
  for (let i = 0; i < 8; i += 1) env.clock.stepBatch()
  assert.equal(read().activeTurns.size, 8)
  env.roomHistory.set({ ...env.roomHistory.getSnapshot(), expanded: false })
  assert.equal(read().expanded, false)
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 0)

  env.moveRows(new Map([[2, { top: 1000, bottom: 1040 }], [3, { top: 1300, bottom: 1340 }]]))
  env.roomHistory.set({ ...env.roomHistory.getSnapshot(), expanded: true })
  assert.equal(read().expanded, true)
  assert.equal(read().pendingCount, 3)
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 2)
  assert.equal(env.clock.frames.size, 1)
  assert.equal(env.scrollListeners(), 1)
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 3, 4, 5, 6, 7, 8])
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

test('background old-history fill cancels immediately on collapse, switch, or stop with no residual timer, frame, or listener', (t) => {
  const envCollapse = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  for (let i = 0; i < 5; i += 1) envCollapse.clock.stepBatch()
  assert.deepEqual([...envCollapse.controller.source.getSnapshot().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(envCollapse.controller.source.getSnapshot().pendingCount, 3)
  assert.equal(envCollapse.clock.frames.size, 1)
  envCollapse.roomHistory.set({ ...envCollapse.roomHistory.getSnapshot(), expanded: false })
  assert.equal(envCollapse.controller.source.getSnapshot().pendingCount, 0)
  assert.equal(envCollapse.clock.frames.size, 0)
  assert.equal(envCollapse.clock.timers.size, 0)
  assert.equal(envCollapse.scrollListeners(), 0)

  const envSwitch = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  for (let i = 0; i < 5; i += 1) envSwitch.clock.stepBatch()
  assert.equal(envSwitch.clock.frames.size, 1)
  envSwitch.controller.begin('room-2', null)
  assert.equal(envSwitch.controller.source.getSnapshot().pendingCount, 0)
  assert.equal(envSwitch.clock.frames.size, 0)
  assert.equal(envSwitch.clock.timers.size, 0)
  assert.equal(envSwitch.scrollListeners(), 0)

  const envStop = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  for (let i = 0; i < 2; i += 1) envStop.clock.stepBatch()
  assert.equal(envStop.clock.frames.size, 1)
  envStop.stop()
  assert.equal(envStop.controller.source.getSnapshot().active, false)
  assert.equal(envStop.clock.frames.size, 0)
  assert.equal(envStop.clock.timers.size, 0)
  assert.equal(envStop.scrollListeners(), 0)
})

test('switching away, collapsing or stopping cancels pending batches and leaves no timer or listener', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  assert.equal(env.clock.frames.size, 1)
  env.controller.begin('room-2', null)
  assert.equal(read().sessionId, 'room-2')
  assert.equal(read().ready, false)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 0)
  env.setMain('room-2')
  env.sessions.set({ main: 'room-2' })
  assert.equal(read().sessionId, 'room-2')
  assert.equal(read().ready, true)
  assert.equal(read().pendingCount, 2)
  assert.equal(env.clock.frames.size, 1)
  env.stop()
  assert.equal(read().active, false)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 0)
})

test('jump targets get priority and streaming or newly appended turns activate immediately', (t) => {
  const snap = snapshotOf([1, 2, 3, 4, 5, 6, 7, 8])
  const env = setupController(t, { snapshot: snap })
  const read = () => env.controller.source.getSnapshot()
  env.controller.begin('room-1', { turn: 6, messageId: 'm6' })
  assert.ok(read().activeTurns.has(6))
  env.clock.stepBatch()
  assert.equal(read().pendingCount, 0)
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])

  snap.nodes.set('n:9', node(9, { data: { status: 'running', blocks: [{ kind: 'text', text: 'streaming' }] } }))
  env.target1.set({ ...snap, order: [...snap.order] })
  assert.equal(read().activeTurns.has(9), true)
  assert.equal(read().pendingCount, 0)
  assert.equal(progressiveDecision(read(), 'room-1', node(9, { data: { status: 'running', blocks: [] } }), 'assistant'), 'show')
  snap.nodes.set('n:10', node(10))
  env.target1.set({ ...snap, order: [...snap.order] })
  assert.equal(read().activeTurns.has(10), true)
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
})

test('mountPending holds messageId-only fold decisions until recent turns mount, then expands only for older targets', (t) => {
  const dom = new JSDOM('<!doctype html><html><body><div data-bt-scroll><div data-bt-flow></div></div></body></html>', { url: 'http://localhost/' })
  const document = dom.window.document
  const clock = clockOf()
  const roster = createSource(rooms)
  const sessions = createSource({})
  const surface = createSource({ mode: 'bot' })
  const target = createSource(snapshotOf([1, 2, 3, 4, 5, 6, 7]))
  let mainId = 'room-1'
  let pendingMount = true
  const controller = createRoomHistoryController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    targetFor: id => id === 'room-1' ? target : undefined,
    document,
    MutationObserver: dom.window.MutationObserver,
    now: clock.nowFn,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    pendingProbeMs: 150,
    mountPending: () => pendingMount,
  })
  const stop = controller.start()
  t.after(() => { stop(); dom.window.close() })
  assert.equal(controller.source.getSnapshot().ready, true)
  assert.equal(controller.source.getSnapshot().hiddenCount, 2)

  controller.expandFor('room-1', { sessionId: 'room-1', messageId: 'm6' })
  assert.equal(controller.source.getSnapshot().expanded, false)
  for (let i = 0; i < 10; i += 1) clock.advance(30)
  assert.equal(controller.source.getSnapshot().expanded, false)

  const addAnchor = (turn, id) => {
    const row = document.createElement('div')
    row.setAttribute('data-bt-message-session', 'room-1')
    row.setAttribute('data-bt-message-turn', String(turn))
    row.setAttribute('data-bt-message-role', 'response')
    row.setAttribute('data-bt-message-id', id)
    document.body.appendChild(row)
  }
  addAnchor(6, 'm6')
  pendingMount = false
  for (let i = 0; i < 8; i += 1) clock.advance(30)
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.ok(findMessageRow(document, { sessionId: 'room-1', messageId: 'm6' }))

  const dom2 = new JSDOM('<!doctype html><html><body><div data-bt-scroll><div data-bt-flow></div></div></body></html>', { url: 'http://localhost/' })
  const document2 = dom2.window.document
  for (const [turn, id] of [[4, 'm4'], [5, 'm5'], [6, 'm6'], [7, 'm7']]) {
    const row = document2.createElement('div')
    row.setAttribute('data-bt-message-session', 'room-1')
    row.setAttribute('data-bt-message-turn', String(turn))
    row.setAttribute('data-bt-message-id', id)
    document2.body.appendChild(row)
  }
  const clock2 = clockOf()
  let pendingMount2 = true
  const controller2 = createRoomHistoryController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    targetFor: id => id === 'room-1' ? target : undefined,
    document: document2,
    MutationObserver: dom2.window.MutationObserver,
    now: clock2.nowFn,
    setTimeout: clock2.setTimeout,
    clearTimeout: clock2.clearTimeout,
    pendingProbeMs: 150,
    mountPending: () => pendingMount2,
  })
  const stop2 = controller2.start()
  t.after(() => { stop2(); dom2.window.close() })
  controller2.expandFor('room-1', { sessionId: 'room-1', messageId: 'm1' })
  assert.equal(controller2.source.getSnapshot().expanded, false)
  for (let i = 0; i < 4; i += 1) clock2.advance(30)
  assert.equal(controller2.source.getSnapshot().expanded, false)
  pendingMount2 = false
  for (let i = 0; i < 10; i += 1) clock2.advance(30)
  assert.equal(controller2.source.getSnapshot().expanded, true)
})

test('empty snapshot waits for data, then shows skeleton and activates the recent window in one batch', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], emptyTarget: true, targetTimeoutMs: 500 })
  const read = () => env.controller.source.getSnapshot()
  assert.equal(read().active, true)
  assert.equal(read().ready, false)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 0)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  assert.equal(env.clock.frames.size, 0)

  env.target1.set(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
  assert.equal(read().ready, true)
  assert.equal(read().fallback, false)
  assert.equal(read().activeTurns.size, 0, 'first real snapshot must not activate everything')
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  assert.equal(progressiveDecision(read(), 'room-1', node(3), 'assistant'), 'hide')
  let activePublications = 0
  env.controller.source.subscribe(() => {
    if (read().activeTurns.size > 0) activePublications += 1
  })
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(activePublications, 1)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
})

test('empty snapshot falls back after the target timeout and still activates recent turns in one batch once data arrives', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], emptyTarget: true, targetTimeoutMs: 500 })
  const read = () => env.controller.source.getSnapshot()
  env.clock.advance(500)
  assert.equal(read().ready, true)
  assert.equal(read().fallback, true)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'show')
  assert.equal(env.controller.isPending('room-1'), false)

  env.target1.set(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
  assert.equal(read().ready, true)
  assert.equal(read().fallback, false)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
})

test('hot session switches activate cached recent windows in one batch instead of reusing active turns', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])

  env.target2.set(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
  env.controller.begin('room-2', null)
  env.setMain('room-2')
  env.sessions.set({})
  assert.equal(read().sessionId, 'room-2')
  assert.equal(read().ready, true)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-2', node(8), 'assistant'), 'skeleton')
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)

  env.controller.begin('room-1', null)
  env.setMain('room-1')
  env.sessions.set({})
  assert.equal(read().sessionId, 'room-1')
  assert.equal(read().ready, true)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  env.clock.stepBatch()
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
})

test('mount hold survives unrelated syncs and messageId-only jumpPending is bounded', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  env.clock.stepBatch()
  assert.equal(read().pendingCount, 0)
  env.triggerRefresh()
  assert.equal(env.controller.isPending('room-1'), true, 'sync must not clear the mount hold')
  env.clock.advance(121)
  assert.equal(env.controller.isPending('room-1'), false)

  env.controller.begin('room-1', { sessionId: 'room-1', messageId: 'line:7' })
  assert.equal(env.controller.isPending('room-1'), true)
  env.clock.advance(121)
  assert.equal(env.controller.isPending('room-1'), false, 'jumpPending must not keep mountPending true forever')
  env.controller.finishJump()
})

test('expanded old history ignores off-layout zero-box rows instead of activating them', (t) => {
  const env = setupController(t, { turns: [1, 2, 3, 4, 5, 6, 7, 8], expanded: true })
  const zero = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }
  for (const turn of [1, 2, 3]) {
    env.flow.querySelector(`[data-bt-flow-key="n:${turn}"]`).getBoundingClientRect = () => zero
  }
  const read = () => env.controller.source.getSnapshot()
  const order = []
  for (let i = 0; i < 8; i += 1) {
    const before = new Set(read().activeTurns)
    env.clock.stepBatch()
    const added = [...read().activeTurns].filter(turn => !before.has(turn))
    assert.equal(added.length, 1)
    order.push(added[0])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4, 3, 2, 1])
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 1)
})

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

const setupIntegrated = (t, {
  main = 'room-1',
  turns = [1, 2, 3, 4, 5, 6, 7, 8],
  otherTurns = [1, 2],
  roomOneSnapshot = snapshotOf(turns),
  targetTimeoutMs = 500,
} = {}) => {
  const dom = new JSDOM('<!doctype html><html><body><div id="scroll" data-bt-scroll><div id="flow" data-bt-flow></div></div></body></html>', { url: 'http://localhost/' })
  const document = dom.window.document
  const flow = document.querySelector('#flow')
  flow.innerHTML = turns.map(turn => `<div class="flowItem" data-bt-flow-key="n:${turn}" data-chat-turn="${turn}"></div>`).join('')
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const clock = clockOf()
  const roster = createSource(rooms)
  const sessions = createSource({ main })
  const surface = createSource({ mode: 'bot' })
  const targets = {
    'room-1': createSource(roomOneSnapshot),
    'room-2': createSource(snapshotOf(otherTurns)),
  }
  let mainId = main
  let progressive
  const roomHistory = createRoomHistoryController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    targetFor: id => targets[id],
    document,
    MutationObserver: dom.window.MutationObserver,
    now: clock.nowFn,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    targetTimeoutMs,
    pendingProbeMs: 150,
    mountPending: info => progressive?.isPending(info?.sessionId) === true,
  })
  const progressiveController = createProgressiveController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    roomHistory: roomHistory.source,
    targetFor: id => targets[id],
    document,
    now: clock.nowFn,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    requestAnimationFrame: clock.requestAnimationFrame,
    cancelAnimationFrame: clock.cancelAnimationFrame,
    viewportMargin: 40,
    mountHoldMs: 120,
    targetTimeoutMs,
  })
  progressive = progressiveController
  const anchors = new Map()
  const syncAnchors = () => {
    const snap = progressiveController.source.getSnapshot()
    const active = snap.active && snap.ready && !snap.fallback && snap.sessionId === mainId ? snap.activeTurns : new Set()
    for (const row of flow.querySelectorAll('[data-chat-turn]')) {
      const turn = Number(row.getAttribute('data-chat-turn'))
      const shown = mainId === 'room-1' && active.has(turn) && (snap.expanded || !snap.hiddenTurns.has(turn))
      const anchor = anchors.get(turn)
      if (shown && !anchor) {
        const bubble = document.createElement('div')
        bubble.setAttribute('data-bt-message-session', 'room-1')
        bubble.setAttribute('data-bt-message-turn', String(turn))
        bubble.setAttribute('data-bt-message-role', 'response')
        bubble.setAttribute('data-bt-message-id', `line:${turn}`)
        row.appendChild(bubble)
        anchors.set(turn, bubble)
      } else if (!shown && anchor) {
        anchor.remove()
        anchors.delete(turn)
      }
    }
  }
  progressiveController.source.subscribe(syncAnchors)
  const stopProgressive = progressiveController.start()
  const stopRoom = roomHistory.start()
  syncAnchors()
  const cleanup = () => {
    stopProgressive()
    stopRoom()
    dom.window.close()
  }
  t.after(cleanup)
  return {
    dom,
    document,
    flow,
    clock,
    targets,
    progressive: progressiveController,
    roomHistory,
    stopProgressive,
    stopRoom,
    show: (sessionId) => {
      mainId = sessionId
      sessions.set({ main: sessionId, tick: clock.now })
    },
  }
}

test('real controllers auto-expand old messageId-only jumps in the same session and across sessions', async (t) => {
  for (const scenario of ['same', 'cross']) {
    const env = setupIntegrated(t, { main: scenario === 'same' ? 'room-1' : 'room-2' })
    const jump = messageJumpTarget('room-1', {
      group: true,
      role: 'response',
      messageId: 'line:1',
      sessionIds: ['room-1', 'room-2'],
    })
    assert.equal(jump.turn, undefined)
    env.progressive.begin('room-1', jump)
    assert.equal(env.roomHistory.expandFor('room-1', jump), false)
    if (scenario === 'cross') {
      env.show('room-1')
      assert.equal(env.progressive.source.getSnapshot().ready, true)
      assert.equal(env.progressive.source.getSnapshot().activeTurns.size, 0)
      assert.equal(env.progressive.source.getSnapshot().pendingCount, 5)
    }
    env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
    assert.deepEqual([...env.progressive.source.getSnapshot().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false)
    env.clock.advance(150)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, true, `${scenario} old target expands after bounded probe`)
    for (let i = 0; i < 3; i += 1) env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().activeTurns.has(1), true)
    assert.ok(findMessageRow(env.document, { sessionId: 'room-1', messageId: 'line:1' }))

    let pages = 0
    const paging = {
      ready: () => true,
      loading: () => false,
      failed: () => false,
      hasMore: () => true,
      loadOlder: () => { pages += 1 },
    }
    const outcomes = []
    const cancel = jumpToMessageThroughHistory(env.document, jump, () => 'room-1', () => true, paging, {
      settleMs: 1000,
      onFinished: (outcome) => {
        outcomes.push(outcome)
        env.progressive.finishJump()
      },
    })
    t.after(cancel)
    await delay(40)
    assert.deepEqual(outcomes, ['found'], scenario)
    assert.equal(pages, 0, `${scenario} found target needs no history paging`)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, true)
    const row = env.document.querySelector('[data-bt-message-id="line:1"]')
    assert.ok(row)
    assert.ok(row.classList.contains('bt-message-jump'))
  }
})

test('real controllers keep recent messageId-only jumps folded in the same session and across sessions', async (t) => {
  for (const scenario of ['same', 'cross']) {
    const env = setupIntegrated(t, { main: scenario === 'same' ? 'room-1' : 'room-2' })
    const jump = messageJumpTarget('room-1', {
      group: true,
      role: 'response',
      messageId: 'line:7',
      sessionIds: ['room-1', 'room-2'],
    })
    env.progressive.begin('room-1', jump)
    assert.equal(env.roomHistory.expandFor('room-1', jump), false)
    if (scenario === 'cross') {
      env.show('room-1')
      assert.equal(env.progressive.source.getSnapshot().ready, true)
      assert.equal(env.progressive.source.getSnapshot().pendingCount, 5)
    }
    env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
    assert.deepEqual([...env.progressive.source.getSnapshot().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
    assert.ok(findMessageRow(env.document, { sessionId: 'room-1', messageId: 'line:7' }))
    env.clock.advance(150)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false, `${scenario} recent target stays folded`)
    assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 3)

    const outcomes = []
    const cancel = jumpToMessageThroughHistory(env.document, jump, () => 'room-1', () => true, null, {
      settleMs: 1000,
      onFinished: (outcome) => {
        outcomes.push(outcome)
        env.progressive.finishJump()
      },
    })
    t.after(cancel)
    await delay(40)
    assert.deepEqual(outcomes, ['found'], scenario)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false)
    const row = env.document.querySelector('[data-bt-message-id="line:7"]')
    assert.ok(row)
    assert.ok(row.classList.contains('bt-message-jump'))
  }
})

test('real controllers keep cold empty snapshots loading until real history resolves recent and old jumps', async (t) => {
  for (const scenario of [
    { messageId: 'line:7', expanded: false },
    { messageId: 'line:1', expanded: true },
  ]) {
    const env = setupIntegrated(t, {
      main: 'room-2',
      roomOneSnapshot: snapshotOf([]),
      targetTimeoutMs: 3000,
    })
    const jump = messageJumpTarget('room-1', {
      group: true,
      role: 'response',
      messageId: scenario.messageId,
      sessionIds: ['room-1', 'room-2'],
    })
    assert.equal(jump.turn, undefined)
    env.progressive.begin('room-1', jump)
    assert.equal(env.roomHistory.expandFor('room-1', jump), false)
    env.show('room-1')
    assert.equal(env.roomHistory.source.getSnapshot().ready, false, `${scenario.messageId}: empty snapshot stays loading`)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false)
    assert.equal(env.progressive.source.getSnapshot().ready, false)

    env.clock.advance(700)
    assert.equal(env.roomHistory.source.getSnapshot().ready, false, `${scenario.messageId}: empty snapshot still waits past 600ms`)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false, `${scenario.messageId}: mount grace must not start before data arrives`)
    assert.equal(env.progressive.source.getSnapshot().ready, false)

    env.targets['room-1'].set(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
    assert.equal(env.roomHistory.source.getSnapshot().ready, true)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, false, `${scenario.messageId}: real history starts folded`)
    assert.equal(env.progressive.source.getSnapshot().ready, true)
    assert.equal(env.progressive.source.getSnapshot().activeTurns.size, 0)
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 5)

    env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
    assert.deepEqual([...env.progressive.source.getSnapshot().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
    if (scenario.expanded) {
      env.clock.advance(150)
      assert.equal(env.roomHistory.source.getSnapshot().expanded, true, 'old target expands after real history mounts')
      for (let i = 0; i < 3; i += 1) env.clock.stepBatch()
      assert.equal(env.progressive.source.getSnapshot().activeTurns.has(1), true)
    } else {
      assert.deepEqual([...env.progressive.source.getSnapshot().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
      env.clock.advance(150)
      assert.equal(env.roomHistory.source.getSnapshot().expanded, false, 'recent target stays folded')
      assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 3)
    }
    assert.equal(env.clock.frames.size, 0, `${scenario.messageId}: no residual frames after resolution`)
    assert.equal(env.clock.timers.size, 0, `${scenario.messageId}: no residual probe or retry timers after resolution`)
    assert.ok(findMessageRow(env.document, { sessionId: 'room-1', messageId: scenario.messageId }))

    const outcomes = []
    const cancel = jumpToMessageThroughHistory(env.document, jump, () => 'room-1', () => true, null, {
      settleMs: 1000,
      onFinished: (outcome) => {
        outcomes.push(outcome)
        env.progressive.finishJump()
      },
    })
    t.after(cancel)
    await delay(40)
    assert.deepEqual(outcomes, ['found'], scenario.messageId)
    assert.equal(env.roomHistory.source.getSnapshot().expanded, scenario.expanded, scenario.messageId)
    const row = env.document.querySelector(`[data-bt-message-id="${scenario.messageId}"]`)
    assert.ok(row)
    assert.ok(row.classList.contains('bt-message-jump'))

    env.stopRoom()
    env.stopProgressive()
    assert.equal(env.clock.frames.size, 0, `${scenario.messageId}: no residual frames after stop`)
    assert.equal(env.clock.timers.size, 0, `${scenario.messageId}: no residual timers after stop`)
  }
})
