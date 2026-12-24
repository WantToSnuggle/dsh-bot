import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentCreateSource } from '../src/client/agent-new.js'

test('a new DSH Agent Session uses the workspace of the Agent Session being viewed', () => {
  // The user is reading UFCS in one workspace while another Agent Session is more
  // recent; + must create in the viewed workspace instead of the latest one.
  assert.equal(agentCreateSource('ufcs', 'agent-1', 'agent-1', 'ai'), 'ufcs')
  // A Bot/group session or no current session falls back to the latest Agent Session.
  assert.equal(agentCreateSource('bot-room', 'bot-1', 'agent-1', 'ufcs'), 'ufcs')
  assert.equal(agentCreateSource(undefined, undefined, 'agent-1', 'ufcs'), 'ufcs')
})