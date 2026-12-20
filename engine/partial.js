// engine/partial.js
// 两段式部分止盈（two-stage partial take profit）：程序仓浮盈达到阈值时，reduceOnly 分批落袋。
//   第一段：浮盈达 partialTakePct% → reduceOnly 平掉 partialTakeFrac 比例（默认 70%）；
//   第二段：浮盈继续达 partialTakePct2% → reduceOnly 平掉剩余全部（100%）。
// 两段都只动台账里的程序仓，剩下的仍由交易所挂好的 TP/SL 兜底（第二段全平后就没有剩余了）。
//
// 为什么需要它（210 天 15m 回测结论，见 docs/VERSIONING.md 1.9.0）：
//   ① 把止盈整体缩小到 1.5~3% 在 15m 上全是负期望 —— 1~3% 属于噪音区，小 TP 在噪音里
//      随机出局，胜率能到 60% 却仍然亏（赚小亏大）；
//   ② 「到 +2% 先平一半、剩余跑 TP9%」把最大回撤从 87% 降到 46%、胜率从 27% 升到 54%，
//      代价是净收益降到约 1/3 —— 这是唯一兼顾「落袋」与「正期望」的做法。
//   ③ 2026-12-20 用户要求改为两段式：第一段固定平 70%、第二段全平，落袋更确定。
//
// 安全边界（一条都不能松）：
//   1) 只对「台账里的程序仓」动手 —— 用户手工仓不在台账，永远不会被选中；
//   2) 只减不加 —— 一律 reduceOnly 市价单，张数算多也只是减到 0，绝不反手；
//   3) 每条台账按阶段推进（partialStage 0→1→2），阶段与张数一起落盘，重启不会重复做；
//   4) 未过门禁（canTrade=false / dryRun=true）只记录意图，绝不真实下单；
//   5) 默认第一段 70%、第二段 100%（pct2 未配置时退化为只做第一段，保持向后兼容）。
import { normalizePosSide } from './position.js';

// 第一段默认平仓比例：用户 2026-12-20 要求"第一止盈平 70%"。
export const DEFAULT_PARTIAL_FRAC = 0.70;

// 台账阶段：0=未做第一段，1=已做第一段（平了 70%，剩 30%），2=两段都做完（全平）。
// 兼容旧台账：只有 partialDone=true、没有 partialStage → 视为 stage 1（已做第一段）。
export function partialStageOf(entry) {
  if (!entry) return 0;
  const s = Number(entry.partialStage);
  if (Number.isInteger(s) && s >= 0 && s <= 2) return s;
  return entry.partialDone === true ? 1 : 0;
}

// 读配置 → { enabled, pct, pct2, frac }。
//   pct:  第一段触发百分比，非数字或 <=0 视为关闭整个功能；
//   pct2: 第二段触发百分比，非数字或 <=pct 视为"不做第二段"（退化为单段）；
//   frac: 第一段平仓比例，只接受 (0,1) 开区间；越界或缺失用默认 0.70。
// 第二段固定全平（frac=1），不需要配置项。
export function partialTakeOf(risk) {
  const pct = Number(risk?.partialTakePct);
  const pct2Raw = Number(risk?.partialTakePct2);
  const fracRaw = Number(risk?.partialTakeFrac);
  const frac = (Number.isFinite(fracRaw) && fracRaw > 0 && fracRaw < 1) ? fracRaw : DEFAULT_PARTIAL_FRAC;
  const enabled = Number.isFinite(pct) && pct > 0;
  const pct2 = Number.isFinite(pct2Raw) && pct2Raw > pct ? pct2Raw : 0;
  return { enabled, pct: enabled ? pct : 0, pct2, frac };
}

// 浮盈百分比（按开仓均价算，正数=浮盈）。价格缺失/方向不明返回 null。
export function profitPctOf(posSide, avgPx, markPx) {
  const side = normalizePosSide(posSide);
  const a = Number(avgPx);
  const m = Number(markPx);
  if (!side || !(a > 0) || !(m > 0)) return null;
  return side === 'long' ? ((m - a) / a) * 100 : ((a - m) / a) * 100;
}

// 判定一条台账仓位当前该做哪一段止盈、该减多少张（原始值，调用方负责按 lotSz 取整）。
//   entry:        台账条目（sz / posSide / partialStage / partialDone）
//   row:          交易所持仓行（avgPx / markPx / pos）
//   pct / pct2:   第一段 / 第二段触发百分比
//   frac:         第一段平仓比例（第二段固定全平，忽略 frac）
// 返回：
//   { ok:true, sz, profitPct, avgPx, markPx, stage:1|2, final:boolean } 或 { ok:false, reason }
//   stage=1 表示这次要做第一段（平 frac 比例），stage=2 表示做第二段（全平剩余）。
export function partialTakePlan({ entry, row, pct, pct2, frac }) {
  if (!entry || !entry.instId) return { ok: false, reason: '台账条目缺少 instId' };
  const side = normalizePosSide(entry.posSide);
  if (!side) return { ok: false, reason: `台账 posSide 无法判定（${JSON.stringify(entry.posSide ?? null)}）` };
  const stageNow = partialStageOf(entry);
  if (stageNow >= 2) return { ok: false, reason: '该仓位两段止盈均已完成' };

  // 当前阶段的触发阈值与平仓比例
  const final = stageNow === 1;
  const trigger = final ? Number(pct2) : Number(pct);
  const f = final ? 1 : Number(frac);
  if (!(trigger > 0)) {
    return {
      ok: false,
      reason: final ? '未开启第二段止盈（partialTakePct2 未配置或 <= 第一段）' : '未开启部分止盈（partialTakePct<=0）',
    };
  }
  if (!final && !(f > 0 && f < 1)) return { ok: false, reason: `第一段平仓比例非法（${JSON.stringify(frac)}）` };

  const szOwn = Math.abs(Number(entry.sz) || 0);
  if (!(szOwn > 0)) return { ok: false, reason: '台账张数为 0' };
  if (!row) return { ok: false, reason: '交易所没有对应持仓（可能已平）' };
  if (normalizePosSide(row.posSide) !== side) {
    return { ok: false, reason: `方向不一致（台账 ${side} / 持仓 ${row.posSide ?? 'null'}）` };
  }
  const szEx = Math.abs(Number(row.pos) || 0);
  // 张数必须和台账一致：不一致说明同标的上还叠了人工仓或其它来源，
  // 此时交易所给的 avgPx 是合并均价，拿它算浮盈比例会失真 → 跳过并让调用方记事件。
  const tol = Math.max(1e-9, Math.max(szOwn, szEx) * 1e-6);
  if (Math.abs(szOwn - szEx) > tol) {
    return { ok: false, reason: `张数不一致（台账 ${szOwn} / 持仓 ${szEx}），疑似叠加人工仓` };
  }
  const prof = profitPctOf(side, row.avgPx, row.markPx);
  if (prof == null) return { ok: false, reason: '缺少均价或标记价，无法计算浮盈' };
  if (prof < trigger) return { ok: false, reason: `浮盈 ${prof.toFixed(2)}% 未达 ${trigger}%`, profitPct: prof };
  const rawSz = szOwn * f;
  if (!(rawSz > 0)) return { ok: false, reason: '按比例算出的减仓张数为 0' };
  return {
    ok: true,
    sz: rawSz,
    profitPct: prof,
    avgPx: Number(row.avgPx),
    markPx: Number(row.markPx),
    stage: final ? 2 : 1,
    final,
  };
}
