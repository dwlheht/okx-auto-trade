// engine/_test_regime.mjs
// 离线单测：行情状态诊断 + 策略适配度（engine/regime.js）。
// 只依赖 math.js / strategies.js，不连网、不读配置。
import {
  ADX_TREND, ADX_RANGE, STRATEGY_REGIME, REGIME_TO_FAMILY,
  regimeOf, strategyFit, regimeSummary,
} from './regime.js';
import { strategyIds } from './strategies.js';

let passed = 0;
let failed = 0;
const fails = [];
function ok(cond, label) {
  if (cond) { passed += 1; }
  else { failed += 1; fails.push(label); }
}
function eq(a, b, label) { ok(a === b, `${label}（期望 ${JSON.stringify(b)}，实得 ${JSON.stringify(a)}）`); }
function group(name) { console.log(`\n[${name}]`); }

// ---- 造 K 线工具 -----------------------------------------------------------
// 单边上涨：ADX 会走高 → trending
function trendUp(n = 120, start = 100, step = 0.8) {
  const rows = [];
  let o = start;
  for (let i = 0; i < n; i += 1) {
    const c = o + step;
    rows.push({ ts: i, open: o, high: c + 0.3, low: o - 0.3, close: c, vol: 100, confirmed: true });
    o = c;
  }
  return rows;
}
// 交替震荡：ADX 会被压低 → ranging
function choppy(n = 120, base = 100, amp = 0.6) {
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const c = i % 2 === 0 ? base + amp : base - amp;
    rows.push({ ts: i, open: base, high: base + amp + 0.2, low: base - amp - 0.2, close: c, vol: 100, confirmed: true });
  }
  return rows;
}

// [1] STRATEGY_REGIME 键集与策略库一致（2026-12-02 扩为四态）
group('1 策略适配表键集');
const FAMILIES = ['trend', 'range', 'squeeze', 'volatile'];
eq(Object.keys(STRATEGY_REGIME).length, strategyIds().length, '键数一致');
for (const id of strategyIds()) {
  ok(FAMILIES.includes(STRATEGY_REGIME[id]), `${id} 标注为四态之一`);
}
eq(STRATEGY_REGIME['bollinger-reversion'], 'range', '布林带=range');
eq(STRATEGY_REGIME['donchian-breakout'], 'trend', '唐奇安=trend');
eq(STRATEGY_REGIME['volatility-squeeze'], 'squeeze', '波动压缩=squeeze');
eq(STRATEGY_REGIME['volume-energy'], 'volatile', '量能=volatile');
eq(STRATEGY_REGIME['rsi-extreme'], 'range', 'RSI 反转=range');
eq(Object.keys(REGIME_TO_FAMILY).length, 4, '四态映射齐全');

// [2] regimeOf 三态
group('2 regimeOf 三态');
{
  const t = regimeOf(trendUp());
  ok(t.ok, '趋势序列可诊断');
  eq(t.regime, 'trending', '单边→trending');
  eq(t.direction, 'up', '单边→方向 up');
  ok(t.adx >= ADX_TREND, `trending 的 ADX ≥ ${ADX_TREND}`);

  const r = regimeOf(choppy());
  ok(r.ok, '震荡序列可诊断');
  eq(r.regime, 'ranging', '震荡→ranging');
  ok(r.adx <= ADX_RANGE, `ranging 的 ADX ≤ ${ADX_RANGE}`);
}

// [3] regimeOf 边界
group('3 regimeOf 边界');
{
  eq(regimeOf(null).ok, false, 'null → 不可诊断');
  eq(regimeOf([]).ok, false, '空数组 → 不可诊断');
  const short = trendUp(30);
  eq(regimeOf(short).ok, false, '不足 60 根 → 不可诊断');
  const withUnconfirmed = trendUp();
  withUnconfirmed[withUnconfirmed.length - 1].confirmed = false;
  ok(regimeOf(withUnconfirmed).ok, '丢未收盘后仍可诊断');
  const withNull = trendUp();
  withNull[10] = { ...withNull[10], close: null };
  ok(regimeOf(withNull).ok, 'close=null 行被过滤');
}

// [4] strategyFit 映射
group('4 strategyFit 映射');
{
  const trend = regimeOf(trendUp());
  const range = regimeOf(choppy());
  eq(strategyFit('donchian-breakout', trend).fit, 'good', '趋势市·唐奇安=good');
  eq(strategyFit('bollinger-reversion', trend).fit, 'poor', '趋势市·布林带=poor');
  eq(strategyFit('bollinger-reversion', range).fit, 'good', '震荡市·布林带=good');
  eq(strategyFit('macd-momentum', range).fit, 'poor', '震荡市·MACD=poor');
  eq(strategyFit('keltner-breakout', trend).fit, 'good', '趋势市·肯特纳=good');
}

// [5] 不可用诊断时全部 neutral
group('5 诊断不可用');
{
  const bad = { ok: false, reason: 'x' };
  for (const id of strategyIds()) {
    eq(strategyFit(id, bad).fit, 'neutral', `${id}·不可用→neutral`);
  }
  eq(strategyFit('donchian-breakout', null).fit, 'neutral', 'null→neutral');
  eq(strategyFit('not-a-strategy', regimeOf(trendUp())).fit, 'neutral', '未知策略→neutral');
}

// [6] regimeSummary 覆盖全部策略
group('6 regimeSummary');
{
  const s = regimeSummary(regimeOf(trendUp()));
  eq(s.length, strategyIds().length, '覆盖全部策略');
  const ids = s.map((x) => x.strategyId);
  for (const id of strategyIds()) ok(ids.includes(id), `含 ${id}`);
  // 趋势市：7 个趋势类 good；非趋势类（布林/RSI 反转/波动压缩/量能）4 个 poor
  eq(s.filter((x) => x.fit === 'good').length, 7, '趋势市 7 个 good');
  eq(s.filter((x) => x.fit === 'poor').length, 4, '趋势市 4 个 poor');
  eq(s.find((x) => x.strategyId === 'bollinger-reversion').fit, 'poor', 'poor 含布林带');
  eq(s.find((x) => x.strategyId === 'rsi-extreme').fit, 'poor', 'poor 含 RSI 反转');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed) {
  console.log('失败项：');
  for (const f of fails) console.log('  - ' + f);
  process.exit(1);
}
