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

// 新闻标题必须含中文汉字（用户 2026-12-22 要求：新闻全部用中文显示）。
// 只用于新闻过滤，不参与其它字段校验。
export function isChineseNewsTitle(title) {
  return /[\u4e00-\u9fff]/.test(String(title || ''));
}

// 解析 MyMemory 免费翻译接口的返回：仅接受 responseStatus===200、配额未用尽、
// 且译文确实含中文汉字的标题；其余一律返回空串（调用方丢弃英文原文，保持全中文显示）。
export function parseTranslatedTitle(resp) {
  if (!resp || typeof resp !== 'object') return '';
  if (Number(resp.responseStatus) !== 200) return '';
  if (resp.quotaFinished === true) return '';
  const text = String(resp?.responseData?.translatedText || '').replace(/\s+/g, ' ').trim();
  return isChineseNewsTitle(text) ? text : '';
}

// 解析 RSS 2.0 的 <item>（标题/链接/发布时间），最多 limit 条。不依赖第三方库。
export function parseRssItems(xml, limit = 8, source = '') {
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
    items.push({
      title,
      link,
      ts: Number.isFinite(parsedDate) ? parsedDate : 0,
      ...(source ? { source: String(source) } : {}),
    });
  }
  return items;
}

// 把 CoinGlass 已登录浏览器/公开接口的 ETH 行情快照整理成全中文滚动消息。
// 只接受数值校验通过的真实字段，任何一项异常都不会生成臆测文案。
export function formatCoinGlassEthNews(data, opts = {}) {
  if (!data || typeof data !== 'object') return null;
  const now = Number(opts.ts) || Date.now();
  const fmtUsd = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return null;
    if (n >= 1e8) return (n / 1e8).toFixed(2) + '亿';
    if (n >= 1e4) return (n / 1e4).toFixed(1) + '万';
    return n.toFixed(0);
  };
  const fmtPct = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? (n >= 0 ? '+' : '') + n.toFixed(2) + '%' : null;
  };
  const ticker = data.ticker && typeof data.ticker === 'object' ? data.ticker : {};
  const price = Number(ticker.price);
  const chg = fmtPct(ticker.priceChangePercent);
  let header = '';
  if (Number.isFinite(price) && price > 0) {
    header = 'ETH 现价 $' + price.toLocaleString('en-US', { maximumFractionDigits: 2 })
      + (chg ? '（24h ' + chg + '）' : '');
  }
  const oi = Array.isArray(data.openInterest) ? data.openInterest[0] : null;
  const oiUsd = oi ? fmtUsd(oi.openInterest) : null;
  const oiChg = oi ? fmtPct(oi.oichangePercent) : null;
  const liq = data.liq && typeof data.liq === 'object' ? data.liq : null;
  const longLiq = liq ? fmtUsd(liq.longLiquidationUsd) : null;
  const shortLiq = liq ? fmtUsd(liq.shortLiquidationUsd) : null;
  const ls = data.ls && typeof data.ls === 'object' ? data.ls : null;
  const longVol = ls ? fmtUsd(ls.longVolUsd) : null;
  const shortVol = ls ? fmtUsd(ls.shortVolUsd) : null;
  const stats = data.stats && typeof data.stats === 'object' ? data.stats : {};
  const statVol = fmtUsd(stats.volUsd);
  const statLq = fmtUsd(stats.liquidationH24VolUsd);
  const fragments = [];
  if (header) fragments.push(header);
  if (oiUsd) fragments.push('持仓 $' + oiUsd + (oiChg ? '（24h ' + oiChg + '）' : ''));
  if (longLiq && shortLiq) fragments.push('24h 多单爆仓 $' + longLiq + ' / 空单爆仓 $' + shortLiq);
  if (longVol && shortVol) fragments.push('24h 主动买 $' + longVol + ' / 卖 $' + shortVol);
  if (statVol && statLq) fragments.push('全网成交额 $' + statVol + '、爆仓 $' + statLq);
  if (!fragments.length) return null;
  return {
    title: 'CoinGlass ETH 行情：' + fragments.join('；'),
    link: 'https://www.coinglass.com/zh/LongShortRatio/ETH',
    ts: now,
    source: 'coinglass',
  };
}

// 多路 RSS 合并：按发布时间倒序，标题（忽略大小写）与链接去重，最多 limit 条。
export function mergeNewsItems(lists, limit = 8) {
  const max = Math.max(1, Number(limit) || 8);
  const rows = [];
  for (const list of Array.isArray(lists) ? lists : []) {
    for (const it of Array.isArray(list) ? list : []) {
      if (!it || typeof it !== 'object') continue;
      const title = String(it.title || '').trim();
      if (!title) continue;
      rows.push({ ...it, title });
    }
  }
  rows.sort((a, b) => (Number(b.ts) || 0) - (Number(a.ts) || 0));
  const out = [];
  const seenTitle = new Set();
  const seenLink = new Set();
  for (const r of rows) {
    const tk = r.title.toLowerCase();
    const link = String(r.link || '').trim();
    if (seenTitle.has(tk) || (link && seenLink.has(link))) continue;
    seenTitle.add(tk);
    if (link) seenLink.add(link);
    out.push({ ...r, title: r.title, link, ts: Number(r.ts) || 0 });
    if (out.length >= max) break;
  }
  return out;
}

// 按来源优先级合并（先入组优先，组内保持原顺序），只按标题/链接去重。
// 用于新闻来源严格排序：CoinGlass → 币安 → OKX → 回退 RSS，不按时间戳打乱顺序。
export function mergeNewsByPriority(lists, limit = 8) {
  const max = Math.max(1, Number(limit) || 8);
  const out = [];
  const seenTitle = new Set();
  const seenLink = new Set();
  for (const list of Array.isArray(lists) ? lists : []) {
    for (const it of Array.isArray(list) ? list : []) {
      if (!it || typeof it !== 'object') continue;
      const title = String(it.title || '').trim();
      if (!title) continue;
      const tk = title.toLowerCase();
      const link = String(it.link || '').trim();
      if (seenTitle.has(tk) || (link && seenLink.has(link))) continue;
      seenTitle.add(tk);
      if (link) seenLink.add(link);
      out.push({ ...it, title, link, ts: Number(it.ts) || 0 });
      if (out.length >= max) return out;
    }
  }
  return out;
}

// Binance / CoinGlass K 线（升序数组）：每行至少 [时间戳, 开, 高, 低, 收]；
// 时间戳可为秒（CoinGlass）或毫秒（Binance）。按时间升序取最后两根收盘算涨跌幅。
function ascendingCandleChange(data) {
  const rows = (Array.isArray(data) ? data : [])
    .filter((r) => Array.isArray(r) && r.length >= 5)
    .map((r) => {
      let ts = Number(r[0]);
      if (Number.isFinite(ts) && ts > 0 && ts < 1e12) ts *= 1000;
      return { ts, close: Number(r[4]) };
    })
    .filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.close));
  if (rows.length < 2) return null;
  rows.sort((a, b) => a.ts - b.ts);
  const last = rows[rows.length - 1];
  const prev = rows[rows.length - 2];
  if (!(prev.close > 0)) return null;
  return { close: last.close, prevClose: prev.close, pct: ((last.close - prev.close) / prev.close) * 100 };
}

export function parseBinanceKlines(data) {
  return ascendingCandleChange(data);
}

export function parseCoinGlassPrice(data) {
  return ascendingCandleChange(data);
}

// Binance 现货 K 线（1h×24）：字段 [openTime, o,h,l,c, volume, closeTime, quoteVol, trades, takerBuyBaseVol, takerBuyQuoteVol, ...]。
// 汇总窗口内成交额与主动买入额，得到主动买/卖（USDT）。
export function parseBinanceTakerVolume(data, windowMs = 24 * 3600 * 1000) {
  const rows = (Array.isArray(data) ? data : [])
    .filter((r) => Array.isArray(r) && r.length >= 11)
    .map((r) => ({
      ts: Number(r[0]),
      quoteUsd: Number(r[7]),
      buyUsd: Number(r[10]),
    }))
    .filter((r) => [r.ts, r.quoteUsd, r.buyUsd].every(Number.isFinite) && r.quoteUsd >= 0 && r.buyUsd >= 0)
    .sort((a, b) => a.ts - b.ts);
  if (!rows.length) return null;
  const end = rows[rows.length - 1].ts;
  const since = end - Number(windowMs);
  let quote = 0;
  let buy = 0;
  for (const r of rows) {
    if (r.ts < since) continue;
    quote += r.quoteUsd;
    buy += r.buyUsd;
  }
  const sell = quote - buy;
  if (!(quote > 0) || sell < 0) return null;
  return { ts: end, sellUsd: sell, buyUsd: buy };
}

// CoinGlass ls/card?time=h24：longVolUsd/shortVolUsd 为 24H 多/空成交量（USD）。
export function parseCoinGlassLongShortCard(data) {
  if (!data || typeof data !== 'object') return null;
  const longVol = Number(data.longVolUsd);
  const shortVol = Number(data.shortVolUsd);
  if (!(longVol > 0) || !(shortVol > 0)) return null;
  return { ts: Date.now(), ratio: longVol / shortVol };
}

export function parseCoinGlassTakerVolume(data) {
  if (!data || typeof data !== 'object') return null;
  const longVol = Number(data.longVolUsd);
  const shortVol = Number(data.shortVolUsd);
  if (!Number.isFinite(longVol) || !Number.isFinite(shortVol) || longVol < 0 || shortVol < 0) return null;
  if (longVol === 0 && shortVol === 0) return null;
  return { ts: Date.now(), sellUsd: shortVol, buyUsd: longVol };
}

// CoinGlass fundingRate/list：data 为 [{ symbol, stableCoin:[{ exName, instrumentId, fundingRate, nextFundingTime, ... }] }]。
// 注意口径：CoinGlass 的 fundingRate 是百分数值（例如 0.01 表示 0.01%），内部统一成 ratePct 与小数 rate。
// 同一币种优先取与 instId 完全匹配的条目（如 OKX 的 BTC-USDT-SWAP），没有则取 OKX/Binance 的 USDT 合约。
export function parseCoinGlassFundingList(data, opts = {}) {
  const coin = String(opts.coin || '').toUpperCase();
  const instId = String(opts.instId || '');
  const list = Array.isArray(data) ? data : [];
  const item = (coin && list.find((x) => x && String(x.symbol || '').toUpperCase() === coin)) || list[0];
  const entries = item && Array.isArray(item.stableCoin) ? item.stableCoin : [];
  if (!entries.length) return null;
  let e = (instId && entries.find((x) => x && String(x.instrumentId || '') === instId)) || null;
  if (!e) e = entries.find((x) => x && String(x.exName || '').toUpperCase() === 'OKX'
    && (!coin || String(x.instrumentId || '').toUpperCase().startsWith(coin + '-'))
    && /-SWAP$/i.test(String(x.instrumentId || ''))) || null;
  if (!e) e = entries.find((x) => x && String(x.exName || '').toUpperCase() === 'OKX') || null;
  if (!e && coin) e = entries.find((x) => x && String(x.instrumentId || '').toUpperCase() === coin + 'USDT') || null;
  if (!e) e = entries.find((x) => x && Number.isFinite(Number(x.fundingRate))) || null;
  if (!e) return null;
  const ratePct = Number(e.fundingRate);
  if (!Number.isFinite(ratePct)) return null;
  return {
    instId: String(e.instrumentId || instId || ''),
    rate: ratePct / 100,
    ratePct,
    nextFundingTime: Number(e.nextFundingTime) || 0,
    ts: Date.now(),
  };
}

// CoinGlass futures/liquidation/today：24H 多单/空单强平金额（USD）。无价格档位明细，top 留空。
export function parseCoinGlassLiquidation(data, opts = {}) {
  if (!data || typeof data !== 'object') return null;
  const longUsd = Number(data.longLiquidationUsd);
  const shortUsd = Number(data.shortLiquidationUsd);
  if (!Number.isFinite(longUsd) || !Number.isFinite(shortUsd) || longUsd < 0 || shortUsd < 0) return null;
  if (longUsd === 0 && shortUsd === 0) return null;
  const windowMs = 24 * 3600 * 1000;
  const priceRef = Number(data.ticker && data.ticker.price);
  return {
    coin: String(opts.coin || '').toUpperCase(),
    longUsd,
    shortUsd,
    totalUsd: longUsd + shortUsd,
    count: 0,
    top: null,
    topAbove: null,
    topBelow: null,
    priceRef: Number.isFinite(priceRef) && priceRef > 0 ? priceRef : 0,
    windowMs,
    ts: Date.now(),
  };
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
// 按 stepPct（默认 0.2%）价格带分桶，取金额最大的一档作为「最密集强平区」，
// 并分别以当前价 refPx 为界输出上方（空单强平）与下方（多单强平）最密集档。
export function summarizeLiquidations(items, opts = {}) {
  const { instId = '', ctVal = 0, nowMs = Date.now(), windowMs = 24 * 3600 * 1000,
    refPx = 0, stepPct = 0.002 } = opts;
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
  const priceRef = Number(refPx) > 0 ? Number(refPx) : rows[0].px;
  const step = priceRef * (Number(stepPct) > 0 ? Number(stepPct) : 0.002);
  const buckets = new Map();
  for (const r of rows) {
    const idx = Math.floor(r.px / step);
    const key = r.side + '|' + idx;
    const b = buckets.get(key) || { side: r.side, idx, usd: 0 };
    b.usd += r.usd;
    buckets.set(key, b);
  }
  let top = null;
  let topAbove = null; // 当前价上方：空单强平密集区
  let topBelow = null; // 当前价下方：多单强平密集区
  for (const b of buckets.values()) {
    const price = (b.idx + 0.5) * step;
    const entry = { side: b.side, price, usd: b.usd };
    if (!top || b.usd > top.usd) top = entry;
    if (price >= priceRef) {
      if (!topAbove || b.usd > topAbove.usd) topAbove = entry;
    } else if (!topBelow || b.usd > topBelow.usd) topBelow = entry;
  }
  return {
    instId,
    longUsd,
    shortUsd,
    totalUsd: longUsd + shortUsd,
    count: rows.length,
    top,
    topAbove,
    topBelow,
    priceRef,
    windowMs: Number(windowMs),
    ts: Number(nowMs),
  };
}

// 从「BTC 开仓提示」会话最新推送正文中提取 CoinGlass 清算地图消息：
// - **清算地图**：未清算合计 761.1M，多空各 50%，单档最大 41.3M；
//   上方空单密集 50,069（29.7M）、49,769（21.2M）、50,327（20.5M）；
//   下方多单密集 48,737（41.3M）、49,081（29.7M）、48,265（21.7M）
function parseFeedMoney(s) {
  const m = String(s || '').replace(/[$,\s]/g, '').match(/^(\d+(?:\.\d+)?)([KMB]?)$/i);
  if (!m) return 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Number(m[1]) * mult;
}
function parseFeedLevels(s, side) {
  if (!s) return [];
  const out = [];
  const re = /(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*[（(]\s*\$?([\d.]+[KMB]?)\s*[）)]/gi;
  let m;
  while ((m = re.exec(s))) {
    const price = Number(m[1].replace(/,/g, ''));
    const usd = parseFeedMoney(m[2]);
    if (Number.isFinite(price) && price > 0 && usd > 0) out.push({ side, price, usd });
  }
  return out.sort((a, b) => b.usd - a.usd);
}
export function parseSessionLiquidation(text, opts = {}) {
  if (typeof text !== 'string') return null;
  const line = text.split(/\r?\n/).find((l) => /清算地图\*{0,2}\s*[：:]/.test(l) && /上方/.test(l) && /下方/.test(l));
  if (!line) return null;
  const upper = line.match(/上方[^；;]*?密集\s*([^；;]+)/);
  const lower = line.match(/下方[^；;]*?密集\s*([^；;]+)/);
  const aboveLevels = parseFeedLevels(upper && upper[1], 'short');
  const belowLevels = parseFeedLevels(lower && lower[1], 'long');
  if (!aboveLevels.length && !belowLevels.length) return null;
  const total = line.match(/未清算合计\s*\$?([\d.]+[KMB]?)/i);
  const totalUsd = total ? parseFeedMoney(total[1]) : 0;
  const pct = line.match(/多\s*([\d.]+)%\s*[，,/\s]*空\s*([\d.]+)%/);
  const both = line.match(/多空各\s*([\d.]+)%/);
  const longPct = pct ? Number(pct[1]) : (both ? Number(both[1]) : 0);
  const shortPct = pct ? Number(pct[2]) : (both ? Number(both[1]) : 0);
  return {
    coin: String(opts.coin || 'BTC').toUpperCase(),
    totalUsd,
    longUsd: totalUsd * longPct / 100,
    shortUsd: totalUsd * shortPct / 100,
    longPct,
    shortPct,
    aboveLevels,
    belowLevels,
    topAbove: aboveLevels[0] || null,
    topBelow: belowLevels[0] || null,
    source: 'coinglass',
    from: 'btc-session',
    ts: Number(opts.ts) || Date.now(),
  };
}
