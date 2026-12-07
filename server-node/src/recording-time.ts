// 最后活跃时间：优先取录制分片写入时间；整时文件优先用 meta 的内容结束时间，
// 避免把“合并完成时间”误当成最后一次直播时间。
import fs from 'node:fs';
import path from 'node:path';

export function latestRecordingTime(segDir: string): number | null {
  let latest = 0;

  try {
    for (const name of fs.readdirSync(segDir)) {
      if (!name.endsWith('.mp4')) continue;
      try {
        const mtime = fs.statSync(path.join(segDir, name)).mtimeMs;
        if (mtime > latest) latest = mtime;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const hourlyDir = path.join(segDir, 'hourly');
  try {
    for (const name of fs.readdirSync(hourlyDir)) {
      if (!name.endsWith('.mp4')) continue;
      let time = 0;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(hourlyDir, name.slice(0, -4) + '.meta.json'), 'utf8'));
        if (meta && typeof meta.start_ms === 'number' && typeof meta.duration_s === 'number') {
          time = meta.start_ms + meta.duration_s * 1000;
        }
      } catch { /* ignore */ }
      if (!time) {
        try { time = fs.statSync(path.join(hourlyDir, name)).mtimeMs; } catch { /* ignore */ }
      }
      if (time > latest) latest = time;
    }
  } catch { /* ignore */ }

  return latest > 0 ? Math.min(latest, Date.now()) : null;
}
