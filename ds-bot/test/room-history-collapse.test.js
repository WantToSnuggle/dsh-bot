import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'
import {
  ROOM_HISTORY_KEEP,
  chatNodeTurn,
  createRoomHistoryController,
  gateRoomHistory,
  roomHistoryDecision,
  roomHistoryPlan,
  turnTailTurn,
} from '../src/client/room-history.js'
import { findMessageRow, jumpToMessageThroughHistory, messageJumpTarget, registerGroupReplyTarget } from '../src/client/message-jump.js'
import { progressivePlan } from '../src/client/progressive-render.js'
import { createSource } from '../src/client/sources.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const node = (turn, overrides = {}) => ({
  kind: 'assistant-step',
  visibility: 'visible',
  location: { kind: 'turn', turn: { turn } },
  ...overrides,
})

const snapshotOf = (turns) => {
  const entries = turns.map(turn => [`n:${turn}`, node(turn)])
  const byKey = new Map(entries)
  return {
    order: entries.map(([key]) => key),
    nodes: {
      get: key => byKey.get(key),
      values: () => byKey.values(),
    },
  }
}

test('room history plan keeps the latest five visible turns and ignores non-visible nodes', () => {
  assert.equal(ROOM_HISTORY_KEEP, 5)
  const plan = roomHistoryPlan(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
  assert.equal(plan.totalTurns, 8)
  assert.equal(plan.hiddenCount, 3)
  assert.equal(plan.foldable, true)
  assert.deepEqual(Array.from(plan.hiddenTurns).sort((a, b) => a - b), [1, 2, 3])
  assert.deepEqual(plan.recentTurns, [4, 5, 6, 7, 8])

  const short = roomHistoryPlan(snapshotOf([1, 2, 3, 4, 5]))
  assert.equal(short.hiddenCount, 0)
  assert.equal(short.foldable, false)
  assert.deepEqual(short.recentTurns, [1, 2, 3, 4, 5])

  const mixed = roomHistoryPlan({
    order: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
    nodes: {
      get: (key) => ({
        a: node(1),
        b: node(1, { kind: 'user', location: undefined, data: { turn: 1 } }),
        c: { kind: 'system-prompt', visibility: 'visible', location: { kind: 'turn', turn: { turn: 2 } } },
        d: { kind: 'command', visibility: 'visible', data: { name: 'permission', turn: 3 }, location: { kind: 'turn', turn: { turn: 3 } } },
        e: { kind: 'command', visibility: 'visible', data: { name: 'team', args: 'on' }, location: { kind: 'turn', turn: { turn: 4 } } },
        f: { kind: 'command', visibility: 'visible', data: { name: 'team', args: 'off' }, location: { kind: 'turn', turn: { turn: 4 } } },
        g: { kind: 'command', visibility: 'visible', data: { name: 'team', args: 'list', outcome: { kind: 'error' } }, location: { kind: 'turn', turn: { turn: 5 } } },
        h: { kind: 'command', visibility: 'visible', data: { name: 'help' }, location: { kind: 'turn', turn: { turn: 6 } } },
        i: node(9, { location: { kind: 'step', turn: { turn: 9 } } }),
      }[key]),
    },
  })
  assert.equal(mixed.totalTurns, 4)
  assert.deepEqual(mixed.recentTurns, [1, 5, 6, 9])
  assert.equal(mixed.hiddenCount, 0)
  assert.equal(roomHistoryPlan(null), null)
  assert.equal(chatNodeTurn(node(7)), 7)
  assert.equal(chatNodeTurn({ location: { kind: 'turn', turn: { turn: 3 } } }), 3)
  assert.equal(chatNodeTurn({ data: { turn: 4 } }), 4)
  assert.equal(turnTailTurn({ turn: 6 }), 6)
  assert.equal(turnTailTurn(6), 6)
})

const countedChatStore = (turns, { stableValues = false } = {}) => {
  const byKey = new Map(turns.map(turn => [`n:${turn}`, node(turn)]))
  const counts = { get: 0, values: 0 }
  let valuesCache = stableValues ? [...byKey.values()] : null
  return {
    byKey,
    counts,
    store: {
      get(key) {
        counts.get += 1
        return byKey.get(key)
      },
      values() {
        counts.values += 1
        return stableValues ? valuesCache : byKey.values()
      },
    },
    set(key, value) {
      byKey.set(key, value)
      if (stableValues) valuesCache = [...byKey.values()]
    },
  }
}

test('roomHistoryPlan and progressivePlan share one scan and one plan per snapshot', () => {
  const order = ['n:1', 'n:2', 'n:3', 'n:4', 'n:5', 'n:6', 'n:7', 'n:8']
  const counted = countedChatStore([1, 2, 3, 4, 5, 6, 7, 8])
  const snapshot = { order, nodes: counted.store }
  const history = roomHistoryPlan(snapshot)
  assert.equal(counted.counts.get, 8)
  assert.equal(counted.counts.values, 0)
  const progressive = progressivePlan(snapshot)
  assert.equal(counted.counts.get, 8)
  assert.equal(counted.counts.values, 0)
  assert.equal(history.hiddenCount, 3)
  assert.equal(progressive.totalTurns, 8)
  assert.equal(progressive.hiddenTurns, history.hiddenTurns)
  assert.equal(progressive.recentTurns, history.recentTurns)
  assert.equal(roomHistoryPlan(snapshot), history)
  assert.equal(progressivePlan(snapshot), progressive)
  assert.equal(counted.counts.get, 8)
  assert.equal(counted.counts.values, 0)

  const narrow = roomHistoryPlan(snapshot, 2)
  assert.equal(narrow.hiddenCount, 6)
  assert.deepEqual(narrow.recentTurns, [7, 8])
  const expanded = progressivePlan(snapshot, 2)
  assert.equal(expanded.hiddenCount, 6)
  assert.deepEqual(expanded.recentTurns, [7, 8])
  assert.equal(roomHistoryPlan(snapshot).hiddenCount, 3)
})

test('content-only snapshot updates reuse the shared plan and refresh node references incrementally', () => {
  const order = ['n:1', 'n:2', 'n:3', 'n:4', 'n:5', 'n:6', 'n:7', 'n:8']
  const counted = countedChatStore([1, 2, 3, 4, 5, 6, 7, 8], { stableValues: true })
  const firstSnapshot = { order, nodes: counted.store }
  const firstHistory = roomHistoryPlan(firstSnapshot)
  const firstProgressive = progressivePlan(firstSnapshot)
  const originalNode = counted.byKey.get('n:8')
  assert.equal(counted.counts.get, 8)
  assert.equal(counted.counts.values, 0)
  let expectedGets = 8

  const sameSnapshot = { order, nodes: counted.store }
  assert.equal(roomHistoryPlan(sameSnapshot), firstHistory)
  expectedGets += 8
  assert.equal(counted.counts.get, expectedGets)
  assert.equal(counted.counts.values, 0)
  assert.equal(progressivePlan(sameSnapshot), firstProgressive)
  assert.equal(counted.counts.get, expectedGets)

  const streamingNode = node(8, { data: { blocks: [{ kind: 'text', text: 'streaming' }] } })
  counted.set('n:8', streamingNode)
  const streamingSnapshot = { order, nodes: counted.store }
  const streamingHistory = roomHistoryPlan(streamingSnapshot)
  assert.equal(streamingHistory, firstHistory)
  expectedGets += 8
  assert.equal(counted.counts.get, expectedGets)
  assert.equal(counted.counts.values, 0)
  const streamingProgressive = progressivePlan(streamingSnapshot)
  assert.equal(counted.counts.get, expectedGets)
  assert.notEqual(streamingProgressive.nodesByTurn, firstProgressive.nodesByTurn)
  assert.equal(streamingProgressive.nodesByTurn.get(8).at(-1), streamingNode)
  assert.equal(firstProgressive.nodesByTurn.get(8).at(-1), originalNode)
  assert.equal(streamingProgressive.turns, firstProgressive.turns)
  assert.equal(streamingProgressive.rankByTurn, firstProgressive.rankByTurn)
  assert.equal(streamingProgressive.keyByTurn, firstProgressive.keyByTurn)
  assert.equal(streamingProgressive.turnByKey, firstProgressive.turnByKey)

  const secondStreamingNode = node(8, { data: { blocks: [{ kind: 'text', text: 'streaming-2' }] } })
  counted.set('n:8', secondStreamingNode)
  const copiedOrder = order.slice()
  const copiedOrderSnapshot = { order: copiedOrder, nodes: counted.store }
  const copiedHistory = progressivePlan(copiedOrderSnapshot)
  expectedGets += 8
  assert.equal(counted.counts.get, expectedGets)
  assert.equal(counted.counts.values, 0)
  assert.notEqual(copiedHistory.nodesByTurn, streamingProgressive.nodesByTurn)
  assert.equal(copiedHistory.nodesByTurn.get(8).at(-1), secondStreamingNode)
  assert.equal(streamingProgressive.nodesByTurn.get(8).at(-1), streamingNode)
  assert.equal(copiedHistory.turns, firstProgressive.turns)
  assert.equal(roomHistoryPlan(copiedOrderSnapshot), firstHistory)
  assert.equal(counted.counts.get, expectedGets)
  assert.equal(progressivePlan(copiedOrderSnapshot).nodesByTurn.get(8).at(-1), secondStreamingNode)
})

test('structural, visibility, order, keep and values-only changes rebuild or increment safely', () => {
  const order = ['n:1', 'n:2', 'n:3', 'n:4', 'n:5', 'n:6', 'n:7']
  const counted = countedChatStore([1, 2, 3, 4, 5, 6, 7], { stableValues: true })
  const first = { order, nodes: counted.store }
  const firstHistory = roomHistoryPlan(first)
  const firstProgressive = progressivePlan(first)

  counted.set('n:8', node(8))
  const appended = { order: [...order, 'n:8'], nodes: counted.store }
  const appendedHistory = roomHistoryPlan(appended)
  assert.notEqual(appendedHistory, firstHistory)
  assert.equal(appendedHistory.totalTurns, 8)
  assert.equal(appendedHistory.hiddenCount, 3)
  assert.deepEqual(appendedHistory.recentTurns, [4, 5, 6, 7, 8])
  const appendedProgressive = progressivePlan(appended)
  assert.notEqual(appendedProgressive, firstProgressive)
  assert.equal(appendedProgressive.nodesByTurn.get(8).at(-1), counted.byKey.get('n:8'))

  counted.set('n:2', node(2, { visibility: 'hidden' }))
  const hidden = { order: [...order, 'n:8'], nodes: counted.store }
  const hiddenHistory = roomHistoryPlan(hidden)
  assert.notEqual(hiddenHistory, appendedHistory)
  assert.equal(hiddenHistory.totalTurns, 7)
  assert.deepEqual(Array.from(hiddenHistory.hiddenTurns).sort((a, b) => a - b), [1, 2, 3])
  assert.deepEqual(hiddenHistory.recentTurns, [4, 5, 6, 7, 8])

  counted.set('n:8', node(9))
  const movedTurn = { order: [...order, 'n:8'], nodes: counted.store }
  const movedHistory = roomHistoryPlan(movedTurn)
  assert.notEqual(movedHistory, hiddenHistory)
  assert.equal(movedHistory.totalTurns, 7)
  assert.deepEqual(movedHistory.recentTurns, [4, 5, 6, 7, 9])

  const reordered = roomHistoryPlan({ order: [...order, 'n:8'].reverse(), nodes: counted.store })
  assert.deepEqual(reordered.recentTurns, [6, 5, 4, 3, 1])
  assert.deepEqual(Array.from(reordered.hiddenTurns).sort((a, b) => a - b), [1, 2, 3, 4, 5, 7, 9])

  const valuesCounted = countedChatStore([1, 2, 3, 4, 5, 6, 7])
  const valuesFirst = { nodes: valuesCounted.store }
  const valuesHistory = roomHistoryPlan(valuesFirst)
  const valuesProgressive = progressivePlan(valuesFirst)
  const valuesOriginalNode = valuesCounted.byKey.get('n:7')
  assert.deepEqual(valuesHistory.recentTurns, [3, 4, 5, 6, 7])
  const valuesUpdatedNode = node(7, { data: { blocks: [{ kind: 'text', text: 'late' }] } })
  valuesCounted.set('n:7', valuesUpdatedNode)
  const valuesUpdated = { nodes: valuesCounted.store }
  const nextValuesProgressive = progressivePlan(valuesUpdated)
  assert.equal(roomHistoryPlan(valuesUpdated), valuesHistory)
  assert.equal(nextValuesProgressive.turns, valuesProgressive.turns)
  assert.equal(nextValuesProgressive.nodesByTurn.get(7).at(-1), valuesUpdatedNode)
  assert.equal(valuesProgressive.nodesByTurn.get(7).at(-1), valuesOriginalNode)

  assert.equal(roomHistoryPlan(null), null)
  assert.equal(progressivePlan(null), null)
  const broken = roomHistoryPlan({
    order: ['x', 'y'],
    nodes: {
      get() { throw new Error('missing') },
      values() { throw new Error('missing') },
    },
  })
  assert.equal(broken.totalTurns, 0)
  assert.equal(broken.foldable, false)
  assert.equal(progressivePlan({
    order: ['dup', 'dup'],
    nodes: { get: () => node(1) },
  }).totalTurns, 1)
})

test('older command-only turns fold together with the older visible turns', (t) => {
  const commandSnapshot = {
    order: ['c1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'],
    nodes: {
      get: (key) => ({
        c1: {
          kind: 'command',
          visibility: 'visible',
          data: { name: 'permission' },
          location: { kind: 'turn', turn: { turn: 1 } },
        },
        u2: node(2),
        u3: node(3),
        u4: node(4),
        u5: node(5),
        u6: node(6),
        u7: node(7),
      }[key]),
    },
  }
  const plan = roomHistoryPlan(commandSnapshot)
  assert.equal(plan.totalTurns, 6)
  assert.equal(plan.hiddenCount, 2)
  assert.deepEqual(Array.from(plan.hiddenTurns).sort((a, b) => a - b), [1, 2])
  assert.deepEqual(plan.recentTurns, [3, 4, 5, 6, 7])

  const env = makeController({ turns: [1, 2, 3, 4, 5, 6, 7], snapshot: commandSnapshot })
  t.after(() => { env.stop(); env.dom.window.close() })
  assert.equal(env.controller.source.getSnapshot().hiddenCount, 2)
  assert.ok(env.document.querySelector('[data-chat-turn="1"]').hasAttribute('data-bt-room-collapsed'))
  assert.ok(env.document.querySelector('[data-chat-turn="2"]').hasAttribute('data-bt-room-collapsed'))
  assert.equal(env.document.querySelector('[data-chat-turn="3"]').hasAttribute('data-bt-room-collapsed'), false)
})

test('room history decision gates hidden and pending turns but leaves non-groups and tails intact', () => {
  const hidden = new Set([1, 2])
  const state = {
    active: true,
    sessionId: 'room-1',
    roomId: 'room-1',
    ready: true,
    expanded: false,
    hiddenTurns: hidden,
    hiddenCount: 2,
    foldable: true,
    totalTurns: 7,
  }
  assert.equal(roomHistoryDecision(state, 'room-1', 1), 'hide')
  assert.equal(roomHistoryDecision(state, 'room-1', 6), 'show')
  assert.equal(roomHistoryDecision(state, 'room-1', undefined), 'show')
  assert.equal(roomHistoryDecision(state, 'bot-1', 1), 'show')
  assert.equal(roomHistoryDecision(state, 'room-1', 1), 'hide')
  assert.equal(roomHistoryDecision({ ...state, expanded: true }, 'room-1', 1), 'show')
  assert.equal(roomHistoryDecision({ ...state, ready: false }, 'room-1', 1), 'pending')
  assert.equal(roomHistoryDecision({ ...state, active: false }, 'room-1', 1), 'show')

  const Inner = () => null
  const Gated = gateRoomHistory(Inner)
  const useRoomHistory = select => select(state)
  const hiddenProps = { sessionId: 'room-1', node: node(1), useRoomHistory }
  const out = Gated(hiddenProps)
  assert.equal(out, null)
  const shown = Gated({ sessionId: 'room-1', node: node(6), useRoomHistory })
  assert.equal(shown.type, Inner)
  const pending = Gated({ sessionId: 'room-1', node: node(1), useRoomHistory: select => select({ ...state, ready: false }) })
  assert.equal(pending, null)
  const otherChat = Gated({ sessionId: 'bot-1', node: node(1), useRoomHistory })
  assert.equal(otherChat.type, Inner)
  assert.equal(Gated({ sessionId: 'room-1', node: node(1) }).type, Inner)
  assert.equal(Gated({ sessionId: 'room-1', node: node(1), useRoomHistory: select => select({ ...state, expanded: true }) }).type, Inner)
  const Tail = gateRoomHistory(Inner, 'tail')
  assert.equal(Tail({ sessionId: 'room-1', turn: { turn: 1 }, useRoomHistory }), null)
  assert.equal(Tail({ sessionId: 'room-1', turn: { turn: 1 }, useRoomHistory: select => select({ ...state, expanded: true }) }).type, Inner)
  assert.equal(Tail({ sessionId: 'room-1', turn: 6, useRoomHistory }).type, Inner)
})

const setupDom = (turns = [1, 2, 3, 4, 5, 6, 7, 8]) => {
  const rows = turns.map(turn => (
    `<div class="flowItem" data-chat-turn="${turn}">`
    + `<div class="bt-bubble" data-bt-message-session="room-1" data-bt-message-turn="${turn}" data-bt-message-role="response" data-bt-message-id="m${turn}">message ${turn}</div>`
    + '</div>'
  )).join('')
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="center" data-bt-center>
      <div id="head-mount"><div class="bt-head"></div></div>
      <div id="scroll" data-bt-scroll>
        <div id="col" data-bt-column>
          <div class="bt-clean-earlier" id="clean"><div class="bt-earlier" id="earlier" data-bt-message-turn="1">earlier part</div></div>
          <div id="flow" data-bt-flow>${rows}</div>
        </div>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const document = dom.window.document
  const roster = createSource({
    roomsById: {
      'room-1': { id: 'room-1', sessionId: 'room-1' },
      'room-2': { id: 'room-2', sessionId: 'room-2' },
    },
    bots: [{ id: 'bot-1', sessionId: 'bot-1' }],
  })
  return { dom, document, roster }
}

const makeController = ({
  main = 'room-1',
  turns = [1, 2, 3, 4, 5, 6, 7, 8],
  snapshot = null,
  targetFor = null,
  targetTimeoutMs = 200,
  pendingTtlMs = 5000,
  ...extra
} = {}) => {
  const { dom, document, roster } = setupDom(turns)
  const sessions = createSource({})
  const surface = createSource({ mode: 'bot' })
  const target = createSource(snapshot ?? snapshotOf(turns))
  let mainId = main
  const controller = createRoomHistoryController({
    mainView: () => mainId,
    sessions,
    roster,
    surface,
    targetFor: targetFor ?? (id => (id === 'room-1' ? target : undefined)),
    document,
    MutationObserver: dom.window.MutationObserver,
    targetTimeoutMs,
    pendingTtlMs,
    ...extra,
  })
  const stop = controller.start()
  return {
    dom,
    document,
    roster,
    sessions,
    surface,
    target,
    controller,
    stop,
    setMain: (id) => { mainId = id },
  }
}

const useLineMessageIds = (document) => {
  for (const row of document.querySelectorAll('[data-bt-message-id]')) {
    row.setAttribute('data-bt-message-id', `line:${row.getAttribute('data-bt-message-turn')}`)
  }
}

test('room history controller hides older turns, toggles markers and stamps new rows without touching EarlierParts', async (t) => {
  const env = makeController()
  t.after(() => { env.stop(); env.dom.window.close() })
  const { controller, document } = env
  const snap = controller.source.getSnapshot()
  assert.equal(snap.active, true)
  assert.equal(snap.ready, true)
  assert.equal(snap.expanded, false)
  assert.equal(snap.hiddenCount, 3)
  assert.equal(snap.foldable, true)
  assert.equal(snap.totalTurns, 8)
  for (const turn of [1, 2, 3]) {
    assert.ok(document.querySelector(`[data-chat-turn="${turn}"]`).hasAttribute('data-bt-room-collapsed'), `turn ${turn} collapsed`)
  }
  for (const turn of [4, 5, 6, 7, 8]) {
    assert.equal(document.querySelector(`[data-chat-turn="${turn}"]`).hasAttribute('data-bt-room-collapsed'), false, `turn ${turn} visible`)
  }
  const earlier = document.getElementById('earlier')
  assert.equal(earlier.hasAttribute('data-bt-room-collapsed'), false)
  assert.ok(document.getElementById('clean'))
  assert.equal(document.querySelector('[data-bt-room-collapsed]').hasAttribute('hidden'), false, 'hidden attr is owned by DSH')

  const seen = []
  const off = controller.source.subscribe(() => seen.push(controller.source.getSnapshot()))
  env.target.set(snapshotOf([1, 2, 3, 4, 5, 6, 7, 8]))
  assert.equal(seen.length, 0, 'unchanged turns do not republish a new snapshot')

  const newHidden = document.createElement('div')
  newHidden.setAttribute('data-chat-turn', '2')
  document.getElementById('flow').appendChild(newHidden)
  const newVisible = document.createElement('div')
  newVisible.setAttribute('data-chat-turn', '6')
  document.getElementById('flow').appendChild(newVisible)
  await delay(10)
  assert.ok(newHidden.hasAttribute('data-bt-room-collapsed'))
  assert.equal(newVisible.hasAttribute('data-bt-room-collapsed'), false)

  newVisible.setAttribute('data-chat-turn', '3')
  await delay(10)
  assert.ok(newVisible.hasAttribute('data-bt-room-collapsed'), 'attribute changes re-stamp rows')

  assert.equal(controller.toggle('bot-1'), false)
  assert.equal(controller.toggle('room-1'), true)
  assert.equal(controller.source.getSnapshot().expanded, true)
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
  assert.ok(seen.at(-1).expanded)
  off()

  assert.equal(controller.toggle('room-1'), false)
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.ok(document.querySelector('[data-chat-turn="1"]').hasAttribute('data-bt-room-collapsed'))

  env.setMain('bot-1')
  env.sessions.set({})
  const inactive = controller.source.getSnapshot()
  assert.equal(inactive.active, false)
  assert.equal(roomHistoryDecision(inactive, 'bot-1', 1), 'show')
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 0)

  env.setMain('room-1')
  env.sessions.set({})
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.ok(document.querySelector('[data-chat-turn="1"]').hasAttribute('data-bt-room-collapsed'))
  assert.ok(document.getElementById('earlier'))
})

test('jump into a folded room auto-expands hidden history while a recent hit stays folded', (t) => {
  const env = makeController({ main: 'bot-1' })
  t.after(() => { env.stop(); env.dom.window.close() })
  const { controller, document } = env
  const olderJump = messageJumpTarget('room-1', { turn: 2, snippet: 'message 2', role: 'response', messageId: 'm2' })
  assert.equal(olderJump.sessionId, 'room-1')
  assert.equal(olderJump.messageId, 'm2')
  assert.equal(controller.expandFor('room-1', olderJump), false)
  env.setMain('room-1')
  env.sessions.set({})
  assert.equal(controller.source.getSnapshot().expanded, true)
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
  const row = findMessageRow(document, olderJump)
  assert.ok(row)
  assert.equal(row.getAttribute('data-bt-message-id'), 'm2')

  assert.equal(controller.toggle('room-1'), false)
  assert.ok(document.querySelector('[data-chat-turn="2"]').hasAttribute('data-bt-room-collapsed'))
  const recentJump = messageJumpTarget('room-1', { turn: 7, snippet: 'message 7', role: 'response', messageId: 'm7' })
  assert.equal(controller.expandFor('room-1', recentJump), false)
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.ok(findMessageRow(document, recentJump))

  env.setMain('bot-1')
  env.sessions.set({})
  env.setMain('room-1')
  env.sessions.set({})
  assert.equal(controller.source.getSnapshot().expanded, false, 'switching away and back restores the folded default')
})

test('messageId-only View result jump stays folded in the latest five turns and locates the row', async (t) => {
  const env = makeController()
  t.after(() => { env.stop(); env.dom.window.close() })
  const { controller, document } = env
  useLineMessageIds(document)
  env.dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  const jump = messageJumpTarget('room-1', {
    group: true,
    role: 'response',
    messageId: 'line:7',
    sessionIds: ['room-1', 'room-2'],
  })
  assert.equal(jump.turn, undefined)
  assert.equal(controller.expandFor('room-1', jump), false)
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 3)
  assert.ok(findMessageRow(document, jump))
  const outcomes = []
  const cancel = jumpToMessageThroughHistory(document, jump, () => 'room-1', () => true, null, {
    settleMs: 0,
    onFinished: outcome => outcomes.push(outcome),
  })
  t.after(cancel)
  await delay(30)
  assert.deepEqual(outcomes, ['found'])
  assert.equal(controller.source.getSnapshot().expanded, false)
  assert.ok(document.querySelector('[data-bt-message-id="line:7"]').classList.contains('bt-message-jump'))

  const older = messageJumpTarget('room-1', {
    group: true,
    role: 'response',
    messageId: 'line:2',
    sessionIds: ['room-1', 'room-2'],
  })
  assert.equal(controller.expandFor('room-1', older), true)
  assert.equal(controller.source.getSnapshot().expanded, true)
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
  assert.ok(findMessageRow(document, older))
  const olderOutcomes = []
  const cancelOlder = jumpToMessageThroughHistory(document, older, () => 'room-1', () => true, null, {
    settleMs: 0,
    onFinished: outcome => olderOutcomes.push(outcome),
  })
  t.after(cancelOlder)
  await delay(30)
  assert.deepEqual(olderOutcomes, ['found'])
})

test('cross-session pending messageId-only jump keeps recent targets folded and expands older ones', async (t) => {
  for (const scenario of [
    { messageId: 'line:7', expanded: false },
    { messageId: 'line:2', expanded: true },
  ]) {
    const env = makeController({ main: 'bot-1' })
    t.after(() => { env.stop(); env.dom.window.close() })
    useLineMessageIds(env.document)
    const jump = messageJumpTarget('room-1', {
      group: true,
      role: 'response',
      messageId: scenario.messageId,
      sessionIds: ['room-1', 'room-2'],
    })
    assert.equal(env.controller.expandFor('room-1', jump), false)
    env.setMain('room-1')
    env.sessions.set({})
    const ready = env.controller.source.getSnapshot()
    assert.equal(ready.ready, true)
    assert.equal(ready.expanded, scenario.expanded, scenario.messageId)
    if (scenario.expanded) {
      assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
    } else {
      assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 3)
      await delay(30)
      assert.equal(env.controller.source.getSnapshot().expanded, false)
    }
    assert.ok(findMessageRow(env.document, jump))
  }
})

test('a messageId-only jump into a mounted lazy GroupReplies range stays folded', (t) => {
  const env = makeController()
  useLineMessageIds(env.document)
  env.document.querySelector('[data-bt-message-id="line:7"]').remove()
  let activated = 0
  const off = registerGroupReplyTarget({
    sessionId: 'room-1',
    from: 7,
    to: 7,
    activate: () => {
      activated += 1
      return Promise.resolve()
    },
  })
  t.after(() => { off(); env.stop(); env.dom.window.close() })
  const jump = messageJumpTarget('room-1', {
    group: true,
    role: 'response',
    messageId: 'line:7',
    sessionIds: ['room-1', 'room-2'],
  })
  assert.equal(env.controller.expandFor('room-1', jump), false)
  assert.equal(env.controller.source.getSnapshot().expanded, false)
  assert.equal(activated, 0, 'probing the mounted range does not wake it by itself')
})

test('cross-session pending messageId-only jump stays folded until a recent target is ruled out', async (t) => {
  const recentEnv = makeController({ main: 'bot-1', pendingProbeMs: 60 })
  t.after(() => { recentEnv.stop(); recentEnv.dom.window.close() })
  useLineMessageIds(recentEnv.document)
  const recentFlow = recentEnv.document.getElementById('flow')
  for (const row of recentFlow.querySelectorAll('[data-chat-turn]')) row.remove()
  const recentJump = messageJumpTarget('room-1', {
    group: true,
    role: 'response',
    messageId: 'line:7',
    sessionIds: ['room-1', 'room-2'],
  })
  assert.equal(recentEnv.controller.expandFor('room-1', recentJump), false)
  recentEnv.setMain('room-1')
  recentEnv.sessions.set({})
  const ready = recentEnv.controller.source.getSnapshot()
  assert.equal(ready.ready, true)
  assert.equal(ready.expanded, false)
  assert.equal(ready.foldable, true)
  const row = recentEnv.document.createElement('div')
  row.setAttribute('data-chat-turn', '7')
  const bubble = recentEnv.document.createElement('div')
  bubble.setAttribute('data-bt-message-session', 'room-1')
  bubble.setAttribute('data-bt-message-turn', '7')
  bubble.setAttribute('data-bt-message-role', 'response')
  bubble.setAttribute('data-bt-message-id', 'line:7')
  row.appendChild(bubble)
  recentFlow.appendChild(row)
  await delay(30)
  assert.equal(recentEnv.controller.source.getSnapshot().expanded, false)
  bubble.remove()
  await delay(100)
  assert.equal(recentEnv.controller.source.getSnapshot().expanded, false, 'a resolved recent hit clears pending instead of expanding later')

  const missingEnv = makeController({ main: 'bot-1', pendingProbeMs: 40 })
  t.after(() => { missingEnv.stop(); missingEnv.dom.window.close() })
  useLineMessageIds(missingEnv.document)
  const missingFlow = missingEnv.document.getElementById('flow')
  for (const row of missingFlow.querySelectorAll('[data-chat-turn]')) row.remove()
  const olderJump = messageJumpTarget('room-1', {
    group: true,
    role: 'response',
    messageId: 'line:2',
    sessionIds: ['room-1', 'room-2'],
  })
  assert.equal(missingEnv.controller.expandFor('room-1', olderJump), false)
  missingEnv.setMain('room-1')
  missingEnv.sessions.set({})
  assert.equal(missingEnv.controller.source.getSnapshot().ready, true)
  assert.equal(missingEnv.controller.source.getSnapshot().expanded, false, 'a freshly ready room starts folded before the target is ruled out')
  await delay(120)
  assert.equal(missingEnv.controller.source.getSnapshot().expanded, true)
  assert.equal(missingEnv.document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
})

test('a jump target older than the loaded window stays expanded as history pages arrive', (t) => {
  const env = makeController({ main: 'bot-1', turns: [3, 4, 5, 6, 7] })
  t.after(() => { env.stop(); env.dom.window.close() })
  const jump = messageJumpTarget('room-1', { turn: 2, messageId: 'm2', role: 'response' })
  assert.equal(env.controller.expandFor('room-1', jump), false)
  env.setMain('room-1')
  env.sessions.set({})
  const ready = env.controller.source.getSnapshot()
  assert.equal(ready.ready, true)
  assert.equal(ready.foldable, false)
  assert.equal(ready.expanded, true)
  env.target.set(snapshotOf([1, 2, 3, 4, 5, 6, 7]))
  const loaded = env.controller.source.getSnapshot()
  assert.equal(loaded.hiddenCount, 2)
  assert.equal(loaded.expanded, true)
  assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
})

test('a missing chat target stays pending briefly then fails open instead of hiding every row', (t) => {
  const env = makeController({ targetFor: () => undefined, targetTimeoutMs: 1000 })
  t.after(() => { env.stop(); env.dom.window.close() })
  const pending = env.controller.source.getSnapshot()
  assert.equal(pending.active, true)
  assert.equal(pending.ready, false)
  assert.equal(roomHistoryDecision(pending, 'room-1', 1), 'pending')
  assert.equal(env.document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
  env.stop()

  const open = makeController({ targetFor: () => undefined, targetTimeoutMs: 0 })
  t.after(() => { open.stop(); open.dom.window.close() })
  const ready = open.controller.source.getSnapshot()
  assert.equal(ready.active, true)
  assert.equal(ready.ready, true)
  assert.equal(ready.hiddenCount, 0)
  assert.equal(roomHistoryDecision(ready, 'room-1', 1), 'show')
})

test('stop removes markers and detaches the mutation observer', async (t) => {
  const env = makeController()
  t.after(() => env.dom.window.close())
  const { controller, document } = env
  assert.ok(document.querySelector('[data-bt-room-collapsed]'))
  env.stop()
  assert.equal(document.querySelectorAll('[data-bt-room-collapsed]').length, 0)
  assert.equal(controller.source.getSnapshot().active, false)
  const row = document.createElement('div')
  row.setAttribute('data-chat-turn', '1')
  document.getElementById('flow').appendChild(row)
  await delay(10)
  assert.equal(row.hasAttribute('data-bt-room-collapsed'), false)
})

const headerBundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/client/header.js', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const headerSource = headerBundle.outputFiles[0].text

test('RoomHistoryBar portals a fold toggle above the transcript without touching the header button row', async (t) => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="center" data-bt-center>
      <div id="head-mount"><div class="bt-head"></div></div>
      <div id="scroll" data-bt-scroll>
        <div id="col" data-bt-column>
          <div id="flow" data-bt-flow><div class="msg">message</div></div>
        </div>
      </div>
    </div>
  </body></html>`, { url: 'http://localhost/' })
  const win = dom.window
  const { document } = win
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = cb => setTimeout(() => cb(performance.now()), 0)
  win.cancelAnimationFrame = id => clearTimeout(id)
  const globalKeys = [
    'window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node',
    'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const installed = {
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    Event: win.Event,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  let root = null
  t.after(async () => {
    if (root) await act(async () => { root.unmount() })
    for (const [key, desc] of saved) {
      if (desc === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, desc)
    }
    dom.window.close()
  })

  const localModule = { exports: {} }
  runInNewContext(headerSource, {
    module: localModule,
    exports: localModule.exports,
    window: win,
    document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: () => null }
      throw new Error(`unexpected module: ${name}`)
    },
  })
  const { RoomHistoryBar } = localModule.exports
  assert.equal(typeof RoomHistoryBar, 'function')

  let state = {
    active: true,
    sessionId: 'room-1',
    roomId: 'room-1',
    ready: true,
    expanded: false,
    foldable: true,
    hiddenCount: 3,
    hiddenTurns: new Set([1, 2, 3]),
  }
  const toggles = []
  const headRef = { current: document.querySelector('.bt-head') }
  const mount = document.createElement('div')
  document.body.appendChild(mount)
  root = createRoot(mount)
  const renderBar = async () => {
    await act(async () => {
      root.render(h(RoomHistoryBar, {
        sessionId: 'room-1',
        roomId: 'room-1',
        headRef,
        useRoomHistory: select => select(state),
        actions: {
          toggleRoomHistory: (id) => {
            toggles.push(id)
            state = { ...state, expanded: !state.expanded }
          },
        },
      }))
    })
  }
  await renderBar()
  const host = document.querySelector('[data-bt-room-history]')
  const flow = document.getElementById('flow')
  assert.ok(host)
  assert.equal(host.parentElement, flow.parentElement)
  assert.equal(host.nextElementSibling, flow)
  assert.equal(document.querySelectorAll('.bt-head button').length, 0)
  const button = host.querySelector('button[data-bt-room-history-toggle]')
  assert.ok(button)
  assert.equal(button.getAttribute('aria-expanded'), 'false')
  assert.match(button.textContent, /Earlier group messages are folded/)
  assert.match(button.textContent, /3/)

  await act(async () => {
    button.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))
  })
  assert.deepEqual(toggles, ['room-1'])
  await renderBar()
  const expandedButton = host.querySelector('button[data-bt-room-history-toggle]')
  assert.equal(expandedButton.getAttribute('aria-expanded'), 'true')
  assert.equal(expandedButton.textContent, 'Collapse earlier group messages')

  const clean = document.createElement('div')
  clean.className = 'bt-clean-earlier'
  flow.parentElement.insertBefore(clean, flow)
  await delay(20)
  assert.equal(document.querySelector('[data-bt-room-history]').nextElementSibling, clean)
  assert.equal(clean.nextElementSibling, flow)

  state = { ...state, expanded: false, foldable: false, hiddenCount: 0, hiddenTurns: new Set() }
  await renderBar()
  assert.equal(document.querySelector('[data-bt-room-history]'), null)
})
