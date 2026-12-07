<template>
  <el-dialog :model-value="modelValue" title="设置" width="560px"
             @update:model-value="$emit('update:modelValue', $event)" @open="load">
    <div class="set-row">
      <div class="set-lab">录制存放路径</div>
      <div class="set-line">
        <el-input v-model="rootPath" clearable
                  placeholder="如 D:\recordings（留空恢复默认路径）" />
        <el-button type="primary" :loading="savingRoot" @click="saveRoot">保存路径</el-button>
        <el-button link type="primary" :loading="savingRoot" @click="restoreRoot">恢复默认</el-button>
      </div>
      <span class="set-tip">保存后立即生效：新录制写入新路径；已有文件保留在原路径。路径变更会自动重启录制器。</span>
      <span v-if="envRoot" class="set-tip source-warn">
        环境变量 RECORDINGS_ROOT 已生效（{{ envRoot }}），优先级高于界面修改和 rooms.json；
        重启后仍以环境变量为准，界面修改只在本次运行生效。
      </span>
      <span v-else class="set-tip">
        当前路径来源：{{ rootSource === 'config' ? 'rooms.json 配置' : '默认路径' }}
        <template v-if="defaultRoot">；留空“恢复默认”将切换到 {{ defaultRoot }}</template>
      </span>
    </div>
    <div class="set-row">
      <div class="set-lab">整合区间</div>
      <div class="set-line">
        <el-select v-model="mergeMinutes" class="merge-select">
          <el-option v-for="o in mergeOptions" :key="o.v" :label="o.t" :value="o.v" />
        </el-select>
        <el-button type="primary" :loading="savingMerge" @click="saveMerge">保存粒度</el-button>
      </div>
      <span class="set-tip">采集始终为 10s 小分段（已归档保留）；此处只决定归并粒度，默认 1 小时，修改后从下一区段生效。</span>
    </div>
    <div class="set-row">
      <div class="set-lab">录制保留</div>
      <div class="set-line retain-line">
        <el-input-number v-model="retentionDays" :min="0" :max="3650" :step="1"
                         controls-position="right" class="num" />
        <span class="unit">天（0=不清理）</span>
        <el-input-number v-model="minFreeGb" :min="0" :max="100000" :step="1"
                         controls-position="right" class="num" />
        <span class="unit">GB 最低剩余</span>
        <el-button type="primary" :loading="savingRetention" @click="saveRetention">保存策略</el-button>
      </div>
      <span class="set-tip">按录像时间清理（优先文件名/ meta.start_ms，缺失才用 mtime）；剩余空间低于阈值时后台删除最旧的 hourly/parts 归档，仍不足则暂停录制，空间恢复后自动继续。0 表示不启用。</span>
    </div>
    <template #footer>
      <el-button @click="$emit('update:modelValue', false)">关闭</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { ref } from 'vue'
import { ElMessage } from 'element-plus'
import { fetchSettings, saveSettings } from '../api/client.js'

defineProps({ modelValue: { type: Boolean, default: false } })
defineEmits(['update:modelValue'])

const rootPath = ref('')
const rootSource = ref('')
const defaultRoot = ref('')
const envRoot = ref('')
const savingRoot = ref(false)
// 整合粒度：采集始终是 10s 小分段，此处决定归并区间（分钟），默认 1 小时
const mergeMinutes = ref(60)
const savingMerge = ref(false)
const retentionDays = ref(0)
const minFreeGb = ref(0)
const savingRetention = ref(false)
const mergeOptions = [
  { v: 10, t: '10 分钟' },
  { v: 30, t: '30 分钟' },
  { v: 60, t: '1 小时（默认）' },
  { v: 120, t: '2 小时' },
  { v: 240, t: '4 小时' },
  { v: 480, t: '8 小时' },
  { v: 1440, t: '24 小时' },
]

function applySettings(s) {
  if (!s) return
  if (s.recordings_root) rootPath.value = s.recordings_root
  rootSource.value = s.source || ''
  defaultRoot.value = s.default_root || ''
  envRoot.value = s.env_root || ''
  if (Number(s.merge_minutes) > 0) mergeMinutes.value = Number(s.merge_minutes)
  if (s.retention_days != null) retentionDays.value = Number(s.retention_days)
  if (s.min_free_gb != null) minFreeGb.value = Number(s.min_free_gb)
}

async function load() {
  try {
    applySettings(await fetchSettings())
  } catch { /* 演示模式无设置接口 */ }
}

async function saveMerge() {
  savingMerge.value = true
  try {
    const s = await saveSettings(undefined, mergeMinutes.value)
    if (Number(s.merge_minutes) > 0) mergeMinutes.value = Number(s.merge_minutes)
    ElMessage.success('整合区间已保存：每 ' + mergeMinutes.value + ' 分钟一个视频（从下一区段生效）')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '保存失败')
  } finally { savingMerge.value = false }
}

async function saveRoot() {
  const resetting = !rootPath.value.trim()
  savingRoot.value = true
  try {
    const s = await saveSettings(rootPath.value.trim())
    applySettings(s)
    ElMessage.success((resetting ? '已恢复默认路径：' : '录制路径已保存：') + s.recordings_root)
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '保存失败')
  } finally { savingRoot.value = false }
}

async function restoreRoot() {
  rootPath.value = ''
  await saveRoot()
}

async function saveRetention() {
  savingRetention.value = true
  try {
    const s = await saveSettings(undefined, undefined, retentionDays.value, minFreeGb.value)
    if (s.retention_days != null) retentionDays.value = Number(s.retention_days)
    if (s.min_free_gb != null) minFreeGb.value = Number(s.min_free_gb)
    ElMessage.success('保留策略已保存')
  } catch (e) {
    ElMessage.error(e && e.message ? e.message : '保存失败')
  } finally {
    savingRetention.value = false
  }
}
</script>

<style scoped>
.set-row { padding: 2px 0 16px; }
.set-lab { font-size: 13px; font-weight: 600; color: #2c2846; margin-bottom: 8px; }
.set-line { display: flex; align-items: center; gap: 8px; }
.retain-line { flex-wrap: wrap; }
.retain-line .num { width: 120px; flex: none; }
.retain-line .unit { font-size: 12px; color: #909399; }
.merge-select { width: 160px; }
.set-tip { display: block; margin-top: 7px; font-size: 11px; color: #a8a2c0; line-height: 1.6; }
.source-warn {
  margin-top: 8px; padding: 6px 9px; border-radius: 6px;
  background: #fff7e6; color: #b26a00;
}
</style>
