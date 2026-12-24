/** Client UI assembly. The terminal is owned by its session; no new shell or terminal API. */
import React from 'react'
import { nativePanelState } from './panel-core.js'
import { NativeMainWorkspace } from './main-workspace.js'
import { nativeClientContribution, nativePanelTransport } from './client-remote.js'
import { nativeInventoryState } from './inventory-core.js'
import { NATIVE_MAIN_PANEL_ID, createNativeCliVisibility } from './session-cli-mode.js'
import { createNativePresetDriver, createNativePresetFailures } from './preset-cli-driver.js'
import { createConversationSurfaceLayout, createNativeConversationSurface } from './native-conversation-surface.js'
import { createNativeFilesSidebar } from './native-files-sidebar.js'

// Injected by the official Client Cordis composition. browser-entry.js only
// defines the loopback transport for an authenticated disposable preview.
export const inject = ['slots', 'sessions', 'remote']

export async function apply(ctx) {
  const keyedSessions = new Map()
  let transport
  const createView = (sessionId) => {
    const invalidation = new AbortController()
    const source = nativePanelState({ transport: {
      list: request => transport.list(request),
      launch: request => transport.launch(request),
      input: request => transport.input(request),
      resize: request => transport.resize(request),
      close: request => transport.close(request),
      stream(request, onItem, onFailure) {
        if (invalidation.signal.aborted) return onFailure(new Error('此面板挂载已失效'))
        return transport.stream(request, onItem, error => {
          if (!invalidation.signal.aborted) onFailure(error)
        })
      },
    }, sessionId })
    const key = idKey(sessionId)
    let leases = new Set(), retired = false, disposed = false
    const release = () => {
      if (disposed || retired || leases.size > 0 || invalidation.signal.aborted) return
      source.dispose()
      disposed = true
      const state = keyedSessions.get(key)
      if (state?.invalidation === invalidation) keyedSessions.delete(key)
    }
    const makeLease = () => {
      let released = false
      const lease = {
        getSnapshot: () => source.getSnapshot(),
        readOutput: (epoch, offset) => released || disposed || retired || invalidation.signal.aborted ? undefined : source.readOutput(epoch, offset),
        subscribe: listener => {
          if (disposed || released || typeof listener !== 'function') return () => {}
          return source.subscribe(() => listener())
        },
        refresh: () => source.refresh(), launch: preset => source.launch(preset), input: text => source.input(text), resize: (cols, rows) => source.resize(cols, rows), resumeInput: () => source.resumeInput(), close: () => source.close(),
        dispose() { if (released) return; released = true; leases.delete(lease); release() },
      }
      leases.add(lease)
      return lease
    }
    return { view: makeLease, invalidation, dispose() {
      invalidation.abort()
      retired = true
      leases = new Set() // old leases cannot mutate or reattach in teardown
      source.dispose()
      for (const item of keyedSessions.values()) if (item.invalidation === invalidation) keyedSessions.delete(key)
    } }
  }
  const disposers = []
  const idKey = sessionId => String(sessionId)
  let mountRetired = false
  const createNative = (sessionId) => {
    if (!sessionId || typeof sessionId !== 'string') throw new Error('尚未打开真实项目会话')
    const key = idKey(sessionId)
    let state = keyedSessions.get(key)
    if (!state || state.invalidation.signal.aborted) {
      state = createView(sessionId)
      keyedSessions.set(key, state)
    }
    const invalidation = state.invalidation.signal
    return new Proxy(state.view(), { get(target, key, receiver) {
      if (mountRetired) return key === 'subscribe' ? () => () => {} : () => undefined
      const value = Reflect.get(target, key, receiver)
      if (key === 'dispose') return value
      return (...args) => {
        if (invalidation.aborted) return key === 'subscribe' ? () => {} : undefined
        return Reflect.apply(value, target, args)
      }
    } })
  }
  let stopMount
  let presetDriver
  try {
    // $mount is async and resolves to the exact disposer for this mount.
    // Do not register controls until the namespace and its transport exist.
    stopMount = await ctx.remote.$mount(nativeClientContribution())
    const service = ctx.get('remote.nativeTerminals')
    if (!service) throw new Error('原生终端Remote命名空间不可用')
    transport = nativePanelTransport(service)
    const inventory = nativeInventoryState({ list: request => transport.list(request) })
    disposers.push(ctx.effect(() => () => inventory.dispose(), 'native-cli: release inventory'))
    const failures = createNativePresetFailures()
    const renderNative = props => React.createElement(NativeMainWorkspace, {
      useSessions: props.useSessions,
      createNative,
      inventory,
      failures,
      retryTransition: () => { presetDriver?.retry() },
    })
    let visibility
    const revealNativeSession = sessionId => visibility ? visibility.admit(sessionId) : false
    // Only the session's own content is contributed. Selection belongs to
    // DSH's official preset control; there is no plugin picker or sidebar row.
    disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: NATIVE_MAIN_PANEL_ID,
    }, renderNative)))
    const sessions = ctx.sessions ?? ctx.get?.('sessions')
    const layout = ctx.get('layout')
    const sidebarRight = ctx.get?.('sidebarRight')
    let surface
    let filesSidebar
    if (typeof ctx.slots?.register === 'function' && sidebarRight && typeof sidebarRight.openTab === 'function'
      && typeof sidebarRight.mounted?.getSnapshot === 'function' && typeof sidebarRight.mounted?.subscribe === 'function'
      && layout && typeof layout.panelInfo?.getSnapshot === 'function' && typeof layout.panelInfo.subscribe === 'function') {
      // Keep DSH's Conversation main key selected so its official right Sidebar
      // remains session-bound. Only the native session shadows that key.
      surface = createNativeConversationSurface({ slots: ctx.slots, render: renderNative,
        onShow: () => filesSidebar?.attempt() })
      filesSidebar = createNativeFilesSidebar({ sidebarRight, sessions, layout, isActive: () => surface.isShown() })
      visibility = createNativeCliVisibility({ sessions, inventory, layout: createConversationSurfaceLayout(surface), failures })
      disposers.push(ctx.effect(() => () => filesSidebar.dispose(), 'native-cli: release official files sidebar'))
      disposers.push(ctx.effect(() => () => surface.dispose(), 'native-cli: release conversation surface'))
    } else {
      // Older DSH versions without the official right Sidebar keep the standalone panel.
      visibility = createNativeCliVisibility({ sessions, inventory, layout, failures })
    }
    disposers.push(ctx.effect(() => () => visibility.dispose(), 'native-cli: follow the owning session'))
    presetDriver = createNativePresetDriver({ sessions, inventory, createNative, revealNative: revealNativeSession, failures })
    disposers.push(ctx.effect(() => () => presetDriver.dispose(), 'native-cli: follow the official preset'))
    // Unmount detaches observations and revokes this mount's leases. Do not
    // detach the shared state controller while another panel still owns it.
    disposers.push(ctx.effect(() => async () => {
      mountRetired = true
      for (const item of keyedSessions.values()) item.dispose()
      keyedSessions.clear()
      const stop = stopMount; stopMount = undefined
      if (stop) await stop()
    }, 'native-cli: drop view leases'))
  } catch (error) {
    mountRetired = true
    for (const dispose of disposers.splice(0).reverse()) {
      try { await dispose() } catch (cleanupError) { console.error('原生终端清理挂载资源失败', cleanupError) }
    }
    const stop = stopMount; stopMount = undefined
    if (stop) {
      try { await stop() } catch (cleanupError) { console.error('原生终端清理Remote挂载失败', cleanupError) }
    }
    throw error
  }
}
