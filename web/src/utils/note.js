// 后端 note 同时包含例行状态和异常原因；界面只展示需要用户注意的部分。
const ROUTINE_PREFIXES = ['录制中（', '上一轮录制结束（持续'];

export function meaningfulNote(note) {
  const text = String(note == null ? '' : note).trim();
  if (!text) return '';
  if (ROUTINE_PREFIXES.some(prefix => text.startsWith(prefix))) return '';
  return text;
}
