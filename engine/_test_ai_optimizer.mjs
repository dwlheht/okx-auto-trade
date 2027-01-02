// engine/_test_ai_optimizer.mjs — AI 放行后单笔收紧优化制度回归
import { strict as assert } from 'node:assert';
import { optimizerOf, parseAiDecision, shouldOptimize, validateAdjust, applyAdjust } from './ai-optimizer.js';
import { parseAiVerdict } from './ai.js';
import { LOGGABLE_EVENTS } from './events.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const base = { partialTakePct: 5.0, partialTakeFrac: 0.70, partialTakePct2: 7.0, takeProfitPct: 8.2 };

// [1] 默认关闭、影子模式配置读取
{
  const o = optimizerOf({ ai: {} });
  ok('默认关闭', o.enabled === false && o.shadow === false && o.minPassConfidence === 0.75);
  const o2 = optimizerOf({ ai: { optimizer: { enabled: true, shadow: true, minPassConfidence: 0.6, budgetUsagePct: 40 } } });
  ok('配置读取', o2.enabled && o2.shadow && o2.minPassConfidence === 0.6 && o2.budgetUsagePct === 40);
}

// [2] 解析 pass + adjust / 旧格式兼容
{
  const d = parseAiDecision('```json\n{"action":"pass","confidence":0.62,"reason":"谨慎","adjust":{"sizeScale":0.7,"partialFrac":0.85}}\n```');
  ok('解析含 adjust 的 pass', d.action === 'pass' && d.confidence === 0.62 && d.adjust.sizeScale === 0.7);
  const v = parseAiVerdict('{"action":"veto","confidence":0.9,"reason":"趋势矛盾"}');
  ok('旧 parseAiVerdict 仍兼容', v.action === 'veto' && v.confidence === 0.9 && v.adjust === undefined);
  assert.throws(() => parseAiDecision('{"action":"place_order"}'), /action/);
  ok('非法 action 拒绝', true);
}

// [3] 触发条件
{
  const o = { ...optimizerOf({}), enabled: true, minPassConfidence: 0.75, budgetUsagePct: 50 };
  ok('低置信度触发', shouldOptimize({ confidence: 0.6 }, o).trigger);
  ok('预算占用高触发', shouldOptimize({ confidence: 0.9, budgetUsd: 1000, programMarginUsd: 600 }, o).trigger);
  ok('对冲态触发', shouldOptimize({ confidence: 0.9, hedged: true }, o).trigger);
  ok('中性边缘触发', shouldOptimize({ confidence: 0.9, regime: 'neutral_edge' }, o).trigger);
  ok('无触发条件不抖动', !shouldOptimize({ confidence: 0.9, budgetUsd: 1000, programMarginUsd: 100 }, o).trigger);
  ok('关闭不触发', !shouldOptimize({ confidence: 0.1 }, optimizerOf({})).trigger);
}

// [4] 只收紧白名单校验
{
  const good = validateAdjust({ sizeScale: 0.7, partialFrac: 0.85, partialPct: 4.5, partialPct2: 6.0 }, base);
  ok('合法收紧全部通过', good.ok && good.adjust.sizeScale === 0.7 && good.adjust.partialFrac === 0.85 && good.adjust.partialPct === 4.5);
  const loose = validateAdjust({ sizeScale: 1.5 }, base);
  ok('放大仓位拒绝', !loose.ok);
  const lowerFrac = validateAdjust({ partialFrac: 0.5 }, base);
  ok('下调落袋比例拒绝', !lowerFrac.ok);
  const raisePct = validateAdjust({ partialPct: 6.0 }, base);
  ok('上调止盈阈值拒绝', !raisePct.ok);
  const field = validateAdjust({ leverage: 30 }, base);
  ok('非白名单字段拒绝', !field.ok && field.rejected.some((r) => r.field === 'leverage'));
  const order = validateAdjust({ partialPct: 6.8, partialPct2: 6.5 }, base);
  ok('pct1>=pct2 拒绝', !order.ok);
  const aboveTp = validateAdjust({ partialPct2: 9.0 }, base);
  ok('pct2>=takeProfitPct 拒绝', !aboveTp.ok);
  const mixed = validateAdjust({ sizeScale: 0.7, sizeScaleX: 2 }, base);
  ok('含越界字段整份丢弃', !mixed.ok && mixed.adjust === null);
}

// [5] 应用只作用于本单运行时参数；影子模式不改单
{
  const sig = { instId: 'BTC-USDT-SWAP', sz: 10, margin: 50, notional: 50000 };
  const opt = { ...optimizerOf({}), enabled: true, shadow: false };
  const r = applyAdjust(sig, { sizeScale: 0.7, partialFrac: 0.85 }, opt);
  ok('实际模式缩减本单张数', r.applied && r.signal.sz === 7 && r.signal.partialFrac === 0.85);
  ok('原信号对象未被改动', sig.sz === 10);
  const shadow = applyAdjust(sig, { sizeScale: 0.7 }, { ...opt, shadow: true });
  ok('影子模式不改单', !shadow.applied && shadow.signal.sz === 10);
}

ok('事件白名单含 ai_adjust / ai_adjust_rejected', LOGGABLE_EVENTS.has('ai_adjust') && LOGGABLE_EVENTS.has('ai_adjust_rejected'));

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
