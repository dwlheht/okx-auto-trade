// engine/sizing.js
// 仓位换算：把「权益 % / 风险 % / 杠杆」翻译成 OKX 合约张数。
//
// 合约口径（OKX）：
//   一张合约的名义价值 = price × ctVal（ctVal 来自 market instruments，如 BTC-USDT-SWAP = 0.01 BTC）
//   占用保证金       = 名义价值 / leverage
//
// 三重约束取最小：
//   ① 单笔风险：权益 × riskPerTradePct ÷ 止损距离    → 亏到止损时正好亏这么多
//   ② 仓位占用：权益 × positionPct × leverage ÷ 每张名义
//   ③ 硬上限：  maxOrderSize 单笔名义上限 / maxTotalPosition 剩余额度
// 最后按 lotSz 向下取整；不足 minSz 就返回 null（不凑单、不放大）。

import { roundToLot } from './indicators.js';

// 计算下单张数。返回 { sz, notional, margin, binding, reasons }。
// sz 为 null 表示不可下单（不足最小张数 / 缺参数），reasons 说明原因。
export function computeSize(opts) {
  const {
    equityUsd, price, ctVal,
    positionPct, leverage, riskPerTradePct, stopLossPct,
    maxOrderSize, maxTotalPosition, currentNotional = 0,
    maxMargin,           // 程序可支配总额里还剩多少保证金可用（engine.budgetUsd 派生）
    lotSz, minSz,
  } = opts;

  const reasons = [];
  const eq = Number(equityUsd);
  const px = Number(price);
  const ct = Number(ctVal);
  const lev = Number(leverage);

  if (!Number.isFinite(eq) || eq <= 0) return { sz: null, reasons: ['权益不可用（account balance 取不到 totalEq）'] };
  if (!Number.isFinite(px) || px <= 0) return { sz: null, reasons: ['价格不可用'] };
  if (!Number.isFinite(ct) || ct <= 0) return { sz: null, reasons: ['ctVal 不可用（合约面值）'] };
  if (!Number.isFinite(lev) || lev <= 0) return { sz: null, reasons: ['leverage 未设置'] };

  const perContract = px * ct; // 一张的名义价值（计价币，USDT）

  const budgets = [];

  // ① 单笔风险
  const slPct = Number(stopLossPct);
  if (Number.isFinite(slPct) && slPct > 0 && Number.isFinite(Number(riskPerTradePct))) {
    const riskBudget = eq * (Number(riskPerTradePct) / 100);
    const byRisk = riskBudget / (slPct / 100) / perContract;
    budgets.push({ tag: 'riskPerTrade', value: byRisk });
  } else {
    reasons.push('stopLossPct / riskPerTradePct 未设置，跳过单笔风险约束');
  }

  // ② 仓位占用
  if (Number.isFinite(Number(positionPct)) && Number(positionPct) > 0) {
    const marginBudget = eq * (Number(positionPct) / 100);
    const byMargin = (marginBudget * lev) / perContract;
    budgets.push({ tag: 'positionPct', value: byMargin });
  } else {
    reasons.push('positionPct 未设置，跳过仓位约束');
  }

  // ③ 硬上限
  // 注意：null / '' 也会被 Number() 转成 0，若直接判断 isFinite 会得到「上限 0」
  // → 下单张数恒为 0 → 所有信号被跳过。所以必须先排除 null/undefined/空串。
  if (maxOrderSize != null && maxOrderSize !== '' && Number.isFinite(Number(maxOrderSize))) {
    budgets.push({ tag: 'maxOrderSize', value: Number(maxOrderSize) / perContract });
  }
  if (maxTotalPosition != null && maxTotalPosition !== '' && Number.isFinite(Number(maxTotalPosition))) {
    const remain = Number(maxTotalPosition) - (Number(currentNotional) || 0);
    budgets.push({ tag: 'maxTotalPosition', value: Math.max(0, remain) / perContract });
  }

  // ④ 程序可支配总额：剩余保证金 × 杠杆 = 还能开的名义
  if (Number.isFinite(Number(maxMargin))) {
    const remainMargin = Math.max(0, Number(maxMargin));
    budgets.push({ tag: 'programBudget', value: (remainMargin * lev) / perContract });
  }

  if (!budgets.length) return { sz: null, reasons: [...reasons, '没有任何可用的仓位约束参数'] };

  // 取最小约束
  let binding = budgets[0];
  for (const b of budgets) if (b.value < binding.value) binding = b;

  const raw = binding.value;
  const sz = roundToLot(raw, lotSz, minSz);
  if (sz == null) {
    return {
      sz: null,
      notional: 0,
      margin: 0,
      binding: binding.tag,
      reasons: [
        ...reasons,
        `预算不足最小张数：约束 ${binding.tag} 只允许 ${raw.toFixed(6)} 张，`
        + `而该合约最小 ${minSz ?? lotSz ?? 1} 张（每张名义 ${perContract.toFixed(2)} USDT）`,
      ],
    };
  }

  const notional = sz * perContract;
  return {
    sz,
    notional,
    margin: notional / lev,
    binding: binding.tag,
    reasons,
  };
}

// 期权张数：期权是**反向合约（币本位）**，价格（权利金）以标的币计价，
// 所以 perContract 不是 USDT，不能直接套 computeSize。
// 这里把一张的权利金折成 USDT：premiumUsd = premiumPx × ctVal × underlyingPx。
// 期权只做买方（用户 2026-12-02 授权）→ 全额付权利金、无杠杆，leverage 恒为 1。
// 约束：
//   ① 单笔风险：eq × riskPerTradePct% 最多亏光这笔权利金（买方最大亏损=权利金）；
//   ② 仓位占用：eq × positionPct% 用于买权利金；
//   ③ 程序预算：剩余可用预算 maxMargin。
// 返回 { sz, premiumUsd, notionalUsd, binding, reasons }。
export function computeOptionSize(opts) {
  const {
    equityUsd, premiumPx, ctVal, underlyingPx,
    positionPct, riskPerTradePct,
    maxMargin,
    lotSz, minSz,
  } = opts;

  const reasons = [];
  const eq = Number(equityUsd);
  const px = Number(premiumPx);
  const ct = Number(ctVal);
  const und = Number(underlyingPx);

  if (!Number.isFinite(eq) || eq <= 0) return { sz: null, reasons: ['权益不可用（account balance 取不到 totalEq）'] };
  if (!Number.isFinite(px) || px <= 0) return { sz: null, reasons: ['权利金价格不可用'] };
  if (!Number.isFinite(ct) || ct <= 0) return { sz: null, reasons: ['ctVal 不可用（合约面值）'] };
  if (!Number.isFinite(und) || und <= 0) return { sz: null, reasons: ['标的币价格不可用（权利金折 USDT 用）'] };

  const premiumUsdPerContract = px * ct * und;
  if (!(premiumUsdPerContract > 0)) return { sz: null, reasons: ['每张权利金折算为 0'] };

  const budgets = [];
  const rp = Number(riskPerTradePct);
  if (Number.isFinite(rp) && rp > 0) {
    budgets.push({ tag: 'riskPerTrade', value: eq * (rp / 100) / premiumUsdPerContract });
  } else {
    reasons.push('riskPerTradePct 未设置，跳过单笔风险约束');
  }
  const pp = Number(positionPct);
  if (Number.isFinite(pp) && pp > 0) {
    budgets.push({ tag: 'positionPct', value: eq * (pp / 100) / premiumUsdPerContract });
  } else {
    reasons.push('positionPct 未设置，跳过仓位约束');
  }
  const mm = Number(maxMargin);
  if (Number.isFinite(mm) && mm > 0) {
    budgets.push({ tag: 'programBudget', value: mm / premiumUsdPerContract });
  }
  if (!budgets.length) return { sz: null, reasons: [...reasons, '没有任何仓位约束可用'] };

  let binding = budgets[0];
  for (const b of budgets) if (b.value < binding.value) binding = b;

  const raw = binding.value;
  const sz = roundToLot(raw, lotSz, minSz);
  if (sz == null) {
    return {
      sz: null,
      premiumUsd: 0,
      notionalUsd: 0,
      binding: binding.tag,
      reasons: [
        ...reasons,
        `预算不足最小张数：约束 ${binding.tag} 只允许 ${raw.toFixed(6)} 张，`
        + `而该合约最小 ${minSz ?? lotSz ?? 1} 张（每张权利金约 ${premiumUsdPerContract.toFixed(4)} USDT）`,
      ],
    };
  }

  return {
    sz,
    premiumUsd: sz * premiumUsdPerContract,
    notionalUsd: sz * premiumUsdPerContract,
    margin: sz * premiumUsdPerContract,
    premiumUsdPerContract,
    binding: binding.tag,
    reasons,
  };
}
