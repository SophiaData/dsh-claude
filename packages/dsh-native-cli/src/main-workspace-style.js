/** Full-width main-canvas terminal. Colors inherit the host theme; xterm keeps its dark screen. */
export const mainWorkspaceCss = `
.dsh-nm {
  --nm-base: var(--dsw-alias-bg-base, #f5f7fb);
  --nm-layer: var(--dsw-alias-bg-layer-1, #ffffff);
  --nm-layer2: var(--dsw-alias-bg-layer-2, #f2f6fc);
  --nm-border: var(--dsw-alias-border-l1, #dce5ef);
  --nm-border2: var(--dsw-alias-border-l2, #cbd8e8);
  --nm-text: var(--dsw-alias-label-primary, #14213d);
  --nm-muted: var(--dsw-alias-label-secondary, #687992);
  --nm-accent: var(--dsw-alias-brand-primary, #2563eb);
  --nm-success: var(--dsw-alias-state-success-primary, #059669);
  --nm-warn: var(--dsw-alias-state-warn-primary, #b45309);
  --nm-error: var(--dsw-alias-state-error-primary, #dc2626);
  --nm-idle: var(--dsw-alias-state-idle-primary, #94a3b8);
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* The main canvas is a viewport-sized workbench. The shell and surface own
     a fixed frame; in a short viewport the terminal output below scrolls. */
  overflow: hidden;
  padding: 0 24px 10px;
  color: var(--nm-text);
  background:
    radial-gradient(900px 330px at 0% 0%, color-mix(in srgb, var(--nm-accent) 7%, transparent), transparent 72%),
    var(--nm-base);
  font-family: "Segoe UI Variable", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif;
  font-size: 13px;
  line-height: 1.5;
}
.dsh-nm *, .dsh-nm *::before, .dsh-nm *::after { box-sizing: border-box; }
.dsh-nm button, .dsh-nm input, .dsh-nm select { font: inherit; }
.dsh-nm-header {
  flex: 0 0 72px;
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}
.dsh-nm-brand { display: flex; align-items: center; gap: 13px; min-width: 0; }
.dsh-nm-logo {
  flex: 0 0 42px;
  width: 42px;
  height: 42px;
  display: grid;
  place-items: center;
  border-radius: 13px;
  color: #ffffff;
  background: linear-gradient(145deg, color-mix(in srgb, var(--nm-accent) 80%, #7bc8ff) 0%, var(--nm-accent) 68%, color-mix(in srgb, var(--nm-accent) 65%, #6546d9) 100%);
  box-shadow: 0 7px 20px color-mix(in srgb, var(--nm-accent) 23%, transparent), inset 0 1px 0 rgba(255, 255, 255, .26);
  font: 700 13px/1 Consolas, "Cascadia Mono", monospace;
  letter-spacing: -1px;
}
.dsh-nm-eyebrow { color: var(--nm-accent); font-size: 9px; font-weight: 720; letter-spacing: .14em; line-height: 1.35; }
.dsh-nm-title { margin: 1px 0 1px; max-width: min(54vw, 720px); overflow: hidden; color: var(--nm-text); font-size: 20px; line-height: 1.25; font-weight: 700; letter-spacing: -.025em; text-overflow: ellipsis; white-space: nowrap; }
.dsh-nm-sub { margin: 0; color: var(--nm-muted); font-size: 11.5px; line-height: 1.45; }
.dsh-nm-meta { display: flex; align-items: center; justify-content: flex-end; gap: 12px; min-width: 0; margin-left: auto; }
.dsh-nm-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border: 1px solid var(--nm-border);
  border-radius: 999px;
  color: var(--nm-muted);
  background: color-mix(in srgb, var(--nm-layer) 82%, transparent);
  font-size: 10.5px;
  font-weight: 560;
  white-space: nowrap;
}
.dsh-nm-badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--nm-success); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-success) 13%, transparent); }
.dsh-nm-stage { flex: 1 1 auto; min-height: 0; min-width: 0; display: flex; flex-direction: column; }
.dsh-nm [data-native-cli-panel] { flex: 1 1 auto; width: 100%; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: transparent; color: var(--nm-text); }
.dsh-nm [data-native-cli-panel] > button:first-child { display: none; }
.dsh-nm [data-native-cli-session-owned="true"] > div { grid-template-rows: 38px auto minmax(0, 1fr); }
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-keymode],
.dsh-nm [data-native-cli-session-owned="true"] > div > input[aria-label="发送到原生 CLI"],
.dsh-nm [data-native-cli-session-owned="true"] > div > button[data-native-cli-close],
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-size-controls] { grid-row: 1; }
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-keyhint],
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-modehint],
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-resize-error],
.dsh-nm [data-native-cli-session-owned="true"] > div > [role="alert"] { grid-row: 2; }
.dsh-nm [data-native-cli-session-owned="true"] > div > [data-native-cli-surface] { grid-row: 3; }
.dsh-nm [data-native-cli-panel] > div {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  grid-template-rows: 58px 38px auto minmax(0, 1fr);
  gap: 10px;
}
.dsh-nm [data-native-cli-preset] {
  grid-row: 1;
  grid-column: span 2;
  width: 100%;
  min-width: 0;
  height: auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 9px;
  border: 1px solid var(--nm-border);
  border-radius: 15px;
  color: var(--nm-text);
  background: var(--nm-layer);
  box-shadow: 0 2px 8px color-mix(in srgb, var(--nm-text) 4%, transparent), inset 0 1px 0 color-mix(in srgb, #ffffff 55%, transparent);
  font-size: 13.5px;
  font-weight: 660;
  cursor: pointer;
  transition: border-color .15s, background .15s, transform .15s, box-shadow .15s;
}
.dsh-nm [data-native-cli-preset]::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: var(--nm-preset, var(--nm-muted)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-preset, var(--nm-muted)) 14%, transparent); }
.dsh-nm [data-native-cli-preset="claude"] { --nm-preset: #d97757; }
.dsh-nm [data-native-cli-preset="codex"] { --nm-preset: #10a37f; }
.dsh-nm [data-native-cli-preset="agy"] { --nm-preset: #657bf2; }
.dsh-nm [data-native-cli-preset]:hover:not(:disabled) { border-color: color-mix(in srgb, var(--nm-accent) 46%, var(--nm-border)); background: color-mix(in srgb, var(--nm-layer) 94%, var(--nm-accent)); transform: translateY(-1px); box-shadow: 0 6px 16px color-mix(in srgb, var(--nm-accent) 12%, transparent); }
.dsh-nm [data-native-cli-preset]:focus-visible, .dsh-nm button:focus-visible { outline: 2px solid color-mix(in srgb, var(--nm-accent) 70%, transparent); outline-offset: 2px; }
.dsh-nm [data-native-cli-preset]:disabled { opacity: .48; cursor: not-allowed; }
.dsh-nm [data-native-cli-keymode] {
  grid-row: 2;
  grid-column: 3 / span 1;
  width: 100%;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--nm-border);
  border-radius: 10px;
  color: var(--nm-muted);
  background: var(--nm-layer);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-nm [data-native-cli-keymode]::before { content: ""; display: inline-block; width: 5px; height: 5px; margin-right: 6px; border-radius: 50%; background: var(--nm-idle); vertical-align: 1px; }
.dsh-nm [data-native-cli-keymode][aria-pressed="true"] { color: var(--nm-warn); border-color: color-mix(in srgb, var(--nm-warn) 42%, var(--nm-border)); background: color-mix(in srgb, var(--nm-warn) 9%, var(--nm-layer)); }
.dsh-nm [data-native-cli-keymode][aria-pressed="true"]::before { background: var(--nm-warn); }
.dsh-nm input[aria-label="发送到原生 CLI"] {
  grid-row: 2;
  grid-column: 1 / span 2;
  width: 100%;
  min-width: 0;
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--nm-border);
  border-radius: 10px;
  outline: none;
  color: var(--nm-text);
  background: var(--nm-layer);
  font-size: 12.5px;
  transition: border-color .15s, box-shadow .15s;
}
.dsh-nm input[aria-label="发送到原生 CLI"]::placeholder { color: color-mix(in srgb, var(--nm-muted) 72%, transparent); }
.dsh-nm input[aria-label="发送到原生 CLI"]:focus { border-color: color-mix(in srgb, var(--nm-accent) 72%, var(--nm-border)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-accent) 11%, transparent); }
.dsh-nm input[aria-label="发送到原生 CLI"][readonly] { color: var(--nm-warn); border-color: color-mix(in srgb, var(--nm-warn) 40%, var(--nm-border)); background: color-mix(in srgb, var(--nm-warn) 7%, var(--nm-layer)); }
.dsh-nm button[data-native-cli-close] {
  grid-row: 2;
  grid-column: 6;
  width: 100%;
  height: 38px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--nm-error) 25%, var(--nm-border));
  border-radius: 10px;
  color: var(--nm-error);
  background: color-mix(in srgb, var(--nm-error) 5%, var(--nm-layer));
  font-size: 11.5px;
  font-weight: 620;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-nm button[data-native-cli-close]:hover:not(:disabled) { border-color: color-mix(in srgb, var(--nm-error) 52%, var(--nm-border)); background: color-mix(in srgb, var(--nm-error) 10%, var(--nm-layer)); }
.dsh-nm button[data-native-cli-close]:disabled { opacity: .43; cursor: not-allowed; }
.dsh-nm [data-native-cli-size-controls] { grid-row: 2; grid-column: 4 / span 2; display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
.dsh-nm [data-native-cli-size] { color: var(--nm-muted); font: 500 10.5px/1.4 Consolas, "Cascadia Mono", monospace; white-space: nowrap; }
.dsh-nm button[data-native-cli-fit] {
  height: 38px;
  padding: 0 12px;
  border: 1px solid var(--nm-border);
  border-radius: 10px;
  color: var(--nm-text);
  background: var(--nm-layer);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-nm button[data-native-cli-fit]:hover { color: var(--nm-accent); border-color: color-mix(in srgb, var(--nm-accent) 47%, var(--nm-border)); background: color-mix(in srgb, var(--nm-accent) 6%, var(--nm-layer)); }
.dsh-nm [data-native-cli-keyhint], .dsh-nm [data-native-cli-modehint], .dsh-nm [data-native-cli-resize-error] {
  grid-row: 3;
  grid-column: 1 / -1;
  margin: 0;
  padding: 8px 11px;
  border: 1px solid color-mix(in srgb, var(--nm-warn) 25%, var(--nm-border));
  border-radius: 10px;
  color: var(--nm-warn);
  background: color-mix(in srgb, var(--nm-warn) 7%, var(--nm-layer));
  font-size: 11px;
  line-height: 1.55;
  white-space: normal;
}
.dsh-nm [data-native-cli-panel] > div > [role="alert"] {
  grid-row: 3;
  grid-column: 1 / -1;
  margin: 0;
  padding: 8px 11px;
  border: 1px solid color-mix(in srgb, var(--nm-error) 32%, var(--nm-border));
  border-radius: 10px;
  color: var(--nm-error);
  background: color-mix(in srgb, var(--nm-error) 6%, var(--nm-layer));
  font-size: 11.5px;
  line-height: 1.55;
}
.dsh-nm [data-native-cli-panel] > div > [role="alert"] button { margin-left: 7px; padding: 3px 8px; border: 1px solid currentColor; border-radius: 7px; color: inherit; background: var(--nm-layer); font-size: 11px; cursor: pointer; }
.dsh-nm [data-native-cli-surface] {
  grid-row: 4;
  grid-column: 1 / -1;
  width: 100%;
  min-width: 0;
  min-height: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  /* This rounded surface clips only its own frame. The output child is the
     single vertical/horizontal scrollport when its rows do not fit. */
  overflow: hidden;
  padding: 10px 12px 12px;
  border: 1px solid var(--nm-border);
  border-radius: 18px;
  background: var(--nm-layer);
  box-shadow: 0 8px 28px color-mix(in srgb, var(--nm-text) 8%, transparent), 0 1px 2px color-mix(in srgb, var(--nm-text) 5%, transparent);
}
.dsh-nm [data-native-cli-surface] > [role="status"] {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 21px;
  margin: 0 0 8px;
  color: var(--nm-text);
  font-size: 12px;
  line-height: 1.5;
  font-weight: 650;
  white-space: normal;
}
.dsh-nm [data-native-cli-surface] > [role="status"]::before { content: ""; flex: 0 0 7px; width: 7px; height: 7px; border-radius: 50%; background: var(--nm-idle); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-idle) 14%, transparent); }
.dsh-nm [data-native-cli-phase="running"] > [role="status"]::before { background: var(--nm-success); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-success) 13%, transparent); }
.dsh-nm [data-native-cli-phase="failed"] > [role="status"] { color: var(--nm-error); }
.dsh-nm [data-native-cli-phase="failed"] > [role="status"]::before { background: var(--nm-error); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-error) 13%, transparent); }
.dsh-nm [data-native-cli-phase="closed"] > [role="status"]::before, .dsh-nm [data-native-cli-phase="exited"] > [role="status"]::before { background: var(--nm-idle); box-shadow: 0 0 0 3px color-mix(in srgb, var(--nm-idle) 13%, transparent); }
.dsh-nm [data-native-cli-output] {
  flex: 1 1 auto;
  width: 100%;
  min-width: 0;
  /* Override the shared panel's inline 220px floor so a short main-canvas
     row can shrink the box. At normal height all confirmed rows remain
     visible; below that, scrolling happens inside this output only. */
  min-height: 0 !important;
  overflow: auto !important;
  box-sizing: border-box !important;
  border-radius: 11px;
  padding: 12px 14px !important;
  background: #0c1524 !important;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .04), 0 10px 26px rgba(3, 10, 22, .22) !important;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, .34) transparent;
}
.dsh-nm [data-native-cli-output] .xterm { padding: 0; }
.dsh-nm [data-native-cli-render-notice] { margin: 7px 0 0 !important; padding: 7px 10px; border: 1px solid color-mix(in srgb, var(--nm-warn) 25%, var(--nm-border)); border-radius: 9px; color: var(--nm-warn) !important; background: color-mix(in srgb, var(--nm-warn) 6%, var(--nm-layer)); font-size: 11px; line-height: 1.5; }
.dsh-nm-empty { flex: 1 1 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 7px; margin-bottom: 12px; padding: 28px; border: 1px dashed var(--nm-border2); border-radius: 18px; color: var(--nm-text); background: color-mix(in srgb, var(--nm-layer) 76%, transparent); text-align: center; }
.dsh-nm-empty::before { content: ">_"; display: grid; place-items: center; width: 52px; height: 52px; margin-bottom: 5px; border-radius: 15px; color: var(--nm-accent); background: color-mix(in srgb, var(--nm-accent) 10%, transparent); font: 700 14px/1 Consolas, monospace; }
.dsh-nm-empty strong { font-size: 16px; font-weight: 650; }
.dsh-nm-empty p { max-width: 440px; margin: 0; color: var(--nm-muted); font-size: 12px; line-height: 1.65; }
.dsh-nm-foot { flex: 0 0 24px; display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; padding: 0 4px; color: var(--nm-muted); font-size: 10.5px; line-height: 1.4; }
.dsh-nm-foot span { white-space: nowrap; }
.dsh-nm-foot kbd { font: 500 10px Consolas, "Cascadia Mono", monospace; color: var(--nm-text); }
@media (max-width: 780px) {
  .dsh-nm { padding: 0 12px 8px; }
  .dsh-nm-header { flex-basis: 64px; }
  .dsh-nm-logo { width: 36px; height: 36px; flex-basis: 36px; border-radius: 11px; font-size: 12px; }
  .dsh-nm-title { font-size: 18px; }
  .dsh-nm-sub, .dsh-nm-badge, .dsh-nm-session > span { display: none; }
  .dsh-nm-session select { min-width: 120px; max-width: 190px; }
  .dsh-nm [data-native-cli-preset] { height: 46px; font-size: 12px; }
  .dsh-nm [data-native-cli-panel] > div { gap: 8px; }
  .dsh-nm [data-native-cli-surface] { padding: 8px !important; border-radius: 14px; }
  .dsh-nm [data-native-cli-output] { padding: 7px !important; }
  .dsh-nm-foot .nm-hints { display: none; }
  .dsh-nm-foot { justify-content: flex-end; }
}
`
