/**
 * <svs-panel> — the dclilt song library editor and synth settings as a
 * framework-free custom element.
 *
 * The component draws, validates nothing and stores nothing: every mutation is
 * one call on the host-supplied transport, whose shape is the core document
 * edit (breaks, per-note syllables, title, intro, line annotations, optimistic
 * concurrency). DSH
 * mounts it over `/svs/api`; any other base supplies its own transport.
 *
 * Usage:
 *
 *   <script type="module" src="/svs/web/svs-panel.js"></script>
 *   <svs-panel api-base="/svs/api"></svs-panel>
 *
 *   // or, with a base that is not HTTP-shaped:
 *   const panel = document.createElement('svs-panel')
 *   panel.transport = { capabilities, listSongs, getSong, analyze, preview,
 *                       createSong, updateSong, deleteSong, exportSong, getConfig,
 *                       saveConfig, listVoicebanks, providerUsage, mediaUsage, clearMediaCache,
 *                       runtimeStatus, ensureRuntime }  (last two are optional)
 *
 * Shadow DOM keeps the styles local; the host themes it by setting the
 * `--svs-*` custom properties documented in the `:host` rule below.
 */

const CSS = `
:host{
  --svs-fg:var(--dsw-alias-label-primary,#1f2328);
  --svs-muted:var(--dsw-alias-label-secondary,#6b7280);
  --svs-layer:var(--dsw-alias-bg-layer-1,#ffffff);
  --svs-layer2:var(--dsw-alias-bg-layer-2,#f6f7f9);
  --svs-border:var(--dsw-alias-border-l1,#d0d7de);
  display:block;
  height:100%;
  min-height:0;
}
@media (prefers-color-scheme:dark){
  :host{
    --svs-fg:var(--dsw-alias-label-primary,#f3f4fa);
    --svs-muted:var(--dsw-alias-label-secondary,#b3b6c6);
    --svs-layer:var(--dsw-alias-bg-layer-1,#191a20);
    --svs-layer2:var(--dsw-alias-bg-layer-2,#24252d);
    --svs-border:var(--dsw-alias-border-l1,#373945);
  }
}
:host([hidden]){display:none}
.svs-panel{display:flex;flex-direction:column;gap:16px;font-size:13px;color:var(--svs-fg);padding:2px 0 8px;container-type:inline-size;height:100%;min-height:0;overflow:auto;box-sizing:border-box}
.svs-panel h3{font-size:12px;font-weight:600;color:var(--svs-muted);text-transform:uppercase;letter-spacing:.04em;margin:2px 0 -4px}
.svs-panel .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.svs-panel .grow{flex:1;min-width:180px}
.svs-panel .narrow{width:64px;flex:0 0 auto}
.svs-panel input[type=text],.svs-panel input[type=number],.svs-panel input[type=password],.svs-panel select{background:var(--svs-layer);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:6px 10px;font-size:13px;min-width:0}
.svs-panel button{background:var(--svs-layer2);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:5px 12px;font-size:13px;cursor:pointer;font:inherit}
.svs-panel button.primary{background:var(--svs-fg);color:var(--svs-layer);border-color:transparent}
.svs-panel button:disabled{opacity:.5;cursor:default}
.svs-panel table{width:100%;border-collapse:collapse;font-size:12px}
.svs-panel th,.svs-panel td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--svs-border);white-space:nowrap}
.svs-panel th{color:var(--svs-muted);font-weight:500}
.svs-panel tr.on td{background:var(--svs-layer2)}
.svs-panel .hint{font-size:12px;color:var(--svs-muted)}
.svs-panel .notice{padding:7px 12px;border-radius:8px;background:var(--svs-layer);border:1px solid var(--svs-border);font-size:12px;color:var(--svs-muted)}
.svs-panel .err{padding:7px 12px;border-radius:8px;border:1px solid var(--svs-border);font-size:12px;color:#e5484d}
.svs-panel .song{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--svs-border)}
.svs-panel .song .meta{color:var(--svs-muted);font-size:12px}
.svs-panel .scroll{max-height:190px;overflow:auto}
.svs-panel .editor{border:1px solid var(--svs-border);border-radius:16px;background:var(--svs-layer);overflow:hidden}
.svs-panel .editor-head,.svs-panel .editor-foot{padding:14px 16px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.svs-panel .editor-foot{border-top:1px solid var(--svs-border);background:var(--svs-layer2)}
.svs-panel .editor-error{margin:0 14px 12px}
.svs-panel .editor-title{font-size:17px;line-height:1.3;margin:0;overflow-wrap:anywhere}
.svs-panel .eyebrow{font-size:11px;letter-spacing:.1em;color:var(--svs-muted);margin-bottom:4px}
.svs-panel .song-fields summary,.svs-panel summary{cursor:pointer}
.svs-panel .song-fields{padding:0 16px 12px}
.svs-panel .song-fields .row{margin-top:8px;align-items:flex-end}
.svs-panel .field{display:flex;flex-direction:column;gap:4px;min-width:0}
.svs-panel .field input{width:100%;box-sizing:border-box}
.svs-panel .workspace{display:grid;grid-template-columns:minmax(146px,1fr) minmax(0,3fr);border-top:1px solid var(--svs-border)}
.svs-panel .line-nav{padding:12px;border-inline-end:1px solid var(--svs-border);min-width:0;background:var(--svs-layer2)}
.svs-panel .line-list{display:flex;flex-direction:column;gap:4px;max-height:390px;overflow:auto}
.svs-panel .line-choice{display:grid;grid-template-columns:auto minmax(0,1fr);text-align:start;gap:2px 8px;width:100%;padding:6px 8px;border-color:transparent}
.svs-panel .line-choice[aria-current=true]{background:var(--svs-layer);border-color:var(--svs-muted)}
.svs-panel .line-preview{text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
.svs-panel .line-count{grid-column:2}
.svs-panel .line-work{min-width:0;padding:14px;display:flex;flex-direction:column;gap:12px}
.svs-panel .line-work h4{font-size:15px;margin:0 0 3px}
.svs-panel .line-work .line-tools{justify-content:space-between}
.svs-panel .composer{display:flex;flex-direction:column;gap:8px;border:1px solid var(--svs-border);border-radius:9px;padding:10px;background:var(--svs-layer2)}
.svs-panel .annotations{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--svs-border);padding-top:10px}
.svs-panel .annotations-head{display:flex;justify-content:space-between;gap:8px;align-items:baseline;flex-wrap:wrap}
.svs-panel .annotation-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;align-items:center}
.svs-panel .annotation-row input{min-width:0;width:100%;box-sizing:border-box}
.svs-panel .annotation-empty{font-size:12px;color:var(--svs-muted)}
.svs-panel .editor-toolbar{display:flex;flex-direction:column;gap:8px;padding:10px 16px;border-top:1px solid var(--svs-border)}
.svs-panel .editor-toolbar .tool-row{padding-top:2px}
.svs-panel button:hover:not(:disabled):not(.primary){border-color:var(--svs-muted)}
.svs-panel :is(button,input,summary,select):focus-visible{outline:2px solid var(--svs-fg);outline-offset:1px}
.svs-panel .candidate-table{overflow:auto}
.svs-panel .settings{border-top:1px solid var(--svs-border);padding-top:12px}
.svs-panel .settings .row{margin-top:8px}
.svs-dialog-backdrop{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(15,23,42,.38)}
.svs-dialog{width:min(360px,100%);box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:12px;border:1px solid var(--svs-border);background:var(--svs-layer);color:var(--svs-fg);box-shadow:0 12px 32px rgba(0,0,0,.2);font-size:13px}
.svs-dialog-message{margin:0;line-height:1.5;overflow-wrap:anywhere}
.svs-dialog-actions{display:flex;justify-content:flex-end;gap:8px}
.svs-dialog button{font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;border:1px solid var(--svs-border);background:var(--svs-layer2);color:var(--svs-fg);cursor:pointer}
.svs-dialog button:hover{border-color:var(--svs-muted)}
.svs-dialog button.primary{background:var(--svs-fg);color:var(--svs-layer);border-color:transparent}
.svs-dialog button.danger{background:#e5484d;color:#fff;border-color:transparent}
.svs-dialog button:focus-visible{outline:2px solid var(--svs-fg);outline-offset:1px}
@container(max-width:535px){
  .svs-panel .workspace{grid-template-columns:minmax(0,1fr)}
  .svs-panel .line-nav{border-inline-end:0;border-bottom:1px solid var(--svs-border)}
  .svs-panel .line-list{flex-direction:row;max-height:none;padding:2px}
  .svs-panel .line-choice{width:135px;flex:none}
}
.svs-panel,.svs-dialog{line-height:1.55;font-size:14px;color:var(--svs-fg);overflow-wrap:anywhere}
.svs-panel *, .svs-dialog *{box-sizing:border-box;min-width:0}
.svs-panel [hidden]{display:none!important}
.svs-panel svg{width:17px;height:17px;flex:none;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.svs-panel button,.svs-dialog button{min-height:34px;font-size:13px;font-weight:500;transition:background .14s,border-color .14s,opacity .14s}
.svs-panel button:enabled:hover{border-color:var(--svs-muted)}
.svs-panel button.primary:enabled:hover{opacity:.85}
.svs-panel :focus-visible{outline:2px solid var(--svs-fg);outline-offset:2px}
.svs-panel input:not([type=radio]),.svs-panel select{min-height:36px;max-width:100%}
.svs-panel :is(.bar,.brand,h2,nav,.search,.steps,.steps li){display:flex;gap:10px;align-items:center}
.svs-panel .bar{justify-content:space-between;flex-wrap:wrap}
.svs-panel .mast{padding:0 0 14px;border-bottom:1px solid var(--svs-border);margin-bottom:5px}
.svs-panel .brand{font-size:19px;letter-spacing:-.04em;font-weight:650}
.svs-panel nav{border-radius:10px;background:var(--svs-layer2);padding:3px;gap:2px;border:1px solid var(--svs-border)}
.svs-panel :is(nav button,.flat){background:transparent;border:0;color:var(--svs-muted)}
.svs-panel nav button{min-height:29px;padding:3px 16px}
.svs-panel nav button[aria-current]{background:var(--svs-layer);box-shadow:0 1px 3px var(--svs-border);color:var(--svs-fg);font-weight:600}
.svs-panel h2{font-size:20px;margin:0;font-weight:600;letter-spacing:-.02em}
.svs-panel .count{font-size:12px;padding:2px 9px;border-radius:20px;color:var(--svs-muted);background:var(--svs-layer2);letter-spacing:0}
.svs-panel .search{background:var(--svs-layer2);border-radius:10px;padding:1px 12px;color:var(--svs-muted);border:1px solid transparent}
.svs-panel .search:focus-within{border-color:var(--svs-muted)}
.svs-panel .search input{flex:1;outline:none;border:none;background:transparent;color:var(--svs-fg);font:inherit}
.svs-panel .library{display:flex;flex-direction:column;gap:16px;flex:1 1 auto;min-height:0}
.svs-panel .songs{overflow:auto;flex:1 1 auto;min-height:0;border:1px solid var(--svs-border);border-radius:12px;background:var(--svs-layer)}
.svs-panel .track{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;padding:0 10px;transition:background .15s}
.svs-panel .track:not([hidden])~.track{border-top:1px solid var(--svs-border)}
.svs-panel .track:is(:hover,:focus-within),.svs-panel .candidate:has(:checked){background:var(--svs-layer2)}
.svs-panel .flat{padding:6px 9px;display:grid;place-items:center}
.svs-panel .flat:is(:hover,[aria-expanded=true]){color:var(--svs-fg);background:var(--svs-layer)}
.svs-panel .track-main{display:flex;align-items:center;gap:14px;min-width:0;text-align:start;padding:14px 6px}
.svs-panel .track-copy{flex:1;display:grid;gap:2px;font-weight:400}
.svs-panel .track-copy>*{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.svs-panel .track-copy strong+.hint{white-space:normal}
.svs-panel .track-copy strong{font-size:15px;color:var(--svs-fg);font-weight:600}
.svs-panel .art{--tone:253;display:grid;place-items:center;flex:none;width:42px;height:42px;border-radius:11px;background:linear-gradient(135deg,hsl(var(--tone) 76% 93%),hsl(calc(var(--tone) + 18) 66% 83%));color:hsl(var(--tone) 46% 36%)}
.svs-panel .art svg{width:22px;height:22px}
.svs-panel .logo{width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#8e82ff,#5846d8);color:white}
.svs-panel .err{color:var(--dsw-alias-label-primary,light-dark(#b42330,#ffa5ac))}
.svs-panel .empty{display:grid;justify-items:center;align-content:center;text-align:center;gap:12px;padding:48px 14px}
.svs-panel .library>.empty{flex:1 1 auto}
.svs-panel .empty strong{font-size:16px}
.svs-panel .empty>.art{width:60px;height:60px;border-radius:18px}
.svs-panel .drop{border:1px dashed var(--svs-border);border-radius:14px;background:var(--svs-layer2)}
.svs-panel .drop.hover,.svs-panel .candidate:has(:checked){border-color:var(--svs-fg)}
.svs-panel .drop svg{width:32px;height:32px;color:var(--svs-muted)}
.svs-panel .steps{list-style:none;padding:0;margin:0 0 6px;gap:8px;color:var(--svs-muted);font-size:13px}
.svs-panel .steps li{gap:6px}
.svs-panel .steps li:not(:last-child){flex:1}
.svs-panel .steps li:not(:last-child):after{content:'';height:1px;flex:1;background:var(--svs-border)}
.svs-panel .steps span{display:grid;place-items:center;width:24px;height:24px;border-radius:50%;background:var(--svs-layer2)}
.svs-panel .steps [aria-current]{color:var(--svs-fg);font-weight:600}
.svs-panel .steps [aria-current] span{background:var(--svs-fg);color:var(--svs-layer)}
.svs-panel .candidate{display:flex;align-items:center;gap:12px;padding:15px;border:1px solid var(--svs-border);border-radius:12px;cursor:pointer}
.svs-panel .candidate input{accent-color:var(--svs-fg);flex:none}
.svs-panel .candidate .hint{display:block;white-space:pre-line;margin-top:3px}
.svs-panel summary{cursor:pointer}
.svs-panel .skeleton{padding:24px;background:var(--svs-layer2);border-radius:12px;color:var(--svs-muted);animation:pulse 1s alternate infinite}
@keyframes pulse{to{opacity:.58}}
@container(max-width:410px){
 .svs-panel .track{padding:0 3px}
 .svs-panel .track-main{gap:9px}
 .svs-panel .steps{font-size:12px;gap:4px}
 .svs-panel .steps li{gap:3px}
 .svs-panel .steps span{width:18px;height:18px}
 .svs-panel nav button{padding:4px 10px}
 .svs-panel h2{font-size:17px;gap:5px}
}
@media(pointer:coarse){.svs-panel button{min-height:42px}}
@media(prefers-reduced-motion:reduce){.svs-panel *{transition:none!important;animation:none!important}}
.studio-host{display:flex;flex-direction:column;gap:10px;min-width:0;min-height:0;height:100%;overflow:auto}
.svs-panel[hidden],.studio-host[hidden]{display:none!important}
.studio-status{display:flex;align-items:center;gap:10px;flex-wrap:wrap;flex:none;padding:24px;border:1px solid var(--svs-border);border-radius:12px;background:var(--svs-layer);color:var(--svs-muted);font-size:13px}
.studio-status[hidden]{display:none!important}
.studio-status button{min-height:34px;padding:5px 12px;font:inherit;font-size:13px;font-weight:500;color:var(--svs-fg);background:var(--svs-layer2);border:1px solid var(--svs-border);border-radius:8px;cursor:pointer}
.studio-status button:hover{border-color:var(--svs-muted)}
.studio-host svs-score-editor{display:block;flex:1 1 auto;min-height:0}
.svs-panel .track-actions{display:flex;align-items:center;gap:4px;flex:none}
.svs-menu{position:fixed;z-index:90;box-sizing:border-box;display:flex;flex-direction:column;min-width:168px;max-width:min(260px,calc(100vw - 16px));padding:6px;border:1px solid var(--svs-border);border-radius:11px;background:var(--svs-layer);color:var(--svs-fg);box-shadow:0 12px 32px rgba(0,0,0,.22);font-size:13px;line-height:1.45;overflow-wrap:anywhere}
.svs-menu[hidden]{display:none!important}
.svs-menu *{box-sizing:border-box;min-width:0}
.svs-menu-hint{padding:4px 9px 6px;font-size:11px;color:var(--svs-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.svs-menu-sep{height:1px;margin:4px 2px;background:var(--svs-border)}
.svs-menu button{display:block;width:100%;min-height:32px;padding:5px 9px;border:0;border-radius:7px;background:transparent;color:var(--svs-fg);font:inherit;font-weight:500;font-size:13px;text-align:left;cursor:pointer}
.svs-menu button:is(:hover,:focus-visible):not(:disabled){background:var(--svs-layer2)}
.svs-menu button:focus-visible{outline:2px solid var(--svs-fg);outline-offset:-2px}
.svs-menu button:disabled{opacity:.5;cursor:default}
.svs-menu button.danger{color:var(--dsw-alias-label-primary,light-dark(#b42330,#ffa5ac))}
@media(pointer:coarse){.svs-menu button{min-height:42px}}

.svs-panel .preferences,.svs-panel .pref-stack,.svs-panel .pref-field{display:flex;flex-direction:column;gap:12px;min-width:0}
.svs-panel .preferences{gap:16px;overflow-wrap:anywhere}
.svs-panel .preferences h2{font-size:20px;font-weight:600;line-height:1.4;margin:0}
.svs-panel .pref-card{border:1px solid var(--svs-border);border-radius:12px;background:var(--svs-layer);padding:16px;min-width:0}
.svs-panel .pref-row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.svs-panel .pref-row strong,.svs-panel .pref-card summary{font-size:14px;font-weight:600}
.svs-panel .pref-card summary{cursor:pointer}
.svs-panel .pref-card[open] summary{margin-bottom:16px}
.svs-panel .pref-status{font-size:12px;padding:3px 9px;border-radius:999px;color:var(--svs-muted);background:var(--svs-layer2)}
.svs-panel .pref-status-warn{color:#e5484d;background:rgba(229,72,77,.12)}
.svs-panel .pref-field{gap:6px;font-size:13px;font-weight:500}
.svs-panel .pref-field input,.svs-panel .pref-field select{box-sizing:border-box;width:100%;min-width:0;font-weight:400}
.svs-panel .pref-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr));gap:12px;min-width:0}
.svs-panel button.pref-clear{background:transparent;border-color:transparent;color:var(--svs-danger,var(--svs-fg))}
.svs-panel button.pref-clear:hover:not(:disabled){background:var(--svs-layer2)}
.svs-panel .pref-meter{display:flex;flex-direction:column;gap:10px;border-top:1px solid var(--svs-border);padding-top:14px;min-width:0}
.svs-panel .quota-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.svs-panel .quota-title{font-size:12px;font-weight:600;letter-spacing:.04em;color:var(--svs-muted)}
.svs-panel .quota-line{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
.svs-panel .quota-line strong{font-variant-numeric:tabular-nums}
.svs-panel .quota-bar{height:8px;border-radius:999px;background:var(--svs-layer2);border:1px solid var(--svs-border);overflow:hidden}
.svs-panel .quota-bar>span{display:block;height:100%;background:var(--svs-fg);border-radius:inherit}
.svs-panel .quota-bar.warn>span{background:#e5484d}
.svs-panel .quota-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,170px),1fr));gap:8px;min-width:0}
.svs-panel .quota-cell{display:flex;flex-direction:column;gap:2px;min-width:0;padding:8px 10px;border:1px solid var(--svs-border);border-radius:8px;background:var(--svs-layer2)}
.svs-panel .quota-cell strong{font-size:13px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
@container(max-width:359px){.svs-panel .pref-card{padding:12px}.svs-panel .preferences>.pref-row button{width:100%}}

.svs-panel .phrasing{overflow:visible}
.svs-panel .phrasing .editor-head>div{min-width:0}
.svs-panel .phrasing .editor-foot{position:sticky;bottom:0;z-index:2;border-radius:0 0 12px 12px}
.svs-panel .phrase-list{flex-direction:column;max-height:none;overflow:visible;gap:0;padding:0}
.svs-panel .phrase-list .line-choice{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;width:100%;padding:14px 16px;gap:4px 12px;border:0;border-top:1px solid var(--svs-border);border-radius:0;background:transparent;font-variant-numeric:tabular-nums}
.svs-panel .phrase-list .line-choice:first-child{border-top:1px solid var(--svs-border)}
.svs-panel .phrase-list .line-choice>span:first-child{font-size:12px;color:var(--svs-muted)}
.svs-panel .phrase-list .line-choice:is([aria-current=true],:hover){background:var(--svs-layer2)}
.svs-panel .phrase-list .line-choice[aria-current=true]{box-shadow:inset 3px 0 var(--svs-accent,var(--svs-fg))}
.svs-panel .phrase-list .line-preview{font-size:15px;font-weight:500;min-width:0}
.svs-panel .phrase-list .line-count{grid-column:auto}
.svs-panel .phrase-list .line-work{padding:12px 16px 16px;box-shadow:inset 3px 0 var(--svs-accent,var(--svs-fg))}
.svs-panel .phrase-list .line-work h4{scroll-margin-block:80px}
.svs-panel .phrase-list .line-work details{border-top:1px solid var(--svs-border);padding-top:10px}
.svs-panel .phrase-list .line-work details[open]>summary{margin-bottom:10px}
.svs-panel .phrase-list .annotations{padding-top:0;border-top:0}
.svs-panel .phrase-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.svs-panel .phrase-row .phrase-strip{flex:1;min-width:0}
.svs-panel .phrase-row .phrase-fill-btn{flex:none;white-space:nowrap;min-height:40px}
.svs-panel .phrase-strip{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.svs-panel .phrase-strip button{position:relative;min-width:36px;min-height:40px;max-width:100%;padding:4px 8px;font-size:16px;white-space:normal;overflow-wrap:anywhere}
.svs-panel .phrase-strip button[aria-pressed=true]{background:var(--svs-fg);color:var(--svs-layer)}
.svs-panel .phrase-strip button.can-split[aria-pressed=true]::before{content:'';position:absolute;inset-block:0;inset-inline-start:-6px;width:2px;background:var(--svs-accent,var(--svs-fg));border-radius:2px}
.svs-panel .phrase-strip .phrase-char-input{width:64px;min-width:48px;max-width:100%;min-height:40px;padding:4px 8px;font-size:16px;text-align:center;border:2px solid var(--svs-fg);border-radius:8px;background:var(--svs-layer);color:var(--svs-fg)}
@container(max-width:535px){
  .svs-panel .phrase-list .line-choice{grid-template-columns:auto minmax(0,1fr);padding:10px 12px}
  .svs-panel .phrase-list .line-count{grid-column:2}
  .svs-panel .phrase-list .line-work,.svs-panel .phrasing .editor-foot,.svs-panel .editor-toolbar{padding:12px}
  .svs-panel .phrasing .song-fields .field{flex-basis:100%}
}

`

const MAX_TITLE = 120
const MAX_INTRO = 2000
const MAX_ANNOTATION_TEXT = 500
const ANNOTATION_KINDS = [
  { value: 'sing', label: '演唱' },
  { value: 'section', label: '段落' },
  { value: 'general', label: '注释' },
]
const TRANSPOSE_MIN = -24
const TRANSPOSE_MAX = 24
const MIN_BPM = 1
const MAX_BPM = 300
const DEFAULT_LANGUAGE = 'zh'
const LANGUAGE_CODE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/
const LANGUAGE_LABELS = { zh: '中文 (zh)', en: '英文 (en)' }

/* ------------------------------------------------------------------ helpers */

const glyphs = {
  wave: 'M3 10v4m4-8v12m5-15v18m5-13v8m4-6v4',
  notes: 'M9 17V6l11-3v11M9 17a3 3 0 1 1-3-3h3m11 0a3 3 0 1 1-3-3h3',
  more: 'M5 12h.3m6.7 0h.3m6.7 0h.3',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6',
  plus: 'M12 4v16M4 12h16', check: 'm4 12 5 5L20 6',
  upload: 'M12 16V3m-6 6 6-6 6 6M3 15v5h18v-5',
}

function glyph(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', glyphs[name])
  if (name === 'more') path.setAttribute('stroke-width', '3')
  svg.append(path)
  return svg
}

function h(tag, props, ...children) {
  const element = document.createElement(tag)
  /** @type {Map<string, string>} */
  const deferred = new Map()
  if (props !== undefined && props !== null) {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'key') continue
      if (value === undefined || value === null || value === false) continue
      if (key === 'class' || key === 'className') element.className = value
      else if (key === 'style' && typeof value === 'object') Object.assign(element.style, value)
      else if (key === 'text') element.textContent = String(value)
      else if (key === 'dataset') Object.assign(element.dataset, value)
      else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'value') deferred.set('value', String(value))
      else if (key in element) element[key] = value
      else element.setAttribute(key, value === true ? '' : String(value))
    }
  }
  appendChildren(element, children)
  if (deferred.has('value')) element.value = deferred.get('value')
  return element
}

function appendChildren(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Download name for a song's MIDI export, safe on every desktop OS. */
function midiFileName(title) {
  const base = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  return `${(base || 'song').slice(0, 80)}.mid`
}

/** Hand MIDI bytes to the browser as a download. */
function saveMidiFile(name, bytes) {
  const type = 'audio/midi'
  let url
  let objectUrl = false
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob === 'function') {
    try {
      url = URL.createObjectURL(new Blob([bytes], { type }))
      objectUrl = true
    } catch {
      url = undefined
    }
  }
  if (url === undefined) {
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    url = `data:${type};base64,${btoa(binary)}`
  }
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  link.hidden = true
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    if (objectUrl && typeof URL.revokeObjectURL === 'function') setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

function fmt(value, digits) {
  return typeof value === 'number' ? value.toFixed(digits) : '-'
}

function fmtBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

function runtimeSourceLabel(source) {
  return { config: '插件配置路径', env: '环境变量', managed: '私有运行时', system: '系统 PATH' }[source] || '已安装'
}

/** Quota quantities keep two decimals and group thousands, like `svs usage`. */
function fmtQuotaAmount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0'
  return String(Math.round(value * 100) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function fmtQuotaSeconds(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0 秒'
  return value >= 60 ? `${Math.round(value / 6) / 10} 分钟` : `${Math.round(value * 10) / 10} 秒`
}

function fmtQuotaTime(iso) {
  if (typeof iso !== 'string' || iso === '') return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { hour12: false })
}

function quotaWindowText(usage) {
  if (usage.window === 'daily') {
    const hour = Number.isInteger(usage.resetHour) ? usage.resetHour : 4
    const offset = Number.isInteger(usage.resetUtcOffsetMinutes) ? usage.resetUtcOffsetMinutes : 480
    const sign = offset < 0 ? '-' : '+'
    const abs = Math.abs(offset)
    const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
    return `每日 ${String(hour).padStart(2, '0')}:00 刷新（UTC${zone}）`
  }
  if (usage.window === 'monthly') {
    const end = fmtQuotaTime(usage.periodEnd)
    return `订阅周期${end === '' ? '' : `（至 ${end}）`}`
  }
  return '当前统计周期'
}

/** Hover details for one candidate row: the facts that do not fit in a column. */
function candidateTitle(row) {
  const parts = [
    typeof row.preview === 'string' && row.preview !== '' ? `开头：${row.preview}` : '',
    typeof row.programName === 'string' ? `乐器：${row.programName}` : '',
    row.melodicName === true ? '轨名像主旋律' : '',
    row.percussion === true ? '打击乐（第 10 通道）' : '',
    typeof row.lyricSample === 'string' && row.lyricSample !== '' ? `歌词：${row.lyricSample}` : '',
    row.rangeWarning ?? '',
  ].filter(Boolean)
  return parts.length === 0 ? undefined : parts.join('\n')
}

/** Note indices that begin a new line at this silence threshold. */
function breaksAtGaps(notes, gapBeats) {
  const breaks = []
  for (let index = 1; index < notes.length; index++) {
    const previousEnd = notes[index - 1].start + notes[index - 1].dur
    if (notes[index].start - previousEnd >= gapBeats) breaks.push(index)
  }
  return breaks
}

/** The note span of every line at a break set; annotations are layered on top. */
function lineBounds(notes, breaks) {
  if (notes.length === 0) return []
  const bounds = [0, ...breaks, notes.length]
  const lines = []
  for (let index = 0; index + 1 < bounds.length; index++) {
    lines.push({ i: index + 1, first: bounds[index], last: bounds[index + 1] - 1 })
  }
  return lines
}

/** Display-only line shapes; the stored lines are built by the core from the same breaks. */
function linesFromBreaks(state) {
  const { notes } = state
  const annotations = state.annotations ?? []
  return lineBounds(notes, state.breaks).map((line) => {
    const syllables = []
    for (let note = line.first; note <= line.last; note++) syllables.push(noteLyric(state, note).trim())
    const filled = syllables.filter(Boolean).length
    const hints = annotations.filter((annotation) => (
      Number(annotation.line) === line.i && String(annotation.text ?? '').trim() !== ''
    ))
    return {
      ...line,
      filled,
      notes: syllables.length,
      start: notes[line.first].start,
      lyric: syllables.join(syllables.some((value) => /[A-Za-z]/.test(value)) ? ' ' : '').trim(),
      annotations: hints,
      annotationCount: hints.length,
    }
  })
}

/** Keep a hint with the music when line breaks move, exactly as the core does. */
function remapDraftAnnotations(annotations, oldLines, newLines) {
  return (annotations ?? []).flatMap((annotation) => {
    const source = oldLines[Number(annotation.line) - 1]
    if (source === undefined) return []
    const index = newLines.findIndex((line) => line.first <= source.first && source.first <= line.last)
    return index === -1 ? [] : [{ ...annotation, line: index + 1 }]
  })
}

function newAnnotationId() {
  return `an_${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}${Date.now().toString(16).slice(-4)}`
}

/** Trim text and drop blank drafts; this is what the host is asked to store. */
function cleanAnnotations(annotations) {
  return (annotations ?? []).flatMap((annotation) => {
    if (annotation === null || typeof annotation !== 'object') return []
    const text = String(annotation.text ?? '').trim()
    if (text === '') return []
    const kind = ANNOTATION_KINDS.some((entry) => entry.value === annotation.kind) ? annotation.kind : 'sing'
    return [{
      id: typeof annotation.id === 'string' && annotation.id !== '' ? annotation.id : newAnnotationId(),
      line: Number(annotation.line),
      kind,
      text,
    }]
  })
}

function sameAnnotations(before, after) {
  return JSON.stringify(cleanAnnotations(before)) === JSON.stringify(cleanAnnotations(after))
}

function editorHeadHint(editor, lines) {
  const annotations = lines.reduce((sum, line) => sum + line.annotationCount, 0)
  return `${lines.length} 句 · ${editor.notes.length} 音符 · ${editor.bpm} BPM` + (annotations > 0 ? ` · ${annotations} 条注释` : '')
}

// Same tokenization as core/languages.js; blank cells are edited individually.
function normalizeLanguage(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** Normalized code, '' for empty when optional, or null when malformed. */
function validLanguage(value, { optional = false } = {}) {
  const code = normalizeLanguage(value)
  if (code === '') return optional ? '' : null
  return code.length <= 24 && LANGUAGE_CODE.test(code) ? code : null
}

function isZhLanguage(language) {
  const code = normalizeLanguage(language)
  return code === '' || code === 'zh'
}

function languageLabel(code) {
  const normalized = normalizeLanguage(code)
  return LANGUAGE_LABELS[normalized] ?? normalized
}

function splitSyllables(text, language = DEFAULT_LANGUAGE) {
  if (!isZhLanguage(language)) return String(text ?? '').trim().split(/\s+/).filter(Boolean)
  return String(text ?? '').trim().split(/\s+/).filter(Boolean).flatMap((token) => (
    /[\u3400-\u9fff\uf900-\ufaff]/.test(token) ? Array.from(token) : [token]
  ))
}

function splitHint(language) {
  return isZhLanguage(language)
    ? '汉字逐字分配，其他音节用空格分隔；标点也会参与计数。'
    : '按空格分隔，每个片段算一个音节；标点也会参与计数。'
}

/** Effective language of one note in the draft: pending edit, stored override, else song default. */
function noteLanguageOf(editor, index) {
  const map = editor.languages ?? {}
  if (Object.hasOwn(map, index)) {
    const code = validLanguage(map[index], { optional: true })
    return code === '' || code === null ? editor.language : code
  }
  const stored = validLanguage(editor.notes[index]?.language, { optional: true })
  return stored === '' || stored === null ? editor.language : stored
}

/** A line's override codes when they differ from the song default, else empty. */
function lineOverrideLanguage(editor, line) {
  if (editor === null || line === undefined) return ''
  const codes = []
  for (let index = line.first; index <= line.last; index++) {
    const code = noteLanguageOf(editor, index)
    if (!codes.includes(code)) codes.push(code)
  }
  if (codes.length === 0 || (codes.length === 1 && codes[0] === editor.language)) return ''
  return codes.join('+')
}

function noteLyric(state, index) {
  return state.lyrics[index] ?? state.notes[index].syllable ?? ''
}

function editedLyrics(state, edits) {
  const lyrics = { ...state.lyrics }
  for (const [index, value] of edits) {
    if (value === (state.notes[index].syllable ?? '')) delete lyrics[index]
    else lyrics[index] = value
  }
  return { ...state, lyrics }
}

function sameBreaks(before, after) {
  return before.length === after.length && before.every((value, index) => value === after[index])
}

function dirty(state) {
  return state !== null && (Object.keys(state.lyrics).length > 0 || !sameBreaks(state.originalBreaks, state.breaks) ||
    state.title !== state.originalTitle || state.intro !== state.originalIntro ||
    state.bpm !== state.originalBpm ||
    (state.language ?? DEFAULT_LANGUAGE) !== (state.originalLanguage ?? DEFAULT_LANGUAGE) ||
    Object.keys(state.languages ?? {}).length > 0 ||
    !sameAnnotations(state.originalAnnotations, state.annotations) ||
    (state.transpose !== 0 && state.mode === 'create'))
}

/* ----------------------------------------------------------------- transport */

/**
 * The HTTP transport for a base whose endpoints follow the DSH route shape.
 *
 * @param {string} base Prefix of the API, e.g. `/svs/api`.
 * @returns {object} Transport consumed by `<svs-panel>`.
 */
export function httpTransport(base = '') {
  const root = String(base).replace(/\/+$/, '')
  const at = (path) => `${root}${path}`

  const read = async (response) => {
    const text = await response.text()
    let body = null
    try {
      body = text === '' ? null : JSON.parse(text)
    } catch {
      body = null
    }
    if (!response.ok) {
      const error = new Error((body && body.error) || `HTTP ${response.status}`)
      error.status = response.status
      error.body = body
      if (body && typeof body.code === 'string') error.code = body.code
      if (body && typeof body.currentUpdatedAt === 'string') error.currentUpdatedAt = body.currentUpdatedAt
      throw error
    }
    return body
  }

  const get = (path) => fetch(at(path), { credentials: 'same-origin' }).then(read)
  const post = (path, body) => fetch(at(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(read)
  const put = (path, body) => fetch(at(path), {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(read)

  return {
    capabilities: () => get('/capabilities'),
    listSongs: () => get('/songs'),
    getSong: (id) => get(`/songs?id=${encodeURIComponent(id)}`),
    analyze: (file, name) => fetch(at(`/analyze?name=${encodeURIComponent(name)}`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    }).then(read),
    preview: (body) => post('/preview', body),
    createSong: (body) => post('/songs', body),
    updateSong: (id, patch) => fetch(at(`/songs?id=${encodeURIComponent(id)}`), {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }).then(read),
    saveSongScore: (id, patch) => put(`/songs/score?id=${encodeURIComponent(id)}`, patch),
    listCanvases: () => get('/canvases'),
    getCanvas: (key) => get(`/canvases?key=${encodeURIComponent(key)}`),
    saveCanvas: (key, patch) => put(`/canvases?key=${encodeURIComponent(key)}`, patch),
    renderSegment: async (body, { signal } = {}) => {
      const response = await fetch(at('/editor/render'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) await read(response)
      return {
        bytes: new Uint8Array(await response.arrayBuffer()),
        offsetSec: Number(response.headers.get('x-segment-offset-sec')) || 0,
      }
    },
    predictDurations: async (body, { signal } = {}) => {
      const value = await fetch(at('/editor/predict'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      }).then(read)
      return Array.isArray(value?.durations) ? value.durations : null
    },
    deleteSong: (id) => fetch(at(`/songs?id=${encodeURIComponent(id)}`), {
      method: 'DELETE',
      credentials: 'same-origin',
    }).then(read),
    exportSong: async (id) => {
      const response = await fetch(at(`/songs/midi?id=${encodeURIComponent(id)}`), { credentials: 'same-origin' })
      if (!response.ok) await read(response)
      return new Uint8Array(await response.arrayBuffer())
    },
    getConfig: () => get('/config'),
    saveConfig: (patch) => post('/config', patch),
    listVoicebanks: (providerId) => get(`/dcsynth/voicebanks${providerId ? `?providerId=${encodeURIComponent(providerId)}` : ''}`),
    getLexicon: (language) => get(`/lexicon?lang=${encodeURIComponent(language || 'zh')}`),
    providerUsage: (providerId) => get(`/usage${providerId ? `?providerId=${encodeURIComponent(providerId)}` : ''}`),
    mediaUsage: () => get('/media'),
    clearMediaCache: () => fetch(at('/media'), { method: 'DELETE', credentials: 'same-origin' }).then(read),
  }
}

/* ------------------------------------------------------------------- element */

export class SvsPanel extends HTMLElement {
  static get observedAttributes() {
    return ['api-base']
  }

  constructor() {
    super()
    this.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = CSS
    this.shadowRoot.append(style)
    this._root = h('div', { class: 'svs-panel' })
    this.shadowRoot.append(this._root)
    // Persistent host for the lazy-loaded piano workbench. `_render()` clears
    // `_root` with `replaceChildren()`, which would tear down a React root
    // mounted inside it, so the studio lives in this sibling that `_render`
    // never touches.
    this._studioHost = h('div', { class: 'studio-host', hidden: 'hidden' })
    this._studioStatus = h('div', { class: 'studio-status', hidden: 'hidden' })
    this._studioHost.append(this._studioStatus)
    this.shadowRoot.append(this._studioHost)
    this._trackMenu = h('div', { class: 'svs-menu', role: 'menu', hidden: 'hidden' })
    this._trackMenu.addEventListener('keydown', (event) => this._onTrackMenuKeydown(event))
    this.shadowRoot.append(this._trackMenu)
    this._trackMenuTrigger = null
    this._onMenuOutsidePointer = (event) => {
      if (this._trackMenu.hidden) return
      const path = typeof event.composedPath === 'function' ? event.composedPath() : []
      if (path.includes(this._trackMenu) || (this._trackMenuTrigger !== null && path.includes(this._trackMenuTrigger))) return
      this._closeTrackMenu()
    }
    this._onMenuClose = () => this._closeTrackMenu()
    this._studioEl = null
    this._studioLoading = false
    this._studioStatusKind = ''
    this._studioStatusText = ''
    this._pendingStudioRef = null
    this._studioSongId = null

    this._explicitTransport = null
    this._transportUsed = null
    this._state = this._initialState()
    this._page = 'library'
    this._query = ''
    this._listTop = 0
    this._confirmClose = null
    this._beforeUnload = (event) => {
      if (!this._dirty() && !this._settingsDirty()) return
      event.preventDefault()
      event.returnValue = ''
    }
  }

  set transport(value) {
    this._explicitTransport = value ?? null
    if (this.isConnected) this._load()
  }

  get transport() {
    return this._explicitTransport
  }

  attributeChangedCallback() {
    if (!this.isConnected || this._explicitTransport !== null) return
    this._load()
  }

  connectedCallback() {
    window.addEventListener('beforeunload', this._beforeUnload)
    document.addEventListener('pointerdown', this._onMenuOutsidePointer, true)
    window.addEventListener('resize', this._onMenuClose)
    this._load()
  }

  disconnectedCallback() {
    clearTimeout(this._noticeTimer)
    window.removeEventListener('beforeunload', this._beforeUnload)
    document.removeEventListener('pointerdown', this._onMenuOutsidePointer, true)
    window.removeEventListener('resize', this._onMenuClose)
    this._closeTrackMenu()
    this._confirmClose?.(false)
    this._disposeStudioEl()
  }

  /* ------------------------------------------------------------------ state */

  _initialState() {
    return {
      config: null,
      caps: null,
      voicebanks: [],
      voicebankError: '',
      songs: [],
      analysis: null,
      fileName: '',
      candidateId: null,
      editor: null,
      busy: '',
      error: '',
      notice: '',
      selectedNote: 0,
      batch: null,
      lineBatch: null,
      previousBreaks: null,
      autoToolsOpen: false,
      bpmOpen: false,
      bpmDraft: '',
      settingsEdit: null,
      providerUsage: {},
      quotaRequest: 0,
      mediaUsage: null,
      mediaError: '',
      runtimeInfo: null,
      runtimeError: '',
      runtimeChecking: false,
      loading: true,
    }
  }

  _transportFor() {
    if (this._explicitTransport !== null) return this._explicitTransport
    const base = this.getAttribute('api-base')
    return base === null || base === '' ? null : httpTransport(base)
  }

  async _load() {
    const transport = this._transportFor()
    this._disposeStudioEl()
    this._state = this._initialState()
    this._page = 'library'
    this._query = ''
    this._listTop = 0
    if (transport === null) {
      this._state.loading = false
      this._state.error = '未提供 transport 或 api-base。'
      this._render()
      return
    }
    this._transportUsed = transport
    this._render()
    try {
      const [config, caps, list] = await Promise.all([
        transport.getConfig(),
        transport.capabilities(),
        transport.listSongs(),
      ])
      this._state.config = config
      this._state.caps = caps
      this._state.songs = list.songs ?? []
      this._state.loading = false
      this._render()
      void this._loadVoicebanks()
    } catch (error) {
      this._state.loading = false
      this._state.error = messageOf(error)
      this._render()
    }
  }

  async _loadVoicebanks() {
    return this._refreshVoicebanks()
  }

  _activeLine(lines) {
    if (this._state.selectedNote === null) return undefined
    return lines.find((line) => line.first <= this._state.selectedNote && line.last >= this._state.selectedNote) ?? lines[0]
  }

  _dirty() {
    return dirty(this._state.editor) || Boolean(this._state.batch?.trim()) || Boolean(this._state.lineBatch?.trim())
      || this._studioEl?.hasUnsavedChanges?.() === true
  }

  /**
   * Ask before a destructive or discarding action.
   *
   * Hosts may embed this panel in a sandboxed iframe without `allow-modals`
   * (AstrBot's plugin view does), where `window.confirm()` is ignored and
   * returns false without showing anything. The dialog lives inside the shadow
   * root so it works everywhere.
   *
   * @param {string} message
   * @param {{ confirmLabel?: string, danger?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  _confirm(message, options = {}) {
    if (this._confirmClose !== null) return Promise.resolve(false)
    return new Promise((resolve) => {
      const cancel = h('button', { type: 'button', onclick: () => close(false) }, '取消')
      const accept = h('button', {
        type: 'button',
        class: options.danger === true ? 'danger' : 'primary',
        onclick: () => close(true),
      }, options.confirmLabel ?? '确定')
      const backdrop = h('div', { class: 'svs-dialog-backdrop' },
        h('div', { class: 'svs-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': '确认操作' },
          h('p', { class: 'svs-dialog-message' }, message),
          h('div', { class: 'svs-dialog-actions' }, cancel, accept),
        ),
      )
      const previousFocus = this.shadowRoot.activeElement
      this._root.inert = true
      const onKeydown = (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        close(false)
      }
      const close = (answer) => {
        if (this._confirmClose !== close) return
        this._confirmClose = null
        window.removeEventListener('keydown', onKeydown)
        backdrop.remove()
        this._root.inert = false
        try {
          if (typeof previousFocus?.focus === 'function') previousFocus.focus({ preventScroll: true })
        } catch {
          /* focus is best-effort */
        }
        resolve(answer)
      }
      this._confirmClose = close
      window.addEventListener('keydown', onKeydown)
      this.shadowRoot.append(backdrop)
      try {
        cancel.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    })
  }

  async _canLeaveBatch() {
    if (this._state.batch?.trim()) {
      return await this._confirm('整篇歌词尚未套用到音符，确定丢弃这段文字吗？', { confirmLabel: '丢弃' })
    }
    if (this._state.lineBatch?.trim()) {
      return await this._confirm('整行歌词尚未套用到音符，确定丢弃这段文字吗？', { confirmLabel: '丢弃' })
    }
    return true
  }

  async _canLeaveLineBatch() {
    return !this._state.lineBatch?.trim() || await this._confirm('整行歌词尚未套用到音符，确定丢弃这段文字吗？', { confirmLabel: '丢弃' })
  }

  async _canLeaveEditor() {
    if (this._page === 'studio' && this._studioEl !== null) {
      return await this._studioEl.confirmLeave()
    }
    return !this._dirty() || await this._confirm('有未保存的曲目修改，确定放弃吗？', { confirmLabel: '放弃' })
  }

  _resetLineTools() {
    this._state.selectedNote = 0
    this._state.batch = null
    this._state.lineBatch = null
    this._state.previousBreaks = null
    this._state.autoToolsOpen = false
    this._state.bpmOpen = false
    this._state.bpmDraft = ''
  }

  _status(editor) {
    if (this._state.busy === 'save') return '正在保存…'
    if (!editor.title.trim()) return '请在曲目信息中填写标题'
    if (this._state.batch?.trim()) return '请先套用或取消整篇填词'
    if (this._state.lineBatch?.trim()) return '请先套用或取消整行填词'
    if (this._dirty()) return '有未保存的修改'
    return editor.mode === 'create' ? '确认分句后即可入库' : '已保存'
  }

  /* ----------------------------------------------------------------- render */

  async _loadScoreEditorModule() {
    return import(new URL('./score-editor.js', import.meta.url).href)
  }

  _setStudioStatus(kind, text) {
    this._studioStatusKind = kind
    this._studioStatusText = text
    this._studioStatus.replaceChildren()
    this._studioStatus.hidden = text === ''
    if (text === '') return
    this._studioStatus.append(h('span', null, text))
    if (kind === 'error') {
      this._studioStatus.append(h('button', {
        type: 'button',
        onclick: () => { this._setStudioStatus('', ''); void this._ensureStudio() },
      }, '重试'))
    }
    this._studioStatus.append(h('button', {
      type: 'button',
      onclick: () => { void this._exitStudio() },
    }, '返回曲库'))
  }

  _syncStudioHost() {
    const onStudio = this._page === 'studio'
    this._root.hidden = onStudio
    this._studioHost.hidden = !onStudio
  }

  _disposeStudioEl() {
    if (this._studioEl !== null) {
      this._studioEl.remove()
      this._studioEl = null
    }
    this._pendingStudioRef = null
    this._studioSongId = null
    if (this._studioStatus) this._setStudioStatus('', '')
  }

  async _ensureStudio() {
    if (this._studioEl !== null) return this._studioEl
    if (this._studioLoading) return null
    const transport = this._transportFor()
    if (transport === null) {
      this._setStudioStatus('error', '未提供 transport 或 api-base，无法加载乐谱编辑器。')
      return null
    }
    this._studioLoading = true
    this._setStudioStatus('loading', '正在加载乐谱编辑器…')
    try {
      await this._loadScoreEditorModule()
    } catch (error) {
      this._studioLoading = false
      if (this._page === 'studio') this._setStudioStatus('error', `乐谱编辑器加载失败：${messageOf(error)}`)
      return null
    }
    this._studioLoading = false
    if (this._page !== 'studio') return null
    if (this._studioEl !== null) return this._studioEl
    const el = document.createElement('svs-score-editor')
    el.transport = transport
    el.writable = this._state.caps?.writable !== false
    el.songs = this._state.songs
    el.caps = this._state.caps
    el.onOpenLineEditor = (songId) => { void this._openLegacyLineEditor(songId) }
    el.onBack = () => { void this._exitStudio() }
    this._studioHost.append(el)
    this._studioEl = el
    this._setStudioStatus('', '')
    const pending = this._pendingStudioRef
    this._pendingStudioRef = null
    if (pending !== null) void el.openDocument(pending)
    return el
  }

  async _openStudio(ref) {
    const state = this._state
    if (!state.caps || state.caps.songEditor?.scoreEditor !== true) return
    if (!ref || ref.kind !== 'song' || typeof ref.id !== 'string' || ref.id === '') return
    if (this._page !== 'studio') {
      if (state.busy || !(await this._canLeaveEditor())) return
      if (this._page === 'settings') {
        if (this._settingsDirty() && !(await this._confirm('放弃尚未保存的设置？', { confirmLabel: '放弃' }))) return
        this._discardSettings()
      }
      this._page = 'studio'
      Object.assign(state, { editor: null, analysis: null, candidateId: null, error: '', notice: '' })
      this._resetLineTools()
      this._render()
    }
    this._studioSongId = ref.id
    const el = await this._ensureStudio()
    if (el === null) {
      if (this._studioLoading) this._pendingStudioRef = ref
      return
    }
    if (ref) await el.openDocument(ref)
  }

  async _exitStudio() {
    if (this._page !== 'studio') return
    const state = this._state
    if (state.busy || !(await this._canLeaveEditor())) return
    const songId = this._studioSongId
    this._disposeStudioEl()
    this._page = 'library'
    Object.assign(state, { editor: null, analysis: null, candidateId: null, error: '', notice: '' })
    this._resetLineTools()
    this._render()
    await this._refreshSongs()
    if (this._page !== 'library' || state !== this._state) return
    this._render()
    this._focusPage(songId)
  }

  async _openLegacyLineEditor(songId) {
    const state = this._state
    if (this._page === 'studio') this._disposeStudioEl()
    this._page = 'library'
    state.editor = null
    state.error = ''
    state.notice = ''
    this._render()
    if (typeof songId === 'string' && songId !== '') await this._openSong(songId)
  }

  async _navigate(page) {
    const state = this._state
    if (state.busy || !(await this._canLeaveEditor())) return
    if (this._page === 'studio') this._disposeStudioEl()
    if (this._page === 'settings') {
      if (this._settingsDirty() && !(await this._confirm('放弃尚未保存的设置？', { confirmLabel: '放弃' }))) return
      this._discardSettings()
    }
    this._page = page
    Object.assign(state, { editor: null, analysis: null, candidateId: null, error: '', notice: '' })
    this._resetLineTools()
    this._render()
    this._focusPage()
    if (page === 'settings') {
      void this._refreshMediaUsage()
      void this._refreshRuntimeStatus()
      void this._refreshProviderUsage()
    }
  }

  _focusPage(songId) {
    const trigger = songId && Array.from(this._root.querySelectorAll('.track:not([hidden]) .track-more'))
      .find(button => button.dataset.song === songId)
    const target = trigger || this._root.querySelector('h2')
    if (!target) return
    if (!trigger) target.tabIndex = -1
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest' })
  }

  _openTrackMenu(trigger, song, items) {
    if (!trigger || trigger.disabled) return
    if (!this._trackMenu.hidden) this._closeTrackMenu()
    const menu = this._trackMenu
    menu.replaceChildren()
    menu.setAttribute('aria-label', `曲目操作：${song.title}`)
    const hint = [song.id, song.line].filter(Boolean).join(' · ')
    if (hint !== '') menu.append(h('div', { class: 'svs-menu-hint' }, hint))
    for (const item of items) {
      if (!item) continue
      if (item.separator) {
        menu.append(h('div', { class: 'svs-menu-sep', role: 'separator' }))
        continue
      }
      menu.append(h('button', {
        type: 'button', role: 'menuitem', disabled: item.disabled === true,
        class: item.danger === true ? 'danger' : null,
        onclick: () => { this._closeTrackMenu(); item.run() },
      }, item.label))
    }
    this._trackMenuTrigger = trigger
    trigger.setAttribute('aria-expanded', 'true')
    menu.hidden = false
    this._positionTrackMenu(trigger)
    const first = menu.querySelector('button:not(:disabled)')
    try {
      first?.focus({ preventScroll: true })
    } catch {
      /* focus is best-effort */
    }
  }

  _closeTrackMenu({ restoreFocus = false } = {}) {
    const menu = this._trackMenu
    if (!menu) return
    const trigger = this._trackMenuTrigger
    const wasOpen = !menu.hidden
    menu.hidden = true
    menu.replaceChildren()
    menu.removeAttribute('aria-label')
    menu.style.left = ''
    menu.style.top = ''
    this._trackMenuTrigger = null
    if (trigger === null) return
    trigger.setAttribute('aria-expanded', 'false')
    if (!restoreFocus || !wasOpen || !trigger.isConnected || trigger.disabled) return
    try {
      trigger.focus({ preventScroll: true })
    } catch {
      /* focus is best-effort */
    }
  }

  _positionTrackMenu(trigger) {
    const menu = this._trackMenu
    const rect = trigger.getBoundingClientRect()
    menu.style.left = '0px'
    menu.style.top = '0px'
    const box = menu.getBoundingClientRect()
    const margin = 8
    let top = rect.bottom + 4
    if (top + box.height > window.innerHeight - margin) top = rect.top - box.height - 4
    top = Math.max(margin, top)
    const left = Math.max(margin, Math.min(rect.right - box.width, window.innerWidth - box.width - margin))
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`
  }

  _onTrackMenuKeydown(event) {
    const menu = this._trackMenu
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      this._closeTrackMenu({ restoreFocus: true })
      return
    }
    if (event.key === 'Tab') {
      this._closeTrackMenu()
      return
    }
    const options = [...menu.querySelectorAll('button:not(:disabled)')]
    if (options.length === 0) return
    if (event.key === 'Home') {
      event.preventDefault()
      options[0].focus()
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      options[options.length - 1].focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const active = this.shadowRoot.activeElement ?? document.activeElement
    const current = options.indexOf(active)
    const next = event.key === 'ArrowDown'
      ? (current < 0 ? 0 : (current + 1) % options.length)
      : (current < 0 ? options.length - 1 : (current - 1 + options.length) % options.length)
    options[next].focus()
  }

  _render() {
    const root = this._root
    const state = this._state
    const locked = !!state.busy
    this._closeTrackMenu()
    root.replaceChildren()
    clearTimeout(this._noticeTimer)
    if (!state.config) {
      if (state.error) root.append(h('div', { class: 'err', role: 'alert' }, state.error), h('button', { onclick: () => this._load() }, '重新加载'))
      else root.append(h('div', { class: 'skeleton', role: 'status' }, '正在加载曲库…'))
      this._syncStudioHost()
      return
    }
    const tab = (page, label) => {
      const current = this._page === page && !state.editor
      return h('button', { type: 'button', disabled: locked, 'aria-current': current ? 'page' : null,
        onclick: () => { if (!current) this._navigate(page) } }, label)
    }
    const tabs = [tab('library', '曲库'), tab('settings', '设置')]
    root.append(h('header', { class: 'bar mast' },
      h('strong', { class: 'brand' }, h('span', { class: 'art logo' }, glyph('wave')), 'DClilt'),
      h('nav', { 'aria-label': 'DClilt' }, ...tabs)))
    if (state.error && !state.editor) root.append(h('div', { class: 'err', role: 'alert' }, state.error))
    if (state.notice) {
      const toast = h('div', { class: 'notice row', role: 'status' }, glyph('check'), state.notice)
      root.append(toast)
      this._noticeTimer = setTimeout(() => { toast.remove(); state.notice = '' }, 3800)
    }
    if (state.editor) {
      if (state.editor.mode === 'create') root.append(this._steps(3))
      root.append(this._renderEditor())
    } else if (this._page === 'settings') root.append(this._renderSettings())
    else if (this._page === 'import') root.append(...this._renderImport())
    else {
      root.append(this._renderLibrary())
      const list = root.querySelector('.songs')
      if (list) list.scrollTop = this._listTop
    }
    this._syncStudioHost()
  }

  _renderLibrary() {
    const { songs, busy, caps } = this._state
    const locked = !!busy
    const add = h('button', { class: 'primary row', disabled: locked, title: '选择文件、确认旋律与分句后保存到曲库', onclick: () => this._navigate('import') }, glyph('plus'), '导入曲谱并分句')
    const count = h('span', { class: 'count', role: 'status' })
    const title = h('div', { class: 'bar' }, h('h2', null, '我的曲库', count), songs.length ? add : null)
    if (!songs.length) {
      count.textContent = '0'
      return h('div', { class: 'library' }, title, h('div', { class: 'empty' }, h('span', { class: 'art' }, glyph('notes')), h('strong', null, '曲库还是空的'),
        h('span', { class: 'hint' }, '导入曲谱，选择旋律并确认分句后保存到曲库。'), add))
    }
    const canExport = typeof this._transportUsed?.exportSong === 'function'
    const canScore = caps?.songEditor?.scoreEditor === true
    const list = h('div', { class: 'songs', onscroll: () => {
      if (list.isConnected) this._listTop = list.scrollTop
      this._closeTrackMenu()
    } })
    const rows = songs.map(song => {
      const hash = Array.from(song.id).reduce((n, c) => (n * 31 + c.codePointAt(0)) >>> 0, 0)
      const meta = [`${song.lines} 句`, `${song.notes} 音符`, `${fmt(song.durationSec, 1)} 秒`,
        song.segmentation === 'manual' && '手动分句', song.annotations > 0 && `${song.annotations} 条注释`,
        song.variants > 0 && `${song.variants} 个变体`].filter(Boolean).join(' · ')
      const more = h('button', {
        type: 'button', class: 'flat track-more', disabled: locked, dataset: { song: song.id },
        'aria-label': `曲目操作：${song.title}`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', title: '曲目操作',
      }, glyph('more'))
      const items = [
        { label: '分句编辑', run: () => { void this._openSong(song.id) } },
        canScore ? { label: '乐谱编辑', run: () => { void this._openStudio({ kind: 'song', id: song.id }) } } : null,
        canExport ? { label: '导出 MIDI', run: () => { void this._exportSong(song.id, song.title) } } : null,
        { separator: true },
        { label: '删除曲目', danger: true, run: () => { void this._deleteSong(song.id, song.title) } },
      ]
      more.onclick = () => {
        if (this._trackMenuTrigger === more && !this._trackMenu.hidden) this._closeTrackMenu()
        else this._openTrackMenu(more, song, items)
      }
      more.onkeydown = (event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        this._openTrackMenu(more, song, items)
      }
      return h('div', { class: 'track' },
        h('div', { class: 'track-main' },
          h('span', { class: 'art', style: { '--tone': String([253,204,157,337,30,187][hash % 6]) } }, glyph(hash % 2 ? 'wave' : 'notes')),
          h('span', { class: 'track-copy' }, h('strong', null, song.title), h('span', { class: 'hint' }, meta),
            song.intro ? h('span', { class: 'hint', title: song.intro }, song.intro) : null)),
        h('div', { class: 'track-actions' }, more))
    })
    const empty = h('div', { class: 'empty' }, '没有匹配的曲目', h('button', { onclick: () => { search.value = ''; filter(); search.focus() } }, '清空搜索'))
    list.append(...rows, empty)
    const filter = () => {
      this._query = search.value
      const key = this._query.trim().toLowerCase()
      let n = 0
      rows.forEach((row, index) => {
        row.hidden = !songs[index].title.toLowerCase().includes(key)
        if (!row.hidden) n++
      })
      count.textContent = key ? `${n} / ${songs.length}` : String(n)
      empty.hidden = n > 0
    }
    const search = h('input', { type: 'search', placeholder: '搜索歌曲名称…', 'aria-label': '搜索歌曲名称', value: this._query,
      oninput: () => { list.scrollTop = this._listTop = 0; filter() } })
    filter()
    return h('div', { class: 'library' }, title, h('label', { class: 'search' }, glyph('search'), search), list)
  }

  _steps(step) {
    return h('ol', { class: 'steps' }, ['选择文件', '选择旋律', '确认分句'].map((label, i) =>
      h('li', { 'aria-current': step === i + 1 ? 'step' : null }, h('span', null, i + 1), label)))
  }

  _renderImport() {
    const state = this._state
    const { analysis, caps, busy } = state
    const locked = !!busy
    const out = [h('h2', null, '导入曲谱'), this._steps(analysis ? 2 : 1)]
    const file = h('input', { type: 'file', hidden: true, disabled: locked,
      accept: caps?.importers.flatMap(item => item.extensions).join(',') ?? '', onchange: e => this._onFile(e) })
    if (!analysis) {
      const drop = h('div', { class: 'empty drop', ondragover: e => { e.preventDefault(); drop.classList.add('hover') },
        ondragleave: () => drop.classList.remove('hover'), ondrop: e => {
          e.preventDefault()
          drop.classList.remove('hover')
          if (!locked) this._onFile({ target: { files: e.dataTransfer.files } })
        } }, glyph('upload'), h('strong', { role: 'status' }, locked ? `正在分析 ${state.fileName}…` : '将曲谱文件拖到这里'),
        file, h('button', { class: 'primary', disabled: locked, onclick: () => file.click() }, '选择文件'),
        h('span', { class: 'hint' }, caps?.importers.map(item => item.label).join(' · ')))
      return [...out, drop]
    }
    const { meta, candidates } = analysis
    out.push(h('div', { class: 'hint' }, `${analysis.name} · ${analysis.importerLabel} · ${meta.bpm} BPM · ${meta.meter.join('/')} · ${fmt(meta.durationSec, 1)} 秒`))
    if (!candidates.length) out.push(h('div', { role: 'alert' }, '没有找到可用旋律，请重新选择文件。'))
    const next = h('button', { class: 'primary', disabled: locked || state.candidateId == null,
      onclick: () => this._pickCandidate(state.candidateId) }, locked ? '正在读取…' : '下一步')
    for (const row of candidates) {
      const info = candidateTitle(row)
      out.push(h('label', { class: 'candidate' },
        h('input', { type: 'radio', name: 'melody', checked: state.candidateId === row.id, disabled: locked,
          onchange: () => { state.candidateId = row.id; next.disabled = false } }),
        h('span', null, h('strong', null, row.label),
          h('span', { class: 'hint' }, `${row.notes} 音符 · ${row.low}–${row.high} · 单声部 ${Math.round(row.monophonicRatio * 100)}% · ${row.lyrics || 0} 个歌词音节`),
          info && h('span', { class: 'hint' }, info))))
    }
    if (candidates.length) out.push(this._candidateStats(candidates))
    out.push(h('div', { class: 'bar' }, h('button', { disabled: locked, onclick: () => this._navigate('import') }, '重新选文件'), next))
    return out
  }

  _candidateStats(candidates) {
    return h('details', { class: 'candidate-table' }, h('summary', null, '查看旋律参数'), h('table', null,
      h('thead', null, h('tr', null, ['候选', '和弦', '中位', '音/秒', '均长', '时段', '停顿'].map(label => h('th', null, label)))),
      h('tbody', null, candidates.map(row => h('tr', null, [row.label,
        typeof row.chordShare === 'number' ? `${Math.round(row.chordShare * 100)}%` : '—', row.medianPitch ?? '—', fmt(row.density, 1),
        typeof row.meanBeats === 'number' ? `${fmt(row.meanBeats, 1)}拍` : '—',
        typeof row.startBeat === 'number' ? `${row.startBeat}–${row.endBeat}` : '—',
        typeof row.longestGapBeats === 'number' ? `${fmt(row.longestGapBeats, 1)}拍` : '—'].map(value => h('td', null, value)))))))
  }


  _editorLines() {
    return this._state.editor === null ? [] : linesFromBreaks(this._state.editor)
  }

  _renderEditor() {
    const state = this._state
    const editor = state.editor
    const lines = linesFromBreaks(editor)
    const active = this._activeLine(lines)
    const filled = lines.reduce((sum, line) => sum + line.filled, 0)
    const locked = state.busy !== ''
    const button = (label, onclick, props = {}) => h('button', { type: 'button', disabled: locked, onclick, ...props }, label)
    const syllables = splitSyllables(state.batch ?? '', editor.language ?? DEFAULT_LANGUAGE)
    // Draft updates keep originalBreaks by reference. Reopen disclosures only for the same draft.
    const previous = this._phraseDraft === editor.originalBreaks ? this._editorEl : null
    const sameLine = previous && this._phraseFirst === active?.first
    const wasOpen = (selector) => previous?.querySelector(selector)?.open ?? false
    this._phraseDraft = editor.originalBreaks
    this._phraseFirst = active?.first

    const titleEl = h('h2', { class: 'editor-title', id: 'svs-editor-title', tabIndex: -1 }, editor.title || '未命名曲目')
    const headHint = h('div', { class: 'hint', style: { marginTop: '4px' } }, editorHeadHint(editor, lines))
    const filledEl = h('div', { class: 'hint' }, `已填歌词 ${filled} / ${editor.notes.length} 音`)
    const lineList = h('div', { class: 'line-list phrase-list', role: 'group', 'aria-label': '歌词分句' })
    const activeHeading = active === undefined
      ? null
      : h('h4', { tabIndex: -1, onfocus: (event) => event.target.scrollIntoView?.({ block: 'nearest' }) }, `第 ${active.i} 句`)
    const footerStatus = h('span', { class: 'hint', role: 'status' }, this._status(editor))

    const closeButton = button(this._dirty() ? '取消' : '关闭', () => this._closeEditor())
    const saveButton = button(editor.mode === 'create' ? '保存到曲库' : '保存修改', () => this._save(), { class: 'primary' })
    saveButton.disabled = locked || editor.notes.length === 0 || !editor.title.trim()
      || Boolean(state.batch?.trim()) || Boolean(state.lineBatch?.trim()) || (editor.mode === 'edit' && !this._dirty())

    const lineTools = active === undefined ? null : h('div', { class: 'row line-tools' },
      h('div', null,
        activeHeading,
        h('div', { class: 'hint' }, `${active.notes} 音 · 音符 ${active.first + 1}–${active.last + 1}`),
        h('label', { class: 'hint line-language' }, '本句语言 ',
          h('select', {
            disabled: locked, value: this._lineLanguageValue(active),
            'aria-label': `第 ${active.i} 句语言`,
            onchange: (event) => this._onLineLanguage(active, event.target.value),
          },
          h('option', { value: '' }, `跟随歌曲（${languageLabel(editor.language ?? DEFAULT_LANGUAGE)}）`),
          this._languageChoices().filter((code) => code !== (editor.language ?? DEFAULT_LANGUAGE))
            .map((code) => h('option', { value: code }, languageLabel(code))))),
      ),
      active.i > 1 ? h('div', { class: 'row', 'aria-label': '调整句界', role: 'group' },
        button('合并到上一句', () => this._mergeLine(active)),
        button('句首前移', () => this._shiftBoundary(-1), { disabled: locked || lines[active.i - 2].notes <= 1 }),
        button('句首后移', () => this._shiftBoundary(1), { disabled: locked || active.notes <= 1 }),
      ) : null,
    )

    let composer = null
    let composerInput = null
    let composerStatus = null
    let applyBatchButton = null
    if (state.batch !== null) {
      composerInput = h('input', {
        type: 'text', disabled: locked, value: state.batch,
        placeholder: '例如：晚风吹过旧站台 / la la la la la',
        'aria-label': '整篇歌词',
        oninput: (event) => this._onBatchInput(event.target.value),
        onkeydown: (event) => {
          if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
          if (splitSyllables(this._state.batch ?? '', editor.language ?? DEFAULT_LANGUAGE).length === editor.notes.length) this._applyBatch()
        },
      })
      composerStatus = h('div', { class: 'hint', role: 'status' },
        `${syllables.length} / ${editor.notes.length} 个音节 · ${splitHint(editor.language ?? DEFAULT_LANGUAGE)}`)
      applyBatchButton = button('套用到全曲', () => this._applyBatch(), {
        disabled: locked || syllables.length !== editor.notes.length,
      })
      composer = h('div', { class: 'composer', id: 'svs-lyrics-composer' },
        h('label', { class: 'field' }, '整篇歌词', composerInput),
        composerStatus,
        h('div', { class: 'row' }, applyBatchButton, button('取消填词', () => this._cancelBatch())),
      )
    }

    let lineComposer = null
    let lineComposerInput = null
    let lineComposerStatus = null
    let applyLineBatchButton = null
    if (active !== undefined && state.lineBatch !== null) {
      const activeLanguage = this._lineInputLanguage(active)
      const lineSyllables = splitSyllables(state.lineBatch, activeLanguage)
      lineComposerInput = h('input', {
        type: 'text', disabled: locked, value: state.lineBatch,
        placeholder: '例如：晚风轻轻 / la la la la',
        'aria-label': '整行歌词',
        oninput: (event) => this._onLineBatchInput(event.target.value),
        onkeydown: (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            void this._cancelLineBatch()
            return
          }
          if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
          if (splitSyllables(this._state.lineBatch ?? '', activeLanguage).length === active.notes) this._applyLineBatch()
        },
      })
      lineComposerStatus = h('div', { class: 'hint', role: 'status' },
        `${lineSyllables.length} / ${active.notes} 个音节 · ${splitHint(activeLanguage)}`)
      applyLineBatchButton = button('套用到本句', () => this._applyLineBatch(), {
        disabled: locked || lineSyllables.length !== active.notes,
      })
      lineComposer = h('div', { class: 'composer line-composer', id: 'svs-line-lyrics-composer' },
        h('label', { class: 'field' }, `第 ${active.i} 句歌词`, lineComposerInput),
        lineComposerStatus,
        h('div', { class: 'row' }, applyLineBatchButton, button('取消填词', () => this._cancelLineBatch())),
      )
    }

    const activeAnnotations = active === undefined
      ? []
      : (editor.annotations ?? []).filter((annotation) => Number(annotation.line) === active.i)
    const annotationRows = activeAnnotations.map((annotation) => h('div', { class: 'annotation-row', key: annotation.id },
      h('input', {
        type: 'text', maxLength: MAX_ANNOTATION_TEXT, disabled: locked, value: annotation.text,
        placeholder: '例如：副歌加强气息，句尾渐弱',
        'aria-label': `注释 ${annotation.id} 内容`,
        oninput: (event) => this._setAnnotationText(annotation.id, event.target.value),
      }),
      button('删除', () => this._removeAnnotation(annotation.id), {
        class: 'split', 'aria-label': `删除注释 ${annotation.id}`,
      }),
    ))
    const annotationSection = active === undefined ? null : h('div', { class: 'annotations' },
      h('span', { class: 'hint' }, '演唱或段落提示会保存在曲目里，不直接参与合成。'),
      ...annotationRows,
      annotationRows.length === 0 ? h('div', { class: 'annotation-empty' }, '这一句还没有注释。') : null,
      h('div', { class: 'row' }, button('添加注释', () => this._addAnnotation(active))),
    )

    let gapInput = null
    let gapPreview = null
    let applyGapButton = null
    let gapRow = null
    if (state.autoToolsOpen) {
      gapInput = h('input', {
        type: 'number', min: '0.01', step: 'any', style: { width: '76px' }, disabled: locked,
        'aria-label': '静音阈值（拍）', value: String(editor.gapBeats), oninput: (event) => this._onGapInput(event.target.value),
      })
      gapPreview = h('span', { class: 'hint', role: 'status' })
      applyGapButton = button('应用分句', () => this._changeBreaks(breaksAtGaps(editor.notes, Number(gapInput.value))))
      gapRow = h('div', { class: 'row tool-row', id: 'svs-auto-tools' },
        h('label', null, '静音阈值（拍） ', gapInput), gapPreview, applyGapButton)
    }
    const undoButton = button('撤销上次分句', () => this._undoBreaks(), {
      disabled: locked || state.previousBreaks === null,
      title: state.previousBreaks === null ? '仅支持撤销最近一次分句调整' : '撤销最近一次分句调整',
    })
    const autoButton = button('按静音自动分句', () => this._toggleAutoTools(), {
      'aria-expanded': String(state.autoToolsOpen), 'aria-controls': 'svs-auto-tools',
    })
    const fillButton = button('整篇填词', () => this._beginBatch(), {
      disabled: locked || state.batch !== null,
      'aria-expanded': String(state.batch !== null), 'aria-controls': 'svs-lyrics-composer',
    })
    const bpmButton = button('调整 BPM', () => this._toggleBpm(), {
      'aria-expanded': String(state.bpmOpen), 'aria-controls': 'svs-bpm-tools',
    })
    let bpmInput = null
    let bpmHint = null
    let applyBpmButton = null
    let bpmRow = null
    if (state.bpmOpen) {
      bpmInput = h('input', {
        type: 'number', min: String(MIN_BPM), max: String(MAX_BPM), step: '1', style: { width: '76px' },
        disabled: locked, value: state.bpmDraft, 'aria-label': 'BPM',
        oninput: (event) => this._onBpmInput(event.target.value),
        onkeydown: (event) => {
          if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
          event.preventDefault()
          this._applyBpm()
        },
      })
      bpmHint = h('span', { class: 'hint', role: 'status' })
      applyBpmButton = button('应用 BPM', () => this._applyBpm())
      bpmRow = h('div', { class: 'row tool-row', id: 'svs-bpm-tools' },
        h('label', null, 'BPM ', bpmInput), bpmHint, applyBpmButton,
        button('取消调整', () => this._cancelBpm()))
    }
    const toolbar = h('div', { class: 'editor-toolbar' },
      h('div', { class: 'row toolbar-actions', role: 'toolbar', 'aria-label': '歌词工具栏' },
        autoButton, fillButton, bpmButton, undoButton),
      gapRow,
      bpmRow,
      composer,
    )
    for (const line of lines) {
      lineList.append(this._lineButton(line, active, locked))
      if (line !== active) continue
      lineList.append(h('div', { class: 'line-work', id: 'svs-current-phrase' },
        lineTools,
        this._renderSplitPicker(active, locked),
        lineComposer,
        h('details', { class: 'phrase-annotations', open: sameLine && wasOpen('.phrase-annotations') },
          h('summary', null, `演唱注释 · ${annotationRows.length}`), annotationSection,
        ),
      ))
    }

    const section = h('section', { class: 'editor phrasing', 'aria-labelledby': 'svs-editor-title' },
      h('header', { class: 'editor-head' },
        h('div', null,
          h('div', { class: 'eyebrow' }, editor.mode === 'create' ? '导入新曲目' : '编辑曲目'),
          titleEl,
          headHint,
        ),
        filledEl,
      ),
      h('details', { class: 'song-fields', open: !editor.title.trim() || wasOpen('.song-fields') },
        h('summary', { class: 'hint' }, editor.mode === 'create' ? '曲目信息与移调' : '曲目信息'),
        h('div', { class: 'row' },
          h('label', { class: 'field grow' }, '歌曲标题',
            h('input', {
              type: 'text', maxLength: MAX_TITLE, disabled: locked, value: editor.title,
              oninput: (event) => this._onTitleInput(event.target.value),
            })),
          h('label', { class: 'field grow' }, '简介（可选）',
            h('input', {
              type: 'text', maxLength: MAX_INTRO, disabled: locked, value: editor.intro,
              oninput: (event) => this._onIntroInput(event.target.value),
            })),
          h('label', { class: 'field' }, '演唱语言',
            h('select', {
              disabled: locked, value: editor.language ?? DEFAULT_LANGUAGE, 'aria-label': '演唱语言',
              onchange: (event) => this._onLanguageInput(event.target.value),
            }, this._languageChoices().map((code) => h('option', { value: code }, languageLabel(code))))),
          editor.mode === 'create' ? h('label', { class: 'field' }, '移调（半音）',
            h('select', {
              disabled: locked, value: String(editor.transpose),
              onchange: (event) => this._changeTranspose(Number(event.target.value)),
            }, Array.from({ length: TRANSPOSE_MAX - TRANSPOSE_MIN + 1 }, (_, index) => TRANSPOSE_MIN + index)
              .map((value) => h('option', { value: String(value) }, value > 0 ? `+${value}` : String(value))))) : null,
        ),
      ),
      editor.notes.length === 0
        ? h('div', { class: 'line-work' }, '这条旋律没有可编辑的音符。')
        : [toolbar, lineList],
      state.error === '' ? null : h('div', { class: 'err editor-error', role: 'alert' }, state.error),
      h('footer', { class: 'editor-foot' },
        footerStatus,
        h('div', { class: 'row' }, closeButton, saveButton),
      ),
    )

    this._editorEl = section
    this._editorTitle = titleEl
    this._headHint = headHint
    this._filledEl = filledEl
    this._lineList = lineList
    this._activeHeading = activeHeading
    this._footerStatus = footerStatus
    this._closeButton = closeButton
    this._saveButton = saveButton
    this._composerInput = composerInput
    this._composerStatus = composerStatus
    this._applyBatchButton = applyBatchButton
    this._lineComposerInput = lineComposerInput
    this._lineComposerStatus = lineComposerStatus
    this._applyLineBatchButton = applyLineBatchButton
    this._gapInput = gapInput
    this._gapPreview = gapPreview
    this._applyGapButton = applyGapButton
    this._bpmInput = bpmInput
    this._bpmHint = bpmHint
    this._applyBpmButton = applyBpmButton
    this._annotationSection = annotationSection
    if (gapInput !== null) this._refreshGap()
    if (bpmInput !== null) this._refreshBpm()
    return section
  }

  _renderSplitPicker(active, locked) {
    const { first, last } = active
    const state = this._state
    const { editor } = state
    const batching = state.batch !== null || state.lineBatch !== null
    const idleHint = last === first
      ? '仅有一个音符，点击选中后再次点击可修改单字。'
      : '点击字符选中：非句首可拆句，再次点击可修改单字。'
    const preview = h('span', { class: 'hint', role: 'status' }, idleHint)
    let selected = null
    let editing = null
    const apply = h('button', {
      type: 'button', disabled: true, onclick: () => { if (selected !== null && selected > first) this._splitNote(selected) },
    }, '确认拆分')
    const strip = h('div', { class: 'phrase-strip', role: 'group', 'aria-label': `第 ${active.i} 句歌词字符` })
    const buttons = []

    const syncButton = (index) => {
      const btn = buttons[index - first]
      if (!btn) return
      const note = editor.notes[index]
      const text = noteLyric(this._state.editor, index).trim() || note.pitch
      btn.textContent = text
      btn.setAttribute('aria-label', `${index === first ? '当前句首' : '从此拆分'}，音符 ${index + 1}，${text}`)
    }

    const updatePreview = () => {
      if (editing !== null) {
        const note = editor.notes[editing]
        preview.textContent = `正在修改第 ${editing + 1} 音（${note.pitch}）· Enter 或失焦保存，Esc 取消`
        apply.disabled = true
        return
      }
      if (selected === null) {
        preview.textContent = idleHint
        apply.disabled = true
        return
      }
      if (selected === first) {
        preview.textContent = `已选中句首第 ${first + 1} 音 · 再次点击可修改单字`
        apply.disabled = true
        return
      }
      preview.textContent = `第 ${selected + 1} 音起另分一句 · 前句 ${selected - first} 音，后句 ${last - selected + 1} 音 · 再次点击可修改单字`
      apply.disabled = locked || batching
    }

    const choose = (index) => {
      if (selected !== null && buttons[selected - first]) {
        buttons[selected - first].setAttribute('aria-pressed', 'false')
      }
      selected = index
      if (selected !== null && buttons[selected - first]) {
        buttons[selected - first].setAttribute('aria-pressed', 'true')
      }
      updatePreview()
    }

    const startEdit = (index) => {
      if (locked || batching || editing === index) return
      const btn = buttons[index - first]
      if (!btn || !btn.isConnected) return
      choose(index)
      editing = index
      const note = editor.notes[index]
      const initialValue = noteLyric(this._state.editor, index)
      let finished = false
      const finish = (revert, refocus) => {
        if (finished) return
        finished = true
        if (revert) this._onNoteInput(index, initialValue)
        editing = null
        syncButton(index)
        if (input.isConnected) input.replaceWith(btn)
        updatePreview()
        if (refocus) {
          try {
            btn.focus({ preventScroll: true })
          } catch {
            /* focus is best-effort */
          }
        }
      }
      const input = h('input', {
        type: 'text',
        class: 'phrase-char-input',
        value: initialValue,
        placeholder: note.pitch,
        'aria-label': `音符 ${index + 1}（${note.pitch}）歌词`,
        oninput: (event) => this._onNoteInput(index, event.target.value),
        onkeydown: (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            finish(true, true)
            return
          }
          if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault()
            finish(false, true)
          }
        },
        onblur: () => finish(false, false),
      })
      btn.replaceWith(input)
      updatePreview()
      try {
        input.focus({ preventScroll: true })
        input.select()
      } catch {
        /* focus is best-effort */
      }
    }

    strip.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && editing === null && selected !== null) {
        event.preventDefault()
        choose(null)
      }
    })

    for (let i = first; i <= last; i++) {
      const note = editor.notes[i]
      const text = noteLyric(editor, i).trim() || note.pitch
      let wasFocusedOnPointerDown = false
      const btn = h('button', {
        type: 'button',
        class: i === first ? 'phrase-char' : 'phrase-char can-split',
        disabled: locked || batching,
        'aria-pressed': 'false',
        'aria-label': `${i === first ? '当前句首' : '从此拆分'}，音符 ${i + 1}，${text}`,
        title: `#${i + 1} · ${note.pitch} · ${note.dur} 拍 · 选中后再次点击修改单字`,
        onmousedown: () => {
          wasFocusedOnPointerDown = this.shadowRoot.activeElement === btn
        },
        onclick: () => {
          const alreadyFocused = wasFocusedOnPointerDown || selected === i
          wasFocusedOnPointerDown = false
          if (alreadyFocused) {
            startEdit(i)
          } else {
            choose(i)
          }
        },
      }, text)
      buttons.push(btn)
      strip.append(btn)
    }

    const lineFillButton = h('button', {
      type: 'button',
      class: 'phrase-fill-btn',
      disabled: locked || state.lineBatch !== null,
      'aria-expanded': String(state.lineBatch !== null),
      'aria-controls': 'svs-line-lyrics-composer',
      onclick: () => this._beginLineBatch(),
    }, '整行填词')

    return [
      h('div', { class: 'phrase-row' }, strip, lineFillButton),
      h('div', { class: 'row line-tools' }, preview, last > first ? apply : null),
    ]
  }

  _lineButton(line, active, locked) {
    const language = lineOverrideLanguage(this._state.editor, line)
    return h('button', {
      type: 'button', class: 'line-choice', disabled: locked,
      'data-line-first': String(line.first),
      'aria-current': active !== undefined && active.first === line.first ? 'true' : undefined,
      'aria-expanded': String(line.first === active?.first),
      'aria-controls': line.first === active?.first ? 'svs-current-phrase' : undefined,
      'aria-label': `第 ${line.i} 句，${line.filled} / ${line.notes} 音已填，${line.lyric || '未填歌词'}${language === '' ? '' : `，语言 ${language}`}${line.annotationCount > 0 ? `，${line.annotationCount} 条注释` : ''}`,
      onclick: () => {
        if (active !== undefined && active.first === line.first) {
          void this._collapseLine(line.first)
          return
        }
        void this._selectLine(line.first)
      },
    },
      h('span', null, String(line.i).padStart(2, '0')),
      h('span', { class: 'line-preview', title: line.lyric }, line.lyric || '未填歌词'),
      h('span', { class: 'hint line-count' },
        `${line.filled}/${line.notes} 音 · ${fmt(line.start * 60 / this._state.editor.bpm, 1)} 秒` +
        (language === '' ? '' : ` · 语言 ${language}`) +
        (line.annotationCount > 0 ? ` · ${line.annotationCount} 注` : '')),
    )
  }

  _renderSettings() {
    const state = this._state
    const locked = state.busy !== ''
    const edit = this._ensureSettingsEdit()
    const voicebanks = state.voicebanks
    const activeProvider = edit.providers.find((p) => p.id === edit.activeProvider) ?? edit.providers[0]
    const activeVoicebank = voicebanks.find((bank) => bank.id === (activeProvider?.singer ?? ''))
    const speakers = activeVoicebank?.speakers ?? []
    const pending = h('span', { class: 'hint', role: 'status' })
    const save = h('button', { type: 'submit', class: 'primary' }, state.busy === 'config' ? '保存中…' : '保存设置')
    const updateStatus = () => {
      const dirty = this._settingsDirty()
      pending.textContent = dirty && !locked ? '有未保存的修改' : ''
      save.disabled = locked || !dirty
    }
    updateStatus()
    const field = (label, control) => h('label', { class: 'pref-field' }, label, control)
    const providerCards = edit.providers.map((provider) => this._renderProviderCard(provider, edit, locked, updateStatus, field))
    const addProvider = h('button', {
      type: 'button', disabled: locked,
      onclick: () => { this._addProvider(); this._render() },
    }, '添加服务商')
    const voicebankCard = this._renderVoicebankCard(edit, activeProvider, voicebanks, speakers, locked, updateStatus)
    const advanced = h('details', { class: 'pref-card', open: this._settingsOpen },
      h('summary', null, '高级设置'),
      h('div', { class: 'pref-stack' },
        h('div', { class: 'pref-grid' },
          field('并发句数（1–16）', h('input', {
            type: 'number', min: 1, max: 16, required: true, disabled: locked, value: edit.synthConcurrency,
            oninvalid: () => { advanced.open = true },
            oninput: (event) => { edit.synthConcurrency = event.target.value === '' ? '' : Number(event.target.value); updateStatus() },
          })),
          field('每句重试次数（0–5）', h('input', {
            type: 'number', min: 0, max: 5, required: true, disabled: locked, value: edit.synthRetries,
            oninvalid: () => { advanced.open = true },
            oninput: (event) => { edit.synthRetries = event.target.value === '' ? '' : Number(event.target.value); updateStatus() },
          }))),
        h('span', { class: 'hint' }, '仅在限流、超时或服务端错误时重试。')),
    )
    advanced.addEventListener('toggle', () => { if (advanced.isConnected) this._settingsOpen = advanced.open })
    return h('form', { class: 'preferences', onsubmit: (event) => {
      event.preventDefault()
      if (!save.disabled) void this._saveConfig()
    } },
      h('h2', null, '合成设置'),
      ...providerCards,
      h('div', { class: 'pref-row' }, addProvider),
      voicebankCard,
      this._renderRuntimeCard(locked),
      this._renderMediaCacheCard(edit, locked, updateStatus, field),
      advanced,
      h('div', { class: 'pref-row' }, pending, save))
  }

  _renderProviderCard(provider, edit, locked, updateStatus, field) {
    const state = this._state
    const isActive = provider.id === edit.activeProvider
    const tokenStatus = provider.clearToken
      ? '保存后清除凭证'
      : (provider.tokenConfigured ? '已配置凭证' : '未配置凭证')
    const statusClass = provider.clearToken ? 'pref-status pref-status-warn' : 'pref-status'
    const header = h('div', { class: 'pref-row' },
      h('label', { class: 'pref-row', style: 'gap:8px;cursor:pointer' },
        h('input', {
          type: 'radio', name: 'activeProvider', disabled: locked,
          checked: isActive,
          onchange: () => {
            edit.activeProvider = provider.id
            this._render()
            void this._refreshVoicebanks(false, provider.id)
          },
        }),
        provider.builtin
          ? h('strong', null, provider.name, h('span', { class: 'pref-status', style: 'margin-left:8px' }, '内置'))
          : h('input', {
            type: 'text', disabled: locked, value: provider.name,
            style: 'font-weight:600;font-size:14px;border:none;background:transparent;padding:0;min-width:120px',
            oninput: (event) => { provider.name = event.target.value; updateStatus() },
          })),
      h('span', { class: statusClass }, tokenStatus),
      isActive ? h('span', { class: 'pref-status', style: 'background:var(--svs-fg);color:var(--svs-layer)' }, '当前使用') : null,
      !provider.builtin ? h('button', {
        type: 'button', class: 'pref-clear', disabled: locked,
        onclick: async () => {
          if (await this._confirm(`删除服务商「${provider.name}」？保存设置后生效。`, { confirmLabel: '删除', danger: true })) {
            this._removeProvider(provider.id)
            this._render()
          }
        },
      }, '删除') : null,
    )
    const baseUrlField = provider.builtin
      ? field('API 基础地址', h('div', { class: 'pref-row', style: 'gap:8px' },
        h('input', {
          type: 'text', disabled: true, value: provider.baseUrl, style: 'flex:1',
        }),
        h('a', {
          href: provider.baseUrl, target: '_blank', rel: 'noopener noreferrer',
          class: 'primary', style: 'text-decoration:none;display:inline-flex;align-items:center;padding:6px 12px;font-size:13px;border-radius:8px;white-space:nowrap',
        }, '前往官网')))
      : field('API 基础地址', h('input', {
        type: 'text', placeholder: 'https://your-dcvs-service', disabled: locked, value: provider.baseUrl,
        oninput: (event) => { provider.baseUrl = event.target.value; updateStatus() },
      }))
    const protocolField = field('协议', h('select', {
      disabled: true, value: 'dcsvs',
    }, h('option', { value: 'dcsvs' }, 'DCSVS')))
    const tokenInput = h('input', {
      type: 'password', autocomplete: 'new-password', disabled: locked, value: provider.tokenInput,
      placeholder: provider.tokenConfigured ? '留空保留现有凭证，输入新值可替换' : '输入 API Token',
      oninput: (event) => { provider.tokenInput = event.target.value; updateStatus() },
    })
    const tokenRow = h('div', { class: 'pref-row' },
      h('span', { class: 'hint' }, '凭证保存在服务端配置文件中，保存后不回传。'),
      provider.tokenConfigured && !provider.clearToken ? h('button', {
        type: 'button', class: 'pref-clear', disabled: locked,
        onclick: () => { provider.clearToken = true; provider.tokenInput = ''; updateStatus(); this._render() },
      }, '清除凭证') : null,
      provider.clearToken ? h('button', {
        type: 'button', disabled: locked,
        onclick: () => { provider.clearToken = false; updateStatus(); this._render() },
      }, '撤销清除') : null,
    )
    return h('section', { class: 'pref-card pref-stack' },
      header,
      baseUrlField,
      protocolField,
      field('API Token', tokenInput),
      tokenRow,
      this._renderQuotaMeter(provider.id),
    )
  }

  _renderVoicebankCard(edit, activeProvider, voicebanks, speakers, locked, updateStatus) {
    const state = this._state
    const providerName = activeProvider?.name ?? '服务商'
    const providerSaved = !Array.isArray(state.config?.providers)
      || state.config.providers.some((provider) => provider.id === activeProvider?.id)
    const select = (key, empty, entries, current, onselect) => {
      return h('select', {
        disabled: locked, value: current ?? '',
        onchange: (event) => {
          if (activeProvider) {
            activeProvider[key] = event.target.value
            updateStatus()
            onselect?.(event.target.value)
          }
        },
      }, h('option', { value: '' }, entries.length === 0 ? '暂无可用声库' : empty),
      entries.map(([id, text]) => h('option', { value: id }, text)))
    }
    const selectedBank = voicebanks.find((bank) => normalizeLanguage(bank?.id) === normalizeLanguage(activeProvider?.singer ?? ''))
    const singing = Array.isArray(selectedBank?.singingLanguages)
      ? selectedBank.singingLanguages.map(normalizeLanguage).filter((code) => code !== '')
      : (Array.isArray(selectedBank?.languages)
        ? selectedBank.languages.map(normalizeLanguage).filter((code) => code !== '')
        : [])
    const lexicon = Array.isArray(selectedBank?.lexiconLanguages)
      ? selectedBank.lexiconLanguages.map(normalizeLanguage).filter((code) => code !== '')
      : undefined
    const defaultLanguage = normalizeLanguage(selectedBank?.defaultLanguage) || singing[0] || DEFAULT_LANGUAGE
    const missingLexicon = lexicon === undefined ? [] : singing.filter((code) => !lexicon.includes(code))
    const languageHint = selectedBank === undefined ? ''
      : singing.length === 0 ? ' 该声库未声明可演唱语言，演唱前请确认声库支持所选语言。'
        : ` 可演唱语言：${singing.map(languageLabel).join('、')}（默认 ${languageLabel(defaultLanguage)}）。`
          + (missingLexicon.length === 0 ? '' : ` 缺少词典：${missingLexicon.map(languageLabel).join('、')}。`)
    return h('section', { class: 'pref-card pref-stack' },
      h('div', { class: 'pref-row' }, h('strong', null, `默认声库 · ${providerName}`),
        h('button', { type: 'button', disabled: locked || !providerSaved || state.refreshingBanks,
          title: providerSaved ? '按该服务商已保存的配置读取声库目录' : '保存设置后可读取该服务商的声库',
          onclick: () => this._refreshVoicebanks(true) },
          state.refreshingBanks ? '刷新中…' : '刷新声库')),
      h('div', { class: 'pref-grid' },
        h('label', { class: 'pref-field' }, '声库', select('singer', '选择声库',
          voicebanks.map((bank) => [bank.id, `${bank.name} · ${bank.arch}`]),
          activeProvider?.singer ?? '', (id) => {
            if (activeProvider) {
              activeProvider.engine = voicebanks.find((bank) => bank.id === id)?.arch ?? 'diffsinger'
              activeProvider.speaker = ''
              this._render()
            }
          })),
        speakers.length || (activeProvider?.speaker) ? h('label', { class: 'pref-field' }, '音色', select('speaker', '默认音色',
          speakers.map((speaker) => [String(speaker), String(speaker)]),
          activeProvider?.speaker ?? '')) : null,
      h('span', { class: 'hint', role: 'status' }, !providerSaved ? '该服务商尚未保存，保存设置后可读取声库。'
        : state.refreshingBanks ? '正在读取已保存配置的声库目录…'
          : state.voicebankError ? `声库加载失败${voicebanks.length ? '，已保留上次结果' : ''}。${state.voicebankError}`
            : voicebanks.length ? `已加载 ${voicebanks.length} 个声库（来自「${providerName}」已保存的配置）。${languageHint}`
              : `暂无可用声库，请检查「${providerName}」已保存的配置后刷新。`)),
    )
  }

  _renderQuotaMeter(providerId) {
    const entry = this._state.providerUsage?.[providerId]
    const box = h('div', { class: 'pref-meter', dataset: { provider: providerId } })
    // Shown only once the server proved it has the standard /v1/usage route.
    if (entry === undefined || entry.loading === true || entry.supported !== true) {
      box.hidden = true
      return box
    }
    box.append(...this._quotaMeterParts(entry))
    return box
  }

  _quotaMeterParts(entry) {
    const usage = entry.usage
    const head = h('div', { class: 'quota-head' },
      h('strong', { class: 'quota-title' }, '配额使用量'),
      h('div', { class: 'row' },
        typeof usage?.plan === 'string' && usage.plan !== '' ? h('span', { class: 'pref-status' }, usage.plan) : null,
        h('button', { type: 'button', onclick: () => { void this._refreshProviderUsage() } }, '刷新')))
    if (typeof entry.error === 'string' && entry.error !== '') {
      return [head, h('span', { class: 'hint' }, `配额查询失败：${entry.error}`)]
    }
    if (usage === null || typeof usage !== 'object') {
      return [head, h('span', { class: 'hint' }, '配额用量暂不可用。')]
    }
    const unit = typeof usage.unit === 'string' && usage.unit !== '' ? usage.unit : 'credit'
    const stats = this._quotaStatsLine(usage)
    if (usage.unlimited) {
      return [head,
        h('span', { class: 'quota-line' }, h('span', null, `不限量（本周期已用 ${fmtQuotaAmount(usage.usedCredits)} ${unit}）`)),
        h('div', { class: 'quota-grid' }, this._quotaOtherCell(usage, unit)),
        h('span', { class: 'hint' }, quotaWindowText(usage)),
        stats,
      ]
    }
    const credits = typeof usage.credits === 'number' && Number.isFinite(usage.credits) ? usage.credits : 0
    const used = typeof usage.usedCredits === 'number' && Number.isFinite(usage.usedCredits) ? usage.usedCredits : 0
    const grant = typeof usage.grantCredits === 'number' && Number.isFinite(usage.grantCredits) ? usage.grantCredits : 0
    // grantCredits is the remaining grant balance after window overflow, so the
    // combined budget is the plan window (never below what was spent) plus it.
    const total = Math.max(credits, used) + grant
    const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0
    const percent = Math.round(pct)
    // The plan cell reports only the plan's own allowance: once spending has
    // overflowed into the grant balance `used` exceeds `credits`, and showing
    // it as-is would read as "150 / 100".
    const planUsed = Math.min(used, credits)
    const remaining = typeof usage.remainingCredits === 'number' && Number.isFinite(usage.remainingCredits)
      ? Math.max(0, usage.remainingCredits)
      : Math.max(0, credits - planUsed)
    const period = typeof usage.periodStart === 'string' && usage.periodStart !== ''
      ? h('span', { class: 'hint' }, `${fmtQuotaTime(usage.periodStart)}${typeof usage.periodEnd === 'string' && usage.periodEnd !== '' ? ` → ${fmtQuotaTime(usage.periodEnd)}` : ''}`)
      : null
    return [
      head,
      h('div', { class: 'quota-line' },
        h('span', null, '已消耗 ', h('strong', null, `${fmtQuotaAmount(used)} / ${fmtQuotaAmount(total)} ${unit}`)),
        h('span', { class: 'hint' }, `${percent}%`)),
      h('div', {
        class: pct >= 90 ? 'quota-bar warn' : 'quota-bar',
        role: 'progressbar', 'aria-label': '配额使用量',
        'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(percent),
      }, h('span', { style: { width: `${pct}%` } })),
      h('div', { class: 'quota-grid' },
        h('div', { class: 'quota-cell' },
          h('span', { class: 'hint' }, '套餐额度'),
          h('strong', null, `${fmtQuotaAmount(planUsed)} / ${fmtQuotaAmount(credits)} ${unit}`),
          h('span', { class: 'hint' }, `剩余 ${fmtQuotaAmount(remaining)} ${unit}`)),
        this._quotaOtherCell(usage, unit),
        h('div', { class: 'quota-cell' },
          h('span', { class: 'hint' }, '配额窗口'),
          h('strong', null, quotaWindowText(usage)),
          period ?? h('span', { class: 'hint' }, '—'))),
      stats,
    ]
  }

  _quotaOtherCell(usage, unit) {
    const grant = typeof usage.grantCredits === 'number' && Number.isFinite(usage.grantCredits) ? usage.grantCredits : 0
    const expiry = typeof usage.grantExpiresAt === 'string' && usage.grantExpiresAt !== ''
      ? `${fmtQuotaTime(usage.grantExpiresAt)} 到期`
      : '永不过期'
    return h('div', { class: 'quota-cell' },
      h('span', { class: 'hint' }, '其它额度（兑换/赠予）'),
      h('strong', null, `${fmtQuotaAmount(grant)} ${unit}`),
      h('span', { class: 'hint' }, grant > 0 ? expiry : '暂无额外余额'))
  }

  _quotaStatsLine(usage) {
    const calls = typeof usage.calls === 'number' && Number.isFinite(usage.calls) ? Math.round(usage.calls) : 0
    const ok = typeof usage.ok === 'number' && Number.isFinite(usage.ok) ? Math.round(usage.ok) : 0
    const failed = typeof usage.failed === 'number' && Number.isFinite(usage.failed) ? Math.round(usage.failed) : 0
    return h('span', { class: 'hint' },
      `本窗口：${calls} 次调用（成功 ${ok} / 失败 ${failed}）· 音频 ${fmtQuotaSeconds(usage.audioSeconds)} · GPU ${fmtQuotaSeconds(usage.gpuSeconds)}`)
  }

  _renderRuntimeCard(locked) {
    const transport = this._transportUsed
    if (typeof transport?.runtimeStatus !== 'function') return null
    const state = this._state
    const info = state.runtimeInfo
    const canEnsure = typeof transport?.ensureRuntime === 'function'
    const summary = state.runtimeError !== ''
      ? `检测失败：${state.runtimeError}`
      : info === null ? '正在检测 Node 运行环境…'
        : info.ok === true ? `可用 · ${info.version || 'Node.js'}（${runtimeSourceLabel(info.source)}）`
          : `未就绪 · ${info.message || '未找到 Node.js'}`
    const busy = state.runtimeChecking === true
    const detail = info !== null && info.ok !== true && typeof info.message === 'string'
      ? info.message
      : info !== null && info.node ? String(info.node) : ''
    return h('section', { class: 'pref-card pref-stack' },
      h('div', { class: 'pref-row' },
        h('strong', null, '运行环境（Node.js）'),
        h('span', { class: info !== null && info.ok === true && state.runtimeError === '' ? 'pref-status' : 'pref-status pref-status-warn' }, busy ? '正在检测/自动补装…' : summary),
        h('button', {
          type: 'button', disabled: locked || busy || (!canEnsure && info !== null),
          onclick: () => { void this._ensureRuntime() },
        }, busy ? '处理中…' : info !== null && info.ok === true ? '重新检测' : '检测/修复运行环境'),
      ),
      h('span', { class: 'hint' }, canEnsure
        ? '缺少 Node 22.19+ 时会自动下载便携运行时到插件数据目录（升级插件不丢失，优先走国内镜像并做 SHA256 校验），下载期间请稍候。'
        : '查看当前宿主使用的 Node.js 运行环境。'),
      detail !== '' ? h('span', { class: 'hint', style: 'word-break:break-all' }, detail) : null,
    )
  }

  async _refreshRuntimeStatus() {
    const transport = this._transportUsed
    if (typeof transport?.runtimeStatus !== 'function') return
    const state = this._state
    try {
      const info = await transport.runtimeStatus()
      if (state !== this._state) return
      state.runtimeInfo = info
      state.runtimeError = ''
    } catch (error) {
      if (state !== this._state) return
      state.runtimeError = messageOf(error)
    }
    if (this.isConnected && this._page === 'settings') this._render()
  }

  async _ensureRuntime() {
    const transport = this._transportUsed
    const state = this._state
    if (state.runtimeChecking) return
    state.runtimeChecking = true
    state.runtimeError = ''
    this._render()
    try {
      const fn = typeof transport?.ensureRuntime === 'function' ? transport.ensureRuntime.bind(transport) : transport.runtimeStatus.bind(transport)
      const info = await fn()
      if (state !== this._state) return
      state.runtimeInfo = info
      state.runtimeError = ''
    } catch (error) {
      if (state !== this._state) return
      state.runtimeError = messageOf(error)
    } finally {
      if (state === this._state) {
        state.runtimeChecking = false
        if (this.isConnected && this._page === 'settings') this._render()
      }
    }
  }

  _renderMediaCacheCard(edit, locked, updateStatus, field) {
    const state = this._state
    const canReadUsage = typeof this._transportUsed?.mediaUsage === 'function'
    const canClear = typeof this._transportUsed?.clearMediaCache === 'function'
    const usage = state.mediaUsage
    const summary = state.mediaError !== ''
      ? `读取失败：${state.mediaError}`
      : usage === null ? '正在读取占用…' : `当前 ${usage.count} 个文件 · ${fmtBytes(usage.bytes)}`
    return h('section', { class: 'pref-card pref-stack' },
      h('div', { class: 'pref-row' },
        h('strong', null, '音频缓存'),
        canReadUsage ? h('span', { class: state.mediaError !== '' ? 'pref-status pref-status-warn' : 'pref-status' }, summary) : null,
        canClear ? h('button', {
          type: 'button', disabled: locked || (canReadUsage && (usage === null || usage.count === 0)),
          onclick: async () => {
            if (!(await this._confirm('清空本地全部已缓存的音频？已发送的音频不受影响，但旧的播放链接会失效。', { confirmLabel: '清理', danger: true }))) return
            void this._clearMedia()
          },
        }, state.busy === 'cache' ? '清理中…' : '清理缓存') : null),
      h('div', { class: 'pref-grid' },
        field('自动清理阈值（MB）', h('input', {
          type: 'number', min: 1, required: true, disabled: locked, value: edit.mediaCacheLimitMB,
          oninput: (event) => { edit.mediaCacheLimitMB = event.target.value === '' ? '' : Number(event.target.value); updateStatus() },
        }))),
      h('span', { class: 'hint' }, '合成的音频缓存在本地 media 目录；占用超过阈值时自动删除最旧的文件。'),
    )
  }

  _ensureSettingsEdit() {
    const state = this._state
    if (state.settingsEdit !== null) return state.settingsEdit
    const config = state.config ?? {}
    state.settingsEdit = this._settingsEditFromConfig(config)
    return state.settingsEdit
  }

  _settingsEditFromConfig(config) {
    const providers = (config.providers ?? []).map((p) => ({
      ...p,
      tokenInput: '',
      clearToken: false,
    }))
    return {
      activeProvider: config.activeProvider ?? 'dcsynth',
      providers,
      synthConcurrency: config.synthConcurrency ?? 3,
      synthRetries: config.synthRetries ?? 2,
      mediaCacheLimitMB: config.mediaCacheLimitMB ?? 512,
    }
  }

  _settingsPatch() {
    const edit = this._ensureSettingsEdit()
    const providers = edit.providers.map((p) => {
      const entry = {
        id: p.id,
        name: p.name,
        protocol: p.protocol ?? 'dcsvs',
        baseUrl: p.baseUrl ?? '',
        singer: p.singer ?? '',
        engine: p.engine ?? 'diffsinger',
        speaker: p.speaker ?? '',
      }
      if (p.tokenInput?.trim()) entry.token = p.tokenInput.trim()
      if (p.clearToken) entry.clearToken = true
      return entry
    })
    return {
      activeProvider: edit.activeProvider,
      providers,
      synthConcurrency: typeof edit.synthConcurrency === 'number' ? edit.synthConcurrency : undefined,
      synthRetries: typeof edit.synthRetries === 'number' ? edit.synthRetries : undefined,
      mediaCacheLimitMB: typeof edit.mediaCacheLimitMB === 'number' ? edit.mediaCacheLimitMB : undefined,
    }
  }

  _addProvider() {
    const edit = this._ensureSettingsEdit()
    const id = `pv_${Math.random().toString(36).slice(2, 10)}`
    edit.providers.push({
      id, builtin: false, name: '自定义服务商', protocol: 'dcsvs',
      baseUrl: '', token: '', tokenConfigured: false, tokenInput: '', clearToken: false,
      singer: '', engine: 'diffsinger', speaker: '',
    })
  }

  _removeProvider(id) {
    const edit = this._ensureSettingsEdit()
    edit.providers = edit.providers.filter((p) => p.id !== id)
    if (edit.activeProvider === id) {
      edit.activeProvider = edit.providers[0]?.id ?? 'dcsynth'
    }
  }

  /* -------------------------------------------------------------- mutations */

  _focusEditor() {
    setTimeout(() => {
      try {
        this._editorEl?.scrollIntoView({ block: 'nearest' })
        this._editorTitle?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusLineHeading() {
    setTimeout(() => {
      try {
        if (this._activeHeading?.isConnected) this._activeHeading.focus()
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusLineButton(first) {
    setTimeout(() => {
      try {
        this._lineList?.querySelector(`.line-choice[data-line-first="${first}"]`)?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusComposer() {
    setTimeout(() => {
      try {
        this._composerInput?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusLineComposer() {
    setTimeout(() => {
      try {
        this._lineComposerInput?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _refreshChrome() {
    const state = this._state
    const editor = state.editor
    if (editor === null || !this._editorEl) return
    const lines = linesFromBreaks(editor)
    const active = this._activeLine(lines)
    const locked = state.busy !== ''
    const filled = lines.reduce((sum, line) => sum + line.filled, 0)
    if (this._editorTitle) this._editorTitle.textContent = editor.title || '未命名曲目'
    if (this._headHint) this._headHint.textContent = editorHeadHint(editor, lines)
    if (this._filledEl) this._filledEl.textContent = `已填歌词 ${filled} / ${editor.notes.length} 音`
    // Preserve the expanded inputs, selection and IME composition during typing.
    if (active) this._lineList?.querySelector('.line-choice[aria-current=true]')?.replaceWith(this._lineButton(active, active, locked))
    this._refreshFooter(editor)
    this._refreshComposer()
    this._refreshLineComposer(active)
  }

  _refreshFooter(editor = this._state.editor) {
    if (editor === null) return
    if (this._footerStatus) this._footerStatus.textContent = this._status(editor)
    if (this._closeButton) this._closeButton.textContent = this._dirty() ? '取消' : '关闭'
    if (this._saveButton) {
      this._saveButton.disabled = this._state.busy !== '' || editor.notes.length === 0 || !editor.title.trim()
        || Boolean(this._state.batch?.trim()) || Boolean(this._state.lineBatch?.trim())
        || (editor.mode === 'edit' && !this._dirty())
    }
  }

  _refreshComposer() {
    const state = this._state
    const editor = state.editor
    if (state.batch === null || !this._composerStatus || editor === null) return
    const language = editor.language ?? DEFAULT_LANGUAGE
    const syllables = splitSyllables(state.batch, language)
    this._composerStatus.textContent = `${syllables.length} / ${editor.notes.length} 个音节 · ${splitHint(language)}`
    if (this._applyBatchButton) this._applyBatchButton.disabled = state.busy !== '' || syllables.length !== editor.notes.length
    this._refreshFooter(editor)
  }

  _refreshLineComposer(active = this._activeLine(this._editorLines())) {
    const state = this._state
    const editor = state.editor
    if (state.lineBatch === null || !this._lineComposerStatus || editor === null || active === undefined) return
    const language = this._lineInputLanguage(active)
    const syllables = splitSyllables(state.lineBatch, language)
    this._lineComposerStatus.textContent = `${syllables.length} / ${active.notes} 个音节 · ${splitHint(language)}`
    if (this._applyLineBatchButton) this._applyLineBatchButton.disabled = state.busy !== '' || syllables.length !== active.notes
    this._refreshFooter(editor)
  }

  _refreshGap() {
    const editor = this._state.editor
    if (editor === null || !this._gapInput) return
    const gap = Number(editor.gapBeats)
    const valid = Number.isFinite(gap) && gap >= 0.01
    const breaks = valid ? breaksAtGaps(editor.notes, gap) : []
    if (this._gapPreview) this._gapPreview.textContent = valid
      ? `当前 ${editor.breaks.length + 1} 句 → 预计 ${breaks.length + 1} 句${sameBreaks(breaks, editor.breaks) ? '（句界不变）' : ''}`
      : '静音阈值至少为 0.01 拍'
    if (this._applyGapButton) {
      this._applyGapButton.disabled = this._state.busy !== '' || !valid || sameBreaks(breaks, editor.breaks)
    }
  }

  _toggleAutoTools() {
    if (this._state.editor === null) return
    this._state.autoToolsOpen = !this._state.autoToolsOpen
    if (this._state.autoToolsOpen) {
      this._state.bpmOpen = false
      this._state.bpmDraft = ''
    }
    this._render()
  }

  _toggleBpm() {
    if (this._state.editor === null) return
    const open = !this._state.bpmOpen
    this._state.bpmOpen = open
    this._state.bpmDraft = open ? String(this._state.editor.bpm) : ''
    if (open) this._state.autoToolsOpen = false
    this._render()
  }

  _onBpmInput(value) {
    this._state.bpmDraft = value
    this._refreshBpm()
  }

  _refreshBpm() {
    const state = this._state
    const editor = state.editor
    if (editor === null || !this._bpmInput) return
    const draft = String(state.bpmDraft ?? '').trim()
    const value = Number(draft)
    const valid = draft !== '' && Number.isInteger(value) && value >= MIN_BPM && value <= MAX_BPM
    if (this._bpmHint) this._bpmHint.textContent = valid
      ? (value === editor.bpm ? `当前 ${editor.bpm} BPM` : `${editor.bpm} → ${value} BPM`)
      : `请输入 ${MIN_BPM}–${MAX_BPM} 的整数`
    if (this._applyBpmButton) {
      this._applyBpmButton.disabled = state.busy !== '' || !valid || value === editor.bpm
    }
  }

  _applyBpm() {
    const state = this._state
    const editor = state.editor
    if (editor === null) return
    const draft = String(state.bpmDraft ?? '').trim()
    const value = Number(draft)
    if (draft === '' || !Number.isInteger(value) || value < MIN_BPM || value > MAX_BPM) return
    state.bpmOpen = false
    state.bpmDraft = ''
    if (value !== editor.bpm) state.editor = { ...editor, bpm: value }
    this._render()
  }

  _cancelBpm() {
    this._state.bpmOpen = false
    this._state.bpmDraft = ''
    this._render()
  }

  _onTitleInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, title: value }
    this._refreshChrome()
  }

  _onIntroInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, intro: value }
    this._refreshChrome()
  }

  _activeVoicebank() {
    const state = this._state
    const config = state.config ?? {}
    const providers = Array.isArray(config.providers) ? config.providers : []
    const active = providers.find((provider) => provider.id === (config.activeProvider ?? 'dcsynth')) ?? providers[0]
    const singer = normalizeLanguage(active?.singer ?? '')
    return (state.voicebanks ?? []).find((bank) => normalizeLanguage(bank.id) === singer) ?? undefined
  }

  _languageChoices() {
    const editor = this._state.editor
    const codes = ['zh', 'en']
    const add = (value) => {
      const code = validLanguage(value, { optional: true })
      if (code !== '' && code !== null && !codes.includes(code)) codes.push(code)
    }
    const bank = this._activeVoicebank()
    add(bank?.defaultLanguage)
    const bankLanguages = Array.isArray(bank?.singingLanguages)
      ? bank.singingLanguages
      : (Array.isArray(bank?.languages) ? bank.languages : [])
    for (const code of bankLanguages) add(code)
    if (editor) {
      add(editor.language)
      for (const code of Object.values(editor.languages ?? {})) add(code)
      for (const note of editor.notes) add(note.language)
    }
    return codes
  }

  _lineLanguageValue(active) {
    if (active === undefined) return ''
    const override = lineOverrideLanguage(this._state.editor, active)
    return override.includes('+') ? '' : override
  }

  _lineInputLanguage(active) {
    const editor = this._state.editor
    if (editor === null || active === undefined) return editor?.language ?? DEFAULT_LANGUAGE
    const override = lineOverrideLanguage(editor, active)
    return override === '' || override.includes('+') ? editor.language : override
  }

  _onLanguageInput(value) {
    const editor = this._state.editor
    if (editor === null) return
    const code = validLanguage(value)
    if (code === null || code === editor.language) return
    this._state.editor = { ...editor, language: code }
    this._render()
  }

  _onLineLanguage(line, value) {
    const editor = this._state.editor
    if (editor === null) return
    const code = validLanguage(value, { optional: true })
    if (code === null) return
    const languages = { ...(editor.languages ?? {}) }
    const follow = code === '' || code === editor.language
    for (let index = line.first; index <= line.last; index++) {
      const stored = normalizeLanguage(editor.notes[index]?.language)
      if (follow) {
        if (stored !== '') languages[index] = ''
        else delete languages[index]
      } else if (stored === code) {
        delete languages[index]
      } else {
        languages[index] = code
      }
    }
    this._state.editor = { ...editor, languages }
    this._render()
  }

  _onNoteInput(index, value) {
    if (this._state.editor === null) return
    this._state.editor = editedLyrics(this._state.editor, [[index, value]])
    const cell = this._editorEl?.querySelector('.phrase-strip')?.children[index - this._phraseFirst]
    if (cell && cell.tagName === 'BUTTON') {
      cell.textContent = value.trim() || this._state.editor.notes[index].pitch
      cell.setAttribute('aria-label', `${index === this._phraseFirst ? '当前句首' : '从此拆分'}，音符 ${index + 1}，${cell.textContent}`)
    }
    this._refreshChrome()
  }

  _onBatchInput(value) {
    this._state.batch = value
    this._refreshComposer()
  }

  _onLineBatchInput(value) {
    this._state.lineBatch = value
    this._refreshLineComposer()
  }

  _onGapInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, gapBeats: value }
    this._refreshGap()
  }

  _addAnnotation(active) {
    const editor = this._state.editor
    if (editor === null || active === undefined) return
    const annotation = { id: newAnnotationId(), line: active.i, kind: 'sing', text: '' }
    this._state.editor = { ...editor, annotations: [...(editor.annotations ?? []), annotation] }
    this._render()
    setTimeout(() => {
      try {
        this._annotationSection?.querySelector(`input[aria-label="注释 ${annotation.id} 内容"]`)?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _setAnnotationText(id, value) {
    const editor = this._state.editor
    if (editor === null) return
    const annotations = (editor.annotations ?? []).map((annotation) => (
      annotation.id === id ? { ...annotation, text: value } : annotation
    ))
    this._state.editor = { ...editor, annotations }
    this._refreshChrome()
  }

  _removeAnnotation(id) {
    const editor = this._state.editor
    if (editor === null) return
    this._state.editor = {
      ...editor,
      annotations: (editor.annotations ?? []).filter((annotation) => annotation.id !== id),
    }
    this._render()
    this._focusLineHeading()
  }

  async _collapseLine(first) {
    if (this._state.lineBatch?.trim() && !(await this._canLeaveLineBatch())) return
    this._state.selectedNote = null
    this._state.lineBatch = null
    this._render()
    this._focusLineButton(first)
  }

  async _selectLine(first) {
    if ((this._state.batch?.trim() || this._state.lineBatch?.trim()) && !(await this._canLeaveBatch())) return
    this._state.selectedNote = first
    this._state.batch = null
    this._state.lineBatch = null
    this._render()
    this._focusLineHeading()
  }

  async _changeBreaks(breaks, anchor = this._state.selectedNote) {
    if (!(await this._canLeaveBatch()) || this._state.editor === null) return
    const editor = this._state.editor
    const oldLines = lineBounds(editor.notes, editor.breaks)
    const newLines = lineBounds(editor.notes, breaks)
    const annotations = remapDraftAnnotations(editor.annotations, oldLines, newLines)
    this._state.previousBreaks = {
      breaks: editor.breaks,
      annotationLines: new Map((editor.annotations ?? []).map(({ id, line }) => [id, line])),
    }
    this._state.editor = { ...editor, breaks, annotations }
    this._state.selectedNote = anchor
    this._state.batch = null
    this._state.lineBatch = null
    this._render()
    this._focusLineHeading()
  }

  _splitNote(index) {
    const editor = this._state.editor
    if (editor === null) return
    const breaks = [...editor.breaks, index].sort((a, b) => a - b)
    this._changeBreaks(breaks, index)
  }

  _mergeLine(active) {
    const editor = this._state.editor
    if (editor === null) return
    this._changeBreaks(editor.breaks.filter((index) => index !== active.first))
  }

  _shiftBoundary(amount) {
    const editor = this._state.editor
    if (editor === null) return
    const active = this._activeLine(linesFromBreaks(editor))
    if (active === undefined) return
    const first = active.first + amount
    this._changeBreaks(editor.breaks.map((index) => (index === active.first ? first : index)), first)
  }

  async _undoBreaks() {
    if (!(await this._canLeaveBatch()) || this._state.editor === null || this._state.previousBreaks === null) return
    const editor = this._state.editor
    const { breaks: previous, annotationLines } = this._state.previousBreaks
    const oldLines = lineBounds(editor.notes, editor.breaks)
    const newLines = lineBounds(editor.notes, previous)
    // A merge loses the original line association. Restore only that field, keeping
    // later edits and deletions. Annotations added later follow their first note.
    const annotations = remapDraftAnnotations(editor.annotations, oldLines, newLines).map((entry) => (
      annotationLines.has(entry.id) ? { ...entry, line: annotationLines.get(entry.id) } : entry
    ))
    this._state.editor = { ...editor, breaks: previous, annotations }
    this._state.previousBreaks = null
    this._state.batch = null
    this._state.lineBatch = null
    this._render()
    this._focusLineHeading()
  }

  async _beginBatch() {
    if (!(await this._canLeaveLineBatch())) return
    this._state.lineBatch = null
    this._state.batch = ''
    this._state.autoToolsOpen = false
    this._state.bpmOpen = false
    this._state.bpmDraft = ''
    this._render()
    this._focusComposer()
  }

  async _cancelBatch() {
    if (!(await this._canLeaveBatch())) return
    this._state.batch = null
    this._render()
    this._focusLineHeading()
  }

  _applyBatch() {
    const state = this._state
    const editor = state.editor
    if (editor === null) return
    const syllables = splitSyllables(state.batch ?? '', editor.language ?? DEFAULT_LANGUAGE)
    if (syllables.length !== editor.notes.length) return
    state.editor = editedLyrics(editor, syllables.map((value, index) => [index, value]))
    state.batch = null
    this._render()
    this._focusLineHeading()
  }

  async _beginLineBatch() {
    if (this._state.batch?.trim()) {
      const ok = await this._confirm('整篇歌词尚未套用到音符，确定丢弃这段文字吗？', { confirmLabel: '丢弃' })
      if (!ok) return
    }
    this._state.batch = null
    this._state.lineBatch = ''
    this._render()
    this._focusLineComposer()
  }

  async _cancelLineBatch() {
    if (!(await this._canLeaveLineBatch())) return
    this._state.lineBatch = null
    this._render()
    this._focusLineHeading()
  }

  _applyLineBatch() {
    const state = this._state
    const editor = state.editor
    if (editor === null) return
    const active = this._activeLine(linesFromBreaks(editor))
    if (active === undefined) return
    const syllables = splitSyllables(state.lineBatch ?? '', this._lineInputLanguage(active))
    if (syllables.length !== active.notes) return
    state.editor = editedLyrics(editor, syllables.map((value, offset) => [active.first + offset, value]))
    state.lineBatch = null
    this._render()
    this._focusLineHeading()
  }

  async _changeTranspose(value) {
    const state = this._state
    const editor = state.editor
    if (editor === null || editor.mode !== 'create' || state.analysis === null || state.candidateId === null || value === editor.transpose) return
    state.busy = 'preview'
    state.error = ''
    this._render()
    try {
      const body = await this._transportUsed.preview({
        sha256: state.analysis.sha256,
        importer: state.analysis.importer,
        name: state.fileName,
        candidateId: state.candidateId,
        transpose: value,
        gapBeats: state.config.phraseGapBeats,
        language: editor.language ?? DEFAULT_LANGUAGE,
      })
      if (editor.notes.length !== body.notes.length || body.notes.some((note, index) => (
        note.start !== editor.notes[index].start || note.dur !== editor.notes[index].dur
      ))) throw new Error('移调后音符位置发生变化，未替换当前草稿。')
      state.editor = { ...editor, notes: body.notes, transpose: value }
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  /* ---------------------------------------------------------------- actions */

  async _openSong(id) {
    const state = this._state
    if (state.editor?.songId === id || !(await this._canLeaveEditor())) return
    state.busy = 'open'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      const body = await this._transportUsed.getSong(id)
      const song = body.song
      const breaks = song.lines.slice(1).map((line) => line.first)
      const intro = song.intro ?? ''
      const bpm = Number(song.bpm) > 0 ? Number(song.bpm) : 120
      const annotations = Array.isArray(song.annotations) ? song.annotations.map((annotation) => ({ ...annotation })) : []
      const language = validLanguage(song.language) ?? DEFAULT_LANGUAGE
      this._resetLineTools()
      state.analysis = null
      state.candidateId = null
      state.editor = {
        mode: 'edit', songId: song.id, updatedAt: song.updatedAt, notes: song.notes, lyrics: {},
        language, originalLanguage: language, languages: {},
        breaks, originalBreaks: breaks, gapBeats: song.segmentation?.gapBeats ?? state.config.phraseGapBeats,
        title: song.title, originalTitle: song.title, intro, originalIntro: intro, bpm, originalBpm: bpm,
        annotations, originalAnnotations: annotations.map((annotation) => ({ ...annotation })),
      }
      state.busy = ''
      this._render()
      this._focusEditor()
    } catch (error) {
      state.busy = ''
      state.error = messageOf(error)
      this._render()
    }
  }

  async _preview(analysis, name, candidateId, transpose, keep) {
    const state = this._state
    state.busy = 'preview'
    state.error = ''
    this._render()
    try {
      const body = await this._transportUsed.preview({
        sha256: analysis.sha256,
        importer: analysis.importer,
        name,
        candidateId,
        transpose,
        gapBeats: state.config.phraseGapBeats,
      })
      if (keep !== undefined) {
        // Keep note-indexed edits only if this importer preserved the note sequence.
        if (keep.notes.length !== body.notes.length || body.notes.some((note, index) => (
          note.start !== keep.notes[index].start || note.dur !== keep.notes[index].dur
        ))) throw new Error('移调后音符位置发生变化，未替换当前草稿。')
        state.editor = { ...keep, notes: body.notes, transpose }
        this._state.busy = ''
        this._render()
        return
      }
      const breaks = []
      const title = name.replace(/\.[^.]+$/, '') || '未命名曲目'
      const bpm = Number(body.meta?.bpm) > 0 ? Number(body.meta.bpm) : 120
      this._resetLineTools()
      state.editor = {
        mode: 'create', songId: null, candidateId, notes: body.notes, lyrics: {},
        language: DEFAULT_LANGUAGE, originalLanguage: DEFAULT_LANGUAGE, languages: {},
        breaks, originalBreaks: breaks, gapBeats: body.gapBeats,
        title, originalTitle: title, intro: '', originalIntro: '', transpose, bpm, originalBpm: bpm,
        annotations: [], originalAnnotations: [],
      }
      state.candidateId = candidateId
      state.busy = ''
      this._render()
      this._focusEditor()
    } catch (error) {
      state.busy = ''
      state.error = messageOf(error)
      this._render()
    }
  }

  async _onFile(event) {
    const file = event?.target?.files?.[0]
    if (!file) return
    if (!(await this._canLeaveEditor())) {
      event.target.value = ''
      return
    }
    const state = this._state
    this._resetLineTools()
    state.busy = 'analyze'
    state.error = ''
    state.notice = ''
    state.analysis = null
    state.candidateId = null
    state.editor = null
    state.fileName = file.name
    this._render()
    try {
      const body = await this._transportUsed.analyze(file, file.name)
      state.analysis = body
      if ((body.candidates ?? []).length === 1) {
        await this._preview(body, file.name, body.candidates[0].id, 0)
      }
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
      if (event.target) event.target.value = ''
    }
  }

  async _pickCandidate(id) {
    const state = this._state
    if (state.analysis === null) return
    if (state.editor?.mode === 'create' && id === state.candidateId) return
    if (!(await this._canLeaveEditor())) return
    state.notice = ''
    await this._preview(state.analysis, state.fileName, id, 0)
  }

  async _save() {
    const state = this._state
    const editor = state.editor
    if (editor === null || !editor.title.trim() || state.batch?.trim() || state.lineBatch?.trim()) return
    const syllableEdits = Object.entries(editor.lyrics).map(([index, syllable]) => ({ index: Number(index), syllable }))
    if (syllableEdits.length > 0 && state.caps?.songEditor?.syllableEdits !== true) {
      state.error = '当前服务尚未加载歌词保存功能。本次没有写入曲库，修改仍在当前草稿中。'
      this._render()
      return
    }
    const annotations = cleanAnnotations(editor.annotations)
    const annotationsChanged = !sameAnnotations(editor.originalAnnotations, annotations)
    if (annotationsChanged && state.caps?.songEditor?.annotations !== true) {
      state.error = '当前服务尚未加载行内注释功能。本次没有写入曲库，修改仍在当前草稿中。'
      this._render()
      return
    }
    const languageEdits = Object.entries(editor.languages ?? {}).map(([index, language]) => ({ index: Number(index), language }))
    const languageChanged = (editor.language ?? DEFAULT_LANGUAGE) !== (editor.originalLanguage ?? DEFAULT_LANGUAGE)
    if ((languageChanged || languageEdits.length > 0) && state.caps?.songEditor?.languages !== true) {
      state.error = '当前服务尚未加载多语言演唱功能。本次没有写入曲库，修改仍在当前草稿中。'
      this._render()
      return
    }
    state.busy = 'save'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      if (editor.mode === 'create') {
        const body = await this._transportUsed.createSong({
          sha256: state.analysis.sha256,
          importer: state.analysis.importer,
          candidateId: state.candidateId,
          name: state.fileName,
          title: editor.title,
          intro: editor.intro,
          transpose: editor.transpose,
          ...(editor.bpm !== editor.originalBpm ? { tempo: editor.bpm } : {}),
          language: editor.language ?? DEFAULT_LANGUAGE,
          breaks: editor.breaks,
          syllableEdits,
          ...(languageEdits.length > 0 ? { languageEdits } : {}),
          annotations,
        })
        state.notice = `已入库：${body.song.title}（${body.song.notes} 个音，${body.song.lines} 行）`
        state.analysis = null
        state.candidateId = null
        state.editor = null
      } else {
        const patch = {
          ...(editor.title !== editor.originalTitle ? { title: editor.title } : {}),
          ...(editor.intro !== editor.originalIntro ? { intro: editor.intro } : {}),
          ...(editor.bpm !== editor.originalBpm ? { tempo: editor.bpm } : {}),
          ...(!sameBreaks(editor.originalBreaks, editor.breaks) ? { breaks: editor.breaks } : {}),
          ...(annotationsChanged ? { annotations } : {}),
          expectedUpdatedAt: editor.updatedAt,
          syllableEdits,
          ...(languageChanged ? { language: editor.language } : {}),
          ...(languageEdits.length > 0 ? { languageEdits } : {}),
        }
        const body = await this._transportUsed.updateSong(editor.songId, patch)
        state.notice = `已保存：${body.song.title}（${body.song.lines} 句）`
        state.editor = null
      }
      this._resetLineTools()
      if (editor.mode === 'create') {
        this._query = ''
        this._listTop = 0
      }
      this._page = 'library'
      await this._refreshSongs()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _refreshSongs() {
    try {
      const body = await this._transportUsed.listSongs()
      this._state.songs = body.songs ?? []
    } catch (error) {
      this._state.error = messageOf(error)
    }
  }

  async _exportSong(id, label) {
    const state = this._state
    if (state.busy) return
    const transport = this._transportUsed
    if (typeof transport?.exportSong !== 'function') {
      state.error = '当前服务尚未加载 MIDI 导出功能。'
      this._render()
      return
    }
    state.busy = `export:${id}`
    state.error = ''
    state.notice = ''
    this._render()
    try {
      const result = await transport.exportSong(id)
      const bytes = result instanceof Uint8Array
        ? result
        : result instanceof ArrayBuffer
          ? new Uint8Array(result)
          : ArrayBuffer.isView(result)
            ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
            : null
      if (bytes === null || bytes.byteLength === 0) throw new Error('导出结果不是有效的 MIDI 数据')
      const name = midiFileName(label)
      saveMidiFile(name, bytes)
      state.notice = `已导出：${name}`
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _deleteSong(id, label) {
    const state = this._state
    const dirtyEdit = state.editor?.songId === id && this._dirty()
    const question = dirtyEdit
      ? `删除《${label}》？这首曲目未保存的修改也会丢失。`
      : `删除《${label}》？`
    if (!(await this._confirm(question, { confirmLabel: '删除', danger: true }))) return
    state.busy = `rm:${id}`
    state.error = ''
    state.notice = ''
    this._render()
    try {
      await this._transportUsed.deleteSong(id)
      if (state.editor?.songId === id) {
        state.editor = null
        this._resetLineTools()
      }
      await this._refreshSongs()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _closeEditor() {
    if (!(await this._canLeaveEditor())) return
    const songId = this._state.editor?.songId
    this._state.editor = null
    this._state.candidateId = null
    this._resetLineTools()
    this._state.error = ''
    this._render()
    this._focusPage(songId)
  }

  async _refreshCaps() {
    try {
      this._state.caps = await this._transportUsed.capabilities()
    } catch {
      /* a saved config is still a success; capabilities are advisory */
    }
  }

  _settingsDirty() {
    const state = this._state
    if (state.settingsEdit === null) return false
    const edit = state.settingsEdit
    const config = state.config ?? {}
    if (edit.activeProvider !== (config.activeProvider ?? 'dcsynth')) return true
    const configProviders = config.providers ?? []
    if (edit.providers.length !== configProviders.length) return true
    for (let i = 0; i < edit.providers.length; i++) {
      const p = edit.providers[i]
      const c = configProviders[i]
      if (p.id !== c.id) return true
      if (p.name !== c.name) return true
      if (p.baseUrl !== c.baseUrl) return true
      if (p.singer !== c.singer) return true
      if (p.engine !== c.engine) return true
      if (p.speaker !== c.speaker) return true
      if (p.tokenInput?.trim()) return true
      if (p.clearToken) return true
    }
    if (typeof edit.synthConcurrency === 'number' && edit.synthConcurrency !== (config.synthConcurrency ?? 3)) return true
    if (typeof edit.synthRetries === 'number' && edit.synthRetries !== (config.synthRetries ?? 2)) return true
    if (typeof edit.mediaCacheLimitMB === 'number' && edit.mediaCacheLimitMB !== (config.mediaCacheLimitMB ?? 512)) return true
    return false
  }

  _discardSettings() {
    this._state.settingsEdit = null
  }

  async _refreshVoicebanks(manual = false, providerId) {
    const state = this._state
    const request = state.bankRequest = (state.bankRequest ?? 0) + 1
    const pid = providerId ?? state.settingsEdit?.activeProvider ?? state.config?.activeProvider
    const providers = state.config?.providers
    // The server falls back to another provider for an unknown id, so a new
    // provider must be saved before its catalog can be read.
    if (Array.isArray(providers) && !providers.some((provider) => provider.id === pid)) {
      state.refreshingBanks = false
      state.voicebanks = []
      state.voicebankError = ''
      if (this.isConnected && this._page === 'settings') this._render()
      return
    }
    state.refreshingBanks = true
    if (manual) this._render()
    try {
      const result = await this._transportUsed.listVoicebanks(pid)
      if (state.bankRequest !== request) return
      if (!Array.isArray(result?.voicebanks)) throw new Error('未收到声库目录。')
      state.voicebanks = result.voicebanks
      state.voicebankError = ''
    } catch (error) {
      if (state.bankRequest === request) state.voicebankError = messageOf(error)
    } finally {
      if (state.bankRequest === request && state === this._state) {
        state.refreshingBanks = false
        if (this.isConnected && this._page === 'settings') this._render()
      }
    }
  }

  async _clearMedia() {
    const state = this._state
    if (state.busy) return
    state.busy = 'cache'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      const result = await this._transportUsed.clearMediaCache()
      if (state !== this._state) return
      state.notice = `已清理 ${result?.removed ?? 0} 个缓存文件，释放 ${fmtBytes(result?.freedBytes ?? 0)}。`
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      if (state === this._state) {
        state.busy = ''
        this._render()
      }
    }
    if (state === this._state) void this._refreshMediaUsage()
  }

  async _refreshMediaUsage() {
    const transport = this._transportUsed
    if (typeof transport?.mediaUsage !== 'function') return
    const state = this._state
    try {
      const usage = await transport.mediaUsage()
      if (state !== this._state) return
      state.mediaUsage = usage
      state.mediaError = ''
    } catch (error) {
      if (state !== this._state) return
      state.mediaError = messageOf(error)
    }
    if (this.isConnected && this._page === 'settings' && state.busy === '') this._render()
  }

  async _saveConfig() {
    const state = this._state
    if (state.busy || !this._settingsDirty()) return
    const patch = this._settingsPatch()
    state.busy = 'config'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      const saved = await this._transportUsed.saveConfig(patch)
      if (state !== this._state) return
      state.config = saved
      this._discardSettings()
      state.notice = '设置已保存。'
      void this._refreshVoicebanks()
      void this._refreshProviderUsage()
      await this._refreshCaps()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      if (state === this._state) this._render()
    }
  }

  async _refreshProviderUsage() {
    const transport = this._transportUsed
    const state = this._state
    const providers = Array.isArray(state.config?.providers) ? state.config.providers : []
    const ids = providers.map((entry) => entry.id)
    const request = state.quotaRequest = (state.quotaRequest ?? 0) + 1
    const hasQuery = typeof transport?.providerUsage === 'function'
    const next = {}
    for (const id of ids) {
      const known = state.providerUsage?.[id]
      next[id] = known !== undefined && known.supported === true && known.loading !== true
        ? known
        : { loading: hasQuery }
    }
    state.providerUsage = next
    if (this.isConnected && this._page === 'settings' && state.busy === '') this._render()
    if (!hasQuery) return
    await Promise.all(ids.map(async (id) => {
      let result
      try {
        result = await transport.providerUsage(id)
      } catch {
        result = { supported: false }
      }
      if (state !== this._state || state.quotaRequest !== request) return
      const supported = result?.supported === true
      state.providerUsage = {
        ...state.providerUsage,
        [id]: supported
          ? { loading: false, supported: true, usage: result.usage ?? null, error: typeof result.error === 'string' ? result.error : '' }
          : { loading: false, supported: false },
      }
      this._refreshQuotaMeter(id)
    }))
  }

  _refreshQuotaMeter(providerId) {
    if (!this.isConnected || this._page !== 'settings' || this._state.busy !== '') return
    for (const node of this._root.querySelectorAll('.pref-meter')) {
      if (node.dataset.provider === providerId) node.replaceWith(this._renderQuotaMeter(providerId))
    }
  }
}

if (typeof customElements !== 'undefined' && customElements.get('svs-panel') === undefined) {
  customElements.define('svs-panel', SvsPanel)
}
