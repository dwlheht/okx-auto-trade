// engine/position-gate.js
// 开新仓前的「交易所实盘持仓交叉校验」：防止台账失真/快照滞后导致同向重复开仓。
// 2026-12-30 模拟盘 BTC-USDT-SWAP 事故：台账里 short 0.31 已被对账误删，
// 但交易所真实持仓是 short 0.62（0.31 老程序仓 + 0.31 新程序仓），
// 仅靠 ledger 去重放行第二笔同向开仓。此门禁以「交易所真实持仓」为准，
// 对非马丁格尔策略更保守：只要该方向已有实盘持仓，就不再同向加仓。

import { programExposureFromFills } from './budget.js';

export const PROGRAM_CL_ORD_PREFIX = 'okxa';

function normSide(v) {
  return String(v || '').toLowerCase();
}

// 判断一条交易所持仓行是否属于「程序自己」：
//   - 显式来源标记（source=program / claimed）—— 补记台账的行；
//   - 持仓开仓时间 cTime 附近（±5 秒）存在 clOrdId=okxa 的同向开仓成交；
//   - 成交缺失/取不到 → 保守视为程序仓（fail-closed，宁可漏单，不可重复开仓）。
export function exchangePositionIsProgram(row, fills, opts = {}) {
  if (!row || typeof row !== 'object') return false;
  const src = normSide(row.source ?? row.programSource);
  if (src === 'program' || row.claimed === true) return true;
  const tol = Number.isFinite(Number(opts.timeToleranceMs)) ? Number(opts.timeToleranceMs) : 5000;
  const posSide = normSide(row.posSide);
  const openSide = posSide === 'short' ? 'sell' : 'buy';
  const cTime = Number(row.cTime ?? row.ts) || 0;
  if (!Array.isArray(fills)) return true; // 成交拿不到 → fail-closed
  // 老交易所行可能没有 cTime：此时退化为「同向存在程序开仓成交」即视为程序仓。
  if (!(cTime > 0)) {
    return fills.some((f) => f && String(f.clOrdId || '').startsWith(PROGRAM_CL_ORD_PREFIX)
      && normSide(f.side) === openSide && (!f.posSide || normSide(f.posSide) === posSide));
  }
  return fills.some((f) => {
    if (!f || typeof f !== 'object') return false;
    if (!String(f.clOrdId || '').startsWith(PROGRAM_CL_ORD_PREFIX)) return false;
    if (normSide(f.side) !== openSide) return false;
    if (f.posSide && normSide(f.posSide) !== posSide) return false;
    const ft = Number(f.fillTime ?? f.ts) || 0;
    return ft > 0 && Math.abs(ft - cTime) <= tol;
  });
}

// 同向实盘仓位重复开仓门禁。
//   signal: { instId, posSide, strategyId, allowAdd }
//   positionRows: 交易所真实持仓行（account.positions）
//   fillsByInst: { INSTID: [成交行...] }（可为空）
//   ledgerEntries: 程序台账（用于已认领仓 source 标记）
// 返回 { blocked, reason, positions }；blocked=true 时调用方必须跳过本次开仓。
export function checkExchangeSameSidePosition({
  signal, positionRows, fillsByInst, ledgerEntries = [], spotInstIds = new Set(),
  now = Date.now(), equityQueryOk, positionsQueryOk, fillsQueryOk,
} = {}) {
  const instId = String(signal?.instId || '').toUpperCase();
  const posSide = normSide(signal?.posSide);
  if (!instId || !posSide) return { blocked: false, reason: null, positions: [] };
  // 机器人策略（马丁格尔）允许同策略同向加仓，仍走原 decide/策略状态机。
  if (signal.allowAdd === true) return { blocked: false, reason: null, positions: [] };
  // 2026-12-31 重复开仓根因③：没有任何一手数据能证明「交易所此刻无同向程序仓」时
  // （权益/持仓/成交任一查询失败，或 positionRows 非数组），fail-closed 拒开新仓。
  // 旧实现把查询失败当空 rows 放行，导致台账漏记后的第二笔同向单直接打出去。
  if (equityQueryOk === false || positionsQueryOk === false || fillsQueryOk === false
    || !Array.isArray(positionRows) || !fillsByInst || typeof fillsByInst !== 'object') {
    return {
      blocked: true,
      positions: [],
      netSz: 0,
      reason: '交易所权益/持仓/成交数据不完整或查询失败 → 无法排除同向程序仓，fail-closed 禁止开新仓',
    };
  }
  // 与程序台账重合的持仓行已由 decide 处理，这里只额外检查「台账漏掉的程序仓」。
  const ledgerKeys = new Set((Array.isArray(ledgerEntries) ? ledgerEntries : [])
    .filter((e) => e && Number(e.sz) > 0)
    .map((e) => `${String(e.instId || '').toUpperCase()}|${normSide(e.posSide)}`));
  const key = `${instId}|${posSide}`;
  const fills = fillsByInst && typeof fillsByInst === 'object'
    ? fillsByInst[instId]
    : undefined;
  const rows = (Array.isArray(positionRows) ? positionRows : []).filter((r) => r
    && String(r.instId || '').toUpperCase() === instId
    && normSide(r.posSide) === posSide
    && Math.abs(Number(r.pos) || 0) > 0);
  // 现货持仓行由 spotPositionsOf 构造，可能带 source 标记。
  const ownRows = rows.filter((r) => exchangePositionIsProgram(r, fills, { now }));
  if (!ownRows.length) return { blocked: false, reason: null, positions: [] };
  // 台账已经记了同向程序仓：decide 会 skip，不重复发事件。
  if (ledgerKeys.has(key)) return { blocked: false, reason: null, positions: [] };
  const totalSz = ownRows.reduce((s, r) => s + Math.abs(Number(r.pos) || 0), 0);
  // 二次确认：该方向有程序开仓成交且净额仍 > 0（避免历史手工平仓的幽灵净额）。
  const exposure = fillsByInst && typeof fillsByInst === 'object'
    ? programExposureFromFills({ [instId]: Array.isArray(fills) ? fills : [] }, { spotInstIds })
    : null;
  const net = exposure?.positions?.find((p) => normSide(p.posSide) === posSide)?.netSz || 0;
  return {
    blocked: true,
    reason: `交易所实盘 ${instId} ${posSide} 已持有程序仓 ${totalSz.toFixed(4)} 张（成交净敞口 ${net.toFixed(4)} 张），台账未记 → 禁止同向重复开仓`,
    positions: ownRows,
    netSz: net,
  };
}
