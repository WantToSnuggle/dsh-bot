// DS Bot's side of perm-gate's external-action YOLO contract.
//
// dsh-perm-gate judges DSH tool calls; an ACP engine's permission prompt is not
// one. It reaches DS Bot over the wire (doubao-cli, trae-cli, codebuddy, opencode) and is bridged
// through approve_agent_action carrying the real call as `evidence`. When the
// plugin publishes its adjudicator, hand it that real call and accept only an
// explicit allow/deny; anything else (plugin absent, another contract, a
// non-YOLO preset, a thrown error) returns undefined so the normal approval
// card keeps deciding.

import { isAbsolute } from 'node:path'

export const EXTERNAL_YOLO_SERVICE = 'permGateExternalYolo'
export const EXTERNAL_YOLO_CONTRACT = 1

// The ACP engines whose permission prompts the YOLO gate adjudicates.
const YOLO_ENGINES = new Set(['doubao-cli', 'trae-cli', 'codebuddy', 'opencode'])

// Executable names of those engines for custom ACP entries, which have no
// built-in `id`. Values are the engine ids YOLO_ENGINES is keyed by.
const ENGINE_BY_COMMAND = new Map([
  ['doubao', 'doubao-cli'],
  ['traecli', 'trae-cli'],
  ['trae-cli', 'trae-cli'],
  ['codebuddy', 'codebuddy'],
  ['codebuddy-code', 'codebuddy'],
  ['opencode', 'opencode'],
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

// Trae sends the real edit in the preceding tool_call notification (a diff in
// content and the touched paths in locations), while the permission request's
// rawInput carries only bookkeeping (threadId, turnId, itemId, startedAtMs).
// Judging that metadata alone makes every Trae edit look like an unknown target,
// so recover the target and the new text from the call the host already merged.
const TARGET_KEYS = ['file_path', 'path', 'filePath', 'file', 'dir', 'directory', 'target_path']
const CONTENT_KEYS = [
  'content', 'contents', 'text', 'body', 'message', 'prompt',
  'new_string', 'old_string', 'newText', 'oldText', 'file_text', 'fileText',
  'diff', 'patch', 'replacement',
]
// Content keys that carry the new text itself, as opposed to a diff wrapper.
// A diff still counts as content for the gate, but it must not stop us from
// recovering the plain text a CLI put in its tool_call content blocks.
const DIRECT_CONTENT_KEYS = [
  'content', 'contents', 'text', 'body', 'message', 'prompt',
  'new_string', 'old_string', 'newText', 'oldText', 'file_text', 'fileText',
]
const FILE_TOOLS = new Set(['edit', 'write', 'delete'])
const FILE_KINDS = new Set(['edit', 'move', 'delete'])
const hasString = (args, keys) => keys.some(key => typeof args[key] === 'string' && args[key].trim() !== '')

function acpCallPaths(call) {
  const out = []
  const add = (value) => {
    if (typeof value !== 'string') return
    const path = value.trim()
    if (path !== '' && !out.includes(path)) out.push(path)
  }
  if (Array.isArray(call?.locations)) for (const location of call.locations) if (isObject(location)) add(location.path)
  if (Array.isArray(call?.content)) for (const block of call.content) if (isObject(block)) add(block.path)
  return out
}

function acpCallText(call) {
  if (!Array.isArray(call?.content)) return undefined
  const parts = []
  for (const block of call.content) {
    if (!isObject(block)) continue
    if (typeof block.newText === 'string') parts.push(block.newText)
    else if (block.type === 'content' && isObject(block.content) && block.content.type === 'text' && typeof block.content.text === 'string') {
      parts.push(block.content.text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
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
  const tool = toolOf(call, kind)
  let gateArguments = { ...input }
  // A command-bearing call must reach the gate as one, whichever key the CLI used.
  if (commandText !== undefined && gateArguments.command === undefined) gateArguments.command = commandText
  // Some ACP engines (Trae) put only bookkeeping in rawInput and carry the real
  // edit in content/locations. Fill only what the input lacks, so an engine that
  // already supplies real arguments is untouched.
  if (FILE_TOOLS.has(tool) || FILE_KINDS.has(kind)) {
    const paths = acpCallPaths(call)
    // OpenCode names its target `filepath` (all lowercase). It is not one of
    // the gate's target keys, so keep it as the reported target too.
    const pathAlias = typeof gateArguments.filepath === 'string' ? gateArguments.filepath.trim() : ''
    if (pathAlias !== '' && !paths.includes(pathAlias)) paths.unshift(pathAlias)
    if (!hasString(gateArguments, DIRECT_CONTENT_KEYS)) {
      const content = acpCallText(call)
        ?? (pathAlias !== '' && typeof gateArguments.diff === 'string' && gateArguments.diff !== '' ? gateArguments.diff : undefined)
      // Put recovered text first: the gate's lexical workspace check reads only
      // the first absolute path in the serialized arguments. Bookkeeping fields
      // or the injected target path would otherwise mask an outside path named
      // inside the recovered diff text. OpenCode sends `filepath` before `diff`
      // and puts the new text in content blocks, so without this the workspace
      // path in `filepath` would mask an outside path in the edit body.
      if (content !== undefined) gateArguments = { content, ...gateArguments }
    }
    if (paths.length > 0) {
      if (!hasString(gateArguments, TARGET_KEYS)) gateArguments.file_path = paths[0]
      if (gateArguments.files === undefined) gateArguments.files = [...paths]
    }
  }
  const rawCwd = typeof input.cwd === 'string' && isAbsolute(input.cwd) ? input.cwd : undefined
  const cwd = rawCwd ?? (typeof approvalEvidence.cwd === 'string' ? approvalEvidence.cwd : undefined)
  const callId = exec.rootCallId ?? exec.callId
  return {
    agent: exec.agent,
    ...(callId !== undefined ? { callId } : {}),
    tool,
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
