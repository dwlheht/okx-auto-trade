// engine/trade-sync-signal.js
// 把「实盘已成交的共享订单」转换成「模拟盘（跟随者）自己的交易信号」。
// 关键点：
//   - 方向 / 策略语义（slPct/tpPct/slBasis）抄实盘，保证两盘策略行为一致；
//   - 张数按跟随者自己的预算（sizingEquity + maxMargin）用 computeSize 重算，绝不照抄实盘金额；
//   - 止损止盈触发价按跟随者当前价 refPrice + 抄来的百分比重算（价格对齐跟随者实际成交）；
//   - 现货只做多、期权只做买方、tdMode/杠杆按跟随者自己的配置 —— 复用跟随者全部安全边界；
//   - 转换后的 signal 交回 trader.js，走与正常信号完全相同的预算闸/风控/门禁/冷却/下单链路。
//
// 本模块不联网、不下单、不碰台账/预算状态，是纯函数。

import { computeSize, computeOptionSize } from './sizing.js';
import { contractSpec, lastPrice, underlyingUsdOf } from './strategy.js';
import { roundToTick } from './indicators.js';
import { resolveTdMode } from './config.js';
import { orderSyncId } from './trade-sync.js';

// 从共享订单构造跟随者信号。
// opts: { sizingEquity, currentNotional, maxMargin }
// 返回 { signal } 或 { skip: '原因' }（skip 表示这条不跟，不下单、不写游标也行——由调用方决定）。
export function buildFollowSignal(config, sharedOrder, opts = {}) {
  const instId = String(sharedOrder?.instId || '').toUpperCase();
  const instType = String(sharedOrder?.instType || 'SWAP').toUpperCase();
  if (!instId) return { skip: '共享订单缺 instId' };

  const side = String(sharedOrder?.side || '').toLowerCase() === 'sell' ? 'sell' : 'buy';
  const isLong = side === 'buy';

  // 跟随者自己的合约规格（含 lotSz/tickSz/ctVal/isSpot/isOption）。
  const spec = contractSpec(config, instType, instId);
  if (!spec.ok) return { skip: `合约规格取不到：${spec.error}` };
  if (spec.isSpot && !isLong) return { skip: '现货只做多：跳过实盘的做空信号' };
  if (spec.isOption && !isLong) return { skip: '期权只做买方：跳过实盘的做空信号' };

  // 跟随者当前价（重算止损止盈与张数用，绝不照抄实盘价格）。
  const lp = lastPrice(config, instId);
  if (!lp.ok || !(Number(lp.last) > 0)) return { skip: `跟随者现价取不到：${lp.error}` };
  const refPrice = Number(lp.last);

  // 策略语义抄实盘：ATR 归一化的 slPct/tpPct 是实盘那根 K 线算出来的，
  // 跟随者直接复用才能复现同一策略；缺省回退到跟随者自己的档位。
  let slPct = Number(sharedOrder.slPct);
  if (!Number.isFinite(slPct) || slPct <= 0) slPct = Number(config.risk?.stopLossPct);
  let tpPct = Number(sharedOrder.tpPct);
  if (!Number.isFinite(tpPct) || tpPct <= 0) tpPct = Number(config.risk?.takeProfitPct);
  const slBasis = sharedOrder.slBasis === 'atr' ? 'atr' : 'pct';
  if (!Number.isFinite(slPct) || slPct <= 0 || !Number.isFinite(tpPct) || tpPct <= 0) {
    return { skip: '跟随者止损止盈百分比不可用' };
  }

  const tickSz = spec.tickSz;
  const stopDistance = refPrice * (slPct / 100);
  const slPx = isLong ? refPrice - stopDistance : refPrice + stopDistance;
  const tpPx = isLong ? refPrice * (1 + tpPct / 100) : refPrice * (1 - tpPct / 100);
  const slTick = roundToTick(slPx, tickSz);
  const tpTick = roundToTick(tpPx, tickSz);
  if (isLong && !(slTick < refPrice && tpTick > refPrice)) {
    return { skip: `跟随者止损止盈价位异常（多单 SL ${slTick} / TP ${tpTick} / 现价 ${refPrice}）` };
  }
  if (!isLong && !(slTick > refPrice && tpTick < refPrice)) {
    return { skip: `跟随者止损止盈价位异常（空单 SL ${slTick} / TP ${tpTick} / 现价 ${refPrice}）` };
  }

  // 张数：按跟随者自己的预算算（关键：绝不照抄实盘张数/金额）。
  const sizingEquity = opts.sizingEquity;
  if (!(Number(sizingEquity) > 0)) return { skip: '跟随者风险基数（额度闸）不可用' };
  const currentNotional = opts.currentNotional || 0;
  const maxMargin = opts.maxMargin != null ? opts.maxMargin : undefined;
  let size;
  if (spec.isOption) {
    const und = underlyingUsdOf(config, instId);
    if (!und.ok) return { skip: `期权标的价取不到：${und.error}` };
    size = computeOptionSize({
      equityUsd: sizingEquity,
      premiumPx: refPrice,
      ctVal: spec.ctVal,
      underlyingPx: und.price,
      positionPct: config.risk?.positionPct,
      riskPerTradePct: config.risk?.riskPerTradePct,
      maxMargin, lotSz: spec.lotSz, minSz: spec.minSz,
    });
  } else {
    size = computeSize({
      equityUsd: sizingEquity,
      price: refPrice,
      ctVal: spec.ctVal,
      positionPct: config.risk?.positionPct,
      leverage: spec.isSpot ? 1 : config.risk?.leverage,
      riskPerTradePct: config.risk?.riskPerTradePct,
      stopLossPct: slPct,
      maxOrderSize: config.risk?.maxOrderSize,
      maxTotalPosition: config.risk?.maxTotalPosition,
      currentNotional,
      maxMargin,
      lotSz: spec.lotSz, minSz: spec.minSz,
    });
  }
  if (size.sz == null) return { skip: `跟随者仓位不足最小张数：${size.reasons?.[size.reasons.length - 1] || ''}` };

  const posSide = (spec.isSpot || spec.isOption) ? 'long' : (sharedOrder.posSide || (isLong ? 'long' : 'short'));
  const partialPct = sharedOrder.partialPct != null ? Number(sharedOrder.partialPct) : null;
  const partialPct2 = sharedOrder.partialPct2 != null ? Number(sharedOrder.partialPct2) : null;

  const signal = {
    instId, instType,
    sector: null,
    strategyId: sharedOrder.strategyId ?? config.strategy?.strategyId ?? null,
    tier: sharedOrder.tier ?? config.strategy?.tier ?? null,
    adaptive: { active: false, syncedFrom: 'live' },
    side,
    posSide,
    tdMode: spec.isSpot ? 'cash' : resolveTdMode(config),
    ordType: spec.isOption ? 'limit' : 'market',
    ...(spec.isOption ? { px: refPrice } : {}),
    sz: size.sz,
    refPrice,
    slTriggerPx: spec.isOption ? null : slTick,
    slOrdPx: spec.isOption ? null : -1,
    tpTriggerPx: spec.isOption ? null : tpTick,
    tpOrdPx: spec.isOption ? null : -1,
    atr: null,
    stopDistance,
    slPct: Number(slPct.toFixed(4)),
    tpPct: Number(tpPct.toFixed(4)),
    slBasis,
    partialPct,
    partialPct2,
    notional: size.notional,
    margin: size.margin,
    leverage: (spec.isSpot || spec.isOption) ? 1 : config.risk?.leverage,
    binding: size.binding,
    reason: `同步跟随实盘 ${orderSyncId(sharedOrder)}`,
    // 跟随者专用：幂等 id，下单成功后由 trader.js 写游标去重。
    _syncId: orderSyncId(sharedOrder),
  };
  return { signal };
}
