// engine/float_feed.js
// 悬浮窗滚动区（快捷播报）的共享纯逻辑：选项白名单 + 外部数据整理。
// 零网络、零 IO，便于单测；ui/feed_refresher.js 与 ui/server.js 共用这里的选项校验。

export const FLOAT_FEED_KEYS = Object.freeze([
  'news', 'longShort', 'funding', 'takerVolume', 'klines', 'liquidation',
]);
export const FLOAT_FEED_DEFAULT = Object.freeze(['news']);

// 读取偏好文件时用：缺失/损坏回退默认（默认只看即时大新闻）；明确保存的空数组保留为「都不显示」。
export function normalizeFloatFeed(value) {
  if (value === undefined || value === null) return [...FLOAT_FEED_DEFAULT];
  if (!Array.isArray(value)) return [...FLOAT_FEED_DEFAULT];
  const out = [];
  for (const k of value) {
    if (typeof k === 'string' && FLOAT_FEED_KEYS.includes(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

// 写入偏好文件时用：必须是数组且每一项都是受支持的选项，否则拒绝（fail-closed）。
export function validateFloatFeedList(value) {
  if (!Array.isArray(value)) throw new Error('滚动内容选项必须是数组');
  const out = [];
  for (const k of value) {
    if (typeof k !== 'string' || !FLOAT_FEED_KEYS.includes(k)) {
      throw new Error('不支持的滚动内容选项：' + String(k));
    }
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

export function decodeXmlEntities(s) {
  return String(s == null ? '' : s)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => {
      const cp = parseInt(n, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = Number(n);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

// 解析 RSS 2.0 的 <item>（标题/链接/发布时间），最多 limit 条。不依赖第三方库。
export function parseRssItems(xml, limit = 8) {
  const text = String(xml == null ? '' : xml);
  const max = Math.max(1, Number(limit) || 8);
  const items = [];
  const re = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(text)) && items.length < max) {
    const block = m[1];
    const titleRaw = (block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
    const linkRaw = (block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '';
    const dateRaw = (block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i) || [])[1] || '';
    const title = decodeXmlEntities(titleRaw).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const link = decodeXmlEntities(linkRaw).replace(/<[^>]+>/g, '').trim();
    const parsedDate = Date.parse(decodeXmlEntities(dateRaw));
    items.push({ title, link, ts: Number.isFinite(parsedDate) ? parsedDate : 0 });
  }
  return items;
}

// OKX K 线（market/candles）：每行 [ts, open, high, low, close, ...]，最新一根在前。
// 返回「最新价相对上一根收盘」的涨跌幅百分比。
export function parseCandles(data) {
  if (!Array.isArray(data) || data.length < 2) return null;
  const last = data[0];
  const prev = data[1];
  if (!Array.isArray(last) || !Array.isArray(prev)) return null;
  const close = Number(last[4]);
  const prevClose = Number(prev[4]);
  if (!Number.isFinite(close) || !Number.isFinite(prevClose) || prevClose === 0) return null;
  return { close, prevClose, pct: ((close - prevClose) / prevClose) * 100 };
}

// OKX rubik/stat/taker-volume：每行 [ts, sellVol, buyVol]（合约 taker 成交额，USD）。
// 取时间最新的一行；不同版本排序可能不同，这里显式按 ts 倒序取最大。
export function parseTakerVolume(data) {
  const rows = (Array.isArray(data) ? data : [])
    .filter(Array.isArray)
    .map((r) => ({ ts: Number(r[0]), sellUsd: Number(r[1]), buyUsd: Number(r[2]) }))
    .filter((r) => [r.ts, r.sellUsd, r.buyUsd].every(Number.isFinite));
  rows.sort((a, b) => b.ts - a.ts);
  return rows[0] || null;
}

// OKX rubik/stat/contracts/long-short-account-ratio：每行 [ts, ratio]。
export function parseLongShortRatio(data) {
  const rows = (Array.isArray(data) ? data : [])
    .filter(Array.isArray)
    .map((r) => ({ ts: Number(r[0]), ratio: Number(r[1]) }))
    .filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.ratio));
  rows.sort((a, b) => b.ts - a.ts);
  return rows[0] || null;
}

// OKX public/funding-rate（data 数组）或 CLI 输出（数组，首元素即对象）。
export function parseFundingRate(data) {
  let row = null;
  if (Array.isArray(data)) {
    row = data[0] && typeof data[0] === 'object' ? data[0] : null;
  } else if (data && typeof data === 'object') {
    row = data;
  }
  if (!row) return null;
  const rate = Number(row.fundingRate);
  if (!Number.isFinite(rate)) return null;
  return {
    instId: String(row.instId || ''),
    rate,
    ratePct: rate * 100,
    nextFundingTime: Number(row.nextFundingTime) || 0,
    ts: Number(row.ts) || 0,
  };
}

// OKX public/liquidation-orders 聚合成「清算地图」摘要：
// items 每项 { instId, details:[{ bkPx, posSide, sz, ts }] }；posSide=long 表示多单被强平。
// 金额用 张数 × 合约面值(ctVal，标的币/张) × 强平价 估算（USD），不依赖 bkLoss（实测常为 0/空币种）。
// 按 0.5% 价格带分桶，取金额最大的一档作为「最密集强平区」。
export function summarizeLiquidations(items, opts = {}) {
  const { instId = '', ctVal = 0, nowMs = Date.now(), windowMs = 24 * 3600 * 1000 } = opts;
  const cv = Number(ctVal);
  if (!Number.isFinite(cv) || cv <= 0) return null;
  const since = Number(nowMs) - Number(windowMs);
  const rows = [];
  const list = Array.isArray(items) ? items : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (instId && item.instId && String(item.instId) !== String(instId)) continue;
    const details = Array.isArray(item.details) ? item.details : [];
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      const ts = Number(d.ts ?? d.time);
      if (!Number.isFinite(ts) || ts < since) continue;
      const side = String(d.posSide || '').toLowerCase();
      if (side !== 'long' && side !== 'short') continue;
      const px = Number(d.bkPx);
      const sz = Number(d.sz);
      if (!Number.isFinite(px) || !Number.isFinite(sz) || px <= 0 || sz <= 0) continue;
      rows.push({ ts, px, side, usd: sz * cv * px });
    }
  }
  if (!rows.length) return null;
  let longUsd = 0;
  let shortUsd = 0;
  for (const r of rows) {
    if (r.side === 'long') longUsd += r.usd;
    else shortUsd += r.usd;
  }
  rows.sort((a, b) => b.ts - a.ts);
  const refPx = rows[0].px;
  const step = refPx * 0.005;
  const buckets = new Map();
  for (const r of rows) {
    const idx = Math.floor(r.px / step);
    const key = r.side + '|' + idx;
    const b = buckets.get(key) || { side: r.side, idx, usd: 0 };
    b.usd += r.usd;
    buckets.set(key, b);
  }
  let top = null;
  for (const b of buckets.values()) {
    const price = (b.idx + 0.5) * step;
    if (!top || b.usd > top.usd) top = { side: b.side, price, usd: b.usd };
  }
  return {
    instId,
    longUsd,
    shortUsd,
    totalUsd: longUsd + shortUsd,
    count: rows.length,
    top,
    windowMs: Number(windowMs),
    ts: Number(nowMs),
  };
}
