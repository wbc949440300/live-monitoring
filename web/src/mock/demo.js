// 内置演示数据：后端未接入时让界面完整可看
// 数据形状与 server/main.py（真实桥接服务）返回的契约保持一致
import { pad } from '../utils/format.js'

// 今天某时刻的 epoch ms
function todayAt(h, m, s) {
  const d = new Date()
  d.setHours(h, m, s || 0, 0)
  return d.getTime()
}

const MIN = 60000
const HOST_COLORS = ['#F09A3E', '#7D90F0', '#FF9EB5', '#5BC4A0', '#B08FF0']

// ---------- 房间列表 ----------
export function demoRooms() {
  const now = Date.now()
  return [
    {
      rid: '106288756897', platform: 'douyin', alias: '家居日用旗舰店',
      title: '家居好物工厂直发！全场捡漏', anchor_name: '沈伊莉',
      status: 'RECORDING', viewer_count: 15432, like_count: 82000,
      last_live_at: todayAt(1, 4, 42), recording: true
    },
    {
      rid: '51234567', platform: 'douyin', alias: '食品生鲜旗舰店',
      title: '产地直采！ mango/榴莲 专场', anchor_name: '兼职3',
      status: 'LIVE', viewer_count: 8642, like_count: 31000,
      last_live_at: now - 95 * MIN, recording: false
    },
    {
      rid: '63452019', platform: 'douyin', alias: '服饰工厂店',
      title: '秋冬新款 连播福利', anchor_name: '吴冰心',
      status: 'LIVE', viewer_count: 5230, like_count: 20400,
      last_live_at: now - 40 * MIN, recording: false
    },
    {
      rid: '77812345', platform: 'douyin', alias: '美妆严选馆',
      title: '大牌小样 1元购', anchor_name: '林小满',
      status: 'LIVE', viewer_count: 3120, like_count: 15600,
      last_live_at: now - 18 * MIN, recording: false
    },
    {
      rid: '90123478', platform: 'douyin', alias: '数码配件直营',
      title: '', anchor_name: '老周说机',
      status: 'OFFLINE', viewer_count: 0, like_count: 0,
      last_live_at: todayAt(9, 2, 0), recording: false
    },
    {
      rid: '55667788', platform: 'douyin', alias: '母婴优选',
      title: '', anchor_name: '甜心妈妈',
      status: 'OFFLINE', viewer_count: 0, like_count: 0,
      last_live_at: todayAt(7, 30, 0), recording: false
    },
    {
      rid: '33445566', platform: 'douyin', alias: '家纺清仓专场',
      title: '', anchor_name: '王阿姨',
      status: 'OFFLINE', viewer_count: 0, like_count: 0,
      last_live_at: todayAt(2, 15, 0) - 24 * 60 * MIN, recording: false
    },
    {
      rid: '88990011', platform: 'douyin', alias: '健康轻食馆',
      title: '', anchor_name: '阿凯',
      status: 'NEED_CREDENTIAL', viewer_count: 0, like_count: 0,
      last_live_at: null, recording: false
    },
    {
      rid: '22334455', platform: 'douyin', alias: '珠宝甄选',
      title: '', anchor_name: '苏苏',
      status: 'OFFLINE', viewer_count: 0, like_count: 0,
      last_live_at: null, recording: false
    },
    {
      rid: '99887766', platform: 'douyin', alias: '二手图书',
      title: '', anchor_name: '书虫小站',
      status: 'DISABLED', viewer_count: 0, like_count: 0,
      last_live_at: null, recording: false
    }
  ]
}

// ---------- 选中房间的录制时间流 ----------
// 一场 01:04:42 ~ 09:55:30 的录制：三段主播时段 + 60s/段的 mp4 分段 + 事件标记
export function demoTimeline(rid) {
  const start = todayAt(1, 4, 42)
  const end = todayAt(9, 55, 30)
  const durationS = Math.round((end - start) / 1000)

  const sessions = [
    { id: 's1', start: start, end: todayAt(5, 0, 0), label: '兼职3', color: HOST_COLORS[0] },
    { id: 's2', start: todayAt(5, 0, 0), end: todayAt(9, 30, 0), label: '吴冰心', color: HOST_COLORS[1] },
    { id: 's3', start: todayAt(9, 30, 0), end: end, label: '沈伊莉', color: HOST_COLORS[2] }
  ]

  // 60 秒一段，模拟旧项目 recordings/{platform}/{rid}/YYYYMMDD-HHMMSS.mp4
  const segments = []
  const day = new Date(start)
  const dateStr = '' + day.getFullYear() + pad(day.getMonth() + 1) + pad(day.getDate())
  let t = start
  while (t < end) {
    const segEnd = Math.min(t + 60 * 1000, end)
    const d = new Date(t)
    const file = dateStr + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.mp4'
    segments.push({
      file,
      url: null, // 演示数据没有真实视频
      start: t,
      end: segEnd,
      duration_s: Math.round((segEnd - t) / 1000),
      size: Math.round(4.2e6 + Math.sin(t / 90000) * 1.1e6)
    })
    t = segEnd
  }

  const markers = [
    { at: start, type: 'live_start', label: '开播' },
    { at: todayAt(1, 9), type: 'hot', label: '互动高峰' },
    { at: todayAt(1, 40), type: 'hot', label: '互动高峰' },
    { at: todayAt(2, 20), type: 'clip', label: '手动切片' },
    { at: todayAt(3, 10), type: 'hot', label: '互动高峰' },
    { at: todayAt(4, 5), type: 'gap', label: '断流重连' },
    { at: todayAt(5, 0), type: 'host_change', label: '换主播：吴冰心' },
    { at: todayAt(5, 50), type: 'hot', label: '互动高峰' },
    { at: todayAt(6, 58), type: 'gap', label: '断流重连' },
    { at: todayAt(7, 40), type: 'hot', label: '互动高峰' },
    { at: todayAt(8, 50), type: 'hot', label: '互动高峰' },
    { at: todayAt(9, 30), type: 'host_change', label: '换主播：沈伊莉' }
  ]

  return {
    rid,
    platform: 'douyin',
    alias: '家居日用旗舰店',
    title: '家居好物工厂直发！全场捡漏',
    anchor_name: '沈伊莉',
    status: 'RECORDING',
    session: { start, end, duration_s: durationS },
    sessions,
    segments,
    markers
  }
}

export { HOST_COLORS }
