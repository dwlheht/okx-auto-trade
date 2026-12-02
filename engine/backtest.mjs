#!/usr/bin/env node
// engine/backtest.mjs —— 离线回测基座（不连网、不碰真实下单、不读写凭据）
//
// 目的：给后续「策略改进效果验证」提供一个可重复的离线沙盘。
// 复用现有纯计算基座：
//   - engine/strategy.js 的 evaluateWithCandles(config, inst, newestFirst, opts) —— 纯函数，产出 signal/skip
//   - engine/math.js    的 adx()/lastNonNull() —— 给不带 ADX 的信号补 ADX 桶
//   - engine/indicators.js 的 parseCandles() —— 兼容 OKX 原始 K 线数组
//   - engine/strategies.js 的 STRATEGIES/TIERS/riskPreset —— 策略与档位
//   - engine/config.js   的 defaultConfig() —— 默认配置
//
// 用法（全部可选参数，缺省即跑一遍合成数据冒烟测试）：
//   node engine/backtest.mjs --synthetic mixed --count 400 --seed 42
//   node engine/backtest.mjs --candles ./data/btc-1h.json --symbol BTC-USDT-SWAP --bar 1H
//   node engine/backtest.mjs --candles ./k.json --strategy multi-factor-trend --tier balanced
//
// 参数：
//   --candles <path>  K 线 JSON 文件（对象数组「最新在前」或 OKX 原始数组）
//   --synthetic <trend|ranging|mixed>  内置确定性合成行情（无真实数据也能跑）
//   --seed <n>        合成行情随机种子（默认 42，保证可复现）
//   --count <n>       合成 K 线根数（默认 400）
//   --symbol <id>     标的占位符（默认 BTC-USDT-SWAP，只用于信号元数据）
//   --bar <bar>       周期占位符（默认 1H，只决定合成 K 线时间间隔）
//   --strategy <id>   只回测某个策略；缺省回测 STRATEGIES 全部策略
//   --tier <id>       风险档位 aggressive|balanced|steady（默认 balanced）
//   --equity <n>      账户权益 USDT（默认 100000，确保算得出张数）
//   --fee <pct>       单边手续费 %（默认 0.05，往返扣 2 倍）
//
// 出场口径：信号产出后，用「后续 K 线」的 high/low 判断 SL/TP；同一根同时触发时止损优先；
//           成交价取触发价（slTriggerPx/tpTriggerPx），持仓期间不再开新仓。
// 统计口径：盈亏% = 方向 × (出场价−入场价)/入场价 × 100 − 2×手续费%；
//           总收益% = 各笔盈亏% 单利累加；最大回撤% 基于逐笔权益曲线（起始 100）。

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateWithCandles, resetSignalState } from './strategy.js';
import { defaultConfig } from './config.js';
import { STRATEGIES, TIERS, riskPreset, normalizeTierId } from './strategies.js';
import { parseCandles } from './indicators.js';
import { adx, lastNonNull } from './math.js';

// ---------------------------------------------------------------------------
// 一、命令行参数解析（不引入任何第三方依赖）
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    candles: null, synthetic: null, seed: 42, count: 400,
    symbol: 'BTC-USDT-SWAP', bar: '1H', strategy: null, tier: 'balanced',
    equity: 100000, fee: 0.05,
  };
  const nums = new Set(['seed', 'count', 'equity', 'fee']);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    if (!(key in out)) throw new Error(`未知参数：${a}`);
    const val = argv[++i];
    if (val == null) throw new Error(`参数 ${a} 缺少取值`);
    out[key] = nums.has(key) ? Number(val) : val;
  }
  if (!Number.isFinite(out.seed)) out.seed = 42;
  if (!Number.isFinite(out.count) || out.count < 60) out.count = 400;
  if (!Number.isFinite(out.equity) || out.equity <= 0) out.equity = 100000;
  if (!Number.isFinite(out.fee) || out.fee < 0) out.fee = 0.05;
  if (!out.candles && !out.synthetic) out.synthetic = 'mixed';
  return out;
}

// ---------------------------------------------------------------------------
// 二、确定性随机 + 合成行情生成器（冒烟测试用，可复现）
// ---------------------------------------------------------------------------
// mulberry32：轻量、确定性的伪随机数生成器；同一 seed 产出完全相同的行情。
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BAR_MS = {
  '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000,
  '30m': 1800000, '1H': 3600000, '2H': 7200000, '4H': 14400000,
  '1D': 86400000,
};

// 生成合成行情，返回「最新在前」的数组，元素格式与 evaluateWithCandles 一致。
// trend    = 单边上涨（带噪声的随机游走 + 正漂移）
// ranging  = 围绕中枢的正弦震荡（低 ADX，适合均值回归策略）
// mixed    = 上涨段 → 震荡段 → 下跌段 交替
function syntheticCandles(kind, count, seed, bar) {
  const kindOk = ['trend', 'ranging', 'mixed'].includes(kind);
  if (!kindOk) throw new Error(`未知合成行情类型：${kind}（可选 trend/ranging/mixed）`);
  const rnd = mulberry32(seed);
  const step = BAR_MS[bar] || 3600000;
  const t0 = Date.UTC(2026, 0, 1); // 固定起点，保证确定性
  let price = 100;
  const asc = [];
  for (let i = 0; i < count; i += 1) {
    const noise = (rnd() - 0.5) * 1.2; // ±0.6%
    let drift = 0.25; // 单边段每根约涨 0.25%，须大于影线才能突破前高
    if (kind === 'ranging') {
      // 震荡：正弦摆动 + 偶发脉冲，制造超买/超卖以触发均值回归策略
      const pulse = i % 23 === 0 ? (rnd() > 0.5 ? 6 : -6) : 0;
      price = 100 + Math.sin(i / 5) * 4.5 + noise * 0.8 + pulse;
    } else {
      if (kind === 'mixed') {
        const phase = i / count;
        drift = phase < 0.34 ? 0.25 : phase < 0.67 ? 0.0 : -0.22;
        if (phase >= 0.34 && phase < 0.67) {
          // 震荡段：价格围绕 118 中枢摆动，压低 ADX
          price = 118 + Math.sin(i / 5) * 4 + noise * 0.8 + (i % 23 === 0 ? (rnd() > 0.5 ? 6 : -6) : 0);
        } else {
          price = price * (1 + drift / 100) + noise * 0.06;
        }
      } else {
        price = price * (1 + drift / 100) + noise * 0.06;
      }
    }
    const open = i === 0 ? price * (1 - 0.001) : asc[i - 1].close;
    const close = price;
    // 影线：趋势段用小影线保证 close 能突破前 N 根 high；
    // 震荡段脉冲点（i%23==0）用 2% 反向影线制造 RSI 极值，触发均值回归策略。
    const pulseBar = (kind === 'ranging' || (kind === 'mixed' && i / count >= 0.34 && i / count < 0.67)) && i % 23 === 0;
    const wick = pulseBar ? 2.0 : 0.05 + rnd() * 0.1;
    const high = Math.max(open, close) * (1 + wick / 100);
    const low = Math.min(open, close) * (1 - wick / 100);
    asc.push({
      ts: t0 + i * step, open, high, low, close,
      vol: 50 + rnd() * 150, confirmed: true,
    });
  }
  return asc.reverse(); // evaluateWithCandles 约定「最新在前」
}

// ---------------------------------------------------------------------------
// 三、读取外部 K 线 JSON（对象数组 或 OKX 原始数组）
// ---------------------------------------------------------------------------
function loadCandles(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(resolve(path), 'utf8'));
  } catch (e) {
    throw new Error(`读取 K 线文件失败：${e.message}`);
  }
  // OKX 官方原始格式：[[ts,open,high,low,close,vol,volCcy,volCcyQuote,confirm], ...]
  if (Array.isArray(raw) && Array.isArray(raw[0])) return parseCandles(raw);
  if (!Array.isArray(raw)) throw new Error('K 线文件必须是数组');
  // 对象数组格式：{ts,open,high,low,close,vol,confirmed}
  return raw.map((c) => ({
    ts: Number(c.ts), open: Number(c.open ?? c.close), high: Number(c.high ?? c.close),
    low: Number(c.low ?? c.close), close: Number(c.close), vol: Number(c.vol ?? 0),
    confirmed: c.confirmed === undefined ? true : !!c.confirmed,
  })).filter((c) => Number.isFinite(c.ts) && Number.isFinite(c.close));
}

// ---------------------------------------------------------------------------
// 四、ADX / 投票数解析（按 reason 口径，缺失时本地补算）
// ---------------------------------------------------------------------------
const ADX_BUCKETS = ['<22', '22-25', '25-30', '>=30'];
function adxBucket(v) {
  if (!Number.isFinite(v)) return '未知';
  if (v < 22) return '<22';
  if (v < 25) return '22-25';
  if (v < 30) return '25-30';
  return '>=30';
}

// 优先用信号 reason 里的 ADX（与策略自身 adxPeriod 一致），否则用 math.adx 现算。
function adxOfSignal(signal, ascWindow) {
  const m = /ADX\s*([\d.]+)/i.exec(signal.reason || '');
  if (m && Number.isFinite(Number(m[1]))) return Number(m[1]);
  const arr = adx(ascWindow, 14).adx;
  const v = lastNonNull(arr);
  return Number.isFinite(v) ? v : null;
}

// reason 里的票数，如「多因子投票(跨类)：多 2 票/2 类 / 空 1 票」→ 桶「2票」。
function voteBucket(reason) {
  const m = /(\d+)\s*票/.exec(reason || '');
  return m ? `${m[1]}票` : '无投票标记';
}

// ---------------------------------------------------------------------------
// 五、单策略 walk-forward 回放
// ---------------------------------------------------------------------------
// 构造回测配置：只填纯计算所需的数值字段，绝不含任何真实凭据。
function makeConfig(strategyId, tier, equity) {
  const c = defaultConfig();
  c.mode = 'live';
  c.strategy.strategyId = strategyId;
  c.strategy.tier = tier;
  c.strategy.adaptive = false;
  c.strategy.regimeFilter = false;
  c.risk = riskPreset(tier) || {};
  c.engine = { ...c.engine, logAllEvents: false }; // 不落任何事件文件
  return c;
}

// 固定的合约规格占位：避免 evaluateWithCandles 走 market.instruments() 联网。
function specOf(instType) {
  return {
    ok: true, isSpot: String(instType).toUpperCase() === 'SPOT',
    ctVal: 0.01, ctValCcy: 'BTC', lotSz: 0.01, minSz: 0.01,
    tickSz: 0.1, maxLever: 100,
  };
}

// 返回 { signals, trades }；signals/trades 为扁平记录，交给统计层聚合。
function backtestOne(strategyId, tier, newestFirst, opts) {
  const asc = newestFirst.slice().reverse(); // 旧→新，便于按时间推进
  const cfg = makeConfig(strategyId, tier, opts.equity);
  const inst = { instId: opts.symbol, instType: 'SWAP' };
  const spec = specOf('SWAP');
  const signals = [];
  const trades = [];
  let position = null;

  resetSignalState(); // 清理 signal 去重状态，保证多次回测互不干扰

  for (let i = 59; i < asc.length; i += 1) {
    const bar = asc[i];

    // 1) 持仓中：用本根 high/low 判断是否触发 SL/TP（止损优先）。
    if (position) {
      let exitPx = null;
      let exitKind = null;
      if (position.isLong) {
        if (bar.low <= position.sl) { exitPx = position.sl; exitKind = '止损'; }
        else if (bar.high >= position.tp) { exitPx = position.tp; exitKind = '止盈'; }
      } else {
        if (bar.high >= position.sl) { exitPx = position.sl; exitKind = '止损'; }
        else if (bar.low <= position.tp) { exitPx = position.tp; exitKind = '止盈'; }
      }
      if (exitPx != null) {
        const raw = (exitPx - position.entry) / position.entry * 100 * (position.isLong ? 1 : -1);
        trades.push({
          ...position.meta, ts: position.ts, exitTs: bar.ts, exitPx, exitKind,
          pnlPct: raw - 2 * opts.fee,
        });
        position = null;
      }
    }

    // 2) 每根都求信号（统计「信号数」）；只有空仓才据此开新仓。
    const window = asc.slice(Math.max(0, i - 299), i + 1).reverse(); // 最新在前，窗口 ≤300
    let r;
    try {
      r = evaluateWithCandles(cfg, inst, window, { spec, equity: opts.equity });
    } catch (e) {
      r = { skip: `引擎异常：${e.message}` };
    }
    if (!r || !r.signal) continue;
    const sig = r.signal;
    const adxVal = adxOfSignal(sig, asc.slice(Math.max(0, i - 299), i + 1));
    const meta = {
      strategyId, tier, adx: adxVal, adxBucket: adxBucket(adxVal),
      votes: voteBucket(sig.reason), side: sig.side, reason: sig.reason,
    };
    signals.push({ ...meta, ts: bar.ts, entry: sig.refPrice });

    if (!position && Number.isFinite(sig.refPrice)
        && Number.isFinite(sig.slTriggerPx) && Number.isFinite(sig.tpTriggerPx)) {
      position = {
        entry: sig.refPrice, sl: sig.slTriggerPx, tp: sig.tpTriggerPx,
        isLong: sig.side === 'buy', ts: bar.ts, meta,
      };
    }
  }

  // 回测结束时仍持仓：按最后一根收盘价强制平仓（标记「未平仓→收盘估值」）。
  if (position && asc.length) {
    const lastBar = asc[asc.length - 1];
    const raw = (lastBar.close - position.entry) / position.entry * 100 * (position.isLong ? 1 : -1);
    trades.push({
      ...position.meta, ts: position.ts, exitTs: lastBar.ts,
      exitPx: lastBar.close, exitKind: '期末估值',
      pnlPct: raw - 2 * opts.fee,
    });
  }
  return { signals, trades };
}

// ---------------------------------------------------------------------------
// 六、统计聚合与中文表格输出
// ---------------------------------------------------------------------------
function newBucket() {
  return { signals: 0, trades: [] };
}

function collect(groups, key, signalList, tradeList) {
  if (!groups.has(key)) groups.set(key, newBucket());
  const b = groups.get(key);
  b.signals += signalList.length;
  for (const t of tradeList) b.trades.push(t);
}

// 每组指标：信号数 / 成交数 / 胜率 / 平均盈亏% / 总收益% / 最大回撤% / 期望值%
function summarize(b) {
  const ts = b.trades.slice().sort((x, y) => x.ts - y.ts);
  const wins = ts.filter((t) => t.pnlPct > 0);
  const losses = ts.filter((t) => t.pnlPct <= 0);
  const sum = ts.reduce((s, t) => s + t.pnlPct, 0);
  const avgWin = wins.length ? wins.reduce((s, t) => s + t.pnlPct, 0) / wins.length : 0;
  const avgLoss = losses.length ? losses.reduce((s, t) => s + t.pnlPct, 0) / losses.length : 0;
  // 单利权益曲线：起始 100，回撤按峰值计算
  let equity = 100, peak = 100, maxDD = 0;
  for (const t of ts) {
    equity += t.pnlPct;
    if (equity > peak) peak = equity;
    if (peak > 0) maxDD = Math.max(maxDD, (peak - equity) / peak * 100);
  }
  return {
    signals: b.signals,
    filled: ts.length,
    winRate: ts.length ? wins.length / ts.length * 100 : 0,
    avgPnl: ts.length ? sum / ts.length : 0,
    total: sum,
    maxDD,
    // 期望值 = 胜率×平均盈利 + 败率×平均亏损（亏损为负），等价于每笔平均盈亏
    expected: ts.length ? (wins.length / ts.length) * avgWin + (losses.length / ts.length) * avgLoss : 0,
  };
}

function dispWidth(s) {
  return Array.from(String(s)).reduce((w, ch) => w + (/[\u4e00-\u9fa5\u3000-\u303f]/.test(ch) ? 2 : 1), 0);
}
function pad(s, w) {
  const s2 = String(s);
  return s2 + ' '.repeat(Math.max(0, w - dispWidth(s2)));
}
function printTable(title, headers, rows) {
  console.log(`\n${title}`);
  const widths = headers.map((h, i) => Math.max(dispWidth(h), ...rows.map((r) => dispWidth(r[i]))));
  const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join('  ');
  console.log(line(headers));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const r of rows) console.log(line(r));
  if (!rows.length) console.log('（无数据）');
}
const pct = (v) => `${v >= 0 ? '' : ''}${v.toFixed(2)}%`;

function report(label, groups, order) {
  const keys = order ? order.filter((k) => groups.has(k)) : [...groups.keys()];
  const rows = keys.map((k) => {
    const s = summarize(groups.get(k));
    return [k, s.signals, s.filled, pct(s.winRate), pct(s.avgPnl),
      pct(s.total), pct(s.maxDD), pct(s.expected)];
  });
  printTable(label,
    ['分组', '信号数', '成交数', '胜率', '平均盈亏%', '总收益%', '最大回撤%', '期望值%'], rows);
}

// ---------------------------------------------------------------------------
// 七、主流程
// ---------------------------------------------------------------------------
function main() {
  const args = parseArgs(process.argv.slice(2));
  const newestFirst = args.candles ? loadCandles(args.candles)
    : syntheticCandles(args.synthetic, args.count, args.seed, args.bar);
  if (newestFirst.length < 60) {
    throw new Error(`K 线不足 60 根（当前 ${newestFirst.length} 根），无法回测`);
  }

  const tier = normalizeTierId(args.tier);
  if (!TIERS.some((t) => t.id === tier)) throw new Error(`未知档位：${args.tier}`);
  const strategyIds = args.strategy ? [args.strategy]
    : STRATEGIES.map((s) => s.id);
  for (const sid of strategyIds) {
    if (!STRATEGIES.some((s) => s.id === sid)) throw new Error(`未知策略：${sid}`);
  }

  console.log('=== OKX自动交易 · 离线回测基座 ===');
  console.log(`数据源：${args.candles ? args.candles : `合成行情 ${args.synthetic}`}`
    + `　K线 ${newestFirst.length} 根　周期 ${args.bar}　标的 ${args.symbol}`);
  console.log(`策略 ${strategyIds.length} 个　档位 ${tier}　权益 ${args.equity} USDT　单边费 ${args.fee}%`);
  console.log('口径：信号→后续K线 high/low 判 SL/TP（止损优先）；持仓中不开新仓；盈亏已扣双边手续费。');

  const byStrategy = new Map();
  const byAdx = new Map();
  const byVotes = new Map();
  let allSignals = 0, allTrades = 0;

  for (const sid of strategyIds) {
    const { signals, trades } = backtestOne(sid, tier, newestFirst, args);
    allSignals += signals.length;
    allTrades += trades.length;
    // 策略分组：该策略的全部信号与成交
    collect(byStrategy, sid, signals, trades);
    // ADX 分组 / 投票分组：跨策略按每笔交易归属聚合；
    // 信号数按信号自身的分组计入（与成交分组可能不同，如持仓中被抑制的信号）。
    const sigAdx = new Map(), sigVotes = new Map();
    for (const s of signals) {
      sigAdx.set(s.adxBucket, (sigAdx.get(s.adxBucket) || 0) + 1);
      sigVotes.set(s.votes, (sigVotes.get(s.votes) || 0) + 1);
    }
    const trdAdx = new Map(), trdVotes = new Map();
    for (const t of trades) {
      const a = adxBucket(t.adx), v = t.votes;
      trdAdx.set(a, (trdAdx.get(a) || []).concat(t));
      trdVotes.set(v, (trdVotes.get(v) || []).concat(t));
    }
    for (const [k, n] of sigAdx) {
      if (!byAdx.has(k)) byAdx.set(k, newBucket());
      byAdx.get(k).signals += n;
    }
    for (const [k, list] of trdAdx) {
      if (!byAdx.has(k)) byAdx.set(k, newBucket());
      byAdx.get(k).trades.push(...list);
    }
    for (const [k, n] of sigVotes) {
      if (!byVotes.has(k)) byVotes.set(k, newBucket());
      byVotes.get(k).signals += n;
    }
    for (const [k, list] of trdVotes) {
      if (!byVotes.has(k)) byVotes.set(k, newBucket());
      byVotes.get(k).trades.push(...list);
    }
  }

  report('【按策略】', byStrategy, strategyIds);
  report('【按 ADX 桶】', byAdx, [...ADX_BUCKETS, '未知'].filter((k) => byAdx.has(k)));
  report('【按投票数】', byVotes, [...byVotes.keys()].sort((a, b) => {
    const na = parseInt(a, 10), nb = parseInt(b, 10);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a).localeCompare(String(b));
  }));

  const overall = summarize({
    signals: allSignals,
    trades: [...byStrategy.values()].flatMap((b) => b.trades),
  });
  console.log('\n【总体汇总】');
  console.log(`信号总数 ${overall.signals}　成交笔数 ${overall.filled}　胜率 ${pct(overall.winRate)}`
    + `　平均盈亏 ${pct(overall.avgPnl)}　总收益 ${pct(overall.total)}`
    + `　最大回撤 ${pct(overall.maxDD)}　期望值 ${pct(overall.expected)}`);
  console.log('注：总收益/最大回撤为单利口径，仅用于策略间相对比较，不代表真实账户收益。');
  console.log('=== 回测完成 ===');
}

try {
  main();
} catch (e) {
  console.error(`[backtest] 运行失败：${e.message}`);
  process.exitCode = 1;
}
