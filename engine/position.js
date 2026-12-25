// engine/position.js
// 「程序自己的仓位」判定与平仓计划（纯函数，便于单测）。
//
// 解决的问题（真实资金风险）：
//   1) 自动买卖循环默认 1 秒一轮，信号只要还在就会每轮重新下单 —— 同一方向会被
//      无节制加仓（钱包一次信号打出十几笔）。所以「已有同向仓位」必须直接跳过。
//   2) 双向持仓（long_short_mode）下，持多时出现做空信号，默认先平掉反向仓再等下一轮开新仓
//      （避免多空同时挂着两边吃手续费）；用户显式打开 engine.allowHedge 后改为允许对向并存。
//
// 这里只处理「程序台账里的仓位」。用户手工开的仓不在台账里，永远不会被本模块选中，
// 因此程序既不会因为用户仓位而误判，也绝不会去平用户的仓。
import { isAllowedInstType, resolveTdMode, ALLOWED_INST_TYPES } from './config.js';

// 统一 posSide：long / short；缺失或有歧义时返回 null（视为「无法判定」→ 调用方跳过）。
export function normalizePosSide(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s === 'long' || s === 'short') return s;
  return null;
}

// 反向：long <-> short。
export function oppositeSide(posSide) {
  const s = normalizePosSide(posSide);
  if (s === 'long') return 'short';
  if (s === 'short') return 'long';
  return null;
}

// 台账里「同一标的 + 同一方向」的仓位（有就说明已经持着，不该再加）。
export function findOwn(entries, instId, posSide) {
  const side = normalizePosSide(posSide);
  if (!side) return null;
  const list = Array.isArray(entries) ? entries : [];
  for (const e of list) {
    if (!e || e.instId !== instId) continue;
    if (normalizePosSide(e.posSide) !== side) continue;
    if (!(Math.abs(Number(e.sz) || 0) > 0)) continue;
    return e;
  }
  return null;
}

// 台账里「同一标的 + 反方向」的仓位（有就说明需要先平掉它）。
export function findOpposite(entries, instId, posSide) {
  const opp = oppositeSide(posSide);
  if (!opp) return null;
  return findOwn(entries, instId, opp);
}

// 平仓计划：把一条台账仓位翻译成 reduceOnly 市价单参数。
// 只减仓（reduceOnly）保证「张数算多了也只是减到 0」，绝不会反向开新仓。
// 平多 = sell + posSide=long；平空 = buy + posSide=short。
export function closePlan(entry, instType, config, opts = {}) {
  if (!entry || !entry.instId) return { ok: false, reason: '台账条目缺少 instId' };
  const side = normalizePosSide(entry.posSide);
  if (!side) return { ok: false, reason: `台账条目的 posSide 无法判定（${JSON.stringify(entry.posSide ?? null)}）` };
  const szRaw = Math.abs(Number(entry.sz) || 0);
  // 台账张数会经过多次「开仓减部分止盈」累减，浮点误差会积累成
  // 2.4699999999999998 这种值；交易所要求张数是 lotSz 的整数倍，
  // 直接下单会被拒（51121 Order quantity must be a multiple of the lot size）。
  // 这里先按 1e-8 精度归一，再去掉尾部零，保证 2.47 就是 2.47。
  const sz = szRaw > 0 ? Number(szRaw.toFixed(8)) : 0;
  if (!(sz > 0)) return { ok: false, reason: '台账条目张数为 0，无需平仓' };
  const inst = instType || entry.instType;
  if (!isAllowedInstType(inst)) {
    return { ok: false, reason: `只允许平 ${ALLOWED_INST_TYPES.join('/')} 仓，收到 ${JSON.stringify(inst ?? null)}` };
  }
  const typeU = String(inst).toUpperCase();
  const isSpot = typeU === 'SPOT';
  const isOption = typeU === 'OPTION';
  // 现货：现金账户 tdMode=cash，无 posSide/reduceOnly（CLI 不支持）；
  // 平仓 sz 取台账币数量，超卖会被交易所拒单（不会反手开空）。
  const tdMode = isSpot ? 'cash' : (
    String(entry.tdMode || '').toLowerCase() === 'cross'
      ? 'cross'
      : (String(entry.tdMode || '').toLowerCase() === 'isolated'
        ? 'isolated'
        : resolveTdMode(config))
  );
  // 期权：无 posSide、只买方（平多 = sell 卖出平仓），**不支持市价** → 必须限价带 px。
  // px 由调用方传（opts.px = 当前权利金最新价），缺价直接拒绝，绝不猜测价格。
  if (isOption) {
    const px = Number(opts.px);
    if (!Number.isFinite(px) || px <= 0) {
      return { ok: false, reason: `期权平仓需要当前权利金价（opts.px），收到 ${JSON.stringify(opts.px ?? null)}` };
    }
    return {
      ok: true,
      order: {
        instId: entry.instId,
        instType: inst,
        side: side === 'long' ? 'sell' : 'buy',
        tdMode,
        ordType: 'limit',
        px,
        sz,
        reduceOnly: true,
        reason: `平掉程序自己的期权买方 ${sz} 张（权利金 ${px}，反向信号触发）`,
      },
    };
  }
  return {
    ok: true,
    order: {
      instId: entry.instId,
      instType: inst,
      side: side === 'long' ? 'sell' : 'buy',
      ...(isSpot ? {} : { posSide: side }),
      // 平仓必须用开仓时的保证金模式，否则会「仓位不存在」平不掉。
      // 优先取台账记录的实际模式；历史条目无该字段时按当前配置，配置缺失回退 isolated。
      tdMode,
      ordType: 'market',
      sz,
      ...(isSpot ? {} : { reduceOnly: true }),
      reason: `平掉程序自己的${side === 'long' ? '多' : '空'}单 ${sz} ${isSpot ? '币' : '张'}（反向信号触发）`,
    },
  };
}

// 本轮决策：给定信号与台账，返回该信号该怎么处理。
//   action = 'skip'（已持同向仓，不加仓）
//          | 'close-first'（持反向仓，先平再等下一轮）—— 仅 allowHedge=false 时
//          | 'open'（可以正常开仓）
// opts.allowHedge=true 时允许「同一币种同时持多和空」：持反向仓不再先平，
//   而是直接开新仓（OKX 双向持仓 long_short_mode 支持同标的多空并存）。
//   注意：同向去重仍然生效——同一方向永远只持一笔，避免每轮重复加仓。
export function decide(signal, entries, opts = {}) {
  const side = normalizePosSide(signal?.posSide);
  if (!side) {
    return { action: 'skip', reason: `信号的 posSide 无法判定（${JSON.stringify(signal?.posSide ?? null)}），不下单` };
  }
  const allowHedge = opts?.allowHedge === true;
  const same = findOwn(entries, signal.instId, side);
  // 机器人策略（网格/马丁）允许对「同一策略自己的同向仓」加仓：
  // 必须 opts.allowAdd=true 且同向仓的 strategyId 与信号完全一致（如 bot:CONTRACT_GRID），
  // 绝不允许跨策略/跨来源加仓。默认行为不变：同向仓一律 skip。
  const allowAdd = !!same && opts?.allowAdd === true
    && String(same.strategyId || '') === String(signal.strategyId || '');
  if (same && !allowAdd) {
    return {
      action: 'skip',
      entry: same,
      reason: `已持有同向仓位 ${Math.abs(Number(same.sz) || 0)} 张，本轮不加仓`,
    };
  }
  const opp = allowHedge ? null : findOpposite(entries, signal.instId, side);
  if (opp) {
    return {
      action: 'close-first',
      entry: opp,
      reason: `持有反向仓位 ${Math.abs(Number(opp.sz) || 0)} 张，先平掉再等下一轮开新仓`,
    };
  }
  return { action: 'open', allowHedge, allowAdd, reason: null };
}
