<template>
  <div class="room-card" :class="{ active }" @click="$emit('select', room)">
    <div class="avatar" :style="{ background: avatarColor }">{{ avatarChar }}</div>
    <div class="body">
      <div class="line1">
        <span class="name">{{ room.alias || room.anchor_name || room.rid }}</span>
        <span class="plat" :style="{ background: plat.bg, color: plat.color }">{{ plat.label }}</span>
      </div>
      <div class="line2">{{ room.title || '（暂无标题）' }}</div>
      <div class="line3">
        <span class="dot" :class="{ pulse: meta.pulse }" :style="{ background: meta.color }"></span>
        <span class="status" :style="{ color: meta.color }">{{ meta.label }}</span>
        <span v-if="room.status === 'LIVE' || room.status === 'RECORDING'" class="viewers">
          <el-icon><User /></el-icon>{{ fmtCount(room.viewer_count) }}
        </span>
        <span class="time" :title="room.last_live_at ? '最后活跃：' + fmtDateTime(room.last_live_at) : '暂无活跃记录'">
          {{ room.last_live_at ? fmtHM(room.last_live_at) : '—' }}
        </span>
        <span class="rid">#{{ room.rid }}</span>
      </div>
      <div v-if="noteText" class="note" :title="noteText">
        <el-icon><WarningFilled /></el-icon>
        <span>{{ noteText }}</span>
      </div>
    </div>
    <button v-if="removable" class="rm" title="移出监控列表" @click.stop="$emit('remove', room)">
      <el-icon><Close /></el-icon>
    </button>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { statusMeta, platformMeta } from '../utils/status.js'
import { fmtHM, fmtDateTime } from '../utils/format.js'
import { meaningfulNote } from '../utils/note.js'

const props = defineProps({
  room: { type: Object, required: true },
  active: { type: Boolean, default: false },
  removable: { type: Boolean, default: false }
})
defineEmits(['select', 'remove'])

const meta = computed(() => statusMeta(props.room.status))
const noteText = computed(() => meaningfulNote(props.room.note))
const plat = computed(() => {
  const p = platformMeta(props.room.platform)
  return { label: p.label, color: p.color, bg: p.color + '1a' }
})
const avatarChar = computed(() => (props.room.anchor_name || props.room.alias || '?').trim().charAt(0))
const avatarColor = computed(() => {
  const palette = ['#7b5cf5', '#5bc4a0', '#f09a3e', '#7d90f0', '#ff9eb5', '#b08ff0']
  let h = 0
  for (const ch of String(props.room.rid)) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return palette[h % palette.length]
})

function fmtCount(n) {
  if (!n) return '0'
  return n >= 10000 ? (n / 10000).toFixed(1) + 'w' : String(n)
}
</script>

<style scoped>
.room-card {
  display: flex; gap: 10px; align-items: center;
  padding: 10px 12px; margin: 0 10px 8px;
  background: #fff; border: 1px solid #eceef3; border-radius: 10px;
  cursor: pointer; transition: all .15s;
}
.room-card:hover { border-color: var(--brand-light); box-shadow: 0 2px 10px rgba(123, 92, 245, .1); }
.room-card.active { border-color: var(--brand); background: var(--brand-light); }
.avatar {
  width: 42px; height: 42px; border-radius: 10px; flex: none;
  color: #fff; font-size: 17px; font-weight: 600;
  display: flex; align-items: center; justify-content: center;
}
.body { flex: 1; min-width: 0; }
.line1 { display: flex; align-items: center; gap: 6px; }
.name { font-weight: 600; font-size: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.plat { font-size: 11px; padding: 0 5px; border-radius: 4px; flex: none; line-height: 18px; }
.line2 { font-size: 12px; color: #909399; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.line3 { display: flex; align-items: center; gap: 6px; margin-top: 4px; font-size: 12px; color: #909399; }
.note {
  display: flex; align-items: center; gap: 3px; margin-top: 4px;
  font-size: 11.5px; line-height: 1.4; color: #e6a23c; min-width: 0;
}
.note span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dot.pulse { animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(34,197,94,.45);} 50% { box-shadow: 0 0 0 5px rgba(34,197,94,0);} }
.status { font-weight: 500; }
.viewers { display: inline-flex; align-items: center; gap: 2px; color: #606266; }
.time { margin-left: auto; }
.rid { color: #c0c4cc; font-size: 11px; }
.rm {
  flex: none; align-self: flex-start;
  width: 20px; height: 20px; border: none; border-radius: 6px;
  background: transparent; color: #c0c4cc; cursor: pointer;
  display: none; align-items: center; justify-content: center; padding: 0;
}
.room-card:hover .rm { display: inline-flex; }
.rm:hover { background: #fee; color: #f56c6c; }
</style>
