#!/usr/bin/env node
// engine/scan-partial.mjs —— 两段式部分止盈「触发百分比」参数网格扫描（离线、不连网、不碰凭据、不下单）
//
// 目的：回答「一段/二段百分比该设多少、两者间隔多大」。当前 7%/8%（aggressive）是历史沿用+
//       临时拍值，没有逐点回测依据。本脚本用真实 K 线做网格扫描，给出有数据支撑的建议。
//
// 为什么两层架构：
//   evaluateWithCandles 每根 K 线都要算 300 根窗口，20400 根极慢；
//   但信号生成本身与持仓状态无关（基座 backtest.mjs 也是每根都算，只在「是否采纳」时看持仓）。
//   所以：阶段一只跑一次信号生成，缓存每根的信号；阶段二对每组 (pct1,pct2) 纯数值重放出场，
//   快几百倍。这样网格扫描才可行。
//
// 出场口径（与实盘 partial.js / backtest.mjs 一致）：
//   一段：浮盈达 pct1% → 平 frac 比例（默认 70%）；二段：浮盈达 pct2% → 平剩余全部；
//   止损优先（同一根 SL/TP 都触及按止损，与基座一致）；TP 兜底；期末按收盘价估值。
//   浮盈% 用触发价相对开仓价近似（多头 high、空头 low 为有利极值）。
//
// 用法：
//   node engine/scan-partial.mjs --candles ./data/btc-15m-210d.json \
//     --strategy multi-factor-trend --tier aggressive
//   node engine/scan-partial.mjs --candles ./data/btc-15m-210d.json --limit 400 --strategy multi-factor-trend

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateWithCandles, resetSignalState } from './strategy.js';
import { defaultConfig } from './config.js';
import { STRATEGIES, TIERS, riskPreset, normalizeTierId } from './strategies.js';
import { parseCandles } from './indicators.js';

// ---- 参数解析 ----
function parseArgs(argv) {
  const out = {
    candles: null, symbol: 'BTC-USDT-SWAP', bar: '15m',
    strategy: 'multi-factor-trend', tier: 'aggressive',
    equity: 100000, fee: 0.05, frac: 0.70, limit: 0,
  };
  const nums = new Set(['equity', 'fee', 'frac', 'limit']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    if (!(key in out)) throw new Error(`未知参数：${a}`);
    const val = argv[++i];
    if (val == null) throw new Error(`参数 ${a} 缺少取值`);
    out[key] = nums.has(key) ? Number(val) : val;
  }
  if (!out.candles) throw new Error('必须用 --candles 指定 K 线文件');
  if (!(out.frac > 0 && out.frac < 1)) out.frac = 0.70;
  if (!Number.isFinite(out.limit) || out.limit < 0) out.limit = 0;
  return out;
}

// ---- K 线加载（OKX 原始数组 / 对象数组，最新在前）----
function loadCandles(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch (e) {
    throw new Error(`读取 K 线文件失败：${e.message}`);
  }
  if (Array.isArray(raw) && Array.isArray(raw[0])) return parseCandles(raw);
  if (!Array.isArray(raw)) throw new Error('K 线文件必须是数组');
  return raw.map((c) => ({
    ts: Number(c.ts), open: Number(c.open ?? c.close), high: Number(c.high ?? c.close),
    low: Number(c.low ?? c.close), close: Number(c.close), vol: Number(c.vol ?? 0),
    confirmed: c.confirmed === undefined ? true : !!c.confirmed,
  })).filter((c) => Number.isFinite(c.ts) && Number.isFinite(c.close));
}

function makeConfig(strategyId, tier, equity) {
  const c = defaultConfig();
  c.mode = 'live';
  c.strategy.strategyId = strategyId;
  c.strategy.tier = tier;
  c.strategy.adaptive = false;
  c.strategy.regimeFilter = false;
  c.risk = riskPreset(tier) || {};
  c.engine = { ...c.engine, logAllEvents: false };
  return c;
}
function specOf() {
  return { ok: true, isSpot: false, ctVal: 0.01, ctValCcy: 'BTC', lotSz: 0.01, minSz: 0.01, tickSz: 0.1, maxLever: 100 };
}

// ---- 阶段一：信号只生成一次，缓存到 signalAt[i] ----
// signalAt[i] = 第 i 根 K 线（asc 旧→新）产出的信号，或 null。
// 每根都调 evaluateWithCandles（与基座一致），与持仓状态无关。
function collectSignals(strategyId, tier, newestFirst, opts) {
  const asc = newestFirst.slice().reverse();
  const cfg = makeConfig(strategyId, tier, opts.equity);
  const inst = { instId: opts.symbol, instType: 'SWAP' };
  const spec = specOf();
  const signalAt = new Array(asc.length).fill(null);
  resetSignalState();
  let evaluated = 0, emitted = 0, skipped = 0;
  for (let i = 59; i < asc.length; i += 1) {
    const window = asc.slice(Math.max(0, i - 299), i + 1).reverse();
    let r;
    try {
      r = evaluateWithCandles(cfg, inst, window, { spec, equity: opts.equity });
    } catch {
      skipped += 1;
      continue;
    }
    evaluated += 1;
    if (!r || !r.signal) continue;
    const sig = r.signal;
    if (!Number.isFinite(sig.refPrice) || !Number.isFinite(sig.slTriggerPx) || !Number.isFinite(sig.tpTriggerPx)) {
      skipped += 1;
      continue;
    }
    emitted += 1;
    signalAt[i] = {
      entry: sig.refPrice, sl: sig.slTriggerPx, tp: sig.tpTriggerPx,
      isLong: sig.side === 'buy', reason: sig.reason,
    };
  }
  return { asc, signalAt, evaluated, emitted, skipped };
}

// ---- 阶段二：给定 (pct1,pct2)，纯数值重放出场 ----
// 一笔交易用 legs[] 记录各段平仓：{px, frac, kind}；结束时按加权浮盈 - 手续费算 pnlPct。
function finalize(pos, fee) {
  const dir = pos.isLong ? 1 : -1;
  const realized = pos.legs.reduce(
    (s, l) => s + l.frac * ((l.px - pos.entry) / pos.entry) * 100 * dir, 0,
  );
  const feeCount = 1 + pos.legs.length; // 开仓 1 次 + 每段平仓各 1 次
  const kinds = pos.legs.map((l) => l.kind).join('+');
  const stages = pos.legs.filter((l) => l.kind === '一段' || l.kind === '二段').length;
  return {
    ts: pos.entryTs, exitTs: pos.exitTs, exitKind: kinds, stages,
    pnlPct: realized - feeCount * fee,
  };
}

function replay(asc, signalAt, pct1, pct2, frac, fee) {
  const trades = [];
  let pos = null;
  const doneFrac = (p) => p.legs.reduce((s, l) => s + l.frac, 0);

  for (let i = 59; i < asc.length; i += 1) {
    const bar = asc[i];
    if (pos) {
      const dir = pos.isLong ? 1 : -1;
      const hitSL = pos.isLong ? (bar.low <= pos.sl) : (bar.high >= pos.sl);
      const hitTP = pos.isLong ? (bar.high >= pos.tp) : (bar.low <= pos.tp);
      const priceAt = (pct) => pos.entry * (1 + dir * (pct / 100));
      const p1px = pct1 > 0 ? priceAt(pct1) : null;
      const p2px = pct2 > pct1 ? priceAt(pct2) : null;
      const favorable = (px) => (pos.isLong ? bar.high >= px : bar.low <= px);

      let closed = false;
      // 1) 止损优先
      if (hitSL) {
        pos.legs.push({ px: pos.sl, frac: 1 - doneFrac(pos), kind: '止损' });
        closed = true;
      } else if (pct1 > 0 && pos.stage === 0 && favorable(p1px)) {
        // 2) 一段触发：平 frac 比例
        pos.legs.push({ px: p1px, frac, kind: '一段' });
        pos.stage = 1;
        // 同一根内若也触及二段价（high 连续经过 p1→p2），二段一起完成
        if (p2px != null && favorable(p2px)) {
          pos.legs.push({ px: p2px, frac: 1 - doneFrac(pos), kind: '二段' });
          closed = true;
        }
      } else if (pos.stage === 1 && p2px != null && favorable(p2px)) {
        // 3) 二段触发：平剩余全部
        pos.legs.push({ px: p2px, frac: 1 - doneFrac(pos), kind: '二段' });
        closed = true;
      } else if (hitTP) {
        // 4) TP 兜底（一段未触发前 / 二段未配置时，剩余仓由 OCO 平）
        pos.legs.push({ px: pos.tp, frac: 1 - doneFrac(pos), kind: 'TP' });
        closed = true;
      }
      if (closed) {
        pos.exitTs = bar.ts;
        trades.push(finalize(pos, fee));
        pos = null;
      }
    }
    if (!pos && signalAt[i]) {
      const s = signalAt[i];
      pos = { ...s, stage: 0, legs: [], entryTs: asc[i].ts, exitTs: null };
    }
  }
  // 期末仍持仓：按最后收盘价估值剩余
  if (pos) {
    pos.legs.push({ px: asc[asc.length - 1].close, frac: 1 - doneFrac(pos), kind: '期末' });
    pos.exitTs = asc[asc.length - 1].ts;
    trades.push(finalize(pos, fee));
  }
  return trades;
}

// ---- 统计 ----
function summarize(trades) {
  const ts = trades.slice().sort((a, b) => a.ts - b.ts);
  const wins = ts.filter((t) => t.pnlPct > 0);
  const losses = ts.filter((t) => t.pnlPct <= 0);
  const sum = ts.reduce((s, t) => s + t.pnlPct, 0);
  const avgWin = wins.length ? wins.reduce((s, t) => s + t.pnlPct, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((s, t) => s + t.pnlPct, 0) / losses.length : 0;
  let equity = 100, peak = 100, maxDD = 0;
  for (const t of ts) {
    equity += t.pnlPct;
    if (equity > peak) peak = equity;
    if (peak > 0) maxDD = Math.max(maxDD, (peak - equity) / peak * 100);
  }
  const twoStage = ts.filter((t) => t.stages >= 2).length;
  return {
    filled: ts.length,
    winRate: ts.length ? wins.length / ts.length * 100 : 0,
    total: sum,
    maxDD,
    expected: ts.length ? (wins.length / ts.length) * avgWin + (losses.length / ts.length) * avgLoss : 0,
    twoStageRate: ts.length ? twoStage / ts.length * 100 : 0,
    ratio: maxDD > 0.01 ? sum / maxDD : 0,
  };
}

// ---- 表格输出 ----
function dispWidth(s) {
  return Array.from(String(s)).reduce((w, ch) => w + (/[\u4e00-\u9fa5\u3000-\u303f]/.test(ch) ? 2 : 1), 0);
}
function pad(s, w) { const s2 = String(s); return s2 + ' '.repeat(Math.max(0, w - dispWidth(s2))); }
function printTable(title, headers, rows) {
  console.log(`\n${title}`);
  const widths = headers.map((h, i) => Math.max(dispWidth(h), ...rows.map((r) => dispWidth(r[i]))));
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join('  ');
  console.log(line(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));
  if (!rows.length) console.log('（无数据）');
}
const f2 = (v) => v.toFixed(2);
const pctS = (v) => `${v.toFixed(2)}%`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  const tier = normalizeTierId(args.tier);
  if (!TIERS.some((t) => t.id === tier)) throw new Error(`未知档位：${args.tier}`);
  if (!STRATEGIES.some((s) => s.id === args.strategy)) throw new Error(`未知策略：${args.strategy}`);

  let newestFirst = loadCandles(args.candles);
  if (args.limit > 0 && newestFirst.length > args.limit) newestFirst = newestFirst.slice(0, args.limit);
  if (newestFirst.length < 60) throw new Error(`K 线不足 60 根（当前 ${newestFirst.length} 根）`);

  console.log('=== OKX自动交易 · 两段式止盈参数扫描 ===');
  console.log(`数据 ${args.candles}　K线 ${newestFirst.length} 根　周期 ${args.bar}　标的 ${args.symbol}`);
  console.log(`策略 ${args.strategy}　档位 ${tier}　权益 ${args.equity}　单边费 ${args.fee}%　一段平仓比例 ${(args.frac * 100).toFixed(0)}%`);
  console.log('阶段一：生成信号缓存（只跑一次）…');
  const t0 = Date.now();
  const cache = collectSignals(args.strategy, tier, newestFirst, args);
  console.log(`阶段一完成：评估 ${cache.evaluated} 根，产出信号 ${cache.emitted} 个，跳过 ${cache.skipped}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (cache.emitted === 0) {
    console.log('（该策略在此数据上无信号，无法扫描）');
    return;
  }

  const preset = riskPreset(tier) || {};
  const tpCap = Number(preset.takeProfitPct) || 8.5;
  const basePct1 = Number(preset.partialTakePct) || 7;
  const basePct2 = Number(preset.partialTakePct2) || 8;
  console.log(`阶段二：网格重放（pct1<pct2<TP ${tpCap}%）…`);

  // 对照行：无部分止盈 / 单段 / 当前配置
  const controls = [];
  controls.push({ label: '无部分止盈(SL/TP)', p1: 0, p2: 0, s: summarize(replay(cache.asc, cache.signalAt, 0, 0, args.frac, args.fee)) });
  controls.push({ label: `单段(一段${basePct1}/剩TP)`, p1: basePct1, p2: 0, s: summarize(replay(cache.asc, cache.signalAt, basePct1, 0, args.frac, args.fee)) });
  controls.push({ label: `当前(${basePct1}/${basePct2})`, p1: basePct1, p2: basePct2, s: summarize(replay(cache.asc, cache.signalAt, basePct1, basePct2, args.frac, args.fee)) });

  // 网格：pct1 4.0~7.0 步长 0.5；gap 0.5~3.0 步长 0.5
  const rows = [];
  for (let p1 = 4.0; p1 <= 7.0 + 1e-9; p1 += 0.5) {
    for (let gap = 0.5; gap <= 3.0 + 1e-9; gap += 0.5) {
      const p2 = Math.round((p1 + gap) * 10) / 10;
      if (p2 >= tpCap - 1e-9) continue;
      const s = summarize(replay(cache.asc, cache.signalAt, p1, p2, args.frac, args.fee));
      rows.push({ p1, p2, gap, ...s });
    }
  }

  const ctrlRows = controls.map((c) => [
    c.label, '—', '—', String(c.s.filled), pctS(c.s.winRate), pctS(c.s.total),
    pctS(c.s.maxDD), pctS(c.s.expected), f2(c.s.ratio), pctS(c.s.twoStageRate),
  ]);
  printTable('【对照：无 / 单段 / 当前配置】',
    ['方案', '一段%', '二段%', '成交', '胜率', '总收益', '最大回撤', '期望值', '收益/回撤', '两段占比'], ctrlRows);

  const gridRows = rows.map((r) => [
    `${f2(r.p1)}/${f2(r.p2)}`, f2(r.gap), String(r.filled), pctS(r.winRate), pctS(r.total),
    pctS(r.maxDD), pctS(r.expected), f2(r.ratio), pctS(r.twoStageRate),
  ]);
  printTable('【两段网格·全部（按 pct1/pct2 排列）】',
    ['一段/二段%', '间隔', '成交', '胜率', '总收益', '最大回撤', '期望值', '收益/回撤', '两段占比'], gridRows);

  // 按收益/回撤比排序（仅总收益为正）
  const positive = rows.filter((r) => r.total > 0).sort((a, b) => b.ratio - a.ratio);
  const topRows = positive.slice(0, 12).map((r) => [
    `${f2(r.p1)}/${f2(r.p2)}`, f2(r.gap), String(r.filled), pctS(r.winRate), pctS(r.total),
    pctS(r.maxDD), pctS(r.expected), f2(r.ratio), pctS(r.twoStageRate),
  ]);
  printTable('【推荐 Top12 · 按收益/回撤比（总收益为正）】',
    ['一段/二段%', '间隔', '成交', '胜率', '总收益', '最大回撤', '期望值', '收益/回撤', '两段占比'], topRows);

  // 按「间隔 gap」聚合：每个 gap 取该组内收益/回撤比最高者，回答「间隔多大合适」
  const byGap = new Map();
  for (const r of rows) {
    if (r.total <= 0) continue;
    const cur = byGap.get(r.gap);
    if (!cur || r.ratio > cur.ratio) byGap.set(r.gap, r);
  }
  const gapRows = [...byGap.entries()].sort((a, b) => a[0] - b[0]).map(([gap, r]) => [
    f2(gap), `${f2(r.p1)}/${f2(r.p2)}`, String(r.filled), pctS(r.total), pctS(r.maxDD), f2(r.ratio), pctS(r.twoStageRate),
  ]);
  printTable('【按间隔聚合（每个间隔取最优一段/二段）】',
    ['间隔%', '最优一段/二段%', '成交', '总收益', '最大回撤', '收益/回撤', '两段占比'], gapRows);

  console.log('\n注：单利口径，仅用于参数间相对比较，不代表真实账户收益；手续费按实际成交段数扣。');
  console.log('=== 扫描完成 ===');
}

try {
  main();
} catch (e) {
  console.error(`[scan-partial] 运行失败：${e.message}`);
  process.exitCode = 1;
}
