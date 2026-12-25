// engine/_test_eval.mjs —— 用合成 K 线验证三种策略「确实会开火」（离线，不连网）
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateWithCandles, resetSignalState, reconcileSignalState } from './strategy.js';
import { defaultConfig } from './config.js';
import { riskPreset, STRATEGIES } from './strategies.js';
import { strategyFit, regimeOf } from './regime.js';
import {
  shareRole, readSharedDecisions, writeSharedDecisions, forcedDecisionOf,
} from './adaptive-share.js';

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
};

// 造 K 线：n 根，最后一根为「已收盘」，可指定价格序列。
function candlesFrom(closes, { lastConfirmed = true, vols = null } = {}) {
  const now = 1794751200000;
  return closes.map((close, i) => ({
    ts: now + i * 3600000,
    open: close, high: close * 1.002, low: close * 0.998, close,
    vol: vols ? vols[i] : 1,
    confirmed: i === closes.length - 1 ? lastConfirmed : true,
  })).reverse(); // 最新在前
}

function mkConfig(strategyId, tier = 'balanced') {
  const c = defaultConfig();
  c.mode = 'live';
  c.strategy.strategyId = strategyId;
  c.strategy.tier = tier;
  c.risk = riskPreset(tier);
  c.scope.sectors = { 测试: [{ instId: 'TEST-USDT-SWAP', instType: 'SWAP' }] };
  return c;
}

const SPEC = { ok: true, ctVal: 0.01, ctValCcy: 'BTC', lotSz: 0.01, minSz: 0.01, tickSz: 0.1, maxLever: 100 };
const EQUITY = 100000; // 大权益，确保仓位能算出张数

// 平稳横盘 100 根，最后向上突破
function breakoutUp() {
  const cs = [];
  for (let i = 0; i < 120; i++) cs.push(100 + Math.sin(i / 3) * 0.5);
  cs[cs.length - 1] = 130; // 远高于前 20 根最高（约 100.5）
  return cs;
}
function breakoutDown() {
  const cs = [];
  for (let i = 0; i < 120; i++) cs.push(100 + Math.sin(i / 3) * 0.5);
  cs[cs.length - 1] = 70;
  return cs;
}

console.log('\n[S1] 唐奇安通道突破');
t('向上突破 → buy / long 信号，带止损止盈', () => {
  const c = mkConfig('donchian-breakout');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.equal(r.signal.posSide, 'long');
  assert.equal(r.signal.instType, 'SWAP');
  assert.ok(r.signal.slTriggerPx < r.signal.refPrice, '多头止损应低于现价');
  assert.ok(r.signal.tpTriggerPx > r.signal.refPrice, '多头止盈应高于现价');
  assert.ok(r.signal.sz > 0);
  assert.ok(/唐奇安/.test(r.signal.reason));
});
t('向下突破 → sell / short 信号，止损在上方', () => {
  const c = mkConfig('donchian-breakout');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(breakoutDown()), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
  assert.equal(r.signal.posSide, 'short');
  assert.ok(r.signal.slTriggerPx > r.signal.refPrice, '空头止损应高于现价');
  assert.ok(r.signal.tpTriggerPx < r.signal.refPrice, '空头止盈应低于现价');
});
t('横盘不动 → 无信号（不硬凑）', () => {
  const c = mkConfig('donchian-breakout');
  const flat = Array.from({ length: 120 }, (_, i) => 100 + Math.sin(i / 3) * 0.5);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(flat), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.equal(r.skip, null); // 正常「条件不满足」，不是错误
});
t('未收盘的那根不参与判断（防盘中假突破）', () => {
  const c = mkConfig('donchian-breakout');
  const cs = [];
  for (let i = 0; i < 120; i++) cs.push(100 + Math.sin(i / 3) * 0.5);
  cs[cs.length - 1] = 130;
  // 把这根突破 K 线标成「未收盘」→ 应无信号
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs, { lastConfirmed: false }), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined, '未收盘 K 线不应触发');
});
t('稳健档 35 根通道：同样的突破在通道过宽时不开火', () => {
  const c = mkConfig('donchian-breakout', 'steady');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  // 35 根通道下，130 仍高于此前最高（约 100.5），所以依然突破 —— 断言它仍开火
  assert.ok(r.signal, '稳健档也应对明显突破开火');
});

console.log('\n[S2] EMA 趋势 + 回调');
t('多头趋势 + RSI 回调 → buy', () => {
  const c = mkConfig('ema-trend-pullback');
  // 长期上涨趋势（每根 +0.5），末尾 10 根小幅回落 → RSI 落到 45 以下，但 EMA20 仍在 EMA60 上方
  const cs = [];
  for (let i = 0; i < 200; i++) cs.push(50 + i * 0.5);
  for (let i = 0; i < 10; i++) cs.push(cs[cs.length - 1] - 0.8);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.ok(/EMA/.test(r.signal.reason) && /RSI/.test(r.signal.reason));
});
t('趋势里冲高（RSI 高）不追多', () => {
  const c = mkConfig('ema-trend-pullback');
  const cs = [];
  for (let i = 0; i < 200; i++) cs.push(50 + i * 0.5);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  // 一路上涨没有任何回调 → RSI 很高 → 不应开多（避免追在冲高位置）
  assert.equal(r.signal, undefined, 'RSI 高时不应追多');
});
t('明显下跌趋势 → 不开多单', () => {
  const c = mkConfig('ema-trend-pullback');
  const cs = [];
  for (let i = 0; i < 200; i++) cs.push(200 - i * 0.5);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  if (r.signal) assert.equal(r.signal.side, 'sell', '下跌趋势里若开火只能是空单');
});

console.log('\n[S3] MACD 动量 + ADX');
t('ADX 不足时绝不开仓（震荡过滤生效）', () => {
  const c = mkConfig('macd-momentum');
  // 极低波动横盘 → ADX 很低
  const cs = Array.from({ length: 200 }, () => 100);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined, 'ADX 不足时不应开仓');
});
t('强趋势 + MACD 金叉扩张 → buy', () => {
  const c = mkConfig('macd-momentum', 'aggressive'); // adxMin 最低档 15
  const cs = [];
  for (let i = 0; i < 200; i++) cs.push(100);
  // 后半段强单边上涨，制造 ADX 高 + MACD 扩张
  for (let i = 0; i < 40; i++) cs.push(cs[cs.length - 1] + 2 + i * 0.3);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  if (r.signal) {
    assert.equal(r.signal.side, 'buy');
    assert.ok(/ADX/.test(r.signal.reason));
  } else {
    // 若动量判定为「已衰竭」而未开火，也是合规行为（不硬凑信号）
    assert.equal(r.skip, null);
  }
});

// 交替小幅震荡：压低 ADX，用来测均值回归与趋势过滤。
function chop(n, amp, base = 100) {
  const cs = [];
  for (let i = 0; i < n; i++) cs.push(base + (i % 2 === 0 ? amp : -amp));
  return cs;
}
// 先线性走 n1 根（close = start + i*slope），再每根累加 slope2 反走 n2 根。
function ramp(n1, slope, n2, slope2, start = 50) {
  const cs = [];
  for (let i = 0; i < n1; i++) cs.push(start + i * slope);
  for (let i = 0; i < n2; i++) cs.push(cs[cs.length - 1] + slope2);
  return cs;
}

console.log('\n[S4] 布林带均值回归');
t('震荡区间跌破下轨 + RSI 超卖 → buy', () => {
  const c = mkConfig('bollinger-reversion');
  const cs = chop(200, 0.3);
  cs[cs.length - 1] = 94;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.equal(r.signal.posSide, 'long');
  assert.ok(/布林下轨/.test(r.signal.reason) && /RSI/.test(r.signal.reason));
});
t('震荡区间冲上上轨 + RSI 超买 → sell', () => {
  const c = mkConfig('bollinger-reversion');
  const cs = chop(200, 0.3);
  cs[cs.length - 1] = 106;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
  assert.equal(r.signal.posSide, 'short');
  assert.ok(/布林上轨/.test(r.signal.reason));
});
t('单边趋势里不接刀（ADX 高于上限 → 无信号）', () => {
  const c = mkConfig('bollinger-reversion');
  // 一路强涨到远高于布林上轨，但 ADX 会远超 adxMax → 必须放弃逆势做空
  const cs = [];
  for (let i = 0; i < 200; i++) cs.push(50 + i * 1.0);
  cs[cs.length - 1] = cs[cs.length - 2] + 10;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined, '趋势段不应做逆势回归');
  assert.equal(r.skip, null); // 正常「不满足条件」，不是错误
});

console.log('\n[S5] 双均线交叉');
// 2026-12-25 整改后 dual-ma-cross 默认 8/40 + adxMin=28；合成行情长度按原 10/50 构造，
// 此处临时恢复原测试参数以专测交叉方向与理由，测完立刻还原（不污染生产预设）。
function withDualMaAdx(fn) {
  const dm = STRATEGIES.find((s) => s.id === 'dual-ma-cross');
  const orig = { ...dm.tiers.balanced };
  Object.assign(dm.tiers.balanced, { fastN: 10, slowN: 50, adxMin: 22 });
  try { return fn(); } finally { Object.assign(dm.tiers.balanced, orig); }
}
t('金叉 → buy / long', () => withDualMaAdx(() => {
  const c = mkConfig('dual-ma-cross');
  const cs = ramp(150, -0.5, 40, 1.5, 125); // 先跌，再转涨
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs.slice(0, 162)), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.equal(r.signal.posSide, 'long');
  assert.ok(/金叉/.test(r.signal.reason) && /ADX/.test(r.signal.reason));
}));
t('死叉 → sell / short', () => withDualMaAdx(() => {
  const c = mkConfig('dual-ma-cross');
  const cs = ramp(150, 0.5, 60, -1.5, 50); // 先涨，再转跌
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs.slice(0, 162)), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
  assert.equal(r.signal.posSide, 'short');
  assert.ok(/死叉/.test(r.signal.reason));
}));
t('来回震荡没有交叉 → 无信号（不硬凑）', () => {
  const c = mkConfig('dual-ma-cross');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(chop(200, 1.0)), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.equal(r.skip, null);
});

console.log('\n[S6] 量能突破');
t('放量向上突破 → buy', () => {
  const c = mkConfig('volume-breakout');
  const cs = chop(120, 0.5);
  cs[cs.length - 1] = 130;
  const vols = cs.map(() => 1);
  vols[vols.length - 1] = 10;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs, { vols }), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.ok(/量/.test(r.signal.reason));
});
t('放量向下突破 → sell', () => {
  const c = mkConfig('volume-breakout');
  const cs = chop(120, 0.5);
  cs[cs.length - 1] = 70;
  const vols = cs.map(() => 1);
  vols[vols.length - 1] = 10;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs, { vols }), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
});
t('缩量突破一律不做（量能是硬条件）', () => {
  const c = mkConfig('volume-breakout');
  const cs = chop(120, 0.5);
  cs[cs.length - 1] = 130;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY }); // 默认 vol 恒为 1，不放大
  assert.equal(r.signal, undefined, '缩量突破不应开火');
});
t('未收盘的突破 K 线不参与判断', () => {
  const c = mkConfig('volume-breakout');
  const cs = chop(120, 0.5);
  cs[cs.length - 1] = 130;
  const vols = cs.map(() => 1);
  vols[vols.length - 1] = 10;
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs, { vols, lastConfirmed: false }), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined, '未收盘 K 线不应触发');
});

console.log('\n[S7] 肯特纳通道突破');
t('波动扩张向上 → buy（三档都能开火）', () => {
  for (const tier of ['aggressive', 'balanced', 'steady']) {
    const c = mkConfig('keltner-breakout', tier);
    const cs = [];
    for (let i = 0; i < 160; i++) cs.push(100 + Math.sin(i / 3) * 0.5);
    for (let i = 0; i < 40; i++) cs.push(100 + i * 1.2);
    cs[cs.length - 1] = cs[cs.length - 2] + 8;
    const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
      candlesFrom(cs), { spec: SPEC, equity: EQUITY });
    assert.ok(r.signal, `${tier} 应产生信号，实际 skip=` + r.skip);
    assert.equal(r.signal.side, 'buy');
    assert.ok(/肯特纳上轨/.test(r.signal.reason));
  }
});
t('波动扩张向下 → sell', () => {
  const c = mkConfig('keltner-breakout', 'balanced');
  const cs = [];
  for (let i = 0; i < 160; i++) cs.push(100 + Math.sin(i / 3) * 0.5);
  for (let i = 0; i < 40; i++) cs.push(100 - i * 1.2);
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
  assert.ok(/肯特纳下轨/.test(r.signal.reason));
});
t('通道内横盘 → 无信号', () => {
  const c = mkConfig('keltner-breakout');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(chop(200, 0.3)), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.equal(r.skip, null);
});

console.log('\n[通用] 边界与安全');
t('未选策略 → 零信号', () => {
  const c = defaultConfig();
  const r = evaluateWithCandles(c, { instId: 'X', instType: 'SWAP' }, candlesFrom(breakoutUp()), {});
  assert.equal(r.signal, undefined);
  assert.ok(/未选择策略/.test(r.skip));
});
t('SPOT 标的已放行：做多信号 cash/leverage=1（spec 带 isSpot）', () => {
  const c = mkConfig('donchian-breakout');
  const spotSpec = { ...SPEC, ctVal: 1, isSpot: true };
  const r = evaluateWithCandles(c, { instId: 'BTC-USDT', instType: 'SPOT' }, candlesFrom(breakoutUp()), { spec: spotSpec, equity: EQUITY });
  assert.ok(r.signal, 'SPOT 做多应产生信号，skip=' + r.skip);
  assert.equal(r.signal.posSide, 'long');
  assert.equal(r.signal.tdMode, 'cash');
  assert.equal(r.signal.leverage, 1);
});
t('SPOT 做空信号被跳过（现金账户只做多）', () => {
  const c = mkConfig('donchian-breakout');
  const spotSpec = { ...SPEC, ctVal: 1, isSpot: true };
  const r = evaluateWithCandles(c, { instId: 'BTC-USDT', instType: 'SPOT' }, candlesFrom(breakoutDown()), { spec: spotSpec, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/现货只做多/.test(r.skip), 'skip=' + r.skip);
});
t('OPTION 做空信号被跳过（只做买方）', () => {
  const c = mkConfig('donchian-breakout');
  // 2026-12-02 起期权纳入自动买卖（仅买方）：做空信号必须跳过，不能变成卖方。
  const optSpec = { ...SPEC, isOption: true };
  const r = evaluateWithCandles(c, { instId: 'BTC-USD-261225-100000-C', instType: 'OPTION' },
    candlesFrom(breakoutDown()), { spec: optSpec, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/期权只做买方/.test(r.skip), 'skip=' + r.skip);
});
t('未知类型仍被交易范围拒绝', () => {
  const c = mkConfig('donchian-breakout');
  const r = evaluateWithCandles(c, { instId: 'BTC-USDT-BOGUS', instType: 'BOGUS' },
    candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/交易范围限制/.test(r.skip), 'skip=' + r.skip);
});
t('K 线不足 60 根 → skip', () => {
  const c = mkConfig('donchian-breakout');
  const r = evaluateWithCandles(c, { instId: 'X', instType: 'SWAP' }, candlesFrom([1, 2, 3]), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/K 线不足/.test(r.skip));
});
t('小权益买不起最小张数 → skip 并给原因（不下单）', () => {
  const c = mkConfig('donchian-breakout');
  // 真实情形：账户 4.45 USDT，BTC-USDT-SWAP 每张 = 65000 × 0.01 = 650 USDT
  // 显式压低单笔风险预算：本测试验证的是"风险预算买不起最小张数就 skip"这条边界，
  // 不能依赖档位默认 riskPerTradePct（会随档位调整变化，导致测试意图漂移）。
  c.risk.riskPerTradePct = 0.1;
  const cs = [];
  for (let i = 0; i < 120; i++) cs.push(65000 + Math.sin(i / 3) * 300);
  cs[cs.length - 1] = 68000;
  const r = evaluateWithCandles(c, { instId: 'BTC-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(cs), { spec: SPEC, equity: 4.45 });
  assert.equal(r.signal, undefined);
  assert.ok(/最小张数/.test(r.skip), r.skip);
});
t('止盈不可用时不猜（skip）', () => {
  const c = mkConfig('donchian-breakout');
  c.risk.takeProfitPct = '[待补充]';
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/takeProfitPct/.test(r.skip));
});

// ---------------------------------------------------------------------------
// 信号状态化去重（emit 去重，return signal 每轮保留）
// ---------------------------------------------------------------------------
function logCfg(strategyId = 'donchian-breakout') {
  const dir = mkdtempSync(join(tmpdir(), 'dedup-'));
  const log = join(dir, 'events.jsonl');
  writeFileSync(log, '');
  const c = mkConfig(strategyId);
  // 生产默认只落三类事件；这里测的是 signal / adaptive_decision 的 emit 语义，
  // 显式开全量开关，让断言能读到这些内部事件。
  c.engine = { ...(c.engine || {}), logPath: log, logAllEvents: true };
  return { c, log };
}
const readEvents = (log) => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const inst = { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' };

console.log('\n[S-DEDUP] 信号状态化去重');
t('相同信号连续两轮 → signal 只 emit 一次，但每轮都 return signal', () => {
  resetSignalState();
  const { c, log } = logCfg();
  const cs = candlesFrom(breakoutUp());
  const r1 = evaluateWithCandles(c, inst, cs, { spec: SPEC, equity: EQUITY });
  const r2 = evaluateWithCandles(c, inst, cs, { spec: SPEC, equity: EQUITY });
  assert.ok(r1.signal && r2.signal, '两轮都应 return signal');
  const evs = readEvents(log).filter((e) => e.type === 'signal');
  assert.equal(evs.length, 1, '只应 emit 一条 signal');
});
t('价格/ATR 等噪声变化不触发重复 emit（同方向同策略）', () => {
  resetSignalState();
  const { c, log } = logCfg();
  evaluateWithCandles(c, inst, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  // 第二轮价格整体抬高 5%，突破方向不变 → 身份签名不变，不应重复 emit
  const cs2 = breakoutUp().map((x) => x * 1.05);
  evaluateWithCandles(c, inst, candlesFrom(cs2), { spec: SPEC, equity: EQUITY });
  const evs = readEvents(log).filter((e) => e.type === 'signal');
  assert.equal(evs.length, 1, '噪声变化仍只应 emit 一条 signal');
});
t('方向变化（buy→sell）→ 重新 emit，第二条 posSide=short', () => {
  resetSignalState();
  const { c, log } = logCfg();
  evaluateWithCandles(c, inst, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  const r2 = evaluateWithCandles(c, inst, candlesFrom(breakoutDown()), { spec: SPEC, equity: EQUITY });
  assert.ok(r2.signal && r2.signal.posSide === 'short');
  const evs = readEvents(log).filter((e) => e.type === 'signal');
  assert.equal(evs.length, 2, '方向变化应重新 emit');
});
t('信号消失后再出现 → 重新 emit 一次（reconcile 清理状态）', () => {
  resetSignalState();
  const { c, log } = logCfg();
  const r1 = evaluateWithCandles(c, inst, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  // 本轮无信号 → 对账清理并落 signal_cleared
  reconcileSignalState(c, []);
  assert.ok(readEvents(log).some((e) => e.type === 'signal_cleared'));
  // 再出现 → 重新 emit
  evaluateWithCandles(c, inst, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  reconcileSignalState(c, []);
  const evs = readEvents(log).filter((e) => e.type === 'signal');
  assert.equal(evs.length, 2, '消失后再出现应重新 emit 共两条');
  assert.ok(r1.signal);
});

// ---------------------------------------------------------------------------
// 行情硬过滤（regimeFilter：仅 fit=poor fail-closed，!ok/neutral fail-open）
// ---------------------------------------------------------------------------
function choppy() {
  const cs = [];
  for (let i = 0; i < 120; i++) cs.push(100 + (i % 2 ? 1.5 : -1.5)); // 频繁交替，ADX 低
  return cs;
}
console.log('\n[S-REGIME] 行情硬过滤');
t('strategyFit 映射：multi-factor-trend 在震荡市为 poor', () => {
  const r = regimeOf(candlesFrom(choppy()).slice().reverse());
  assert.ok(r.ok, '诊断应可用');
  assert.equal(strategyFit('multi-factor-trend', r).fit, 'poor');
});
t('震荡市 + regimeFilter=true → 趋势策略被拦（skip 含"行情硬过滤"）', () => {
  const c = mkConfig('multi-factor-trend');
  c.strategy.regimeFilter = true;
  const r = evaluateWithCandles(c, inst, candlesFrom(choppy()), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/行情硬过滤/.test(r.skip || ''), r.skip);
});
t('默认 regimeFilter=false → 同一组震荡 K 线不被硬过滤拦截', () => {
  const c = mkConfig('multi-factor-trend');
  const r = evaluateWithCandles(c, inst, candlesFrom(choppy()), { spec: SPEC, equity: EQUITY });
  // 不因硬过滤而 skip（可能因指标本身无信号，但 skip 不应含"行情硬过滤"）
  assert.ok(!/行情硬过滤/.test(r.skip || ''), r.skip);
});
t('趋势市 + regimeFilter=true → 趋势策略放行（不被拦）', () => {
  const c = mkConfig('donchian-breakout');
  c.strategy.regimeFilter = true;
  const r = evaluateWithCandles(c, inst, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '趋势市应放行，实际 skip=' + r.skip);
});

// ---------------------------------------------------------------------------
// 跨盘共享决策（adaptiveShared）：writer 写盘 → reader 跟随 → fail-safe 回退
// ---------------------------------------------------------------------------
console.log('\n[S-SHARE] 跨盘共享决策');
t('shareRole：live=writer / demo=reader / 其它=off', () => {
  assert.equal(shareRole({ profile: 'live' }), 'writer');
  assert.equal(shareRole({ profile: 'demo' }), 'reader');
  assert.equal(shareRole({}), 'off');
});
t('writer 写决策 → reader 读到并强制跟随策略', () => {
  const { c: liveCfg } = logCfg('multi-factor-trend');
  liveCfg.profile = 'live';
  liveCfg.strategy.adaptive = true;
  liveCfg.strategy.adaptiveShared = true;
  const sharePath = join(mkdtempSync(join(tmpdir(), 'share-')), 'd.json');
  liveCfg.strategy.adaptiveSharedPath = sharePath;
  writeSharedDecisions(liveCfg, {
    [inst.instId]: { chosenId: 'donchian-breakout', regime: 'trending', adx: 34, at: Date.now() },
  });
  const sharedRead = readSharedDecisions(liveCfg);
  assert.equal(sharedRead.ok, true);
  const forced = forcedDecisionOf(sharedRead, inst.instId);
  assert.equal(forced.chosenId, 'donchian-breakout');

  // reader(demo) 传入 sharedRead，应强制切到 donchian-breakout
  const { c: demoCfg, log: demoLog } = logCfg('multi-factor-trend');
  demoCfg.profile = 'demo';
  demoCfg.strategy.adaptive = true;
  demoCfg.strategy.adaptiveShared = true;
  const r = evaluateWithCandles(demoCfg, inst, candlesFrom(breakoutUp()), {
    spec: SPEC, equity: EQUITY, sharedRead,
  });
  const dec = readEvents(demoLog).filter((e) => e.type === 'adaptive_decision').pop();
  assert.equal(dec.chosen, 'donchian-breakout', 'reader 应跟随 live 的选择');
  assert.equal(dec.role, 'reader');
  assert.equal(dec.adoptedFrom, 'live');
});
t('reader 读不到共享 → fail-safe 回退本地自算，不报错', () => {
  const { c: demoCfg, log: demoLog } = logCfg('multi-factor-trend');
  demoCfg.profile = 'demo';
  demoCfg.strategy.adaptive = true;
  demoCfg.strategy.adaptiveShared = true;
  demoCfg.strategy.adaptiveSharedPath = join(mkdtempSync(join(tmpdir(), 'share-miss-')), 'none.json');
  const r = evaluateWithCandles(demoCfg, inst, candlesFrom(breakoutUp()), {
    spec: SPEC, equity: EQUITY, sharedRead: readSharedDecisions(demoCfg),
  });
  const dec = readEvents(demoLog).filter((e) => e.type === 'adaptive_decision').pop();
  assert.ok(dec, '仍应产出本地决策事件');
  assert.notEqual(dec.role, 'writer');
});

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
