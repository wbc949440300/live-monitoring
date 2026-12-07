<template>
  <div class="room-list">
    <div class="toolbar">
      <el-input v-model="keyword" placeholder="搜索房间 / 主播 / 房间号" clearable size="default">
        <template #prefix><el-icon><Search /></el-icon></template>
      </el-input>
      <el-radio-group v-model="filter" size="small" class="filter">
        <el-radio-button value="all">全部</el-radio-button>
        <el-radio-button value="living">直播中</el-radio-button>
        <el-radio-button value="recording">录制中</el-radio-button>
        <el-radio-button value="offline">未开播</el-radio-button>
      </el-radio-group>
    </div>
    <el-scrollbar class="scroll">
      <RoomCard
        v-for="room in filtered"
        :key="room.rid"
        :room="room"
        :active="room.rid === selectedRid"
        :removable="removable"
        @select="$emit('select', $event)"
        @remove="$emit('remove', $event)"
      />
      <el-empty v-if="!filtered.length" description="没有匹配的直播间" :image-size="80" />
    </el-scrollbar>
    <div class="footer">
      <span>共 {{ rooms.length }} 个房间 · 在播 {{ livingCount }}</span>
      <el-button link type="primary" size="small" @click="$emit('refresh')">
        <el-icon><Refresh /></el-icon>&nbsp;刷新
      </el-button>
    </div>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import RoomCard from './RoomCard.vue'

const props = defineProps({
  rooms: { type: Array, default: () => [] },
  selectedRid: { type: String, default: '' },
  removable: { type: Boolean, default: false }
})
defineEmits(['select', 'refresh', 'remove'])

const keyword = ref('')
const filter = ref('all')

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return props.rooms.filter((r) => {
    if (kw) {
      const hay = [r.alias, r.anchor_name, r.rid, r.title].filter(Boolean).join(' ').toLowerCase()
      if (!hay.includes(kw)) return false
    }
    if (filter.value === 'living') return r.status === 'LIVE'
    if (filter.value === 'recording') return r.status === 'RECORDING'
    if (filter.value === 'offline') return !['LIVE', 'RECORDING'].includes(r.status)
    return true
  })
})

const livingCount = computed(() => props.rooms.filter((r) => ['LIVE', 'RECORDING'].includes(r.status)).length)
</script>

<style scoped>
.room-list { height: 100%; display: flex; flex-direction: column; background: transparent; }
.toolbar { padding: 12px 10px 8px; display: flex; flex-direction: column; gap: 8px; }
.filter :deep(.el-radio-button__inner) { padding: 5px 10px; }
.scroll { flex: 1; min-height: 0; }
.footer {
  padding: 8px 14px; font-size: 12px; color: #909399;
  border-top: 1px solid #eceef3; display: flex; justify-content: space-between; align-items: center;
  background: #fff;
}
</style>
