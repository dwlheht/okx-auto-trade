// engine/indicators.js
// 官方指标输出的正确解析层。
//
// 背景（实测 2026-11，@okx_ai/okx-trade-cli 1.5.1）：
//   okx market indicator rsi BTC-USDT-SWAP --bar 1H --json 的真实结构是
//   [ { data: [ { instId, timeframes: { "1H": { indicators: { RSI: [
//        { ts: "1794751200000", values: { "14": "45.24" } } ] } } } } ],
//     mode, summary, timestamp } ]
//
// 旧实现用 util.extractNumber 递归取「第一个数值」，会先命中 ts（时间戳），
// 导致 45.24 被解析成 1794751200000 —— 任何阈值比较都会恒真/恒假。
// 这个文件只做一件事：严格按上面的结构取 values，取不到就返回 null（绝不猜）。

// 把 "45.24" 这类字符串转成有限数；空串/非数返回 null。
function num(v) {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// 在对象里按大小写不敏感找键。
function pickKey(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  const want = String(key).toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === want) return k;
  }
  return undefined;
}

// 解析一次 indicator 调用的返回。
// 返回 { ok, name, bar, ts, values } 或 { ok:false, error }。
export function parseIndicator(data, wantedBar) {
  // 根节点可能是数组包一层
  let node = Array.isArray(data) ? data[0] : data;
  if (!node || typeof node !== 'object') return { ok: false, error: '指标返回为空' };

  // 拿 data 数组（里面才有 instId/timeframes）
  let rows = node.data;
  if (!Array.isArray(rows)) rows = [node];
  const row = rows.find((r) => r && typeof r === 'object' && r.timeframes) || rows[0];
  if (!row || typeof row !== 'object') return { ok: false, error: '指标返回缺少 data 行' };

  const tfs = row.timeframes;
  if (!tfs || typeof tfs !== 'object') return { ok: false, error: '指标返回缺少 timeframes' };

  // 优先用请求的周期，否则取第一个
  let bar = null;
  if (wantedBar) {
    const k = pickKey(tfs, wantedBar);
    if (k) bar = k;
  }
  if (!bar) {
    const keys = Object.keys(tfs);
    if (!keys.length) return { ok: false, error: '指标返回 timeframes 为空' };
    bar = keys[0];
  }

  const tf = tfs[bar];
  const indicators = tf && tf.indicators;
  if (!indicators || typeof indicators !== 'object') return { ok: false, error: `指标返回缺少 ${bar}.indicators` };

  const name = Object.keys(indicators)[0];
  const series = indicators[name];
  if (!Array.isArray(series) || !series.length) return { ok: false, error: `指标 ${name} 序列为空` };

  const last = series[series.length - 1];
  const raw = last && last.values;
  if (!raw || typeof raw !== 'object') return { ok: false, error: `指标 ${name} 缺少 values` };

  const values = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = num(v);
    if (n != null) values[k] = n;
  }
  if (!Object.keys(values).length) return { ok: false, error: `指标 ${name} 的 values 没有数值` };

  // primary 是「这个指标的单一主值」，供简单的阈值比较直接使用。
  // 多值指标按 PRIMARY 的优先级取，避免调用方自己去猜字段。
  return { ok: true, name, bar, ts: last.ts ?? null, values, primary: primaryValue(name, values) };
}

// 从 values 里按字段名取值（大小写不敏感）。取不到返回 null。
export function fieldOf(values, name) {
  if (!values || !name) return null;
  const k = pickKey(values, name);
  return k === undefined ? null : values[k];
}

// 单值指标的「主值」：RSI {'14':45.24} → 45.24；ATR {'14':819.5} → 819.5。
// 多值指标给一个合理默认（macd→dif、adx→adx、bb→middle、donchian→middle、
// supertrend→superTrend、kdj→k），用于兼容旧的单指标自定义规则。
const PRIMARY = ['dif', 'adx', 'macd', 'k', 'superTrend', 'middle', 'upper', 'value'];
export function primaryValue(name, values) {
  if (!values) return null;
  const keys = Object.keys(values);
  if (!keys.length) return null;
  if (keys.length === 1) return values[keys[0]];
  const upper = String(name || '').toUpperCase();
  if (upper === 'BB' || upper === 'BOLL' || upper === 'DONCHIAN' || upper === 'KELTNER') {
    const m = fieldOf(values, 'middle');
    if (m != null) return m;
  }
  for (const p of PRIMARY) {
    const v = fieldOf(values, p);
    if (v != null) return v;
  }
  const first = keys[0];
  return values[first];
}

// ---- K 线（candles）----------------------------------------------------------
// 实测结构：[[ts, open, high, low, close, vol, volCcy, volCcyQuote, confirm], ...]
// 数组按时间倒序（最新在前）。索引 4 = close；索引 8 = confirm（"0"=未收盘，"1"=已收盘）。
export function parseCandles(data) {
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const row of data) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const ts = num(row[0]);
    const o = num(row[1]);
    const h = num(row[2]);
    const l = num(row[3]);
    const c = num(row[4]);
    if (ts == null || c == null) continue;
    out.push({
      ts,
      open: o ?? c,
      high: h ?? c,
      low: l ?? c,
      close: c,
      vol: num(row[5]) ?? 0,
      // confirm 可能是 "1"/"0" 或 1/0；缺省视为已收盘
      confirmed: row.length > 8 ? String(row[8]) === '1' : true,
    });
  }
  return out; // 仍是「最新在前」
}

// 最新一根已收盘 K 线（跳过正在形成的那根）。candles 为「最新在前」。
export function lastClosed(candles) {
  for (const c of candles) if (c.confirmed) return c;
  return candles[0] || null;
}

// 取最近 n 根已收盘 K 线（不含正在形成的那根），返回「最新在前」。
export function closedTail(candles, n) {
  const closed = candles.filter((c) => c.confirmed);
  return closed.slice(0, n);
}

// 把价格对齐到交易所最小变动价位（tickSz），避免下单被拒。
export function roundToTick(price, tickSz) {
  const t = Number(tickSz);
  if (!Number.isFinite(t) || t <= 0) return price;
  const n = Math.round(price / t) * t;
  // 抹掉浮点误差（0.1+0.2 那类）。不能直接用 toFixed(12)：
  // 0.1 这种 tick 乘出来会带 64105.700000000004 的尾巴，toFixed(12) 会把尾巴留下来。
  // 按 tickSz 本身的小数位数四舍五入才是干净的。
  const dec = (String(t).split('.')[1] || '').length;
  return Number(n.toFixed(Math.min(dec, 12)));
}

// 把张数对齐到 lotSz 并向下取整；不足 minSz 返回 null。
export function roundToLot(sz, lotSz, minSz) {
  const lot = Number(lotSz) > 0 ? Number(lotSz) : 1;
  const min = Number(minSz) > 0 ? Number(minSz) : lot;
  if (!Number.isFinite(sz) || sz <= 0) return null;
  const steps = Math.floor(sz / lot + 1e-9);
  const out = Number((steps * lot).toFixed(12));
  if (out < min - 1e-12) return null;
  return out;
}
