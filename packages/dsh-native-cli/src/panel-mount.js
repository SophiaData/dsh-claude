/** Client UI assembly. The terminal is owned by its session; no new shell or terminal API. */
import React from 'react'
import { presets, nativePanelState } from './panel-core.js'
import { NATIVE_PAGE_ID, NativeCliDock, NativeTerminalTab } from './panel.js'
import { NativeMainWorkspace } from './main-workspace.js'
import { NATIVE_SESSION_CLI_OPTION_ID, NativeSessionCliOption, createNativeCliForSession } from './new-session-cli.js'
import { nativeClientContribution, nativePanelTransport } from './client-remote.js'
import { nativeInventoryState } from './inventory-core.js'
import { nativeObserverState } from './observer-core.js'
import { nativeInputControlState } from './input-control-core.js'
import { NATIVE_MAIN_PANEL_ID, createNativeCliVisibility } from './session-cli-mode.js'

// Injected by the official Client Cordis composition. browser-entry.js only
// defines the loopback transport for an authenticated disposable preview.
export const inject = ['slots', 'sessions', 'remote', 'sidebarRightTabs']

export async function apply(ctx) {
  const pageId = NATIVE_PAGE_ID
  const kind = 'native-cli-terminal'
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
  let revealTimer
  const cancelReveal = () => {
    if (revealTimer !== undefined) clearTimeout(revealTimer)
    revealTimer = undefined
  }
  // Opening a page is the official rightbar controller's job. It acts on the
  // session currently shown, so wait for the requested selection to arrive;
  // a failed reveal never undoes the successful session navigation.
  const revealNativeTerminal = sessionId => {
    cancelReveal()
    const sidebar = ctx.get('sidebarRight')
    if (!sidebar || typeof sidebar.openTab !== 'function' || typeof sidebar.mounted?.getSnapshot !== 'function') return
    let attempts = 0
    const attempt = () => {
      revealTimer = undefined
      if (mountRetired) return
      try {
        if (sidebar.mounted.getSnapshot() !== sessionId) {
          if (++attempts < 40) revealTimer = setTimeout(attempt, 50)
          return
        }
        sidebar.openTab(kind)
      } catch {
        if (++attempts < 40) revealTimer = setTimeout(attempt, 50)
      }
    }
    attempt()
  }
  // Navigation uses the existing official Client service, not a private
  // session store or a terminal command. The target is always the original
  // owning Session from a successful inventory reply, never a guessed title.
  const openRelatedSession = sessionId => {
    const workspace = ctx.get('uiWorkspace')
    const failure = '无法打开所属会话，请先从 DSH 会话列表选择'
    if (!workspace || typeof workspace.openSession !== 'function') return '当前客户端不支持打开所属会话'
    try {
      const opened = workspace.openSession(sessionId)
      if (opened && typeof opened.then === 'function') {
        return Promise.resolve(opened).then(() => {
          if (mountRetired) return ''
          revealNativeTerminal(sessionId)
          return ''
        }, () => failure)
      }
      revealNativeTerminal(sessionId)
      return ''
    } catch {
      return failure
    }
  }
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
  try {
    // $mount is async and resolves to the exact disposer for this mount.
    // Do not register controls until the namespace and its transport exist.
    stopMount = await ctx.remote.$mount(nativeClientContribution())
    const service = ctx.get('remote.nativeTerminals')
    if (!service) throw new Error('原生终端Remote命名空间不可用')
    transport = nativePanelTransport(service)
    // Keep these lease factories stable for the tab lifetime. Creating a new
    // function on every parent render would replay the observation effect,
    // disposing and reconnecting a perfectly healthy read/control stream.
    const observeTerminal = row => nativeObserverState({ transport, row })
    const controlTerminal = row => nativeInputControlState({ transport, row })
    const inventory = nativeInventoryState({ list: request => transport.list(request) })
    disposers.push(ctx.effect(() => () => inventory.dispose(), 'native-cli: release inventory'))
    disposers.push(ctx.effect(() => () => cancelReveal(), 'native-cli: cancel pending terminal reveal'))
    let visibility
    const revealNativeSession = sessionId => visibility ? visibility.admit(sessionId) : false
    const launchFromNewSession = (sessionId, preset) => createNativeCliForSession({
      createNative,
      revealNative: revealNativeSession,
    }, sessionId, preset)
    // The official blank New Session options row is the opt-in point. Normal
    // sessions and the first turn never trigger a CLI launch from here.
    disposers.push(ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
      name: 'conversation.hero.options', id: NATIVE_SESSION_CLI_OPTION_ID, order: 30,
    }, props => React.createElement(NativeSessionCliOption, {
      key: props.sessionId,
      sessionId: props.sessionId,
      useSessions: props.useSessions,
      inventory,
      launchNative: launchFromNewSession,
      openNative: () => revealNativeSession(props.sessionId),
    }))))
    // The public main-panel API renders the terminal in the central column
    // only after the New Session choice created this Session's terminal.
    // Deliberately no sidebar.panellist: there is no persistent CLI entry.
    disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
      name: 'main', key: NATIVE_MAIN_PANEL_ID,
    }, props => React.createElement(NativeMainWorkspace, {
      useSessions: props.useSessions,
      createNative,
      inventory,
      openRelatedSession,
      observeTerminal,
      controlTerminal,
    }))))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab', key: pageId,
      // A real session-scoped inject receives the rendered Session ID.
      // Do not guess or copy a Session identity from the currently selected
      // global tab. Surface requires an annotated owner prop in the CI build.
      inject: sessionId => ({ nativeSessionId: sessionId }),
    }, props => React.createElement(NativeTerminalTab, {
      ...props,
      sessionId: props.nativeSessionId,
      createNative,
      inventory,
      openRelatedSession,
      observeTerminal,
      controlTerminal,
    }))))
    disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
      name: 'sidebar.right.pane.tab.title', key: pageId,
    }, () => '原生 CLI')))
    disposers.push(ctx.sidebarRightTabs.register({
      id: pageId, kind, title: () => '原生 CLI',
      guide: [{ id: pageId, title: () => '原生 CLI 终端', description: () => 'Claude、Codex、Agy；每会话单独终端。' }],
    }))
    const sessions = ctx.sessions ?? ctx.get?.('sessions')
    const layout = ctx.get('layout')
    visibility = createNativeCliVisibility({ sessions, inventory, layout })
    disposers.push(ctx.effect(() => () => visibility.dispose(), 'native-cli: follow the owning session'))
    // The real right-dock guide already exposes registered guide entries.
    // A new page does not modify the composer or open for every session.
    // `sidebarRight.openTab(kind)` remains available to the guide's chooser.
    // Unmount detaches observations and revokes this mount's leases. Do not
    // detach the shared state controller while another panel still owns it.
    disposers.push(ctx.effect(() => async () => {
      mountRetired = true
      cancelReveal()
      for (const item of keyedSessions.values()) item.dispose()
      keyedSessions.clear()
      const stop = stopMount; stopMount = undefined
      if (stop) await stop()
    }, 'native-cli: drop view leases'))
  } catch (error) {
    mountRetired = true
    cancelReveal()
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
