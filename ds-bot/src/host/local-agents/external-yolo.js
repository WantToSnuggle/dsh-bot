// DS Bot's side of perm-gate's external-action YOLO contract.
//
// dsh-perm-gate judges DSH tool calls; an ACP engine's permission prompt is not
// one. It reaches DS Bot over the wire (doubao-cli, trae-cli) and is bridged
// through approve_agent_action carrying the real call as `evidence`. When the
// plugin publishes its adjudicator, hand it that real call and accept only an
// explicit allow/deny; anything else (plugin absent, another contract, a
// non-YOLO preset, a thrown error) returns undefined so the normal approval
// card keeps deciding.

import { isAbsolute } from 'node:path'

export const EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'
export const EXTERNAL_YOLO_CONTRACT = 1

// The two ACP engines whose permission prompts the YOLO gate adjudicates.
const YOLO_ENGINES = new Set(['doubao-cli', 'trae-cli'])

// Executable names of those engines for custom ACP entries, which have no
// built-in `id`. Values are the engine ids YOLO_ENGINES is keyed by.
const ENGINE_BY_COMMAND = new Map([
  ['doubao', 'doubao-cli'],
  ['traecli', 'trae-cli'],
  ['trae-cli', 'trae-cli'],
])

// ACP tool kinds that map onto a DSH tool name perm-gate already understands.
// Everything else goes through as an unfamiliar tool so its whole input is
// scanned (a command-bearing tool must still be judged as a command).
const TOOL_BY_KIND = {
  execute: 'shell',
  edit: 'edit',
  delete: 'delete',
  move: 'edit',
  read: 'read',
  search: 'grep',
}
const SHELL_TOOL_NAMES = new Set(['shell', 'terminal', 'bash', 'pwsh', 'sh', 'zsh', 'powershell', 'cmd'])
const COMMAND_KEYS = ['command', 'cmd', 'CommandLine']

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * The engine a permission prompt's spec belongs to. Built-in engines carry
 * their `id`; a user-typed custom ACP entry only has its `command`, so its
 * executable name (last path segment, extension stripped) names the engine.
 * Unknown executables return undefined and stay out of the YOLO gate.
 */
export function externalYoloEngineOf(spec) {
  if (!isObject(spec)) return undefined
  if (typeof spec.id === 'string' && spec.id !== '') return spec.id
  if (typeof spec.command !== 'string') return undefined
  const executable = spec.command.trim().split(/[\\/]/).pop()?.toLowerCase().replace(/\.[^.]+$/, '')
  return executable === undefined ? undefined : ENGINE_BY_COMMAND.get(executable)
}

// Mirror acp.js `callInputOf`: rawInput first, else args.
function inputOf(call) {
  if (isObject(call?.rawInput) && Object.keys(call.rawInput).length > 0) return call.rawInput
  return isObject(call?.args) ? call.args : {}
}

function commandTextOf(input) {
  for (const key of COMMAND_KEYS) {
    const value = input[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

// The ACP call object the adapter serialized into the tool's `evidence` string.
function acpCallOf(args) {
  if (typeof args?.evidence !== 'string') return undefined
  try {
    const parsed = JSON.parse(args.evidence)
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function toolOf(call, kind) {
  const known = TOOL_BY_KIND[kind]
  if (known !== undefined) return known
  const name = String(call.name ?? call.toolName ?? call._meta?.['cognition.ai/toolName'] ?? '').trim().toLowerCase()
  return SHELL_TOOL_NAMES.has(name) ? 'shell' : 'acp'
}

/**
 * The adjudication request for one bridged ACP permission prompt, or undefined
 * when the prompt is not an in-scope external action (another engine, another
 * evidence kind, unreadable evidence).
 */
export function externalYoloRequest(exec, args, approvalEvidence) {
  if (!isObject(approvalEvidence) || approvalEvidence.kind !== 'external-agent') return undefined
  const engine = typeof approvalEvidence.engine === 'string' ? approvalEvidence.engine : undefined
  if (engine === undefined || !YOLO_ENGINES.has(engine)) return undefined
  const call = acpCallOf(args)
  if (call === undefined) return undefined
  const input = inputOf(call)
  const commandText = commandTextOf(input)
  const kind = typeof call.kind === 'string' ? call.kind.toLowerCase() : ''
  const gateArguments = { ...input }
  // A command-bearing call must reach the gate as one, whichever key the CLI used.
  if (commandText !== undefined && gateArguments.command === undefined) gateArguments.command = commandText
  const rawCwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : undefined
  const cwd = rawCwd ?? (typeof approvalEvidence.cwd === 'string' ? approvalEvidence.cwd : undefined)
  const callId = exec.rootCallId ?? exec.callId
  return {
    agent: exec.agent,
    ...(callId !== undefined ? { callId } : {}),
    tool: toolOf(call, kind),
    arguments: gateArguments,
    ...(commandText !== undefined ? { commandText } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    engine,
  }
}

/**
 * Ask the perm-gate plugin to adjudicate a bridged ACP permission prompt.
 * { decision: 'allow' | 'deny' } is a verdict; undefined means "not mine to
 * decide here" and the caller keeps its ordinary approval flow.
 */
export async function externalYoloDecision(rt, exec, args, approvalEvidence) {
  const request = externalYoloRequest(exec, args, approvalEvidence)
  if (request === undefined) return undefined
  const service = rt?.ctx?.get?.(EXTERNAL_YOLO_SERVICE)
  if (service?.contract !== EXTERNAL_YOLO_CONTRACT || typeof service.adjudicate !== 'function') return undefined
  let verdict
  try {
    verdict = await service.adjudicate(request)
  } catch {
    return undefined
  }
  if (verdict?.decision === 'allow') return { decision: 'allow' }
  if (verdict?.decision === 'deny') return { decision: 'deny' }
  return undefined
}
