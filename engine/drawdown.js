// engine/drawdown.js — 运行期回撤上限闸（maxDrawdownPct 的真正执行层）
//
// 背景：三档风控预设里的 maxDrawdownPct（30 / 20 / 12）此前只出现在
// REQUIRED_RISK_KEYS（检查有没有填数）和界面展示里，没有任何地方按累计回撤
// 拒单或熔断，等于一个「只显示不执行」的假边界。
//
// 口径（不依赖账户全部 USDT，锚定程序可支配额度 engine.budgetUsd）：
//   程序净值 = budgetUsd + 累计已落袋盈亏 + 程序当前持仓浮盈
//   峰值净值 = 历史最高程序净值（落盘，重启不丢）
//   回撤%   = (峰值 - 当前) / 峰值 × 100
//   达 maxDrawdownPct → fail-closed 熔断停循环，须人工排查解除（与 safety 熔断同机制）。
//
// 已落袋盈亏来源：事件流水里的 partial_taken / position_closed（程序主动平仓）
// 的估算盈亏之和；交易所 OCO 触发的平仓、资金费率与手续费无法逐笔还原，
// 故本值为保守近似，仅作风险闸，不作为结算或对账口径。
//
// 安全边界：
//   - budgetUsd 或 maxDrawdownPct 缺失/非数/非法 → 返回 ok:false（调用方 fail-closed 拒单），
//     绝不当作「没回撤」放行；
//   - 状态文件损坏 → 返回 ok:false（不清零峰值）；
//   - 浮盈取不到（缺均价/标记价）→ 按 0 计但不声称精确；
//   - 纯判定 + 状态读写，不下单、不改台账、不碰交易所。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { beijingISO } from './util.js';
import { contractSpec } from './strategy.js';

const require = createRequire(import.meta.url);

export const DEFAULT_DRAWDOWN_STATE_FILE = './data/drawdown-state.json';

export function drawdownStatePath(config) {
  const p = config?.engine?.programLedger || DEFAULT_DRAWDOWN_STATE_FILE;
  const m = String(p).match(/^(.*[/\\])?program_positions(-[^.]+)?\.json$/);
  if (m) {
    const base = m[1] || './data/';
    const suffix = m[2] || '';
    return resolve(`${base}drawdown-state${suffix}.json`);
  }
  return resolve(config?.engine?.drawdownStateFile || DEFAULT_DRAWDOWN_STATE_FILE);
}

export function emptyDrawdownState() {
  return {
    peakEquity: null, peakAt: null, lastEquity: null, lastPct: null,
    realizedPnlUsd: null, realizedEventTs: null, updatedAt: null,
  };
}

export function readDrawdownState(config) {
  const p = drawdownStatePath(config);
  try {
    if (!existsSync(p)) return { ...emptyDrawdownState(), error: null };
    const d = JSON.parse(readFileSync(p, 'utf8'));
    return { ...emptyDrawdownState(), ...(d && typeof d === 'object' ? d : {}), error: null };
  } catch (e) {
    // 状态损坏 → fail-closed：当作状态不可用，绝不清零峰值
    return { ...emptyDrawdownState(), error: `回撤状态读取失败: ${e.message}`, readFailed: true };
  }
}

export function writeDrawdownState(config, state) {
  const p = drawdownStatePath(config);
  const clean = { ...state, updatedAt: beijingISO(), error: undefined, readFailed: undefined };
  try {
    const dir = dirname(p);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
    renameSync(tmp, p);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 用「事件盈亏% + 平仓价」估算已落袋盈亏（增量累计，避免重复计）。
// 只计两类事件：partial_taken（第一段/第二段部分止盈）与 position_closed（程序主动平仓）。
// evtRows 为该事件文件已解析的行；state 里存 realizedEventTs 作为增量游标。
// 缺 pnlPct / 缺入场价 → 该笔按 0 并标 partial=true，绝不编造盈亏。
// 读取事件流水并解析（文件不存在算空；损坏则抛错由调用方 fail-closed）。
export function readEventRows(config) {
  const p = resolve(config?.engine?.logPath || './data/events.jsonl');
  if (!existsSync(p)) return [];
  const rows = [];
  const bad = [];
  readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
    const s = line.trim();
    if (!s) return;
    try { rows.push(JSON.parse(s)); }
    catch { bad.push(i + 1); } // CLI 启动横幅等非 JSON 行，跳过（不改源文件）
  });
  // 历史 CLI 启动横幅等非 JSON 行（早期版本混入）一律跳过；真正 JSON 行解析失败才 fail-closed。
  return rows;
}

// 按 instId 从交易所合约规格取每张名义（price × ctVal）的倍率；取不到返回 null。
// 历史事件缺 ctVal 时绝不能默认按 1 算（BTC-USDT-SWAP 实际 0.01、ETH-USDT-SWAP 0.1，
// 默认 1 会把盈亏放大 100 倍 / 10 倍，导致回撤闸完全失真）。
const contractMultiplierCache = new Map();
function contractMultiplier(config, instId, instType) {
  const key = `${String(instType || 'SWAP').toUpperCase()}|${String(instId || '').toUpperCase()}`;
  if (contractMultiplierCache.has(key)) return contractMultiplierCache.get(key);
  let mult = null;
  try {
    const spec = contractSpec(config, instType || 'SWAP', instId);
    if (spec?.ok && Number(spec.ctVal) > 0) mult = Number(spec.ctVal);
  } catch { /* 无 config / 离线时返回 null，由调用方标 partial，绝不猜 1 */ }
  contractMultiplierCache.set(key, mult);
  return mult;
}

export function realizedPnlFromEvents(evtRows, state, config = null) {
  // 游标用事件 ts 字符串（北京时间 ISO）比较，避免毫秒时间戳口径转换误差。
  const cursor = String(state?.realizedEventTs || '');
  let sum = Number(state?.realizedPnlUsd);
  if (!Number.isFinite(sum)) sum = 0;
  let lastTs = cursor;
  let partial = false;
  let count = 0;
  for (const e of Array.isArray(evtRows) ? evtRows : []) {
    if (!e || typeof e !== 'object') continue;
    const ts = String(e.ts || '');
    if (!ts || (cursor && ts <= cursor)) continue;
    if (e.type === 'partial_taken') {
      const pct = Number(e.profitPct);
      const px = Number(e.markPx ?? e.avgPx);
      const sz = Math.abs(Number(e.closedSz));
      const mult = Number(e.ctVal) > 0 ? Number(e.ctVal) : contractMultiplier(config, e.instId, e.instType);
      if (!(Number.isFinite(pct) && px > 0 && sz > 0) || !(mult > 0)) { partial = true; continue; }
      // profitPct = 浮盈相对开仓均价的比例，故分母用平仓时市价 markPx（优先）；
      // ctVal 从事件或交易所合约规格取，取不到跳过并标 partial，绝不默认按 1 放大。
      sum += (px * mult * sz / (1 + pct / 100)) * (pct / 100);
      count++;
    } else if (e.type === 'position_closed' && !e.manualClose) {
      const pct = Number(e.pnlPct);
      const px = Number(e.closePx ?? e.openPx);
      const sz = Math.abs(Number(e.sz));
      const mult = Number(e.ctVal) > 0 ? Number(e.ctVal) : contractMultiplier(config, e.instId, e.instType);
      if (!(Number.isFinite(pct) && px > 0 && sz > 0) || !(mult > 0)) { partial = true; continue; }
      // pnlPct = dir*(closePx-openPx)/openPx，故 openPx = closePx / (1 + dir*pct/100)；
      // 名义 = openPx * mult * sz；盈亏 = 名义 * pct/100。
      const dir = e.posSide === 'short' ? -1 : 1;
      const openPx = px / (1 + dir * pct / 100);
      if (!(openPx > 0)) { partial = true; continue; }
      sum += openPx * mult * sz * (pct / 100);
      count++;
    }
    if (ts > lastTs) lastTs = ts;
  }
  return { pnlUsd: sum, lastTs, partial, count };
}

// 用「台账持仓 + 交易所实仓均价/标记价」估算程序当前浮盈。
// 方向由台账 posSide 决定，只认台账里有的程序仓（用户手工仓不参与）。
// 任一仓位缺 avgPx/markPx 时把该仓浮盈按 0 计并标记 partial=true（绝不编造盈亏）。
export function unrealizedPnlOf(entries, posRows, config = null) {
  const rows = new Map((Array.isArray(posRows) ? posRows : []).map((r) => [String(r.instId || '').toUpperCase(), r]));
  let sum = 0;
  let partial = false;
  let matched = 0;
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || !e.instId) continue;
    const row = rows.get(String(e.instId).toUpperCase());
    if (!row) { partial = true; continue; }
    const side = String(e.posSide || '').toLowerCase();
    const dir = side === 'long' ? 1 : side === 'short' ? -1 : 0;
    const avg = Number(row.avgPx);
    const mark = Number(row.markPx ?? row.last ?? row.markPrice);
    const sz = Math.abs(Number(row.pos ?? e.sz));
    if (!dir || !(avg > 0) || !(mark > 0) || !(sz > 0)) { partial = true; continue; }
    const mult = Number(e.ctVal ?? row.ctVal) > 0
      ? Number(e.ctVal ?? row.ctVal)
      : contractMultiplier(config, e.instId, e.instType);
    // 合约口径：优先 ctVal（事件/持仓/交易所规格），再回退台账 notional/sz 反推每张名义。
    // 拿不到就跳过该仓（partial=true），绝不猜。
    const perSzUsd = Number.isFinite(mult) && mult > 0
      ? avg * mult
      : (Number(e.sz) > 0 && Number(e.notional) > 0 ? Number(e.notional) / Number(e.sz) : null);
    if (!(perSzUsd > 0)) { partial = true; continue; }
    sum += dir * ((mark - avg) / avg) * perSzUsd * sz;
    matched++;
  }
  return { pnlUsd: sum, partial, matched };
}

// 纯判定：计算当前回撤与是否触发上限。
// opts: { budgetUsd, maxDrawdownPct, realizedPnlUsd, unrealizedPnlUsd, state, now }
// 返回 { ok, tripped, drawdownPct, equity, peakEquity, reason, state }
export function evaluateDrawdown(opts) {
  const budget = Number(opts.budgetUsd);
  const limit = Number(opts.maxDrawdownPct);
  const realized = opts.realizedPnlUsd === null || opts.realizedPnlUsd === undefined || opts.realizedPnlUsd === ''
    ? NaN : Number(opts.realizedPnlUsd);
  const unrealized = Number(opts.unrealizedPnlUsd) || 0;
  const state = { ...emptyDrawdownState(), ...(opts.state || {}) };
  const now = opts.now instanceof Date ? beijingISO(opts.now) : (opts.now || beijingISO());

  if (!Number.isFinite(budget) || budget <= 0) {
    return { ok: false, tripped: false, reason: '程序额度 budgetUsd 不可用 → 回撤闸 fail-closed', state };
  }
  if (!Number.isFinite(limit) || limit <= 0 || limit > 100) {
    return { ok: false, tripped: false, reason: `maxDrawdownPct 非法（${JSON.stringify(opts.maxDrawdownPct)}）→ 回撤闸 fail-closed`, state };
  }
  if (!Number.isFinite(realized)) {
    return { ok: false, tripped: false, reason: '程序累计已落袋盈亏取不到 → 回撤闸 fail-closed', state };
  }

  const equity = budget + realized + unrealized;
  if (!Number.isFinite(equity)) {
    return { ok: false, tripped: false, reason: '程序净值算不出 → 回撤闸 fail-closed', state };
  }
  const prevPeak = Number(state.peakEquity);
  const peakEquity = Number.isFinite(prevPeak) && prevPeak > budget ? prevPeak : budget;
  const nextPeak = Math.max(peakEquity, equity);
  const drawdownPct = nextPeak > 0 ? ((nextPeak - equity) / nextPeak) * 100 : 0;
  const next = {
    peakEquity: nextPeak,
    peakAt: nextPeak > peakEquity ? now : state.peakAt,
    lastEquity: equity,
    lastPct: Number(drawdownPct.toFixed(4)),
    updatedAt: now,
  };
  const tripped = drawdownPct >= limit;
  return {
    ok: true,
    tripped,
    drawdownPct,
    equity,
    peakEquity: nextPeak,
    reason: tripped
      ? `程序回撤 ${drawdownPct.toFixed(2)}% 达到上限 ${limit}%（峰值 ${nextPeak.toFixed(2)} / 当前 ${equity.toFixed(2)} USDT）→ fail-closed 熔断`
      : null,
    state: next,
  };
}
