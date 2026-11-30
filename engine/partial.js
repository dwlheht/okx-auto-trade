// engine/partial.js
// 部分止盈（partial take profit）：程序仓浮盈达到阈值时，reduceOnly 平掉一部分落袋，
// 剩下的继续用交易所挂好的 TP/SL 跑。
//
// 为什么需要它（210 天 15m 回测结论，见 docs/VERSIONING.md 1.9.0）：
//   ① 把止盈整体缩小到 1.5~3% 在 15m 上全是负期望 —— 1~3% 属于噪音区，小 TP 在噪音里
//      随机出局，胜率能到 60% 却仍然亏（赚小亏大）；
//   ② 「到 +2% 先平一半、剩余跑 TP9%」把最大回撤从 87% 降到 46%、胜率从 27% 升到 54%，
//      代价是净收益降到约 1/3 —— 这是唯一兼顾「落袋」与「正期望」的做法。
//
// 安全边界（一条都不能松）：
//   1) 只对「台账里的程序仓」动手 —— 用户手工仓不在台账，永远不会被选中；
//   2) 只减不加 —— 一律 reduceOnly 市价单，张数算多也只是减到 0，绝不反手；
//   3) 每条台账只做一次（写 partialDone 标记并落盘），进程重启也不会重复做；
//   4) 未过门禁（canTrade=false / dryRun=true）只记录意图，绝不真实下单；
//   5) 默认关闭：partialTakePct 缺省 0，等于没有这个功能。
import { normalizePosSide } from './position.js';

export const DEFAULT_PARTIAL_FRAC = 0.5;

// 读配置 → { enabled, pct, frac }。pct 非数字或 <=0 一律视为关闭。
// frac 只接受 (0,1) 开区间；越界或缺失用默认 0.5（绝不因为写错就把仓全平了）。
export function partialTakeOf(risk) {
  const pct = Number(risk?.partialTakePct);
  const fracRaw = Number(risk?.partialTakeFrac);
  const frac = (Number.isFinite(fracRaw) && fracRaw > 0 && fracRaw < 1) ? fracRaw : DEFAULT_PARTIAL_FRAC;
  const enabled = Number.isFinite(pct) && pct > 0;
  return { enabled, pct: enabled ? pct : 0, frac };
}

// 浮盈百分比（按开仓均价算，正数=浮盈）。价格缺失/方向不明返回 null。
export function profitPctOf(posSide, avgPx, markPx) {
  const side = normalizePosSide(posSide);
  const a = Number(avgPx);
  const m = Number(markPx);
  if (!side || !(a > 0) || !(m > 0)) return null;
  return side === 'long' ? ((m - a) / a) * 100 : ((a - m) / a) * 100;
}

// 判定一条台账仓位能否做部分止盈，以及该减多少张（原始值，调用方负责按 lotSz 取整）。
//   entry: 台账条目（sz / posSide / partialDone）
//   row:   交易所持仓行（avgPx / markPx / pos）
//   pct/frac: 触发百分比 / 平仓比例
// 返回 { ok:true, sz, profitPct, avgPx, markPx } 或 { ok:false, reason }
export function partialTakePlan({ entry, row, pct, frac }) {
  if (!entry || !entry.instId) return { ok: false, reason: '台账条目缺少 instId' };
  const side = normalizePosSide(entry.posSide);
  if (!side) return { ok: false, reason: `台账 posSide 无法判定（${JSON.stringify(entry.posSide ?? null)}）` };
  if (entry.partialDone) return { ok: false, reason: '该仓位已做过部分止盈' };
  const szOwn = Math.abs(Number(entry.sz) || 0);
  if (!(szOwn > 0)) return { ok: false, reason: '台账张数为 0' };
  const trigger = Number(pct);
  if (!(trigger > 0)) return { ok: false, reason: '未开启部分止盈（partialTakePct<=0）' };
  const f = Number(frac);
  if (!(f > 0 && f < 1)) return { ok: false, reason: `平仓比例非法（${JSON.stringify(frac)}）` };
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
  };
}
