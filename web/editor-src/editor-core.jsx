/**
 * Single-vocal-track piano-roll shell built on `useScoreEditor` +
 * `PianoOverview` + `PianoRoll` from `@yungui/omni-score/react`.
 *
 * Deliberately NOT the default `ScoreEditor` component: that one renders
 * `TrackBar` (which can delete `vt_main`), multi-track MIDI import and a
 * `CurveLane` that DClilt's minimal DCsynth `/synth` provider cannot honour.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { PianoOverview, PianoRoll, getStudioPlayer, useScoreEditor } from '@yungui/omni-score/react'
import { applySyllableUnits, readMidi } from '@yungui/omni-score'
import { dspxAdapter, dspxFileName } from '../../core/dspx/index.js'
import { transformCommitDoc, pendingDurationPredictions } from './doc-model.js'
import { parsePhonemeTokens } from './lexicon.js'

/** Debounce before auto-predicting (shorter than omni-score's 1s prewarm so
 * the first render already uses the predicted edit layer). */
const AUTO_PREDICT_DELAY_MS = 400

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
  const dspxInputRef = useRef(null)
  const dspxModalRef = useRef(null)
  const [dspxPick, setDspxPick] = useState(null)

  useEffect(() => {
    if (dspxPick) dspxModalRef.current?.focus()
  }, [dspxPick])
  const studio = useScoreEditor({
    backend,
    initialDoc,
    language,
    // Non-empty voiceId triggers backend.prepareVoice (voicebank lexicon load);
    // the host ignores the value and uses the active connection's singer.
    voiceId: 'active',
    renderConfig,
    transformCommit: transformCommitDoc,
    storagePrefix: 'dclilt-score',
    onDocChange,
    // Read-only visitors cannot render segments (the host rejects synthesis),
    // so stop the editor from auto-prewarming and surfacing auth errors.
    suspendAutoPrewarm: writable === false,
  })
  studioRef.current = studio

  // ---- automatic duration prediction (omni-score three-layer edit) ----------
  // Segments whose syllables resolve to real phoneme tokens but lack a valid
  // edit layer (`syllable.automation`) are predicted automatically. Results go
  // through omni-score's `predictPhonemes` → `applyAutomationDurations`, so the
  // raw layer stays derived and `syllable.user` boundary offsets keep winning.
  const [predicting, setPredicting] = useState(false)
  const predictRef = useRef(studio.predictPhonemes)
  predictRef.current = studio.predictPhonemes
  const autoPredict = writable !== false
    && typeof backend?.predictDurations === 'function'
    && studio.canRender
  const pendingPredict = useMemo(
    () => (autoPredict ? pendingDurationPredictions(studio.doc, studio.views) : { key: '', carrierIds: [] }),
    [autoPredict, studio.doc, studio.views],
  )
  const pendingCarrierIdsRef = useRef(pendingPredict.carrierIds)
  pendingCarrierIdsRef.current = pendingPredict.carrierIds
  /** Pending-set keys already attempted in this session. Kept across the
   * pending set emptying so undo can restore the pre-prediction doc without
   * re-triggering a prediction loop (manual right-click prediction remains). */
  const predictedKeysRef = useRef(new Set())
  useEffect(() => {
    if (!autoPredict || pendingPredict.key === '' || predicting) return undefined
    if (predictedKeysRef.current.has(pendingPredict.key)) return undefined
    const key = pendingPredict.key
    const timer = window.setTimeout(() => {
      if (predictedKeysRef.current.has(key)) return
      predictedKeysRef.current.add(key)
      setPredicting(true)
      Promise.resolve(predictRef.current?.(pendingCarrierIdsRef.current))
        .catch(() => {})
        .finally(() => setPredicting(false))
    }, AUTO_PREDICT_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [autoPredict, pendingPredict.key, predicting])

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

  // ---- phoneme sequence editor (selected syllable group) -------------------
  const selectedGroup = useMemo(() => {
    if (!studio.selection || studio.selection.size === 0) return null
    for (const id of studio.selection) {
      const group = studio.groupByNote.get(id)
      if (group) return group
    }
    return null
  }, [studio.selection, studio.groupByNote])
  const groupKey = selectedGroup
    ? `${selectedGroup.ids.join('|')}:${selectedGroup.phonemes.join(' ')}:${selectedGroup.unknown ? 'u' : 'k'}`
    : ''
  const selectedGroupRef = useRef(selectedGroup)
  selectedGroupRef.current = selectedGroup
  const [phonemeDraft, setPhonemeDraft] = useState('')
  useEffect(() => {
    const group = selectedGroupRef.current
    setPhonemeDraft(group ? group.phonemes.join(' ') : '')
  }, [groupKey])
  const selectedGroupHasSpec = useMemo(() => {
    if (!selectedGroup) return false
    const ids = new Set(selectedGroup.ids)
    return (studio.doc?.tracks ?? []).some((track) => track.id === studio.activeTrackId
      && Array.isArray(track.notes)
      && track.notes.some((note) => ids.has(note.id) && note.syllable !== undefined))
  }, [selectedGroup, studio.doc, studio.activeTrackId])
  const normalizeLang = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')
  const groupLanguage = (() => {
    const carrier = selectedGroup ? studio.notes.find((note) => note.id === selectedGroup.ids[0]) : null
    return normalizeLang(carrier?.language) || normalizeLang(studio.activeVocal?.language) || normalizeLang(language) || 'zh'
  })()
  const phonemeEditable = writable && selectedGroup !== null && !selectedGroup.synthetic && !selectedGroup.rest
  const applyPhonemes = () => {
    if (!phonemeEditable) return
    try {
      const tokens = typeof backend?.parsePhonemes === 'function'
        ? backend.parsePhonemes(phonemeDraft, groupLanguage)
        : parsePhonemeTokens(phonemeDraft, groupLanguage, null)
      const next = applySyllableUnits(studio.doc, [{
        noteIds: selectedGroup.ids,
        phonemes: tokens,
        language: groupLanguage,
      }], studio.activeTrackId)
      if (next !== studio.doc) studio.commit(next)
      studio.setError('')
    } catch (error) {
      studio.setError(error instanceof Error ? error.message : String(error))
    }
  }
  const resetPhonemes = () => {
    if (!writable || !selectedGroup || !selectedGroupHasSpec) return
    const ids = new Set(selectedGroup.ids)
    const next = {
      ...studio.doc,
      tracks: studio.doc.tracks.map((track) => {
        if (track.id !== studio.activeTrackId || !Array.isArray(track.notes)) return track
        return {
          ...track,
          notes: track.notes.map((note) => {
            if (!ids.has(note.id) || note.syllable === undefined) return note
            const { syllable: _spec, ...rest } = note
            return rest
          }),
        }
      }),
    }
    studio.commit(next)
    studio.setError('')
  }

  const releaseSelection = (event) => {
    if (!studio.selection.size && !studio.editing) return
    const target = event.target
    if (!(target instanceof Element)) return
    if (rollRef.current?.contains(target)) return
    if (target.closest('[data-keep-selection]')) return
    studio.resetFocus()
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

  const applyDspxCandidate = (parsed, candidateId) => {
    try {
      const next = dspxAdapter.toDoc(parsed, { candidateIds: [candidateId] })
      studio.replaceDoc(next, { warnings: parsed.warnings })
      setDspxPick(null)
    } catch (error) {
      studio.setError(`DSPX 导入失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const pickDspx = async (file) => {
    if (!file || !writable) return
    try {
      const parsed = await dspxAdapter.parse(new Uint8Array(await file.arrayBuffer()))
      if (parsed.candidates.length === 0) {
        studio.setError(parsed.warnings.join('；') || '文件里没有可导入的人声轨')
        return
      }
      if (parsed.candidates.length === 1) {
        applyDspxCandidate(parsed, parsed.candidates[0].id)
        return
      }
      setDspxPick({ parsed, selectedId: parsed.candidates[0].id })
    } catch (error) {
      studio.setError(`DSPX 解析失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const exportDspx = async () => {
    try {
      const bytes = await dspxAdapter.fromDoc(studio.doc, { trackId: studio.activeVocal?.id })
      const blob = new Blob([bytes], { type: dspxAdapter.mimeType || 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      try {
        const a = document.createElement('a')
        a.href = url
        a.download = dspxFileName(studio.doc?.name || studio.activeVocal?.name || 'song')
        document.body.appendChild(a)
        a.click()
        a.remove()
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000)
      }
    } catch (error) {
      studio.setError(`DSPX 导出失败：${error instanceof Error ? error.message : String(error)}`)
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
        {predicting ? <span className="pe-status">时长预测中…</span> : null}
        {studio.awaitingSegment !== null ? <span className="pe-status">等待段 {studio.awaitingSegment + 1}</span> : null}
        {studio.playbackMissingCount > 0 ? <span className="pe-status">补齐 {studio.playbackMissingCount} 段</span> : null}
        {studio.resolverReady && studio.lexicon?.text && !studio.lexicon?.busy
          ? <span className="pe-status pe-dim" title="声库词典状态">{studio.lexicon.text}</span>
          : null}
        <span className="pe-status pe-count">
          {studio.notes.length} 音符 · {!studio.resolverReady
            ? (studio.lexicon?.text || '词典加载中…')
            : studio.unknownLyrics.length ? `${studio.unknownLyrics.length} 未解析` : '音素就绪'}
        </span>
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
        <input
          ref={dspxInputRef}
          type="file"
          accept=".dspx"
          hidden
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            void pickDspx(file)
          }}
        />
        <button type="button" className="pe-btn" onClick={() => dspxInputRef.current?.click()} disabled={!writable} title="从 DiffScope .dspx 工程导入一条人声轨（合并该轨所有片段，替换当前乐谱内容）">导入 .dspx</button>
        <button type="button" className="pe-btn" onClick={() => void exportDspx()} title="导出当前主唱轨为 DiffScope .dspx 工程（未压缩 JSON，可直接用 DiffScope 打开）">导出 .dspx</button>
        <button type="button" className="pe-btn" onClick={onDownloadOsr} title="下载当前乐谱的 .osr 文件">下载 .osr</button>
      </div>

      <div className="pe-bar pe-phonemes" data-keep-selection>
        <label className="pe-field pe-phoneme-field">
          <span>音素序列</span>
          <input
            type="text"
            className="pe-phoneme-input"
            aria-label="音素序列"
            placeholder={selectedGroup
              ? (selectedGroup.rest ? '休止音符固定为 SP' : '空格分隔 token，如 zh/h zh/ang')
              : '选中音符或拖音组后编辑音素序列'}
            value={phonemeDraft}
            disabled={!phonemeEditable}
            onChange={(event) => setPhonemeDraft(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') applyPhonemes()
            }}
            spellCheck={false}
          />
        </label>
        <button
          type="button"
          className="pe-btn"
          onClick={applyPhonemes}
          disabled={!phonemeEditable || phonemeDraft.trim() === ''}
          title="把音素序列写入选中音符组（成为显式音素）"
        >
          应用音素
        </button>
        <button
          type="button"
          className="pe-btn"
          onClick={resetPhonemes}
          disabled={!writable || !selectedGroup || !selectedGroupHasSpec}
          title="清除显式音素，按歌词/发音覆写重新自动解析"
        >
          重置为自动
        </button>
        {selectedGroup ? (
          <span className="pe-mono pe-dim">
            {selectedGroup.rest
              ? '休止组'
              : `歌词「${selectedGroup.lyric || selectedGroup.pinyin || '—'}」${selectedGroup.unknown ? ' · 未解析' : ` · ${selectedGroup.phonemes.length} 音素`}`}
            {selectedGroupHasSpec ? ' · 显式音素' : ''}
          </span>
        ) : (
          <span className="pe-mono pe-dim">选中一个音符或拖音组后可查看与编辑音素序列</span>
        )}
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
        {!writable ? <div className="pe-readonly">只读模式：未登录或当前宿主不允许编辑、保存与试听合成；仍可导出 MIDI、DSPX 与 .osr</div> : null}
      </section>

      {dspxPick ? (
        <div
          ref={dspxModalRef}
          tabIndex={-1}
          className="pe-dspx-modal-backdrop"
          data-keep-selection
          onMouseDown={(event) => { event.stopPropagation(); if (event.target === event.currentTarget) setDspxPick(null) }}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Escape') setDspxPick(null) }}
          role="dialog"
          aria-label="选择要导入的 DSPX 人声轨"
        >
          <div className="pe-dspx-modal">
            <div className="pe-dspx-modal-title">选择要导入的人声轨（{dspxPick.parsed.candidates.length} 个候选）</div>
            <div className="pe-dspx-modal-hint">DClilt 每次只编辑一条主唱轨，导入会替换当前乐谱内容（可先导出 .osr 备份）。</div>
            <div className="pe-dspx-candidates">
              {dspxPick.parsed.candidates.map((candidate) => (
                <label key={candidate.id} className={`pe-dspx-candidate${dspxPick.selectedId === candidate.id ? ' pe-active' : ''}`}>
                  <input
                    type="radio"
                    name="dclilt-dspx-candidate"
                    checked={dspxPick.selectedId === candidate.id}
                    onChange={() => setDspxPick((prev) => (prev ? { ...prev, selectedId: candidate.id } : prev))}
                  />
                  <span>
                    <strong>{candidate.label}</strong>
                    <span className="pe-dspx-candidate-meta">
                      {candidate.noteCount} 音符{ candidate.language ? ` · ${candidate.language}` : '' }{ candidate.detail ? ` · ${candidate.detail}` : '' }
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <div className="pe-dspx-modal-actions">
              <button type="button" className="pe-btn" onClick={() => setDspxPick(null)}>取消</button>
              <button type="button" className="pe-btn pe-active" onClick={() => applyDspxCandidate(dspxPick.parsed, dspxPick.selectedId)}>导入选中人声轨</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
