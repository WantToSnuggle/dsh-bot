// Layered group replies: a Bot answers with a short conclusion-first summary for the user and
// keeps the complete details for other members, history and search. The host parses the markers
// into a `summary` field beside the clean full `text`; clients show the summary until expanded.

const SUMMARY_OPEN = /^<summary>/i
const SUMMARY_CLOSE = /<\/summary>/i
const DETAIL_OPEN = /^\s*<detail>/i
const DETAIL_CLOSE = /<\/detail>/gi

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function findClosingBackticks(line, from, len) {
  for (let i = from; i < line.length;) {
    if (line[i] !== '`') { i += 1; continue }
    let run = 1
    while (line[i + run] === '`') run += 1
    if (run === len) return i
    i += run
  }
  return -1
}

// Replace inline code spans with spaces without moving any character, so tags inside code are
// ignored while text offsets stay usable.
function maskInlineCode(line) {
  if (!line.includes('`')) return line
  const chars = line.split('')
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') { i += 1; continue }
    let run = 1
    while (line[i + run] === '`') run += 1
    const close = findClosingBackticks(line, i + run, run)
    if (close === -1) { i += run; continue }
    for (let j = i; j < close + run; j += 1) chars[j] = ' '
    i = close + run
  }
  return chars.join('')
}

// The last closing tag outside fenced code, blockquotes and inline code ends the detail.
function lastDetailClose(body) {
  let last = -1
  let fence = null
  let offset = 0
  for (const line of body.split('\n')) {
    const trimmed = line.trimStart()
    if (fence !== null) {
      const close = new RegExp(`^(${fence.char}{${fence.len},})(.*)$`).exec(trimmed)
      const tail = close === null ? null : close[2].trim()
      if (tail === '' || (tail !== null && /^<\/detail>/i.test(tail))) {
        fence = null
        if (tail !== '') {
          const restStart = line.length - trimmed.length + close[1].length
          const masked = maskInlineCode(line.slice(restStart))
          DETAIL_CLOSE.lastIndex = 0
          for (let match = DETAIL_CLOSE.exec(masked); match !== null; match = DETAIL_CLOSE.exec(masked)) {
            last = offset + restStart + match.index
          }
        }
      }
    } else if (/^\s{0,3}>/.test(line)) {
      // Quoted material is context, never a live closing tag.
    } else {
      const open = /^(`{3,}|~{3,})/.exec(trimmed)
      if (open !== null) {
        fence = { char: open[1][0], len: open[1].length }
      } else {
        const masked = maskInlineCode(line)
        DETAIL_CLOSE.lastIndex = 0
        for (let match = DETAIL_CLOSE.exec(masked); match !== null; match = DETAIL_CLOSE.exec(masked)) {
          last = offset + match.index
        }
      }
    }
    offset += line.length + 1
  }
  return last
}

// Parses `<summary>…</summary>` followed by `<detail>…</detail>` at the very start of a reply.
// `lead` (e.g. `@Writer` on a delegated goal) is accepted in front of the tags and kept in the
// summary and full text, because callInGroup prefixes it and the reader needs to see who it is for.
// Returns null for anything else so ordinary text (and old messages) stays untouched.
export function splitLayeredReply(raw, { lead = '' } = {}) {
  if (typeof raw !== 'string' || raw === '') return null
  let text = raw.replace(/\r\n?/g, '\n').trim()
  if (lead !== '') text = text.replace(new RegExp(`^${escapeRegExp(lead)}(?=\\s|$)`), '').trimStart()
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
  // A code sample quoting `</detail>` never cuts the reply short. Text after the closing tag is
  // still kept, and a reply cut off mid-stream keeps what is there.
  const end = lastDetailClose(body)
  const detail = (end === -1 ? body : `${body.slice(0, end)}${body.slice(end + 9)}`).trim()
  if (detail === '') return null
  const hasLead = lead !== '' && new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(lead)}(?![\\p{L}\\p{N}_])`, 'u').test(summary)
  const outSummary = lead !== '' && !hasLead ? `${lead} ${summary}` : summary
  return { summary: outSummary, detail, text: `${outSummary}\n\n${detail}` }
}

// Replies that ask something of the user stay plain: they are the user's to act on.
const BLOCKER_LEAD = /^[\s>*#-]*(?:❌|⚠|🚫|⛔|🛑|(?:[A-Za-z\u4e00-\u9fff-]{1,12}[\s:：]*)?(?:failed\b(?!-)|failure\b(?!-)|error\b(?!-)|blocked\b(?!-)|blocker\b(?!-)|stuck\b(?!-)|cannot\b(?!-)|can't\b(?!-)|unable\b(?!-)|失败|报错|出错|错误|阻塞|卡住|无法|未能))/i
const BLOCKER_EMOJI = /^[\s>*#-]*(?:❌|⚠|🚫|⛔|🛑)/
const DETAIL_BLOCKER_LEAD = /^[\s>*#-]*(?:@[^\s@]{1,40}[\s:：]+)*(?:❌|⚠|🚫|⛔|🛑|(?:[A-Za-z0-9_.\u4e00-\u9fff-]{1,12}[\s:：]*){0,3}(?:失败|报错|出错|错误|异常|阻塞|卡死|卡住|崩溃|超时)(?=$|[\s:：,，.。;；!！?？—–-]|了|在|于|到|未|仍|尚|待|因|原|导|率|退|后|中|发生|出现|存在|需)|(?:[A-Za-z0-9_.\u4e00-\u9fff-]{1,12}[\s:：]*){0,3}(?:未|尚未|没有)(?:通过|成功|恢复|解决|消除|解除)|(?:[A-Za-z0-9_.\u4e00-\u9fff-]{1,12}[\s:：]*){0,3}(?:无法|未能|不能)(?=$|[\s,，.。;；:：!！?？]|继续|启动|连接|访问|完成|处理|执行|运行|打开|读取|写入|保存|部署|构建|安装|登录|提交|获取|加载|解析|确认|保证|通过|编译|发布|回滚|恢复|找到|定位|使用|工作|进行|生效|满足|跳过|推进|验证|修复)|(?:[A-Za-z0-9_.-]{1,12}[\s:：]+){0,3}(?:failed|blocked|blocker|stuck|unable|cannot|can't|crashed|crashes|crashing)\b(?!-)|(?:[A-Za-z0-9_.-]{1,12}[\s:：]+){0,3}(?:uncaught|unhandled)\s+(?:exceptions?|errors?|rejections?|crashes?)\b(?!-)|(?:[A-Za-z0-9_.-]{1,12}[\s:：]+){0,3}\d+\s+(?:failed|failures?|errors?|exceptions?)\b|(?:error|errors?|failure|failures?|exception|exceptions?|blocker)\s*(?:[:：–—]|-\s))/i
const NO_FAILURE = /(?:\b(?:0|zero|no)\b\s*(?:failed|failures?|errors?|exceptions?|blocked|crashes?|crash(?:ed)?)|\b(?:no|zero)\s+(?:tests?|checks?|cases?|jobs?|steps?|items?|errors?|exceptions?|failures?|crashes?)\s+(?:failed|failures?|errors?|exceptions?|crashes?)\b|(?:failed|failures?|errors?|exceptions?)\b\s*[:：=]?\s*(?:0|none|n\/a)\b|(?:error|errors?|failure|failures?|exception|exceptions?)\s*[:：=]\s*(?:none|n\/a)\b|\bcannot\s+(?:be\s+)?reproduce(?:d)?\b|\bcan't\s+(?:be\s+)?reproduce(?:d)?\b|\bnot\s+(?:reproducible|reproduced)\b|(?:0|零|无|没有|未发现|未见)\s*(?:个|项|条)?\s*(?:失败|报错|出错|错误|异常|阻塞|卡住|卡死|崩溃|超时)|没有[^。\n]{0,8}(?:失败|报错|出错|错误|异常|阻塞|卡住|卡死|崩溃|超时)|(?:失败|报错|出错|错误|异常|阻塞|卡住|卡死|崩溃|超时)\s*(?:项|数|数量)?\s*[:：=]?\s*(?:0|无|没有|零|none|n\/a)(?=$|[\s，,。；;!！]))/i
const RESOLVED_RECAP = /已(?:经)?(?:修复|解决|恢复|处理|修正|改为|改用|替换|迁移|通过|补充|定位|排查|绕开|规避)|修复了|解决了|现已(?:修复|解决|恢复|正常|通过)|\b(?:fixed|resolved|repaired|addressed|now (?:passes|works|succeeds)|no longer (?:fails|errors|blocks))\b/i
const RESOLVED_FOLLOWUP = /(?:修复|解决|处理|重试|之后|随后|最终|后来|再)(?:后|时)?[^，。；;\n]{0,10}(?:通过|成功|正常|恢复)/g
const RESOLVED_NEGATION = /未|不|没|无法|并非/
const resolvedRecap = (line) => {
  if (RESOLVED_RECAP.test(line)) return true
  for (const match of line.matchAll(RESOLVED_FOLLOWUP)) {
    if (!RESOLVED_NEGATION.test(match[0])) return true
  }
  return false
}
const HISTORICAL_LEAD = /^(?:之前|此前|以前|曾经|旧版(?:本)?|历史|上次|原来|原先|原本|previously\b|earlier\b|historically\b|last time\b|old version\b)/i
const CURRENT_CONTRAST = /(?:但|但是|不过|可是|然而|仍然?|依然|依旧)|(?:^|[\s，,。；;])(?:也|还)\s*(?:无法|失败|报错|出错|错误|阻塞|卡住|不能|未能)|(?:现在|目前|当前|如今)[^。；;\n]{0,10}(?:无法|失败|报错|出错|错误|阻塞|卡住|不能|未能|仍)|\b(?:but|however|still)\b/i
const HYPOTHETICAL_LEAD = /^(?:如果|若|假如|假使|一旦|当(?=[^，。\n]{1,15}时(?:候)?[，,])|when\b|if\b)/i
const CLAUSE_SPLIT = /[，,；;。！!]+/
const CONJUNCTION_LEAD = /^[\s>*#-]*(?:但|但是|不过|可是|然而)\s*[,，]?\s*/i
const ASKS_USER = /(?:需要|请|待|等待|等)\s*(?:你|您)|(?:需要|需|待|等待)\s*(?:用户|你|您)\s*(?:处理|介入|操作|协助|决定|确认|选择|回复|提供|批准|授权|查看|注意|参与|跟进)|需要(?:审批|确认|决策|决定|选择|回复|提供|补充|协助)|等待?审批|待审批|审批中|待(?:用户|你|您)|请(?:确认|决定|选择|回复|提供|补充|批准|授权)|on your side|needs? (?:the )?(?:user|your|approval|decision|confirmation|input|action|review)|waiting for (?:you|the user|your)|awaiting (?:your|user)|please (?:confirm|decide|choose|reply|provide|approve)|your (?:approval|decision|confirmation|input|action)/i
const QUESTION_TAIL = /[?？]\s*$/
const QUESTION_CUE = /\b(?:you|your|which|whether|should i|shall i|do you|would you|could you|can you|okay|ok|proceed|continue|confirm|decide|choose|select)\b|请问|请选|是否|要不要|能否|可否|可以吗|好吗|行吗|选哪|选.+还是|怎么(?:选|处理|办)|如何(?:处理|选择)|你(?:选|要|想|希望|决定|确认|同意|看|觉得)|您(?:选|要|想|希望|决定|确认|同意|看|觉得)|(?:吗|么)\s*[?？]?\s*$/i
const ADDRESSES_USER = /(?:^|[\s(（[【，,、：:；;])@(?:用户|用户方|你|您|user|you|everyone|all|所有人|全体成员|全体)(?=$|[\s,，.。:：;；!！?？)）\]】])/i
const ASKS_USER_SCAN = new RegExp(ASKS_USER.source, 'gi')
const NEGATED_NEED = /无需|不需要|不需|无须/g
const withoutNegatedNeed = text => text.replace(NEGATED_NEED, match => ' '.repeat(match.length))
const ENUM_TAIL = /^[^，,。；;：:！!？?\n、]{0,24}、/
// Prose that talks about a request phrase ("misjudged as needing user action") is not the
// request itself. Only skip the descriptive lead immediately in front of the matched phrase.
const DESCRIPTIVE_ASKS_USER_LEAD = /(?:误判成|误判为|当成|当作|视为|识别成|识别为|算成|写成|描述成|称为|叫做|例如|比如)$/
const QUOTED_SPAN = /“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"/g
const maskQuotes = text => (
  text.includes('“') || text.includes('‘') || text.includes('「') || text.includes('『') || text.includes('"')
    ? text.replace(QUOTED_SPAN, match => ' '.repeat(match.length))
    : text
)
const asksUser = (text) => {
  const masked = withoutNegatedNeed(text)
  for (const match of masked.matchAll(ASKS_USER_SCAN)) {
    const before = masked.slice(0, match.index).trimEnd()
    const after = masked.slice(match.index + match[0].length)
    // Items enclosed by 、 ("提问、需用户处理、空白摘要") are labels, even when the match is only
    // the item's opening words (e.g. "等你" inside "等你回复"); real requests lack that enclosure.
    if (before.endsWith('、') && ENUM_TAIL.test(after)) continue
    if (DESCRIPTIVE_ASKS_USER_LEAD.test(before)) continue
    return true
  }
  return false
}

export const addressedToUser = text => typeof text === 'string' && ADDRESSES_USER.test(text)

// Scan detail lines outside code and quotes for live blockers or questions aimed at the user.
// A past failure that was already fixed (or reported as 0 failed) is normal evidence and collapses.
const HISTORICAL_PHRASE = /(?:修复前|旧实现|旧版(?:本)?|旧代码|旧行为|旧逻辑)/i
function textNeedsUserAttention(text) {
  if (typeof text !== 'string') return false
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let fence = null
  for (const raw of lines) {
    if (fence !== null) {
      if (new RegExp(`^${fence.char}{${fence.len},}\\s*$`).test(raw.trimStart())) fence = null
      continue
    }
    if (/^\s{0,3}>/.test(raw)) continue
    const open = /^(`{3,}|~{3,})/.exec(raw.trimStart())
    if (open !== null) {
      fence = { char: open[1][0], len: open[1].length }
      continue
    }
    const line = maskQuotes(maskInlineCode(raw)).trim()
    if (line === '') continue
    if (asksUser(line)) return true
    if (QUESTION_TAIL.test(line) && QUESTION_CUE.test(line)) return true
    if (BLOCKER_EMOJI.test(line)) return true
    if ((resolvedRecap(line) || HISTORICAL_LEAD.test(line)) && !CURRENT_CONTRAST.test(line)) continue
    for (const part of line.split(CLAUSE_SPLIT)) {
      const clause = part.replace(CONJUNCTION_LEAD, '').trim()
      if (clause === '' || NO_FAILURE.test(clause) || !DETAIL_BLOCKER_LEAD.test(clause)) continue
      if (HYPOTHETICAL_LEAD.test(clause)) continue
      if (HISTORICAL_PHRASE.test(clause) && !CURRENT_CONTRAST.test(clause)) continue
      return true
    }
  }
  return false
}

export const needsUserAttention = summary => (
  typeof summary === 'string' && (
    BLOCKER_LEAD.test(summary)
    || asksUser(summary)
    || /[?？]\s*$/.test(summary)
    || textNeedsUserAttention(summary)
  )
)

// Whether a layered reply may collapse to its summary. Approvals, questions, blockers, files,
// and replies addressed to the user keep the whole text visible.
export function summaryAllowed({ summary, text, hasFiles = false, mentions = false }) {
  if (typeof summary !== 'string' || summary.trim() === '') return false
  if (hasFiles || mentions) return false
  if (addressedToUser(text)) return false
  if (needsUserAttention(summary) || textNeedsUserAttention(text)) return false
  return true
}

export const FALLBACK_SUMMARY_MIN_CHARS = 800
export const FALLBACK_SUMMARY_MIN_LINES = 10
export const FALLBACK_SUMMARY_MAX_CHARS = 240
export const FALLBACK_SUMMARY_MAX_LINES = 3

const mentionIn = (text, lead) => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegExp(lead)}(?![\\p{L}\\p{N}_])`, 'u').test(text)
const splitsSurrogate = (s, pos) => {
  const a = s.charCodeAt(pos - 1)
  const b = s.charCodeAt(pos)
  return a >= 0xD800 && a <= 0xDBFF && b >= 0xDC00 && b <= 0xDFFF
}

// Host fallback summary for an untagged long group reply. The candidate is verbatim opening
// text (1-3 non-empty lines, at most 240 code points), never rewriting the full text; callers
// still gate it through `summaryAllowed` and keep exceptions expanded.
export function fallbackReplySummary(raw, { lead = '' } = {}) {
  if (typeof raw !== 'string' || raw === '') return undefined
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  const lines = normalized.split('\n')
  const nonEmptyLines = lines.filter(line => line.trim() !== '').length
  if (normalized.length <= FALLBACK_SUMMARY_MIN_CHARS && nonEmptyLines <= FALLBACK_SUMMARY_MIN_LINES) return undefined
  const picked = []
  for (const line of lines) {
    if (line.trim() === '') continue
    // Never pull an opening code fence into a summary where it would sit unclosed.
    if (/^(`{3,}|~{3,})/.test(line.trimStart())) break
    picked.push(line.trim())
    if (picked.length >= FALLBACK_SUMMARY_MAX_LINES) break
  }
  if (picked.length === 0) return undefined
  const fullCandidate = picked.join('\n')
  let candidate = fullCandidate
  const maxUtf16 = (() => {
    let units = 0
    let n = 0
    for (const ch of candidate) {
      if (n >= FALLBACK_SUMMARY_MAX_CHARS) break
      units += ch.length
      n += 1
    }
    return units
  })()
  if (Array.from(candidate).length > FALLBACK_SUMMARY_MAX_CHARS) {
    const masked = maskInlineCode(candidate)
    const minCut = Math.min(80, maxUtf16)
    const outsideCode = pos => pos > 0 && pos <= candidate.length && !splitsSurrogate(candidate, pos) && masked[pos - 1] === candidate[pos - 1]
    let cut = -1
    for (let pos = maxUtf16; pos >= minCut && cut === -1; pos -= 1) {
      if (outsideCode(pos) && /[。！!；;]/.test(candidate[pos - 1])) cut = pos
    }
    for (let pos = maxUtf16; pos >= minCut && cut === -1; pos -= 1) {
      if (outsideCode(pos) && /\s/.test(candidate[pos - 1])) cut = pos
    }
    if (cut === -1) {
      cut = maxUtf16
      while (cut > minCut && splitsSurrogate(candidate, cut)) cut -= 1
    }
    // Never leave half an @mention at the end of the summary.
    const mentions = /@[^\s@，。；：！？、,.;:!?]+/gu
    for (const match of fullCandidate.matchAll(mentions)) {
      if (match.index < cut && match.index + match[0].length > cut) {
        cut = match.index
        break
      }
    }
    candidate = fullCandidate.slice(0, cut).trimEnd()
  }
  if (candidate === '') return undefined
  if (lead !== '' && !mentionIn(candidate, lead)) candidate = `${lead} ${candidate}`
  return candidate
}

// Whether an untagged reply is long and otherwise layerable (so it should be rewritten with tags
// before publishing). Uses summaryAllowed for exemptions: @user/@all, questions, blockers/failures,
// and files stay plain full text and are never bounced. Explicit tags and short text never bounce.
export function needsLayeredReplyFormat(text, { hasFiles = false, mentions = false, lead = '' } = {}) {
  if (typeof text !== 'string' || hasFiles || mentions) return false
  if (splitLayeredReply(text, lead === '' ? undefined : { lead }) !== null) return false
  const candidate = fallbackReplySummary(text, { lead })
  if (candidate === undefined) return false
  return summaryAllowed({ summary: candidate, text, hasFiles, mentions })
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
