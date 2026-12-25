import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chromium } from 'playwright-core'

// The style sheet installed by the built client is what the chat actually runs.
const bundle = readFileSync(new URL('../../client.js', import.meta.url), 'utf8')
const anchor = bundle.indexOf('.bt-uhost{')
assert.ok(anchor > 0, 'the built client carries the user message style sheet')
const open = bundle.lastIndexOf('`', anchor)
const close = bundle.indexOf('`', anchor)
assert.ok(open >= 0 && close > anchor, 'the user message style sheet is one string')
const userMessageCss = bundle.slice(open + 1, close)

// DSH 0.3 draws a leading Markdown blockquote as a one-line QuotePreview: an
// inline-flex quote capped at min(80%, 300px) around a nowrap, ellipsized source.
// The host user column and bubble only cap themselves with max-width: 100%.
const hostCss = `
  body { margin: 20px; width: 640px; font-family: sans-serif; }
  .host-row { width: 680px; --bt-msg-w: 0.8; --bt-user: #fcfcfc; --bt-user-ink: #141414; --bt-ink-3: #777; --bt-content-fs: 14px; }
  .host-user-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; min-width: 0; max-width: 100%; }
  .host-bubble { max-width: 100%; padding: 7px 12px; border-radius: 12px; background: var(--bt-user); color: var(--bt-user-ink); font-size: 14px; line-height: 22px; white-space: pre-wrap; word-break: break-word; }
  .host-quote { display: inline-flex; align-items: baseline; gap: 4px; box-sizing: border-box; max-width: min(80%, 300px); margin: 0; padding: 0; vertical-align: baseline; line-height: 20px; }
  .host-marker { flex: none; width: 16px; height: 16px; }
  .host-source { min-width: 0; padding: 0; border: none; background: none; color: inherit; font: inherit; line-height: inherit; text-align: left; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bt-fold { font-size: 12px; line-height: 16px; }
`
const quote = `已定位并修复模式切换的主要卡顿：${'模式切换样式复用'.repeat(40)}`
const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>${hostCss}\n${userMessageCss}</style></head>
  <body><div class="host-row"><div class="bt-umsg"><div class="bt-ustack"><div class="bt-uhost" data-folded="">
    <div class="bt-fold-body"><div class="host-user-stack"><div class="host-bubble"><span class="host-quote">
      <span class="host-marker"></span><span class="host-source">${quote}</span>
    </span></div></div></div>
    <span class="bt-fold">显示全部 · 4,267 字</span>
  </div></div></div></div></body></html>`

async function launchBrowser() {
  const options = { headless: true, ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}) }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('a long folded user message with a host quote stays inside the message width', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the user quote layout check')
      return
    }
    throw error
  }
  try {
    const tab = await browser.newPage({ viewport: { width: 1280, height: 820 } })
    await tab.setContent(page)
    const metrics = await tab.evaluate(() => {
      const box = (selector) => {
        const rect = document.querySelector(selector).getBoundingClientRect()
        return { left: rect.left, right: rect.right, width: rect.width, height: rect.height }
      }
      const source = document.querySelector('.host-source')
      return {
        stack: box('.bt-ustack'),
        foldBody: box('.bt-fold-body'),
        bubble: box('.host-bubble'),
        quote: box('.host-quote'),
        sourceClientWidth: source.clientWidth,
        sourceScrollWidth: source.scrollWidth,
        textOverflow: getComputedStyle(source).textOverflow,
      }
    })
    // A flex item in the host column takes its max-content width unless the fold
    // body is capped. The quote's nowrap source then puts the bubble far to the
    // left, leaving an empty white/gradient bar with "Show all" beneath it.
    assert.ok(metrics.foldBody.width <= metrics.stack.width + 1,
      `fold body ${metrics.foldBody.width.toFixed(1)}px must not exceed the message column ${metrics.stack.width.toFixed(1)}px`)
    assert.ok(metrics.foldBody.left >= metrics.stack.left - 1,
      `fold body left ${metrics.foldBody.left.toFixed(1)}px must stay inside the column at ${metrics.stack.left.toFixed(1)}px`)
    assert.ok(metrics.quote.left >= metrics.stack.left - 40,
      `quote preview left ${metrics.quote.left.toFixed(1)}px must remain visible beside the column at ${metrics.stack.left.toFixed(1)}px`)
    assert.ok(metrics.quote.right <= metrics.stack.right + 1,
      `quote preview right ${metrics.quote.right.toFixed(1)}px must stay inside the column ${metrics.stack.right.toFixed(1)}px`)
    assert.equal(metrics.textOverflow, 'ellipsis')
    assert.ok(metrics.sourceScrollWidth > metrics.sourceClientWidth, 'the quote source still shortens to one ellipsized line')
    assert.ok(metrics.bubble.height >= 36 && metrics.bubble.height <= 44,
      `the quote bubble keeps one padded line, got ${metrics.bubble.height.toFixed(1)}px`)
  } finally {
    await browser.close()
  }
})