// engine/safety.js — 运行期安全内核（2026-12-01「系统性防御」需求）
//
// 背景：历史严重事故高度收敛为两类根因——
//   (A) 单一数据源失真 + fail-open（重复开仓 7 倍、台账误清、幽灵敞口）；
//   (B) 异常只被单点记录、不升级、不联动（连续拒单/错误仍继续跑、熔断只是静态配置）。
// 现有防线（budget/reconcile/order-guard/strategyFit）分散在各模块，缺少一个
// 统一的「跨轮次、跨节点」安全内核做：异常累计 → 分级熔断 → 持久化标记 → 面板不误恢复。
//
// 本模块设计：
//   1. 纯函数判定（easily testable）：classifySeverity / evaluateBudget / evaluateConsistency /
//      evaluateStrategyFit / decideCircuit。
//   2. 状态持久化（原子写，按 profile 隔离）：每轮 tradeOnce 结束写入安全状态；
//      熔断触发时写「trip 标记文件」，面板启动读到未解除的标记 → 不恢复该盘循环。
//   3. fail-closed：任何取不到/算不出的校验一律判为不安全，宁可拒单/停机。
//
// 本模块不下单、不改台账、不碰交易所：只做判定与状态记录，调用方(trader/面板)执行动作。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// ---------- 阈值（可被 config.engine.safety 覆盖） ----------
export const SAFETY_DEFAULTS = {
  enabled: true,
  // 连续拒单达到此数 → warn 升级
  rejectWarn: 3,
  // 连续拒单/严重异常达到此数 → 熔断停循环
  rejectTrip: 6,
  // 连续下单错误达到此数 → 熔断
  errorTrip: 3,
  // 台账与实盘敞口偏差超过此比例 → 严重异常（fail-closed 拒单 + 累计）
  exposureTolerancePct: 20,
  // 熔断后需人工解除：标记文件路径由 profile 派生
  cooldownMs: 0, // 保留字段：熔断是持久的，不按时间自动解除
};

export function safetyConfigOf(config) {
  const s = config?.engine?.safety || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: s.enabled !== false,
    rejectWarn: Math.max(1, num(s.rejectWarn, SAFETY_DEFAULTS.rejectWarn)),
    rejectTrip: Math.max(1, num(s.rejectTrip, SAFETY_DEFAULTS.rejectTrip)),
    errorTrip: Math.max(1, num(s.errorTrip, SAFETY_DEFAULTS.errorTrip)),
    exposureTolerancePct: Math.max(0, num(s.exposureTolerancePct, SAFETY_DEFAULTS.exposureTolerancePct)),
  };
}

// ---------- 状态文件（按 profile 隔离，从台账路径派生） ----------
// program_positions-live.json → safety-state-live.json / safety-trip-live.json
function safetyPaths(config) {
  const ledger = String(config?.engine?.programLedger || './data/program_positions.json');
  const m = ledger.match(/^(.*[/\\])?program_positions(-[^.]+)?\.json$/);
  const dir = m?.[1] || './data/';
  const suffix = m?.[2] || '';
  return {
    state: resolve(`${dir}safety-state${suffix}.json`),
    trip: resolve(`${dir}safety-trip${suffix}.json`),
  };
}

function atomicWrite(path, obj) {
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    renameSync(tmp, path);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

// 空安全状态
export function emptySafetyState() {
  return {
    consecutiveRejects: 0,
    consecutiveErrors: 0,
    lastTrip: null,       // { ts, reason, kind }
    tripCount: 0,
    lastWarnAt: null,
    updatedAt: null,
  };
}

export function readSafetyState(config) {
  const p = safetyPaths(config).state;
  try {
    if (!existsSync(p)) return { ...emptySafetyState(), error: null };
    const d = JSON.parse(readFileSync(p, 'utf8'));
    return { ...emptySafetyState(), ...(d && typeof d === 'object' ? d : {}), error: null };
  } catch (e) {
    // 状态文件坏 → fail-closed：当作有历史严重状态，不清零
    return { ...emptySafetyState(), error: `安全状态读取失败: ${e.message}`, readFailed: true };
  }
}

export function writeSafetyState(config, state) {
  const s = { ...state, updatedAt: new Date().toISOString(), error: undefined, readFailed: undefined };
  return atomicWrite(safetyPaths(config).state, s);
}

// 熔断标记文件（面板据此拒绝自动恢复）。返回当前 trip 标记或 null。
export function readTripMarker(config) {
  const p = safetyPaths(config).trip;
  try {
    if (!existsSync(p)) return null;
    const d = JSON.parse(readFileSync(p, 'utf8'));
    return d && typeof d === 'object' ? d : { raw: String(d) };
  } catch (e) {
    // 标记文件损坏 → 当作已熔断（fail-closed：宁可不恢复）
    return { ts: null, reason: `熔断标记损坏，fail-closed 禁止恢复: ${e.message}`, kind: 'corrupt' };
  }
}

// 写熔断标记（原子）；tripped=false 时删除标记（人工解除）。
export function setTripMarker(config, tripped, info = {}) {
  const p = safetyPaths(config).trip;
  if (!tripped) {
    try { if (existsSync(p)) unlinkSync(p); return { ok: true, removed: true }; }
    catch (e) { return { ok: false, error: e.message }; }
  }
  return atomicWrite(p, {
    ts: new Date().toISOString(),
    reason: info.reason || '运行期安全熔断',
    kind: info.kind || 'circuit',
    profile: config?.mode || config?.profile || null,
  });
}

// 供面板调用：该 profile 是否被熔断标记锁住（锁住则 startLoop autoResume 必须跳过）。
export function isTripped(config) {
  return readTripMarker(config) != null;
}

// ---------- 纯判定函数 ----------

// 严重级别：info < warn < critical。critical 触发熔断。
export function classifySeverity(event) {
  const type = String(event?.type || '');
  if (type === 'trip' || type === 'safety_trip') return 'critical';
  // 资金/台账类异常一律 critical（AGENTS.md 3.1）
  if (/ledger_error|cooldown_write_error|budget_exceeded|exposure_mismatch|order_guard_balance/.test(type)) return 'critical';
  if (/order_error|trade_loop_error|auth|leverage_error|order_guard_activity/.test(type)) return 'warn';
  if (/order_guard_cooldown|regime_filtered|position_skip/.test(type)) return 'info';
  return 'warn';
}

// 节点①下单总金额：预算闸结果 + 账户可用 + 跨层一致性，取最严。
// budget/balance/consistency 各为 { pass, reason }（或 null 表示未提供→fail-closed）。
export function evaluateBudget({ budget, balance, consistency }) {
  const checks = [budget, balance, consistency].filter(Boolean);
  if (!budget || !balance) {
    return { pass: false, reason: '金额校验缺预算或账户可用结果 → fail-closed 拒单', missing: true };
  }
  const failed = checks.filter((c) => c.pass === false);
  if (failed.length) {
    return { pass: false, reason: failed.map((c) => c.reason).join('；'), failed };
  }
  return { pass: true, reason: null };
}

// 跨层一致性：台账占用 vs 独立成交敞口，偏差超容忍比例 → 不一致（fail-closed）。
// ledgerMargin/independentMargin 为数值；取不到（非数值）→ 不一致。
export function evaluateConsistency({ ledgerMargin, independentMargin, tolerancePct }) {
  const a = Number(ledgerMargin);
  const b = Number(independentMargin);
  const tol = Math.max(0, Number(tolerancePct) || 0);
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    return { pass: false, reason: '台账敞口或独立敞口取不到 → 无法交叉校验，fail-closed', mismatch: true };
  }
  const base = Math.max(a, b, 1e-8);
  const diffPct = Math.abs(a - b) / base * 100;
  if (diffPct > tol) {
    return {
      pass: false,
      reason: `台账敞口 ${a.toFixed(2)} 与成交独立敞口 ${b.toFixed(2)} 偏差 ${diffPct.toFixed(1)}% > ${tol}% → 数据可能失真，fail-closed`,
      mismatch: true, diffPct,
    };
  }
  return { pass: true, reason: null, diffPct };
}

// 独立成交敞口的「可信度」判定（2026-12-01 误熔断修复）：
// fills 是滚动窗口，老仓的开仓成交会被挤出 → 独立敞口只能看到部分台账仓。
// 此时「台账 10.24 / 独立 3.74」的偏差是数据不全的假象，不是两份完整数据矛盾。
// 只有两种情况的偏差才可判 critical：
//   (a) full  —— 独立敞口覆盖了全部台账仓（每笔台账 key 都在 exposure 里有非零净额）；
//   (b) ghost —— 独立敞口出现台账里根本没有的持仓（幽灵敞口，比台账多）。
// 部分覆盖（只看到新单、老成交被挤出）→ partial，降级 warning，不熔断。
// ledgerKeys / exposureKeys 形如 "INSTID|posSide"（均大写 instId、小写 posSide）。
export function classifyExposureCoverage({ ledgerKeys, exposureKeys }) {
  const L = Array.isArray(ledgerKeys) ? new Set(ledgerKeys.map(String)) : new Set();
  const E = Array.isArray(exposureKeys) ? new Set(exposureKeys.map(String)) : new Set();
  const ghost = [...E].some((k) => !L.has(k));           // 独立看到台账没有的仓 → 幽灵敞口
  const missing = [...L].filter((k) => !E.has(k));       // 台账有但独立看不到的仓
  const coverage = L.size === 0 ? 0 : (L.size - missing.length) / L.size;
  let kind = 'partial';
  if (ghost) kind = 'ghost';
  else if (L.size > 0 && missing.length === 0) kind = 'full';
  return { kind, coverage, ghost, missing, trustworthy: kind === 'full' || kind === 'ghost' };
}

// 节点③策略适配：fit=poor → 拒单；数据不可用/中性 → 放行（策略择时非资金红线，fail-open）。
export function evaluateStrategyFit({ fit, reason }) {
  if (fit === 'poor') return { pass: false, reason: reason || '策略与当前行情明确不匹配（fit=poor）' };
  return { pass: true, reason: null };
}

// 节点②异常升级：按「轮」聚合决策（不是按事件，避免一轮内多事件重复累计）。
// tradeOnce 每轮结束把统计喂进来，返回 { severity, action, state, reason }。
// action: 'none' | 'warn' | 'trip'。调用方负责写状态、写 trip 标记、停循环。
// 设计：
//   - 本轮有成功下单(placed>0) → 拒单累计清零（策略在正常工作）；
//   - 本轮无成交且有拒单 → 拒单累计 +1（连续 N 轮都拒才熔断）；
//   - 本轮有 error → 错误累计 +1；
//   - 出现 critical 事件（台账/金额/一致性红线）→ 立即熔断；
//   - 累计达到阈值 → trip。
export function decideTick(state, stats, cfg) {
  const st = { ...state };
  const placed = Number(stats.placed) || 0;
  const rejected = Number(stats.rejected) || 0;
  const errors = Number(stats.errors) || 0;
  const criticals = Array.isArray(stats.criticals) ? stats.criticals : [];

  // critical 事件（资金/台账红线）→ 立即熔断，不看累计
  if (criticals.length) {
    const reason = criticals.map((c) => c.reason || c.type || String(c)).join('；');
    st.lastTrip = { ts: new Date().toISOString(), reason, kind: 'critical' };
    st.tripCount = (Number(state.tripCount) || 0) + 1;
    st.consecutiveRejects = rejected > 0 ? (Number(state.consecutiveRejects) || 0) + 1 : 0;
    st.consecutiveErrors = errors > 0 ? (Number(state.consecutiveErrors) || 0) + errors : 0;
    return { severity: 'critical', action: 'trip', state: st, reason };
  }

  // 累计连败：只有真正成功下单（placed>0）才清零。
  // 关键：不能靠 rejected===0 清零 —— 循环异常事件（rejected:0, errors:1）
  // 与"无拒单的正常轮"都满足 rejected===0，误清会让拒单累计永远归零、熔断失效。
  st.consecutiveRejects = placed > 0 ? 0 : (Number(state.consecutiveRejects) || 0) + (rejected > 0 ? 1 : 0);
  st.consecutiveErrors = errors > 0 ? (Number(state.consecutiveErrors) || 0) + errors : 0;

  const rej = st.consecutiveRejects;
  const err = st.consecutiveErrors;
  if (err >= cfg.errorTrip || rej >= cfg.rejectTrip) {
    const reason = `连续 ${rej} 轮拒单 / ${err} 次下单错误，达到熔断阈值（拒单${cfg.rejectTrip}/错误${cfg.errorTrip}）`;
    st.lastTrip = { ts: new Date().toISOString(), reason, kind: 'circuit' };
    st.tripCount = (Number(state.tripCount) || 0) + 1;
    return { severity: 'critical', action: 'trip', state: st, reason };
  }
  if (err >= 1 || rej >= cfg.rejectWarn) {
    st.lastWarnAt = new Date().toISOString();
    return { severity: 'warn', action: 'warn', state: st,
      reason: `连续 ${rej} 轮拒单 / ${err} 次错误，接近阈值，持续观察` };
  }
  return { severity: 'info', action: 'none', state: st, reason: null };
}

// 供面板启动自检：读取 trip 标记，返回是否应阻止自动恢复某 slot。
// slot 名如 trade:live / trade:demo → profile = live/demo。
export function shouldBlockResume(config, slot) {
  const marker = readTripMarker(config);
  if (!marker) return { blocked: false, reason: null };
  return { blocked: true, reason: `安全熔断未解除（${marker.ts || '时间未知'}：${marker.reason}）→ 拒绝自动恢复 ${slot}`, marker };
}
