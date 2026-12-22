import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { format } from 'node:util'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function startHost(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cold-evidence-'))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { ctx, rt }
}

function installColdRoom(rt, id, sessionId) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Cold ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: { [admin.id]: 'm-b1', [writer.id]: 'm-b2' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  rt.roomOwners?.set?.(sessionId, id)
  rt.indexSessions?.()
  return room
}

test('cold room evidence keeps a full history budget instead of aborting slow reads at 2s', { timeout: 15_000 }, async (t) => {
  const { rt } = await startHost(t)
  const room = installColdRoom(rt, 'r-slow', 'room-slow')
  const warnings = []
  rt.warn = (...args) => warnings.push(format(...args))
  let reads = 0
  let settledSignal
  let abortedBeforeSettle = false
  rt.readSessionEvidence = async (sid, signal) => {
    reads += 1
    assert.equal(sid, 'room-slow')
    return await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        abortedBeforeSettle = true
        reject(signal.reason ?? new Error('aborted'))
        return
      }
      const timer = setTimeout(() => {
        settledSignal = signal
        signal?.removeEventListener('abort', onAbort)
        resolve({ status: 'ok', persisted: true, events: [] })
      }, 2_300)
      const onAbort = () => {
        abortedBeforeSettle = true
        clearTimeout(timer)
        reject(signal.reason ?? Object.assign(new Error('evidence read aborted'), { name: 'AbortError' }))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id), 0)
  assert.equal(reads, 1, 'one cold recovery pass must not read the same room evidence twice')
  assert.equal(abortedBeforeSettle, false, 'a cold evidence read taking over 2s must not be aborted')
  assert.equal(settledSignal?.aborted, false)
  assert.equal(warnings.some(line => line.includes('deferring cold room')), false)
})

test('disposing the plugin aborts an in-flight cold room evidence read', { timeout: 10_000 }, async (t) => {
  const { ctx, rt } = await startHost(t)
  const room = installColdRoom(rt, 'r-dispose', 'room-dispose')
  rt.warn = () => {}
  const readStarted = Promise.withResolvers()
  const readAborted = Promise.withResolvers()
  let observedSignal
  rt.readSessionEvidence = (_sid, signal) => {
    observedSignal = signal
    readStarted.resolve()
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        readAborted.resolve()
        reject(signal.reason ?? new Error('aborted'))
      }, { once: true })
    })
  }

  const recovery = rt.recoverPendingRoomLedgerDispatches(room.id)
  await readStarted.promise
  assert.equal(observedSignal.aborted, false)

  await ctx.dispose()
  await Promise.race([
    readAborted.promise,
    delay(1_000).then(() => assert.fail('plugin dispose did not abort the cold evidence read')),
  ])
  assert.equal(observedSignal.aborted, true)
  assert.equal(await recovery, 0)
})

test('a failed cold evidence read is attempted once per recovery pass and warns once', { timeout: 10_000 }, async (t) => {
  const { ctx, rt } = await startHost(t)
  const room = installColdRoom(rt, 'r-fail', 'room-fail')
  const warnings = []
  rt.warn = (...args) => warnings.push(format(...args))
  let reads = 0
  rt.readSessionEvidence = async () => {
    reads += 1
    return { status: 'error', error: new Error('cold EIO') }
  }

  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id), 0)
  assert.equal(reads, 1, 'a failed cold evidence read must not be issued twice in the same pass')
  assert.equal(warnings.filter(line => line.includes('deferring cold room')).length, 1)
  await ctx.dispose()
})
