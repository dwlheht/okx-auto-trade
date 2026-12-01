// engine/_test_safety.mjs — 安全内核单测（纯逻辑 + 状态文件，均离线）
import { strict as assert } from 'node:assert';
import {
  SAFETY_DEFAULTS, safetyConfigOf, emptySafetyState, classifySeverity,
  evaluateBudget, evaluateConsistency, evaluateStrategyFit, decideTick,
  readSafetyState, writeSafetyState, readTripMarker, setTripMarker, isTripped, shouldBlockResume,
} from './safety.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}
const CFG = { rejectWarn: 3, rejectTrip: 6, errorTrip: 3, exposureTolerancePct: 20 };

console.log('[1] 配置归一化');
{
  const c = safetyConfigOf({});
  ok('默认全开 + 阈值', c.enabled && c.rejectWarn === 3 && c.rejectTrip === 6 && c.errorTrip === 3 && c.exposureTolerancePct === 20, JSON.stringify(c));
  const c2 = safetyConfigOf({ engine: { safety: { enabled: false, rejectTrip: 2, errorTrip: 1 } } });
  ok('自定义生效', !c2.enabled && c2.rejectTrip === 2 && c2.errorTrip === 1, JSON.stringify(c2));
  ok('阈值下限夹 1', safetyConfigOf({ engine: { safety: { rejectWarn: -5, rejectTrip: 0, errorTrip: 0 } } }).rejectWarn === 1);
}

console.log('[2] 严重级别分类');
{
  ok('critical: 台账错误', classifySeverity({ type: 'ledger_error' }) === 'critical');
  ok('critical: 金额超限', classifySeverity({ type: 'budget_exceeded' }) === 'critical');
  ok('critical: 敞口不符', classifySeverity({ type: 'exposure_mismatch' }) === 'critical');
  ok('critical: 余额防线', classifySeverity({ type: 'order_guard_balance' }) === 'critical');
  ok('critical: safety_trip', classifySeverity({ type: 'safety_trip' }) === 'critical');
  ok('warn: 下单错误', classifySeverity({ type: 'order_error' }) === 'warn');
  ok('warn: 循环错误', classifySeverity({ type: 'trade_loop_error' }) === 'warn');
  ok('info: 正常跳过', classifySeverity({ type: 'position_skip' }) === 'info');
  ok('info: 冷却', classifySeverity({ type: 'order_guard_cooldown' }) === 'info');
  ok('未知事件默认 warn', classifySeverity({ type: 'something_new' }) === 'warn');
}

console.log('[3] 节点①金额校验 evaluateBudget');
{
  const p = { pass: true, reason: null };
  const f = (r) => ({ pass: false, reason: r });
  ok('三项全过 → 通过', evaluateBudget({ budget: p, balance: p, consistency: p }).pass === true);
  ok('缺预算 → fail-closed', evaluateBudget({ budget: null, balance: p }).pass === false);
  const r1 = evaluateBudget({ budget: p, balance: f('余额不足') });
  ok('余额不足 → 拒', r1.pass === false && r1.reason.includes('余额不足'), JSON.stringify(r1));
  const r2 = evaluateBudget({ budget: p, balance: p, consistency: f('敞口不符') });
  ok('一致性不符 → 拒', r2.pass === false && r2.reason.includes('敞口不符'));
  ok('缺 balance 对象 → fail-closed', evaluateBudget({ budget: p }).pass === false);
}

console.log('[4] 跨层一致性 evaluateConsistency');
{
  const r = evaluateConsistency({ ledgerMargin: 10, independentMargin: 9.5, tolerancePct: 20 });
  ok('偏差 5% < 20% → 通过', r.pass === true && r.diffPct === 5, JSON.stringify(r));
  const r2 = evaluateConsistency({ ledgerMargin: 10, independentMargin: 7, tolerancePct: 20 });
  ok('偏差 30% > 20% → 拒', r2.pass === false && r2.mismatch === true, JSON.stringify(r2));
  const r3 = evaluateConsistency({ ledgerMargin: null, independentMargin: 7, tolerancePct: 20 });
  ok('台账取不到 → fail-closed', r3.pass === false && r3.mismatch === true);
  ok('两者都 0 → 通过', evaluateConsistency({ ledgerMargin: 0, independentMargin: 0, tolerancePct: 20 }).pass === true);
  ok('默认容忍 20%（偏差 21% → 拒）', evaluateConsistency({ ledgerMargin: 100, independentMargin: 79, tolerancePct: SAFETY_DEFAULTS.exposureTolerancePct }).pass === false);
}

console.log('[5] 节点③策略适配 evaluateStrategyFit');
{
  ok('fit=poor → 拒', evaluateStrategyFit({ fit: 'poor', reason: '震荡市跑趋势' }).pass === false);
  ok('fit=good → 通过', evaluateStrategyFit({ fit: 'good' }).pass === true);
  ok('fit=neutral → 通过（非资金红线 fail-open）', evaluateStrategyFit({ fit: 'neutral' }).pass === true);
  ok('诊断不可用 → 通过', evaluateStrategyFit({ fit: undefined }).pass === true);
}

console.log('[6] 节点②按轮熔断 decideTick');
{
  let st = emptySafetyState();
  // 正常轮：有成交、无拒单、无错 → 全清零
  let d = decideTick(st, { placed: 1, rejected: 0, errors: 0 }, CFG);
  ok('正常轮 → none', d.action === 'none' && d.state.consecutiveRejects === 0, JSON.stringify(d));
  // 连续拒单（无成交）
  st = emptySafetyState();
  for (let i = 1; i <= 6; i++) {
    d = decideTick(st, { placed: 0, rejected: 1, errors: 0 }, CFG);
    st = d.state;
    if (i < 3) ok(`第${i}轮拒单 → 未到 warn`, d.action === 'none', JSON.stringify(d));
    if (i === 3) ok('第3轮 → warn', d.action === 'warn', JSON.stringify(d));
    if (i < 6) ok(`第${i}轮拒单 → 未 trip`, d.action !== 'trip', JSON.stringify(d));
  }
  ok('第6轮拒单 → trip', d.action === 'trip' && d.severity === 'critical', JSON.stringify(d));
  // 中间有成交会清零
  st = emptySafetyState();
  st = decideTick(st, { placed: 0, rejected: 1, errors: 0 }, CFG).state;
  st = decideTick(st, { placed: 0, rejected: 1, errors: 0 }, CFG).state;
  ok('累计2轮拒单', st.consecutiveRejects === 2);
  st = decideTick(st, { placed: 1, rejected: 0, errors: 0 }, CFG).state;
  ok('成功下单清零拒单累计', st.consecutiveRejects === 0);
  // 下单错误累计
  st = emptySafetyState();
  for (let i = 1; i <= 3; i++) {
    d = decideTick(st, { placed: 0, rejected: 0, errors: 1 }, CFG);
    st = d.state;
  }
  ok('3次下单错误 → trip', d.action === 'trip' && d.reason.includes('错误'), JSON.stringify(d));
  // critical 立即熔断
  st = emptySafetyState();
  d = decideTick(st, { placed: 0, rejected: 0, errors: 0, criticals: [{ type: 'ledger_error', reason: '台账读取失败' }] }, CFG);
  ok('critical 事件 → 立即 trip', d.action === 'trip' && d.reason.includes('台账读取失败'), JSON.stringify(d));
  ok('trip 计数递增', d.state.tripCount === 1);
  // 回归：循环异常（errors:1）在拒单已累计时不会误清拒单数
  st = emptySafetyState();
  st = decideTick(st, { placed: 0, rejected: 1, errors: 0 }, CFG).state; // rej=1
  st = decideTick(st, { placed: 0, rejected: 1, errors: 0 }, CFG).state; // rej=2
  st = decideTick(st, { placed: 0, rejected: 0, errors: 1 }, CFG).state; // 循环异常，rej 应保留
  ok('循环异常不误清已累计的拒单', st.consecutiveRejects === 2 && st.consecutiveErrors === 1, JSON.stringify(st));
}

console.log('[7] 状态文件持久化 + 熔断标记（按 profile 隔离）');
{
  const dir = mkdtempSync(join(tmpdir(), 'safety-'));
  const cfg = { engine: { programLedger: join(dir, 'program_positions-live.json') }, mode: 'live' };
  const cfg2 = { engine: { programLedger: join(dir, 'program_positions-demo.json') }, mode: 'demo' };
  ok('初始无状态', readSafetyState(cfg).consecutiveRejects === 0 && !readSafetyState(cfg).error);
  let st = readSafetyState(cfg);
  st.consecutiveRejects = 4;
  ok('写状态成功', writeSafetyState(cfg, st).ok === true);
  ok('读回状态', readSafetyState(cfg).consecutiveRejects === 4);
  ok('live/demo 状态隔离', readSafetyState(cfg2).consecutiveRejects === 0);
  ok('初始无 trip', !isTripped(cfg) && readTripMarker(cfg) === null);
  ok('写 trip 标记', setTripMarker(cfg, true, { reason: '测试熔断', kind: 'critical' }).ok === true);
  ok('isTripped=true', isTripped(cfg) === true);
  ok('trip 原因可读', readTripMarker(cfg).reason === '测试熔断');
  ok('demo 未被连带熔断', isTripped(cfg2) === false);
  const blocked = shouldBlockResume(cfg, 'trade:live');
  ok('熔断阻止恢复', blocked.blocked === true && blocked.reason.includes('测试熔断'), JSON.stringify(blocked));
  ok('未熔断不阻止', shouldBlockResume(cfg2, 'trade:demo').blocked === false);
  ok('解除 trip', setTripMarker(cfg, false).ok === true && isTripped(cfg) === false);
  rmSync(dir, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
