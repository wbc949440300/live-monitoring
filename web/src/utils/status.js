// 房间状态展示元数据（枚举沿用旧项目 live_monitor.platforms.base.LiveStatus + docs 状态机）
export const ROOM_STATUS = {
  LIVE:            { label: '直播中',   tag: 'success', color: '#22c55e', pulse: true },
  RECORDING:       { label: '录制中',   tag: 'danger',  color: '#ef4444', pulse: true },
  OFFLINE:         { label: '未开播',   tag: 'info',    color: '#9ca3af', pulse: false },
  NEED_CREDENTIAL: { label: '缺登录态', tag: 'warning', color: '#f59e0b', pulse: false },
  DISABLED:        { label: '已停用',   tag: 'info',    color: '#c0c4cc', pulse: false },
  UNKNOWN:         { label: '未知',     tag: 'info',    color: '#c0c4cc', pulse: false }
}

export function statusMeta(status) {
  return ROOM_STATUS[status] || ROOM_STATUS.UNKNOWN
}

// 平台徽标
export const PLATFORMS = {
  douyin: { label: '抖音', color: '#fe2c55' },
  wechat_channels: { label: '视频号', color: '#07c160' }
}

export function platformMeta(p) {
  return PLATFORMS[p] || { label: p || '未知', color: '#909399' }
}
