import assert from 'node:assert/strict'
import { test } from 'node:test'
import { POLL_MAX_MS, createStatePoll, needsIdleSample, pollDelay } from '../src/client/polling.js'

const flush = () => new Promise(resolve => setImmediate(resolve))

function viewList(initial) {
  const listeners = new Set()
  let value = initial
  return {
    get: () => value,
    set: (next) => {
      value = next
      listeners.forEach(fn => fn())
    },
    subscribe: (fn) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    listeners: () => listeners.size,
  }
}

function fakeClock() {
  let id = 0
  const tasks = new Map()
  return {
    schedule: (fn, ms) => {
      const key = ++id
      tasks.set(key, { fn, ms })
      return key
    },
    clear: (key) => { if (key !== undefined) tasks.delete(key) },
    pending: () => [...tasks.values()],
    async fire() {
      const entries = [...tasks.entries()]
      const [key, task] = entries[entries.length - 1]
      tasks.delete(key)
      await task.fn()
      await flush()
    },
  }
}

// #1462: an idle window kept asking the host every 1.5 s and, in the desktop app, reading
// the OS idle time every 2 s, so the renderer serialised values over IPC for nothing.
test('the state poll stretches while nothing changes and snaps back when something does', () => {
  // Something changed: the visible cadence stays.
  assert.equal(pollDelay(1500, 0), 1500)
  // Then it stretches, and stops at the cap however long the window sits still.
  assert.equal(pollDelay(1500, 1), 3000)
  assert.equal(pollDelay(1500, 2), POLL_MAX_MS)
  assert.equal(pollDelay(1500, 3), POLL_MAX_MS)
  assert.equal(pollDelay(1500, 99), POLL_MAX_MS)
  // A hidden window already polls more slowly than the cap: it keeps its own cadence.
  assert.equal(pollDelay(10_000, 0), 10_000)
  assert.equal(pollDelay(10_000, 5), 10_000)
  // A negative or missing count is the same as none.
  assert.equal(pollDelay(1500, -3), 1500)
})

test('the OS idle time is read while a Bot has foreground control or waits for idle', () => {
  assert.equal(needsIdleSample(undefined, undefined), false)
  assert.equal(needsIdleSample({}, {}), false)
  assert.equal(needsIdleSample({ bots: {} }, { bots: { a: { level: 'background' }, b: { level: 'view' } } }), false)
  assert.equal(needsIdleSample({ bots: { a: { appName: 'Finder' } } }), false)
  assert.equal(needsIdleSample({ bots: { a: { waitingFor: 'window' } } }), false)
  assert.equal(needsIdleSample({ bots: { a: { waitingFor: 'user-idle' } } }), true)
  assert.equal(needsIdleSample({ bots: { a: {}, b: { waitingFor: 'user-idle' } } }), true)
  assert.equal(needsIdleSample({ bots: {} }, { bots: { a: { level: 'background' }, b: { level: 'foreground' } } }), true)
  assert.equal(needsIdleSample({ bots: {} }, { bots: { a: { level: 'background' }, b: { level: 'full' } } }), true)
})

test('the state poll backs off while unchanged, snaps back on change, and slows when hidden', async () => {
  const list = viewList('bot-1')
  const clock = fakeClock()
  const pulls = []
  const results = []
  let hidden = false
  let changed = false
  const poll = createStatePoll({
    pull: async (options) => {
      pulls.push(options)
      return changed
    },
    hidden: () => hidden,
    list,
    shown: list.get,
    onResult: value => results.push(value),
    schedule: clock.schedule,
    clear: clock.clear,
  })
  poll.start()
  await flush()
  assert.equal(pulls.length, 1)
  assert.equal(pulls[0].background, true)
  assert.equal(pulls[0].signal.aborted, false)
  assert.equal(clock.pending().at(-1).ms, 3000)
  await clock.fire()
  assert.equal(clock.pending().at(-1).ms, POLL_MAX_MS)
  assert.deepEqual(results, [false, false])

  changed = true
  poll.wake()
  await flush()
  assert.equal(pulls.length, 3)
  assert.equal(clock.pending().at(-1).ms, 1500)
  assert.deepEqual(results, [false, false, true])

  hidden = true
  changed = false
  await clock.fire()
  assert.equal(clock.pending().at(-1).ms, 10_000)
  poll.stop()
  assert.equal(list.listeners(), 0)
})

test('the state poll aborts an in-flight request when the main view switches sessions', async () => {
  const list = viewList('bot-1')
  const clock = fakeClock()
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  const seen = []
  const results = []
  const errors = []
  const pull = (options) => {
    seen.push(options)
    started.resolve()
    return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted.resolve()
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }, { once: true })
    })
  }
  const poll = createStatePoll({
    pull,
    list,
    shown: list.get,
    onResult: value => results.push(value),
    onError: error => errors.push(error),
    schedule: clock.schedule,
    clear: clock.clear,
  })
  poll.start()
  await started.promise
  assert.equal(seen[0].signal.aborted, false)
  // An unrelated list update on the same Session keeps the request alive.
  list.set('bot-1')
  assert.equal(seen[0].signal.aborted, false)
  list.set('bot-2')
  await aborted.promise
  await flush()
  assert.equal(seen[0].signal.aborted, true)
  assert.deepEqual(errors, [])
  assert.deepEqual(results, [])
  assert.equal(clock.pending().length, 1)
  poll.stop()
  assert.equal(list.listeners(), 0)
})

test('stopping the state poll aborts its in-flight request and clears the view subscription', async () => {
  const list = viewList('bot-1')
  const clock = fakeClock()
  const started = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  let signal
  const poll = createStatePoll({
    pull: (options) => {
      signal = options.signal
      started.resolve()
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted.resolve()
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }, { once: true })
      })
    },
    list,
    shown: list.get,
    schedule: clock.schedule,
    clear: clock.clear,
  })
  poll.start()
  await started.promise
  assert.equal(list.listeners(), 1)
  poll.stop()
  await aborted.promise
  await flush()
  assert.equal(signal.aborted, true)
  assert.equal(list.listeners(), 0)
  assert.equal(clock.pending().length, 0)
})

test('a background pull that yielded to a foreground pull does not count as a state change', async () => {
  const list = viewList('bot-1')
  const clock = fakeClock()
  const results = []
  let calls = 0
  const poll = createStatePoll({
    pull: async () => {
      calls += 1
      return undefined
    },
    list,
    shown: list.get,
    onResult: value => results.push(value),
    schedule: clock.schedule,
    clear: clock.clear,
  })
  poll.start()
  await flush()
  assert.equal(calls, 1)
  assert.deepEqual(results, [])
  assert.equal(clock.pending().at(-1).ms, 1500)
  poll.stop()
})
