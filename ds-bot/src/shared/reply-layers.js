// Layered group replies: a Bot answers with a short conclusion-first summary for the user and
// keeps the complete details for other members, history and search. The host parses the markers
// into a `summary` field beside the clean full `text`; clients show the summary until expanded.

const SUMMARY_OPEN = /^<summary>/i
const SUMMARY_CLOSE = /<\/summary>/i
const DETAIL_OPEN = /^\s*<detail>/i
const DETAIL_CLOSE = /<\/detail>/gi

// Parses `<summary>…</summary>` followed by `<detail>…</detail>` at the very start of a reply.
// Returns null for anything else so ordinary text (and old messages) stays untouched.
export function splitLayeredReply(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  const text = raw.replace(/\r\n?/g, '\n').trim()
  if (!SUMMARY_OPEN.test(text)) return null
  const open = text.indexOf('>') + 1
  const closeMatch = SUMMARY_CLOSE.exec(text.slice(open))
  if (closeMatch === null) return null
  const close = open + closeMatch.index
  const summary = text.slice(open, close).trim()
  if (summary === '') return null
  const rest = text.slice(close + closeMatch[0].length)
  const detailOpen = DETAIL_OPEN.exec(rest)
  if (detailOpen === null) return null
  const body = rest.slice(detailOpen[0].length)
  // The last closing tag ends the detail, so a code sample quoting `</detail>` never cuts the
  // reply short. Text after it is still kept, and a reply cut off mid-stream keeps what is there.
  let end = body.length
  for (let match = DETAIL_CLOSE.exec(body); match !== null; match = DETAIL_CLOSE.exec(body)) {
    end = match.index
  }
  DETAIL_CLOSE.lastIndex = 0
  const closed = end !== body.length
  const detail = `${body.slice(0, end)}${closed ? body.slice(end).replace(/^<\/detail>/i, '') : ''}`.trim()
  if (detail === '') return null
  return { summary, detail, text: `${summary}\n\n${detail}` }
}

// Replies that ask something of the user stay plain: they are the user's to act on.
const BLOCKER_LEAD = /^[\s>*#-]*(?:❌|⚠|🚫|⛔|🛑|(?:[A-Za-z\u4e00-\u9fff-]{1,12}[\s:：]*)?(?:failed\b|failure\b|error\b|blocked\b|blocker\b|stuck\b|cannot\b|can't\b|unable\b|失败|报错|出错|错误|阻塞|卡住|无法|未能))/i
const ASKS_USER = /(?:需要|请|待|等待|等)\s*(?:你|您)|需要(?:审批|确认|决策|决定|选择|回复|提供|补充|协助)|等待?审批|待审批|审批中|待(?:你|您)|请(?:确认|决定|选择|回复|提供|补充|批准|授权)|on your side|needs? (?:your|user|approval|decision|confirmation|input|action|review)|waiting for (?:you|the user|your)|awaiting (?:your|user)|please (?:confirm|decide|choose|reply|provide|approve)|your (?:approval|decision|confirmation|input|action)/i
const ADDRESSES_USER = /(?:^|[\s(（[【])@(?:用户|用户方|你|您|user|you|everyone|all|所有人|全体成员|全体)(?=$|[\s,，.。:：;；!！?？)）\]】])/i

export const needsUserAttention = summary => (
  typeof summary === 'string' && (BLOCKER_LEAD.test(summary) || ASKS_USER.test(summary) || /[?？]\s*$/.test(summary))
)

export const addressedToUser = text => typeof text === 'string' && ADDRESSES_USER.test(text)

// Whether a layered reply may collapse to its summary. Approvals, questions, blockers, files,
// and replies that @mention somebody keep the whole text visible.
export function summaryAllowed({ summary, text, hasFiles = false, mentions = false }) {
  if (typeof summary !== 'string' || summary.trim() === '') return false
  if (hasFiles || mentions) return false
  if (addressedToUser(text)) return false
  if (needsUserAttention(summary)) return false
  return true
}

// Splits a reply and decides whether its summary is shown by default.
export function layerBotReply(raw, { keepFull = false, hasFiles = false, mentions = false } = {}) {
  const split = splitLayeredReply(raw)
  if (split === null) return { text: raw }
  if (keepFull || !summaryAllowed({ summary: split.summary, text: split.text, hasFiles, mentions })) {
    return { text: split.text }
  }
  return { text: split.text, summary: split.summary }
}