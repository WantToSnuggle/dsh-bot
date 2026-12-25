import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import React, { act, createElement as h } from 'react'
import ReactDOM from 'react-dom'
import { createRoot } from 'react-dom/client'
import { build } from 'esbuild'
import { createRuntime } from '../index.js'
import { install as installParts } from '../src/host/parts.js'
import { FALLBACK_SUMMARY_MAX_CHARS, FALLBACK_SUMMARY_MAX_LINES, FALLBACK_SUMMARY_MIN_CHARS, FALLBACK_SUMMARY_MIN_LINES, addressedToUser, fallbackReplySummary, layerBotReply, needsLayeredReplyFormat, needsUserAttention, splitLayeredReply, summaryAllowed } from '../src/shared/reply-layers.js'
import { stackReplies } from '../src/shared/group-replies.js'
import { highlightMessage } from '../src/client/message-jump.js'
import { fakeContext } from './fake-ctx.js'
import { afterRound, loopTurn } from './relay-rows.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { JSDOM } = createRequire(join(process.env.DSH_HARNESS ?? join(PLUGIN, '..', 'deepseek-harness'), 'package.json'))('jsdom')

const LAYERED = '<summary>3 项测试通过，耗时 2.1 秒。</summary>\n<detail>## 详情\n\n- npm test: 3 passed\n- 关键文件：src/host/groups.js\n\n```js\nconst n = 3\n```</detail>'
const SUMMARY = '3 项测试通过，耗时 2.1 秒。'
const CLEAN = '3 项测试通过，耗时 2.1 秒。\n\n## 详情\n\n- npm test: 3 passed\n- 关键文件：src/host/groups.js\n\n```js\nconst n = 3\n```'
const B1_BLOCKED = [
  '错误仍存在',
  '报错仍未消除',
  '异常未解决',
  '阻塞未解除',
  '失败未解决',
  '接口报错导致数据不一致',
  '构建失败原因待查',
  '测试失败率 20%',
  'Tests: 2 failed',
  'Result: 3 errors',
  'Summary: 1 failure',
  'Uncaught exception in main',
  'Exception: TimeoutException',
  'Unhandled rejection',
  '进程崩溃退出',
  '服务超时未恢复',
  '部署卡死在 50%',
  '测试未通过',
  '修复后测试仍未通过',
  '修复后仍然失败',
  '构建失败需要回滚',
  '部署失败需人工处理',
  '报错需要排查',
  '服务报错需要重启',
  '失败需要重试',
  '接口报错需修复',
]
const B1_CONCISE = [
  '本次改动无需用户确认，无需补充材料。',
  '配置无需你处理，已自动生效。',
  '本次修改不需要用户确认，也不需要补充测试。',
  'We cannot reproduce the crash locally.',
  'Error-handling middleware 已重构。',
  'Failure-mode 分析如下',
  '起初构建失败，修复后全部测试通过。',
  '已修复，不需要用户确认。',
  '0 exceptions',
  'Exception: None',
  'No tests failed',
  '九种拒绝场景（面向用户/全体、摘要阻塞、正文阻塞、提问、需用户处理、空白摘要、长文 `file` 附件、`presented` 文件交付）',
]

test('splitLayeredReply parses summary + detail, tolerates markup and keeps every character', () => {
  assert.deepEqual(splitLayeredReply(LAYERED), { summary: SUMMARY, detail: CLEAN.slice(SUMMARY.length + 2), text: CLEAN })
  // CRLF, case-insensitive markers, and an empty line between the two blocks all parse.
  assert.deepEqual(
    splitLayeredReply('<SUMMARY>结论</SUMMARY>\r\n\r\n<Detail>全文 42%</Detail>'),
    { summary: '结论', detail: '全文 42%', text: '结论\n\n全文 42%' },
  )
  // A detail that quotes the closing tag inside code is cut at the last closing tag, not the first.
  const quoted = '<summary>Done</summary>\n<detail>Example:\n```\n<detail>x</detail>\n```\nstill here</detail>'
  const parsedQuoted = splitLayeredReply(quoted)
  assert.equal(parsedQuoted.summary, 'Done')
  assert.ok(parsedQuoted.detail.includes('<detail>x</detail>'))
  assert.ok(parsedQuoted.detail.endsWith('still here'))
  // A closing tag inside inline code is content too: an unclosed reply keeps it verbatim, while
  // a later real closing tag still ends the detail.
  assert.equal(
    splitLayeredReply('<summary>S</summary>\n<detail>代码: `</detail>` 说明结束').detail,
    '代码: `</detail>` 说明结束',
  )
  assert.equal(
    splitLayeredReply('<summary>S</summary>\n<detail>代码: `</detail>` 说明</detail>').detail,
    '代码: `</detail>` 说明',
  )
  // A reply cut off before its closing tag keeps the detail it has.
  const cut = splitLayeredReply('<summary>部分结果</summary>\n<detail>第一段，还在输出')
  assert.deepEqual(cut, { summary: '部分结果', detail: '第一段，还在输出', text: '部分结果\n\n第一段，还在输出' })
  // Text after the last closing tag is appended to the detail instead of being dropped.
  const tail = splitLayeredReply('<summary>S</summary>\n<detail>D</detail>\n尾注')
  assert.equal(tail.detail, 'D\n尾注')
})

test('splitLayeredReply accepts an optional lead mention and keeps it in summary and text', () => {
  const expected = { summary: '@Writer 请复核报告', detail: '核对 12.5% 明细', text: '@Writer 请复核报告\n\n核对 12.5% 明细' }
  for (const raw of [
    '<summary>请复核报告</summary>\n<detail>核对 12.5% 明细</detail>',
    '@Writer <summary>请复核报告</summary>\n<detail>核对 12.5% 明细</detail>',
    '@Writer\n<summary>请复核报告</summary>\n<detail>核对 12.5% 明细</detail>',
  ]) {
    assert.deepEqual(splitLayeredReply(raw, { lead: '@Writer' }), expected)
  }
  // Without `lead`, ordinary parsing still requires <summary> at offset 0.
  assert.equal(splitLayeredReply('@Writer <summary>请复核报告</summary>\n<detail>核对 12.5% 明细</detail>'), null)
  assert.equal(splitLayeredReply('@Writer 请直接做这件事', { lead: '@Writer' }), null)
  // A summary that already names the target keeps it once instead of prepending a duplicate.
  assert.deepEqual(
    splitLayeredReply('<summary>请 @Writer 复核报告</summary>\n<detail>核对 12.5% 明细</detail>', { lead: '@Writer' }),
    { summary: '请 @Writer 复核报告', detail: '核对 12.5% 明细', text: '请 @Writer 复核报告\n\n核对 12.5% 明细' },
  )
  // Another mention sharing the prefix (@All vs @Al) is not mistaken for the target mention.
  assert.deepEqual(
    splitLayeredReply('<summary>请 @All 知悉本次安排</summary>\n<detail>同步一下</detail>', { lead: '@Al' }),
    { summary: '@Al 请 @All 知悉本次安排', detail: '同步一下', text: '@Al 请 @All 知悉本次安排\n\n同步一下' },
  )
})

test('splitLayeredReply rejects anything that is not the exact layered shape', () => {
  for (const raw of [
    '',
    '普通回复，没有标签',
    '这里是约定格式：<summary>示例</summary><detail>示例</detail>',
    '```\n<summary>示例</summary><detail>示例</detail>\n```',
    '<summary>没有详情</summary>',
    '<summary>S</summary>\n正文在标签外',
    '<detail>只有详情</detail><summary>S</summary>',
    '<summary>   </summary><detail>D</detail>',
    '<summary>S</summary><detail>   </detail>',
    '<summary>未闭合<detail>D</detail>',
    null,
    42,
  ]) {
    assert.equal(splitLayeredReply(raw), null, `expected fallback for ${JSON.stringify(raw)}`)
  }
  assert.equal(layerBotReply('普通回复').text, '普通回复')
  assert.equal(layerBotReply('普通回复').summary, undefined)
})

test('summaryAllowed keeps user-action, blocker, mention and file replies expanded', () => {
  assert.equal(summaryAllowed({ summary: SUMMARY, text: CLEAN }), true)
  assert.equal(summaryAllowed({ summary: SUMMARY, text: CLEAN, hasFiles: true }), false)
  assert.equal(summaryAllowed({ summary: SUMMARY, text: CLEAN, mentions: true }), false)
  assert.equal(summaryAllowed({ summary: '部署失败：端口 3000 被占用', text: CLEAN }), false)
  assert.equal(summaryAllowed({ summary: '❌ 构建失败', text: CLEAN }), false)
  assert.equal(summaryAllowed({ summary: '需要你确认是否覆盖配置', text: CLEAN }), false)
  assert.equal(summaryAllowed({ summary: 'Waiting for your approval to continue', text: CLEAN }), false)
  assert.equal(summaryAllowed({ summary: '要现在开始吗？', text: CLEAN }), false)
  assert.equal(needsUserAttention(SUMMARY), false)
  assert.equal(addressedToUser('@用户 请看结果'), true)
  assert.equal(addressedToUser('@all please review'), true)
  assert.equal(addressedToUser('@everyone'), true)
  assert.equal(addressedToUser('邮箱 a@b.com 已发送'), false)
  assert.equal(summaryAllowed({ summary: SUMMARY, text: '@用户 请看结果' }), false)
  // A layered reply whose summary is rejected still loses the tags; the reader gets the full text.
  assert.deepEqual(layerBotReply(LAYERED, { hasFiles: true }), { text: CLEAN })
  assert.deepEqual(layerBotReply(LAYERED, { keepFull: true }), { text: CLEAN })
  assert.deepEqual(layerBotReply(LAYERED), { text: CLEAN, summary: SUMMARY })
  // A truncated detail is never lost either: tags are stripped and the text stays whole.
  assert.deepEqual(layerBotReply('<summary>部分</summary>\n<detail>还没写完'), { text: '部分\n\n还没写完', summary: '部分' })
})

test('summaryAllowed keeps live blockers, questions, and user actions in detail expanded', () => {
  assert.equal(summaryAllowed({
    summary: '方案已整理好。',
    text: '方案已整理好。\n\n⚠ 部署失败：端口被占用，需要用户处理。',
  }), false)
  assert.equal(summaryAllowed({
    summary: '整理了两个方案。',
    text: '整理了两个方案。\n\n请问您选方案 A 还是方案 B？',
  }), false)
  assert.equal(summaryAllowed({
    summary: '任务已完成。',
    text: '任务已完成。\n\n部署失败：端口 3000 被占用。',
  }), false)
  assert.equal(summaryAllowed({
    summary: '任务已完成。',
    text: '任务已完成。\n\n无法连接数据库，服务未启动。',
  }), false)
  assert.equal(summaryAllowed({
    summary: '处理中。',
    text: '处理中。\n\n已修复部分问题，但部署仍然失败，无法继续。',
  }), false)
  assert.equal(summaryAllowed({
    summary: '处理中。',
    text: '处理中。\n\n其他都完成，服务启动失败，无法继续。',
  }), false)
  assert.equal(summaryAllowed({
    summary: '测试完成。',
    text: '测试完成。\n\n测试 1 个用例失败，其余通过。',
  }), false)
  // Code fences, blockquotes, and inline code hold examples, not live blockers or questions.
  assert.equal(summaryAllowed({
    summary: '3 项测试通过。',
    text: '3 项测试通过。\n\n```\nerror: build failed\n❌ 构建失败\n```',
  }), true)
  assert.equal(summaryAllowed({
    summary: '3 项测试通过。',
    text: '3 项测试通过。\n\n> ⚠ 之前部署失败\n\n结果正常。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '3 项测试通过。',
    text: '3 项测试通过。\n\n日志关键词 `error` 已处理，历史问题 `请问选哪个？` 已归档。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '完成。',
    text: '完成。\n\n```\n// do you want to continue?\n```',
  }), true)
  // A past failure that is fixed, zero failures, or ordinary error-handling prose stays short.
  assert.equal(summaryAllowed({
    summary: '修复后测试通过。',
    text: '修复后测试通过。\n\n之前构建因依赖版本报错失败，已修复并补充回归测试，现在 17/17 通过。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '构建恢复通过。',
    text: '构建恢复通过。\n\n首次构建失败，重试后通过。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '17 项测试通过。',
    text: '17 项测试通过。\n\n测试结果：17 passed, 0 failed。错误：无。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '文档已更新。',
    text: '文档已更新。\n\n错误处理已完善，失败重试机制已加入。没有出现任何失败。',
  }), true)
  assert.equal(summaryAllowed({
    summary: '脚本已更新。',
    text: '脚本已更新。\n\n如果构建失败，脚本会自动重试。',
  }), true)
})

test('summaryAllowed keeps unresolved failures live and negated user actions concise (B1)', () => {
  const summary = '任务已完成。'
  const text = detail => `${summary}\n\n${detail}`
  for (const detail of B1_BLOCKED) {
    assert.equal(summaryAllowed({ summary, text: text(detail) }), false, `expected expanded for ${detail}`)
    assert.deepEqual(
      layerBotReply(`<summary>${summary}</summary>\n<detail>${detail}</detail>`),
      { text: text(detail) },
      `expected layered fallback for ${detail}`,
    )
  }
  for (const detail of B1_CONCISE) {
    assert.equal(summaryAllowed({ summary, text: text(detail) }), true, `expected summary for ${detail}`)
    assert.deepEqual(
      layerBotReply(`<summary>${summary}</summary>\n<detail>${detail}</detail>`),
      { text: text(detail), summary },
      `expected layered summary for ${detail}`,
    )
  }
  // Negated confirmation in the summary itself must not be mistaken for a request to the user.
  assert.equal(needsUserAttention('本次改动无需用户确认，已自动生效。'), false)
  assert.equal(needsUserAttention('Error-handling middleware 已重构。'), false)
  // Real user-directed requests and unresolved failures still stay expanded.
  assert.equal(needsUserAttention('需要你确认是否覆盖配置'), true)
  assert.equal(needsUserAttention('部署失败：端口 3000 被占用'), true)
  assert.equal(needsUserAttention('Tests: 2 failed'), true)
  assert.equal(needsUserAttention('Uncaught exception in main'), true)
})

test('summaryAllowed ignores 、-enclosed enumeration labels without excusing real user requests', () => {
  const summary = '这是长回复测试的规范重写版：已补齐分层并重新提交。'
  const enumLine = '九种拒绝场景（面向用户/全体、摘要阻塞、正文阻塞、提问、需用户处理、空白摘要、长文 `file` 附件、`presented` 文件交付）'
  const text = `${summary}\n\n${enumLine}`
  assert.equal(needsUserAttention(enumLine), false)
  assert.equal(summaryAllowed({ summary, text }), true)
  assert.deepEqual(layerBotReply(`<summary>${summary}</summary>\n<detail>${enumLine}</detail>`), { text, summary })
  assert.equal(needsUserAttention('枚举项包括：提问、需你确认、需用户处理、待你处理、等你回复、后续步骤。'), false)

  // Real requests aimed at the user still stay expanded, whether standalone or in ordinary prose.
  for (const request of ['需要用户处理', '需要你确认', '请确认', '待用户处理', '等待你回复']) {
    assert.equal(needsUserAttention(request), true, `expected expanded for ${request}`)
    assert.equal(summaryAllowed({ summary, text: `${summary}\n\n${request}` }), false, `expected summaryAllowed false for ${request}`)
  }
  for (const prose of [
    '配置已生成，下一步需要用户处理。',
    '配置已生成，需要你确认后生效。',
    '前置说明，需用户处理，后续说明。',
    '前置说明：需用户处理、后续步骤。',
    '前置说明、需用户处理。',
    '需用户处理、后续步骤。',
  ]) {
    assert.equal(summaryAllowed({ summary, text: `${summary}\n\n${prose}` }), false, `expected non-enumeration request to stay expanded: ${prose}`)
  }
  // Summary text itself is subject to the same distinction.
  assert.equal(summaryAllowed({ summary: '步骤包括：提问、需用户处理、空白摘要。', text: '正文详情完整保留。' }), true)
  assert.equal(summaryAllowed({ summary: '下一步需要用户处理。', text: '正文详情完整保留。' }), false)
})

test('summaryAllowed keeps descriptive mentions of request phrases and old failures out of the gate', () => {
  const summary = '本次说明已完成。'
  for (const detail of [
    '还检查了枚举标签场景，例如“摘要阻塞、正文阻塞、提问、需用户处理、空白摘要”，避免列表中的普通词语被误判成需要用户介入的真实请求。',
    '这样像“等你回复”这种正则可以只匹配前缀“等你”的枚举项也能正确覆盖，而独立成句或夹在普通散文里的“需要用户处理”“需要你确认”照旧被拦截。',
    '补了真实 Chromium 布局回归测试，旧实现会因为折叠层宽度远超消息列而失败；',
    '回归测试直接复用了你那份 4,824 字的实测原文做基准：修复前按测试驱动先跑出失败，改完后原文返回 true。',
  ]) {
    assert.equal(summaryAllowed({ summary, text: `${summary}\n\n${detail}` }), true, detail)
  }
})

const hasLoneSurrogate = (s) => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = s.charCodeAt(i + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true
      i += 1
    } else if (code >= 0xDC00 && code <= 0xDFFF) return true
  }
  return false
}

test('fallbackReplySummary pins thresholds and extracts safe verbatim opening lines', () => {
  assert.equal(FALLBACK_SUMMARY_MIN_CHARS, 800)
  assert.equal(FALLBACK_SUMMARY_MIN_LINES, 10)
  assert.equal(FALLBACK_SUMMARY_MAX_CHARS, 240)
  assert.equal(FALLBACK_SUMMARY_MAX_LINES, 3)

  const phrase = '核对完成，数据正常，耗时 2 秒。'
  const s800 = phrase.repeat(100).slice(0, 800)
  const s801 = phrase.repeat(100).slice(0, 801)
  assert.equal(Array.from(s800).length, 800)
  assert.equal(fallbackReplySummary(s800), undefined)
  const longSummary = fallbackReplySummary(s801)
  assert.equal(typeof longSummary, 'string')
  assert.ok(longSummary.length <= FALLBACK_SUMMARY_MAX_CHARS)
  assert.ok(s801.startsWith(longSummary), 'summary is verbatim prefix of the original text')
  assert.equal(summaryAllowed({ summary: longSummary, text: s801 }), true)

  // Line-count threshold: 10 non-empty lines stay full, 11 non-empty lines fold.
  assert.equal(fallbackReplySummary(Array(10).fill('本项核对完成，结果正常。').join('\n')), undefined)
  const tenLinesPlusLongFirst = Array.from({ length: 11 }, (_, i) => `第 ${i + 1} 项核对已完成。`).join('\n\n')
  const linesSummary = fallbackReplySummary(tenLinesPlusLongFirst)
  assert.equal(typeof linesSummary, 'string')
  assert.ok(linesSummary.split('\n').length <= FALLBACK_SUMMARY_MAX_LINES)

  // Leading @target survives and lead backfills when @target only appeared later.
  const withAt = fallbackReplySummary(`@Writer 结论：全部核对通过。\n\n${s800}${phrase}`)
  assert.ok(withAt.startsWith('@Writer '))
  const withLead = fallbackReplySummary(`${s800}${phrase}`, { lead: '@Writer' })
  assert.ok(withLead.startsWith('@Writer '))
  const noDuplicate = fallbackReplySummary(`${s800}${phrase} @Writer 收。`, { lead: '@Writer' })
  assert.ok(noDuplicate.includes('@Writer'))

  // Code fences never produce an unclosed fence summary.
  const startsFence = `\`\`\`js\n${'const a = 1\n'.repeat(80)}\n\`\`\`\n正文说明`
  assert.equal(fallbackReplySummary(startsFence), undefined)
  const proseThenFence = fallbackReplySummary(`第一行结论正常。\n\`\`\`js\n${'const a = 1\n'.repeat(80)}\n\`\`\``)
  assert.equal(proseThenFence, '第一行结论正常。')
  assert.ok(!proseThenFence.includes('```'))

  // Surrogate pairs and inline code are never cut in half; partial @mentions are dropped cleanly.
  const emojiHeavy = `${'结论🚀正常🎯，'.repeat(160)}后续补充说明`
  const emojiSummary = fallbackReplySummary(emojiHeavy)
  assert.ok(emojiSummary)
  assert.equal(hasLoneSurrogate(emojiSummary), false)
  assert.ok(Array.from(emojiSummary).length <= FALLBACK_SUMMARY_MAX_CHARS)
  const mentionCut = `开头结论正常。${'x'.repeat(220)} @${'Writer'.repeat(40)} 后面的长说明 ${'补充内容正常。'.repeat(50)}`
  const mentionSummary = fallbackReplySummary(mentionCut)
  assert.ok(mentionSummary)
  assert.ok(!mentionSummary.includes('@'), 'cut backs off before partial mention so no half @token remains')
})

test('needsLayeredReplyFormat flags only long untagged non-exempt text', () => {
  const longSafe = '核对完成，数据正常，耗时 2 秒。'.repeat(90)
  assert.equal(needsLayeredReplyFormat(longSafe), true)
  assert.equal(needsLayeredReplyFormat('已完成核对，全部正常。'), false)
  assert.equal(needsLayeredReplyFormat(`<summary>核对通过。</summary>\n<detail>${longSafe}</detail>`), false)
  assert.equal(needsLayeredReplyFormat('@Writer <summary>核对通过。</summary>\n<detail>明细正常。</detail>', { lead: '@Writer' }), false)
  assert.equal(needsLayeredReplyFormat(longSafe, { hasFiles: true }), false)
  assert.equal(needsLayeredReplyFormat(longSafe, { mentions: true }), false)
  assert.equal(needsLayeredReplyFormat(`${longSafe}\n@用户 请知悉。`), false)
  assert.equal(needsLayeredReplyFormat(`${longSafe}\n请问您选方案 A 还是方案 B？`), false)
  assert.equal(needsLayeredReplyFormat(`部署失败：端口被占用。\n${longSafe}`), false)
  assert.equal(needsLayeredReplyFormat(`\`\`\`js\n${longSafe}\n\`\`\``), false)
  // "当前…" is a live status report, not a "当…时" hypothetical; "@用户" after a comma still addresses the user.
  assert.equal(needsLayeredReplyFormat(`当前状态：构建失败需要回滚。\n${longSafe}`), false)
  assert.equal(needsLayeredReplyFormat(`@Writer 当前状态：构建失败需要回滚。\n${longSafe}`), false)
  assert.equal(needsLayeredReplyFormat(`结论如下，@用户 请查收。\n${longSafe}`), false)
  assert.equal(addressedToUser('结论如下，@用户 请查收'), true)
  assert.equal(addressedToUser('联系邮箱 someone@user.example.com'), false)
})

test('stackReplies lines up summaries with texts and leaves older rows without one', () => {
  const items = stackReplies([
    { botId: 'b', text: 'First full', summary: 'First', time: 1 },
    { botId: 'b', text: 'Plain old line', time: 2 },
    { botId: 'c', text: 'Other bot', summary: '  ', time: 3 },
  ])
  assert.equal(items.length, 2)
  assert.deepEqual(items[0].texts, ['First full', 'Plain old line'])
  assert.deepEqual(items[0].summaries, ['First', undefined])
  assert.deepEqual(items[1].texts, ['Other bot'])
  assert.deepEqual(items[1].summaries, [undefined])
})

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Admin', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Writer', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['a', 'b'],
      mode: 'admin',
      admin: 'a',
      named: true,
      sessions: { a: 'ga', b: 'gb' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function startHost(t) {
  const agents = new Map()
  const agent = (id) => {
    if (!agents.has(id)) {
      const nextTurn = []
      const nextStep = []
      const inbox = {
        nextTurn,
        nextStep,
        remove: id => [nextStep, nextTurn].some(list => {
          const i = list.findIndex(message => message.id === id)
          if (i === -1) return false
          list.splice(i, 1)
          return true
        }),
      }
      agents.set(id, { session: { id }, inbox, followup: message => nextTurn.push(message), steer: message => nextStep.push(message), cancel() {} })
    }
    return agents.get(id)
  }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-reply-layers-'))
  const state = seed()
  state.mainBotIds.push('d')
  state.bots.d = { id: 'd', name: 'Outside', role: 'Admin', sessionId: 'd', createdAt: 5 }
  const ctx = fakeContext()
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async () => ({ id: 'w1' }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async id => ({ agent: agent(id) }), selectModel: async () => {} },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  let seq = 0
  let round = 0
  const emit = (id, type, data) => {
    const event = { type, seq: ++seq, data }
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener({ id }, event)
    }
  }
  const tool = (name, args, id, extra) => rt.teamTools.find(entry => entry.name === name).execute(args, { agent: { id }, ...extra })
  const next = id => agent(id).inbox.nextStep[0] ?? agent(id).inbox.nextTurn[0]
  const post = (message, options) => tool('post_to_group', { group: 'Ops', message, ...options }, 'd')
  const run = (message = next('r1')) => {
    assert.ok(message, 'a group post was queued')
    agent('r1').inbox.remove(message.id)
    emit('r1', 'user/message', message)
    return tool('group_relay', {}, 'r1', { callId: `round-${++round}`, signal: new AbortController().signal })
      .then(value => afterRound(rt, 'r1', value))
  }
  const begin = id => {
    const message = next(id)
    assert.ok(message, `expected a delivery to ${id}`)
    agent(id).inbox.remove(message.id)
    emit(id, 'turn/start', { turn: 1 })
    emit(id, 'user/message', message)
  }
  const finish = (id, reply) => {
    if (typeof reply === 'string') emit(id, 'assistant/message', { message: { content: [{ type: 'text', text: reply }] } })
    const reason = typeof reply === 'string' ? { kind: 'completed' } : reply
    emit(id, 'turn/end', { turn: 1, reason })
  }
  return { rt, tool, next, post, run, begin, finish }
}

const waitFor = async (ready) => {
  for (let i = 0; i < 200; i += 1) {
    if (ready()) return
    await loopTurn()
  }
  assert.fail('Timed out waiting for group delivery')
}

test('host stores clean full text plus summary, searches the detail, and keeps plain rows unchanged', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  rt.ledger.open('group-r1')
  rt.ledger.append('group-r1', { event: 'anchor', id: 'anchor-1', from: 'r1', time: Date.now() })
  const room = rt.roomOf('r1')
  const sender = rt.botOf('d')
  // A visible post into a room that already has a live anchor is written straight to the ledger.
  const post = (text, extra = {}) => rt.postToRoom(room, sender, text, { route: { kind: 'visible' }, externalPost: true, ...extra })
  const receipt = await post(LAYERED)
  assert.equal(typeof receipt?.seq, 'number')
  const record = rt.ledger.records('group-r1').find(item => item.text === CLEAN)
  assert.ok(record, 'layered post reached the ledger')
  assert.equal(record.summary, SUMMARY)
  assert.ok(!record.text.includes('<summary>') && !record.text.includes('<detail>'))
  const [row] = rt.groupRows('r1', record.seq, record.seq)
  assert.equal(row.text, CLEAN)
  assert.equal(row.summary, SUMMARY)
  // Search hits inside the detail and returns the full text to show in the hit detail panel.
  const hits = rt.groupSearch('r1', 'src/host/groups.js')
  assert.equal(hits.results[0].text, CLEAN)

  await post('An older plain reply with no markers.')
  const plain = rt.groupRows('r1', 1).find(item => item.text === 'An older plain reply with no markers.')
  assert.ok(plain)
  assert.equal('summary' in plain, false)
  const plainRecord = rt.ledger.records('group-r1').find(item => item.seq === plain.roomSeq)
  assert.equal('summary' in plainRecord, false)

  // Exceptions: user-directed @mentions, questions, blockers, and files keep the full text.
  await post('<summary>请复核。</summary>\n<detail>@用户 看下 12.5% 这个数字。</detail>')
  const userMentionRecord = rt.ledger.records('group-r1').find(item => item.text === '请复核。\n\n@用户 看下 12.5% 这个数字。')
  assert.ok(userMentionRecord)
  assert.equal(userMentionRecord.summary, undefined)
  // Mentioning other group Bots in the detail does not cancel the summary.
  await post('<summary>请 @Writer 复核。</summary>\n<detail>@Writer 看下 12.5% 这个数字。</detail>')
  const mentionRecord = rt.ledger.records('group-r1').find(item => item.text === '请 @Writer 复核。\n\n@Writer 看下 12.5% 这个数字。')
  assert.ok(mentionRecord)
  assert.equal(mentionRecord.summary, '请 @Writer 复核。')
  assert.equal(mentionRecord.mentionRefs?.length, 2)
  for (const ref of mentionRecord.mentionRefs) {
    assert.equal(mentionRecord.text.slice(ref.start, ref.end), '@Writer', 'mention offsets follow the cleaned text')
  }
  await post('<summary>结果已同步。</summary>\n<detail>已按 @Chief 和 @Writer 的意见核对 12.5%。</detail>')
  const teamMentionRecord = rt.ledger.records('group-r1').find(item => item.text === '结果已同步。\n\n已按 @Chief 和 @Writer 的意见核对 12.5%。')
  assert.ok(teamMentionRecord)
  assert.equal(teamMentionRecord.summary, '结果已同步。')
  await post('<summary>部署失败：端口被占用</summary>\n<detail>详细日志见下。</detail>')
  const blockedRecord = rt.ledger.records('group-r1').find(item => item.text === '部署失败：端口被占用\n\n详细日志见下。')
  assert.ok(blockedRecord)
  assert.equal(blockedRecord.summary, undefined)
  await post('<summary>方案已整理好。</summary>\n<detail>⚠ 部署失败：端口被占用，需要用户处理。</detail>')
  const detailBlockedRecord = rt.ledger.records('group-r1').find(item => item.text === '方案已整理好。\n\n⚠ 部署失败：端口被占用，需要用户处理。')
  assert.ok(detailBlockedRecord)
  assert.equal(detailBlockedRecord.summary, undefined)
  await post('<summary>整理了两个方案。</summary>\n<detail>请问您选方案 A 还是方案 B？</detail>')
  const detailQuestionRecord = rt.ledger.records('group-r1').find(item => item.text === '整理了两个方案。\n\n请问您选方案 A 还是方案 B？')
  assert.ok(detailQuestionRecord)
  assert.equal(detailQuestionRecord.summary, undefined)
  await post('<summary>需要你确认是否覆盖配置？</summary>\n<detail>两个选项：是 / 否。</detail>')
  const asksRecord = rt.ledger.records('group-r1').find(item => item.text === '需要你确认是否覆盖配置？\n\n两个选项：是 / 否。')
  assert.ok(asksRecord)
  assert.equal(asksRecord.summary, undefined)
  await post('<summary>发给大家看一下 @all</summary>\n<detail>详情 99.9%。</detail>')
  const allRecord = rt.ledger.records('group-r1').find(item => item.text === '发给大家看一下 @all\n\n详情 99.9%。')
  assert.ok(allRecord)
  assert.equal(allRecord.summary, undefined)
  // A full-length reply that carries files stays fully expanded even when its summary is allowed.
  await post(LAYERED, { presented: [{ path: 'report.md' }] })
  const fileRecord = rt.ledger.records('group-r1').filter(item => item.text?.includes('src/host/groups.js')).at(-1)
  assert.ok(fileRecord?.presented?.length > 0)
  assert.equal(fileRecord.summary, undefined)
})

test('host applies B1 layered summary exceptions end to end', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  rt.ledger.open('group-r1')
  rt.ledger.append('group-r1', { event: 'anchor', id: 'anchor-1', from: 'r1', time: Date.now() })
  const room = rt.roomOf('r1')
  const sender = rt.botOf('d')
  const post = text => rt.postToRoom(room, sender, text, { route: { kind: 'visible' }, externalPost: true })
  const summary = '任务已完成。'
  for (const detail of B1_BLOCKED) {
    await post(`<summary>${summary}</summary>\n<detail>${detail}</detail>`)
    const record = rt.ledger.records('group-r1').find(item => item.text === `${summary}\n\n${detail}`)
    assert.ok(record, `host recorded ${detail}`)
    assert.equal(record.summary, undefined, `host keeps ${detail} expanded`)
  }
  for (const detail of B1_CONCISE) {
    await post(`<summary>${summary}</summary>\n<detail>${detail}</detail>`)
    const record = rt.ledger.records('group-r1').find(item => item.text === `${summary}\n\n${detail}`)
    assert.ok(record, `host recorded ${detail}`)
    assert.equal(record.summary, summary, `host keeps summary for ${detail}`)
    const [row] = rt.groupRows('r1', record.seq, record.seq)
    assert.equal(row.summary, summary, `host row exposes summary for ${detail}`)
  }
})

test('postToRoom honors layerLead for delegated goals while keeping keepFull and summaryAllowed exceptions', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  rt.ledger.open('group-r1')
  rt.ledger.append('group-r1', { event: 'anchor', id: 'anchor-1', from: 'r1', time: Date.now() })
  const room = rt.roomOf('r1')
  const sender = rt.botOf('d')

  const layered = await rt.postToRoom(room, sender, '<summary>请复核报告。</summary>\n<detail>核对 12.5% 明细，文件见 docs/report.md。</detail>', { route: { kind: 'visible' }, externalPost: true, layerLead: '@Writer' })
  const record = rt.ledger.records('group-r1').find(item => item.seq === layered.seq)
  assert.equal(record.text, '@Writer 请复核报告。\n\n核对 12.5% 明细，文件见 docs/report.md。')
  assert.equal(record.summary, '@Writer 请复核报告。')
  assert.deepEqual(record.mentionRefs, [{ start: 0, end: 7, botId: 'b' }])
  const [row] = rt.groupRows('r1', record.seq, record.seq)
  assert.equal(row.summary, '@Writer 请复核报告。')
  assert.deepEqual(row.mentionRefs, [{ start: 0, end: 7, botId: 'b' }])

  // keepFull (interim/forced full) strips tags from text but never attaches a summary.
  const kept = await rt.postToRoom(room, sender, '<summary>进行中</summary>\n<detail>仍在核对明细</detail>', { route: { kind: 'visible' }, externalPost: true, layerLead: '@Writer', keepFull: true })
  const keptRecord = rt.ledger.records('group-r1').find(item => item.seq === kept.seq)
  assert.equal(keptRecord.summary, undefined)
  assert.equal(keptRecord.text, '@Writer 进行中\n\n仍在核对明细')

  // User-directed / blocker exceptions inside a delegated goal still keep full text, tags removed.
  const asked = await rt.postToRoom(room, sender, '<summary>方案已整理好。</summary>\n<detail>@用户 请确认是否发布，@Writer 先待命。</detail>', { route: { kind: 'visible' }, externalPost: true, layerLead: '@Writer' })
  const askedRecord = rt.ledger.records('group-r1').find(item => item.seq === asked.seq)
  assert.equal(askedRecord.summary, undefined)
  assert.equal(askedRecord.text, '@Writer 方案已整理好。\n\n@用户 请确认是否发布，@Writer 先待命。')

  const delegateTool = rt.teamTools.find(entry => entry.name === 'delegate_work')
  assert.match(delegateTool.description, /<summary>\/<detail>/)
  assert.match(delegateTool.description, /REJECTED at the tool call/)
  const goalDescription = delegateTool.parameters.properties.goal.description
  assert.match(goalDescription, /start the goal itself with <summary>\.\.\.<\/summary>/)
  assert.match(goalDescription, /@target mention is added to both summary and full text automatically/)
  assert.match(goalDescription, /is refused right away \(not posted, no work created\)/)
})

test('host auto-layers untagged long Bot replies at ledger write while keeping text verbatim and exceptions full', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  rt.ledger.open('group-r1')
  rt.ledger.append('group-r1', { event: 'anchor', id: 'anchor-1', from: 'r1', time: Date.now() })
  const room = rt.roomOf('r1')
  const sender = rt.botOf('d')
  const phrase = '核对完成，数据正常，耗时 2 秒。'
  const longSafe = phrase.repeat(90) // ~1620 chars, single logical paragraph line
  const visible = (text, extra = {}) => rt.postToRoom(room, sender, text, { route: { kind: 'visible' }, externalPost: true, ...extra })
  const rowFor = async (text, extra = {}) => {
    const receipt = await visible(text, extra)
    const [row] = rt.groupRows('r1', receipt.seq, receipt.seq)
    assert.ok(row)
    return { record: rt.ledger.records('group-r1').find(item => item.seq === receipt.seq), row }
  }

  // Untagged long final reply: auto summary + byte-identical full text.
  const long = await rowFor(longSafe)
  assert.equal(long.record.text, longSafe)
  assert.equal(long.row.text, longSafe)
  assert.equal(typeof long.row.summary, 'string')
  assert.ok(long.row.summary.length <= FALLBACK_SUMMARY_MAX_CHARS)
  assert.ok(longSafe.startsWith(long.row.summary))
  assert.equal(long.record.summary, long.row.summary)

  // Untagged >10 non-empty lines (under 800 chars) also auto-layers.
  const manyLines = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 项核对正常。`).join('\n')
  const ml = await rowFor(manyLines)
  assert.equal(ml.row.text, manyLines)
  assert.equal(typeof ml.row.summary, 'string')

  // Short replies (<=800 chars and <=10 lines) and exact boundary stay full.
  const short = await rowFor('核对完成，全部正常。')
  assert.equal(short.row.summary, undefined)
  assert.equal('summary' in short.record, false)
  const exact800 = await rowFor(phrase.repeat(100).slice(0, 800))
  assert.equal(exact800.row.summary, undefined)
  const tenLines = await rowFor(Array(10).fill('本项核对完成。').join('\n'))
  assert.equal(tenLines.row.summary, undefined)

  // keepFull and progress lines never auto-fold even when long.
  const kept = await rowFor(longSafe, { keepFull: true })
  assert.equal(kept.row.summary, undefined)
  assert.equal(kept.row.text, longSafe)
  const prog = await rowFor(longSafe, { progress: true })
  assert.equal(prog.row.summary, undefined)
  assert.equal(prog.row.text, longSafe)

  // Existing summaryAllowed exceptions never get hidden by the fallback.
  for (const text of [
    `${phrase} @用户 请留意。${phrase.repeat(90)}`,
    `${phrase} @all 请注意。${phrase.repeat(90)}`,
    `前置说明已整理。构建失败需要回滚。${phrase.repeat(90)}`,
    `整理了两个方案。\n请问您选方案 A 还是方案 B？\n${phrase.repeat(90)}`,
  ]) {
    const r = await rowFor(text)
    assert.equal(r.row.summary, undefined, `exception text stays full: ${text.slice(0, 24)}`)
    assert.equal(r.row.text, text)
    assert.equal('summary' in r.record, false)
  }

  // File deliveries never auto-fold (files passed in postToRoom's files argument).
  const fileList = [{ name: 'report.txt', bytes: 120, path: 'report.txt' }]
  const filePost = await rt.postToRoom(room, sender, longSafe, { route: { kind: 'visible' }, externalPost: true }, fileList)
  const fileRow = rt.groupRows('r1', filePost.seq, filePost.seq)[0]
  assert.equal(fileRow.summary, undefined)
  assert.ok(fileRow.text.startsWith(longSafe) && fileRow.text.includes('[File "report.txt"'))

  // Explicit tags always take priority over the fallback.
  const explicitSummary = '显式结论摘要：12.5% 已核对。'
  const explicitDetail = phrase.repeat(90)
  const explicit = await rowFor(`<summary>${explicitSummary}</summary>\n<detail>${explicitDetail}</detail>`)
  assert.equal(explicit.row.summary, explicitSummary)
  assert.equal(explicit.row.text, `${explicitSummary}\n\n${explicitDetail}`)

  // Untagged long delegate_work goal (callInGroup extra shape): summary keeps @Writer at start, offsets align.
  const delegateText = `@Writer ${phrase.repeat(90)}`
  const del = await rowFor(delegateText, { layerLead: '@Writer', progress: true, explicitDelegate: true })
  assert.equal(del.row.text, delegateText)
  assert.equal(typeof del.row.summary, 'string')
  assert.ok(del.row.summary.startsWith('@Writer '))
  assert.ok(del.row.summary.length <= FALLBACK_SUMMARY_MAX_CHARS)
  assert.ok(del.row.mentionRefs.some(ref => ref.start === 0 && ref.end === 7 && del.row.text.slice(ref.start, ref.end) === '@Writer'))
  for (const ref of del.record.mentionRefs) {
    assert.equal(del.record.text.slice(ref.start, ref.end), '@Writer')
  }

  // Historical rows already in the ledger without summary are never backfilled on read.
  rt.ledger.append('group-r1', { seq: room.seq + 1, time: Date.now(), botId: 'b', who: 'Writer', text: `旧行 ${longSafe}` })
  const legacyRows = rt.groupRows('r1', 1).filter(row => typeof row.text === 'string' && row.text.startsWith('旧行 '))
  assert.equal(legacyRows.length, 1)
  assert.equal(legacyRows[0].summary, undefined)
})

test('host member turn streams full interim text, collapses the final reply, and teaches the convention in the prompt', async (t) => {
  const host = await startHost(t)
  const { rt } = host
  await host.post('@Writer Report the test results.')
  const round = host.run()
  await waitFor(() => host.next('gb'))
  const prompt = host.next('gb').content[0].text
  assert.match(prompt, /Reply with your message for the group, no name prefix/)
  assert.match(prompt, /<summary>\.\.\.<\/summary>/)
  assert.match(prompt, /<detail>\.\.\.<\/detail>/)
  assert.match(prompt, /Mentioning other group Bots in the detail does not prevent layering\./)
  assert.match(prompt, /delegate_work goals post to the group where the user reads them too/)
  assert.match(prompt, /the @target mention is added to summary and full text for you/)
  host.begin('gb')
  const waiter = [...rt.roomWaiters.values()].find(item => item.botId === 'b')
  assert.ok(waiter, 'Writer turn registered its room waiter')
  // Interim narration (streaming) is published verbatim and never collapsed.
  waiter.say('<summary>正在跑测试</summary>\n<detail>Streaming interim body 17/42</detail>')
  const longInterim = `正在核对第 1 批数据，进度正常。${'核对完成，数据正常，耗时 2 秒。'.repeat(60)}`
  waiter.say(longInterim)
  host.finish('gb', '<summary>3 项测试通过，耗时 2.1 秒。</summary>\n<detail>npm test 输出：3 passed，0 failed。</detail>')
  await round
  const rows = rt.groupRows('r1', 1)
  const interim = rows.find(row => row.text?.includes('Streaming interim body 17/42'))
  assert.ok(interim, 'interim line reached the room')
  assert.equal(interim.summary, undefined, 'streaming interim text stays full')
  assert.equal(interim.text, '正在跑测试\n\nStreaming interim body 17/42')
  const longInterimRow = rows.find(row => row.text === longInterim)
  assert.ok(longInterimRow, 'long untagged interim line reached the room')
  assert.equal(longInterimRow.summary, undefined, 'long streaming interim text never auto-folds')
  // And the prompt teaches the host fallback rule so Bots still prefer explicit tags.
  assert.match(prompt, /host enforcement BOUNCES an untagged non-exempt reply/)
  assert.match(prompt, /the host auto-folds any still-untagged reply to its opening 1-3 lines/)
  const final = rows.find(row => row.text?.includes('npm test 输出：3 passed，0 failed。'))
  assert.ok(final, 'final reply reached the room')
  assert.equal(final.summary, '3 项测试通过，耗时 2.1 秒。')
  assert.equal(final.text, '3 项测试通过，耗时 2.1 秒。\n\nnpm test 输出：3 passed，0 failed。')
})

// ---------------------------------------------------------------------------
// Client rendering of layered bubbles (real React + JSDOM)

const cellsBundle = await build({
  stdin: {
    contents: "export * from './cells.js'\nexport { rowSearchText } from '../client/lazy-render.js'\nexport { default as React } from 'react'\n",
    resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const cellsSource = cellsBundle.outputFiles[0].text

const writer = { id: 'b', name: 'Writer', color: 'blue' }
const room = { id: 'r1', name: 'Ops', members: ['a', 'b'], admin: 'a' }
const roster = { bots: [writer], byId: { b: writer }, rooms: [room], roomsById: { r1: room }, prefs: {}, revision: 1 }

async function clientEnv(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { url: 'http://localhost/' })
  const win = dom.window
  const timers = new Set()
  const schedule = (fn, ms, ...args) => { const id = setTimeout(fn, ms, ...args); timers.add(id); return id }
  const cancel = (id) => { timers.delete(id); clearTimeout(id) }
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  win.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
  win.requestAnimationFrame = cb => schedule(() => cb(performance.now()), 0)
  win.cancelAnimationFrame = id => cancel(id)
  const globalKeys = ['window', 'document', 'navigator', 'Element', 'HTMLElement', 'SVGElement', 'Node', 'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'Event', 'MouseEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT']
  const saved = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.defineProperties(globalThis, Object.fromEntries(Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    Element: win.Element,
    HTMLElement: win.HTMLElement,
    SVGElement: win.SVGElement,
    Node: win.Node,
    MutationObserver: win.MutationObserver,
    ResizeObserver: win.ResizeObserver,
    IntersectionObserver: win.IntersectionObserver,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    getComputedStyle: win.getComputedStyle.bind(win),
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }).map(([key, value]) => [key, { configurable: true, writable: true, value }])))
  const copied = []
  const actions = {
    openSession() {},
    toggleReaction() {},
    quote() {},
    reportError() {},
    openFile() {},
    revealFolder() {},
    browserOpenUrl() {},
  }
  const module = { exports: {} }
  runInNewContext(cellsSource, {
    module,
    exports: module.exports,
    window: win,
    document: win.document,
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
    localStorage: win.localStorage,
    location: win.location,
    URL,
    URLSearchParams,
    setTimeout: schedule,
    clearTimeout: cancel,
    queueMicrotask,
    performance,
    Promise,
    console,
    require: (name) => {
      if (name === 'react') return React
      if (name === 'react-dom') return ReactDOM
      if (name === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          MarkdownText: ({ text }) => h('div', { className: 'md-stub' }, text, h('button', { type: 'button', className: 'md-btn' }, 'md')),
          writeClipboard: async text => { copied.push(text); return true },
        }
      }
      throw new Error(`unexpected require ${name}`)
    },
  })
  const mountPoint = win.document.getElementById('mount')
  const root = createRoot(mountPoint)
  t.after(async () => {
    await act(async () => { root.unmount() })
    for (const id of timers) clearTimeout(id)
    timers.clear()
    for (const [key, desc] of saved) {
      if (desc === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, desc)
    }
    win.close()
  })
  return { api: module.exports, win, document: win.document, mountPoint, root, actions, copied }
}

const DETAIL_TEXT = 'Detail marker: src/host/groups.js line 42, 17/42 passed'
const FULL_TEXT = `Result: 17/42 passed.\n\n${DETAIL_TEXT}`
const SHORT_SUMMARY = 'Result: 17/42 passed.'
const groupProps = (env, over = {}) => ({
  bot: writer,
  text: FULL_TEXT,
  texts: [FULL_TEXT],
  summaries: [SHORT_SUMMARY],
  files: [],
  room,
  sessionId: 'r1',
  roster,
  actions: env.actions,
  time: 1000,
  anchorSessionId: 'r1',
  turn: 2,
  messageId: 'line:7',
  ...over,
})

test('layered group bubble shows the summary first, toggles details, and copies the full text', async (t) => {
  const env = await clientEnv(t)
  const { api, document, root } = env
  await act(async () => { root.render(h(api.GroupMessage, groupProps(env))) })
  const bubble = () => document.querySelector('.bt-bubble')
  const toggle = () => document.querySelector('[data-bt-layer-toggle]')
  assert.ok(bubble())
  assert.equal(bubble().getAttribute('data-bt-layer'), 'collapsed')
  assert.equal(bubble().hasAttribute('data-folded'), false)
  assert.ok(bubble().textContent.includes(SHORT_SUMMARY))
  assert.ok(!bubble().textContent.includes('Detail marker'))
  assert.ok(toggle())
  assert.equal(toggle().getAttribute('aria-expanded'), 'false')
  assert.equal(toggle().textContent, 'Show details')

  // Copy from the message toolbar copies the whole reply, not only the summary.
  const more = [...document.querySelectorAll('.bt-tools button')].find(button => button.getAttribute('aria-haspopup') === 'menu')
  assert.ok(more, 'message toolbar is available')
  await act(async () => { more.dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  const copy = [...document.querySelectorAll('[role="menuitem"]')].find(item => /^Copy$/.test(item.textContent))
  assert.ok(copy, 'copy action is in the menu')
  await act(async () => { copy.dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(env.copied, [FULL_TEXT])

  // The toggle button expands and collapses, and clicking the bubble does the same.
  await act(async () => { toggle().dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.equal(bubble().getAttribute('data-bt-layer'), 'open')
  assert.equal(toggle().getAttribute('aria-expanded'), 'true')
  assert.equal(toggle().textContent, 'Hide details')
  assert.ok(bubble().textContent.includes('Detail marker'))
  assert.ok(!bubble().hasAttribute('data-folded'))
  await act(async () => { toggle().dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.equal(bubble().getAttribute('data-bt-layer'), 'collapsed')
  assert.ok(!bubble().textContent.includes('Detail marker'))
  await act(async () => { bubble().dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.equal(bubble().getAttribute('data-bt-layer'), 'open')
  await act(async () => { bubble().dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.equal(bubble().getAttribute('data-bt-layer'), 'collapsed')

  // Clicking an interactive element inside the bubble never toggles the layer.
  await act(async () => { bubble().dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  const mdButton = document.querySelector('.md-btn')
  assert.ok(mdButton)
  await act(async () => { mdButton.dispatchEvent(new env.win.MouseEvent('click', { bubbles: true })) })
  assert.equal(bubble().getAttribute('data-bt-layer'), 'open')
})

test('old replies without a summary, file replies, and streaming text stay fully visible', async (t) => {
  const env = await clientEnv(t)
  const { api, document, root } = env
  // Old row: no summaries field.
  await act(async () => { root.render(h(api.GroupMessage, groupProps(env, { summaries: undefined }))) })
  assert.ok(document.querySelector('.bt-bubble').textContent.includes('Detail marker'))
  assert.equal(document.querySelector('[data-bt-layer]'), null)
  assert.equal(document.querySelector('[data-bt-layer-toggle]'), null)

  // A reply presenting a file stays fully open even if a summary somehow reached it.
  await act(async () => {
    root.render(h(api.GroupMessage, groupProps(env, { files: [{ path: 'report.md' }] })))
  })
  assert.ok(document.querySelector('.bt-bubble').textContent.includes('Detail marker'))
  assert.equal(document.querySelector('[data-bt-layer]'), null)
  assert.equal(document.querySelector('[data-bt-layer-toggle]'), null)
  assert.ok(document.body.textContent.includes('report.md'))

  // Streaming shows the full text while live; once settled the same text folds to its summary.
  await act(async () => {
    root.render(h(api.Bubbles, {
      texts: [FULL_TEXT], summaries: [SHORT_SUMMARY], roster, selfId: 'b', actions: env.actions,
      streaming: true, sessionId: 'r1', anchorSessionId: 'r1', mentionTime: 1000,
    }))
  })
  const liveBubble = () => document.querySelector('.bt-bubble')
  assert.ok(liveBubble().textContent.includes('Detail marker'), 'streaming text is shown in full')
  assert.equal(document.querySelector('[data-bt-layer]'), null)
  assert.equal(document.querySelector('[data-bt-layer-toggle]'), null)
  await act(async () => {
    root.render(h(api.Bubbles, {
      texts: [FULL_TEXT], summaries: [SHORT_SUMMARY], roster, selfId: 'b', actions: env.actions,
      streaming: false, sessionId: 'r1', anchorSessionId: 'r1', mentionTime: 1000,
    }))
  })
  assert.ok(liveBubble().textContent.includes(SHORT_SUMMARY))
  assert.ok(!liveBubble().textContent.includes('Detail marker'), 'settled reply collapses to the summary')
  assert.equal(liveBubble().getAttribute('data-bt-layer'), 'collapsed')
  assert.ok(document.querySelector('[data-bt-layer-toggle]'))
})

test('empty texts do not shift summaries to the wrong bubble', async (t) => {
  const env = await clientEnv(t)
  const { api, document, root } = env
  await act(async () => {
    root.render(h(api.GroupMessage, groupProps(env, {
      texts: ['', FULL_TEXT],
      summaries: [undefined, SHORT_SUMMARY],
    })))
  })
  const bubble = document.querySelector('.bt-bubble')
  assert.ok(bubble)
  assert.equal(bubble.getAttribute('data-bt-layer'), 'collapsed')
  assert.ok(bubble.textContent.includes(SHORT_SUMMARY))
  assert.ok(!bubble.textContent.includes('Detail marker'))
  assert.ok(document.querySelector('[data-bt-layer-toggle]'))
})

test('search finds detail text while collapsed and a jump opens the bubble', async (t) => {
  const env = await clientEnv(t)
  const { api, document, root } = env
  await act(async () => { root.render(h(api.GroupMessage, groupProps(env))) })
  const row = document.querySelector('.bt-group-msg')
  assert.equal(document.querySelector('.bt-bubble').getAttribute('data-bt-layer'), 'collapsed')
  assert.ok(api.rowSearchText(row).includes('Detail marker: src/host/groups.js'), 'search text still holds the full reply')
  let scrolled = 0
  row.scrollIntoView = () => { scrolled += 1 }
  await act(async () => {
    highlightMessage(row)
    await delay(0)
  })
  assert.equal(document.querySelector('.bt-bubble').getAttribute('data-bt-layer'), 'open')
  assert.ok(document.querySelector('.bt-bubble').textContent.includes('Detail marker'))
  assert.ok(scrolled >= 1, 'the opened row is scrolled into view')
})

const postProjector = () => {
  const rt = {
    ctx: { on() {}, effect() {}, get() {} },
    config: {},
    state: { exchangeTurns: {} },
    chatOwners: new Map(),
    pastOwners: new Map(),
    roomOf: id => (id === 'r1' || id === 'room-s1' ? { id: 'r1', name: 'Ops' } : undefined),
    botOf: () => undefined,
    projectScheduleContent: (sessionId, content) => content,
  }
  installParts(rt)
  return rt
}

const postEvent = (seq, source, body, extraBlocks = []) => ({
  type: 'user/message',
  seq,
  time: seq * 1000,
  data: {
    content: [{ type: 'text', text: `[Group post from ${source.senderName ?? 'Chief'}]\n${body}` }, ...extraBlocks],
    source: { kind: 'bot', role: 'post', senderSessionId: 'bot-chief', senderName: 'Chief', ...source },
  },
})

test('displayItems attaches allowed source.summary to session post rows and keeps full text', () => {
  const rt = postProjector()
  const summary = '豆包已完成调研并提交切换优化。'
  const body = `${summary}\n\n## 实测数据\n\n- 连续切换群聊耗时从 120ms 降到 40ms\n- 改动位于 src/client/sidebar.js`
  const teamSummary = '已同步给 @豆包 继续跟进。'
  const teamBody = `${teamSummary}\n\n剩余两项回归已交给 @豆包 复核。`
  const plainBody = '普通未分层回复，全文原样展示。'
  const items = rt.displayItems('room-s1', [
    postEvent(1, { exchangeId: 'ex-1', summary }, body),
    postEvent(2, { exchangeId: 'ex-2', summary: teamSummary, senderName: 'Chief' }, teamBody),
    postEvent(3, { exchangeId: 'ex-3' }, plainBody),
  ])
  const posts = items.filter(item => item.kind === 'post')
  assert.equal(posts.length, 3)
  assert.equal(posts[0].summary, summary)
  assert.equal(posts[0].text, body)
  assert.equal(posts[0].messageId, 'post:ex-1')
  assert.equal(posts[0].botId, 'bot-chief')
  assert.equal(posts[1].summary, teamSummary, 'mentioning another Bot does not block folding')
  assert.equal(posts[1].text, teamBody)
  assert.equal('summary' in posts[2], false, 'plain posts keep their exact shape without summary')
  assert.equal(posts[2].text, plainBody)
})

test('displayItems gates source.summary so user, blocker, question, and file posts stay expanded', () => {
  const rt = postProjector()
  const rejected = [
    { name: 'addressed to user', summary: '结果已整理如下。', body: '结果已整理如下。\n\n@用户 这是你要的完整报告。' },
    { name: 'addressed to all', summary: '同步一个通知。', body: '同步一个通知。\n\n@all 请注意查收。' },
    { name: 'blocker summary', summary: '部署失败：端口被占用', body: '部署失败：端口被占用\n\n端口 8080 仍被其它进程持有。' },
    { name: 'blocker in detail', summary: '本次构建结果汇报。', body: '本次构建结果汇报。\n\n报错：依赖下载超时，构建未能完成。' },
    { name: 'question to user', summary: '有两个方向可选。', body: '有两个方向可选。\n\n请问你想选方案 A 还是方案 B？' },
    { name: 'user action required', summary: '配置已生成。', body: '配置已生成。\n\n需要你确认后才会生效。' },
    { name: 'blank summary', summary: '   ', body: '正文内容保持完整显示。' },
  ]
  const events = rejected.map((entry, index) => postEvent(index + 1, { exchangeId: `rej-${index}`, summary: entry.summary }, entry.body))
  events.push(postEvent(100, { exchangeId: 'file-long', summary: '长文已生成。', length: 9000 }, '长文开头摘要。\n\n完整内容写在附件里。', [{ type: 'file', attachment: { attachmentId: 'att-1', name: 'post.md' } }]))
  events.push(postEvent(101, { exchangeId: 'file-presented', summary: '报告已导出。', presented: [{ path: 'report.md' }] }, '报告已导出。\n\n详情见附件。'))
  const posts = rt.displayItems('room-s1', events).filter(item => item.kind === 'post')
  assert.equal(posts.length, rejected.length + 2)
  rejected.forEach((entry, index) => {
    assert.equal('summary' in posts[index], false, `${entry.name} must not fold to a summary`)
    assert.equal(posts[index].text, entry.body, `${entry.name} keeps full text`)
  })
  assert.ok(posts[rejected.length].file, 'long-post file attachment is preserved')
  assert.equal('summary' in posts[rejected.length], false, 'long-post file delivery is not summary-folded')
  assert.equal('summary' in posts[rejected.length + 1], false, 'presented files keep the post expanded')
  assert.deepEqual(posts[rejected.length + 1].presented, [{ path: 'report.md' }])
})

test('displayItems aligns stacked group_relay summaries with texts', () => {
  const rt = postProjector()
  rt.groupRows = () => [
    { botId: 'b1', name: 'Chief', text: FULL_TEXT, summary: SHORT_SUMMARY, roomSeq: 11, time: 5 },
    { botId: 'b1', name: 'Chief', text: '进度更新：正在补跑回归测试。', roomSeq: 12, time: 6 },
    { botId: 'b2', name: 'Writer', text: '未分层普通回复全文。', roomSeq: 13, time: 7 },
  ]
  const items = rt.displayItems('room-s1', [
    { seq: 1, type: 'tool/call', time: 1, data: { name: 'group_relay', callId: 'c1' } },
    { seq: 2, type: 'tool/result', time: 2, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: '{"from":1,"to":13}' }] } } },
  ])
  const posts = items.filter(item => item.kind === 'post')
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0].texts, [FULL_TEXT, '进度更新：正在补跑回归测试。'])
  assert.ok(Array.isArray(posts[0].summaries))
  assert.equal(posts[0].summaries.length, posts[0].texts.length)
  assert.deepEqual(posts[0].summaries, [SHORT_SUMMARY, undefined])
  assert.equal('summaries' in posts[1], false, 'a stack without any summary omits summaries')
  assert.equal('summary' in posts[1], false)
  assert.deepEqual(posts[1].texts, ['未分层普通回复全文。'])
})
