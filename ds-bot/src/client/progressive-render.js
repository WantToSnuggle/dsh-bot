import { createElement as h } from 'react'
import { bareToolName } from '../shared/meta-tools.js'
import { estimateBubbleSize } from './lazy-render.js'
import { chatNodeTurn, isVisibleChatNode, ROOM_HISTORY_KEEP, roomHistoryDecision, roomHistoryPlan, roomHistoryPlanIsEmpty, turnTailTurn } from './room-history.js'
import { createSource } from './sources.js'
import { contentText } from './text.js'
import { CARD_TOOLS, EVENT_TOOLS } from './transcript-compaction.js'

export const PROGRESSIVE_VIEWPORT_MARGIN = 640
export const PROGRESSIVE_MOUNT_HOLD_MS = 120
export const PROGRESSIVE_TARGET_TIMEOUT_MS = 3000
export const PROGRESSIVE_SKELETON_MAX_HEIGHT = 1200
const PROGRESSIVE_SLOW_FRAME_MS = 80
const PROGRESSIVE_SLOW_BATCH_MS = 16

const EMPTY_TURN_SET = new Set()
const selectRoomShow = () => 'show'
const selectProgressiveShow = () => 'show'

export const EMPTY_PROGRESSIVE = Object.freeze({
  active: false,
  sessionId: null,
  roomId: null,
  ready: false,
  fallback: false,
  expanded: false,
  hiddenTurns: EMPTY_TURN_SET,
  activeTurns: EMPTY_TURN_SET,
  pendingCount: 0,
})

export function progressivePlan(snapshot, keep = ROOM_HISTORY_KEEP) {
  const history = roomHistoryPlan(snapshot, keep)
  if (!snapshot || !history) return null
  const nodes = snapshot.nodes
  const keyByTurn = new Map()
  const turnByKey = new Map()
  const nodesByTurn = new Map()
  const seen = new Set()
  const turns = []
  const candidates = []
  if (Array.isArray(snapshot.order) && typeof nodes?.get === 'function') {
    for (const key of snapshot.order) {
      let node
      try { node = nodes.get(key) } catch { node = undefined }
      if (node === undefined || node === null) continue
      candidates.push({ key, node })
      const turn = chatNodeTurn(node)
      if (Number.isInteger(turn)) {
        if (!keyByTurn.has(turn)) keyByTurn.set(turn, key)
        if (key !== undefined && key !== null) turnByKey.set(String(key), turn)
      }
    }
  } else if (typeof nodes?.values === 'function') {
    try {
      for (const node of nodes.values()) {
        if (node === undefined || node === null) continue
        candidates.push({ key: undefined, node })
      }
    } catch { /* snapshot still loading */ }
  }
  for (const { node } of candidates) {
    const turn = chatNodeTurn(node)
    if (!Number.isInteger(turn)) continue
    let bucket = nodesByTurn.get(turn)
    if (bucket === undefined) {
      bucket = []
      nodesByTurn.set(turn, bucket)
    }
    bucket.push(node)
    if (!isVisibleChatNode(node) || seen.has(turn)) continue
    seen.add(turn)
    turns.push(turn)
  }
  const rankByTurn = new Map()
  for (let index = 0; index < turns.length; index += 1) rankByTurn.set(turns[index], index)
  return {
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
}

function nodeIsLive(node, kind) {
  if (!node || typeof node !== 'object') return false
  if (node.kind === 'assistant-step' || kind === 'assistant') return node.data?.status === 'running'
  if (node.kind === 'tool-call' || kind === 'tool') {
    const root = node.data?.root
    if (!root || typeof root !== 'object') return false
    if (root.kind === 'tool-result' || root.phase === 'result' || root.status === 'settled') return false
    if (root.phase === 'start' || root.status === 'running' || root.kind === 'tool-call') return true
    if (Array.isArray(root.calls) && root.calls.some(call => call && call.kind !== 'tool-result' && call.phase !== 'result')) return true
    return false
  }
  return false
}

export function isLiveNode(node, kind = 'node') {
  return nodeIsLive(node, kind)
}

export function progressiveDecision(state, sessionId, node, kind = 'node', turnOverride) {
  if (!state?.active) return 'show'
  if (state.sessionId !== sessionId && state.roomId !== sessionId) {
    return typeof sessionId === 'string' && sessionId !== '' ? 'skeleton' : 'show'
  }
  const turn = turnOverride !== undefined
    ? turnOverride
    : kind === 'tail' ? turnTailTurn(node) : chatNodeTurn(node)
  if (!Number.isInteger(turn)) return 'show'
  if (!state.expanded && state.hiddenTurns?.has?.(turn)) return 'hide'
  if (state.fallback === true) return 'show'
  if (nodeIsLive(node, kind)) return 'show'
  if (!state.ready) return 'skeleton'
  return state.activeTurns?.has?.(turn) ? 'show' : 'skeleton'
}

const clampHeight = height => Math.max(0, Math.min(PROGRESSIVE_SKELETON_MAX_HEIGHT, Math.round(height)))
const lineCountFor = height => Math.max(1, Math.min(3, Math.round(height / 70)))

function nodeText(node) {
  const data = node?.data
  if (!data || typeof data !== 'object') return ''
  if (typeof data.content === 'string') return data.content
  if (Array.isArray(data.content)) return contentText(data.content)
  if (Array.isArray(data.blocks)) {
    return data.blocks
      .filter(block => block && typeof block === 'object' && (block.kind === 'text' || block.type === 'text') && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
  }
  return typeof data.text === 'string' ? data.text : ''
}

function toolNameOf(node) {
  const root = node?.data?.root
  const raw = root?.name ?? root?.call?.name ?? root?.tool ?? node?.data?.name ?? ''
  return bareToolName(raw).toLowerCase()
}

export function progressiveSkeleton(node, kind = 'node') {
  const nodeKind = node?.kind
  if (kind === 'tool' || nodeKind === 'tool-call') {
    const root = node?.data?.root
    if (root === undefined || root === null || typeof root !== 'object') {
      return { align: 'left', height: 0, width: 0, lines: 0, kind }
    }
    const name = toolNameOf(node)
    const settled = root.kind === 'tool-result' || root.phase === 'result' || root.status === 'settled'
    let height = settled ? 40 : 44
    if (name === 'group_relay') height = 160
    else if (name === 'show_view' || name === 'browser_handoff' || name === 'computer_handoff' || name === 'open_canvas' || name === 'open_reader' || name === 'mail_send') height = 132
    else if (name === 'ask_user' || name === 'ask_user_question' || name === 'request_secret' || name === 'request_connector') height = 112
    else if (CARD_TOOLS.has(name)) height = 104
    else if (EVENT_TOOLS.has(name)) height = 64
    const clamped = clampHeight(height)
    return { align: 'left', height: clamped, width: 360, lines: lineCountFor(clamped), kind }
  }
  if (kind === 'user' || nodeKind === 'user' || nodeKind === 'steering') {
    const text = nodeText(node)
    const size = estimateBubbleSize(text, { folded: false })
    const height = clampHeight(Math.max(34, size.height + 4))
    return { align: 'right', height, width: Math.max(120, Math.min(460, size.width)), lines: lineCountFor(height), kind: 'user' }
  }
  if (kind === 'question' || nodeKind === 'question-reply') {
    const height = clampHeight(96)
    return { align: 'left', height, width: 420, lines: 2, kind }
  }
  if (kind === 'failure' || nodeKind === 'turn-error') {
    const height = clampHeight(104)
    return { align: 'left', height, width: 420, lines: 2, kind }
  }
  if (kind === 'trigger' || nodeKind === 'turn-trigger') {
    const source = node?.data?.source
    if (source?.kind === 'bot' && source.handoff === true) {
      return { align: 'left', height: 38, width: 260, lines: 1, kind }
    }
    if (source?.kind === 'bot' && typeof source.role === 'string' && source.role !== 'kickoff' && source.role !== 'room' && source.role !== 'goal' && source.role !== 'task-handoff' && source.role !== 'handback') {
      const size = estimateBubbleSize(nodeText(node), { folded: false })
      const height = clampHeight(Math.max(38, size.height + 4))
      return { align: 'left', height, width: Math.max(120, Math.min(460, size.width)), lines: lineCountFor(height), kind }
    }
    return { align: 'left', height: 28, width: 240, lines: 1, kind }
  }
  const text = nodeText(node)
  const size = estimateBubbleSize(text, { folded: false })
  const height = clampHeight(Math.max(36, size.height + 4))
  return { align: 'left', height, width: Math.max(120, Math.min(560, size.width)), lines: lineCountFor(height), kind }
}

export function ProgressiveSkeleton({ plan, kind }) {
  const height = plan?.height ?? 36
  if (height <= 0) return null
  const lines = Math.max(1, Math.min(3, plan?.lines ?? 1))
  const width = Math.max(80, plan?.width ?? 240)
  const bars = []
  for (let index = 0; index < lines; index += 1) {
    const ratio = lines === 1 ? 1 : index === lines - 1 ? 0.56 : 0.84
    bars.push(h('span', {
      key: index,
      className: 'bt-prog-skel-bar',
      style: { width: `${Math.round(width * ratio)}px` },
    }))
  }
  return h('div', {
    className: `bt-prog-skel bt-prog-skel-${plan?.align === 'right' ? 'right' : 'left'} bt-prog-skel-${kind || 'node'}`,
    'data-bt-progressive-skeleton': kind || 'node',
    'aria-hidden': 'true',
    style: { minHeight: `${height}px` },
  }, bars)
}

const sameTurns = (a, b) => a === b || (a.size === b.size && Array.from(a).every(turn => b.has(turn)))

export function createProgressiveController({
  mainView,
  sessions,
  roster,
  surface,
  roomHistory,
  targetFor,
  document: doc = globalThis.document,
  keep = ROOM_HISTORY_KEEP,
  now = () => Date.now(),
  targetTimeoutMs = PROGRESSIVE_TARGET_TIMEOUT_MS,
  mountHoldMs = PROGRESSIVE_MOUNT_HOLD_MS,
  viewportMargin = PROGRESSIVE_VIEWPORT_MARGIN,
  setTimeout: setTimer = globalThis.setTimeout,
  clearTimeout: clearTimer = globalThis.clearTimeout,
  requestAnimationFrame: raf = globalThis.requestAnimationFrame,
  cancelAnimationFrame: cancelRaf = globalThis.cancelAnimationFrame,
  ResizeObserver: ResizeObserverCtor = globalThis.ResizeObserver,
} = {}) {
  const source = createSource(EMPTY_PROGRESSIVE)
  let state = EMPTY_PROGRESSIVE
  let started = false
  let syncing = false
  let rerun = false
  let boundMain = undefined
  let opening = null
  let openingFrom = undefined
  let target = null
  let targetOff = null
  let retryTimer = null
  let readyDeadline = 0
  let plan = null
  let activeTurns = new Set()
  let pendingTurns = new Set()
  let hiddenTurns = EMPTY_TURN_SET
  let expanded = false
  let recentTurns = []
  let knownTurns = new Set()
  let latestTurn = null
  let fallback = false
  let jump = null
  let jumpPending = false
  let jumpHoldUntil = 0
  let mountHoldUntil = 0
  let batchCancel = null
  let queuedTurn = null
  let slowFrame = false
  let restoreTimer = null
  let pendingSnap = null
  let scrollAttached = false
  let gesturesAttached = false
  let stickyBottom = false
  let scrollSampled = false
  let lastScrollTop = null
  let externalIntentAt = null
  let resizeObserver = null
  let observedContent = null
  let pointerDrag = false
  let touchScrolling = false
  let cleanup = null
  const EXTERNAL_INTENT_MS = 400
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
  const readRoomHistory = () => {
    try { return typeof roomHistory?.getSnapshot === 'function' ? roomHistory.getSnapshot() : null } catch { return null }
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
    unbindTarget()
    target = next
    if (target && typeof target.subscribe === 'function') {
      try { targetOff = target.subscribe(() => sync()) } catch { targetOff = null }
    }
  }
  const cancelBatch = () => {
    queuedTurn = null
    if (batchCancel) {
      const cancel = batchCancel
      batchCancel = null
      cancel()
    }
  }
  const cancelRestore = () => {
    if (restoreTimer !== null && restoreTimer !== undefined) clearTimer(restoreTimer)
    restoreTimer = null
    pendingSnap = null
  }
  const detachGestures = () => {
    if (gesturesAttached && doc && typeof doc.removeEventListener === 'function') {
      for (const [type, listener] of [
        ['wheel', onWheel],
        ['keydown', onKeyDown],
        ['pointerdown', onPointerDown],
        ['pointerup', onPointerRelease],
        ['pointercancel', onPointerRelease],
        ['click', onClick],
        ['touchmove', onTouchMove],
        ['touchend', onTouchRelease],
        ['touchcancel', onTouchRelease],
      ]) {
        try { doc.removeEventListener(type, listener, true) } catch { /* already detached */ }
      }
    }
    gesturesAttached = false
    if (resizeObserver) {
      try { resizeObserver.disconnect?.() } catch { /* already detached */ }
      resizeObserver = null
    }
    observedContent = null
    pointerDrag = false
    touchScrolling = false
  }
  const detachScroll = () => {
    if (scrollAttached && doc && typeof doc.removeEventListener === 'function') {
      try { doc.removeEventListener('scroll', onScroll, true) } catch { /* already detached */ }
    }
    scrollAttached = false
    detachGestures()
    stickyBottom = false
    scrollSampled = false
    lastScrollTop = null
    externalIntentAt = null
  }
  const resetProgress = () => {
    cancelBatch()
    cancelRestore()
    detachScroll()
    activeTurns = new Set()
    pendingTurns = new Set()
    knownTurns = new Set()
    hiddenTurns = EMPTY_TURN_SET
    recentTurns = []
    expanded = false
    latestTurn = null
    plan = null
    fallback = false
    jumpHoldUntil = 0
    mountHoldUntil = 0
    slowFrame = false
  }
  const resetAll = () => {
    resetProgress()
    stopRetry()
    jump = null
    jumpPending = false
    jumpHoldUntil = 0
    opening = null
    state = EMPTY_PROGRESSIVE
    source.set(state)
  }

  const publishState = () => {
    const activeSet = activeTurns.size > 0 ? new Set(activeTurns) : EMPTY_TURN_SET
    const next = {
      active: true,
      sessionId: state.sessionId,
      roomId: state.roomId,
      ready: state.ready,
      fallback: state.fallback,
      expanded,
      hiddenTurns,
      activeTurns: sameTurns(state.activeTurns, activeSet) ? state.activeTurns : activeSet,
      pendingCount: pendingTurns.size,
    }
    if (
      state.active === next.active
      && state.sessionId === next.sessionId
      && state.roomId === next.roomId
      && state.ready === next.ready
      && state.fallback === next.fallback
      && state.expanded === next.expanded
      && state.hiddenTurns === next.hiddenTurns
      && state.activeTurns === next.activeTurns
      && state.pendingCount === next.pendingCount
      && sameTurns(state.hiddenTurns, next.hiddenTurns)
      && sameTurns(state.activeTurns, next.activeTurns)
    ) return
    source.set(next)
    state = next
  }
  const scrollerElement = () => {
    if (!doc || typeof doc.querySelector !== 'function') return null
    return doc.querySelector('[data-bt-scroll],[data-conversation-scroll]') ?? null
  }
  const flowElements = () => {
    if (!doc || typeof doc.querySelectorAll !== 'function') return []
    return doc.querySelectorAll('[data-bt-flow-key],[data-chat-flow-key],[data-chat-turn]')
  }
  const turnForElement = (element, activePlan) => {
    if (!element || !activePlan) return undefined
    const flowKey = element.getAttribute?.('data-bt-flow-key') ?? element.getAttribute?.('data-chat-flow-key')
    if (flowKey !== null && flowKey !== undefined && activePlan.turnByKey.has(String(flowKey))) {
      return activePlan.turnByKey.get(String(flowKey))
    }
    const raw = element.getAttribute?.('data-chat-turn')
    if (raw === null || raw === undefined || String(raw).trim() === '') return undefined
    const turn = Number(raw)
    return Number.isInteger(turn) ? turn : undefined
  }
  const viewportTurnMap = () => {
    const result = new Map()
    if (!doc || !plan) return result
    const scroller = scrollerElement()
    let bounds = null
    if (scroller && typeof scroller.getBoundingClientRect === 'function') {
      try { bounds = scroller.getBoundingClientRect() } catch { bounds = null }
    }
    const top = bounds ? bounds.top - viewportMargin : -Infinity
    const bottom = bounds ? bounds.bottom + viewportMargin : Infinity
    let order = 0
    for (const element of flowElements()) {
      const turn = turnForElement(element, plan)
      if (Number.isInteger(turn) && pendingTurns.has(turn) && !result.has(turn)) {
        let visible = true
        if (bounds && typeof element.getBoundingClientRect === 'function') {
          try {
            const rect = element.getBoundingClientRect()
            const boxed = typeof rect.width !== 'number' || typeof rect.height !== 'number' || rect.width > 0 || rect.height > 0
            visible = boxed && rect.bottom >= top && rect.top <= bottom
          } catch { visible = true }
        }
        if (visible) result.set(turn, order)
      }
      order += 1
    }
    return result
  }
  const selectNextTurn = () => {
    if (!plan || pendingTurns.size === 0) return null
    const pending = activeTurn => pendingTurns.has(activeTurn) && !activeTurns.has(activeTurn)
    const jumpTurn = jump?.turn
    if (Number.isInteger(jumpTurn) && pending(jumpTurn)) return jumpTurn
    const visible = viewportTurnMap()
    const visibleTurns = [...visible.keys()].filter(pending).sort((a, b) => b - a)
    if (visibleTurns.length > 0) return visibleTurns[0]
    if (jumpPending) {
      const all = [...pendingTurns].filter(pending).sort((a, b) => b - a)
      if (all.length > 0) return all[0]
    }
    const recent = recentTurns.filter(pending)
    if (recent.length > 0) return recent[recent.length - 1]
    const all = [...pendingTurns].filter(pending).sort((a, b) => b - a)
    return all.length > 0 ? all[0] : null
  }
  const pendingRecentBatch = () => {
    if (expanded) return []
    const turns = []
    for (let index = recentTurns.length - 1; index >= 0; index -= 1) {
      const turn = recentTurns[index]
      if (pendingTurns.has(turn) && !activeTurns.has(turn)) turns.push(turn)
    }
    return turns
  }
  const scrollMetrics = (scroller) => {
    const top = Number(scroller.scrollTop) || 0
    const height = Number(scroller.scrollHeight) || 0
    const client = Number(scroller.clientHeight) || 0
    return { top, height, client, gap: height - top - client }
  }
  const jumpActive = () => jump !== null || jumpPending
  const rememberScroll = (scroller) => {
    lastScrollTop = scrollMetrics(scroller).top
  }
  const pinBottom = (scroller, metrics, force = false) => {
    if (!scroller) return
    if (force) {
      const height = Number(scroller.scrollHeight) || 0
      const client = Number(scroller.clientHeight) || 0
      scroller.scrollTop = height
      lastScrollTop = Math.max(0, height - client)
      return
    }
    const current = metrics ?? scrollMetrics(scroller)
    if (current.gap > 2) {
      scroller.scrollTop = current.height
      lastScrollTop = Math.max(0, current.height - current.client)
    } else {
      lastScrollTop = current.top
    }
  }
  const nearBottomTolerance = (clientHeight) => Math.max(8, Math.min(96, Math.round((Number(clientHeight) || 0) * 0.15)))
  const contentElement = () => {
    if (doc && typeof doc.querySelector === 'function') {
      const flow = doc.querySelector('[data-bt-flow],[data-chat-flow]')
      if (flow) return flow
    }
    const scroller = scrollerElement()
    return scroller?.firstElementChild ?? scroller ?? null
  }
  const captureScroll = (targetScroller, providedMetrics) => {
    const scroller = targetScroller === undefined ? scrollerElement() : targetScroller
    if (!scroller) return null
    const metrics = providedMetrics ?? scrollMetrics(scroller)
    if (jumpActive()) {
      stickyBottom = false
      scrollSampled = true
    } else if (!scrollSampled) {
      // A pre-restore frame at the top must not lock sticky off before the shell
      // returns near the bottom; leave it unsampled until a near-bottom frame arrives.
      if (metrics.gap <= nearBottomTolerance(metrics.client)) {
        stickyBottom = true
        scrollSampled = true
      }
    } else if (!stickyBottom) {
      stickyBottom = metrics.gap <= 4
    }
    lastScrollTop = metrics.top
    const atBottom = !jumpActive() && stickyBottom
    let anchor = null
    if (!atBottom && typeof scroller.getBoundingClientRect === 'function') {
      try {
        const bounds = scroller.getBoundingClientRect()
        for (const element of flowElements()) {
          if (typeof element.getBoundingClientRect !== 'function') continue
          const rect = element.getBoundingClientRect()
          const boxed = typeof rect.width !== 'number' || typeof rect.height !== 'number' || rect.width > 0 || rect.height > 0
          if (boxed && rect.bottom > bounds.top + 1) {
            anchor = { element, top: rect.top }
            break
          }
        }
      } catch { anchor = null }
    }
    return { scroller, top: metrics.top, scrollHeight: metrics.height, atBottom, anchor, cancelled: false }
  }
  const restoreScroll = (snap) => {
    if (!snap || snap.cancelled) return
    const scroller = snap.scroller
    if (!scroller) return
    if (snap.atBottom || (stickyBottom && !jumpActive())) {
      pinBottom(scroller, undefined, true)
      return
    }
    if (snap.anchor?.element && snap.anchor.element.isConnected !== false && typeof snap.anchor.element.getBoundingClientRect === 'function') {
      const rect = snap.anchor.element.getBoundingClientRect()
      const delta = rect.top - snap.anchor.top
      if (Math.abs(delta) > 1) scroller.scrollTop = (Number(scroller.scrollTop) || 0) + delta
      rememberScroll(scroller)
      return
    }
    const currentHeight = Number(scroller.scrollHeight) || 0
    if (Math.abs((Number(scroller.scrollTop) || 0) - snap.top) <= 2 && currentHeight !== snap.scrollHeight) {
      scroller.scrollTop = snap.top + (currentHeight - snap.scrollHeight)
    }
    rememberScroll(scroller)
  }
  const queueRestore = (snap) => {
    cancelRestore()
    if (!snap) return
    pendingSnap = snap
    restoreTimer = setTimer(() => {
      restoreTimer = null
      if (pendingSnap === snap) {
        pendingSnap = null
        restoreScroll(snap)
      }
      syncScheduler()
    }, 0)
  }

  const releaseSticky = () => {
    stickyBottom = false
    scrollSampled = true
    if (pendingSnap) {
      pendingSnap.cancelled = true
      cancelRestore()
    }
  }
  const externalIntentActive = () => externalIntentAt !== null && now() - externalIntentAt <= EXTERNAL_INTENT_MS
  const externalControlTarget = (target) => {
    if (!target || typeof target.closest !== 'function') return false
    if (editableTarget(target)) return false
    const scroller = scrollerElement()
    if (!scroller || typeof scroller.contains !== 'function') return false
    try { if (!scroller.contains(target)) return false } catch { return false }
    const flow = typeof doc?.querySelector === 'function' ? doc.querySelector('[data-bt-flow],[data-chat-flow]') : null
    if (flow && typeof flow.contains === 'function') {
      try { if (flow.contains(target) || target === flow) return false } catch { return false }
    }
    try {
      return target.closest('button, a[href], [role="button"], [role="link"], [role="tab"], [role="option"], [role="menuitem"], summary') !== null
    } catch { return false }
  }
  const noteExternalIntent = (event) => {
    if (externalControlTarget(event?.target)) externalIntentAt = now()
  }
  const targetInScroller = (event, scroller) => {
    const target = event?.target
    if (!target || target === scroller || typeof scroller.contains !== 'function') return true
    try { return scroller.contains(target) } catch { return true }
  }
  const editableTarget = (target) => {
    if (!target || typeof target.closest !== 'function') return false
    try {
      return target.isContentEditable === true || target.closest('input, textarea, select, [contenteditable], [data-composer-seat]') !== null
    } catch { return false }
  }
  const onScroll = () => {
    const scroller = scrollerElement()
    if (scroller) {
      const metrics = scrollMetrics(scroller)
      const movedUp = lastScrollTop !== null && metrics.top < lastScrollTop - 2 && metrics.gap > 2
      const explicitLeave = movedUp && (pointerDrag || touchScrolling || externalIntentActive())
      if (explicitLeave) {
        externalIntentAt = null
        releaseSticky()
        lastScrollTop = metrics.top
      } else if (!scrollSampled && !jumpActive()) {
        if (metrics.gap <= nearBottomTolerance(metrics.client)) {
          captureScroll(scroller, metrics)
          if (stickyBottom) pinBottom(scroller, metrics)
        } else {
          lastScrollTop = metrics.top
        }
      } else {
        // Content growth can move scrollTop while shell/browser anchoring is active;
        // only an explicit pointer/touch/key/external-control gesture releases sticky.
        if (movedUp && (pointerDrag || touchScrolling)) releaseSticky()
        lastScrollTop = metrics.top
        if (stickyBottom && !jumpActive() && metrics.gap > 2) {
          pinBottom(scroller, metrics)
        } else if (!stickyBottom && scrollSampled && !jumpActive() && metrics.gap <= 4) {
          stickyBottom = true
          pinBottom(scroller, metrics)
        }
      }
    }
    if (pendingSnap && pendingSnap.scroller) {
      const top = Number(pendingSnap.scroller.scrollTop) || 0
      if (Math.abs(top - pendingSnap.top) > 2) {
        pendingSnap.cancelled = true
        cancelRestore()
      }
    }
    if (batchCancel && expanded && selectNextTurn() !== queuedTurn) {
      cancelBatch()
      syncScheduler()
      return
    }
    syncScheduler()
  }
  const onWheel = (event) => {
    const deltaY = Number(event?.deltaY) || 0
    if (deltaY >= 0) return
    const scroller = scrollerElement()
    if (!scroller) return
    if (!targetInScroller(event, scroller)) return
    releaseSticky()
    syncScheduler()
  }
  const onKeyDown = (event) => {
    const key = event?.key
    const scrollUp = key === 'ArrowUp'
      || key === 'PageUp'
      || key === 'Home'
      || (key === ' ' && event?.shiftKey === true)
    if (!scrollUp || event?.ctrlKey || event?.metaKey || event?.altKey) return
    const scroller = scrollerElement()
    if (!scroller || !targetInScroller(event, scroller)) return
    if (editableTarget(event?.target)) return
    releaseSticky()
    syncScheduler()
  }
  const onPointerDown = (event) => {
    const scroller = scrollerElement()
    if (!scroller) return
    if (event?.target === scroller) {
      pointerDrag = true
      return
    }
    noteExternalIntent(event)
  }
  const onClick = (event) => {
    if (!scrollerElement()) return
    noteExternalIntent(event)
  }
  const onPointerRelease = () => {
    pointerDrag = false
  }
  const onTouchMove = (event) => {
    const scroller = scrollerElement()
    if (!scroller || !targetInScroller(event, scroller)) return
    touchScrolling = true
  }
  const onTouchRelease = (event) => {
    const touches = event?.touches
    if (!touches || touches.length === 0) touchScrolling = false
  }
  const onResize = () => {
    if (!stickyBottom || jumpActive()) return
    const scroller = scrollerElement()
    if (scroller) pinBottom(scroller, undefined, true)
  }
  const attachResizeObserver = () => {
    if (resizeObserver || typeof ResizeObserverCtor !== 'function') return
    try {
      const observer = new ResizeObserverCtor(onResize)
      const scroller = scrollerElement()
      if (scroller) observer.observe(scroller)
      const flow = contentElement()
      if (flow && flow !== scroller) {
        observer.observe(flow)
        observedContent = flow
      }
      resizeObserver = observer
    } catch {
      resizeObserver = null
      observedContent = null
    }
  }
  const refreshObservedContent = () => {
    if (!resizeObserver) return
    const flow = contentElement()
    if (!flow || flow === observedContent) return
    if (observedContent && typeof resizeObserver.unobserve === 'function') {
      try { resizeObserver.unobserve(observedContent) } catch { /* stale target */ }
    }
    try {
      resizeObserver.observe(flow)
      observedContent = flow
    } catch { /* observer unavailable */ }
  }
  const syncScrollListener = (needed, skipInitialSample = false) => {
    if (needed) {
      if (!scrollAttached && doc && typeof doc.addEventListener === 'function') {
        try {
          doc.addEventListener('scroll', onScroll, { capture: true, passive: true })
          scrollAttached = true
        } catch { scrollAttached = false }
      }
      if (scrollAttached) {
        if (!gesturesAttached && doc && typeof doc.addEventListener === 'function') {
          try {
            for (const [type, listener] of [
              ['wheel', onWheel],
              ['keydown', onKeyDown],
              ['pointerdown', onPointerDown],
              ['pointerup', onPointerRelease],
              ['pointercancel', onPointerRelease],
              ['click', onClick],
              ['touchmove', onTouchMove],
              ['touchend', onTouchRelease],
              ['touchcancel', onTouchRelease],
            ]) doc.addEventListener(type, listener, true)
            gesturesAttached = true
          } catch { gesturesAttached = false }
        }
        if (gesturesAttached) {
          attachResizeObserver()
          refreshObservedContent()
        }
        if (!skipInitialSample && !scrollSampled && !jumpActive()) {
          // Pin the first near-bottom frame before the shell's own tail-follow sample sees a transient gap.
          // A pre-restore scroller still at the top must not lock sticky bottom off.
          const scroller = scrollerElement()
          if (scroller) {
            const metrics = scrollMetrics(scroller)
            if (metrics.gap <= nearBottomTolerance(metrics.client)) {
              const initial = captureScroll(scroller, metrics)
              if (initial?.atBottom) pinBottom(initial.scroller, metrics)
            }
          }
        }
      }
    } else if (gesturesAttached || resizeObserver) {
      // Keep only the passive scroll listener so scrolling back to the bottom can
      // re-arm the monitor; gesture listeners and ResizeObserver are released.
      detachGestures()
    }
  }
  const markMountHold = () => {
    if (mountHoldMs > 0) mountHoldUntil = now() + mountHoldMs
  }

  const runBatch = () => {
    if (!started || !state.active || !state.ready || fallback || !plan) return
    const queued = queuedTurn
    queuedTurn = null
    const queuedValid = Number.isInteger(queued) && pendingTurns.has(queued) && !activeTurns.has(queued)
    let turns
    if (!expanded) {
      turns = pendingRecentBatch()
      if (turns.length === 0 && queuedValid) turns = [queued]
    } else {
      const next = queuedValid ? queued : selectNextTurn()
      turns = Number.isInteger(next) ? [next] : []
    }
    if (turns.length === 0) {
      syncScheduler()
      return
    }
    const snap = captureScroll()
    for (const turn of turns) {
      activeTurns.add(turn)
      pendingTurns.delete(turn)
    }
    if (pendingTurns.size === 0) markMountHold()
    publishState()
    queueRestore(snap)
    syncScheduler()
  }
  const scheduleBatch = (candidate) => {
    if (batchCancel || !started) return
    queuedTurn = Number.isInteger(candidate) ? candidate : null
    let cancelled = false
    let rafId = null
    let timerId = null
    const scheduledAt = now()
    const fire = () => {
      if (cancelled) return
      batchCancel = null
      runBatch()
    }
    const queueTimer = (delay = 0) => {
      if (typeof setTimer !== 'function') return
      timerId = setTimer(() => {
        timerId = null
        if (cancelled) return
        fire()
      }, delay)
    }
    batchCancel = () => {
      cancelled = true
      if (rafId !== null && rafId !== undefined && typeof cancelRaf === 'function') {
        try { cancelRaf(rafId) } catch { /* frame already ran */ }
      }
      if (timerId !== null && timerId !== undefined) clearTimer(timerId)
    }
    if (slowFrame) {
      queueTimer(PROGRESSIVE_SLOW_BATCH_MS)
    } else if (typeof raf === 'function') {
      try {
        rafId = raf(() => {
          rafId = null
          if (cancelled) return
          if (now() - scheduledAt >= PROGRESSIVE_SLOW_FRAME_MS) slowFrame = true
          queueTimer()
        })
      } catch {
        rafId = null
        queueTimer()
      }
    } else {
      queueTimer()
    }
  }
  const syncScheduler = (skipInitialSample = false) => {
    if (!state.active || !state.ready || fallback) {
      cancelBatch()
      syncScrollListener(false)
      slowFrame = false
      return
    }
    const hasPending = pendingTurns.size > 0
    const hasRestore = pendingSnap !== null || restoreTimer !== null
    if (!hasPending) {
      cancelBatch()
      slowFrame = false
      // Late lazy bubbles/attachments can still grow after the last batch; keep pinning
      // while the reader stays at bottom, and release as soon as they scroll up or leave.
      const keepSticky = scrollAttached && stickyBottom && !jumpActive()
      syncScrollListener(hasRestore || keepSticky, skipInitialSample)
      return
    }
    syncScrollListener(true, skipInitialSample)
    if (batchCancel) return
    const next = selectNextTurn()
    if (next !== null) scheduleBatch(next)
    else cancelBatch()
  }

  const syncOnce = () => {
    const main = readMain()
    let activeMain = main
    if (opening !== null) {
      if (main === opening) opening = null
      else if (main === openingFrom) activeMain = opening
      else opening = null
    }
    const sessionChanged = activeMain !== boundMain
    if (sessionChanged) {
      boundMain = activeMain
      const keepSession = state.active && state.sessionId === activeMain
      if (!keepSession) {
        resetProgress()
      } else {
        cancelBatch()
        cancelRestore()
        detachScroll()
        plan = null
        readyDeadline = now() + targetTimeoutMs
      }
      stopRetry()
      unbindTarget()
    }
    const mode = readMode()
    const rosterSnap = readRoster()
    const enabled = mode === undefined || mode === 'bot'
    const room = activeMain && enabled ? rosterSnap?.roomsById?.[activeMain] : undefined
    if (!room) {
      resetAll()
      return
    }
    const roomId = room.id ?? activeMain
    if (!state.active || state.sessionId !== activeMain || state.roomId !== roomId) {
      resetProgress()
      jump = null
      jumpPending = false
      jumpHoldUntil = 0
      state = {
        active: true,
        sessionId: activeMain,
        roomId,
        ready: false,
        fallback: false,
        expanded: false,
        hiddenTurns: EMPTY_TURN_SET,
        activeTurns: EMPTY_TURN_SET,
        pendingCount: 0,
      }
      source.set(state)
      readyDeadline = now() + targetTimeoutMs
    }
    bindChatTarget(activeMain)
    let snapshot
    if (target) {
      try { snapshot = target.getSnapshot() } catch { snapshot = undefined }
    }
    const nextPlan = snapshot === undefined || snapshot === null ? null : progressivePlan(snapshot, keep)
    const emptyPending = roomHistoryPlanIsEmpty(nextPlan) && latestTurn === null
    if (nextPlan === null || emptyPending) {
      if (now() < readyDeadline) {
        fallback = false
        publishState()
        scheduleRetry()
        return
      }
      stopRetry()
      cancelBatch()
      cancelRestore()
      detachScroll()
      fallback = true
      plan = null
      pendingTurns = new Set()
      activeTurns = new Set()
      hiddenTurns = EMPTY_TURN_SET
      state = { ...state, ready: true, fallback: true, expanded: false, hiddenTurns: EMPTY_TURN_SET, activeTurns: EMPTY_TURN_SET, pendingCount: 0 }
      source.set(state)
      return
    }
    stopRetry()
    const wasReady = state.ready && !state.fallback
    const previousLatest = latestTurn
    const previousExpanded = expanded
    const roomState = readRoomHistory()
    const roomMatch = roomState && (roomState.sessionId === activeMain || roomState.roomId === roomId)
    expanded = roomMatch ? roomState.expanded === true : expanded
    if (wasReady && previousExpanded && !expanded) {
      cancelRestore()
      detachScroll()
    }
    const nextHidden = nextPlan.hiddenCount > 0 ? nextPlan.hiddenTurns : EMPTY_TURN_SET
    hiddenTurns = nextHidden
    recentTurns = nextPlan.recentTurns
    plan = nextPlan
    const planTurns = new Set(nextPlan.turns)
    for (const turn of activeTurns) {
      if (!planTurns.has(turn) || (!expanded && nextHidden.has(turn))) activeTurns.delete(turn)
    }
    for (const turn of pendingTurns) {
      if (!planTurns.has(turn) || (!expanded && nextHidden.has(turn))) pendingTurns.delete(turn)
    }
    const maxTurn = nextPlan.turns.length > 0 ? nextPlan.turns[nextPlan.turns.length - 1] : null
    latestTurn = maxTurn
    if (wasReady && maxTurn !== null && previousLatest !== null && maxTurn > previousLatest) {
      for (const turn of nextPlan.turns) {
        if (!knownTurns.has(turn) && turn > previousLatest) {
          activeTurns.add(turn)
          pendingTurns.delete(turn)
        }
      }
    }
    for (const [turn, nodes] of nextPlan.nodesByTurn) {
      if (!expanded && nextHidden.has(turn)) {
        activeTurns.delete(turn)
        pendingTurns.delete(turn)
        continue
      }
      if (nodes.some(node => nodeIsLive(node, node.kind === 'tool-call' ? 'tool' : 'assistant'))) {
        activeTurns.add(turn)
        pendingTurns.delete(turn)
      }
    }
    const jumpTurn = jump?.turn
    if (Number.isInteger(jumpTurn) && planTurns.has(jumpTurn) && (expanded || !nextHidden.has(jumpTurn))) {
      activeTurns.add(jumpTurn)
      pendingTurns.delete(jumpTurn)
    }
    for (const turn of nextPlan.turns) {
      if (activeTurns.has(turn)) continue
      if (!expanded && nextHidden.has(turn)) continue
      pendingTurns.add(turn)
    }
    for (const turn of pendingTurns) {
      if (activeTurns.has(turn)) pendingTurns.delete(turn)
    }
    // The default recent window ships with the first ready publication so the
    // framework and its five turns land in one React commit (no skeleton frame).
    let immediateRecent = null
    let capturedInitialSample = false
    if (!expanded) {
      const recent = pendingRecentBatch()
      if (recent.length > 0) {
        immediateRecent = captureScroll()
        capturedInitialSample = immediateRecent !== null
        for (const turn of recent) {
          activeTurns.add(turn)
          pendingTurns.delete(turn)
        }
        if (pendingTurns.size === 0) markMountHold()
      }
    }
    knownTurns = planTurns
    fallback = false
    state = {
      active: true,
      sessionId: activeMain,
      roomId,
      ready: true,
      fallback: false,
      expanded,
      hiddenTurns: nextHidden,
      activeTurns: activeTurns.size > 0 ? new Set(activeTurns) : EMPTY_TURN_SET,
      pendingCount: pendingTurns.size,
    }
    source.set(state)
    if (immediateRecent) queueRestore(immediateRecent)
    syncScheduler(capturedInitialSample)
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

  const resetJump = (sessionId, nextJump) => {
    if (!nextJump) {
      jump = null
      jumpPending = false
      jumpHoldUntil = 0
      return
    }
    const turn = Number.isInteger(nextJump.turn) ? nextJump.turn : undefined
    const messageId = typeof nextJump.messageId === 'string' && nextJump.messageId !== '' ? nextJump.messageId : undefined
    stickyBottom = false
    jump = { sessionId, ...(turn !== undefined ? { turn } : {}), ...(messageId !== undefined ? { messageId } : {}) }
    jumpPending = messageId !== undefined && turn === undefined
    jumpHoldUntil = jumpPending && mountHoldMs > 0 ? now() + mountHoldMs : 0
  }

  const begin = (sessionId, nextJump) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (state.active && state.sessionId === sessionId) {
      stopRetry()
      cancelBatch()
      cancelRestore()
      resetJump(sessionId, nextJump)
      if (started) sync()
      else syncScheduler()
      return
    }
    cancelBatch()
    cancelRestore()
    detachScroll()
    stopRetry()
    unbindTarget()
    resetProgress()
    resetJump(sessionId, nextJump)
    opening = sessionId
    openingFrom = readMain()
    boundMain = undefined
    const room = readRoster()?.roomsById?.[sessionId]
    const roomId = room?.id ?? sessionId
    readyDeadline = now() + targetTimeoutMs
    state = {
      active: true,
      sessionId,
      roomId,
      ready: false,
      fallback: false,
      expanded: false,
      hiddenTurns: EMPTY_TURN_SET,
      activeTurns: EMPTY_TURN_SET,
      pendingCount: 0,
    }
    source.set(state)
  }

  const finishJump = () => {
    if (!jumpPending && jump === null) return
    jumpPending = false
    jumpHoldUntil = 0
    jump = null
    syncScheduler()
  }

  const clear = () => {
    resetAll()
  }

  const isPending = (sessionId) => {
    if (!state.active) return false
    if (sessionId !== undefined && sessionId !== null && state.sessionId !== sessionId && state.roomId !== sessionId) return false
    if (fallback) return false
    if (!state.ready) return true
    if (pendingTurns.size > 0 && recentTurns.some(turn => pendingTurns.has(turn) && !activeTurns.has(turn))) return true
    if (jumpPending && now() < jumpHoldUntil) return true
    return mountHoldUntil > now()
  }

  const start = () => {
    if (started) return () => {}
    started = true
    const watch = (store, context) => {
      if (typeof store?.subscribe !== 'function') return
      try {
        subscriptions.push(store.subscribe(() => {
          if (context) unbindTarget()
          sync()
        }))
      } catch { /* source unavailable */ }
    }
    watch(roster, true)
    watch(sessions, true)
    watch(surface, true)
    if (roomHistory && typeof roomHistory.subscribe === 'function') {
      try {
        subscriptions.push(roomHistory.subscribe(() => sync()))
      } catch { /* source unavailable */ }
    }
    cleanup = () => {
      if (!started) return
      started = false
      for (const off of subscriptions.splice(0)) {
        try { off() } catch { /* already disposed */ }
      }
      resetAll()
      unbindTarget()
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
    begin,
    finishJump,
    clear,
    isPending,
  }
}

function progressiveVisualDecision(state, sessionId, node, kind, turn) {
  const decision = progressiveDecision(state, sessionId, node, kind, turn)
  if (decision !== 'show') return decision
  const activeMatch = state?.active === true && (state.sessionId === sessionId || state.roomId === sessionId)
  return activeMatch ? 'reveal' : 'show'
}

export function gateProgressive(Component, kind = 'node') {
  function ProgressiveGate(props) {
    const readRoom = typeof props?.useRoomHistory === 'function' ? props.useRoomHistory : selectRoomShow
    const readProgressive = typeof props?.useProgressive === 'function' ? props.useProgressive : selectProgressiveShow
    const node = props?.node
    const sessionId = props?.sessionId
    const turn = kind === 'tail' ? turnTailTurn(props?.turn) : chatNodeTurn(node)
    const roomDecision = readRoom(state => roomHistoryDecision(state, sessionId, turn))
    const decision = readProgressive(state => progressiveVisualDecision(state, sessionId, node, kind, turn))
    if (roomDecision === 'hide' || decision === 'hide') return null
    if (decision === 'skeleton' || (roomDecision === 'pending' && decision === 'show')) {
      return h(ProgressiveSkeleton, {
        plan: progressiveSkeleton(node, kind),
        kind,
      })
    }
    if (decision === 'reveal') {
      return h('div', {
        className: 'bt-prog-reveal bt-prog-in',
        'data-bt-progressive-reveal': kind,
      }, h(Component, props))
    }
    return h(Component, props)
  }
  ProgressiveGate.displayName = `Progressive(${Component.displayName || Component.name || 'Cell'})`
  return ProgressiveGate
}
