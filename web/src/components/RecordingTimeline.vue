<template>
  <div class="tl-card">
    <div v-if="emptyReason" class="empty-state">
      <el-empty :description="emptyReason" :image-size="80" />
      <div class="empty-hint">开播并开始录制后，时间流和录制文件会显示在这里。</div>
    </div>
    <template v-else>
    <div class="tl-toolbar">
      <div class="legend">
        <span class="lg"><i class="sw-fill"></i>已录制</span>
        <span class="lg"><i class="sw-gap"></i>断流/未录制</span>
        <span class="lg"><i class="sw-coin"></i>标记（点击定位）</span>
      </div>
      <div v-if="availableDates.length > 1" class="date-pick">
        <span class="date-label">日期</span>
        <el-select :model-value="timeline.date" size="small" class="date-select"
                   @change="emit('date-change', $event)">
          <el-option v-for="(d, i) in availableDates" :key="d"
                     :label="dateLabel(d, i === 0)" :value="d" />
        </el-select>
      </div>
    </div>
    <div class="tl-body">
      <div class="markers">
        <div v-for="(m, i) in markers" :key="i + '-' + m.at" class="marker" :style="{ left: pctOf(m.at) + '%' }">
          <el-tooltip :content="m.label + ' · ' + fmtClock(m.at)" placement="top" :show-after="120">
            <div class="coin" :class="'coin-' + m.type" @click.stop="$emit('seek', m.at)"></div>
          </el-tooltip>
        </div>
      </div>
      <div class="hourbar" :class="{ scrubbing }" @mousedown.prevent="onScrub" @mousemove="onHover" @mouseleave="hover = null">
        <span v-if="live" class="live-dot" title="录制中 · 实时写入"></span>
        <div v-for="sl in slices" :key="sl.idx" class="slice" :class="{ active: isActive(sl) }" :style="{ width: sl.widthPct + '%' }" :title="sliceTitle(sl)">
          <div class="slice-bg"></div>
          <div v-for="(c, ci) in sl.covers" :key="ci" class="cover" :style="{ left: c.left + '%', width: c.width + '%' }"></div>
          <span v-if="sl.widthPct > 6.5" class="slice-label">第{{ sl.idx + 1 }}段</span>
          <div class="slice-progress" :style="{ width: slProgress(sl) + '%' }"></div>
        </div>
        <div class="knob" :style="{ left: playheadPct + '%' }"></div>
        <div v-if="hover" class="hover-tip" :style="{ left: hover.x + '%' }">{{ fmtClock(hover.ms) }}</div>
      </div>
      <div class="ruler">
        <div v-for="b in boundaries" :key="b.ms" class="tick" :style="{ left: pctOf(b.ms) + '%' }">
          <div class="tick-line"></div>
          <div class="tick-label">{{ b.label }}</div>
        </div>
      </div>
    </div>
    <div class="tl-footer">
      <span>当前定位 <b class="pos">{{ fmtClock(playheadClamped) }}</b></span>
      <span class="jump-box">
        <el-input v-model="jumpInput" size="small" class="jump-time" placeholder="如 10:45:00 或 1045"
                  clearable @keyup.enter="jumpToTime" />
        <el-button size="small" type="primary" plain @click="jumpToTime">跳到该时间</el-button>
      </span>
      <span>共 <b>{{ slices.length }}</b> 个时间段</span>
      <span class="grow"></span>
      <span>录制分段 <b>{{ timeline.segments.length }}</b> 段</span>
      <span>总时长 <b>{{ fmtDuration(timeline.session.duration_s) }}</b></span>
      <span>总大小 <b>{{ fmtSize(totalSize) }}</b></span>
    </div>
    <div class="iv-head">
      <span class="t">录制区间明细</span>
      <span class="cnt">{{ intervalRows.length }}</span>
      <span class="hint">点击行定位到该区间</span>
    </div>
    <div class="tbl-scroll">
      <table class="iv-tab">
        <thead>
          <tr><th>#</th><th>开始时间</th><th>结束时间</th><th>时长</th><th>分段数</th><th>大小</th></tr>
        </thead>
        <tbody>
          <tr v-for="r in intervalRows" :key="r.no" @click="$emit('seek', r.start)">
            <td>{{ r.no }}</td><td>{{ r.startText }}</td><td>{{ r.endText }}</td>
            <td>{{ r.durText }}</td><td>{{ r.cnt }}</td><td>{{ r.sizeText }}</td>
          </tr>
          <tr v-if="!intervalRows.length"><td colspan="6" class="empty">暂无录制区间</td></tr>
        </tbody>
      </table>
    </div>
    <div class="iv-head">
      <span class="t">录制文件</span>
      <span class="cnt">{{ fileTotal }}</span>
      <span class="hint">整合文件 · 按设置粒度合并，可播放 / 下载</span>
      <el-button v-if="rawSummary.count" link type="warning" size="small"
                 :loading="deletingRaw" :disabled="deleting || !!deletingFile"
                 @click="onDeleteRaw">
        清理原始分段（{{ rawSummary.count }} 个 / {{ fmtSize(rawSummary.bytes) }}）
      </el-button>
      <el-button v-if="fileTotal" link type="danger" size="small"
                 :loading="deleting" :disabled="deletingRaw || !!deletingFile" @click="onDeleteAll">
        删除全部
      </el-button>
    </div>
    <div class="tbl-scroll">
      <table class="iv-tab">
        <thead>
          <tr><th>文件名</th><th>开始时间</th><th>时长</th><th>大小</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="f in fileRows" :key="f.file">
            <td class="fname" :title="f.file">{{ f.name }}</td>
            <td>{{ f.startText }}</td>
            <td>{{ f.durText }}</td>
            <td>{{ f.sizeText }}</td>
            <td class="ops">
              <el-button link size="small" @click="onPlay(f)">播放</el-button>
              <a class="dl" :href="f.url" :download="f.name" target="_blank">下载</a>
              <el-button link type="danger" size="small" class="del"
                         :loading="deletingFile === f.file"
                         :disabled="deleting || deletingRaw || (!!deletingFile && deletingFile !== f.file)"
                         @click="onDeleteFile(f)">删除</el-button>
            </td>
          </tr>
          <tr v-if="!fileRows.length"><td colspan="5" class="empty">暂无录制文件</td></tr>
        </tbody>
      </table>
    </div>
    <div class="pg-row">
      <el-pagination
        v-model:current-page="filePage"
        v-model:page-size="fileSize"
        :page-sizes="[20, 50, 100]"
        :total="fileTotal"
        background
        layout="total, sizes, prev, pager, next, jumper"
        @size-change="filePage = 1"
      />
    </div>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { fmtHM, fmtClock, fmtDateTime, fmtDuration, fmtSize } from '../utils/format.js'
import { fetchFiles, deleteRecording, deleteAllRecordings, deleteRawSegments } from '../api/client.js'

const props = defineProps({
  rid: { type: String, default: '' },
  timeline: { type: Object, required: true },
  playheadMs: { type: Number, required: true },
  live: { type: Boolean, default: false }
})
const emit = defineEmits(['seek', 'play-file', 'date-change', 'refresh'])

const HOUR = 3600000
const availableDates = computed(() =>
  Array.isArray(props.timeline.available_dates) ? props.timeline.available_dates : [])
const emptyReason = computed(() => {
  const t = props.timeline
  if (!t || !Array.isArray(t.segments) || t.segments.length === 0) {
    return (t && t.empty_reason) || '该房间暂无录制数据'
  }
  return ''
})

function dateLabel(date, latest) {
  const s = String(date || '')
  const label = s.length === 8 ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : s
  return latest ? label + '（最新）' : label
}

// ---------- 时间域 ----------
const from = computed(() => props.timeline.session.start)
const to = computed(() => props.timeline.session.end)
const span = computed(() => Math.max(1, to.value - from.value))

function pctOf(t) {
  const p = ((t - from.value) / span.value) * 100
  return Math.max(0, Math.min(100, p))
}

// ---------- 按会话起点切段，每段最长 1 小时 ----------
const slices = computed(() => {
  const segs = props.timeline.segments
  const out = []
  let start = from.value
  while (start < to.value) {
    const end = Math.min(start + HOUR, to.value)
    const dur = Math.max(1, end - start)
    const covers = []
    let recordedMs = 0
    for (const seg of segs) {
      if (seg.end <= start || seg.start >= end) continue
      const a = Math.max(seg.start, start)
      const b = Math.min(seg.end, end)
      covers.push({
        left: ((a - start) / dur) * 100,
        width: Math.max(0.4, ((b - a) / dur) * 100)
      })
      recordedMs += b - a
    }
    out.push({
      idx: out.length,
      start,
      end,
      widthPct: ((end - start) / span.value) * 100,
      covers,
      recordedS: Math.round(recordedMs / 1000)
    })
    start = end
  }
  return out
})

const boundaries = computed(() => {
  const arr = [{ ms: from.value, label: fmtHM(from.value) }]
  for (const sl of slices.value.slice(0, -1)) {
    arr.push({ ms: sl.end, label: fmtHM(sl.end) })
  }
  arr.push({ ms: to.value, label: fmtHM(to.value) })
  return arr
})

// ---------- 录制区间明细（每行一个录制时段的具体时间） ----------
const intervalRows = computed(() => {
  const t = props.timeline
  if (!t || !t.sessions) return []
  const segs = t.segments || []
  return t.sessions.map((ss, i) => {
    const inS = segs.filter((s) => s.start >= ss.start - 1 && s.end <= ss.end + 1)
    const size = inS.reduce((a, s) => a + (s.size || 0), 0)
    return {
      no: i + 1,
      start: ss.start, end: ss.end,
      startText: fmtClock(ss.start), endText: fmtClock(ss.end),
      durText: fmtDuration(Math.round((ss.end - ss.start) / 1000)),
      cnt: inS.length,
      sizeText: size ? fmtSize(size) : '-',
    }
  })
})

// ---------- 录制文件清单（服务端分页：跨日期全部 mp4，最新在前） ----------
const fileRows = ref([])
const fileTotal = ref(0)
const filePage = ref(1)
const fileSize = ref(20)
const loadingFiles = ref(false)
const deleting = ref(false)
const deletingRaw = ref(false)
const deletingFile = ref('')
const rawSummary = ref({ count: 0, bytes: 0 })
let loadSeq = 0
async function loadFiles() {
  const seq = ++loadSeq
  if (!props.rid) {
    fileRows.value = []
    fileTotal.value = 0
    rawSummary.value = { count: 0, bytes: 0 }
    loadingFiles.value = false
    return
  }
  loadingFiles.value = true
  try {
    const d = await fetchFiles(props.rid, filePage.value, fileSize.value, 'hourly')
    if (seq !== loadSeq) return
    const total = Number(d.total) || 0
    fileTotal.value = total
    const seg = d.summary && d.summary.segment
    rawSummary.value = {
      count: Number(seg && seg.count) || 0,
      bytes: Number(seg && seg.bytes) || 0,
    }
    fileRows.value = (d.rows || []).map((r) => ({
      file: r.file,
      name: r.name,
      hourly: !!r.hourly,
      url: r.url,
      start: r.start || 0,
      startText: r.start ? fmtDateTime(r.start) : '--',
      durText: r.duration_s != null ? fmtDuration(Math.round(r.duration_s)) : '--',
      sizeText: r.size ? fmtSize(r.size) : '-',
    }))
    const totalPages = Math.max(1, Math.ceil(total / Math.max(1, fileSize.value)))
    if (filePage.value > totalPages) {
      filePage.value = totalPages
      return
    }
  } catch {
    if (seq !== loadSeq) return
    fileRows.value = []
    fileTotal.value = 0
    rawSummary.value = { count: 0, bytes: 0 }
  } finally {
    if (seq === loadSeq) loadingFiles.value = false
  }
}
// 切换房间时回到第一页；页码变化和页大小变化单独触发加载
watch(() => props.rid, () => {
  if (filePage.value !== 1) filePage.value = 1
  else loadFiles()
}, { immediate: true })
watch([filePage, fileSize], loadFiles)

async function onDeleteFile(f) {
  try {
    await ElMessageBox.confirm(
      '将永久删除「' + f.name + '」及对应的源分段归档（parts），不可恢复；当前正在录制的分段不受影响。',
      '硬删除录像',
      { type: 'warning', confirmButtonText: '永久删除', cancelButtonText: '取消' },
    )
  } catch { return }
  deletingFile.value = f.file
  try {
    const r = await deleteRecording(props.rid, f.file)
    ElMessage.success('已删除，释放 ' + fmtSize(Number(r && r.freed_bytes) || 0))
    await loadFiles()
    emit('refresh')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '删除失败')
  } finally {
    deletingFile.value = ''
  }
}

async function onDeleteAll() {
  try {
    await ElMessageBox.prompt(
      '将永久删除该房间全部已合并录像和 parts 源分段归档，当前正在录制的分段不受影响。'
        + '此操作不可恢复，请输入“删除”确认。',
      '删除全部录像',
      {
        type: 'warning',
        confirmButtonText: '永久删除',
        cancelButtonText: '取消',
        inputPattern: /^删除$/,
        inputErrorMessage: '请输入“删除”两个字',
      },
    )
  } catch { return }
  deleting.value = true
  try {
    const r = await deleteAllRecordings(props.rid)
    const failed = Array.isArray(r && r.failed) ? r.failed.length : 0
    ElMessage.success('已删除 ' + (Number(r && r.deleted_files) || 0) + ' 个文件，释放 '
      + fmtSize(Number(r && r.freed_bytes) || 0)
      + (failed ? '；' + failed + ' 个文件被占用，未删除' : ''))
    await loadFiles()
    emit('refresh')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '删除失败')
  } finally {
    deleting.value = false
  }
}

async function onDeleteRaw() {
  try {
    await ElMessageBox.prompt(
      '将永久删除当前尚未合并的原始分段（共 ' + rawSummary.value.count + ' 个，约 '
        + fmtSize(rawSummary.value.bytes) + '），正在写入的最新分段会保留。'
        + '删除后这些内容将无法回放，请输入“清理”确认。',
      '清理原始分段',
      {
        type: 'warning',
        confirmButtonText: '永久清理',
        cancelButtonText: '取消',
        inputPattern: /^清理$/,
        inputErrorMessage: '请输入“清理”两个字',
      },
    )
  } catch { return }
  deletingRaw.value = true
  try {
    const r = await deleteRawSegments(props.rid)
    const failed = Array.isArray(r && r.failed) ? r.failed.length : 0
    const skipped = Number(r && r.skipped_files) || 0
    ElMessage.success('已删除 ' + (Number(r && r.deleted_files) || 0) + ' 个原始分段，释放 '
      + fmtSize(Number(r && r.freed_bytes) || 0)
      + (skipped ? '；保留 ' + skipped + ' 个正在写入 / 刚结束的分段' : '')
      + (failed ? '；' + failed + ' 个被占用，未删除' : ''))
    await loadFiles()
    emit('refresh')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '清理失败')
  } finally {
    deletingRaw.value = false
  }
}

function dateOf(ms) {
  const d = new Date(ms)
  const p2 = (n) => String(n).padStart(2, '0')
  return '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate())
}

// 播放文件时一并告知所属日期，父组件先切日期再定位
function onPlay(f) {
  if (!f.start) return
  const m = /^(\d{8})-/.exec(String(f.name || ''))
  emit('play-file', { start: f.start, date: m ? m[1] : dateOf(f.start) })
}

function sliceTitle(sl) {
  return '第' + (sl.idx + 1) + '段 ' + fmtHM(sl.start) + '~' + fmtHM(sl.end) + '（最长 1 小时，录制 ' + fmtDuration(sl.recordedS) + '）'
}

function isActive(sl) {
  return props.playheadMs >= sl.start && props.playheadMs < sl.end
}

function slProgress(sl) {
  if (props.playheadMs <= sl.start) return 0
  if (props.playheadMs >= sl.end) return 100
  return ((props.playheadMs - sl.start) / (sl.end - sl.start)) * 100
}

// ---------- 标记 ----------
const markers = computed(() => props.timeline.markers || [])

// ---------- 播放头 ----------
const playheadClamped = computed(() => Math.min(Math.max(props.playheadMs, from.value), to.value))
const playheadPct = computed(() => pctOf(playheadClamped.value))

// ---------- 精确时间跳转（输入 时:分:秒 或 1045 这类紧凑写法，直达当天该时刻） ----------
const jumpInput = ref('')
function jumpToTime() {  const raw = String(jumpInput.value || '').trim()
  let m = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/.exec(raw)
  if (!m) m = /^(\d{1,2})(\d{2})(\d{2})?$/.exec(raw)
  if (!m) { ElMessage.warning('请输入时间，如 10:45:00 或 1045'); return }
  const base = new Date(from.value)
  const ms = new Date(base.getFullYear(), base.getMonth(), base.getDate(),
    Number(m[1]), Number(m[2]), Number(m[3] || 0)).getTime()
  if (ms < from.value - 1000 || ms > to.value + 1000) {
    ElMessage.warning('超出当天录制范围（' + fmtHM(from.value) + ' ~ ' + fmtHM(to.value) + '）')
    return
  }
  emit('seek', Math.min(Math.max(ms, from.value), to.value))
}

// ---------- 悬浮提示 ----------
const hover = ref(null)
function onHover(e) {
  const rect = e.currentTarget.getBoundingClientRect()
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width))
  hover.value = { x: ratio * 100, ms: from.value + ratio * span.value }
}

// ---------- 拖拽定位 ----------
const scrubbing = ref(false)
function onScrub(e) {
  // mousedown 时缓存轨道矩形，mousemove 里 currentTarget 已失效不能再用
  const rect = e.currentTarget.getBoundingClientRect()
  const ratioOf = (ev) => Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width))
  scrubbing.value = true
  emit('seek', from.value + ratioOf(e) * span.value)
  const move = (ev) => emit('seek', from.value + ratioOf(ev) * span.value)
  const up = () => {
    scrubbing.value = false
    window.removeEventListener('mousemove', move)
    window.removeEventListener('mouseup', up)
  }
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
}

const totalSize = computed(() => props.timeline.segments.reduce((acc, s) => acc + (s.size || 0), 0))
</script>

<style scoped>
.tl-card {
  flex: 1 0 auto; display: flex; flex-direction: column;
  background: #fff; border-radius: 12px; padding: 14px 18px 10px;
}
.empty-state { padding: 28px 12px 18px; text-align: center; }
.empty-hint { margin-top: -6px; color: #a8a2c0; font-size: 12px; }
.tl-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.legend { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; color: #606266; font-size: 12.5px; }
.date-pick { display: flex; align-items: center; gap: 6px; margin-left: auto; }
.date-label { font-size: 12px; color: #8a86a3; }
.date-select { width: 170px; }
.legend .lg { display: inline-flex; align-items: center; gap: 5px; }
.legend .sw-fill { width: 14px; height: 9px; border-radius: 3px; background: var(--brand); opacity: .85; }
.legend .sw-gap {
  width: 14px; height: 9px; border-radius: 3px;
  background: repeating-linear-gradient(135deg, #e6e9f2 0 5px, #f4f5f9 5px 10px);
}
.legend .sw-coin { width: 10px; height: 10px; border-radius: 50%; background: radial-gradient(circle at 35% 35%, #ffd977, #f5a623); }
.actions { display: flex; align-items: center; gap: 10px; }

.tl-body { position: relative; margin-top: 6px; padding: 0 2px; }

.markers { position: relative; height: 18px; }
.marker { position: absolute; top: 1px; transform: translateX(-50%); }
.coin { width: 15px; height: 15px; border-radius: 50%; cursor: pointer; }
.coin-hot { background: radial-gradient(circle at 35% 35%, #ffe29a, #f5a623); box-shadow: 0 1px 3px rgba(245, 166, 35, .5); }
.coin-clip { background: radial-gradient(circle at 35% 35%, #d9c6ff, #8b5cf6); box-shadow: 0 1px 3px rgba(139, 92, 246, .5); }
.coin-gap { background: #7d90f0; }
.coin-host_change { background: #fff; border: 3px solid #7b5cf5; }
.coin-live_start { background: radial-gradient(circle at 35% 35%, #a7f3c8, #22c55e); }

.hourbar {
  position: relative; height: 28px; cursor: pointer;
  display: flex; border-radius: 8px;
  box-shadow: 0 1px 3px rgba(30, 30, 60, .08);
}
.hourbar.scrubbing { cursor: grabbing; }
.slice {
  position: relative; height: 100%; overflow: hidden;
  border-right: 2px solid #fff; box-sizing: border-box;
  background: #f0f1f5;
}
.slice:first-child { border-radius: 8px 0 0 8px; }
.slice:last-child { border-radius: 0 8px 8px 0; border-right: none; }
.slice-bg {
  position: absolute; inset: 0;
  background: repeating-linear-gradient(135deg, #e6e9f2 0 5px, #f4f5f9 5px 10px);
}
.slice .cover { position: absolute; top: 0; bottom: 0; background: var(--brand); opacity: .82; }
.slice.active { box-shadow: inset 0 0 0 2px var(--brand); }
.slice.active .slice-label { color: var(--brand); font-weight: 700; }
.slice-label {
  position: absolute; left: 8px; top: 50%; transform: translateY(-50%);
  font-size: 12px; color: #8a90a6; white-space: nowrap; pointer-events: none;
}
.slice-progress {
  position: absolute; left: 0; bottom: 0; height: 4px;
  background: #4c3fd0; opacity: .9; pointer-events: none;
}
.slice.active .slice-progress { opacity: 1; }

.knob {
  position: absolute; top: 50%; width: 15px; height: 15px; border-radius: 50%;
  background: #fff; border: 3px solid var(--brand);
  transform: translate(-50%, -50%);
  box-shadow: 0 1px 5px rgba(0, 0, 0, .25);
  pointer-events: none;
}
.live-dot {
  position: absolute; right: 5px; top: 50%; transform: translateY(-50%);
  width: 8px; height: 8px; border-radius: 50%; background: #ef4444;
  animation: live-pulse 1.4s ease-in-out infinite;
  pointer-events: none;
}
@keyframes live-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, .45); }
  50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0); }
}

.hover-tip {
  position: absolute; top: -26px; transform: translateX(-50%);
  background: #303133; color: #fff; font-size: 12px;
  padding: 2px 8px; border-radius: 4px; white-space: nowrap;
  pointer-events: none; z-index: 3;
}
.hover-tip::after {
  content: ''; position: absolute; left: 50%; bottom: -4px; transform: translateX(-50%);
  border: 4px solid transparent; border-top-color: #303133; border-bottom: none;
}

.ruler { position: relative; height: 20px; margin-top: 2px; }
.tick { position: absolute; top: 0; }
.tick-line { width: 1px; height: 6px; background: #d4d7e3; margin: 0 auto; }
.tick-label {
  transform: translateX(-50%); margin-left: 0.5px; padding-top: 4px;
  font-size: 12px; color: #606266; white-space: nowrap; font-variant-numeric: tabular-nums;
}

.tl-footer {
  display: flex; flex-wrap: wrap; align-items: center; gap: 18px;
  padding: 6px 2px 0; font-size: 12.5px; color: #909399;
}
.jump-box { display: inline-flex; align-items: center; gap: 6px; }
.jump-time { width: 118px; }
.tl-footer b { color: #303133; font-weight: 600; }
.tl-footer .pos { color: var(--brand); }
.grow { flex: 1; }

.iv-head { display: flex; align-items: center; gap: 8px; padding: 10px 2px 5px;
           border-top: 1px solid #f0ecfd; margin-top: 6px; }
.iv-head .t { font-weight: 600; font-size: 13px; color: #2c2846; }
.iv-head .cnt { background: var(--brand); color: #fff; border-radius: 999px; font-size: 11px;
                padding: 0 7px; line-height: 18px; }
.iv-head .hint { font-size: 11px; color: #a8a2c0; margin-left: auto; }
.iv-tab { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.iv-tab th { text-align: left; color: #8a86a3; font-weight: 500; padding: 4px 14px 4px 0;
             border-bottom: 1px solid #ece8fb; white-space: nowrap;
             position: sticky; top: 0; background: #fff; z-index: 1; }
.iv-tab td { padding: 5px 14px 5px 0; color: #3c3852; border-bottom: 1px dashed #f1eefa;
             font-variant-numeric: tabular-nums; white-space: nowrap; }
.iv-tab tbody tr { cursor: pointer; }
.iv-tab tbody tr:hover td { color: var(--brand); background: #faf8ff; }
.iv-tab .empty { text-align: center; color: #b9b3cc; cursor: default; padding: 14px 0; }
.iv-tab .fname { max-width: 210px; overflow: hidden; text-overflow: ellipsis;
                 font-family: Consolas, monospace; font-size: 12px; color: #55516e; }
.iv-tab .ftype { font-size: 11px; border-radius: 999px; padding: 0 7px; line-height: 18px; white-space: nowrap; }
.iv-tab .ftype.h { background: #efe9ff; color: #6b4df0; }
.iv-tab .ftype.s { background: #eef4ff; color: #4d7df0; }
.iv-tab .ops { white-space: nowrap; }
.iv-tab .ops .dl { font-size: 12px; color: var(--brand); margin-left: 10px; margin-right: 2px; text-decoration: none; }
.iv-tab .ops .dl:hover { text-decoration: underline; }
.iv-tab .ops .del { margin-left: 10px; }
.tbl-scroll { max-height: 300px; overflow-y: auto; }
.pg-row { display: flex; justify-content: flex-end; margin-top: 8px; }
</style>
