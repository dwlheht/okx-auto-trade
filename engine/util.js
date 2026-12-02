// engine/util.js 通用小工具：数值抽取、比较运算、限频计数。

// 从 OKX CLI --json 输出里尽力抽出「最新一个数值」。
// 官方 indicator/candles/ticker 返回结构是数组或对象，各版本字段不完全一致，
// 因此做递归兜底：优先 last/lastPx/value/close，其次取数组末行的数值列。
export function extractNumber(data) {
  if (data == null) return null;
  if (typeof data === 'number') return Number.isFinite(data) ? data : null;
  if (typeof data === 'string') {
    const n = Number(data);
    return Number.isFinite(n) ? n : null;
  }
  if (Array.isArray(data)) {
    if (data.length === 0) return null;
    // 优先最后一个元素（最新一根 K / 最新一条 ticker）
    const last = extractNumber(data[data.length - 1]);
    return last != null ? last : extractNumber(data[0]);
  }
  if (typeof data === 'object') {
    for (const key of ['value', 'last', 'lastPx', 'close', 'markPx', 'px', 'indicator', 'result', 'v']) {
      if (key in data) {
        const n = extractNumber(data[key]);
        if (n != null) return n;
      }
    }
    // candles: [ts,o,h,l,c,vol,...] 形式，close 在索引 4
    if ('data' in data) {
      const n = extractNumber(data.data);
      if (n != null) return n;
    }
    // 兜底：遍历所有值取第一个数值
    for (const v of Object.values(data)) {
      const n = extractNumber(v);
      if (n != null) return n;
    }
  }
  return null;
}

// 比较两个数的运算。
export function compare(op, a, b) {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return false;
  switch (op) {
    case 'gt': return a > b;
    case 'gte': return a >= b;
    case 'lt': return a < b;
    case 'lte': return a <= b;
    case 'eq': return a === b;
    default: return false;
  }
}

// 简易滑动窗口限频：返回当前窗口内已记录次数，并可选登记一次。
export function makeRateLimiter(maxPerMinute) {
  const hits = [];
  return {
    count() {
      const now = Date.now();
      while (hits.length && now - hits[0] > 60000) hits.shift();
      return hits.length;
    },
    allow() {
      const now = Date.now();
      while (hits.length && now - hits[0] > 60000) hits.shift();
      if (hits.length >= maxPerMinute) return false;
      hits.push(now);
      return true;
    },
  };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 北京时间（UTC+8）ISO 时间戳：用户要求日志与盯盘页面时间都用北京时间显示。
// 关键：保留 +08:00 数字时区偏移（而不是 Z），这样 Date.parse(ts) 仍能正确解析、
// 事件流水的字符串倒序排序仍与真实时间一致（同 ISO 8601 可比较格式），
// 同时把时钟读数直接写成北京时间，人眼看 ts 字符串就是北京时间。
export function beijingISO(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return new Date().toISOString();
  const shifted = new Date(d.getTime() + 8 * 60 * 60 * 1000);
  return shifted.toISOString().replace('Z', '+08:00');
}
