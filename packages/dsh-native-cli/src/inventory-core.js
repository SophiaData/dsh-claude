/** Read-only, host-wide terminal inventory. It has no control methods. */
export function nativeInventoryState({ list }) {
  if (typeof list !== 'function') throw new TypeError('终端清单缺少读取函数')
  let disposed = false
  let latest = 0
  const listeners = new Set()
  let snapshot = Object.freeze({
    rows: Object.freeze([]), loaded: false, loading: false, error: null, revision: 0,
  })
  const publish = (patch) => {
    const rows = patch.rows ?? snapshot.rows
    const nextRows = patch.rows ? Object.freeze([...patch.rows]) : rows
    snapshot = Object.freeze({
      ...snapshot, ...patch, rows: nextRows, revision: snapshot.revision + 1,
    })
    for (const listener of [...listeners]) {
      try { listener() } catch (error) { console.error('共享终端清单订阅者更新失败', error) }
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed || typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh() {
      if (disposed) return Promise.resolve(false)
      // Every explicit/lifecycle refresh starts a newer read. Older replies
      // (success or failure) are ignored: merging a post-close refresh into a
      // pre-close query would let the stale reply masquerade as current.
      const generation = ++latest
      publish({ loading: true, error: null })
      const request = (async () => {
        // Let refresh() publish before the reader can run, including a
        // transport that throws synchronously.
        await Promise.resolve()
        if (disposed || generation !== latest) return false
        try {
          // Unlike nativePanelState, this is intentionally the unscoped query:
          // the product surface is the authorized owner-bound Host inventory.
          const rows = await list({})
          if (disposed || generation !== latest) return false
          if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object'
            || typeof row.sessionId !== 'string' || !row.sessionId
            || typeof row.terminalId !== 'string' || !row.terminalId || row.terminalId !== row.id)) {
            throw new TypeError('终端清单响应无效')
          }
          const copy = rows.map(row => Object.freeze({ ...row }))
          publish({ rows: copy, loaded: true, loading: false, error: null })
          return true
        } catch (error) {
          if (disposed || generation !== latest) return false
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 400)
          publish({ loading: false, error: message || '终端清单读取失败' })
          return false
        }
      })()
      return request
    },
    dispose() {
      if (disposed) return
      disposed = true
      latest++
      listeners.clear()
    },
  }
}
