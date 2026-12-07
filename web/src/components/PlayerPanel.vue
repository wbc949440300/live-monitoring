<template>
  <div class="player-card">
    <div class="stage" :style="hasSource && stageAR ? { aspectRatio: stageAR } : undefined">
      <video
        v-show="hasSource"
        ref="videoEl"
        playsinline
        muted
        controls
        @ended="onEnded"
        @loadedmetadata="onMeta"
        @error="onVideoError"
        @pause="updateDrift"
        @play="updateDrift"
        @seeked="updateDrift"
      ></video>
      <div v-if="!hasSource" class="placeholder">
        <el-icon :size="52" color="#c7cbdf"><VideoCamera /></el-icon>
        <p>{{ placeholderText }}</p>
        <p v-if="playingSeg" class="segname">定位分段：{{ playingSeg.file }}</p>
      </div>
    </div>
    <div v-if="replayBar" class="replay-bar">
      <span class="rb-time">{{ fmtClock(replayBar.min) }}</span>
      <el-slider v-model="replayPos" :min="replayBar.min" :max="replayBar.max" :step="1000"
                 :format-tooltip="fmtClock" @input="onReplayInput" @change="onReplaySeek" />
      <span class="rb-time">{{ fmtClock(replayBar.max) }}</span>
    </div>
    <div class="caption">
      <span class="cap-title">{{ room.alias || room.rid }}</span>
      <div class="cap-right">
        <span v-if="playbackClock" class="playback-clock">画面时间 {{ playbackClock }}</span>
        <template v-if="live && !mockMode">
          <span class="live-dot" :class="{ fallback: hlsFallback }"></span>
          <span class="live-label">{{ hlsFallback ? '分段跟播' : '直播跟录中' }}</span>
          <span v-if="hlsFallback" class="live-fallback">HLS 不可用</span>
          <span v-if="lagText" class="lag">落后约 {{ lagText }}</span>
          <el-button v-if="liveBehind || !followLive || hlsFallback" size="small" type="danger" round @click="jumpLive">
            回到最新
          </el-button>
          <span v-else class="at-live">{{ hlsFallback ? '分段追帧' : '实时' }}</span>
        </template>
        <span class="cap-src">{{ sourceLabel }}</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onBeforeUnmount, onMounted } from 'vue'

import { fmtDuration, fmtClock } from '../utils/format.js'

const props = defineProps({
  room: { type: Object, required: true },
  timeline: { type: Object, default: null },
  playheadMs: { type: Number, default: 0 },
  mockMode: { type: Boolean, default: true },
  live: { type: Boolean, default: false },        // 房间处于直播/录制中
  followLive: { type: Boolean, default: true },   // 自动跟随直播边缘
  seekNonce: { type: Number, default: 0 }         // 用户触发的 seek 计数
})
const emit = defineEmits(['seek'])

const videoEl = ref(null)
let hls = null
const hlsFallback = ref(false)
// 播放器框随视频真实宽高比收缩（竖屏直播不再两侧留大黑边）；无源占位时走 CSS 默认 16/9
// 跟播换分段不重置：同一流宽高比不变，避免条框来回跳
const stageAR = ref('')
function onMeta() {
  const v = videoEl.value
  if (v && v.videoWidth && v.videoHeight) stageAR.value = v.videoWidth + ' / ' + v.videoHeight
  applyPlaybackOffset()
  if (v && liveActive.value && v.paused) v.play().catch(() => {})
}
// 每秒 tick 让"距直播实时"延迟数字保持滚动，并检测播放器是否偏离实时（暂停/在 DVR 缓冲内拖后）
const tick = ref(0)
const videoDrifted = ref(false)
function liveEdgeSec() {
  const v = videoEl.value
  if (!v) return 0
  if (hls && hls.liveSyncPosition) return hls.liveSyncPosition
  try { if (v.seekable.length) return v.seekable.end(v.seekable.length - 1) } catch { /* ignore */ }
  return 0
}
function updateDrift() {
  const v = videoEl.value
  if (!liveActive.value || !v) { videoDrifted.value = false; return }
  if (v.readyState < 2) return // 起播尚未出画面，不误判偏离
  const edge = liveEdgeSec()
  // 暂停或落后直播边缘 15 秒以上 → 视为离开实时
  videoDrifted.value = v.paused || (!!edge && edge - v.currentTime > 15)
}
function onVideoError() {
  if (!liveActive.value || hlsFallback.value) return
  hlsFallback.value = true
  if (hls) { hls.destroy(); hls = null }
}
onMounted(() => { const t = setInterval(() => { tick.value++; updateDrift() }, 1000); onBeforeUnmount(() => clearInterval(t)) })

// 播放源优先级（沿用旧项目 player.py 的约定：HLS 优先，其次 mp4 回放）：
// 1. timeline.live_url        —— 直播中：HLS 转播流
// 2. 当前定位分段的 url        —— 录制回放：mp4
// 演示模式下两者皆无 -> 占位图
const liveUrl = computed(() => props.timeline && props.timeline.live_url)
// 跟随直播边缘时才用 HLS 连续直播流；回看历史/拖动进度条时回落 mp4 分段
const liveActive = computed(() =>
  !hlsFallback.value && !props.mockMode && props.live && props.followLive && !!liveUrl.value
  && !!props.timeline && (props.timeline.session.end - props.playheadMs < 45000))
const playingSeg = computed(() => {
  if (!props.timeline) return null
  const segs = props.timeline.segments
  const hit = segs.find(
    (s) => props.playheadMs >= s.start && props.playheadMs < s.end
  )
  if (hit) return hit
  if (!segs.length) return null
  // playhead 恰好落在 session 末端（clampPlayhead 的默认行为）时取最近分段
  return segs.reduce((best, s) =>
    Math.abs(s.start - props.playheadMs) < Math.abs(best.start - props.playheadMs) ? s : best
  , segs[0])
})
const mp4Url = computed(() => (props.mockMode ? null : playingSeg.value && playingSeg.value.url))
const hasSource = computed(() => !!(liveActive.value || mp4Url.value))
const sourceLabel = computed(() => {
  if (liveActive.value) return '直播流 HLS（连续）'
  if (mp4Url.value) return '回放 ' + playingSeg.value.file
  return props.mockMode ? '演示模式 · 无视频源' : '暂无视频源'
})
const placeholderText = computed(() =>
  props.mockMode ? '演示模式 · 暂无录制视频' : '暂无录制视频'
)

// 当前已应用的源标识：直播流按 URL、回放按 mp4 文件、无源为 none。
// 直播跟播态下 mp4Url 会随每个新分段（约 10s）翻动，若不加守卫会把 hls.js
// 整个销毁重建，造成画面周期性卡顿、窗口遮挡时停在暂停态。
let appliedSrc = ''
let appliedMp4 = ''
async function applySource() {
  const mode = liveActive.value ? 'live:' + (liveUrl.value || '')
    : mp4Url.value ? 'mp4:' + mp4Url.value : 'none'
  if (mode === appliedSrc) return
  appliedSrc = mode
  const v = videoEl.value
  if (hls) { hls.destroy(); hls = null }
  if (!v) return
  if (liveActive.value) {
    appliedMp4 = ''
    // hls.js 优先（Chromium/Edge/Firefox），Safari 原生兜底
    if (v.canPlayType('application/vnd.apple.mpegurl')) {
      v.src = liveUrl.value
    } else {
      try {
        const mod = await import('hls.js')
        const Hls = mod.default
        if (Hls.isSupported()) {
          hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 1, backBufferLength: 60 })
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal) return
            hlsFallback.value = true
            if (hls) { hls.destroy(); hls = null }
          })
          hls.loadSource(liveUrl.value)
          hls.attachMedia(v)
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (liveActive.value && v.paused) v.play().catch(() => {})
          })
        } else {
          v.src = liveUrl.value
        }
      } catch { v.src = liveUrl.value }
    }
    v.play().catch(() => {})
  } else if (mp4Url.value) {
    appliedMp4 = mp4Url.value
    v.src = mp4Url.value
    v.play().catch(() => {})
  } else {
    appliedMp4 = ''
    v.removeAttribute('src')
    v.load()
  }
}

// 回放定位：同一分段内拖动也要落到点击时刻，而不是分段起点
function applyPlaybackOffset() {
  const v = videoEl.value
  if (!v || liveActive.value || !mp4Url.value || appliedMp4 !== mp4Url.value) return
  if (v.readyState < 1) return
  const seg = playingSeg.value
  if (!seg) return
  const offset = Math.max(0, (props.playheadMs - seg.start) / 1000)
  if (!Number.isFinite(offset)) return
  const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 0
  const target = duration ? Math.min(offset, Math.max(0, duration - 0.2)) : offset
  if (Math.abs(v.currentTime - target) > 1.5) {
    try { v.currentTime = target } catch { /* ignore */ }
  }
}

// 距直播实时的延迟 = 当前时刻 - 正在观看的时刻
// （跟随模式下即录制管线的端到端延迟：10s 分段落盘 + 轮询间隔）
const lagNum = computed(() => {
  void tick.value
  if (!props.timeline || !props.live || props.mockMode) return 0
  return Math.max(0, Date.now() - props.playheadMs)
})
const lagText = computed(() =>
  lagNum.value > 3000 ? fmtDuration(Math.round(lagNum.value / 1000)) : ''
)

// 回放时显示当前画面对应的实际时间（分段起点 + 播放进度），便于对照录制时刻
const playbackClock = computed(() => {
  void tick.value
  const v = videoEl.value
  const seg = playingSeg.value
  if (liveActive.value || !seg || !v) return ''
  return fmtClock(seg.start + (v.currentTime || 0) * 1000)
})

// 回放真实时间进度条：刻度 = 录像的实际时刻（几点几分），拖动精确定位
const replayBar = computed(() => {
  const seg = playingSeg.value
  const v = videoEl.value
  if (liveActive.value || !seg || !hasSource.value) return null
  const dur = v && Number.isFinite(v.duration) ? v.duration * 1000 : 0
  const end = dur ? Math.min(seg.start + dur, seg.end) : seg.end
  return { min: seg.start, max: Math.max(end, seg.start + 1000) }
})
const replayPos = ref(0)
const replayDragging = ref(false)
// 播放推进 → 同步滑块位置（拖动中不抢位置，松手后恢复跟随）
const replayVideoMs = computed(() => {
  void tick.value
  const v = videoEl.value
  const seg = playingSeg.value
  if (!v || !seg) return null
  return seg.start + (v.currentTime || 0) * 1000
})
watch(replayVideoMs, (ms) => {
  if (replayDragging.value || ms == null || !replayBar.value) return
  replayPos.value = Math.min(Math.max(ms, replayBar.value.min), replayBar.value.max)
})
function onReplayInput(val) {
  replayDragging.value = true
  replayPos.value = val
}
function onReplaySeek(val) {
  replayDragging.value = false
  replayPos.value = val
  const v = videoEl.value
  const seg = playingSeg.value
  if (v && seg && replayBar.value) {
    const p = Math.min(Math.max(val, replayBar.value.min), replayBar.value.max)
    try { v.currentTime = (p - seg.start) / 1000 } catch { /* ignore */ }
  }
}

// 「回到实时」入口：播放头落后超 20s（回看历史/管线滞后），或播放器本身偏离实时（暂停/流内拖后）
const liveBehind = computed(() => lagNum.value > 20000 || videoDrifted.value)

// 分段播完自动续播下一段（跟随模式）；已是最新段则贴到 session 末端等待新分段
function onEnded() {
  if (liveActive.value || !props.followLive || !props.timeline) return
  const segs = props.timeline.segments
  const i = segs.indexOf(playingSeg.value)
  if (i >= 0 && i < segs.length - 1) emit('seek', segs[i + 1].start)
  else emit('seek', props.timeline.session.end)
}

function jumpLive() {
  // 回到最新时同时清除 HLS 回退标记，否则会一直停留在 mp4 分段模式
  hlsFallback.value = false
  videoDrifted.value = false
  if (props.timeline) emit('seek', props.timeline.session.end)
  const v = videoEl.value
  if (liveActive.value && v) {
    const edge = liveEdgeSec()
    if (edge) v.currentTime = edge
    v.play().catch(() => {})
  } else if (v) {
    v.play().catch(() => {})
  }
  // 回放源切到 HLS 是异步的；短暂轮询直到源就绪，推回直播边缘并恢复播放
  let tries = 0
  const settle = () => {
    const el = videoEl.value
    if (el && liveActive.value) {
      const edge = liveEdgeSec()
      if (edge && edge - el.currentTime > 3) {
        try { el.currentTime = edge } catch { /* ignore */ }
      }
      if (el.paused) el.play().catch(() => {})
    }
    tries += 1
    if (tries < 6) setTimeout(settle, 400)
  }
  settle()
}

watch(liveActive, async active => {
  if (!active) return
  await nextTick()
  const v = videoEl.value
  if (v && v.paused) v.play().catch(() => {})
})

watch([liveActive, mp4Url], applySource, { immediate: true })
watch(() => props.seekNonce, () => {
  nextTick(() => {
    const v = videoEl.value
    if (v && hasSource.value) v.play().catch(() => {})
  })
})
watch(() => props.room && props.room.rid, () => { hlsFallback.value = false })
watch(liveUrl, url => { if (url) hlsFallback.value = false })
watch(() => props.playheadMs, applyPlaybackOffset)
onBeforeUnmount(() => { if (hls) hls.destroy() })
</script>

<style scoped>
.player-card {
  background: #fff; border-radius: 12px; padding: 12px;
  display: flex; flex-direction: column; gap: 8px;
}
.stage {
  position: relative; height: clamp(220px, 36vh, 320px); aspect-ratio: 16 / 9;
  width: auto; max-width: 100%; margin: 0 auto;
  background: #0b0d10; border-radius: 10px; overflow: hidden;
}
video { width: 100%; height: 100%; object-fit: contain; display: block; background: #000; }
.placeholder {
  position: absolute; inset: 0;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px;
  color: #8b93a8;
}
.placeholder p { margin: 0; font-size: 13px; }
.placeholder .segname { font-size: 12px; color: #a8aec2; }
.caption { display: flex; align-items: center; justify-content: space-between; font-size: 12.5px; color: #909399; }
.cap-title { font-weight: 600; color: #303133; font-size: 14px; }
.cap-right { display: flex; align-items: center; gap: 8px; }
.live-dot {
  width: 8px; height: 8px; border-radius: 50%; background: #ef4444;
  animation: live-pulse 1.4s ease-in-out infinite;
}
@keyframes live-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, .45); }
  50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0); }
}
.live-label { color: #ef4444; font-weight: 600; }
.live-dot.fallback { background: #e6a23c; animation: none; }
.live-fallback {
  color: #b26a00; background: #fff7e6; border: 1px solid #f3d19e;
  border-radius: 999px; padding: 0 7px; font-size: 11px; line-height: 18px;
}
.lag { color: #e6a23c; font-variant-numeric: tabular-nums; }
.playback-clock { color: #7b5cf5; font-weight: 600; font-variant-numeric: tabular-nums; }
.replay-bar { display: flex; align-items: center; gap: 10px; }
.replay-bar :deep(.el-slider) { flex: 1; }
.rb-time { font-size: 12px; color: #606266; font-variant-numeric: tabular-nums; white-space: nowrap; }
.at-live { color: #22c55e; font-weight: 700; }
</style>
