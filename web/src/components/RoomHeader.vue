<template>
  <div class="room-header">
    <div class="left">
      <h2 class="name">{{ room.alias || room.rid }}</h2>
      <el-tag :type="meta.tag" size="small" effect="light" round>{{ meta.label }}</el-tag>
      <span class="rid">#{{ room.rid }}</span>
      <span v-if="room.anchor_name" class="anchor">主播：{{ room.anchor_name }}</span>
    </div>
    <div class="pills">
      <div class="pill">
        <span class="k"><el-icon><AlarmClock /></el-icon> 开播</span>
        <span class="v">{{ hasData ? fmtDateTime(timeline && timeline.session && timeline.session.start) : '—' }}</span>
      </div>
      <div class="pill">
        <span class="k"><el-icon><CircleClose /></el-icon> 下播</span>
        <span class="v">{{ isLive ? '—' : (hasData ? fmtDateTime(timeline && timeline.session && timeline.session.end) : '—') }}</span>
      </div>
      <div class="pill">
        <span class="k"><el-icon><Timer /></el-icon> 时长</span>
        <span class="v">{{ hasData ? fmtDuration(timeline && timeline.session && timeline.session.duration_s) : '—' }}</span>
      </div>
    </div>
    <div v-if="noteText" class="room-note">
      <el-icon><WarningFilled /></el-icon>
      <span>{{ noteText }}</span>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { statusMeta } from '../utils/status.js'
import { fmtDateTime, fmtDuration } from '../utils/format.js'
import { meaningfulNote } from '../utils/note.js'

const props = defineProps({
  room: { type: Object, required: true },
  timeline: { type: Object, default: null }
})

const meta = computed(() => statusMeta(props.room.status))
const noteText = computed(() => meaningfulNote(props.room.note))
const hasData = computed(() => !!(props.timeline && Array.isArray(props.timeline.segments) && props.timeline.segments.length))
const isLive = computed(() => ['LIVE', 'RECORDING'].includes(props.room.status))
</script>

<style scoped>
.room-header {
  background: #fff; border-radius: 12px; padding: 12px 18px;
  display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;
}
.left { display: flex; align-items: center; gap: 10px; min-width: 0; }
.name { margin: 0; font-size: 17px; font-weight: 700; white-space: nowrap; }
.rid { color: #c0c4cc; font-size: 12px; }
.anchor { color: #909399; font-size: 13px; }
.pills { display: flex; gap: 10px; flex-wrap: wrap; }
.pill {
  display: flex; align-items: center; gap: 8px;
  border: 1px solid var(--brand); border-radius: 999px; padding: 5px 14px;
}
.pill .k { color: var(--brand); font-size: 12.5px; display: inline-flex; align-items: center; gap: 3px; }
.pill .v { color: #303133; font-size: 12.5px; font-weight: 600; }
.room-note {
  flex-basis: 100%; display: flex; align-items: center; gap: 5px;
  padding: 6px 10px; border-radius: 8px;
  background: #fff7e6; color: #b26a00; font-size: 12px; line-height: 1.5;
}
.room-note span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
