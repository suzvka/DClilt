/**
 * <svs-score-editor> — self-contained Custom Element hosting the React piano
 * workbench in its own shadow root.
 *
 * Usage (from `<svs-panel>` or any host page):
 *
 *   const el = document.createElement('svs-score-editor')
 *   el.transport = hostTransport   // same transport shape as <svs-panel>
 *   el.writable = true
 *   el.songs = songSummaries
 *   el.caps = capabilities
 *   el.onOpenLineEditor = (songId) => { ... }
 *   el.onBack = () => { ... }            // optional: shows the 「返回曲库」 button
 *   host.append(el)
 *   el.openDocument({ kind: 'song', id })   // or { kind: 'canvas', key }
 *
 * Imperative API: `openDocument(ref)`, `hasUnsavedChanges()`, `confirmLeave()`.
 */
import omniCss from '@yungui/omni-score/style.css'
import { createRoot } from 'react-dom/client'
import { WorkspaceApp } from './app.jsx'

const SHADOW_CSS = `
:host{
  --os-bg-surface:var(--svs-layer,#ffffff);
  --os-bg-elevated:var(--svs-layer2,#f6f7f9);
  --os-text-primary:var(--svs-fg,#1f2328);
  --os-text-secondary:var(--svs-muted,#6b7280);
  --os-text-muted:var(--svs-muted,#6b7280);
  --os-border-strong:var(--svs-border,#d0d7de);
  display:block;
  height:min(980px,max(680px,calc(100vh - 110px)));
  min-height:520px;
  color:var(--svs-fg,#1f2328);
  font-size:13px;
  line-height:1.45;
  overflow:hidden;
  border:1px solid var(--svs-border,#d0d7de);
  border-radius:14px;
  background:var(--svs-layer,#ffffff);
}
:host([hidden]){display:none}
.ws-mount{height:100%;min-height:0}
.ws-mount *{box-sizing:border-box}
.ws{position:relative;display:flex;height:100%;min-height:0;background:var(--svs-layer,#ffffff);color:var(--svs-fg,#1f2328);font-family:system-ui,-apple-system,'Segoe UI',sans-serif;overflow:hidden}
.ws button{font:inherit}
.ws-side{width:240px;flex:none;display:flex;flex-direction:column;min-height:0;border-right:1px solid var(--svs-border,#d0d7de);background:var(--svs-layer2,#f6f7f9)}
.ws:not(.ws-side-open) .ws-side{display:none}
.ws-side-head{display:flex;gap:6px;align-items:center;padding:8px;border-bottom:1px solid var(--svs-border,#d0d7de)}
.ws-search{flex:1;min-width:0;background:var(--svs-layer,#fff);color:var(--svs-fg);border:1px solid var(--svs-border,#d0d7de);border-radius:8px;padding:5px 8px;font:inherit;font-size:12px}
.ws-side-scroll{flex:1;min-height:0;overflow:auto;padding:8px;display:flex;flex-direction:column;gap:12px}
.ws-group h4{display:flex;align-items:center;gap:6px;margin:0 0 6px;font-size:11px;font-weight:600;color:var(--svs-muted);letter-spacing:.04em;text-transform:uppercase}
.ws-count{font-size:11px;font-weight:400;padding:0 6px;border-radius:999px;background:var(--svs-layer);border:1px solid var(--svs-border)}
.ws-link{margin-left:auto;background:transparent;border:0;color:var(--svs-fg);font-size:11px;cursor:pointer;padding:2px 4px;border-radius:5px;text-decoration:underline}
.ws-link:disabled{opacity:.5;cursor:default;text-decoration:none}
.ws-item{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;color:var(--svs-fg);background:transparent;border:1px solid transparent;border-radius:9px;padding:6px 8px;margin-bottom:4px;cursor:pointer}
.ws-item:hover:not(:disabled){background:var(--svs-layer);border-color:var(--svs-border)}
.ws-item-active{background:var(--svs-layer);border-color:var(--svs-fg)}
.ws-item:disabled{opacity:.65;cursor:default}
.ws-item strong{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ws-item .ws-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ws-item-error{border-color:#e5484d}
.ws-meta{font-size:11px;color:var(--svs-muted)}
.ws-hint{font-size:11.5px;color:var(--svs-muted);line-height:1.5}
.ws-err{color:#e5484d}
.ws-tag{display:inline-block;margin-left:5px;padding:0 5px;border-radius:999px;font-size:10px;font-weight:500;background:var(--svs-layer);border:1px solid var(--svs-border);color:var(--svs-muted)}
.ws-tag-err{color:#e5484d;border-color:#e5484d}
.ws-quarantine{border:1px solid var(--svs-border);border-radius:9px;padding:6px 8px;background:var(--svs-layer)}
.ws-quarantine summary{cursor:pointer;font-size:11.5px;font-weight:600;color:var(--svs-muted)}
.ws-quarantine .ws-meta{margin-top:4px;white-space:normal;word-break:break-word}
.ws-main{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column}
.ws-top{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:7px 10px;border-bottom:1px solid var(--svs-border);flex:none}
.ws-icon-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;border-radius:7px;border:1px solid var(--svs-border);background:var(--svs-layer2);color:var(--svs-fg);cursor:pointer;font-size:14px;line-height:1}
.ws-icon-btn:hover{border-color:var(--svs-muted)}
.ws-title{flex:1;min-width:120px;max-width:320px;background:var(--svs-layer);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:5px 9px;font:inherit;font-weight:600}
.ws-badge{padding:2px 8px;border-radius:999px;font-size:11px;border:1px solid var(--svs-border);background:var(--svs-layer2);color:var(--svs-muted);white-space:nowrap}
.ws-badge-draft{border-style:dashed}
.ws-lang{background:var(--svs-layer);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:4px 6px;font:inherit;font-size:12px}
.ws-status-text{font-size:12px;color:var(--svs-muted);white-space:nowrap}
.ws-status-dirty{color:#b45309}
.ws-status-conflict{color:#e5484d;font-weight:600}
.ws-btn{background:var(--svs-layer2);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:4px 12px;font-size:12px;cursor:pointer;min-height:28px;white-space:nowrap}
.ws-btn:hover:not(:disabled){border-color:var(--svs-muted)}
.ws-btn:disabled{opacity:.5;cursor:default}
.ws-primary{background:var(--svs-fg);color:var(--svs-layer);border-color:transparent}
.ws-banner{display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:6px 10px;font-size:12px;flex:none;border-bottom:1px solid var(--svs-border)}
.ws-banner-conflict{background:rgba(229,72,77,.12);color:#b42330}
.ws-banner-error{background:rgba(180,35,48,.08)}
.ws-banner-actions{display:flex;gap:6px;flex-wrap:wrap}
.ws-body{flex:1;min-height:0;display:flex;position:relative}
.ws-stage{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.ws-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:24px;text-align:center}
.ws-empty strong{font-size:16px}
.ws-drawer{width:260px;flex:none;border-left:1px solid var(--svs-border);background:var(--svs-layer2);display:flex;flex-direction:column;gap:8px;padding:10px;overflow:auto}
.ws-drawer-head{display:flex;align-items:center;justify-content:space-between}
.ws-lines{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.ws-lines li{border:1px solid var(--svs-border);border-radius:8px;padding:6px 8px;background:var(--svs-layer)}
.ws-line-head{display:flex;gap:6px;align-items:baseline;flex-wrap:wrap}
.ws-line-lyric{margin-top:3px;font-size:12px;word-break:break-word}
.ws-modal-backdrop{position:absolute;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(15,23,42,.42)}
.ws-modal{width:min(380px,100%);display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:12px;border:1px solid var(--svs-border);background:var(--svs-layer);color:var(--svs-fg);box-shadow:0 12px 32px rgba(0,0,0,.24)}
.ws-modal p{margin:0;line-height:1.55}
.ws-modal-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}

/* Inner editor: omni-score dark canvas stays dark in both host themes. */
.pe-root{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;padding:8px 10px 10px;background:#0d1117;color:#e6edf6;--os-canvas:#12161c;--os-border-strong:rgba(148,163,184,.28)}
.pe-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;flex:none}
.pe-btn{background:#1b212a;color:#dbe4f0;border:1px solid #303a4a;border-radius:8px;padding:4px 10px;font-size:12px;cursor:pointer;min-height:28px}
.pe-btn:hover:not(:disabled){border-color:#4b5a73}
.pe-btn:disabled{opacity:.45;cursor:default}
.pe-btn.pe-active,.pe-play{background:#1f3a4d;border-color:#2f6f8f;color:#e6f6ff}
.pe-mono{font-family:ui-monospace,'JetBrains Mono',monospace;font-size:11px;color:#94a3b8;font-variant-numeric:tabular-nums}
.pe-dim{color:#64748b}
.pe-range{flex:1;min-width:140px;accent-color:#22d3ee}
.pe-status{font-size:11px;color:#7dd3fc}
.pe-count{margin-left:auto;color:#94a3b8}
.pe-sep{width:1px;height:18px;background:#2b3444;margin:0 2px;flex:none}
.pe-field{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#94a3b8}
.pe-field select,.pe-field input{background:#0b1018;color:#e6edf6;border:1px solid #303a4a;border-radius:6px;padding:2px 6px;font-size:12px;min-height:26px}
.pe-field select:disabled,.pe-field input:disabled{opacity:.5}
.pe-phonemes{gap:6px}
.pe-phoneme-field{flex:1;min-width:240px}
.pe-field input.pe-phoneme-input{flex:1;min-width:200px;font-family:ui-monospace,'JetBrains Mono',monospace;letter-spacing:.02em}
.pe-phoneme-input::placeholder{color:#5b6779}
.pe-canvas{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;border:1px solid rgba(148,163,184,.22);border-radius:10px;overflow:hidden;background:#12161c}
.pe-roll-wrap{position:relative;flex:1;min-height:0;display:flex;flex-direction:column}
.pe-lock{position:absolute;inset:0;z-index:4;display:grid;place-items:center;background:rgba(15,23,42,.18);color:#cbd5e1;font-size:12px;cursor:not-allowed;user-select:none}
.pe-lock span{padding:4px 10px;border-radius:999px;background:rgba(15,23,42,.82);border:1px solid rgba(148,163,184,.3)}
.pe-empty{flex:1;display:grid;place-items:center;color:#94a3b8}
.pe-error{position:absolute;left:8px;right:8px;bottom:8px;z-index:6;display:flex;gap:8px;align-items:flex-start;justify-content:space-between;padding:7px 10px;border-radius:8px;background:rgba(127,29,29,.92);color:#fee2e2;font-size:12px;line-height:1.45}
.pe-error button{background:transparent;border:0;color:#fecaca;font-size:16px;line-height:1;cursor:pointer;padding:0 2px}
.pe-readonly{position:absolute;left:8px;top:8px;z-index:5;padding:3px 9px;border-radius:999px;background:rgba(30,41,59,.88);color:#fbbf24;font-size:11px;pointer-events:none}
.pe-dspx-modal-backdrop{position:fixed;inset:0;z-index:1000;display:grid;place-items:center;background:rgba(2,6,23,.62);padding:16px}
.pe-dspx-modal{width:min(560px,100%);max-height:80vh;display:flex;flex-direction:column;gap:10px;padding:14px;border-radius:12px;background:#131a24;border:1px solid #303a4a;box-shadow:0 18px 48px rgba(0,0,0,.45);color:#e6edf6;font-size:12px}
.pe-dspx-modal-title{font-size:14px;font-weight:600}
.pe-dspx-modal-hint{color:#94a3b8;line-height:1.5}
.pe-dspx-candidates{overflow:auto;display:flex;flex-direction:column;gap:6px}
.pe-dspx-candidate{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid #273142;background:#1b212a;cursor:pointer}
.pe-dspx-candidate.pe-active{border-color:#38bdf8;background:#18293b}
.pe-dspx-candidate input{margin-top:3px}
.pe-dspx-candidate span span{display:block}
.pe-dspx-candidate-meta{display:block;margin-top:3px;color:#94a3b8}
.pe-dspx-modal-actions{display:flex;justify-content:flex-end;gap:8px}

@media (max-width:900px){
  .ws.ws-side-open .ws-side{position:absolute;z-index:30;left:0;top:0;bottom:0;width:min(280px,86vw);box-shadow:0 8px 28px rgba(0,0,0,.28)}
  .ws-drawer{position:absolute;z-index:25;right:0;top:0;bottom:0;width:min(280px,86vw);box-shadow:0 8px 28px rgba(0,0,0,.22);background:var(--svs-layer)}
  .ws-title{max-width:none}
}
@media (max-width:520px){
  .ws-top{padding:6px 8px;gap:6px}
  .ws-status-text{order:10}
  .pe-root{padding:6px}
  .pe-count{display:none}
}
`

export class SvsScoreEditor extends HTMLElement {
  constructor() {
    super()
    this.attachShadow({ mode: 'open' })
    this._props = { transport: null, writable: true, songs: [], caps: null, onOpenLineEditor: null, onBack: null }
    this._root = null
    this._appRef = null
    this._pendingRef = null
    const style = document.createElement('style')
    style.textContent = `${omniCss}\n${SHADOW_CSS}`
    this._mount = document.createElement('div')
    this._mount.className = 'ws-mount'
    this.shadowRoot.append(style, this._mount)
  }

  set transport(value) { this._update({ transport: value ?? null }) }
  get transport() { return this._props.transport }

  set writable(value) { this._update({ writable: value !== false }) }
  get writable() { return this._props.writable }

  set songs(value) { this._update({ songs: Array.isArray(value) ? value : [] }) }
  get songs() { return this._props.songs }

  set caps(value) { this._update({ caps: value ?? null }) }
  get caps() { return this._props.caps }

  set onOpenLineEditor(fn) { this._update({ onOpenLineEditor: typeof fn === 'function' ? fn : null }) }
  get onOpenLineEditor() { return this._props.onOpenLineEditor }

  set onBack(fn) { this._update({ onBack: typeof fn === 'function' ? fn : null }) }
  get onBack() { return this._props.onBack }

  _update(patch) {
    this._props = { ...this._props, ...patch }
    this._render()
  }

  _onReady = (api) => {
    this._appRef = api
    const pending = this._pendingRef
    this._pendingRef = null
    if (pending !== null) void api.openDocument(pending)
  }

  _render() {
    if (this._root === null) return
    this._root.render(<WorkspaceApp {...this._props} onReady={this._onReady} />)
  }

  connectedCallback() {
    if (this._root !== null) return
    this._root = createRoot(this._mount)
    this._render()
  }

  disconnectedCallback() {
    if (this._root === null) return
    const root = this._root
    this._root = null
    this._appRef = null
    root.unmount()
  }

  openDocument(ref) {
    if (this._appRef !== null) return this._appRef.openDocument(ref)
    this._pendingRef = ref
    return Promise.resolve(false)
  }

  hasUnsavedChanges() {
    return this._appRef?.hasUnsavedChanges?.() === true
  }

  confirmLeave() {
    return this._appRef?.confirmLeave?.() ?? Promise.resolve(true)
  }
}

if (typeof customElements !== 'undefined' && customElements.get('svs-score-editor') === undefined) {
  customElements.define('svs-score-editor', SvsScoreEditor)
}
