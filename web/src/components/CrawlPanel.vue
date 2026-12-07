<template>
  <section class="crawl">
    <div class="panel-head">
      <span class="t">爬取的实时直播间</span>
      <span class="badge">{{ mapped.length }}</span>
      <span class="sp"></span>
      <el-button link size="small" @click="load">刷新</el-button>
    </div>
    <el-scrollbar class="scroll">
      <div v-if="mapped.length" class="grid">
        <div v-for="x in mapped" :key="x.rid" class="tile"
             :class="{ sel: x.rid === selectedRid }"
             @click="emit('select', x)">
          <video v-if="!broken[x.rid]"
                 :ref="(el) => setTileRef(el, x.rid)"
                 :src="fallbackSrc(x.rid)"
                 :poster="'/api/rooms/' + x.rid + '/snapshot?t=' + tick"
                 muted autoplay playsinline
                 @ended="chaseOne(x.rid)" @error="onImgErr(x.rid)"></video>
          <div v-else class="ph"><el-icon :size="26"><video-camera /></el-icon></div>
          <el-tooltip v-if="x.note" :content="x.note" placement="top">
            <span class="warn"><el-icon><WarningFilled /></el-icon></span>
          </el-tooltip>
          <span class="pill" :class="x.status === 'RECORDING' ? 'rec' : 'live'">
            <i class="dot"></i>{{ x.status === "RECORDING" ? "录制中" : "直播中" }}
          </span>
          <div class="ov">
            <span class="nm">{{ x.alias }}</span>
            <span v-if="x.viewer_count" class="vw">{{ x.viewer_count }} 人观看</span>
          </div>
        </div>
      </div>
      <el-empty v-else description="暂无正在直播的房间" :image-size="70" />
    </el-scrollbar>
    <div class="foot">实时画面（延迟约 12~22 秒）· 仅显示正在直播的房间</div>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue"
import { VideoCamera } from "@element-plus/icons-vue"
import { fetchDiscover } from "../api/client"
import { meaningfulNote } from "../utils/note.js"

defineProps({ selectedRid: { type: String, default: null } })
const emit = defineEmits(["select"])

const items = ref([])
const broken = reactive({})
const fallback = reactive({})  // rid -> HLS 失败后是否切换到 10s 分段追帧
const vid = reactive({})       // rid -> 当前播放的 10s 分段文件名
const tick = ref(0)
let timer = null
let chaseTimer = null
const tileEls = {}
const attaching = {}
let hlsByRid = {}
let HlsMod = null

const mapped = computed(() => items.value
  .filter((x) => ["LIVE", "RECORDING"].includes(x.status)) // 只保留正在直播的
  .map((x) => ({
    rid: String(x.rid),
    platform: x.platform || 'douyin',
    alias: x.alias || x.anchor_name || x.title || x.rid,
    anchor_name: x.anchor_name || '',
    title: x.title || '',
    status: x.status,
    viewer_count: x.viewer_count,
    note: meaningfulNote(x.note),
  })))

function onImgErr(rid) {
  enableFallback(rid)
  broken[rid] = true
  setTimeout(() => {  // 3 秒后自动重试，避免一次瞬时失败长期黑瓦片
    if (broken[rid]) { delete broken[rid]; tick.value += 1 }
  }, 3000)
}

function fallbackSrc(rid) {
  if (!fallback[rid] || !vid[rid]) return undefined
  return '/api/recordings/' + encodeURIComponent(rid) + '/' + encodeURIComponent(vid[rid])
}

function setTileRef(el, rid) {
  tileEls[rid] = el
  if (el) attachLive(rid, el)
  else {
    delete tileEls[rid]
    detachLive(rid)
  }
}

function detachLive(rid) {
  if (hlsByRid[rid]) { hlsByRid[rid].destroy(); delete hlsByRid[rid] }
}

function enableFallback(rid) {
  if (fallback[rid]) return
  fallback[rid] = true
  detachLive(rid)
  const el = tileEls[rid]
  if (el) {
    el.removeAttribute('src')
    try { el.load() } catch { /* ignore */ }
  }
  chaseOne(rid)
}

// 瓦片直播流：HLS 连续播放；失败自动回落 10s 分段追帧
async function attachLive(rid, el) {
  if (fallback[rid] || hlsByRid[rid] || attaching[rid]) return
  attaching[rid] = true
  try {
    if (!HlsMod) HlsMod = (await import('hls.js')).default
    if (tileEls[rid] !== el) return
    if (!HlsMod.isSupported()) { enableFallback(rid); return }
    const h = new HlsMod({ lowLatencyMode: true, liveSyncDurationCount: 1,
                           backBufferLength: 30, manifestLoadingMaxRetry: 3 })
    h.loadSource('/api/rooms/' + rid + '/live.m3u8')
    h.attachMedia(el)
    h.on(HlsMod.Events.ERROR, (_e, data) => {
      if (data.fatal) enableFallback(rid)
    })
    hlsByRid[rid] = h
    el.play().catch(() => {})
  } catch {
    enableFallback(rid)
  } finally {
    delete attaching[rid]
  }
}

async function chaseOne(rid) {
  if (!fallback[rid] || hlsByRid[rid]) return
  try {
    const r = await fetch('/api/rooms/' + encodeURIComponent(rid) + '/latest')
    if (r.ok) {
      const f = (await r.json()).data?.file
      if (f && vid[rid] !== f) vid[rid] = f  // src 变化触发重新装载并自动播放
    }
  } catch { /* 下一轮再试 */ }
}

async function chaseAll() {
  const jobs = []
  for (const x of mapped.value) jobs.push(chaseOne(x.rid))
  await Promise.all(jobs)
}

async function load() {
  try {
    const list = await fetchDiscover()
    if (Array.isArray(list)) {
      items.value = list
      for (const k of Object.keys(broken)) delete broken[k]
    }
  } catch { /* 保留旧数据 */ }
}

onMounted(() => {
  load()
  chaseAll()
  timer = setInterval(() => { load(); tick.value += 1 }, 10000)
  chaseTimer = setInterval(chaseAll, 5000)  // 5s 追最新分段
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
  if (chaseTimer) clearInterval(chaseTimer)
  for (const rid of Object.keys(hlsByRid)) detachLive(rid)
})
</script>

<style scoped>
.crawl { display: flex; flex-direction: column; flex: 1 1 0; min-height: 220px; }
.scroll { flex: 1; }
.scroll :deep(.el-scrollbar__view) { height: 100%; }
.panel-head { display: flex; align-items: center; gap: 6px; padding: 10px 12px 8px; }
.t { font-weight: 600; font-size: 13px; color: #2c2846; }
.badge { background: #7b5cf5; color: #fff; border-radius: 999px; font-size: 11px; padding: 0 7px; line-height: 18px; }
.sp { flex: 1; }
.grid { display: flex; flex-direction: column; gap: 10px; padding: 0 12px 8px; min-height: 100%; }
.tile { position: relative; flex: 1 1 0; min-height: 180px; border-radius: 8px; overflow: hidden; cursor: pointer;
        background: #f3f0fb; border: 1px solid rgba(123, 92, 245, 0.25); transition: border-color 0.15s; }
.tile:hover { border-color: #7b5cf5; }
.tile.sel { border: 2px solid #7b5cf5; }
.tile img, .tile video { width: 100%; height: 100%; object-fit: contain; display: block; background: #0b0d10; }
.ph { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: #b9a8f5; }
.pill { position: absolute; top: 6px; left: 6px; display: inline-flex; align-items: center; gap: 4px;
        font-size: 10px; padding: 1px 6px; border-radius: 999px; color: #fff; }
.pill.rec { background: rgba(239, 63, 63, 0.85); }
.pill.live { background: rgba(31, 178, 122, 0.85); }
.pill .dot { width: 5px; height: 5px; border-radius: 50%; background: #fff; animation: cpulse 1.2s infinite; }
.warn {
  position: absolute; top: 6px; right: 6px; width: 18px; height: 18px;
  display: flex; align-items: center; justify-content: center;
  border-radius: 50%; background: rgba(230, 162, 60, .92); color: #fff;
  font-size: 12px; cursor: help;
}
.ov { position: absolute; inset: auto 0 0 0; padding: 14px 8px 6px; display: flex; align-items: flex-end;
      justify-content: space-between; gap: 6px;
      background: linear-gradient(transparent, rgba(17, 12, 40, 0.72)); color: #fff; }
.nm { font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.vw { font-size: 10px; opacity: 0.85; white-space: nowrap; }
@keyframes cpulse { 0%, 100% { opacity: 1 } 50% { opacity: 0.3 } }
.foot { padding: 6px 12px; color: #8b86a3; font-size: 11px; border-top: 1px solid #f0ecfd; }
</style>
