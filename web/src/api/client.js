// 数据源适配层：优先请求真实后端（server-node，或历史版本 server/main.py），不可用时自动回退到内置演示数据
//
// 后端契约（与旧项目 docs/API说明.md 的响应包裹一致 {code,message,data}）：
//   GET /api/health                          -> { status }
//   GET /api/rooms                           -> [房间]
//   GET /api/rooms/{rid}/timeline?date=      -> 时间流（sessions/segments/markers）
// 房间状态枚举沿用旧项目: LIVE/OFFLINE/NEED_CREDENTIAL/UNKNOWN/RECORDING/DISABLED

import { demoRooms, demoTimeline } from '../mock/demo.js'

const BASE = import.meta.env.VITE_API_BASE || '/api'

let redirectingToLogin = false
function redirectToLogin() {
  if (redirectingToLogin || typeof window === 'undefined') return
  redirectingToLogin = true
  window.location.assign('/')
}

function checkAuth(resp) {
  if (resp.status === 401) {
    redirectToLogin()
    throw new Error('登录已失效，请重新登录')
  }
  return resp
}

let backendOnline = null // null=未探测, true/false
let hadBackend = false   // 本页面曾成功连接过后端；之后断线时不再用演示数据覆盖
// 'mock' 强制演示：localStorage dataMode=mock 或 URL 带 ?mock=1
let modeOverride = localStorage.getItem('dataMode')
  || (new URLSearchParams(location.search).get('mock') === '1' ? 'mock' : null)

function offlineError() { return new Error('后端连接中断，正在显示最后一次数据') }

async function fetchJson(path, timeoutMs = 2500) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const resp = await fetch(BASE + path, { signal: ctrl.signal, credentials: 'same-origin' })
    checkAuth(resp)
    if (!resp.ok) throw new Error('HTTP ' + resp.status)
    const body = await resp.json()
    if (body && body.code === 200) return body.data
    throw new Error((body && body.message) || '响应异常')
  } finally {
    clearTimeout(timer)
  }
}

/** 探测真实后端是否可用（带缓存结果） */
export async function detectBackend(force = false) {
  if (modeOverride === 'mock') { backendOnline = false; return false }
  if (backendOnline !== null && !force) return backendOnline
  try {
    const data = await fetchJson('/health', 2000)
    backendOnline = !!(data && data.status === 'ok')
    if (backendOnline) hadBackend = true
  } catch {
    backendOnline = false
  }
  return backendOnline
}

export function backendState() { return backendOnline }

/** 房间列表 */
export async function fetchRooms() {
  const online = await detectBackend()
  if (!online) {
    if (hadBackend) throw offlineError()
    return { source: 'mock', rooms: demoRooms() }
  }
  const rooms = await fetchJson('/rooms', 12000)
  if (!Array.isArray(rooms)) throw new Error('房间列表响应异常')
  return { source: 'backend', rooms }
}

/** 爬取到的直播间：录制目录发现的房间 + 配置房间探测状态；后端不可用时回落演示数据 */
export async function fetchDiscover() {
  const online = await detectBackend()
  if (!online) {
    if (hadBackend) throw offlineError()
    return demoRooms().slice(0, 6)
  }
  const items = await fetchJson('/discover', 12000)
  if (!Array.isArray(items)) throw new Error('直播间列表响应异常')
  return items
}

/** 添加监控房间（后端先校验真实抖音直播间，再写入 rooms.json） */
export async function addRoom(rid, alias = '') {
  const online = await detectBackend()
  if (!online) throw new Error('后端不可用，无法添加房间')
  const resp = await fetch(BASE + '/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rid, alias }),
  })
  checkAuth(resp)
  const body = await resp.json().catch(() => null)
  if (!resp.ok || !body || body.code !== 200) {
    throw new Error((body && body.message) || 'HTTP ' + resp.status)
  }
  return body.data
}

/** 移出监控列表（后端同步停止该房间录制） */
export async function removeRoom(rid) {
  const resp = await fetch(BASE + '/rooms/' + encodeURIComponent(rid), { method: 'DELETE' })
  checkAuth(resp)
  const body = await resp.json().catch(() => null)
  if (!resp.ok || !body || body.code !== 200) {
    throw new Error((body && body.message) || 'HTTP ' + resp.status)
  }
  return body.data
}

/** 某房间的录制时间流；date 为 YYYYMMDD，省略时取最新日期 */
export async function fetchTimeline(rid, date = '') {
  const online = await detectBackend()
  if (!online) {
    if (hadBackend) throw offlineError()
    return { source: 'mock', timeline: demoTimeline(rid) }
  }
  const suffix = date ? '?date=' + encodeURIComponent(date) : ''
  const data = await fetchJson('/rooms/' + encodeURIComponent(rid) + '/timeline' + suffix, 10000)
  if (!data || !data.session) throw new Error('时间流响应异常')
  return { source: 'backend', timeline: data }
}

/** 手动切片标记：真实模式下交给后端持久化，演示模式仅本地生效（由调用方处理） */
export async function pushClipMarker(rid, atMs, label) {
  const online = await detectBackend()
  if (online) {
    try {
      await fetchJson('/rooms/' + encodeURIComponent(rid) + '/clip?at=' + Math.round(atMs), 3000)
      return true
    } catch { return false }
  }
  return false
}


// ---- 录制片段清单（服务端分页，跨日期全部 mp4） ----

/** 分页拉取房间全部录制片段（kind: all | hourly | segment，最新在前） */
export async function fetchFiles(rid, page = 1, size = 20, kind = 'all') {
  const online = await detectBackend()
  if (!online) {
    if (hadBackend) throw offlineError()
    return { total: 0, page, size, rows: [] }
  }
  return fetchJson('/rooms/' + encodeURIComponent(rid) + '/files?page=' + page + '&size=' + size + '&kind=' + kind, 8000)
}

async function deleteRecordings(rid, payload) {
  const resp = await fetch(BASE + '/rooms/' + encodeURIComponent(rid) + '/files', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  checkAuth(resp)
  const body = await resp.json().catch(() => null)
  if (!resp.ok || !body || body.code !== 200) {
    throw new Error((body && body.message) || 'HTTP ' + resp.status)
  }
  return body.data
}

/** 硬删除一个已合并的 hourly 录像（同时删除 meta 与对应 parts 归档） */
export function deleteRecording(rid, file) {
  return deleteRecordings(rid, { file })
}

/** 硬删除该房间全部已合并录像和 parts 源分段归档；当前录制分段不受影响 */
export function deleteAllRecordings(rid) {
  return deleteRecordings(rid, { all: true })
}

/** 清理尚未合并的顶层原始分段；保留正在写入/刚结束的最新分段 */
export function deleteRawSegments(rid) {
  return deleteRecordings(rid, { raw: true })
}
// ---- 服务设置（录制存放路径） ----

/** 读取服务设置 */
export async function fetchSettings() {
  const online = await detectBackend()
  if (!online) throw new Error('后端不可用')
  return fetchJson('/settings', 4000)
}

/** 修改录制配置：只提交调用方明确提供的字段，避免保存粒度时误改路径 */
export async function saveSettings(recordingsRoot, mergeMinutes, retentionDays, minFreeGb) {
  const payload = {}
  if (recordingsRoot !== undefined) payload.recordings_root = recordingsRoot
  if (mergeMinutes !== undefined) payload.merge_minutes = mergeMinutes
  if (retentionDays !== undefined) payload.retention_days = retentionDays
  if (minFreeGb !== undefined) payload.min_free_gb = minFreeGb
  const resp = await fetch(BASE + '/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  checkAuth(resp)
  const body = await resp.json().catch(() => null)
  if (!resp.ok || !body || body.code !== 200) {
    throw new Error((body && body.message) || 'HTTP ' + resp.status)
  }
  return body.data
}

/** 当前服务是否启用访问令牌（用于显示退出按钮） */
export async function fetchAuthStatus() {
  if (modeOverride === 'mock') return { enabled: false }
  try {
    return await fetchJson('/auth', 3000)
  } catch {
    return { enabled: false }
  }
}

/** 退出登录：清除服务端会话与浏览器 Cookie */
export async function logout() {
  const resp = await fetch(BASE + '/logout', { method: 'POST', credentials: 'same-origin' })
  const body = await resp.json().catch(() => null)
  if (!resp.ok || !body || body.code !== 200) {
    throw new Error((body && body.message) || 'HTTP ' + resp.status)
  }
  return body.data
}

export { BASE }
