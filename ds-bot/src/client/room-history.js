import { createElement as h } from 'react'
import { findMessageRow, hasGroupReplyTarget } from './message-jump.js'
import { createSource } from './sources.js'

export const ROOM_HISTORY_KEEP = 5

const EMPTY_TURN_SET = new Set()
const readState = state => state

export const EMPTY_ROOM_HISTORY = Object.freeze({
  active: false,
  sessionId: null,
  roomId: null,
  ready: false,
  expanded: false,
  hiddenTurns: EMPTY_TURN_SET,
  hiddenCount: 0,
  foldable: false,
  totalTurns: 0,
})

export function isVisibleChatNode(node) {
  if (!node || typeof node !== 'object') return false
  if (node.kind === 'command') {
    if (node.data?.name === 'permission') return false
    if (node.data?.name === 'team' && node.data?.outcome?.kind !== 'error') {
      const selection = typeof node.data.args === 'string' ? node.data.args.trim() : ''
      if (selection === 'on' || selection === 'off') return false
    }
  }
  return node.visibility === 'visible' && node.kind !== 'system-prompt'
}

export function chatNodeTurn(node) {
  const location = node?.location
  if (location?.kind === 'turn' || location?.kind === 'step') {
    const turn = location.turn?.turn
    if (Number.isInteger(turn)) return turn
  }
  if (Number.isInteger(node?.data?.turn)) return node.data.turn
  if (Number.isInteger(node?.turn)) return node.turn
  return undefined
}

export function turnTailTurn(turn) {
  if (Number.isInteger(turn)) return turn
  if (Number.isInteger(turn?.turn)) return turn.turn
  if (Number.isInteger(turn?.turn?.turn)) return turn.turn.turn
  return undefined
}

// Both controllers ask for the same chat snapshot on every streaming update. The DSH
// chat store keeps its node collection across updates and only replaces `order` when
// the visible structure changes, so one cached combined plan serves both and a
// content-only update only reclassifies the nodes whose references changed.
const snapshotPlans = new WeakMap()

const normalizedKeep = keep => (Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : ROOM_HISTORY_KEEP)

function valuesTokenOf(nodes) {
  if (!nodes || nodes instanceof Map || typeof nodes.values !== 'function') return null
  try {
    const values = nodes.values()
    return Array.isArray(values) ? values : null
  } catch {
    return null
  }
}

function buildSnapshotPlans(nodes, order, keep, valuesToken = null) {
  const useOrder = Array.isArray(order) && typeof nodes?.get === 'function'
  const keys = useOrder ? order.slice() : null
  const nodesAt = []
  if (useOrder) {
    nodesAt.length = keys.length
    for (let i = 0; i < keys.length; i += 1) {
      let node
      try { node = nodes.get(keys[i]) } catch { node = undefined }
      nodesAt[i] = node === null ? undefined : node
    }
  } else if (valuesToken !== null || (nodes && typeof nodes.values === 'function')) {
    try {
      for (const node of valuesToken !== null ? valuesToken : nodes.values()) nodesAt.push(node === null ? undefined : node)
    } catch { /* snapshot still loading */ }
  }
  const turnsAt = []
  const visibleAt = new Uint8Array(nodesAt.length)
  const seen = new Set()
  const turns = []
  const allTurns = new Set()
  const keyByTurn = new Map()
  const turnByKey = new Map()
  const nodesByTurn = new Map()
  for (let i = 0; i < nodesAt.length; i += 1) {
    const node = nodesAt[i]
    if (node === undefined) continue
    const turn = chatNodeTurn(node)
    const visible = isVisibleChatNode(node)
    turnsAt[i] = turn
    visibleAt[i] = visible ? 1 : 0
    if (Number.isInteger(turn)) {
      allTurns.add(turn)
      if (useOrder) {
        const key = keys[i]
        if (!keyByTurn.has(turn)) keyByTurn.set(turn, key)
        if (key !== undefined && key !== null) turnByKey.set(String(key), turn)
      }
      let bucket = nodesByTurn.get(turn)
      if (bucket === undefined) {
        bucket = []
        nodesByTurn.set(turn, bucket)
      }
      bucket.push(node)
    }
    if (visible && Number.isInteger(turn) && !seen.has(turn)) {
      seen.add(turn)
      turns.push(turn)
    }
  }
  const split = Math.max(0, turns.length - keep)
  const older = turns.slice(0, split)
  const recentTurns = turns.slice(split)
  let hiddenTurns = EMPTY_TURN_SET
  if (older.length > 0) {
    const hidden = new Set(older)
    if (recentTurns.length > 0) {
      const cutoff = recentTurns[0]
      for (const turn of allTurns) {
        if (turn < cutoff) hidden.add(turn)
      }
    }
    hiddenTurns = hidden
  }
  const history = {
    totalTurns: turns.length,
    hiddenTurns,
    hiddenCount: hiddenTurns.size,
    foldable: older.length > 0,
    recentTurns,
  }
  const rankByTurn = new Map()
  for (let index = 0; index < turns.length; index += 1) rankByTurn.set(turns[index], index)
  const progressive = {
    turns,
    totalTurns: turns.length,
    rankByTurn,
    keyByTurn,
    turnByKey,
    nodesByTurn,
    recentTurns: history.recentTurns,
    hiddenTurns: history.hiddenTurns,
    hiddenCount: history.hiddenCount,
  }
  return { useOrder, keys, nodesAt, turnsAt, visibleAt, plan: { history, progressive } }
}

function refreshSnapshotPlans(entry, snapshot, nodes, order, token) {
  const useOrder = Array.isArray(order) && typeof nodes?.get === 'function'
  if (useOrder !== entry.useOrder) return null
  const changes = []
  if (useOrder) {
    const keys = entry.keys
    if (order.length !== keys.length) return null
    for (let i = 0; i < keys.length; i += 1) {
      const key = order[i]
      if (key !== keys[i]) return null
      let node
      try { node = nodes.get(key) } catch { node = undefined }
      if (node === null) node = undefined
      const previous = entry.nodesAt[i]
      if (node === previous) continue
      const turn = node === undefined ? undefined : chatNodeTurn(node)
      const visible = node === undefined ? 0 : (isVisibleChatNode(node) ? 1 : 0)
      if (turn !== entry.turnsAt[i] || visible !== entry.visibleAt[i]) return null
      changes.push({ index: i, previous, next: node, turn })
    }
  } else {
    if (token !== null && entry.valuesToken === token) {
      entry.snapshot = snapshot
      return entry.plan
    }
    const values = []
    try {
      if (token !== null) {
        for (const node of token) values.push(node === null ? undefined : node)
      } else if (nodes && typeof nodes.values === 'function') {
        for (const node of nodes.values()) values.push(node === null ? undefined : node)
      }
    } catch { return null }
    if (values.length !== entry.nodesAt.length) return null
    for (let i = 0; i < values.length; i += 1) {
      const node = values[i]
      const previous = entry.nodesAt[i]
      if (node === previous) continue
      const turn = node === undefined ? undefined : chatNodeTurn(node)
      const visible = node === undefined ? 0 : (isVisibleChatNode(node) ? 1 : 0)
      if (turn !== entry.turnsAt[i] || visible !== entry.visibleAt[i]) return null
      changes.push({ index: i, previous, next: node, turn })
    }
  }
  if (changes.length > 0) {
    let nextNodesByTurn = null
    let clonedBuckets = null
    for (const change of changes) {
      if (!Number.isInteger(change.turn)) continue
      const previousBucket = entry.plan.progressive.nodesByTurn.get(change.turn)
      const at = previousBucket === undefined ? -1 : previousBucket.indexOf(change.previous)
      if (at < 0) return null
      if (nextNodesByTurn === null) nextNodesByTurn = new Map(entry.plan.progressive.nodesByTurn)
      if (clonedBuckets === null) clonedBuckets = new Map()
      let bucket = clonedBuckets.get(change.turn)
      if (bucket === undefined) {
        bucket = previousBucket.slice()
        clonedBuckets.set(change.turn, bucket)
        nextNodesByTurn.set(change.turn, bucket)
      }
      bucket[at] = change.next
    }
    for (const change of changes) entry.nodesAt[change.index] = change.next
    if (nextNodesByTurn !== null) {
      const progressive = { ...entry.plan.progressive, nodesByTurn: nextNodesByTurn }
      entry.plan = { history: entry.plan.history, progressive }
    }
  }
  entry.order = useOrder ? order : entry.order
  if (!useOrder) entry.valuesToken = token
  entry.snapshot = snapshot
  return entry.plan
}

function chatSnapshotPlans(snapshot, keep = ROOM_HISTORY_KEEP) {
  if (!snapshot || typeof snapshot !== 'object') return null
  const limit = normalizedKeep(keep)
  const nodes = snapshot.nodes
  const order = snapshot.order
  const useOrder = Array.isArray(order) && typeof nodes?.get === 'function'
  const cacheable = nodes !== null && (typeof nodes === 'object' || typeof nodes === 'function')
  const entry = cacheable ? snapshotPlans.get(nodes) : undefined
  // Order-mode snapshots never touch nodes.values(): in DSH that getter rebuilds its
  // cached visible-node array after every content update, which we must not trigger.
  let token = null
  let tokenRead = false
  if (entry !== undefined && entry.keep === limit) {
    if (entry.snapshot === snapshot) return entry.plan
    if (!useOrder && cacheable) {
      token = valuesTokenOf(nodes)
      tokenRead = true
    }
    const refreshed = refreshSnapshotPlans(entry, snapshot, nodes, order, token)
    if (refreshed !== null) return refreshed
  }
  if (!useOrder && cacheable && !tokenRead) token = valuesTokenOf(nodes)
  const built = buildSnapshotPlans(nodes, order, limit, token)
  if (!cacheable) return built.plan
  snapshotPlans.set(nodes, {
    keep: limit,
    snapshot,
    useOrder: built.useOrder,
    order: built.useOrder ? order : null,
    keys: built.keys,
    nodesAt: built.nodesAt,
    turnsAt: built.turnsAt,
    visibleAt: built.visibleAt,
    valuesToken: token,
    plan: built.plan,
  })
  return built.plan
}

export function roomHistoryPlan(snapshot, keep = ROOM_HISTORY_KEEP) {
  const plans = chatSnapshotPlans(snapshot, keep)
  return plans === null ? null : plans.history
}

export function sharedSnapshotPlans(snapshot, keep = ROOM_HISTORY_KEEP) {
  return chatSnapshotPlans(snapshot, keep)
}

export function roomHistoryPlanIsEmpty(plan) {
  return plan !== null && plan !== undefined && plan.totalTurns === 0
}

export function roomHistoryDecision(state, sessionId, turn) {
  if (!state?.active || (state.sessionId !== sessionId && state.roomId !== sessionId)) return 'show'
  if (!Number.isInteger(turn)) return 'show'
  if (!state.ready) return 'pending'
  if (state.expanded) return 'show'
  return state.hiddenTurns?.has?.(turn) ? 'hide' : 'show'
}

const useShowAll = () => 'show'

export function gateRoomHistory(Component, kind = 'node') {
  function RoomHistoryGate(props) {
    const read = typeof props?.useRoomHistory === 'function' ? props.useRoomHistory : useShowAll
    const state = read(readState)
    const turn = kind === 'tail' ? turnTailTurn(props?.turn) : chatNodeTurn(props?.node)
    const decision = roomHistoryDecision(state, props?.sessionId, turn)
    if (decision !== 'show') return null
    return h(Component, props)
  }
  RoomHistoryGate.displayName = `RoomHistory(${Component.displayName || Component.name || 'Cell'})`
  return RoomHistoryGate
}

const sameTurns = (a, b) => a === b || (a.size === b.size && Array.from(a).every(turn => b.has(turn)))

export function createRoomHistoryController({
  mainView,
  sessions,
  roster,
  surface,
  targetFor,
  document: doc = globalThis.document,
  MutationObserver: MutationObserverCtor = globalThis.MutationObserver,
  keep = ROOM_HISTORY_KEEP,
  now = () => Date.now(),
  targetTimeoutMs = 3000,
  pendingTtlMs = 10000,
  pendingProbeMs = 150,
  mountPending,
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
} = {}) {
  const source = createSource(EMPTY_ROOM_HISTORY)
  let state = EMPTY_ROOM_HISTORY
  let started = false
  let syncing = false
  let rerun = false
  let expanded = false
  let boundMain = undefined
  let target = null
  let targetOff = null
  let observer = null
  let retryTimer = null
  let readyDeadline = 0
  let pending = null
  let pendingTimer = null
  let pendingProbeTimer = null
  let probeTarget = false
  let recentTurns = []
  let seenTurns = false
  let cleanup = null
  const subscriptions = []

  const readRoster = () => {
    try { return roster?.getSnapshot?.() ?? null } catch { return null }
  }
  const readMode = () => {
    try { return surface?.getSnapshot?.()?.mode } catch { return undefined }
  }
  const readMain = () => {
    try {
      const id = typeof mainView === 'function' ? mainView() : undefined
      return typeof id === 'string' && id !== '' ? id : null
    } catch { return null }
  }
  const stopRetry = () => {
    if (retryTimer !== null && retryTimer !== undefined) clearTimer(retryTimer)
    retryTimer = null
  }
  const scheduleRetry = () => {
    if (retryTimer !== null && retryTimer !== undefined) return
    retryTimer = setTimer(() => {
      retryTimer = null
      sync()
    }, 80)
  }
  const clearPending = () => {
    pending = null
    if (pendingTimer !== null && pendingTimer !== undefined) clearTimer(pendingTimer)
    pendingTimer = null
    if (pendingProbeTimer !== null && pendingProbeTimer !== undefined) clearTimer(pendingProbeTimer)
    pendingProbeTimer = null
  }
  const unbindTarget = () => {
    if (typeof targetOff === 'function') {
      try { targetOff() } catch { /* listener already disposed */ }
    }
    targetOff = null
    target = null
  }
  const bindChatTarget = (sessionId) => {
    let next
    try { next = typeof targetFor === 'function' ? targetFor(sessionId) : undefined } catch { next = undefined }
    if (!next || typeof next.getSnapshot !== 'function') next = null
    if (next === target) return
    if (typeof targetOff === 'function') {
      try { targetOff() } catch { /* listener already disposed */ }
    }
    targetOff = null
    target = next
    if (target && typeof target.subscribe === 'function') {
      try { targetOff = target.subscribe(() => sync()) } catch { targetOff = null }
    }
  }

  const stampElement = (element) => {
    if (!element || typeof element.getAttribute !== 'function') return
    const raw = element.getAttribute('data-chat-turn')
    const turn = raw !== null && raw !== undefined && String(raw).trim() !== '' ? Number(raw) : NaN
    const hide = state.active && state.ready && !state.expanded && state.hiddenTurns.size > 0
      && Number.isInteger(turn) && state.hiddenTurns.has(turn)
    const marked = typeof element.hasAttribute === 'function' && element.hasAttribute('data-bt-room-collapsed')
    if (hide) {
      if (!marked) element.setAttribute('data-bt-room-collapsed', '')
    } else if (marked) {
      element.removeAttribute('data-bt-room-collapsed')
    }
  }
  const applyMarkers = () => {
    if (!doc || typeof doc.querySelectorAll !== 'function') return
    const hide = state.active && state.ready && !state.expanded && state.hiddenTurns.size > 0
    if (!hide) {
      for (const element of doc.querySelectorAll('[data-bt-room-collapsed]')) element.removeAttribute('data-bt-room-collapsed')
      return
    }
    for (const element of doc.querySelectorAll('[data-chat-turn],[data-bt-room-collapsed]')) stampElement(element)
  }
  const onMutations = (records) => {
    if (!state.active || !state.ready || state.expanded || state.hiddenTurns.size === 0) return
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target?.nodeType === 1) stampElement(record.target)
        continue
      }
      const added = record.addedNodes
      if (!added) continue
      for (const node of added) {
        if (node?.nodeType !== 1) continue
        if (node.hasAttribute?.('data-chat-turn')) stampElement(node)
        const nested = node.querySelectorAll?.('[data-chat-turn]')
        if (nested) for (const element of nested) stampElement(element)
      }
    }
  }
  const bindObserver = () => {
    if (observer || !MutationObserverCtor || !doc) return
    const root = doc.body ?? doc.documentElement
    if (!root) return
    try {
      observer = new MutationObserverCtor(onMutations)
      observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-chat-turn'] })
    } catch {
      observer = null
    }
  }

  const publish = (next) => {
    const same = state === next || (
      state.active === next.active
      && state.sessionId === next.sessionId
      && state.roomId === next.roomId
      && state.ready === next.ready
      && state.expanded === next.expanded
      && state.hiddenCount === next.hiddenCount
      && state.foldable === next.foldable
      && state.totalTurns === next.totalTurns
      && state.hiddenTurns === next.hiddenTurns
    )
    if (same) return
    state = next
    source.set(state)
    applyMarkers()
  }

  const targetOfInfo = info => ({
    sessionId: info.sessionId,
    ...(Array.isArray(info.sessionIds) && info.sessionIds.length > 0 ? { sessionIds: info.sessionIds } : {}),
    ...(info.role !== undefined ? { role: info.role } : {}),
    ...(info.group ? { group: true } : {}),
    messageId: info.messageId,
  })
  const targetMountedInRecent = (info) => {
    if (!info?.messageId || !doc || typeof doc.querySelectorAll !== 'function') return false
    const target = targetOfInfo(info)
    if (findMessageRow(doc, target)) return true
    return hasGroupReplyTarget(target)
  }
  const hasTargetSessionDom = (info) => {
    if (!doc || typeof doc.querySelectorAll !== 'function') return false
    const allowed = new Set([state.sessionId, info.sessionId].filter(Boolean))
    for (const row of doc.querySelectorAll('[data-bt-message-session]')) {
      if (allowed.has(row.getAttribute('data-bt-message-session'))) return true
    }
    return false
  }
  const isMountPending = (info) => {
    if (typeof mountPending !== 'function') return false
    try { return mountPending(info) === true } catch { return false }
  }
  const expandPending = () => {
    clearPending()
    if (!state.expanded) {
      expanded = true
      publish({ ...state, expanded: true })
    }
  }
  const ensurePendingDeadlines = (info) => {
    const at = now()
    if (!Number.isFinite(info.probeDeadline)) info.probeDeadline = at + pendingProbeMs
    if (!Number.isFinite(info.mountDeadline)) info.mountDeadline = at + pendingProbeMs * 4
    return at
  }
  const probePending = (info) => {
    pendingProbeTimer = null
    if (pending !== info) return
    if (!state.active || !state.ready || state.roomId !== info.roomId) return
    if (targetMountedInRecent(info)) { clearPending(); return }
    const at = ensurePendingDeadlines(info)
    if (isMountPending(info)) {
      if (at >= info.mountDeadline) { expandPending(); return }
      info.probeDeadline = Math.min(at + pendingProbeMs, info.mountDeadline)
      pendingProbeTimer = setTimer(() => probePending(info), 30)
      return
    }
    if (hasTargetSessionDom(info)) { expandPending(); return }
    const remaining = info.probeDeadline - at
    if (remaining <= 0) { expandPending(); return }
    pendingProbeTimer = setTimer(() => probePending(info), Math.min(30, remaining))
  }
  const evaluatePendingTarget = (info) => {
    if (targetMountedInRecent(info)) { clearPending(); return }
    const at = ensurePendingDeadlines(info)
    if (isMountPending(info)) {
      if (at >= info.mountDeadline) { expandPending(); return }
      info.probeDeadline = Math.min(at + pendingProbeMs, info.mountDeadline)
      if (pendingProbeTimer === null || pendingProbeTimer === undefined) {
        pendingProbeTimer = setTimer(() => probePending(info), 30)
      }
      return
    }
    if (hasTargetSessionDom(info)) { expandPending(); return }
    if (at >= info.probeDeadline) { expandPending(); return }
    if (pendingProbeTimer === null || pendingProbeTimer === undefined) {
      pendingProbeTimer = setTimer(() => probePending(info), 0)
    }
  }

  const syncOnce = () => {
    const activeMain = readMain()
    const sessionChanged = activeMain !== boundMain
    if (sessionChanged) {
      boundMain = activeMain
      expanded = false
      recentTurns = []
      seenTurns = false
      readyDeadline = now() + targetTimeoutMs
      stopRetry()
      unbindTarget()
    }
    if (pending && now() >= pending.expiresAt) clearPending()

    const mode = readMode()
    const rosterSnap = readRoster()
    const enabled = mode === undefined || mode === 'bot'
    const room = activeMain && enabled ? rosterSnap?.roomsById?.[activeMain] : undefined
    const roomId = room ? room.id ?? activeMain : null

    if (sessionChanged && pending && activeMain !== null && pending.sessionId !== activeMain
      && pending.fromSession !== activeMain && pending.roomId !== roomId) {
      clearPending()
    }
    if (!room) {
      stopRetry()
      unbindTarget()
      recentTurns = []
      seenTurns = false
      publish(EMPTY_ROOM_HISTORY)
      return
    }

    if (sessionChanged || target === null || probeTarget) {
      probeTarget = false
      bindChatTarget(activeMain)
    }

    let snapshot
    if (target) {
      try { snapshot = target.getSnapshot() } catch { snapshot = undefined }
    }
    const plan = snapshot === undefined || snapshot === null ? null : roomHistoryPlan(snapshot, keep)
    const emptyPending = roomHistoryPlanIsEmpty(plan) && !seenTurns
    if ((plan === null || emptyPending) && now() < readyDeadline) {
      publish({
        active: true,
        sessionId: activeMain,
        roomId,
        ready: false,
        expanded,
        hiddenTurns: EMPTY_TURN_SET,
        hiddenCount: 0,
        foldable: false,
        totalTurns: 0,
      })
      scheduleRetry()
      return
    }
    stopRetry()
    seenTurns = plan !== null && plan.totalTurns > 0
    recentTurns = plan?.recentTurns ?? []

    const nextHidden = plan && plan.hiddenCount > 0 ? plan.hiddenTurns : EMPTY_TURN_SET
    const pendingMatch = pending && (pending.sessionId === activeMain || pending.roomId === roomId)
    if (pendingMatch && Number.isInteger(pending.turn)) {
      if (!recentTurns.includes(pending.turn)) expanded = true
      clearPending()
    } else if (pendingMatch && !pending.messageId) {
      expanded = true
      clearPending()
    }
    const hiddenTurns = sameTurns(state.hiddenTurns, nextHidden) ? state.hiddenTurns : nextHidden
    publish({
      active: true,
      sessionId: activeMain,
      roomId,
      ready: true,
      expanded,
      hiddenTurns,
      hiddenCount: nextHidden.size,
      foldable: nextHidden.size > 0,
      totalTurns: plan?.totalTurns ?? 0,
    })
    if (pendingMatch && pending?.messageId && !Number.isInteger(pending.turn)) {
      evaluatePendingTarget(pending)
    }
  }

  function sync() {
    if (!started) return
    if (syncing) {
      rerun = true
      return
    }
    syncing = true
    try {
      do {
        rerun = false
        syncOnce()
      } while (rerun)
    } finally {
      syncing = false
    }
  }

  const toggle = (sessionId) => {
    if (!state.active || !state.ready || !state.foldable) return false
    if (sessionId !== undefined && sessionId !== null
      && state.sessionId !== sessionId && state.roomId !== sessionId) return false
    clearPending()
    expanded = !state.expanded
    publish({ ...state, expanded })
    return expanded
  }

  const expandFor = (sessionId, jump) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const room = readRoster()?.roomsById?.[sessionId]
    if (!room) return false
    const roomId = room.id ?? sessionId
    const turn = Number.isInteger(jump?.turn) ? jump.turn : null
    const messageId = typeof jump?.messageId === 'string' && jump.messageId !== '' ? jump.messageId : null
    const sessionIds = Array.isArray(jump?.sessionIds) && jump.sessionIds.length > 0 ? jump.sessionIds : undefined
    const role = jump?.role
    const group = jump?.group === true
    const info = { sessionId, roomId, turn, messageId, sessionIds, role, group }
    const activeMatch = state.active && state.ready && state.roomId === roomId
    if (activeMatch) {
      clearPending()
      const inRecent = turn !== null ? recentTurns.includes(turn)
        : messageId !== null ? targetMountedInRecent(info) : false
      if (!inRecent && !state.expanded) {
        if (turn === null && messageId !== null && isMountPending(info)) {
          const next = {
            ...info,
            fromSession: boundMain,
            expiresAt: now() + pendingTtlMs,
            probeDeadline: now() + pendingProbeMs,
          }
          pending = next
          pendingTimer = setTimer(() => {
            if (pending === next) clearPending()
          }, pendingTtlMs)
          evaluatePendingTarget(next)
          return expanded
        }
        expanded = true
        publish({ ...state, expanded: true })
      }
      return expanded
    }
    clearPending()
    const next = {
      ...info,
      fromSession: boundMain,
      expiresAt: now() + pendingTtlMs,
    }
    pending = next
    pendingTimer = setTimer(() => {
      if (pending === next) clearPending()
    }, pendingTtlMs)
    return false
  }

  const start = () => {
    if (started) return () => {}
    started = true
    bindObserver()
    const watch = (store, context) => {
      if (typeof store?.subscribe !== 'function') return
      try {
        subscriptions.push(store.subscribe(() => {
          if (context) probeTarget = true
          sync()
        }))
      } catch { /* source unavailable */ }
    }
    watch(roster, true)
    watch(sessions, true)
    watch(surface, true)
    cleanup = () => {
      if (!started) return
      started = false
      for (const off of subscriptions.splice(0)) {
        try { off() } catch { /* already disposed */ }
      }
      stopRetry()
      clearPending()
      unbindTarget()
      if (observer) {
        try { observer.disconnect() } catch { /* already disconnected */ }
        observer = null
      }
      if (doc && typeof doc.querySelectorAll === 'function') {
        for (const element of doc.querySelectorAll('[data-bt-room-collapsed]')) element.removeAttribute('data-bt-room-collapsed')
      }
      const previous = state
      state = EMPTY_ROOM_HISTORY
      if (previous !== EMPTY_ROOM_HISTORY) source.set(state)
    }
    sync()
    return cleanup
  }
  const stop = () => {
    const fn = cleanup
    cleanup = null
    if (fn) fn()
  }

  return {
    source,
    start,
    stop,
    toggle,
    expandFor,
    clearPending,
    flushMarkers: applyMarkers,
  }
}
