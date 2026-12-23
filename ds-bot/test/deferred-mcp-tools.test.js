import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { DEFERRED_MCP_GROUP_MIN_TOOLS, MCP_TOOLS_TOOL } from '../src/host/constants.js'
import { isDirectTool, isProgramTool } from '../src/host/code-mode/sdk-gen.js'
import { fakeContext } from './fake-ctx.js'

const makeDummyTool = name => ({
  name,
  description: `Tool ${name}`,
  parameters: {
    type: 'object',
    properties: { q: { type: 'string' } },
  },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
  execute: async () => 'ok',
})

const makeTeam = () => ({
  version: 1,
  mainBotIds: ['b1'],
  workspaceId: 'w1',
  bots: {
    b1: { id: 'b1', name: 'Chief', role: 'Boss', sessionId: 'b1' },
    b2: { id: 'b2', name: 'Writer', role: 'Write', sessionId: 'b2' },
  },
  rooms: {},
  pending: {},
})

const flush = () => new Promise(resolve => setImmediate(resolve))

function createHost(initialGlobals = [], team = makeTeam()) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-deferred-mcp-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const emitToolsChange = () => {
    for (const fn of ctx.listeners.get('tools/change') ?? []) fn()
  }
  const liveAgents = new Map()
  const scoped = []
  const restricted = []
  const globals = new Map(initialGlobals.map(name => [name, makeDummyTool(name)]))

  ctx.tools.register = (tool) => {
    globals.set(tool.name, tool)
    emitToolsChange()
    return () => {
      globals.delete(tool.name)
      emitToolsChange()
    }
  }

  const visibleEntries = (agent) => {
    const denied = new Set()
    for (const entry of restricted) {
      if (entry.sessionId === agent?.id) {
        for (const name of entry.deny) denied.add(name)
      }
    }
    const view = new Map()
    for (const [name, def] of globals) {
      if (!denied.has(name)) view.set(name, def)
    }
    for (const entry of scoped) {
      if (entry.sessionId === agent?.id) view.set(entry.name, entry.tool)
    }
    return [...view.values()]
  }
  ctx.tools.schemas = agent => visibleEntries(agent)
  ctx.tools.registered = (name, agent) => visibleEntries(agent).find(entry => entry.name === name)
  ctx.tools.get = ctx.tools.registered

  const agentOf = (sessionId) => {
    const existing = liveAgents.get(sessionId)
    if (existing !== undefined) return existing
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: '/team' }, requestHeader: () => undefined, deriveMessages: () => [] },
      ctx: {
        fiber: { uid: 1, disposed: false },
        tools: {
          register: (tool) => {
            const entry = { sessionId, name: tool.name, tool }
            scoped.push(entry)
            emitToolsChange()
            return () => {
              const at = scoped.indexOf(entry)
              if (at !== -1) scoped.splice(at, 1)
              emitToolsChange()
            }
          },
          restrict: (filter) => {
            const entry = { sessionId, deny: [...(filter.deny ?? [])] }
            restricted.push(entry)
            emitToolsChange()
            return () => {
              const at = restricted.indexOf(entry)
              if (at !== -1) restricted.splice(at, 1)
              emitToolsChange()
            }
          },
        },
        effect: execute => (typeof execute === 'function' ? execute() : undefined),
        on: () => () => {},
      },
      status: 'idle',
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  Object.assign(ctx, {
    get: name => (name === 'agents' ? { list: () => [...liveAgents.values()], get: id => liveAgents.get(id) } : undefined),
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => (id === 'w1' ? { id: 'w1', path: '/team' } : undefined),
      list: () => [{ id: 'w1', path: '/team' }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 'extra' }),
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })

  const rt = createRuntime(ctx, { home, browserPlugin: false })
  const registerGlobal = (name) => {
    globals.set(name, makeDummyTool(name))
    emitToolsChange()
    return () => {
      globals.delete(name)
      emitToolsChange()
    }
  }
  const namesOf = (sessionId) => new Set(visibleEntries(agentOf(sessionId)).map(entry => entry.name))
  const hide = async (...sessionIds) => {
    await rt.load()
    for (const id of sessionIds) rt.hideBotUnusedTools(agentOf(id))
    await flush()
  }
  const callTool = async (name, args, sessionId) => {
    const def = rt.teamTools.find(tool => tool.name === name)
    return def.execute(args ?? {}, { agent: agentOf(sessionId), name, callId: 'c1', signal: new AbortController().signal })
  }
  const restrictedNames = sessionId => new Set(
    restricted.filter(entry => entry.sessionId === sessionId).flatMap(entry => entry.deny),
  )
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return {
    ctx,
    rt,
    agentOf,
    registerGlobal,
    namesOf,
    hide,
    callTool,
    restrictedNames,
    restricted,
    stop,
  }
}

const mcpNames = (server, count) => Array.from({ length: count }, (_, i) => `mcp__${server}__t${i}`)

test('large MCP servers are deferred until mcp_tools loads them for one Bot session', async (t) => {
  const rea = mcpNames('rea', DEFERRED_MCP_GROUP_MIN_TOOLS)
  const small = mcpNames('mnemon', DEFERRED_MCP_GROUP_MIN_TOOLS - 1)
  const host = createHost([...rea, ...small])
  t.after(host.stop)
  await host.hide('b1', 'b2')

  for (const id of ['b1', 'b2']) {
    const names = host.namesOf(id)
    assert.equal(rea.some(name => names.has(name)), false, `${id} does not start with heavy MCP tools`)
    assert.equal(small.every(name => names.has(name)), true, `${id} keeps small MCP servers visible`)
    assert.equal(names.has(MCP_TOOLS_TOOL), true, `${id} receives the on-demand MCP loader`)
    assert.equal(rea.every(name => host.restrictedNames(id).has(name)), true, `${id} has every heavy tool denied`)
  }

  const listed = await host.callTool(MCP_TOOLS_TOOL, {}, 'b1')
  assert.match(listed, /rea \(24 tools/)
  assert.match(listed, /\[deferred\]/)
  assert.doesNotMatch(listed, /mnemon/)

  const unknown = await host.callTool(MCP_TOOLS_TOOL, { server: 'mnemon' }, 'b1')
  assert.match(unknown, /Unknown deferred MCP server "mnemon"/)
  assert.match(unknown, /rea/)

  const loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, 'b1')
  assert.match(loaded, /Enabled MCP server rea for this session \(24 tools\)/)
  const b1After = host.namesOf('b1')
  const b2After = host.namesOf('b2')
  assert.equal(rea.every(name => b1After.has(name)), true, 'the requesting Bot sees all loaded tools')
  assert.equal(rea.some(name => b2After.has(name)), false, 'another Bot session stays masked')

  const already = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, 'b1')
  assert.match(already, /already loaded/)

  host.rt.reapplyToolMasks()
  assert.equal(rea.every(name => host.namesOf('b1').has(name)), true, 'loaded tools survive mask reapply')
  assert.equal(rea.some(name => host.namesOf('b2').has(name)), false)

  const guardMessage = host.ctx.guards.map(guard => guard({ agent: host.agentOf('b2'), name: rea[0] })).find(Boolean)
  assert.match(guardMessage ?? '', /not loaded yet/)
  assert.match(guardMessage ?? '', new RegExp(MCP_TOOLS_TOOL))
  assert.match(guardMessage ?? '', /"server":"rea"/)
})

test('a heavy MCP group added during a burst is masked at threshold and fully masked after the microtask', async (t) => {
  const host = createHost([])
  t.after(host.stop)
  await host.hide('b1', 'b2')
  const github = mcpNames('github', DEFERRED_MCP_GROUP_MIN_TOOLS + 2)
  for (let i = 0; i < DEFERRED_MCP_GROUP_MIN_TOOLS - 1; i += 1) host.registerGlobal(github[i])
  assert.equal(github.slice(0, DEFERRED_MCP_GROUP_MIN_TOOLS - 1).every(name => host.namesOf('b1').has(name)), true,
    'a group below the threshold stays visible')

  host.registerGlobal(github[DEFERRED_MCP_GROUP_MIN_TOOLS - 1])
  for (const id of ['b1', 'b2']) {
    assert.equal(github.slice(0, DEFERRED_MCP_GROUP_MIN_TOOLS).some(name => host.namesOf(id).has(name)), false,
      `${id} masks the whole group synchronously when it reaches the threshold`)
  }
  host.registerGlobal(github[DEFERRED_MCP_GROUP_MIN_TOOLS])
  host.registerGlobal(github[DEFERRED_MCP_GROUP_MIN_TOOLS + 1])
  await Promise.resolve()
  await flush()
  for (const id of ['b1', 'b2']) {
    assert.equal(github.some(name => host.namesOf(id).has(name)), false, `${id} masks tools added after the threshold`)
    const entries = host.restricted.filter(entry => entry.sessionId === id
      && entry.deny.some(name => name.startsWith('mcp__github__')))
    assert.equal(entries.length, 2, `${id} batches the threshold deny and later additions into two restrict calls`)
    assert.ok(Math.max(...entries.map(entry => entry.deny.length)) >= DEFERRED_MCP_GROUP_MIN_TOOLS)
  }
  const loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'github' }, 'b1')
  assert.match(loaded, /Enabled MCP server github for this session \(26 tools\)/)
  assert.equal(github.every(name => host.namesOf('b1').has(name)), true)
})

test('loading a deferred server keeps connector and plugin denials converged and can reveal tools after re-enable', async (t) => {
  const rea = mcpNames('rea', DEFERRED_MCP_GROUP_MIN_TOOLS)
  const host = createHost(rea)
  t.after(host.stop)
  host.rt.connectorOffFor = botId => (botId === 'b1' ? ['mcp__rea__'] : [])
  host.rt.pluginDeniedRules = botId => ({
    prefixes: [],
    exact: botId === 'b2' ? ['mcp__rea__t1'] : [],
    scopedDenied: new Set(),
    protectedTools: new Set(),
  })
  await host.hide('b1', 'b2')
  assert.equal(rea.some(name => host.namesOf('b1').has(name)), false)
  assert.equal(rea.some(name => host.namesOf('b2').has(name)), false)

  const b2Loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, 'b2')
  assert.match(b2Loaded, /Enabled MCP server rea for this session \(23 tools\)/)
  assert.equal(host.namesOf('b2').has('mcp__rea__t1'), false, 'plugin exact denial remains after loading')
  assert.equal(host.namesOf('b2').has('mcp__rea__t0'), true)

  const b1Loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, 'b1')
  assert.match(b1Loaded, /none of its 24 tools are currently served/)
  assert.equal(rea.some(name => host.namesOf('b1').has(name)), false, 'switched-off connector still hides loaded tools')

  host.rt.connectorOffFor = () => []
  host.rt.reapplyToolMasks()
  assert.equal(rea.every(name => host.namesOf('b1').has(name)), true, 'turning the connector on reveals the already-loaded server')
  assert.equal(rea.some(name => host.namesOf('b2').has(name)), true)
  assert.equal(host.namesOf('b2').has('mcp__rea__t1'), false, 'plugin denial still holds after reapply')
})

test('deferred MCP groups lift on unscope and are skipped for local-agent Bots', async (t) => {
  const rea = mcpNames('rea', DEFERRED_MCP_GROUP_MIN_TOOLS)
  const host = createHost(rea)
  t.after(host.stop)
  await host.rt.load()
  host.rt.isLocalAgentRef = ref => typeof ref === 'string' && ref.startsWith('local-acp-')
  host.rt.botOf('b1').model = 'local-acp-fake/default'
  host.rt.hideBotUnusedTools(host.agentOf('b1'))
  assert.equal([...host.namesOf('b1')].includes(MCP_TOOLS_TOOL), false, 'local-agent Bot does not get the DSH MCP loader')
  assert.equal(host.rt.teamTools.some(tool => tool.name === MCP_TOOLS_TOOL), true)
  assert.equal(rea.some(name => host.restrictedNames('b1').has(name)), false, 'local-agent Bot needs no DSH deferred mask')

  const b2 = host.agentOf('b2')
  host.rt.hideBotUnusedTools(b2)
  assert.equal([...host.namesOf('b2')].includes(MCP_TOOLS_TOOL), true)
  assert.equal(rea.every(name => host.restrictedNames('b2').has(name)), true)
  b2.ctx.fiber.disposed = true
  host.rt.reapplyToolMasks()
  assert.equal(rea.some(name => host.restrictedNames('b2').has(name)), false, 'unscope lifts deferred restrictions')
})

test('mcp_tools appends code-mode bindings for the loaded server and is a top-level tool', async (t) => {
  const rea = mcpNames('rea', DEFERRED_MCP_GROUP_MIN_TOOLS)
  const host = createHost(rea)
  t.after(host.stop)
  await host.hide('b1')
  let deltaSchemas
  host.rt.codeModeFor = () => 'script'
  host.rt.codeModeDeltaFor = (_sessionId, schemas) => {
    deltaSchemas = schemas.map(schema => schema.name)
    return 'Script tools loaded: DELTA'
  }
  const loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, 'b1')
  assert.match(loaded, /Script tools loaded: DELTA/)
  assert.deepEqual(deltaSchemas.sort(), [...rea].sort())
  assert.equal(isDirectTool(MCP_TOOLS_TOOL, 'script'), true)
  assert.equal(isDirectTool(MCP_TOOLS_TOOL, 'hybrid'), true)
  assert.equal(isProgramTool(MCP_TOOLS_TOOL, 'script'), false)
  assert.equal(isProgramTool(MCP_TOOLS_TOOL, 'hybrid'), false)
  assert.equal(isProgramTool(MCP_TOOLS_TOOL, 'code-only'), true)
})

test('room Session uses the roomOwners path for deferred MCP masking and mcp_tools loading', async (t) => {
  const rea = mcpNames('rea', DEFERRED_MCP_GROUP_MIN_TOOLS)
  const small = mcpNames('mnemon', DEFERRED_MCP_GROUP_MIN_TOOLS - 1)
  const roomSession = 'session-room-current'
  const team = makeTeam()
  team.rooms = {
    'room-1': {
      id: 'room-1', name: 'Ops', members: ['b1', 'b2'], admin: 'b1', mode: 'everyone',
      sessionId: roomSession, sessions: {}, log: [],
    },
  }
  const host = createHost([...rea, ...small], team)
  t.after(host.stop)
  await host.hide(roomSession, 'b1')

  const roomNames = host.namesOf(roomSession)
  assert.equal(roomNames.has('group_relay'), true, 'room relay stays available')
  assert.equal(roomNames.has(MCP_TOOLS_TOOL), true, 'room Session receives the on-demand MCP loader')
  assert.equal(roomNames.has('mcp__rea__t0'), false, 'heavy MCP tools are hidden in the room Session')
  assert.equal(small.every(name => roomNames.has(name)), true, 'small MCP servers stay visible in the room Session')
  assert.equal(rea.every(name => host.restrictedNames(roomSession).has(name)), true, 'every heavy tool is denied in the room Session')
  assert.equal(host.restrictedNames(roomSession).has('group_relay'), false, 'room relay tool is not denied')

  const guardBefore = host.ctx.guards
    .map(guard => guard({ agent: host.agentOf(roomSession), name: rea[0] }))
    .find(Boolean)
  assert.match(guardBefore ?? '', /not loaded yet/)
  assert.match(guardBefore ?? '', /"server":"rea"/)

  const listed = await host.callTool(MCP_TOOLS_TOOL, {}, roomSession)
  assert.match(listed, /rea \(24 tools/)
  assert.match(listed, /\[deferred\]/)

  const loaded = await host.callTool(MCP_TOOLS_TOOL, { server: 'rea' }, roomSession)
  assert.match(loaded, /Enabled MCP server rea for this session \(24 tools\)/)
  const loadedNames = host.namesOf(roomSession)
  assert.equal(rea.every(name => loadedNames.has(name)), true, 'loading exposes the heavy server to the room Session')
  assert.equal(loadedNames.has('group_relay'), true, 'loading keeps the room relay tool registered')
  assert.equal(rea.some(name => host.namesOf('b1').has(name)), false, 'the room load does not expose tools to Bot chat Bots')

  host.rt.reapplyToolMasks()
  assert.equal(rea.every(name => host.namesOf(roomSession).has(name)), true, 'loaded room tools survive mask reapply')
  assert.equal(rea.every(name => host.restrictedNames(roomSession).has(name)), false, 'loaded room tools are lifted from restrictions')
  const guardAfter = host.ctx.guards
    .map(guard => guard({ agent: host.agentOf(roomSession), name: rea[0] }))
    .find(Boolean)
  assert.equal(guardAfter, undefined, 'loaded room tools pass the guard')
})
