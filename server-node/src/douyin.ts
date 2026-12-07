// 抖音直播间探测：公开 SSR 页面（Flight 协议）解析。
// 与旧核心 platforms/douyin/{adapter,parser}.py 行为一致，不依赖签名算法。
export type Variant = { quality: string; flvUrl: string | null; hlsUrl: string | null };

export type Snapshot = {
  platform: string;
  rid: string;
  status: 'LIVE' | 'OFFLINE' | 'UNKNOWN';
  title: string;
  anchorName: string;
  anchorId: string;
  viewerCount: number;
  likeCount: number;
  roomId: string;
  variants: Variant[];
  bestFlv: string;
  bestHls: string;
};

export class ProbeError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'ProbeError';
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const PREFERRED = ['FULL_HD1', 'HD1', 'SD1', 'SD2'];

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function cookie(): string { return process.env.LIVE_MONITOR_DOUYIN_COOKIE || ''; }

function reqHeaders(): Record<string, string> {
  const h: Record<string, string> = {
    'User-Agent': UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Referer': 'https://live.douyin.com/',
  };
  const c = cookie();
  if (c) h['Cookie'] = c;
  return h;
}

async function fetchHtml(rid: string, timeoutMs: number, outer?: AbortSignal): Promise<string> {
  // 仅网络错误重试（3 次，指数退避 0.5s 起步封顶 4s）；业务错误立刻抛出
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (outer?.aborted) throw new ProbeError('ABORTED', '探测已取消');
    if (attempt > 0) await sleep(Math.min(4000, 500 * Math.pow(2, attempt - 1)));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    // 外层取消（例如整次探测超时）时立刻中断底层请求，不再白占连接
    const onOuterAbort = () => ac.abort();
    outer?.addEventListener('abort', onOuterAbort, { once: true });
    try {
      const resp = await fetch('https://live.douyin.com/' + encodeURIComponent(rid), {
        headers: reqHeaders(),
        redirect: 'follow',
        signal: ac.signal,
      });
      if (resp.status === 404) throw new ProbeError('ROOM_NOT_FOUND', '直播间不存在：' + rid);
      if (resp.status === 429) throw new ProbeError('RATE_LIMITED', '被平台限流，请降低探测频率');
      if (resp.status !== 200) throw new ProbeError('UPSTREAM_ERROR', '上游返回 ' + resp.status);
      const html = await resp.text();
      if (process.env.LIVE_MONITOR_DEBUG) {
        console.error('[fetch-html]', rid, 'status', resp.status, 'len', html.length,
          'dChunk', html.includes('push([1,"d:'), 'roomStore', html.includes('roomStore'));
      }
      return html;
    } catch (e) {
      if (e instanceof ProbeError) throw e;
      if (outer?.aborted) throw new ProbeError('ABORTED', '探测已取消');
      lastErr = e;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener('abort', onOuterAbort);
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new ProbeError('NETWORK', '网络错误：' + msg);
}

function extractPayloads(html: string): string[] {
  // 不用大正则扫全页：部分页面形态（折行/转义差异）会让
  // 排除类组在真实换行处提前断裂导致 0 命中。
  // 这里用 indexOf + 手工字符串扫描，语义与 JS 字符串字面量一致：
  // 反斜杠+换行 = 行续接（丢弃），其余转义对原样保留给 JSON.parse。
  const out: string[] = [];
  const NEEDLE = 'self.__pace_f.push([1,"';
  let idx = html.indexOf(NEEDLE);
  while (idx !== -1) {
    let j = idx + NEEDLE.length;
    let buf = '';
    let closed = false;
    while (j < html.length) {
      const ch = html[j];
      if (ch === '\\') {
        const nx = html[j + 1];
        if (nx === '\n') { j += 2; continue; }
        if (nx === '\r') { j += html[j + 2] === '\n' ? 3 : 2; continue; }
        buf += html.slice(j, j + 2);
        j += 2;
        continue;
      }
      if (ch === '"') { closed = true; j += 1; break; }
      buf += ch;
      j += 1;
    }
    if (closed) {
      try { out.push(JSON.parse('"' + buf + '"') as string); } catch { /* 跳过坏分片 */ }
      idx = html.indexOf(NEEDLE, j);
    } else {
      idx = html.indexOf(NEEDLE, idx + NEEDLE.length);
    }
  }
  return out;
}

function searchRoomInfo(node: unknown, depth: number): Record<string, unknown> | null {
  if (depth > 14) return null;
  if (Array.isArray(node)) {
    for (const v of node) {
      const found = searchRoomInfo(v, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    const store = obj['roomStore'];
    if (store && typeof store === 'object') {
      const info = (store as Record<string, unknown>)['roomInfo'];
      if (info && typeof info === 'object') return info as Record<string, unknown>;
    }
    for (const k of Object.keys(obj)) {
      const found = searchRoomInfo(obj[k], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function findRoomInfo(html: string): Record<string, unknown> {
  const payloads = extractPayloads(html);
  if (!payloads.length) throw new ProbeError('PARSE_FAILED', '页面中未找到 Flight 数据分片');
  const cands = payloads.filter(p => typeof p === 'string' && p.startsWith('d:')).map(p => (p as string).slice(2));
  cands.sort((a, b) => b.length - a.length);
  for (const text of cands) {
    let root: unknown;
    try { root = JSON.parse(text); } catch { continue; }
    const info = searchRoomInfo(root, 0);
    if (info) return info;
  }
  throw new ProbeError('PARSE_FAILED', '未在页面数据中定位到 roomStore.roomInfo');
}

function asDict(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function toInt(v: unknown): number {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) return parseInt(v.trim(), 10);
  return 0;
}

// 抖音计数有两种形态：纯数字（小房间）与中文格式字符串（人气房间："1.2万"/"2.3亿"/"8,000"/"+856"）。
// 只按纯数字解析会让高人气房间统计全部变 0。
function parseCnCount(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (typeof v !== 'string') return 0;
  const s = v.trim().replace(/[,，\s+]/g, '');
  const m = /^([\d.]+)(万|亿)?$/.exec(s);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return 0;
  const mult = m[2] === '万' ? 10000 : m[2] === '亿' ? 100000000 : 1;
  return Math.round(n * mult);
}

function firstNonZero(...vals: unknown[]): number {
  for (const v of vals) {
    const n = parseCnCount(v);
    if (n > 0) return n;
  }
  return 0;
}

function collectVariants(streamUrl: Record<string, unknown>): Variant[] {
  const flvMap = asDict(streamUrl['flv_pull_url']);
  const hlsMap = asDict(streamUrl['hls_pull_url_map']);
  const singleHls = streamUrl['hls_pull_url'];
  const qualities: string[] = [];
  for (const k of [...Object.keys(flvMap), ...Object.keys(hlsMap)]) {
    if (!qualities.includes(k)) qualities.push(k);
  }
  const variants: Variant[] = [];
  for (const q of qualities) {
    const flv = flvMap[q];
    const hls = hlsMap[q];
    variants.push({
      quality: q,
      flvUrl: typeof flv === 'string' && flv ? flv : null,
      hlsUrl: typeof hls === 'string' && hls ? hls : null,
    });
  }
  if (!variants.length && typeof singleHls === 'string' && singleHls) {
    variants.push({ quality: 'default', flvUrl: null, hlsUrl: singleHls });
  }
  return variants;
}

function bestVariant(variants: Variant[]): Variant | null {
  if (!variants.length) return null;
  for (const want of PREFERRED) {
    for (const v of variants) {
      if (v.quality === want && (v.flvUrl || v.hlsUrl)) return v;
    }
  }
  for (const v of variants) {
    if (v.flvUrl || v.hlsUrl) return v;
  }
  return null;
}

export function parseRoomSnapshot(html: string, roomRid: string): Snapshot {
  const info = findRoomInfo(html);
  const room = asDict(info['room']);
  const anchor = asDict(info['anchor']);
  const owner = asDict(room['owner']);

  const rawStatus = String(room['status'] ?? '');
  let status: Snapshot['status'] = 'UNKNOWN';
  if (rawStatus === '2') status = 'LIVE';
  else if (rawStatus === '4') status = 'OFFLINE';

  const streamUrl = asDict(room['stream_url']);
  const webStreamUrl = asDict(info['web_stream_url']);
  const variants = collectVariants(streamUrl);
  const use = variants.length ? variants : collectVariants(webStreamUrl) /* app 流优先，缺失回退 web 流 */;

  const title = room['title'];
  const nickname = owner['nickname'] || anchor['nickname'] || '';
  const anchorId = owner['id_str'] || anchor['id_str'] || '';
  const best = bestVariant(use);

  return {
    platform: 'douyin',
    rid: String(info['web_rid'] || roomRid),
    status,
    title: typeof title === 'string' ? title : '',
    anchorName: String(nickname),
    anchorId: String(anchorId),
    viewerCount: firstNonZero(room['user_count'], room['watching_count'],
      room['user_count_str'], room['total_user_count'], room['total_user_count_str']),
    likeCount: firstNonZero(room['like_count'], room['like_count_str']),
    roomId: String(info['roomId'] || room['id_str'] || ''),
    variants: use,
    bestFlv: best && best.flvUrl ? best.flvUrl : '',
    bestHls: best && best.hlsUrl ? best.hlsUrl : '',
  };
}

export async function probe(ridRaw: string, signal?: AbortSignal): Promise<Snapshot> {
  const rid = ridRaw.trim();
  if (!rid || !/^[A-Za-z0-9]+$/.test(rid)) {
    throw new ProbeError('INVALID_ARGUMENT', '非法房间号：' + ridRaw);
  }
  // 平台会间歇性下发退化形态页面（无 Flight d: 数据分片），
  // 解析失败时整体重抓（最多 3 次尝试），两种形态按请求随机出现。
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (signal?.aborted) throw new ProbeError('ABORTED', '探测已取消');
    if (attempt > 0) await sleep(800 * attempt);
    const html = await fetchHtml(rid, 20000, signal);
    const head = html.slice(0, 3000);
    if (head.includes('验证') || head.toLowerCase().includes('captcha')) {
      throw new ProbeError('PLATFORM_BLOCKED', '命中平台风控验证页，需更换出口或注入 Cookie');
    }
    try {
      const snap = parseRoomSnapshot(html, rid);
      if (!snap.anchorName && snap.status === 'UNKNOWN') {
        throw new ProbeError('NEED_CREDENTIAL', '页面未返回房间数据，可能需要登录态');
      }
      return snap;
    } catch (e) {
      if (e instanceof ProbeError && (e.code === 'PLATFORM_BLOCKED' || e.code === 'ROOM_NOT_FOUND'
        || e.code === 'RATE_LIMITED' || e.code === 'ABORTED')) throw e;
      lastErr = e; // PARSE_FAILED / NEED_CREDENTIAL → 换一次抓取再试
    }
  }
  throw lastErr instanceof Error ? lastErr : new ProbeError('PARSE_FAILED', '页面解析失败');
}
