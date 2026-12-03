import React, { useState, useEffect, useRef } from 'react'
import { usePoll } from '../lib/usePoll'
import { api } from '../lib/api'
import { toast } from '../lib/notify'
import { normFeed, articleLink } from '../lib/articleLink'

// RSSWidget features:
//  - one tab per site (feed), with an editable tab/site name
//  - filter "groups": each group has a title + a set of words; an item matches
//    the group if its title contains ANY of the words. The group's title is the
//    section header (so several words can live under one custom title).
//  - configurable length; the body scrolls within the fixed widget height
//  - per-item "Ignore" removes it permanently (stored in state.ignored) after
//    a 3-min undo grace period that survives reloads (state.pendingRemovals)
//  - per-item "Save" moves it into the Saved tab (a "transform" of a live item
//    into a saved one — same site + filter sections, just persisted)
//  - notifications (toast + native) for newly-arrived items
//  - read items dim and stop "shining" (stored in state.read)
//  - Saved items render flat (not highlighted) and are themselves tabbed by site
//    and grouped into the same filter sections.
//  - select mode (☑ in the tab bar): tick several rows — or a whole section, or
//    everything shown; shift-click ticks a whole run of rows — and mark them
//    read / save / ignore / remove in one go
//  - the Saved tab has a search box (matches title or site)
//
// Feeds/filters are added/removed via buttons in the settings panel.

const timeAgo = (iso) => {
  if (!iso) return ''
  const diff = (Date.now() - new Date(iso).getTime()) / 1000
  if (diff < 3600) return `${Math.max(1, Math.round(diff / 60))}m`
  if (diff < 86400) return `${Math.round(diff / 3600)}h`
  return `${Math.round(diff / 86400)}d`
}

const shortUrl = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return u } }
const splitWords = (v) => v.split(',').map((w) => w.trim()).filter(Boolean)

// --- Backward-compatible normalizers -------------------------------------
// Older configs stored feeds as plain URL strings and filters as plain words.
// Normalize both to the richer shape the UI now uses so old saved configs keep
// working; the next save rewrites them in the new form.
const normFilter = (f) =>
  typeof f === 'string' ? { title: f, words: [f] } : { title: f.title || '', words: f.words || [] }

export default function RSSWidget({ widget, onChange }) {
  const s = widget.settings
  const st = widget.state || { read: [], ignored: [], seen: [] }
  const feeds = (s.feeds || []).map(normFeed)
  const filters = (s.filters || []).map(normFilter)

  // Smart (LLM) filtering (3e): the display names of the filter groups, and a
  // signature so the cached classifications can be dropped when the groups change.
  const smartFilter = !!s.smartFilter
  const groupNames = filters.map((f) => f.title || (f.words[0] || 'Filter'))
  // The leading version tag lets a classifier change (e.g. the id-alignment fix)
  // invalidate any cached results computed by the old logic.
  const llmSig = 'v2|' + groupNames.join('|')
  const classifyingRef = useRef(false)
  const probedRef = useRef(false) // whether we've checked the LLM connection this session
  const [llmError, setLlmError] = useState('') // last smart-filter failure, if any

  const [showSettings, setShowSettings] = useState(feeds.length === 0)
  const [collapsed, setCollapsed] = useState(() => new Set()) // collapsed section names
  // Active top tab: a feed url, or 'saved'. Default to the first site.
  const [tab, setTab] = useState(() => feeds[0]?.url || 'saved')
  // Active site sub-tab within Saved: 'all' or a saved site key.
  const [savedSite, setSavedSite] = useState('all')
  // Select mode: rows turn into tickable entries and a bar of group actions
  // replaces the per-row buttons. `selected` holds the ticked guids; it only
  // lives in memory and is emptied whenever the view (tab / sub-tab) changes,
  // so a group action can never touch rows that are not on screen.
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState(() => new Set())
  // Row of the last plain click — the fixed end of a shift-click range.
  const anchorRef = useRef(null)
  // Search text for the Saved tab (memory only).
  const [savedQuery, setSavedQuery] = useState('')
  useEffect(() => { setSelected(new Set()); anchorRef.current = null }, [tab, savedSite, savedQuery])
  // Items in their "grace period" after the user clicked remove/ignore (3c).
  // They stay in the list, shown as an undoable "removing…" row, and are only
  // really dropped when the grace period expires. The pending entries live in
  // widget.state (guid -> {kind, at}) — NOT in component memory — so a page
  // refresh or closing the dashboard keeps the removal in effect: on reload the
  // row comes back struck-through with Undo, and finalizes 3 min after the
  // original click (immediately, if that moment already passed).
  const pendingMap = st.pendingRemovals || {} // guid -> { kind: 'ignore'|'unsave', at: ms }
  const removeTimers = useRef(new Map()) // guid -> timeout id
  // Always-fresh refs so a timer that fires minutes later writes against the
  // latest widget/onChange (never a stale snapshot that could clobber other edits).
  const widgetRef = useRef(widget); widgetRef.current = widget
  const onChangeRef = useRef(onChange); onChangeRef.current = onChange
  const RESERVE_MS = 3 * 60 * 1000 // keep a removed item recoverable for 3 min

  // Clear any outstanding grace timers if the widget unmounts. The pending
  // entries stay in widget.state, so they are picked up again on the next mount.
  useEffect(() => () => {
    for (const t of removeTimers.current.values()) clearTimeout(t)
  }, [])

  const toggleCat = (name) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      next.has(name) ? next.delete(name) : next.add(name)
      return next
    })

  // Fetch every configured feed in parallel; tag each item with its feed url so
  // we can group items back into per-site tabs (source titles can collide/be
  // empty, the url is the stable key).
  const { data, error, loading } = usePoll(
    async () => {
      const lists = await Promise.all(
        feeds.map(async (f) => {
          const items = await api.rss(f.url).catch(() => []) // one bad feed won't kill the rest
          return items.map((it) => ({ ...it, feedUrl: f.url }))
        }),
      )
      const merged = lists.flat()
      merged.sort((a, b) => (b.published || '').localeCompare(a.published || ''))
      return merged
    },
    5 * 60 * 1000, // refresh every 5 min
    [feeds.map((f) => f.url).join('|')],
  )

  const patch = (p) => onChange({ ...widget, ...p })
  const setSettings = (p) => patch({ settings: { ...s, ...p } })
  const markRead = (guid) => {
    if (st.read.includes(guid)) return
    patch({ state: { ...st, read: [...st.read, guid].slice(-1000) } })
  }
  // Group version of markRead, for the select bar.
  const markReadMany = (guids) => {
    const have = new Set(st.read)
    const add = guids.filter((g) => !have.has(g))
    if (add.length > 0) patch({ state: { ...st, read: [...st.read, ...add].slice(-1000) } })
  }
  // Saved items keep the full payload (incl. feedUrl + source) so the Saved tab
  // can re-group them by site and filter exactly like the live feed.
  const saved = st.saved || []
  const savedShape = (item) => (
    { guid: item.guid, title: item.title, link: item.link, source: item.source, feedUrl: item.feedUrl, published: item.published }
  )
  const save = (item) => {
    if (saved.some((x) => x.guid === item.guid)) return
    patch({ state: { ...st, saved: [savedShape(item), ...saved] } })
  }
  // Group version of save: one write for the whole selection.
  const saveMany = (items) => {
    const have = new Set(saved.map((x) => x.guid))
    const add = items.filter((it) => !have.has(it.guid)).map(savedShape)
    if (add.length > 0) patch({ state: { ...st, saved: [...add, ...saved] } })
  }
  // Start a grace period instead of removing outright (3c) — applies to BOTH a
  // live item's "Ignore" and a saved item's "Remove". The entry is written to
  // widget.state immediately (so it survives refresh) and shown as an undoable
  // "removing…" strip; the timer effect below finalizes it unless undone.
  //   kind 'ignore' -> live feed item (will be added to state.ignored)
  //   kind 'unsave' -> saved item    (will be dropped from state.saved)
  const scheduleRemove = (guid, kind) => scheduleRemoveMany([guid], kind)
  // All guids share one click time, so a group removal also expires together.
  const scheduleRemoveMany = (guids, kind) => {
    const at = Date.now()
    const pend = { ...pendingMap }
    for (const guid of guids) pend[guid] = { kind, at }
    patch({ state: { ...st, pendingRemovals: pend } })
  }
  // Commit the removal once the grace period expires. Reads the latest
  // widget/onChange via refs so a timer firing minutes later can't overwrite
  // unrelated changes made in the meantime. The pending entry is cleared in the
  // same write as the removal itself, so the two can never get out of sync.
  //
  // Every entry whose grace period is over is committed in the same write, not
  // just the one whose timer fired. After a group removal dozens of timers come
  // due in the same instant; if each wrote on its own they would all start from
  // the same not-yet-re-rendered widget and overwrite one another.
  const finalizeRemove = (guid) => {
    const timers = removeTimers.current
    const w = widgetRef.current
    const wst = w.state || {}
    const pend = { ...(wst.pendingRemovals || {}) }
    if (!pend[guid]) { // already undone (or finalized by another write)
      if (timers.has(guid)) { clearTimeout(timers.get(guid)); timers.delete(guid) }
      return
    }
    const now = Date.now()
    const unsave = new Set()
    const ignore = []
    for (const [g, p] of Object.entries(pend)) {
      if (g !== guid && (p.at || 0) + RESERVE_MS > now) continue // still in its grace period
      if (timers.has(g)) { clearTimeout(timers.get(g)); timers.delete(g) }
      if (p.kind === 'unsave') unsave.add(g)
      else ignore.push(g)
      delete pend[g]
    }
    const next = { ...wst, pendingRemovals: pend }
    if (unsave.size > 0) next.saved = (wst.saved || []).filter((x) => !unsave.has(x.guid))
    if (ignore.length > 0) next.ignored = Array.from(new Set([...(wst.ignored || []), ...ignore])).slice(-1000)
    onChangeRef.current({ ...w, state: next })
  }
  // Cancel a pending removal and keep the item.
  const undoRemove = (guid) => undoRemoveMany([guid])
  const undoRemoveMany = (guids) => {
    const pend = { ...pendingMap }
    for (const guid of guids) delete pend[guid]
    patch({ state: { ...st, pendingRemovals: pend } })
  }
  // Keep a finalize timer alive for every pending entry. Because the entries
  // are persisted with their click time, this also covers reload: an entry
  // whose 3 minutes already elapsed while the page was closed gets a ~0ms
  // timer and is finalized right away; a younger one waits out its remainder.
  useEffect(() => {
    const timers = removeTimers.current
    for (const [guid, p] of Object.entries(pendingMap)) {
      if (!timers.has(guid)) {
        const left = Math.max(0, (p.at || 0) + RESERVE_MS - Date.now())
        timers.set(guid, setTimeout(() => finalizeRemove(guid), left))
      }
    }
    // Drop timers whose entry is gone (undone) so a stale timer can't re-remove.
    for (const guid of [...timers.keys()]) {
      if (!(guid in pendingMap)) { clearTimeout(timers.get(guid)); timers.delete(guid) }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(pendingMap)])

  // Notify on newly-seen items (5.4). Skip the very first population.
  const firstLoad = useRef(true)
  useEffect(() => {
    if (!data) return
    const seen = new Set(st.seen)
    const fresh = data.filter((it) => it.guid && !seen.has(it.guid))
    if (firstLoad.current) {
      firstLoad.current = false
    } else if (fresh.length > 0) {
      toast({ title: `📰 ${fresh.length} new in ${widget.title}`, body: fresh[0].title })
    }
    if (fresh.length > 0) {
      const nextSeen = [...data.map((it) => it.guid), ...st.seen].filter(Boolean)
      patch({ state: { ...st, seen: Array.from(new Set(nextSeen)).slice(0, 500) } })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])

  // Smart filtering (3e): when enabled, ask the backend LLM to sort not-yet-seen
  // live items into the filter groups, caching the result per guid. Writes go
  // through the refs so a slow classification can't clobber concurrent edits.
  useEffect(() => {
    if (!smartFilter || filters.length === 0 || !data) return
    // Group titles changed → the cache is stale; drop it and re-classify next tick.
    if ((st.llmSig || '') !== llmSig) {
      const w = widgetRef.current, wst = w.state || {}
      onChangeRef.current({ ...w, state: { ...wst, llmCats: {}, llmSig } })
      return
    }
    if (classifyingRef.current) return
    const cached = st.llmCats || {}
    const ignoredSet = new Set(st.ignored || [])
    const savedGuids = new Set((st.saved || []).map((x) => x.guid))
    const pending = data
      .filter((it) => it.guid && !ignoredSet.has(it.guid) && !savedGuids.has(it.guid) && !(it.guid in cached))
      .slice(0, 60) // one batch per refresh keeps calls (and cost) bounded
    if (pending.length === 0) {
      // Everything is already classified, so no real call would be made. Do one
      // cheap connectivity probe per session so a broken key still trips the
      // failure banner even when there are no new items to classify.
      if (!probedRef.current) {
        probedRef.current = true
        api.llmClassify([{ id: '__probe__', title: 'connectivity check' }], groupNames)
          .then(() => setLlmError(''))
          .catch((e) => setLlmError(e.message || 'classification failed'))
      }
      return
    }
    probedRef.current = true // a real classification also counts as a connection check
    classifyingRef.current = true
    api.llmClassify(pending.map((it) => ({ id: it.guid, title: it.title })), groupNames)
      .then((res) => {
        const w = widgetRef.current, wst = w.state || {}
        const merged = { ...(wst.llmCats || {}) }
        for (const it of pending) merged[it.guid] = res[it.guid] || []
        onChangeRef.current({ ...w, state: { ...wst, llmCats: merged, llmSig } })
        setLlmError('') // recovered
      })
      .catch((e) => setLlmError(e.message || 'classification failed'))
      .finally(() => { classifyingRef.current = false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [smartFilter, data, llmSig])

  if (showSettings) {
    return <RSSSettings widget={widget} feeds={feeds} filters={filters} setSettings={setSettings} done={() => setShowSettings(false)} />
  }
  if (loading && !data) return <div className="center-note">Loading feeds…</div>
  if (feeds.length === 0) return <div className="center-note">No feeds yet. Click ⚙ to add one.</div>

  // Read / ignored / saved sets used for filtering + badges.
  const ignored = new Set(st.ignored)
  const read = new Set(st.read)
  const savedSet = new Set(saved.map((x) => x.guid))
  const inFeed = (it) => !ignored.has(it.guid) && !savedSet.has(it.guid)

  // Resolve the active top tab (fall back if its feed was removed).
  let current = tab
  if (current !== 'saved' && !feeds.some((f) => f.url === current)) current = feeds[0]?.url || 'saved'

  // Display name for a site tab: explicit name, else the feed's own title from
  // the fetched items, else the hostname.
  const feedName = (f) => {
    if (f.name) return f.name
    const item = (data || []).find((it) => it.feedUrl === f.url && it.source)
    return item?.source || shortUrl(f.url)
  }

  // --- Saved-tab grouping helpers ---
  // Map each current feed's own source title (from live items) back to its url,
  // so legacy saved items — which only carry a `source`, not a `feedUrl` — can be
  // folded into the matching feed's tab instead of forming a stale duplicate (3b).
  const sourceToFeedUrl = {}
  for (const f of feeds) {
    const item = (data || []).find((it) => it.feedUrl === f.url && it.source)
    if (item?.source) sourceToFeedUrl[item.source] = f.url
  }
  // Group a saved item by its feed. Prefer the stable feed url; fall back to
  // folding a legacy (url-less) item into a current feed via its source, so a
  // renamed tab stays in sync and never splits old/new saves apart.
  const savedKey = (x) => {
    if (x.feedUrl && feeds.some((f) => f.url === x.feedUrl)) return x.feedUrl
    if (x.source && sourceToFeedUrl[x.source]) return sourceToFeedUrl[x.source]
    return x.feedUrl || x.source || 'unknown'
  }
  const savedSiteKeys = []
  const seenKeys = new Set()
  for (const x of saved) {
    const k = savedKey(x)
    if (!seenKeys.has(k)) { seenKeys.add(k); savedSiteKeys.push(k) }
  }
  const savedSiteName = (k) => {
    const f = feeds.find((ff) => ff.url === k)
    if (f) return feedName(f)
    const item = saved.find((x) => savedKey(x) === k)
    return item?.source || shortUrl(k)
  }
  let curSavedSite = savedSite
  if (curSavedSite !== 'all' && !savedSiteKeys.includes(curSavedSite)) curSavedSite = 'all'

  // Shared "removing…" row shown while an item (live or saved) is in its grace
  // period (3c) — a struck-through title with a single Undo action.
  const pendingRow = (it) => (
    <li key={it.guid} className="feed-item pending-remove">
      <div style={{ flex: 1 }}>
        <span className="removing-title">{it.title}</span>
      </div>
      <div className="feed-actions">
        <button className="act undo" data-tip="Undo" aria-label="Undo remove" onClick={() => undoRemove(it.guid)}>↩ Undo</button>
      </div>
    </li>
  )

  // Row used in select mode. The whole row is the click target and the title is
  // plain text rather than a link, so ticking never opens the article.
  // A plain click flips one row and becomes the anchor; a shift-click ticks
  // every row between the anchor and the clicked one, in the order shown.
  const toggleSelected = (guid, shift) => {
    const from = rowOrder.indexOf(anchorRef.current)
    const to = rowOrder.indexOf(guid)
    if (shift && from >= 0 && to >= 0) {
      const range = rowOrder.slice(Math.min(from, to), Math.max(from, to) + 1)
      setSelected((prev) => new Set([...prev, ...range]))
      return
    }
    anchorRef.current = guid
    setSelected((prev) => {
      const next = new Set(prev)
      next.has(guid) ? next.delete(guid) : next.add(guid)
      return next
    })
  }
  const selectRow = (it, look) => (
    <li
      key={it.guid}
      className={'feed-item selectable ' + look + (selected.has(it.guid) ? ' selected' : '')}
      onClick={(e) => toggleSelected(it.guid, e.shiftKey)}
    >
      <input type="checkbox" className="feed-check" checked={selected.has(it.guid)} readOnly aria-label={'Select: ' + it.title} />
      <div style={{ flex: 1 }}>
        <span className="feed-title">{it.title}</span>
        <div className="meta">{it.source} · {timeAgo(it.published)}</div>
      </div>
    </li>
  )

  // Live item row: shines when unread, dims when read; Save + Ignore actions.
  // Ignore now goes through the same grace period as saved-remove (3c).
  // Tooltips use data-tip (custom CSS) instead of the native title, which the
  // browser often skips showing after a click or when the row shifts (3d).
  const liveRow = (it) => {
    if (pendingMap[it.guid]) return pendingRow(it)
    if (selectMode) return selectRow(it, read.has(it.guid) ? 'read' : '')
    return (
      <li key={it.guid} className={'feed-item' + (read.has(it.guid) ? ' read' : '')}>
        <div style={{ flex: 1 }}>
          <a href={articleLink(it, feeds, sourceToFeedUrl)} target="_blank" rel="noreferrer" onClick={() => markRead(it.guid)}>{it.title}</a>
          <div className="meta">{it.source} · {timeAgo(it.published)}</div>
        </div>
        <div className="feed-actions">
          <button className="act" data-tip="Save for later" aria-label="Save for later" onClick={() => save(it)}>🔖</button>
          <button className="act" data-tip="Ignore" aria-label="Ignore" onClick={() => scheduleRemove(it.guid, 'ignore')}>✕</button>
        </div>
      </li>
    )
  }

  // Saved item row: flat (never highlighted), with a grace-period remove (3c).
  const savedRow = (it) => {
    if (pendingMap[it.guid]) return pendingRow(it)
    if (selectMode) return selectRow(it, 'flat')
    return (
      <li key={it.guid} className="feed-item flat">
        <div style={{ flex: 1 }}>
          <a href={articleLink(it, feeds, sourceToFeedUrl)} target="_blank" rel="noreferrer" onClick={() => markRead(it.guid)}>{it.title}</a>
          <div className="meta">{it.source} · {timeAgo(it.published)}</div>
        </div>
        <div className="feed-actions">
          <button className="act" data-tip="Remove from saved" aria-label="Remove from saved" onClick={() => scheduleRemove(it.guid, 'unsave')}>✕</button>
        </div>
      </li>
    )
  }

  // What the current view shows — the list the group actions work on.
  const onSaved = current === 'saved'
  const query = savedQuery.trim().toLowerCase()
  const visible = onSaved
    ? (curSavedSite === 'all' ? saved : saved.filter((x) => savedKey(x) === curSavedSite))
        .filter((x) => !query || ((x.title || '') + ' ' + savedSiteName(savedKey(x))).toLowerCase().includes(query))
        .sort((a, b) => (b.published || '').localeCompare(a.published || ''))
    : (data || []).filter((it) => it.feedUrl === current && inFeed(it)).slice(0, s.length || 50)
  // Rows already waiting out a removal can only be undone, not selected.
  const selectable = visible.filter((it) => !pendingMap[it.guid])
  const removing = visible.filter((it) => pendingMap[it.guid])
  // Only ever act on ticked rows that are still on screen.
  const picked = selectable.filter((it) => selected.has(it.guid))
  const allPicked = selectable.length > 0 && picked.length === selectable.length
  const categories = categorize(visible, filters, onSaved ? undefined : { enabled: smartFilter, cats: st.llmCats || {} })
  // Selectable rows top to bottom as they appear (collapsed sections left out),
  // which is what a shift-click range walks over. An item filed under two
  // sections counts at its first position.
  const rowOrder = [...new Set(
    categories
      .filter((c) => !(categories.length > 1 && collapsed.has(c.name)))
      .flatMap((c) => c.items)
      .filter((it) => !pendingMap[it.guid])
      .map((it) => it.guid),
  )]

  const leaveSelectMode = () => { setSelectMode(false); setSelected(new Set()) }
  // Tick every given row, or untick them all if they are all ticked already.
  // Used by "Select all" and by the per-section toggle.
  const toggleMany = (items) => {
    const guids = items.filter((it) => !pendingMap[it.guid]).map((it) => it.guid)
    setSelected((prev) => {
      const next = new Set(prev)
      const allIn = guids.length > 0 && guids.every((g) => next.has(g))
      for (const g of guids) allIn ? next.delete(g) : next.add(g)
      return next
    })
  }
  const sectionPicked = (items) => {
    const rows = items.filter((it) => !pendingMap[it.guid])
    return rows.length > 0 && rows.every((it) => selected.has(it.guid))
  }
  const section = selectMode ? { toggle: toggleMany, picked: sectionPicked } : null
  const savePicked = () => { saveMany(picked); setSelected(new Set()) }
  const readPicked = () => { markReadMany(picked.map((it) => it.guid)); setSelected(new Set()) }
  const removePicked = () => {
    scheduleRemoveMany(picked.map((it) => it.guid), onSaved ? 'unsave' : 'ignore')
    setSelected(new Set())
  }

  // Bar shown under the tabs in select mode.
  const selectBar = selectMode && (
    <div className="rss-selectbar">
      <button className="sel-btn" onClick={() => toggleMany(selectable)} disabled={selectable.length === 0}>
        {allPicked ? 'Clear all' : 'Select all'}
      </button>
      <span className="sel-count">{picked.length} selected</span>
      {!onSaved && <button className="sel-btn" onClick={readPicked} disabled={picked.length === 0}>✓ Mark read</button>}
      {!onSaved && <button className="sel-btn" onClick={savePicked} disabled={picked.length === 0}>🔖 Save</button>}
      <button className="sel-btn danger" onClick={removePicked} disabled={picked.length === 0}>
        ✕ {onSaved ? 'Remove' : 'Ignore'}
      </button>
      <button className="sel-btn" onClick={leaveSelectMode}>Done</button>
    </div>
  )
  // One-click way back after a group removal (each row still has its own Undo).
  const undoBar = removing.length > 1 && (
    <div className="rss-undobar">
      <span>{removing.length} items will be removed in a few minutes.</span>
      <button className="sel-btn" onClick={() => undoRemoveMany(removing.map((it) => it.guid))}>↩ Undo all</button>
    </div>
  )

  return (
    <div>
      <div className="rss-tabbar">
        <div className="rss-tabs">
          {feeds.map((f) => {
            const unread = (data || []).filter((it) => it.feedUrl === f.url && inFeed(it) && !read.has(it.guid)).length
            return (
              <button
                key={f.url}
                className={'rss-tab' + (current === f.url ? ' active' : '')}
                onClick={() => setTab(f.url)}
                title={f.url}
              >
                {feedName(f)}{unread > 0 && <span className="tab-badge">{unread}</span>}
              </button>
            )
          })}
          <button className={'rss-tab' + (current === 'saved' ? ' active' : '')} onClick={() => setTab('saved')}>
            🔖 Saved{saved.length > 0 && <span className="tab-badge">{saved.length}</span>}
          </button>
        </div>
        <button
          className={'head-btn' + (selectMode ? ' on' : '')}
          onClick={() => (selectMode ? leaveSelectMode() : setSelectMode(true))}
          title="Select several items"
        >☑</button>
        <button className="head-btn" onClick={() => setShowSettings(true)} title="Feed settings">⚙</button>
      </div>

      {current === 'saved' ? (
        saved.length === 0 ? (
          <div className="center-note">No saved items yet. Click 🔖 on a feed item to keep it here.</div>
        ) : (
          <>
            {/* Site sub-tabs within Saved */}
            <div className="rss-subtabs">
              <button className={'rss-subtab' + (curSavedSite === 'all' ? ' active' : '')} onClick={() => setSavedSite('all')}>All</button>
              {savedSiteKeys.map((k) => (
                <button key={k} className={'rss-subtab' + (curSavedSite === k ? ' active' : '')} onClick={() => setSavedSite(k)}>
                  {savedSiteName(k)}
                </button>
              ))}
            </div>
            <input
              type="search"
              className="rss-search"
              placeholder="Search saved items…"
              aria-label="Search saved items"
              value={savedQuery}
              onChange={(e) => setSavedQuery(e.target.value)}
            />
            {selectBar}
            {undoBar}
            {query && visible.length === 0 ? (
              <div className="center-note">No saved items match “{savedQuery.trim()}”.</div>
            ) : (
              <CategoryList
                categories={categories}
                collapsed={collapsed}
                toggleCat={toggleCat}
                renderRow={savedRow}
                section={section}
              />
            )}
          </>
        )
      ) : (
        <>
          {error && <div className="err-note">Some feeds failed: {error}</div>}
          {smartFilter && llmError && (
            <div className="err-note">⚠ Smart filter unavailable — word matching is handling filtering. ({llmError})</div>
          )}
          {selectBar}
          {undoBar}
          <CategoryList
            categories={categories}
            collapsed={collapsed}
            toggleCat={toggleCat}
            renderRow={liveRow}
            section={section}
          />
        </>
      )}
    </div>
  )
}

// CategoryList renders filter sections with collapsible headers. With a single
// "All" category (no filters) it renders a bare list (no header). In select
// mode `section` is set and each header gets a toggle for its own rows.
function CategoryList({ categories, collapsed, toggleCat, renderRow, section }) {
  if (categories.length === 0) return <div className="center-note">Nothing here.</div>
  return categories.map(({ name, items }) => {
    const hasHeader = categories.length > 1
    const isCollapsed = hasHeader && collapsed.has(name)
    return (
      <div key={name}>
        {hasHeader && (
          <div className="feed-cat clickable" onClick={() => toggleCat(name)}>
            <span className="cat-arrow">{isCollapsed ? '▶' : '▼'}</span>
            {name}
            <span className="cat-count">{items.length}</span>
            {section && (
              <button className="sel-btn" onClick={(e) => { e.stopPropagation(); section.toggle(items) }}>
                {section.picked(items) ? 'Clear' : 'Select'}
              </button>
            )}
          </div>
        )}
        {!isCollapsed && <ul className="feed-list">{items.map(renderRow)}</ul>}
      </div>
    )
  })
}

// categorize buckets items into filter groups. Word matching (title contains ANY
// of the group's words) always runs — it's the reliable default. When `smart` is
// enabled, the LLM's classification for an item is added on top (a UNION): an item
// joins a group if the words match OR the LLM put it there, so the two reinforce
// each other and an LLM hiccup never drops items the words would have caught.
// Items matching nothing fall into "Other". With no filters, one "All" bucket.
function categorize(items, filters, smart) {
  if (!filters || filters.length === 0) return [{ name: 'All', items }]
  const buckets = filters.map((f) => ({
    name: f.title || (f.words[0] || 'Filter'),
    items: [],
    tests: (f.words || []).map((w) => w.toLowerCase()).filter(Boolean),
  }))
  const byName = new Map(buckets.map((b) => [b.name, b]))
  const other = { name: 'Other', items: [] }
  const smartOn = smart && smart.enabled
  for (const it of items) {
    const title = (it.title || '').toLowerCase()
    const hits = new Set()
    // Word match (always).
    for (const b of buckets) {
      if (b.tests.some((t) => title.includes(t))) hits.add(b.name)
    }
    // LLM match (union) for items that have been classified.
    if (smartOn) {
      const llmCats = (smart.cats || {})[it.guid]
      if (llmCats) for (const name of llmCats) if (byName.has(name)) hits.add(name)
    }
    if (hits.size === 0) other.items.push(it)
    else for (const name of hits) byName.get(name).items.push(it)
  }
  return [...buckets, other].filter((b) => b.items.length > 0).map(({ name, items }) => ({ name, items }))
}

// RSSSettings: add/remove feeds (with editable names) + filter groups, set length.
function RSSSettings({ widget, feeds, filters, setSettings, done }) {
  const s = widget.settings
  const [feed, setFeed] = useState('')
  const [reading, setReading] = useState({ readerLocal: false, readerArchive: false })
  const [ftitle, setFtitle] = useState('')
  const [fwords, setFwords] = useState('')

  const writeFeeds = (next) => setSettings({ feeds: next })
  const writeFilters = (next) => setSettings({ filters: next })

  const addFeed = () => {
    const u = feed.trim()
    if (u && !feeds.some((f) => f.url === u)) writeFeeds([...feeds, { url: u, name: '', ...reading }])
    setFeed('')
  }
  const renameFeed = (i, name) => writeFeeds(feeds.map((f, j) => (j === i ? { ...f, name } : f)))
  const removeFeed = (i) => writeFeeds(feeds.filter((_, j) => j !== i))

  const addFilter = () => {
    const title = ftitle.trim()
    const words = splitWords(fwords)
    const finalWords = words.length ? words : (title ? [title] : [])
    if (title && finalWords.length) writeFilters([...filters, { title, words: finalWords }])
    setFtitle(''); setFwords('')
  }
  const updateFilter = (i, patch) => writeFilters(filters.map((f, j) => (j === i ? { ...f, ...patch } : f)))
  const removeFilter = (i) => writeFilters(filters.filter((_, j) => j !== i))

  return (
    <div>
      <div className="section">
        <label>Feeds & tab names</label>
        <div className="feed-edit-list">
          {feeds.map((f, i) => (
            <div className="feed-edit-card" key={f.url}>
            <div className="feed-edit-row">
              <input
                className="feed-name-input"
                value={f.name}
                placeholder={shortUrl(f.url)}
                onChange={(e) => renameFeed(i, e.target.value)}
              />
              <span className="feed-url" title={f.url}>{shortUrl(f.url)}</span>
              <button className="chip-x" title="Remove feed" onClick={() => removeFeed(i)}>✕</button>
            </div>
            <ReadingOptions value={f} onChange={(patch) => writeFeeds(feeds.map((item, j) => j === i ? { ...item, ...patch } : item))} />
            </div>
          ))}
          {feeds.length === 0 && <span className="muted-note">none yet</span>}
        </div>
        <div className="inline-add">
          <input value={feed} onChange={(e) => setFeed(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addFeed()} placeholder="https://example.com/feed.xml" />
          <button className="btn primary" onClick={addFeed}>Add</button>
        </div>
        <ReadingOptions value={reading} onChange={(patch) => setReading({ ...reading, ...patch })} />
        <div className="muted-note">Choose how titles open for each feed, including Saved. With all options off, titles open the original website. AI summaries are available only when the PerchBoard reader can extract the article. Archive.today pages and failed extractions have no summary. Configure its separate model and key in Settings → AI article summary. With no reading service selected, summaries use PerchBoard extraction. PerchBoard extracts available text; a full article is not guaranteed. Archive.today opens directly in your browser, using existing snapshots; it may require verification.</div>
      </div>

      <div className="section">
        <label>Filter groups (a title + words; matches any word)</label>
        <div className="feed-edit-list">
          {filters.map((f, i) => (
            <div className="filter-edit-row" key={i}>
              <input
                className="feed-name-input"
                value={f.title}
                placeholder="Title"
                onChange={(e) => updateFilter(i, { title: e.target.value })}
              />
              <input
                className="filter-words-input"
                value={f.words.join(', ')}
                placeholder="words: AI, Elon Musk"
                onChange={(e) => updateFilter(i, { words: splitWords(e.target.value) })}
              />
              <button className="chip-x" title="Remove group" onClick={() => removeFilter(i)}>✕</button>
            </div>
          ))}
          {filters.length === 0 && <span className="muted-note">none — feeds show as one list</span>}
        </div>
        <div className="inline-add">
          <input value={ftitle} onChange={(e) => setFtitle(e.target.value)} placeholder="Title (e.g. AI)" style={{ flex: '0 0 35%' }} />
          <input value={fwords} onChange={(e) => setFwords(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addFilter()} placeholder="words: AI, Elon Musk" />
          <button className="btn" onClick={addFilter}>Add</button>
        </div>
      </div>

      <div className="section">
        <label>Max items per site: {s.length}</label>
        <input type="range" min="10" max="100" step="5" value={s.length} onChange={(e) => setSettings({ length: Number(e.target.value) })} style={{ width: '100%' }} />
      </div>

      <div className="section">
        <label className="s1-check">
          <input
            type="checkbox"
            checked={!!s.smartFilter}
            onChange={(e) => setSettings({ smartFilter: e.target.checked })}
          />
          Smart filtering (LLM) — sort items into groups by meaning
        </label>
        <div className="muted-note" style={{ marginTop: 4 }}>
          Uses your filter-group titles instead of the words. Requires an API key in
          the dashboard ⚙ Settings; falls back to word matching when off or unset.
        </div>
      </div>

      <button className="btn primary" onClick={done}>Done</button>
    </div>
  )
}

function ReadingOptions({ value, onChange }) {
  return <div>
    <div className="feed-reading-options">
      <label><input type="checkbox" checked={!!value.readerArchive} onChange={(e) => onChange({ readerArchive: e.target.checked })} />Archive.today</label>
      <label><input type="checkbox" checked={!!value.readerLocal} onChange={(e) => onChange({ readerLocal: e.target.checked })} />PerchBoard reader</label>
      <label><input type="checkbox" checked={!!value.aiSummary} onChange={(e) => onChange({ aiSummary: e.target.checked })} />AI summary</label>
    </div>
    <div className="muted-note">{value.aiSummary
      ? (value.readerArchive && !value.readerLocal
        ? 'Open Archive.today. AI summaries are unavailable with Archive-only reading.'
        : 'Summarize only when PerchBoard can read the article. No summary is available after an Archive.today fallback.')
      : value.readerLocal && value.readerArchive
      ? 'PerchBoard first → open Archive.today in your browser if extraction fails.'
      : value.readerLocal ? 'Use PerchBoard reader.' : value.readerArchive ? 'Use Archive.today.' : 'Default: open original website.'}</div>
  </div>
}
