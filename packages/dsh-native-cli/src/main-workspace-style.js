/** Native TUI fills the session's content area. Only the terminal and error/status text are rendered. */
export const mainWorkspaceCss = `
.dsh-nm {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  margin: 0;
  display: flex;
  overflow: hidden;
  background: #15171c;
}
.dsh-nm [data-native-cli-panel],
.dsh-nm [data-native-cli-native-surface],
.dsh-nm [data-native-cli-surface] {
  box-sizing: border-box;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.dsh-nm [data-native-cli-surface] > [role="status"] {
  flex: 0 0 auto;
  margin: 0;
  padding: 8px 16px;
  color: #c9d5e4;
  background: #15171c;
  font: 12px/1.5 Consolas, "Cascadia Mono", monospace;
  white-space: normal;
}
.dsh-nm [data-native-cli-surface][data-native-cli-phase="running"]:not([data-native-cli-input-paused="true"]) > [role="status"] { display: none; }
.dsh-nm [data-native-cli-surface][data-native-cli-phase="failed"] > [role="status"] { color: #ffaaa0; }
.dsh-nm [data-native-cli-surface][data-native-cli-phase="running"][data-native-cli-input-paused="true"] > [role="status"] { color: #f5c276; }
.dsh-nm [data-native-cli-output] {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  height: auto !important;
  min-height: 0 !important;
  overflow: hidden !important;
  box-sizing: border-box !important;
  padding: 12px 14px !important;
  background: #15171c !important;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, .34) transparent;
}
.dsh-nm [data-native-cli-output] .xterm { height: 100%; padding: 0; }
.dsh-nm [data-native-cli-output] .xterm-viewport { scrollbar-width: thin; }
.dsh-nm [data-native-cli-render-notice] {
  flex: 0 0 auto;
  margin: 0 !important;
  padding: 8px 16px;
  color: #f5c276 !important;
  background: #15171c;
  font: 12px/1.5 Consolas, "Cascadia Mono", monospace;
  white-space: normal;
}
@media (max-width: 780px) {
  .dsh-nm [data-native-cli-output] { padding: 8px 10px !important; }
}
`
