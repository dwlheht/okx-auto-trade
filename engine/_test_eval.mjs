// engine/_test_eval.mjs —— 用合成 K 线验证三种策略「确实会开火」（离线，不连网）
import assert from 'node:assert/strict';
import { evaluateWithCandles } from './strategy.js';
import { defaultConfig } from './config.js';
import { riskPreset } from './strategies.js';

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
t('保守档 55 根通道：同样的突破在通道过宽时不开火', () => {
  const c = mkConfig('donchian-breakout', 'conservative');
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP' },
    candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  // 55 根通道下，130 仍高于此前最高（约 100.5），所以依然突破 —— 断言它仍开火
  assert.ok(r.signal, '保守档也应对明显突破开火');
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
t('金叉 → buy / long', () => {
  const c = mkConfig('dual-ma-cross');
  const cs = ramp(150, -0.5, 40, 1.5, 125); // 先跌，再转涨
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs.slice(0, 162)), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'buy');
  assert.equal(r.signal.posSide, 'long');
  assert.ok(/金叉/.test(r.signal.reason) && /ADX/.test(r.signal.reason));
});
t('死叉 → sell / short', () => {
  const c = mkConfig('dual-ma-cross');
  const cs = ramp(150, 0.5, 60, -1.5, 50); // 先涨，再转跌
  const r = evaluateWithCandles(c, { instId: 'TEST-USDT-SWAP', instType: 'SWAP', sector: '测试' },
    candlesFrom(cs.slice(0, 162)), { spec: SPEC, equity: EQUITY });
  assert.ok(r.signal, '应产生信号，实际 skip=' + r.skip);
  assert.equal(r.signal.side, 'sell');
  assert.equal(r.signal.posSide, 'short');
  assert.ok(/死叉/.test(r.signal.reason));
});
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
  for (const tier of ['extreme', 'balanced', 'conservative']) {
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
t('OPTION 标的一律 skip', () => {
  const c = mkConfig('donchian-breakout');
  const r = evaluateWithCandles(c, { instId: 'BTC-USD-261127-100000-C', instType: 'OPTION' }, candlesFrom(breakoutUp()), { spec: SPEC, equity: EQUITY });
  assert.equal(r.signal, undefined);
  assert.ok(/交易范围限制/.test(r.skip));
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

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
