// engine/stop-loss-guard.js
// 强制止损闸（用户 2026-12-21 要求）：程序开仓必须带合法止损位，绝不裸仓。
// 放在下单前的最后一道闸，覆盖策略信号与跟随信号两路（trader.js 的 for(signals) 循环）。
//
// 规则：
//   - 期权买方：最大亏损=权利金、本就不挂交易所 OCO（slTriggerPx=null）→ 豁免；
//   - 其余类型（SWAP/FUTURES/SPOT）：slTriggerPx 必须是有限正数，且落在开仓价
//     正确一侧（多单 SL < refPrice，空单 SL > refPrice）；refPrice 也必须有效正数。
//   - 任一项不满足 → fail-closed 拒单（pass=false），由调用方拒单并发事件。
//
// 这是纯函数：只判不改写信号，便于单测；止损位本身由 engine/strategy.js 按开仓价×档位
// stopLossPct 算出（固定%模式），本闸只确认它存在且方向正确。

export function stopLossGuard(signal, config) {
  const instType = String(signal?.instType || '').toUpperCase();
  // 期权买方最大亏损=权利金，不挂 OCO（语义不同、流动性差）→ 豁免止损闸。
  if (instType === 'OPTION') {
    return { pass: true, exempt: true, reason: '期权买方最大亏损=权利金，不挂 OCO，豁免' };
  }

  const side = String(signal?.side || '').toLowerCase();
  if (side !== 'buy' && side !== 'sell') {
    return { pass: false, reason: `方向非法（side=${side || '空'}）` };
  }

  const sl = Number(signal?.slTriggerPx);
  if (!Number.isFinite(sl) || sl <= 0) {
    return { pass: false, reason: '止损位缺失或非正数（slTriggerPx 不可用）' };
  }
  const ref = Number(signal?.refPrice);
  if (!Number.isFinite(ref) || ref <= 0) {
    return { pass: false, reason: '开仓价缺失或非正数（refPrice 不可用），无法确认止损侧向' };
  }

  // 止损必须落在开仓价正确一侧，否则拒绝（与 strategy.js 的价位异常校验同一口径）
  if (side === 'buy' && !(sl < ref)) {
    return { pass: false, reason: `多单止损位必须低于开仓价（SL ${sl} / 开仓价 ${ref}）` };
  }
  if (side === 'sell' && !(sl > ref)) {
    return { pass: false, reason: `空单止损位必须高于开仓价（SL ${sl} / 开仓价 ${ref}）` };
  }

  return { pass: true, exempt: false, reason: '止损位合法' };
}
