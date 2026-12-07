
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const html = await (await fetch('https://live.douyin.com/106288756897', {
  headers: { 'User-Agent': UA, 'Accept': 'text/html', 'Referer': 'https://live.douyin.com/' },
})).text();
// 各行 id 的 d: 分片
for (let n = 0; n <= 9; n++) {
  const re = new RegExp('push\\\\([' + n + ',"d:', 'g');
  console.log('push([' + n + ',\"d: :', (html.match(re) || []).length);
}
// 逐 needle 盘点
const NEEDLE = 'self.__pace_f.push([1,"';
let idx = html.indexOf(NEEDLE); let k = 0;
while (idx !== -1 && k < 30) {
  let j = idx + NEEDLE.length; let buf = ''; let closed = false; let reason = '';
  while (j < html.length) {
    const ch = html[j];
    if (ch === '\\') {
      const nx = html[j + 1];
      if (nx === '\n') { reason = 'linecont'; j += 2; continue; }
      if (nx === '\r') { j += html[j + 2] === '\n' ? 3 : 2; continue; }
      buf += html.slice(j, j + 2); j += 2; continue;
    }
    if (ch === '"') { closed = true; j += 1; break; }
    buf += ch; j += 1;
  }
  let st = 'UNCLOSED';
  if (closed) {
    try { const v = JSON.parse('"' + buf + '"'); st = 'OK len=' + v.length + ' head=' + JSON.stringify(String(v).slice(0, 30)); }
    catch (e) { st = 'JSON_FAIL: ' + e.message.slice(0, 50) + ' buflen=' + buf.length; }
  }
  console.log('#' + k, 'at', idx, st, reason);
  idx = closed ? html.indexOf(NEEDLE, j) : html.indexOf(NEEDLE, idx + NEEDLE.length);
  k++;
}
