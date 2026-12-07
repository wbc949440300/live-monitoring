// 时间与体量的统一格式化
// 约定：所有时间戳一律为「毫秒（epoch ms）」，与旧项目 API 契约一致

export function pad(n) { return String(n).padStart(2, '0') }

/** epoch ms -> HH:MM:SS */
export function fmtClock(ms) {
  if (ms == null) return '-'
  const d = new Date(ms)
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
}

/** epoch ms -> HH:MM（时间轴刻度用） */
export function fmtHM(ms) {
  if (ms == null) return '-'
  const d = new Date(ms)
  return pad(d.getHours()) + ':' + pad(d.getMinutes())
}

/** epoch ms -> YYYY-MM-DD HH:mm:ss */
export function fmtDateTime(ms) {
  if (ms == null) return '-'
  const d = new Date(ms)
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + fmtClock(ms)
}

/** 秒数 -> 8:51:29 / 05:20 */
export function fmtDuration(sec) {
  if (sec == null) return '-'
  sec = Math.max(0, Math.round(sec))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : pad(m) + ':' + pad(s)
}

/** 字节数 -> 4.9 MB */
export function fmtSize(bytes) {
  if (bytes == null) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes, i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return (i === 0 ? v : v.toFixed(1)) + ' ' + units[i]
}

/** 毫秒 -> 分钟数（取整） */
export function msToMin(ms) { return Math.round(ms / 60000) }
