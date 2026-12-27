// The way into Settings: one window (settings-intent.js) that always opens on its settings
// pages, with the input above them. `page` and `id` pick the page inside the window.
import { createElement as h, memo, useCallback, useMemo, useRef, useState } from 'react'
import { dshPages, settingsPageAvailable, SettingsPages } from './settings.js'
import { SettingsIntent } from './settings-intent.js'

const memoize = fn => (typeof memo === 'function' ? memo(fn) : fn)
const MemoSettingsPages = /* @__PURE__ */ memoize(SettingsPages)

// `guide` is an old name of the front page; `general` without a target is what a bare
// openSettings() meant before there was one.
export const isFrontPage = (page, id) => (page === undefined || page === null || page === 'overview' || page === 'guide') && !id

/** The Settings window. */
export function SettingsDialog({ page, id, roster, actions, useUpdate, leaving = false, dsh }) {
  // The hit the input sent the pages to; a new object each time, so the same one works twice.
  const [arrival, setArrival] = useState(null)
  const frameRef = useRef(null)
  const pagesRef = useRef(null)
  const open = useCallback((hit) => {
    setArrival(hit === null ? null : { ...hit })
  }, [])
  const close = useCallback(() => {
    pagesRef.current?.dismissTour()
    actions.closeSettings()
  }, [actions])
  const context = useMemo(() => ({
    roster, actions, dsh, extra: dshPages(dsh), hasSurface: typeof actions.setSurface === 'function', pageAvailable: settingsPageAvailable({ actions, dsh }),
  }), [roster, actions, dsh])
  return h(SettingsIntent, {
    context, useUpdate, leaving, frameRef, pagesRef, onOpen: open, onClose: close,
    pages: ({ covered, leave, deviceSaves }) => h(MemoSettingsPages, { deviceSaves, handleRef: pagesRef, frameRef, page, id, roster, actions, useUpdate, leaving, dsh, arrival, covered, onMove: leave, close }),
  })
}
