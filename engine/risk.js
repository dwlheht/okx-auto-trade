// engine/risk.js
// 风控前置：任何信号在下单前都必须过这一层。
// 关键原则：风控边界取值来自 config.risk；凡 [待补充:……] 未确认 -> 一律拒绝下单（fail-closed）。
// 这样在用户填完风控边界前，引擎绝不会擅自放宽或假设一个上限。
import { isPending, isAllowedInstType, DERIVED_RISK_KEYS, ALLOWED_INST_TYPES } from './config.js';

// 必须由用户/档位给出数值的风控字段（派生项不计入）。
const REQUIRED_RISK_KEYS = [
  'positionPct', 'leverage', 'stopLossPct', 'takeProfitPct',
  'riskPerTradePct', 'maxDrawdownPct', 'maxOrdersPerMinute', 'circuitBreaker',
];

export function riskCheck(config, signal, ctx) {
  const reasons = [];
  const r = config.risk || {};

  // 0) 结构性硬约束：交易范围限 ALLOWED_INST_TYPES（SWAP/FUTURES/SPOT）。
  //    这是用户已确认的边界，与 [待补充] 无关，任何信号都必须满足，否则一律拒单。
  if (!isAllowedInstType(signal.instType)) {
    reasons.push(`交易范围限制：仅允许 ${ALLOWED_INST_TYPES.join('/')}，信号类型 ${JSON.stringify(signal.instType)} 越界`);
  }

  // 1) 标的必须在交易目标集合里（scope.sectors ∪ 盯盘里的 SWAP/FUTURES）
  if (!ctx.confirmedInstIds.has(signal.instId)) {
    reasons.push('标的不在交易目标里（scope.sectors 与盯盘货币均未包含它）');
  }

  // 2) 风控边界未确认 -> 拒绝（fail-closed，不假设上限）
  for (const f of REQUIRED_RISK_KEYS) {
    if (isPending(r[f])) reasons.push(`风控边界 ${f} 未确认 [待补充]`);
  }

  // 3) 单笔名义上限：优先用运行时派生的上限（由 positionPct×leverage 按实时权益算），
  //    没有就退回配置里的显式数值。都没有 => 无法判断是否超限 => 拒单（不猜）。
  const capOrder = ctx.maxOrderSize != null
    ? Number(ctx.maxOrderSize)
    : (Number.isFinite(Number(r.maxOrderSize)) ? Number(r.maxOrderSize) : null);
  if (capOrder == null) {
    reasons.push('单笔名义上限不可用（既无显式 maxOrderSize，也无法由权益派生）');
  } else if (signal.notional != null && Number(signal.notional) > capOrder) {
    reasons.push(`单笔名义 ${Number(signal.notional).toFixed(2)} 超过上限 ${capOrder.toFixed(2)}`);
  }

  // 4) 频率熔断（由调用方传入 limiter）
  if (ctx.limiter && !ctx.limiter.allow()) {
    reasons.push('下单频率超过 maxOrdersPerMinute 限制（熔断）');
  }

  // 5) 总仓位上限
  const capTotal = ctx.maxTotalPosition != null
    ? Number(ctx.maxTotalPosition)
    : (Number.isFinite(Number(r.maxTotalPosition)) ? Number(r.maxTotalPosition) : null);
  if (capTotal != null && ctx.currentNotional != null && signal.notional != null) {
    if (Number(ctx.currentNotional) + Math.abs(Number(signal.notional)) > capTotal) {
      reasons.push(`加仓后总名义 ${(Number(ctx.currentNotional) + Math.abs(Number(signal.notional))).toFixed(2)} 将超过上限 ${capTotal.toFixed(2)}`);
    }
  }

  // 6) 熔断开关：必须是 true 且不是 [待补充]
  if (!isPending(r.circuitBreaker) && r.circuitBreaker !== true) {
    reasons.push('circuitBreaker 未开启（必须为 true 才允许真实下单）');
  }

  return { pass: reasons.length === 0, reasons };
}

// 供界面/CLI 展示：哪些风控字段仍是 [待补充]。
export function pendingRiskFields(config) {
  const r = config.risk || {};
  return REQUIRED_RISK_KEYS.filter((f) => isPending(r[f]));
}

export { REQUIRED_RISK_KEYS, DERIVED_RISK_KEYS };
