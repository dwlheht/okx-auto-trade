// engine/event_merge.js
// 事件流水双盘合并的纯逻辑：把多条带 mode 的事件按时间倒序、截断。
// 从 ui/server.js 的 tailEvents 抽出，便于离线单测（server.js 是启动脚本不可 import）。

/**
 * 把 { mode, ...event } 数组按 ts 倒序排列并截断到 limit 条。
 * 时间缺失/非法一律排到最后（String 比较），不会抛错。
 * @param {Array<object>} entries 已带 mode 标注的事件
 * @param {number} limit 最多返回条数
 * @returns {Array<object>}
 */
export function mergeEventsByTime(entries, limit) {
  if (!Array.isArray(entries)) return [];
  const out = entries.slice();
  out.sort((a, b) => String(b?.ts || '').localeCompare(String(a?.ts || '')));
  if (!Number.isFinite(limit) || limit <= 0) return out;
  return out.slice(0, limit);
}
