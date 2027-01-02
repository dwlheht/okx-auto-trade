// engine/ai-optimizer.js — AI 放行后的「单笔收紧」参数优化器
//
// 制度边界（不可放宽）：
//   - AI 只有否决权与「本单收紧建议」权，永不下单、不改全局配置、不放宽任何参数。
//   - 三权分立：代码白名单（本文件）+ AI 结构化建议 + 执行层只作用于当前这一笔订单的
//     运行时参数（sizeScale / partialFrac / partialPct / partialPct2），绝不写 config.json /
//     data/run/*.json / RISK_PRESETS。
//   - config.ai.optimizer.enabled 默认 false（影子模式可单独开：shadow=true 只记事件不改单）。
//
// 白名单（只收紧不放宽）：
//   sizeScale    [0.50, 1.00]                 本单张数折扣，向下按 lotSz 取整
//   partialFrac  [本档原值, 0.85]              第一段落袋比例上调，不得下调
//   partialPct   [本档原值×0.7, 本档原值]      第一段止盈阈值前移
//   partialPct2  [本档原值×0.7, 本档原值]      第二段止盈阈值前移
//   + 必须保持 0 < partialPct < partialPct2 < takeProfitPct
export const OPTIMIZER_DEFAULTS = Object.freeze({
  enabled: false,
  shadow: false,          // true = 只记录建议，不实际改单（上线观察期）
  minPassConfidence: 0.75,
  budgetUsagePct: 50,
});

export function optimizerOf(config) {
  const o = config?.ai?.optimizer || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    enabled: o.enabled === true,
    shadow: o.shadow === true,
    minPassConfidence: num(o.minPassConfidence, OPTIMIZER_DEFAULTS.minPassConfidence),
    budgetUsagePct: num(o.budgetUsagePct, OPTIMIZER_DEFAULTS.budgetUsagePct),
  };
}

// 从 AI 模型输出解析结构化建议（复用 ai.js 的 JSON 提取原则，容忍前后夹带文字）。
export function parseAiDecision(text) {
  const s = String(text || '').trim();
  const start = s.indexOf('{');
  if (start < 0) throw new Error('AI 输出不含 JSON');
  let depth = 0, end = -1, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) throw new Error('AI 输出 JSON 大括号不配平');
  const obj = JSON.parse(s.slice(start, end + 1));
  if (obj.action !== 'pass' && obj.action !== 'veto') {
    throw new Error(`AI action 必须是 pass/veto，收到：${JSON.stringify(obj.action)}`);
  }
  const out = {
    action: obj.action,
    confidence: Number.isFinite(Number(obj.confidence)) ? Number(obj.confidence) : null,
    reason: String(obj.reason ?? '').slice(0, 200),
    adjust: obj.adjust && typeof obj.adjust === 'object' && !Array.isArray(obj.adjust) ? obj.adjust : null,
  };
  return out;
}

// 触发条件（满足任一才允许优化，避免每单抖动）。
// ctx: { confidence, budgetUsd, programMarginUsd, atr, atrHighThreshold, regime, hedged, signalQuality }
export function shouldOptimize(ctx, opt = OPTIMIZER_DEFAULTS) {
  if (!opt.enabled) return { trigger: false, reason: 'optimizer 未启用' };
  const conf = Number(ctx.confidence);
  if (Number.isFinite(conf) && conf < opt.minPassConfidence) {
    return { trigger: true, reason: `AI 置信度 ${conf} 低于 ${opt.minPassConfidence}` };
  }
  const budget = Number(ctx.budgetUsd);
  const margin = Number(ctx.programMarginUsd);
  if (Number.isFinite(budget) && budget > 0 && Number.isFinite(margin) && margin >= 0) {
    const usage = (margin / budget) * 100;
    if (usage >= opt.budgetUsagePct) {
      return { trigger: true, reason: `程序保证金占用 ${usage.toFixed(1)}% 达到 ${opt.budgetUsagePct}%` };
    }
  }
  const atr = Number(ctx.atr);
  const atrHi = Number(ctx.atrHighThreshold);
  if (Number.isFinite(atr) && Number.isFinite(atrHi) && atrHi > 0 && atr >= atrHi) {
    return { trigger: true, reason: `ATR 处于本档高位（${atr.toFixed(4)} ≥ ${atrHi.toFixed(4)}）` };
  }
  if (String(ctx.regime || '').toLowerCase() === 'neutral_edge') {
    return { trigger: true, reason: '市场状态处于中性边缘' };
  }
  if (ctx.hedged === true) {
    return { trigger: true, reason: '同标的已持有反向仓位（对冲态）' };
  }
  return { trigger: false, reason: '未命中收紧触发条件' };
}

// 白名单校验 + 只收紧约束。
// return { ok, adjust, rejected } — rejected 为被拒字段明细（记 ai_adjust_rejected 事件）。
// base: 当前档位参数 { partialTakePct, partialTakeFrac, partialTakePct2, takeProfitPct }
export function validateAdjust(raw, base) {
  const rejected = [];
  if (raw == null) return { ok: false, adjust: null, rejected: [{ field: 'adjust', reason: '无建议' }] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, adjust: null, rejected: [{ field: 'adjust', reason: '不是对象' }] };
  }
  const allowed = new Set(['sizeScale', 'partialFrac', 'partialPct', 'partialPct2']);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) rejected.push({ field: k, reason: '字段不在白名单' });

  const clamp = (v, lo, hi) => Number.isFinite(v) && v >= lo - 1e-9 && v <= hi + 1e-9;
  const out = {};
  let bad = false;

  if (raw.sizeScale !== undefined) {
    const v = Number(raw.sizeScale);
    if (clamp(v, 0.50, 1.00)) out.sizeScale = Math.min(1, v);
    else { rejected.push({ field: 'sizeScale', value: raw.sizeScale, reason: '允许 [0.50, 1.00]' }); bad = true; }
  }
  const baseFrac = Number(base.partialTakeFrac);
  if (raw.partialFrac !== undefined) {
    const v = Number(raw.partialFrac);
    if (Number.isFinite(baseFrac) && clamp(v, baseFrac, 0.85)) out.partialFrac = Math.max(baseFrac, v);
    else { rejected.push({ field: 'partialFrac', value: raw.partialFrac, reason: `允许 [${baseFrac}, 0.85]（不得下调）` }); bad = true; }
  }
  const basePct = Number(base.partialTakePct);
  const basePct2 = Number(base.partialTakePct2);
  const tp = Number(base.takeProfitPct);
  if (raw.partialPct !== undefined) {
    const v = Number(raw.partialPct);
    if (Number.isFinite(basePct) && clamp(v, basePct * 0.7, basePct)) out.partialPct = Math.min(basePct, v);
    else { rejected.push({ field: 'partialPct', value: raw.partialPct, reason: `允许 [${(basePct * 0.7).toFixed(2)}, ${basePct}]` }); bad = true; }
  }
  if (raw.partialPct2 !== undefined) {
    const v = Number(raw.partialPct2);
    if (Number.isFinite(basePct2) && clamp(v, basePct2 * 0.7, basePct2)) out.partialPct2 = Math.min(basePct2, v);
    else { rejected.push({ field: 'partialPct2', value: raw.partialPct2, reason: `允许 [${(basePct2 * 0.7).toFixed(2)}, ${basePct2}]` }); bad = true; }
  }
  // 顺序约束：pct1 < pct2 < takeProfitPct
  const p1 = out.partialPct ?? basePct;
  const p2 = out.partialPct2 ?? basePct2;
  if (!(Number.isFinite(p1) && Number.isFinite(p2) && Number.isFinite(tp) && p1 > 0 && p1 < p2 && p2 < tp)) {
    rejected.push({ field: 'partialPct/partialPct2', reason: `必须满足 0 < pct1 < pct2 < takeProfitPct(${tp})` });
    bad = true;
  }
  // 任一越界 → 整份 adjust 丢弃（不执行部分建议），确保不因半截参数产生歧义。
  if (bad || rejected.length) return { ok: false, adjust: null, rejected };
  return { ok: true, adjust: out, rejected: [] };
}

// 把通过校验的 adjust 应用到「本单运行时信号」的副本，不修改任何全局配置。
// 返回 { signal, applied }；也可用 shadow=true 只返回 applied 不改 signal。
export function applyAdjust(signal, adjust, opt = OPTIMIZER_DEFAULTS) {
  if (!adjust || !opt.enabled || opt.shadow) return { signal, applied: false };
  const out = { ...signal };
  if (Number.isFinite(adjust.sizeScale) && adjust.sizeScale < 1 && Number(out.sz) > 0) {
    out.sz = Math.max(0, Number(out.sz) * adjust.sizeScale);
    if (Number.isFinite(out.margin)) out.margin = out.margin * adjust.sizeScale;
    if (Number.isFinite(out.notional)) out.notional = out.notional * adjust.sizeScale;
    out.adjustedSizeScale = adjust.sizeScale;
  }
  if (Number.isFinite(adjust.partialFrac)) out.partialFrac = adjust.partialFrac;
  if (Number.isFinite(adjust.partialPct)) out.partialPct = adjust.partialPct;
  if (Number.isFinite(adjust.partialPct2)) out.partialPct2 = adjust.partialPct2;
  out.aiAdjusted = true;
  out.aiAdjust = adjust;
  return { signal: out, applied: true };
}
