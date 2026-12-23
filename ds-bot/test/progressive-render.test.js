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
  let scrollTop = 500
  let extraHeight = 0
  const baseHeight = 1000
  Object.defineProperty(scroller, 'scrollTop', {
    get: () => scrollTop,
    set: (value) => { scrollTop = Number(value) || 0 },
    configurable: true,
  })
  Object.defineProperty(scroller, 'scrollHeight', {
    get: () => baseHeight + extraHeight,
    configurable: true,
  })
  Object.defineProperty(scroller, 'clientHeight', {
    get: () => 500,
    configurable: true,
  })
  let scrollListeners = 0
  const rawAdd = document.addEventListener.bind(document)
  const rawRemove = document.removeEventListener.bind(document)
  document.addEventListener = (type, listener, options) => {
    if (type === 'scroll') scrollListeners += 1
    return rawAdd(type, listener, options)
  }
  document.removeEventListener = (type, listener, options) => {
    if (type === 'scroll') scrollListeners -= 1
    return rawRemove(type, listener, options)
  }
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
    scrollListeners: () => scrollListeners,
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
  assert.equal(shownOut.props.className, 'bt-prog-reveal')
  assert.equal(shownOut.props['data-bt-progressive-reveal'], 'assistant')
  assert.equal(shownOut.props.children.type, Inner)
  const otherChat = Gated({ sessionId: 'bot-1', node: recentNode, useRoomHistory })
  assert.equal(otherChat.type, Inner)
})

test('framework becomes ready before content; batches fill newest to oldest with one yield per turn', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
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
  assert.deepEqual([...read().activeTurns], [8])
  assert.equal(read().pendingCount, 4)
  assert.equal(env.scrollListeners() > 0, true)
  const order = [8]
  while (read().pendingCount > 0) {
    assert.equal(env.clock.frames.size, 1)
    env.clock.stepBatch()
    const active = [...read().activeTurns]
    const latest = active[active.length - 1]
    if (!order.includes(latest)) order.push(latest)
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4])
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
  assert.equal(read().expanded, false)
  assert.equal(progressiveDecision(read(), 'room-1', node(1), 'assistant'), 'hide')
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 0)
})

test('slow rAF switches remaining batches to timer pacing without changing order', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  env.clock.advance(200)
  assert.equal(env.clock.flushFrame(), true)
  assert.equal(env.clock.flushTimers() >= 1, true)
  assert.deepEqual([...read().activeTurns], [8])
  assert.equal(env.clock.frames.size, 0)
  const order = [8]
  for (let i = 0; i < 4; i += 1) {
    assert.equal(env.clock.timers.size, 1)
    env.clock.advance(16)
    const active = [...read().activeTurns]
    order.push(active[active.length - 1])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4])
  assert.equal(read().pendingCount, 0)
  assert.equal(env.clock.frames.size, 0)
  assert.equal(env.clock.timers.size, 0)
  assert.equal(env.scrollListeners(), 0)
})

test('bottom anchoring keeps the scroller pinned after a batch grows content', (t) => {
  const env = setupController(t, { turns: [1, 2, 3] })
  const read = () => env.controller.source.getSnapshot()
  env.controller.source.subscribe(() => {
    env.setScrollHeightExtra(env.controller.source.getSnapshot().activeTurns.size * 100)
  })
  assert.equal(read().pendingCount, 3)
  env.clock.stepBatch()
  assert.equal(env.getScrollTop(), 1100)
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
  assert.equal(env.scrollListeners(), 0)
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
  assert.equal(env.scrollListeners(), 0)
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
  assert.equal(env.scrollListeners(), 0)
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
  assert.equal(env.scrollListeners(), 0)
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
  for (let i = 0; i < 4; i += 1) env.clock.stepBatch()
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

test('empty snapshot waits for data, then shows skeleton and batches recent turns', (t) => {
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
  const order = []
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    const active = [...read().activeTurns]
    order.push(active[active.length - 1])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4])
  assert.deepEqual([...read().activeTurns].sort((a, b) => a - b), [4, 5, 6, 7, 8])
})

test('empty snapshot falls back after the target timeout and still batches once data arrives', (t) => {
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
  const order = []
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    const active = [...read().activeTurns]
    order.push(active[active.length - 1])
  }
  assert.deepEqual(order, [8, 7, 6, 5, 4])
})

test('hot session switches batch cached targets again instead of reusing active turns', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  for (let i = 0; i < 5; i += 1) env.clock.stepBatch()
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
  const order2 = []
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    const active = [...read().activeTurns]
    order2.push(active[active.length - 1])
  }
  assert.deepEqual(order2, [8, 7, 6, 5, 4])

  env.controller.begin('room-1', null)
  env.setMain('room-1')
  env.sessions.set({})
  assert.equal(read().sessionId, 'room-1')
  assert.equal(read().ready, true)
  assert.equal(read().activeTurns.size, 0)
  assert.equal(read().pendingCount, 5)
  assert.equal(progressiveDecision(read(), 'room-1', node(8), 'assistant'), 'skeleton')
  const order1 = []
  while (read().pendingCount > 0) {
    env.clock.stepBatch()
    const active = [...read().activeTurns]
    order1.push(active[active.length - 1])
  }
  assert.deepEqual(order1, [8, 7, 6, 5, 4])
})

test('mount hold survives unrelated syncs and messageId-only jumpPending is bounded', (t) => {
  const env = setupController(t)
  const read = () => env.controller.source.getSnapshot()
  for (let i = 0; i < 5; i += 1) env.clock.stepBatch()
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
  assert.equal(env.scrollListeners(), 0)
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
    for (let i = 0; i < 5; i += 1) env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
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
    for (let i = 0; i < 5; i += 1) env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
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

    for (let i = 0; i < 5; i += 1) env.clock.stepBatch()
    assert.equal(env.progressive.source.getSnapshot().pendingCount, 0)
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
