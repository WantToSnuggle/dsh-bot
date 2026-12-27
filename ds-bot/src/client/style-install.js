// Runtime stylesheet installer for DS Bot (separated from styles.js so callers
// that only install dynamic or lazy styles never pull SHELL_CSS / CONVERSATION_CSS
// into the desktop cold-start JavaScript bundle).
import { scaleCss } from './css-scale.js'

const PLUGIN_ID = 'ds-bot'

// The user's own stylesheet (appearance.js) stays after every DS Bot sheet, so a rule of
// theirs wins over one of ours with the same specificity, as "loaded last" promises.
let lastSheet = null
export const tailSheets = new Set()

export function syncTailOrder() {
  for (const sheet of tailSheets) {
    if (sheet.isConnected && sheet.parentNode === document.head) document.head.appendChild(sheet)
  }
  if (lastSheet?.isConnected && lastSheet.parentNode === document.head) document.head.appendChild(lastSheet)
}

// Corners and text sizes follow the appearance (css-scale.js); the theme and the
// appearance sheets hold no such sizes, and the user's own stylesheet is kept as written.
export function installStyles(text, tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  style.textContent = scaleCss(text)
  document.head.appendChild(style)
  syncTailOrder()
  return style
}

export function installLastStyles(tag) {
  const style = document.createElement('style')
  style.dataset.dshBot = tag
  style.dataset.plugin = PLUGIN_ID
  document.head.appendChild(style)
  lastSheet = style
  return style
}

// Shell chrome only exposes hashed CSS-module classes (`hem6sG_footArea`,
// `_bubble_12mhf_1`), so the overrides above match on name fragments. Substring
// attribute selectors bypass the style engine's class index, and ~20 of them made
// every style recalc about ten times slower. Rewrite each one into the exact class
// names defined by the loaded stylesheets; keep the substring form when none match.
const FRAGMENT_SELECTOR = /\[class\*="(_[\w-]+)"\]/g
const CLASS_TOKEN = /\.((?:\\.|[\w-])+)/g

function sheetClassNames(sheet) {
  const names = []
  const visit = (rules) => {
    for (const rule of rules) {
      if (rule.selectorText) for (const match of rule.selectorText.matchAll(CLASS_TOKEN)) names.push(match[1])
      if (rule.cssRules) visit(rule.cssRules)
    }
  }
  try { visit(sheet.cssRules) } catch { /* cross-origin sheet */ }
  return names
}

function compileFragmentSelectors(text, names) {
  const compiled = new Map()
  return text.replace(FRAGMENT_SELECTOR, (whole, fragment) => {
    if (!compiled.has(fragment)) {
      const exact = []
      for (const name of names) if (name.includes(fragment)) exact.push(`.${name}`)
      compiled.set(fragment, exact.length ? `:is(${exact.join(',')})` : whole)
    }
    return compiled.get(fragment)
  })
}

const compiledEntries = new Set()
// Reusable sheets (the Bot surface's mode-scoped styles) sleep instead of being
// detached: Chromium keeps their parsed CSSOM, so returning to Bot mode does not
// re-parse hundreds of KB of CSS. They stay inert with media="not all" until reused.
const sleepingStyles = new Map()
const sleepingPlainStyles = new Map()
const sheetCache = new WeakMap()
let headObserver = null
let headTimer = 0
let headLoadAttached = false
let previousSheetNames = null

function collectSheetNames() {
  const names = new Set()
  for (const sheet of document.styleSheets) {
    if (sheet.ownerNode?.dataset?.dshBot) continue
    let list = sheetCache.get(sheet)
    if (!list) { list = sheetClassNames(sheet); sheetCache.set(sheet, list) }
    for (const name of list) names.add(name)
  }
  return names
}

function sameSheetNames(a, b) {
  if (a.size !== b.size) return false
  for (const name of a) if (!b.has(name)) return false
  return true
}

function currentSheetNames() {
  const next = collectSheetNames()
  if (previousSheetNames !== null && sameSheetNames(previousSheetNames, next)) return previousSheetNames
  previousSheetNames = next
  return next
}

function flushCompiledStyles(onlyMissing = false) {
  let entries = 0
  for (const entry of compiledEntries) {
    if (entry.disposed) continue
    if (!entry.style.isConnected) document.head.appendChild(entry.style)
    if (!onlyMissing && entry.needsCompile) entries += 1
  }
  if (onlyMissing || entries === 0) return
  const names = currentSheetNames()
  for (const entry of compiledEntries) {
    if (entry.disposed || !entry.needsCompile || entry.sheetNames === names) continue
    const next = compileFragmentSelectors(entry.text, names)
    entry.sheetNames = names
    if (entry.style.textContent !== next) entry.style.textContent = next
  }
}

const scheduleCompiledFlush = () => {
  clearTimeout(headTimer)
  headTimer = setTimeout(() => flushCompiledStyles(false), 120)
}

const onStyleLinkLoad = (event) => {
  if (event.target instanceof HTMLLinkElement) scheduleCompiledFlush()
}

function syncHeadWatchers() {
  if (compiledEntries.size === 0) {
    headObserver?.disconnect()
    headObserver = null
    if (headLoadAttached) {
      document.removeEventListener('load', onStyleLinkLoad, true)
      headLoadAttached = false
    }
    clearTimeout(headTimer)
    return
  }
  if (headObserver === null) {
    const shell = node => node?.dataset?.dshBot === undefined
    headObserver = new MutationObserver((records) => {
      let missing = false
      let shellChanged = false
      for (const record of records) {
        for (const removed of record.removedNodes) {
          for (const entry of compiledEntries) {
            if (entry.style === removed) { missing = true; break }
          }
          if (shell(removed)) shellChanged = true
        }
        for (const added of record.addedNodes) {
          if (shell(added)) shellChanged = true
        }
      }
      if (missing) flushCompiledStyles(true)
      if (shellChanged && [...compiledEntries].some(entry => entry.needsCompile)) scheduleCompiledFlush()
    })
    headObserver.observe(document.head, { childList: true })
  }
  const anyCompile = [...compiledEntries].some(entry => entry.needsCompile)
  if (anyCompile && !headLoadAttached) {
    document.addEventListener('load', onStyleLinkLoad, true)
    headLoadAttached = true
  } else if (!anyCompile && headLoadAttached) {
    document.removeEventListener('load', onStyleLinkLoad, true)
    headLoadAttached = false
  }
}

function takeSleepingStyle(tag, text) {
  const list = sleepingStyles.get(tag)
  if (!list) return undefined
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].text !== text) continue
    const [entry] = list.splice(i, 1)
    if (list.length === 0) sleepingStyles.delete(tag)
    return entry
  }
  return undefined
}

function sleepStyle(entry) {
  entry.style.media = 'not all'
  const list = sleepingStyles.get(entry.tag) ?? []
  list.push(entry)
  sleepingStyles.set(entry.tag, list)
}

function installReusablePlainStyles(tag, last) {
  let style = sleepingPlainStyles.get(tag)
  if (style) {
    sleepingPlainStyles.delete(tag)
    style.media = ''
    if (!style.isConnected) document.head.appendChild(style)
  } else {
    style = last ? installLastStyles(tag) : installStyles('', tag)
  }
  if (last) lastSheet = style
  let disposed = false
  return {
    style,
    dispose: () => {
      if (disposed) return
      disposed = true
      style.media = 'not all'
      sleepingPlainStyles.set(tag, style)
    },
  }
}

// Theme/appearance/user sheets are rewritten by render(); keeping their parsed
// nodes asleep in place preserves their exact cascade position across mode switches.
export function installReusableStyles(tag) { return installReusablePlainStyles(tag, false) }
export function installReusableLastStyles(tag) { return installReusablePlainStyles(tag, true) }

// Plugin teardown drops every sleeping sheet so a disposed/reloaded module leaves nothing behind.
export function releaseReusableStyles() {
  for (const list of sleepingStyles.values()) for (const entry of list) entry.style.remove()
  sleepingStyles.clear()
  for (const style of sleepingPlainStyles.values()) style.remove()
  sleepingPlainStyles.clear()
}

export function installCompiledStyles(source, tag, reuse = false) {
  const text = scaleCss(source)
  const needsCompile = /\[class\*="_[\w-]+"\]/.test(text)
  let entry = reuse ? takeSleepingStyle(tag, text) : undefined
  if (entry) {
    entry.disposed = false
    entry.style.media = ''
    if (!entry.style.isConnected) document.head.appendChild(entry.style)
  } else {
    const style = installStyles(needsCompile ? '' : text, tag)
    entry = { style, tag, text, needsCompile, disposed: false, sheetNames: null }
  }
  compiledEntries.add(entry)
  if (needsCompile) {
    entry.sheetNames = currentSheetNames()
    const next = compileFragmentSelectors(text, entry.sheetNames)
    if (entry.style.textContent !== next) entry.style.textContent = next
  }
  syncHeadWatchers()
  let released = false
  return () => {
    if (released) return
    released = true
    entry.disposed = true
    compiledEntries.delete(entry)
    syncHeadWatchers()
    if (reuse) sleepStyle(entry)
    else entry.style.remove()
  }
}
