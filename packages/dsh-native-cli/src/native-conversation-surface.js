/** Session content rendered through DSH's own Conversation main entry, so the official right Sidebar stays bound. */
import { NATIVE_MAIN_PANEL_ID } from './session-cli-mode.js'

/**
 * Shadow DSH's shipped `main/conversation` cell only while a native preset owns the view.
 * The lower priority wins the keyed cell; disposing this entry restores the shipped panel.
 */
export function createNativeConversationSurface({ slots, render, onShow }) {
  if (typeof slots?.register !== 'function' || typeof render !== 'function') {
    throw new TypeError('原生终端的主区呈现缺少 slot 注册或渲染入口')
  }
  let stop
  return {
    show() {
      if (stop) return
      const dispose = slots.register({ name: 'main', key: 'conversation', priority: -1 }, render)
      if (typeof dispose !== 'function') throw new TypeError('原生终端主区注册没有返回释放函数')
      stop = dispose
      try { onShow?.() } catch (error) { console.error('原生终端未能打开 DSH 官方文件侧边栏', error) }
    },
    hide() {
      if (!stop) return
      const dispose = stop
      stop = undefined
      dispose()
    },
    isShown() { return stop !== undefined },
    dispose() { this.hide() },
  }
}

/**
 * Adapt the surface to the existing Conversation/global-panel visibility state machine.
 * The real DSH layout keeps `activePanelId === null`, which its right Sidebar requires.
 */
export function createConversationSurfaceLayout(surface) {
  return {
    panelInfo: {
      getSnapshot: () => ({ activePanelId: surface.isShown() ? NATIVE_MAIN_PANEL_ID : null }),
      subscribe: () => () => {},
    },
    selectPanel(panelId) {
      if (panelId === NATIVE_MAIN_PANEL_ID) surface.show()
      else if (panelId === null) surface.hide()
      else throw new TypeError(`原生终端不接管其他主面板：${String(panelId)}`)
    },
  }
}
