// Wiring tests for perm-gate's external-action YOLO adjudicator: a bridged ACP
// permission prompt (doubao-cli, trae-cli) is judged on the real call it came
// from, and every other prompt keeps the ordinary approval card.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { install } from '../src/host/local-agents/index.js'
import {
  EXTERNAL_YOLO_CONTRACT,
  EXTERNAL_YOLO_SERVICE,
  externalYoloDecision,
  externalYoloEngineOf,
  externalYoloRequest,
} from '../src/host/local-agents/external-yolo.js'
import { ENGINES, customRoute, engineOf } from '../src/host/local-agents/engines.js'

const call = (overrides = {}) => ({ kind: 'execute', title: 'echo ok', rawInput: { command: 'echo ok' }, ...overrides })
const exec = (overrides = {}) => ({
  agent: { session: { id: 's', header: { cwd: '/work' } } },
  callId: 'call-9',
  rootCallId: 'call-9',
  name: 'approve_agent_action',
  ...overrides,
})
const evidence = (overrides = {}) => ({ kind: 'external-agent', cwd: '/work', engine: 'doubao-cli', ...overrides })
const args = (value, overrides = {}) => ({ action: 'Run `echo ok`', evidence: JSON.stringify(value), ...overrides })
const customSpec = (command, name = 'Custom ACP') => ({ name, kind: 'acp', command, args: ['acp', 'serve'], custom: true, supportsSecretEnv: false })

// --- request construction ---

test('an execute permission becomes a shell request with its real command and cwd', () => {
  const e = exec()
  const request = externalYoloRequest(e, args(call()), evidence())
  assert.equal(request.tool, 'shell')
  assert.equal(request.commandText, 'echo ok')
  assert.deepEqual(request.arguments, { command: 'echo ok' })
  assert.equal(request.cwd, '/work')
  assert.equal(request.engine, 'doubao-cli')
  assert.equal(request.callId, 'call-9')
  assert.equal(request.agent, e.agent)
})

test('ACP kinds and raw tool names map onto tools perm-gate already knows', () => {
  for (const [kind, tool] of [['edit', 'edit'], ['delete', 'delete'], ['move', 'edit'], ['read', 'read'], ['search', 'grep']]) {
    assert.equal(externalYoloRequest(exec(), args(call({ kind })), evidence()).tool, tool, kind)
  }
  const byName = call({ kind: 'other', rawInput: { path: '/work/a.txt' }, name: 'Bash' })
  assert.equal(externalYoloRequest(exec(), args(byName), evidence()).tool, 'shell')
  const byMeta = call({ kind: undefined, rawInput: {}, _meta: { 'cognition.ai/toolName': 'Bash' } })
  assert.equal(externalYoloRequest(exec(), args(byMeta), evidence()).tool, 'shell')
  const unknown = call({ kind: 'custom', rawInput: { path: '/work/a.txt' } })
  assert.equal(externalYoloRequest(exec(), args(unknown), evidence()).tool, 'acp')
})

test('command aliases and call.args are joined into one gate command', () => {
  const cmdAlias = call({ rawInput: { cmd: 'echo hi' } })
  const r1 = externalYoloRequest(exec(), args(cmdAlias), evidence())
  assert.equal(r1.commandText, 'echo hi')
  assert.deepEqual(r1.arguments, { cmd: 'echo hi', command: 'echo hi' })

  const commandLine = call({ rawInput: { CommandLine: 'echo from-line' } })
  assert.equal(externalYoloRequest(exec(), args(commandLine), evidence()).commandText, 'echo from-line')

  const fromCallArgs = { kind: 'execute', args: { command: 'echo args' } }
  const r3 = externalYoloRequest(exec(), args(fromCallArgs), evidence())
  assert.equal(r3.commandText, 'echo args')
  assert.equal(r3.tool, 'shell')
})

test('an absolute call cwd wins; a relative or missing one falls back to trusted evidence cwd', () => {
  assert.equal(externalYoloRequest(exec(), args(call({ rawInput: { command: 'echo ok', cwd: '/other' } })), evidence()).cwd, '/other')
  assert.equal(externalYoloRequest(exec(), args(call({ rawInput: { command: 'echo ok', cwd: 'rel' } })), evidence()).cwd, '/work')
  const none = externalYoloRequest(exec(), args(call()), evidence({ cwd: undefined }))
  assert.equal('cwd' in none, false)
})

test('only the two ACP engines and well-formed evidence are in scope', () => {
  assert.equal(externalYoloRequest(exec(), args(call()), evidence({ engine: 'trae-cli' })).engine, 'trae-cli')
  assert.equal(externalYoloRequest(exec(), args(call()), evidence({ engine: 'codex-cli' })), undefined)
  assert.equal(externalYoloRequest(exec(), args(call()), evidence({ engine: undefined })), undefined)
  assert.equal(externalYoloRequest(exec(), args(call()), evidence({ kind: 'agent-result' })), undefined)
  assert.equal(externalYoloRequest(exec(), args(call()), undefined), undefined)
  assert.equal(externalYoloRequest(exec(), { action: 'x' }, evidence()), undefined)
  assert.equal(externalYoloRequest(exec(), { action: 'x', evidence: 'not json' }, evidence()), undefined)
  assert.equal(externalYoloRequest(exec(), { action: 'x', evidence: '{"kind":"execute"' }, evidence()), undefined)
  assert.equal(externalYoloRequest(exec(), { action: 'x', evidence: '[1,2]' }, evidence()), undefined)
})

test('a prompt names its engine: built-ins by id, custom ACP entries by executable', () => {
  assert.equal(externalYoloEngineOf(ENGINES['local-doubao-cli']), 'doubao-cli')
  assert.equal(externalYoloEngineOf(ENGINES['local-trae-cli']), 'trae-cli')
  assert.equal(externalYoloEngineOf(ENGINES['local-codex-cli']), 'codex-cli')
  const doubao = engineOf(customRoute('mxsp4xi2'), [{ id: 'mxsp4xi2', name: '豆包', command: 'D:\\Apps\\doubao-cli\\doubao.cmd', args: ['acp', 'serve'] }])
  assert.equal('id' in doubao, false)
  assert.equal(externalYoloEngineOf(doubao), 'doubao-cli')
  for (const command of ['doubao', '/opt/doubao/bin/doubao', 'C:\\APPS\\DOUBAO.CMD']) {
    assert.equal(externalYoloEngineOf(customSpec(command)), 'doubao-cli', command)
  }
  for (const command of ['traecli', '/usr/local/bin/trae-cli', 'C:\\Users\\dev\\AppData\\Roaming\\npm\\traecli.cmd', 'D:\\tools\\trae-cli.exe']) {
    assert.equal(externalYoloEngineOf(customSpec(command)), 'trae-cli', command)
  }
})

test('an unknown or missing executable names no engine, and a built-in id always wins', () => {
  for (const spec of [undefined, null, {}, { custom: true }, { custom: true, command: '' }, { custom: true, command: 42 }, { custom: true, command: 'D:\\Apps\\doubao-cli' }, customSpec('C:\\Apps\\other\\other.cmd'), customSpec('/usr/bin/node'), customSpec('C:\\Apps\\doubao\\doubao.cmd.bak')]) {
    assert.equal(externalYoloEngineOf(spec), undefined, JSON.stringify(spec))
  }
  assert.equal(externalYoloEngineOf({ id: 'codex-cli', kind: 'acp', command: 'D:\\Apps\\doubao-cli\\doubao.cmd' }), 'codex-cli')
})

// --- adjudicator contract ---

function service(result, seen = []) {
  return {
    contract: EXTERNAL_YOLO_CONTRACT,
    adjudicate: async request => {
      seen.push(request)
      return typeof result === 'function' ? result(request) : result
    },
  }
}

test('only an explicit allow or deny verdict is accepted from the plugin', async () => {
  const seen = []
  const rt = plugin => ({ ctx: { get: name => name === EXTERNAL_YOLO_SERVICE ? plugin : undefined } })
  assert.deepEqual(await externalYoloDecision(rt(service({ decision: 'allow' }, seen)), exec(), args(call()), evidence()), { decision: 'allow' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].tool, 'shell')
  assert.equal(seen[0].engine, 'doubao-cli')
  assert.deepEqual(await externalYoloDecision(rt(service({ decision: 'deny' })), exec(), args(call()), evidence()), { decision: 'deny' })
  for (const verdict of [{ decision: 'ask' }, {}, null, undefined]) {
    assert.equal(await externalYoloDecision(rt(service(verdict)), exec(), args(call()), evidence()), undefined, JSON.stringify(verdict))
  }
  assert.equal(await externalYoloDecision(rt(service(() => { throw new Error('boom') })), exec(), args(call()), evidence()), undefined)
})

test('an absent, older-contract or out-of-scope service never decides', async () => {
  const called = []
  assert.equal(await externalYoloDecision({ ctx: { get: () => undefined } }, exec(), args(call()), evidence()), undefined)
  const older = { contract: EXTERNAL_YOLO_CONTRACT + 1, adjudicate: async () => { called.push('older'); return { decision: 'allow' } } }
  assert.equal(await externalYoloDecision({ ctx: { get: () => older } }, exec(), args(call()), evidence()), undefined)
  const noAdjudicate = { contract: EXTERNAL_YOLO_CONTRACT }
  assert.equal(await externalYoloDecision({ ctx: { get: () => noAdjudicate } }, exec(), args(call()), evidence()), undefined)
  const plugin = service({ decision: 'allow' }, called)
  assert.equal(await externalYoloDecision({ ctx: { get: name => name === EXTERNAL_YOLO_SERVICE ? plugin : undefined } }, exec(), args(call()), evidence({ engine: 'codex-cli' })), undefined)
  assert.deepEqual(called, [])
  assert.equal(await externalYoloDecision(undefined, exec(), args(call()), evidence()), undefined)
  assert.equal(await externalYoloDecision({ ctx: {} }, exec(), args(call()), evidence()), undefined)
})

// --- bridged permission prompt, end to end through the adapter ---

function setup(t, plugin) {
  let adapter
  const approvals = []
  const rt = {
    state: { bots: { b: { model: 'local-claude-code/default' } } },
    ctx: {
      llm: {
        listProviders: () => [],
        registerAdapter(routes, value) { adapter = value; return Object.assign(() => {}, { replace() {} }) },
      },
      effect() {},
      get(name) {
        if (name === 'llm') return this.llm
        if (name === EXTERNAL_YOLO_SERVICE) return plugin
        return {}
      },
    },
    requestActionApproval: async (req, value) => { approvals.push(value); return 'rejected' },
  }
  install(rt)
  t.after(() => { adapter.live.clear(); return adapter.dispose() })
  adapter.deps.presetFor = () => 'workspace-write'
  adapter.deps.reviewFor = () => true
  return { adapter, rt, approvals }
}

function permissionEvent(overrides = {}) {
  const replies = []
  const event = {
    type: 'permission',
    id: 'perm-1',
    cwd: '/work',
    action: 'Run `echo ok`',
    detail: 'command: echo ok',
    evidence: JSON.stringify(call()),
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
    changes: true,
    reply: option => replies.push(option),
    ...overrides,
  }
  return { event, replies }
}

async function bridge(adapter, event, spec = { id: 'doubao-cli', kind: 'acp' }) {
  const live = { sessionId: 's', pending: new Map(), engineSession: { dead: false }, events: [event], state: 'running', cwd: '/work', spec }
  live.next = async () => live.events.shift()
  adapter.live.set('s', live)
  let tool
  for await (const chunk of adapter.drain(live, { signal: new AbortController().signal })) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') tool = chunk.block
  }
  return { live, tool }
}

test('a denied external call is answered reject and never reaches the approval card', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'deny', reason: 'yolo: block [yolo-danger:credential] — credential file' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event)
  assert.equal(tool.name, 'approve_agent_action')
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(approvals.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].tool, 'shell')
  assert.equal(seen[0].commandText, 'echo ok')
  assert.equal(seen[0].cwd, '/work')
  assert.equal(seen[0].engine, 'doubao-cli')
  assert.equal(seen[0].callId, tool.id)
  assert.equal(seen[0].agent.session.id, 's')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('an allowed external call is answered allow-once without an approval card', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event)
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"allow"}')
  assert.equal(approvals.length, 0)
  assert.equal(seen.length, 1)
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['allow-once'])
})

test('without the plugin the prompt still goes to the ordinary approval flow', async t => {
  const { adapter, rt, approvals } = setup(t, undefined)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event)
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].kind, 'external-agent')
  assert.equal(approvals[0].engine, 'doubao-cli')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('another ACP engine is left to the ordinary approval flow', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event, { id: 'codex-cli', kind: 'acp' })
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(seen.length, 0)
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].engine, 'codex-cli')
  assert.equal(result, '{"decision":"deny"}')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('a custom ACP entry for doubao is adjudicated as doubao-cli without an approval card', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event, customSpec('D:\\Apps\\doubao-cli\\doubao.cmd', '豆包'))
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"allow"}')
  assert.equal(approvals.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].engine, 'doubao-cli')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['allow-once'])
})

test('a custom ACP entry for traecli is adjudicated as trae-cli and a denial rejects once', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'deny' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event, customSpec('C:\\tools\\traecli.cmd', 'Trae'))
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(approvals.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].engine, 'trae-cli')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('a custom ACP entry still tags the evidence that reaches the approval card', async t => {
  const { adapter, rt, approvals } = setup(t, undefined)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event, customSpec('D:\\Apps\\doubao-cli\\doubao.cmd', '豆包'))
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].kind, 'external-agent')
  assert.equal(approvals[0].engine, 'doubao-cli')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('an unknown custom ACP executable stays with the ordinary approval flow and names no engine', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event, customSpec('C:\\Apps\\other\\other.cmd', 'Other'))
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(seen.length, 0)
  assert.equal(approvals.length, 1)
  assert.equal('engine' in approvals[0], false)
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

// --- PTC roots: options.tools declares only run_code, so the bridged call is wrapped ---

async function bridgePtc(adapter, event, spec = { id: 'doubao-cli', kind: 'acp' }) {
  const live = { sessionId: 's', pending: new Map(), engineSession: { dead: false }, events: [event], state: 'running', cwd: '/work', spec }
  live.next = async () => live.events.shift()
  adapter.live.set('s', live)
  let tool
  for await (const chunk of adapter.drain(live, { signal: new AbortController().signal, tools: [{ name: 'run_code' }] })) {
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') tool = chunk.block
  }
  return { live, tool }
}

function ptcInner(tool) {
  const { code } = JSON.parse(tool.arguments)
  const match = /await tools\["approve_agent_action"\]\((\{.*?\})\);/.exec(code)
  assert.ok(match, 'the run_code program calls the bridged approval tool')
  return JSON.parse(match[1])
}

const RENDERED = '{"rendered":"run_code program output, not the tool return value"}'

test('a PTC-wrapped refusal is answered reject-once from the in-process decision, not the rendered text', async t => {
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async () => ({ decision: 'deny', reason: 'yolo: block [yolo-danger:credential] — credential file' }) }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridgePtc(adapter, event)
  assert.equal(tool.name, 'run_code')
  assert.equal(tool.id, event.id)
  const result = await rt.localAgentTools[0].execute(ptcInner(tool), {
    agent: exec().agent, callId: `${tool.id}:ptc:1`, rootCallId: tool.id, name: 'approve_agent_action',
  })
  assert.equal(result, '{"decision":"deny"}')
  assert.equal(approvals.length, 0)
  live.pending.get('perm-1').resolve({ text: RENDERED })
  assert.deepEqual(replies, ['reject-once'])
})

test('a PTC-wrapped approval is answered allow-once from the in-process decision, not the rendered text', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridgePtc(adapter, event)
  assert.equal(tool.name, 'run_code')
  const result = await rt.localAgentTools[0].execute(ptcInner(tool), {
    agent: exec().agent, callId: `${tool.id}:ptc:1`, rootCallId: tool.id, name: 'approve_agent_action',
  })
  assert.equal(result, '{"decision":"allow"}')
  assert.equal(approvals.length, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].engine, 'doubao-cli')
  live.pending.get('perm-1').resolve({ text: RENDERED })
  assert.deepEqual(replies, ['allow-once'])
})

test('a PTC wrapper the gate blocks before execute (isError result) stays a cancel', async t => {
  const seen = []
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async request => { seen.push(request); return { decision: 'allow' } } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridgePtc(adapter, event)
  assert.equal(tool.name, 'run_code')
  // The DSH pre-execute gate rejected the run_code wrapper itself, so the inner
  // approval tool never runs and no in-process decision exists: fail closed.
  live.pending.get('perm-1').resolve({ text: 'yolo: block [yolo-danger:opaque-payload]', isError: true })
  assert.deepEqual(replies, [null])
  assert.equal(seen.length, 0)
  assert.equal(approvals.length, 0)
  assert.equal(rt.localAgentTools[0] !== undefined, true)
})

test('a throwing adjudicator leaves the prompt to the ordinary approval flow', async t => {
  const plugin = { contract: EXTERNAL_YOLO_CONTRACT, adjudicate: async () => { throw new Error('reviewer unreachable') } }
  const { adapter, rt, approvals } = setup(t, plugin)
  const { event, replies } = permissionEvent()
  const { live, tool } = await bridge(adapter, event)
  const result = await rt.localAgentTools[0].execute(JSON.parse(tool.arguments), { agent: exec().agent, callId: tool.id, name: tool.name })
  assert.equal(approvals.length, 1)
  assert.equal(result, '{"decision":"deny"}')
  live.pending.get('perm-1').resolve({ text: result })
  assert.deepEqual(replies, ['reject-once'])
})

test('the in-process decision channel keeps allow and deny, and ignores anything else', t => {
  const { adapter } = setup(t, undefined)
  adapter.recordApprovalDecision('s', 'c1', 'deny')
  assert.equal(adapter.consumeApprovalDecision('s', 'c1'), 'deny')
  assert.equal(adapter.consumeApprovalDecision('s', 'c1'), undefined)
  adapter.recordApprovalDecision('s', 'c2', 'allow')
  assert.equal(adapter.consumeApprovalDecision('s', 'c2'), 'allow')
  adapter.recordApprovalDecision('s', 'c3', 'maybe')
  assert.equal(adapter.consumeApprovalDecision('s', 'c3'), undefined)
})
