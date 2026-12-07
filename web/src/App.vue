<template>
  <div class="app">
    <!-- 顶栏 -->
    <header class="header">
      <div class="brand">
        <el-icon :size="22" color="#7b5cf5"><VideoCameraFilled /></el-icon>
        <span class="title">直播间爬取与录制</span>
      </div>
      <div class="spacer"></div>
      <el-tag
        :type="backendLost ? 'danger' : dataSource === 'backend' ? 'success' : 'warning'"
        effect="plain"
        round
        size="small"
      >
        {{ backendLost ? '后端离线' : dataSource === 'backend' ? '已连接后端' : '演示数据' }}
      </el-tag>
      <el-button size="small" :loading="roomsLoading" @click="loadRooms(true)">
        <el-icon><Refresh /></el-icon>&nbsp;刷新
      </el-button>
      <el-button size="small" @click="settingsOpen = true">
        <el-icon><Setting /></el-icon>&nbsp;设置
      </el-button>
      <el-button v-if="authEnabled" size="small" @click="onLogout">
        <el-icon><SwitchButton /></el-icon>&nbsp;退出
      </el-button>
      <span class="clock">{{ clock }}</span>
    </header>

    <!-- 主体：左 1/3（监控列表 + 实时直播）/ 右 2/3（播放器 + 录制时间流） -->
    <div class="main">
      <aside class="left">
        <div class="watch">
          <div class="panel-head">
            <span>监控列表</span>
            <span class="sp"></span>
            <el-button type="primary" size="small" plain @click="addDlg = true">
              <el-icon><Plus /></el-icon>&nbsp;添加房间
            </el-button>
          </div>
          <RoomList
            :rooms="rooms"
            :selected-rid="selectedRid"
            :removable="true"
            @select="onSelectRoom"
            @refresh="loadRooms(true)"
            @remove="onRemoveRoom"
          />
        </div>
        <CrawlPanel :selected-rid="selectedRid" @select="onSelectRoom" />
      </aside>
      <section class="right">
        <template v-if="currentRoom">
          <RoomHeader :room="currentRoom" :timeline="timeline" />
          <PlayerPanel
            :room="currentRoom"
            :timeline="timeline"
            :playhead-ms="playheadMs"
            :mock-mode="dataSource !== 'backend'"
            :live="effectiveLive"
            :follow-live="followLive"
            :seek-nonce="seekNonce"
            @seek="onSeek"
          />
          <RecordingTimeline
            v-if="timeline"
            :timeline="timeline"
            :playhead-ms="playheadMs"
            :live="effectiveLive"
            :rid="selectedRid"
            @seek="onSeek"
            @play-file="onPlayFile"
            @date-change="onDateChange"
            @refresh="refreshTimeline"
          />
        </template>
        <el-empty v-else-if="!roomsLoading" description="请选择左侧直播间" />
      </section>
    </div>
  </div>
  <SettingsDialog v-model="settingsOpen" />
  <el-dialog v-model="addDlg" title="添加抖音直播间" width="460px">
    <el-form label-width="72px">
      <el-form-item label="直播间">
        <el-input v-model="addRid" clearable
          placeholder="房间号或直播页链接，如 https://live.douyin.com/106288756897" />
      </el-form-item>
      <el-form-item label="备注名">
        <el-input v-model="addAlias" clearable placeholder="留空则自动使用主播名" />
      </el-form-item>
    </el-form>
    <div class="add-tip">
      提交时会先实时校验，仅能添加真实存在的抖音直播间；添加后自动进入监控列表，
      开播即自动录制（可在监控列表卡片上悬停 × 移出）。
    </div>
    <template #footer>
      <el-button @click="addDlg = false">取消</el-button>
      <el-button type="primary" :loading="adding" @click="onAddRoom">确认添加</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import RoomList from './components/RoomList.vue'
import CrawlPanel from './components/CrawlPanel.vue'
import RoomHeader from './components/RoomHeader.vue'
import PlayerPanel from './components/PlayerPanel.vue'
import RecordingTimeline from './components/RecordingTimeline.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import { fetchRooms, fetchTimeline, detectBackend, addRoom, removeRoom, fetchAuthStatus, logout } from './api/client.js'
import { fmtClock } from './utils/format.js'

const rooms = ref([])
const dataSource = ref('mock')
const backendLost = ref(false)
const roomsLoading = ref(false)
const selectedRid = ref('')
const timeline = ref(null)
const playheadMs = ref(0)
const seekNonce = ref(0)
const settingsOpen = ref(false)
const authEnabled = ref(false)

let pollTimer = null
let tlTimer = null
let clockTimer = null
let timelineSeq = 0
const now = ref(Date.now())
const clock = computed(() => fmtClock(now.value))

const crawlSelected = ref(null) // 选中了爬取区里不在监控列表的房间
const currentRoom = computed(() =>
  rooms.value.find((r) => r.rid === selectedRid.value)
  || (crawlSelected.value && crawlSelected.value.rid === selectedRid.value ? crawlSelected.value : null)
)

// 直播跟随：录制中的房间每 5s 刷新时间流；用户贴近直播边缘（<30s）时自动追到最新分段
const followLive = ref(true)
const isLiveRoom = computed(() => {
  const st = currentRoom.value && currentRoom.value.status
  return st === 'RECORDING' || st === 'LIVE'
})
const isViewingLatest = computed(() => {
  const t = timeline.value
  if (!t) return true
  const dates = Array.isArray(t.available_dates) ? t.available_dates : []
  return !t.date || dates.length === 0 || t.date === dates[0]
})
const effectiveLive = computed(() => isLiveRoom.value && isViewingLatest.value)

async function refreshTimeline() {
  const rid = selectedRid.value
  if (dataSource.value !== 'backend' || !rid) return
  if (document.visibilityState === 'hidden') return
  const date = timeline.value && timeline.value.date ? timeline.value.date : ''
  try {
    const res = await fetchTimeline(rid, date)
    if (res.source !== 'backend' || !res.timeline || selectedRid.value !== rid) return
    if ((timeline.value && timeline.value.date ? timeline.value.date : '') !== date) return
    const latest = Array.isArray(res.timeline.available_dates) ? res.timeline.available_dates[0] : ''
    if (followLive.value && latest && date && latest !== date) {
      await onDateChange(latest)
      return
    }
    const prev = timeline.value
    const grew = !prev || res.timeline.segments.length > prev.segments.length
    const atEdge = !!(prev && prev.session.end - playheadMs.value < 30000)
    timeline.value = res.timeline
    // 只在新分段落盘时推进播放头，避免每次轮询都切换视频源打断播放
    if (followLive.value && atEdge && grew) playheadMs.value = res.timeline.session.end
  } catch { /* 静默重试 */ }
}

function clampPlayhead(t) {
  const s = t.session
  const n = Date.now()
  return Math.min(Math.max(n, s.start), s.end)
}

async function loadRooms(force = false) {
  roomsLoading.value = true
  try {
    await detectBackend(force)
    const res = await fetchRooms()
    rooms.value = res.rooms
    dataSource.value = res.source
    backendLost.value = false
    // 保持/修正选中项：爬取区选中的房间不在监控列表里也应保留
    const inRooms = rooms.value.some((r) => r.rid === selectedRid.value)
    const inCrawl = !!(crawlSelected.value && crawlSelected.value.rid === selectedRid.value)
    if (!selectedRid.value || (!inRooms && !inCrawl)) {
      const prefer = rooms.value.find((r) => r.status === 'RECORDING') || rooms.value[0]
      if (prefer) {
        await onSelectRoom(prefer)
      } else {
        selectedRid.value = ''
        crawlSelected.value = null
        timeline.value = null
        playheadMs.value = 0
      }
    }
  } catch (e) {
    // 后端曾连接成功后中断：保留最后一次数据并明确提示，不覆盖为演示数据
    if (dataSource.value === 'backend') {
      if (!backendLost.value) ElMessage.warning('后端连接中断，正在显示最后一次数据')
      backendLost.value = true
    } else if (!rooms.value.length) {
      ElMessage.error(e && e.message ? e.message : '房间列表加载失败')
    }
  } finally {
    roomsLoading.value = false
  }
}

// ---- 添加 / 移出监控房间 ----
const addDlg = ref(false)
const addRid = ref('')
const addAlias = ref('')
const adding = ref(false)

async function onAddRoom() {
  if (!addRid.value.trim()) { ElMessage.warning('请输入房间号或直播页链接'); return }
  adding.value = true
  try {
    const snap = await addRoom(addRid.value.trim(), addAlias.value.trim())
    addDlg.value = false
    addRid.value = ''
    addAlias.value = ''
    ElMessage.success('已添加：' + ((snap && (snap.alias || snap.anchor_name)) || '房间') + '（开播即自动录制）')
    await loadRooms(true)
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '添加失败')
  } finally {
    adding.value = false
  }
}

async function onRemoveRoom(room) {
  try {
    await ElMessageBox.confirm(
      '移出监控列表「' + (room.alias || room.rid) + '」？其录制也会停止（已录制的分段文件保留）。',
      '移出房间', { type: 'warning', confirmButtonText: '移出', cancelButtonText: '取消' }
    )
  } catch { return }
  try {
    await removeRoom(room.rid)
    ElMessage.success('已移出监控列表')
    if (selectedRid.value === room.rid) { selectedRid.value = ''; crawlSelected.value = null }
    await loadRooms(true)
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '移除失败')
  }
}

async function onSelectRoom(room) {
  const rid = typeof room === 'string' ? room : String((room && room.rid) || '')
  if (!rid) return
  const target = typeof room === 'object' && room
    ? room
    : (rooms.value.find((r) => r.rid === rid) || { rid })
  selectedRid.value = rid
  crawlSelected.value = target
  const seq = ++timelineSeq
  try {
    const res = await fetchTimeline(rid)
    if (seq !== timelineSeq || selectedRid.value !== rid) return
    dataSource.value = res.source
    timeline.value = res.timeline
    const roomLive = ['LIVE', 'RECORDING'].includes(String(target.status || ''))
    const latest = Array.isArray(res.timeline.available_dates) ? res.timeline.available_dates[0] : ''
    const live = roomLive && (!latest || !res.timeline.date || res.timeline.date === latest)
    followLive.value = live
    playheadMs.value = live ? clampPlayhead(res.timeline) : res.timeline.session.start
  } catch (e) {
    if (seq !== timelineSeq || selectedRid.value !== rid) return
    timeline.value = null
    playheadMs.value = 0
    ElMessage.error(e && e.message ? e.message : '时间流加载失败')
  }
}

async function onDateChange(date) {
  const rid = selectedRid.value
  if (!rid || !date) return
  const seq = ++timelineSeq
  try {
    const res = await fetchTimeline(rid, date)
    if (seq !== timelineSeq || selectedRid.value !== rid) return
    dataSource.value = res.source
    timeline.value = res.timeline
    const latest = Array.isArray(res.timeline.available_dates) ? res.timeline.available_dates[0] : ''
    const live = isLiveRoom.value && (!latest || res.timeline.date === latest)
    followLive.value = live
    playheadMs.value = live ? clampPlayhead(res.timeline) : res.timeline.session.start
  } catch (e) {
    if (seq === timelineSeq) ElMessage.error(e && e.message ? e.message : '日期切换失败')
  }
}

function onSeek(ms) {
  const t = timeline.value
  if (!t) return
  playheadMs.value = Math.min(Math.max(ms, t.session.start), t.session.end)
  // 仅在看最新日期且房间正在直播时，拖回直播边缘才恢复跟随
  followLive.value = isViewingLatest.value && isLiveRoom.value
    && (t.session.end - playheadMs.value < 30000)
  seekNonce.value += 1
}

// 文件清单跨日期：先切到文件所属日期，再按时间定位，避免 seek 被当前时间流裁剪
async function onPlayFile(file) {
  if (!file || !Number.isFinite(file.start)) return
  const date = String(file.date || '')
  if (date && timeline.value && timeline.value.date !== date) {
    await onDateChange(date)
    if (!timeline.value || timeline.value.date !== date) return
  }
  onSeek(file.start)
}

async function onLogout() {
  try {
    await ElMessageBox.confirm('退出后需要重新输入访问令牌，确定退出？', '退出登录', {
      type: 'warning', confirmButtonText: '退出', cancelButtonText: '取消',
    })
  } catch { return }
  try {
    await logout()
    window.location.assign('/')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '退出失败')
  }
}

onMounted(async () => {
  try {
    const auth = await fetchAuthStatus()
    authEnabled.value = !!(auth && auth.enabled)
  } catch { /* 未启用或会话失效时由请求层处理 */ }
  await loadRooms()
  pollTimer = setInterval(() => {
    // 始终轮询，后端恢复后能自动切回真实数据
    loadRooms(true)
  }, 20000)
  tlTimer = setInterval(refreshTimeline, 5000)
  clockTimer = setInterval(() => { now.value = Date.now() }, 1000)
})

onBeforeUnmount(() => {
  clearInterval(pollTimer)
  clearInterval(tlTimer)
  clearInterval(clockTimer)
})
</script>

<style scoped>
.app { height: 100%; display: flex; flex-direction: column; }
.header {
  height: 52px; flex: none; background: #fff;
  border-bottom: 1px solid #eceef3;
  display: flex; align-items: center; gap: 12px; padding: 0 18px;
}
.brand { display: flex; align-items: center; gap: 8px; }
.title { font-size: 16px; font-weight: 700; }
.spacer { flex: 1; }
.clock { font-size: 13px; color: #909399; font-variant-numeric: tabular-nums; }

.main { flex: 1; display: flex; min-height: 0; }
.left {
  flex: 0 0 33.33%; min-width: 300px; background: #eef0f6;
  border-right: 1px solid #eceef3; min-height: 0;
  display: flex; flex-direction: column;
}
.watch {
  flex: 0 1 auto; min-height: 140px; max-height: 62%; background: #fff;
  border-top: 1px solid #e3e6ee;
  display: flex; flex-direction: column;
}
.panel-head {
  flex: none; padding: 10px 14px 4px;
  font-size: 12px; font-weight: 700; color: #5a5f6e; letter-spacing: 1px;
  display: flex; align-items: center;
}
.panel-head .sp { flex: 1; }
.add-tip {
  margin: 4px 8px 0; padding: 8px 12px; border-radius: 8px;
  background: #f6f3ff; color: #7b5cf5; font-size: 12px; line-height: 1.7;
}
.watch :deep(.room-list) { flex: 1 1 auto; min-height: 0; }
.right {
  flex: 1; min-width: 0; padding: 12px 14px;
  display: flex; flex-direction: column; gap: 12px;
  overflow: auto;
}
</style>
