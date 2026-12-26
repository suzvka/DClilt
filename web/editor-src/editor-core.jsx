/**
 * Single-vocal-track piano-roll shell built on `useScoreEditor` +
 * `PianoOverview` + `PianoRoll` from `@yungui/omni-score/react`.
 *
 * Deliberately NOT the default `ScoreEditor` component: that one renders
 * `TrackBar` (which can delete `vt_main`), multi-track MIDI import and a
 * `CurveLane` that DClilt's minimal DCsynth `/synth` provider cannot honour.
 */
import { useEffect, useRef, useState } from 'react'
import { PianoOverview, PianoRoll, getStudioPlayer, useScoreEditor } from '@yungui/omni-score/react'
import { readMidi } from '@yungui/omni-score'
import { transformCommitDoc } from './doc-model.js'

const SNAP_OPTIONS = [
  { value: 1, label: '1/1 拍' },
  { value: 2, label: '1/2 拍' },
  { value: 4, label: '1/4 拍' },
  { value: 8, label: '1/8 拍' },
  { value: 16, label: '1/16 拍' },
  { value: 0, label: '吸附关' },
]

const TOOL_OPTIONS = [
  { id: 'tap', label: '点击' },
  { id: 'draw', label: '拖画' },
  { id: 'select', label: '框选' },
]

function fmtTime(sec) {
  const s = Math.max(0, Number(sec) || 0)
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`
}

/**
 * `PianoRoll` closes the lyric overlay from a document-level capture
 * `pointerdown` listener that checks `target.closest('[data-lyric-editor]')`.
 * Across a shadow boundary, document listeners see the retargeted host, so
 * clicking into the input would close the editor before a character is typed.
 * Patch `event.target` at window capture for events originating inside it.
 */
function patchShadowRetarget(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : []
  const inLyric = path.some((node) => node && typeof node === 'object' && node.dataset && node.dataset.lyricEditor !== undefined)
  if (!inLyric) return
  const inner = path.find((node) => typeof Element !== 'undefined' && node instanceof Element)
  if (!inner || event.target === inner) return
  try {
    Object.defineProperty(event, 'target', { value: inner, configurable: true })
  } catch {
    /* patching target is best-effort */
  }
}

function stopGlobalPlayer() {
  try {
    getStudioPlayer().stop()
  } catch {
    /* player is unavailable before the first audio gesture */
  }
}

export function EditorSession({
  initialDoc,
  backend,
  language,
  renderConfig,
  onDocChange,
  studioRef,
  writable,
  onDownloadOsr,
  onReadonlyRenderAttempt,
}) {
  const rollRef = useRef(null)
  const midiInputRef = useRef(null)
  const studio = useScoreEditor({
    backend,
    initialDoc,
    language,
    renderConfig,
    transformCommit: transformCommitDoc,
    storagePrefix: 'dclilt-score',
    onDocChange,
    // Read-only visitors cannot render segments (the host rejects synthesis),
    // so stop the editor from auto-prewarming and surfacing auth errors.
    suspendAutoPrewarm: writable === false,
  })
  studioRef.current = studio

  // Unmount (switching documents or leaving the workbench) stops playback and
  // background segment rendering.
  useEffect(() => () => stopGlobalPlayer(), [])

  useEffect(() => {
    window.addEventListener('pointerdown', patchShadowRetarget, true)
    return () => window.removeEventListener('pointerdown', patchShadowRetarget, true)
  }, [])

  const [bpmDraft, setBpmDraft] = useState(String(initialDoc?.tempo ?? 120))
  const tempo = studio.doc.tempo
  useEffect(() => {
    setBpmDraft(String(tempo))
  }, [tempo])

  const commitBpm = () => {
    if (!writable) {
      setBpmDraft(String(tempo))
      return
    }
    const next = Number(bpmDraft)
    if (!Number.isFinite(next) || next < 1 || next > 300) {
      setBpmDraft(String(tempo))
      return
    }
    const rounded = Math.round(next * 100) / 100
    if (rounded !== tempo) studio.setTempo(rounded)
    setBpmDraft(String(rounded))
  }

  const reclaimFocus = (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (rollRef.current?.contains(target)) return
    if (event.type === 'click' && target.closest('select')) return
    if (target.tagName === 'SELECT' || target.closest('button')) rollRef.current?.focus()
  }

  const releaseSelection = (event) => {
    if (!studio.selection.size && !studio.editing) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (rollRef.current?.contains(target)) return
    if (target.closest('[data-keep-selection]')) return
    studio.setSelection(new Set())
    studio.setEditing(null)
  }

  const playToggle = () => {
    if (studio.playing) {
      studio.pause()
      return
    }
    if (!writable) {
      onReadonlyRenderAttempt?.()
      return
    }
    void studio.play()
  }

  const pickMidi = async (file) => {
    if (!file || !writable) return
    try {
      const input = readMidi(new Uint8Array(await file.arrayBuffer()))
      const target = input.tracks.find((track) => track.noteCount > 0)
      if (target === undefined) {
        studio.setError(input.warnings.join('；') || '文件里没有可用音符轨道')
        return
      }
      studio.applyMidi(input, target.index)
    } catch (error) {
      studio.setError(`MIDI 解析失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const errors = [studio.error, studio.configError ?? ''].filter(Boolean)

  return (
    <div className="pe-root" onClick={reclaimFocus} onChange={reclaimFocus} onMouseDown={releaseSelection}>
      <div className="pe-bar" data-keep-selection>
        <button
          type="button"
          className="pe-btn pe-play"
          onClick={playToggle}
          disabled={!studio.totalSeconds}
          title={studio.playing ? '暂停：停在当前位置' : '播放；缺失音频边播边生成'}
        >
          {studio.playing ? '⏸ 暂停' : studio.paused ? '▶ 继续' : '▶ 播放'}
        </button>
        <button
          type="button"
          className="pe-btn"
          onClick={studio.stop}
          disabled={!studio.playing && !studio.paused && !studio.rendering}
          title="停止并取消后台生成"
        >
          ■ 停止
        </button>
        <span className="pe-mono" title="播放头 / 总时长">{fmtTime(studio.playhead)} / {fmtTime(studio.totalSeconds)}</span>
        <input
          type="range"
          className="pe-range"
          min={0}
          max={Math.max(studio.totalSeconds, 0.01)}
          step={0.01}
          value={Math.min(studio.playhead, studio.totalSeconds)}
          onChange={(event) => studio.seek(Number(event.target.value))}
          aria-label="播放进度"
        />
        {studio.paused && !studio.rendering ? <span className="pe-mono pe-dim">已暂停</span> : null}
        {studio.rendering ? <span className="pe-status">{studio.progress || '渲染中…'}</span> : null}
        {studio.awaitingSegment !== null ? <span className="pe-status">等待段 {studio.awaitingSegment + 1}</span> : null}
        {studio.playbackMissingCount > 0 ? <span className="pe-status">补齐 {studio.playbackMissingCount} 段</span> : null}
        <span className="pe-status pe-count">{studio.notes.length} 音符 · {studio.unknownLyrics.length ? `${studio.unknownLyrics.length} 未解析` : '音节就绪'}</span>
      </div>

      <div className="pe-bar pe-tools" data-keep-selection>
        <button type="button" className="pe-btn" onClick={studio.undo} disabled={!writable || !studio.canUndo} title="撤销">↶ 撤销</button>
        <button type="button" className="pe-btn" onClick={studio.redo} disabled={!writable || !studio.canRedo} title="重做">↷ 重做</button>
        <span className="pe-sep" />
        {TOOL_OPTIONS.map((tool) => (
          <button
            key={tool.id}
            type="button"
            className={`pe-btn${studio.view.tool === tool.id ? ' pe-active' : ''}`}
            aria-pressed={studio.view.tool === tool.id}
            disabled={!writable}
            onClick={() => studio.setView((prev) => ({ ...prev, tool: tool.id }))}
            title={`工具：${tool.label}`}
          >
            {tool.label}
          </button>
        ))}
        <span className="pe-sep" />
        <button type="button" className="pe-btn" onClick={studio.mergeGroups} disabled={!writable || !studio.selection.size} title="把选中音符合并为同一拖音组">合并拖音</button>
        <button type="button" className="pe-btn" onClick={studio.splitGroups} disabled={!writable || !studio.selection.size} title="拆分选中音符的拖音组">拆分拖音</button>
        <span className="pe-sep" />
        <label className="pe-field">
          <span>吸附</span>
          <select
            aria-label="吸附精度"
            value={String(studio.view.snap)}
            disabled={!writable}
            onChange={(event) => studio.setView((prev) => ({ ...prev, snap: Number(event.target.value) }))}
          >
            {SNAP_OPTIONS.map((option) => (
              <option key={option.value} value={String(option.value)}>{option.label}</option>
            ))}
          </select>
        </label>
        <label className="pe-field">
          <span>BPM</span>
          <input
            type="number"
            aria-label="BPM"
            min={1}
            max={300}
            step={1}
            value={bpmDraft}
            disabled={!writable}
            onChange={(event) => setBpmDraft(event.target.value)}
            onBlur={commitBpm}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') commitBpm()
            }}
            style={{ width: 58 }}
          />
        </label>
        <span className="pe-sep" />
        <input
          ref={midiInputRef}
          type="file"
          accept=".mid,.midi,audio/midi"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            void pickMidi(file)
          }}
        />
        <button type="button" className="pe-btn" onClick={() => midiInputRef.current?.click()} disabled={!writable} title="把单轨 MIDI 导入主唱轨（替换当前乐谱内容）">导入 .mid</button>
        <button type="button" className="pe-btn" onClick={studio.exportMidi} title="导出当前主唱轨 MIDI">导出 .mid</button>
        <button type="button" className="pe-btn" onClick={onDownloadOsr} title="下载当前乐谱的 .osr 文件">下载 .osr</button>
      </div>

      {studio.activeVocal ? <PianoOverview studio={studio} /> : null}

      <section className="pe-canvas">
        {studio.activeVocal ? (
          <div className="pe-roll-wrap">
            <PianoRoll studio={studio} rollRef={rollRef} />
            {!writable ? (
              <div className="pe-lock" role="note" title="只读模式不可编辑">
                <span>只读模式 · 画布不可编辑</span>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="pe-empty">没有可编辑的人声轨</div>
        )}
        {errors.length > 0 ? (
          <div className="pe-error" role="alert">
            <span>{errors.join(' ｜ ')}</span>
            <button type="button" onClick={() => studio.setError('')} aria-label="关闭错误提示">×</button>
          </div>
        ) : null}
        {!writable ? <div className="pe-readonly">只读模式：未登录或当前宿主不允许编辑、保存与试听合成；仍可导出 MIDI 与 .osr</div> : null}
      </section>
    </div>
  )
}
