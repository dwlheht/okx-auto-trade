// engine/strategy.js
// 策略引擎：把「已选策略 + 档位」翻译成可执行的买卖信号。
//
// 与旧版的区别：
//   旧版是 config.strategy.rules 里手填 { indicator, op, threshold }，靠
//   `okx market indicator` 取数、extractNumber 抽值 —— 实测抽到的是时间戳，
//   且规则无法描述「突破前 N 根高点」「动量扩张」这类条件。
//   现版改为策略库（engine/strategies.js）+ 档位驱动：
//     1) 每个标的只拉一次 K 线（省限频），本地算指标（engine/math.js）
//     2) 按选中的策略规则判断方向，命中后按 ATR 算止损止盈
//     3) 按账户权益 + 档位风控算张数（engine/sizing.js）
//
// 硬约束：只对 SWAP/FUTURES 产出信号；现货/期权即使被塞进来也不会产生信号。
// 空选择（没选策略 / 没选档位）=> 零信号，绝不猜默认策略。
import { market, account } from './okx.js';
import { emit } from './events.js';

// 某个标的在当前环境不被支持时（OKX Code 51001 "Instrument ID doesn't exist"），
// 每轮刷新都会走 candles_error + scan_skips，日志被同一条错误刷屏。
// 这里记住「已报过的 (环境, 标的)」，只在首次记录完整错误，之后返回稳定简短的 skip 原因。
// 网络故障等其它错误不受影响，仍每轮正常上报。
const missingInstrumentSeen = new Set();
export function isMissingInstrumentError(error) {
  const s = String(error || '');
  return s.includes('51001') || /doesn'?t exist/i.test(s) || /Instrument ID/i.test(s);
}
function candleErrorSkip(config, instId, error, bar) {
  const key = `${config?.mode || '?'}:${instId}:${bar || ''}`;
  if (isMissingInstrumentError(error)) {
    if (!missingInstrumentSeen.has(key)) {
      missingInstrumentSeen.add(key);
      emit(config, 'candles_error', { instId, bar, error, note: '标的不存在，首次记录（后续每轮静默跳过）' });
    }
    return '标的不存在（当前环境不支持，已跳过）';
  }
  emit(config, 'candles_error', { instId, bar, error });
  return 'K 线取数失败';
}
// 供测试/切环境时清空去重状态
export function resetMissingInstrumentCache() { missingInstrumentSeen.clear(); }
import { isPending, isAllowedInstType, resolveTdMode, ALLOWED_INST_TYPES } from './config.js';
import {
  ascending, ema, rsi, atr, macd, adx, donchianPrior, bollinger, keltner, sma, obv,
  lastNonNull, prevNonNull,
} from './math.js';
import { selected as selectedStrategy, strategyById, strategyIds, TIER_IDS, normalizeTierId } from './strategies.js';
import { regimeOf, strategyFit, STRATEGY_REGIME, REGIME_TO_FAMILY } from './regime.js';
import {
  shareRole, readSharedDecisions, writeSharedDecisions, forcedDecisionOf,
} from './adaptive-share.js';
import { htfBarOf, htfEnabled } from './config.js';
import { roundToTick } from './indicators.js';
import { computeSize, computeOptionSize } from './sizing.js';

// 引擎内部统一用 1H K 线判断结构，用当前 ticker 作为最新价。
const DEFAULT_BAR = '1H';
const CANDLE_LIMIT = 300; // 足够 200 EMA / 55 唐奇安

// 从 account balance 的一行里解析权益基数。
// 抽成纯函数是为了能离线单测（见 _test_strategy.mjs [7]）。
export function equityOfWith(row) {
  const totalEq = Number(row?.totalEq);
  const details = Array.isArray(row?.details) ? row.details : null;
  if (details) {
    const usdt = details.find((d) => d && d.ccy === 'USDT');
    const usdtEq = Number(usdt?.eq);
    if (Number.isFinite(usdtEq) && usdtEq > 0) {
      return { ok: true, equity: usdtEq, raw: row, basis: 'usdt-detail' };
    }
  }
  if (!Number.isFinite(totalEq)) return { ok: false, equity: null, error: 'totalEq 不可用' };
  return { ok: true, equity: totalEq, raw: row, basis: 'totalEq' };
}

// 读一次账户权益（USDT 计价）。失败返回 null，交调用方降级。
//
// 权益基数优先取 USDT 明细余额（details[ccy=USDT].eq），而不是 OKX 返回的 totalEq。
// 原因：totalEq 是「全部资产按市价折算成 USDT」的总额，会把 BTC/ETH/OKB 等币本位余额
// 一并算进来。模拟盘（sandbox）激活时 OKX 会赠送虚拟币（实测 OKB 100 枚 ≈ 69000 USDT
// 折算），若用 totalEq 当权益，仓位会被放大十几倍，单笔名义超出真实保证金而被交易所拒单。
// 用 USDT 明细作为基数，仓位上限才与「实际能动用的保证金」一致。
// 若 details 里没有 USDT 明细（例如接口裁剪），退回 totalEq。
export function equityOf(config) {
  const res = account.balance(config);
  if (!res.ok) return { ok: false, equity: null, error: res.error };
  let row = Array.isArray(res.data) ? res.data[0] : res.data;
  if (Array.isArray(row?.data)) row = row.data[0];
  return equityOfWith(row);
}

// 合约规格（ctVal/lotSz/minSz/tickSz）。用于张数换算与价格对齐。
export function contractSpec(config, instType, instId) {
  const res = market.instruments(config, instType);
  if (!res.ok) return { ok: false, error: res.error };
  const rows = Array.isArray(res.data) ? res.data : [];
  // 有的返回会包一层 data
  const flat = rows.length && rows[0]?.data ? rows[0].data : rows;
  const hit = flat.find((r) => r && r.instId === instId);
  if (!hit) return { ok: false, error: `未找到合约规格 ${instId}` };
  // 现货 SPOT 的 instruments 里 ctVal 是空串（没有合约面值）：sz 就是币数量。
  // 归一化 ctVal=1（"1 份"=1 币），配合 sizing 传 leverage=1，perContract=px，量纲正确。
  // OPTION 等其它类型仍按原样取 ctVal。
  const t = String(instType).toUpperCase();
  const isSpot = t === 'SPOT';
  const isOption = t === 'OPTION';
  const rawCtVal = hit.ctVal;
  const ctVal = (isSpot && (rawCtVal === '' || rawCtVal == null)) ? 1 : Number(rawCtVal);
  return {
    ok: true,
    isSpot,
    isOption,
    ctVal,
    ctValCcy: hit.ctValCcy,
    lotSz: Number(hit.lotSz),
    minSz: Number(hit.minSz),
    tickSz: Number(hit.tickSz),
    maxLever: Number(hit.lever),
  };
}

// 期权权利金以标的币计价（反向合约），折算成 USDT 需要标的现货价。
// ETH-USD-261225-2000-C → 标的 ETH → 取 ETH-USDT 的 last。
export function underlyingUsdOf(config, instId) {
  const m = /^([A-Z0-9]+)-/.exec(String(instId || '').toUpperCase());
  if (!m) return { ok: false, error: `无法从 ${instId} 解析标的币` };
  const pair = `${m[1]}-USDT`;
  const res = market.ticker(config, pair);
  if (!res.ok) return { ok: false, error: res.error };
  const row = Array.isArray(res.data) ? res.data[0] : (res.data?.data?.[0] ?? res.data);
  const px = Number(row?.last);
  if (!Number.isFinite(px) || px <= 0) return { ok: false, error: `${pair} 最新价不可用` };
  return { ok: true, price: px, pair };
}

// 取最新价（ticker.last）。
export function lastPrice(config, instId) {
  const res = market.ticker(config, instId);
  if (!res.ok) return { ok: false, error: res.error };
  const row = Array.isArray(res.data) ? res.data[0] : res.data;
  const r = Array.isArray(row?.data) ? row.data[0] : row;
  const last = Number(r?.last);
  if (!Number.isFinite(last)) return { ok: false, error: 'ticker.last 不可用' };
  return { ok: true, last };
}

// ---------------------------------------------------------------------------
// 三种策略的判定核心
// 输入：本地已算好的指标 + 有序 K 线；输出：{ side, reason } 或 null
// ---------------------------------------------------------------------------

function evalDonchian(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const up = ind.donchianUpper[i];
  const lo = ind.donchianLower[i];
  if (up == null || lo == null) return null;

  // 用「已收盘」K 线判断，避免盘中假突破
  if (c.close > up) {
    return {
      side: 'buy', posSide: 'long',
      reason: `收盘 ${c.close} > 前 ${p.entryN} 根最高 ${up.toFixed(4)}（唐奇安上轨突破）`,
      refPrice: c.close,
    };
  }
  if (c.close < lo) {
    return {
      side: 'sell', posSide: 'short',
      reason: `收盘 ${c.close} < 前 ${p.entryN} 根最低 ${lo.toFixed(4)}（唐奇安下轨突破）`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalEmaPullback(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const fast = ind.emaFast[i];
  const slow = ind.emaSlow[i];
  const r = ind.rsi[i];
  if (fast == null || slow == null || r == null) return null;

  const upTrend = fast > slow && c.close > slow;
  const downTrend = fast < slow && c.close < slow;
  if (!upTrend && !downTrend) return null;

  if (upTrend && r <= p.pullbackRsi) {
    return {
      side: 'buy', posSide: 'long',
      reason: `EMA${p.emaFast}(${fast.toFixed(2)}) > EMA${p.emaSlow}(${slow.toFixed(2)})，价 ${c.close} 在慢线之上，RSI ${r.toFixed(1)} ≤ ${p.pullbackRsi}（回调到可进场位置）`,
      refPrice: c.close,
    };
  }
  if (downTrend && r >= 100 - p.pullbackRsi) {
    return {
      side: 'sell', posSide: 'short',
      reason: `EMA${p.emaFast}(${fast.toFixed(2)}) < EMA${p.emaSlow}(${slow.toFixed(2)})，价 ${c.close} 在慢线之下，RSI ${r.toFixed(1)} ≥ ${100 - p.pullbackRsi}（反弹到可进场位置）`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalMacdMomentum(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const dif = ind.dif[i];
  const dea = ind.dea[i];
  const h = ind.hist[i];
  const hPrev = prevNonNull(ind.hist.slice(0, i));
  const a = ind.adx[i];
  if (dif == null || dea == null || h == null || a == null) return null;

  // 强度门槛：ADX 不足视为震荡，不开仓
  if (a < p.adxMin) return null;

  const expanding = hPrev != null && Math.abs(h) > Math.abs(hPrev);
  if (!expanding) return null;

  if (dif > dea && h > 0) {
    return {
      side: 'buy', posSide: 'long',
      reason: `DIF ${dif.toFixed(3)} > DEA ${dea.toFixed(3)}，柱 ${h.toFixed(3)} 较上根扩张，ADX ${a.toFixed(1)} ≥ ${p.adxMin}`,
      refPrice: c.close,
    };
  }
  if (dif < dea && h < 0) {
    return {
      side: 'sell', posSide: 'short',
      reason: `DIF ${dif.toFixed(3)} < DEA ${dea.toFixed(3)}，柱 ${h.toFixed(3)} 较上根扩张，ADX ${a.toFixed(1)} ≥ ${p.adxMin}`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalBollingerReversion(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const up = ind.bbUpper[i];
  const lo = ind.bbLower[i];
  const mid = ind.bbMiddle[i];
  const r = ind.rsi[i];
  const a = ind.adx[i];
  if (up == null || lo == null || mid == null || r == null || a == null) return null;

  // 趋势段不接刀：ADX 高于上限说明已经在单边里，均值回归会逆势
  if (a >= p.adxMax) return null;

  if (c.close <= lo && r <= p.rsiOversold) {
    return {
      side: 'buy', posSide: 'long',
      reason: `收盘 ${c.close} ≤ 布林下轨 ${lo.toFixed(4)}，RSI ${r.toFixed(1)} ≤ ${p.rsiOversold}，ADX ${a.toFixed(1)} < ${p.adxMax}（震荡区间超卖回归）`,
      refPrice: c.close,
    };
  }
  if (c.close >= up && r >= 100 - p.rsiOversold) {
    return {
      side: 'sell', posSide: 'short',
      reason: `收盘 ${c.close} ≥ 布林上轨 ${up.toFixed(4)}，RSI ${r.toFixed(1)} ≥ ${100 - p.rsiOversold}，ADX ${a.toFixed(1)} < ${p.adxMax}（震荡区间超买回归）`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalDualMaCross(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const f = ind.emaFast[i];
  const s = ind.emaSlow[i];
  const fPrev = ind.emaFast[i - 1];
  const sPrev = ind.emaSlow[i - 1];
  const a = ind.adx[i];
  if (f == null || s == null || fPrev == null || sPrev == null || a == null) return null;

  if (a < p.adxMin) return null;

  const goldenCross = fPrev <= sPrev && f > s;
  const deathCross = fPrev >= sPrev && f < s;

  if (goldenCross) {
    return {
      side: 'buy', posSide: 'long',
      reason: `EMA${p.fastN}(${f.toFixed(2)}) 上穿 EMA${p.slowN}(${s.toFixed(2)})，ADX ${a.toFixed(1)} ≥ ${p.adxMin}（金叉）`,
      refPrice: c.close,
    };
  }
  if (deathCross) {
    return {
      side: 'sell', posSide: 'short',
      reason: `EMA${p.fastN}(${f.toFixed(2)}) 下穿 EMA${p.slowN}(${s.toFixed(2)})，ADX ${a.toFixed(1)} ≥ ${p.adxMin}（死叉）`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalVolumeBreakout(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const up = ind.donchianUpper[i];
  const lo = ind.donchianLower[i];
  const volMa = ind.volMa[i];
  if (up == null || lo == null || volMa == null || volMa <= 0) return null;

  // 量能是硬条件：缩量突破一律不做
  if (!(c.vol > p.volMult * volMa)) return null;

  if (c.close > up) {
    return {
      side: 'buy', posSide: 'long',
      reason: `收盘 ${c.close} > 前 ${p.entryN} 根最高 ${up.toFixed(4)}，量 ${c.vol} > ${p.volMult} × 均量 ${volMa.toFixed(0)}（放量向上突破）`,
      refPrice: c.close,
    };
  }
  if (c.close < lo) {
    return {
      side: 'sell', posSide: 'short',
      reason: `收盘 ${c.close} < 前 ${p.entryN} 根最低 ${lo.toFixed(4)}，量 ${c.vol} > ${p.volMult} × 均量 ${volMa.toFixed(0)}（放量向下突破）`,
      refPrice: c.close,
    };
  }
  return null;
}

function evalKeltnerBreakout(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const up = ind.kcUpper[i];
  const lo = ind.kcLower[i];
  const a = ind.adx[i];
  if (up == null || lo == null || a == null) return null;

  if (a < p.adxMin) return null;

  if (c.close > up) {
    return {
      side: 'buy', posSide: 'long',
      reason: `收盘 ${c.close} > 肯特纳上轨 ${up.toFixed(4)}，ADX ${a.toFixed(1)} ≥ ${p.adxMin}（波动扩张向上）`,
      refPrice: c.close,
    };
  }
  if (c.close < lo) {
    return {
      side: 'sell', posSide: 'short',
      reason: `收盘 ${c.close} < 肯特纳下轨 ${lo.toFixed(4)}，ADX ${a.toFixed(1)} ≥ ${p.adxMin}（波动扩张向下）`,
      refPrice: c.close,
    };
  }
  return null;
}

// 多因子趋势组合 = 跨「类别」投票制（2026-12-02 重构）。
// 旧版 4 个子策略全是趋势跟随族（donchian/macd/dualMa/keltner），高度同源：
// 历史 4435 条信号全部是 N/0 单边票、从未出现分歧票 → 投票退化成"N 个同向趋势因子"，
// 没有独立信息。新版把投票成员换成「跨类别」的正交因子，每类最多 1 票：
//   [趋势] donchian 突破、[动量] MACD、[量能] OBV 方向、[波动] 布林带宽压缩后扩张、[均值回归] RSI 极端反转
// 要求：同向票数 ≥ voteThreshold 且 净胜 ≥ voteMinNet，且必须有 ≥2 个不同类别投同向票（crossFamilyMin），
// 从机制上杜绝"一类因子重复计数"。分歧票（多空同时有票）会被 net 门槛自然过滤。
function evalMultiFactorTrend(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const th = p.voteThreshold || 2;
  const minNet = p.voteMinNet || 1;
  const crossMin = p.crossFamilyMin || 2;
  const adxMin = p.adxMin || 22;
  const a = ind.adx?.[i];

  // 每个「类别」投一票：+1 多 / -1 空 / 0 弃权，并记录类别名用于去重。
  const ballots = [];
  // 类别1 趋势：donchian 突破
  const up = ind.donchianUpper?.[i], lo = ind.donchianLower?.[i];
  if (up != null && lo != null) ballots.push({ family: 'trend', v: c.close > up ? 1 : c.close < lo ? -1 : 0 });
  // 类别2 动量：MACD 柱扩张 + 方向（ADX≥门槛）
  const h = ind.hist?.[i], hPrev = prevNonNull((ind.hist || []).slice(0, i));
  const dif = ind.dif?.[i], dea = ind.dea?.[i];
  if (h != null && hPrev != null && dif != null && dea != null && a != null) {
    const ok = a >= adxMin && Math.abs(h) > Math.abs(hPrev);
    ballots.push({ family: 'momentum', v: ok && dif > dea && h > 0 ? 1 : ok && dif < dea && h < 0 ? -1 : 0 });
  }
  // 类别3 量能：OBV 斜率方向（独立于价格趋势）
  const obvSlope = ind.obvSlope?.[i];
  if (obvSlope != null) {
    const eps = (p.obvEps ?? 0.001) * (ind.volMa?.[i] || 1);
    ballots.push({ family: 'volume', v: obvSlope > eps ? 1 : obvSlope < -eps ? -1 : 0 });
  }
  // 类别4 波动：布林带宽压缩后，收盘突破唐奇安通道（蓄势→扩张）
  const bw = ind.bandwidth?.[i];
  if (bw != null && bw <= (p.squeezePct ?? 8) && up != null && lo != null) {
    ballots.push({ family: 'volatility', v: c.close > up ? 1 : c.close < lo ? -1 : 0 });
  }
  // 类别5 均值回归：RSI 极端后拐头（与趋势类天然反向，提供真正的分歧信息）
  const rsiNow = ind.rsi?.[i], rsiPrev = ind.rsi?.[i - 1];
  if (rsiNow != null && rsiPrev != null && a != null && a < (p.adxMaxForReversion ?? 25)) {
    const os = p.rsiOversold ?? 30;
    ballots.push({ family: 'reversion', v: rsiPrev <= os && rsiNow > rsiPrev ? 1
      : rsiPrev >= 100 - os && rsiNow < rsiPrev ? -1 : 0 });
  }

  const votes = ballots.filter((b) => b.v !== 0);
  const buyBallots = votes.filter((b) => b.v === 1);
  const sellBallots = votes.filter((b) => b.v === -1);
  const buy = buyBallots.length, sell = sellBallots.length;
  const buyFamilies = new Set(buyBallots.map((b) => b.family)).size;
  const sellFamilies = new Set(sellBallots.map((b) => b.family)).size;
  const families = votes.map((b) => b.family).join(',') || '无';

  if (buy >= th && buy - sell >= minNet && buyFamilies >= crossMin) {
    return {
      side: 'buy', posSide: 'long',
      reason: `多因子投票(跨类)：多 ${buy} 票/${buyFamilies} 类 / 空 ${sell} 票（≥${th} 票且净胜≥${minNet}且≥${crossMin}类），ADX ${a?.toFixed(1)}，类别[${families}]`,
      refPrice: c.close,
    };
  }
  if (sell >= th && sell - buy >= minNet && sellFamilies >= crossMin) {
    return {
      side: 'sell', posSide: 'short',
      reason: `多因子投票(跨类)：空 ${sell} 票/${sellFamilies} 类 / 多 ${buy} 票（≥${th} 票且净胜≥${minNet}且≥${crossMin}类），ADX ${a?.toFixed(1)}，类别[${families}]`,
      refPrice: c.close,
    };
  }
  return null;
}

// S9 波动率压缩蓄势突破：带宽 ≤ squeezePct（压缩）后，收盘突破唐奇安通道进场。
function evalVolatilitySqueeze(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const bw = ind.bandwidth?.[i];
  const up = ind.donchianUpper?.[i], lo = ind.donchianLower?.[i];
  if (bw == null || up == null || lo == null) return null;
  const prevBw = ind.bandwidth?.[i - 1];
  if (bw > (p.squeezePct ?? 6)) return null; // 带宽未压缩，不追
  if (prevBw != null && bw > prevBw) return null; // 带宽已开始扩张，等突破确认
  if (c.close > up) return { side: 'buy', posSide: 'long', reason: `波动率压缩(带宽${bw.toFixed(1)}%)后向上突破 ${up.toFixed(4)}`, refPrice: c.close };
  if (c.close < lo) return { side: 'sell', posSide: 'short', reason: `波动率压缩(带宽${bw.toFixed(1)}%)后向下跌破 ${lo.toFixed(4)}`, refPrice: c.close };
  return null;
}

// S10 量能能量突破：量比 ≥ volRatio 且 OBV 斜率方向一致。
function evalVolumeEnergy(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  if (!candles[i]) return null;
  const ratio = ind.volRatio?.[i];
  const slope = ind.obvSlope?.[i];
  if (ratio == null || slope == null || ratio < (p.volRatio ?? 1.6)) return null;
  const eps = (p.obvEps ?? 0.001) * (ind.volMa?.[i] || 1);
  if (slope > eps) return { side: 'buy', posSide: 'long', reason: `量比${ratio.toFixed(2)}且OBV能量上行(斜率${slope.toFixed(0)})`, refPrice: candles[i].close };
  if (slope < -eps) return { side: 'sell', posSide: 'short', reason: `量比${ratio.toFixed(2)}且OBV能量下行(斜率${slope.toFixed(0)})`, refPrice: candles[i].close };
  return null;
}

// S11 RSI 极端反转：RSI 触极端后拐头 + ADX 上限过滤强趋势。
function evalRsiExtreme(ctx, p) {
  const { candles, ind } = ctx;
  const i = candles.length - 1;
  const c = candles[i];
  if (!c) return null;
  const r = ind.rsi?.[i], rPrev = ind.rsi?.[i - 1], a = ind.adx?.[i];
  if (r == null || rPrev == null || a == null || a >= (p.adxMax ?? 26)) return null;
  const os = p.oversold ?? 25;
  if (rPrev <= os && r > rPrev) return { side: 'buy', posSide: 'long', reason: `RSI 超卖(${rPrev.toFixed(1)})后拐头至${r.toFixed(1)}，ADX${a.toFixed(1)}<${p.adxMax}`, refPrice: c.close };
  if (rPrev >= 100 - os && r < rPrev) return { side: 'sell', posSide: 'short', reason: `RSI 超买(${rPrev.toFixed(1)})后拐头至${r.toFixed(1)}，ADX${a.toFixed(1)}<${p.adxMax}`, refPrice: c.close };
  return null;
}

const EVALUATORS = {
  'donchian-breakout': evalDonchian,
  'ema-trend-pullback': evalEmaPullback,
  'macd-momentum': evalMacdMomentum,
  'bollinger-reversion': evalBollingerReversion,
  'dual-ma-cross': evalDualMaCross,
  'volume-breakout': evalVolumeBreakout,
  'keltner-breakout': evalKeltnerBreakout,
  'multi-factor-trend': evalMultiFactorTrend,
  'volatility-squeeze': evalVolatilitySqueeze,
  'volume-energy': evalVolumeEnergy,
  'rsi-extreme': evalRsiExtreme,
};

// 按策略算所需指标（只算用得到的）。
function buildIndicators(strategyId, candles, p) {
  const closes = candles.map((c) => c.close);
  const ind = { closes };
  if (strategyId === 'donchian-breakout') {
    const d = donchianPrior(candles, p.entryN);
    ind.donchianUpper = d.upper;
    ind.donchianLower = d.lower;
  } else if (strategyId === 'ema-trend-pullback') {
    ind.emaFast = ema(closes, p.emaFast);
    ind.emaSlow = ema(closes, p.emaSlow);
    ind.rsi = rsi(closes, p.rsiPeriod);
  } else if (strategyId === 'macd-momentum') {
    const m = macd(closes, p.macdFast, p.macdSlow, p.macdSignal);
    ind.dif = m.dif; ind.dea = m.dea; ind.hist = m.hist;
    ind.adx = adx(candles, p.adxPeriod).adx;
  } else if (strategyId === 'bollinger-reversion') {
    const bb = bollinger(closes, p.bbPeriod, p.bbMult);
    ind.bbUpper = bb.upper; ind.bbMiddle = bb.middle; ind.bbLower = bb.lower;
    ind.rsi = rsi(closes, p.rsiPeriod);
    ind.adx = adx(candles, p.adxPeriod).adx;
  } else if (strategyId === 'dual-ma-cross') {
    ind.emaFast = ema(closes, p.fastN);
    ind.emaSlow = ema(closes, p.slowN);
    ind.adx = adx(candles, p.adxPeriod).adx;
  } else if (strategyId === 'volume-breakout') {
    const d = donchianPrior(candles, p.entryN);
    ind.donchianUpper = d.upper;
    ind.donchianLower = d.lower;
    ind.volMa = sma(candles.map((c) => c.vol), p.volPeriod);
  } else if (strategyId === 'keltner-breakout') {
    const kc = keltner(candles, closes, p.kcPeriod, p.kcMult);
    ind.kcUpper = kc.upper; ind.kcMiddle = kc.middle; ind.kcLower = kc.lower;
    ind.adx = adx(candles, p.adxPeriod).adx;
  } else if (strategyId === 'multi-factor-trend') {
    // 跨类别投票制：趋势(donchian)/动量(MACD)/量能(OBV)/波动(布林带宽)/均值回归(RSI) 各一票。
    const d = donchianPrior(candles, p.voteDonchianN || 25);
    ind.donchianUpper = d.upper;
    ind.donchianLower = d.lower;
    const m = macd(closes, p.macdFast || 12, p.macdSlow || 26, p.macdSignal || 9);
    ind.dif = m.dif; ind.dea = m.dea; ind.hist = m.hist;
    ind.adx = adx(candles, p.adxPeriod || 14).adx;
    ind.rsi = rsi(closes, p.rsiPeriod || 14);
    // 量能：OBV 斜率（近 obvSlopeN 根变化率）+ 均量（供 eps 归一化）
    const obvSeries = obv(candles);
    const slopeN = p.obvSlopeN || 5;
    ind.obvSlope = obvSeries.map((_, j) => (j >= slopeN ? obvSeries[j] - obvSeries[j - slopeN] : null));
    ind.volMa = sma(candles.map((c) => c.vol), p.volPeriod || 20);
    // 波动：布林带宽 = (上轨−下轨)/中轨 ×100（百分比）
    const bb = bollinger(closes, p.bbPeriod || 20, p.bbMult || 2);
    ind.bandwidth = bb.upper.map((u, j) => (u != null && bb.middle[j] > 0 ? ((u - bb.lower[j]) / bb.middle[j]) * 100 : null));
  } else if (strategyId === 'volatility-squeeze') {
    const bb = bollinger(closes, p.bbPeriod, p.bbMult);
    ind.bandwidth = bb.upper.map((u, j) => (u != null && bb.middle[j] > 0 ? ((u - bb.lower[j]) / bb.middle[j]) * 100 : null));
    const d = donchianPrior(candles, p.breakN);
    ind.donchianUpper = d.upper; ind.donchianLower = d.lower;
  } else if (strategyId === 'volume-energy') {
    ind.volMa = sma(candles.map((c) => c.vol), p.volPeriod);
    ind.volRatio = candles.map((c, j) => (ind.volMa[j] > 0 ? c.vol / ind.volMa[j] : null));
    const obvSeries = obv(candles);
    const slopeN = p.obvSlopeN || 5;
    ind.obvSlope = obvSeries.map((_, j) => (j >= slopeN ? obvSeries[j] - obvSeries[j - slopeN] : null));
  } else if (strategyId === 'rsi-extreme') {
    ind.rsi = rsi(closes, p.rsiPeriod);
    ind.adx = adx(candles, p.adxPeriod).adx;
  }
  ind.atr = atr(candles, p.atrPeriod);
  return ind;
}

// ---------------------------------------------------------------------------
// 自适应选策略（adaptive）：按「每个币种自己的走势」挑策略，趋势/震荡两池切换。
// ---------------------------------------------------------------------------
//   trending → 趋势池：当前策略若为趋势型就沿用，否则用海龟突破作默认趋势策略
//   ranging  → 布林带均值回归（策略库里唯一的震荡型策略）
//   mixed / 诊断不可用 → 沿用当前策略（fail-safe，绝不因自适应漏掉原本的信号）
// 档位始终沿用 config.strategy.tier（用户选的「统一当前档位」）；
// 任何异常返回 null（沿用当前策略）。纯函数，不写盘、不下单。
const ADAPTIVE_TREND_STRATEGY = 'donchian-breakout';
const ADAPTIVE_RANGE_STRATEGY = 'bollinger-reversion';
// 行情对应策略池（从 STRATEGY_REGIME 派生，与 strategies.js 自动保持一致）。
// 2026-12-02 扩为四态：trend 趋势 / range 震荡 / squeeze 蓄势 / volatile 急变。
const ADAPTIVE_POOLS = Object.freeze({
  trend: strategyIds().filter((id) => STRATEGY_REGIME[id] === 'trend'),
  range: strategyIds().filter((id) => STRATEGY_REGIME[id] === 'range'),
  squeeze: strategyIds().filter((id) => STRATEGY_REGIME[id] === 'squeeze'),
  volatile: strategyIds().filter((id) => STRATEGY_REGIME[id] === 'volatile'),
});
// 兼容旧引用（单测/外部可能按名取）
const ADAPTIVE_TREND_POOL = ADAPTIVE_POOLS.trend;
const ADAPTIVE_RANGE_POOL = ADAPTIVE_POOLS.range;
// 粘性参数：候选要连续 SWITCH_STREAK 轮有信号才上位；切换后锁定 LOCK_ROUNDS 轮不换。
// 目的：避免每 10 秒因「哪个策略此刻信号强」来回跳，导致同一标的反复开平、白亏手续费。
const ADAPTIVE_SWITCH_STREAK = 2;
const ADAPTIVE_LOCK_ROUNDS = 6;
// 每个标的独立维护自适应状态（tradeLoop 在单进程内 setInterval，状态跨轮保留）。
const ADAPTIVE_STATE = new Map();

function packAdaptive(chosenId, tier) {
  const strategy = strategyById(chosenId);
  if (!strategy || !strategy.tiers?.[tier]) return null;
  return { strategy, tier, params: { ...strategy.tiers[tier] } };
}

// 轻量探测：用当前 K 线判断某策略此刻是否出方向信号（只算方向，不算仓位/止损，无副作用、不写盘）。
function probeSignal(strategyId, tier, candles) {
  const strategy = strategyById(strategyId);
  const params = strategy?.tiers?.[tier];
  const evaluate = EVALUATORS[strategyId];
  if (!strategy || !params || !evaluate) return false;
  try {
    const ind = buildIndicators(strategyId, candles, params);
    return !!evaluate({ candles, ind }, params);
  } catch (_) {
    return false;
  }
}

// 自适应选「当下最优」策略：
//   - 行情池内逐个探测：当前策略有信号 → 保持（不折腾）；当前无信号、别的策略连续 N 轮有信号 → 切换；
//   - 切换后锁定 M 轮，避免抖动；全都没信号 / mixed / 诊断不可用 / 异常 → 沿用当前（fail-safe，绝不漏原本信号）；
//   - 档位始终沿用用户选的 tier。纯计算、不写盘、不下单。
//   兼容旧的两参数调用（离线单测）：无 instId/candles 时退回旧的「按 regime 选池」简单逻辑。
export function adaptiveStrategy(config, regimeInfo, instId, candles) {
  try {
    const tier = normalizeTierId(config.strategy?.tier);
    if (!TIER_IDS.includes(tier)) return null;
    const currentId = config.strategy?.strategyId;
    if (!strategyById(currentId)?.tiers?.[tier]) return null;

    const regime = regimeInfo?.regime;
    const family = REGIME_TO_FAMILY[regime] || null;
    const pool = family ? ADAPTIVE_POOLS[family] : null;

    // 无标的标识 / K 线不足 / mixed / 非四态 → 退回旧逻辑（沿用或按 family 默认策略）
    if (!instId || !Array.isArray(candles) || candles.length < 60 || !pool) {
      const defaultByFamily = { trend: ADAPTIVE_TREND_STRATEGY, range: ADAPTIVE_RANGE_STRATEGY, squeeze: 'volatility-squeeze', volatile: 'volume-energy' };
      const chosenId = family ? (defaultByFamily[family] || currentId)
        : (STRATEGY_REGIME[currentId] === 'trend' ? currentId : ADAPTIVE_TREND_STRATEGY);
      return packAdaptive(chosenId, tier);
    }

    // 取/初始化该标的自适应状态；配置或行情变了就重置（用户改策略/档位、regime 切换都重新评估）
    let st = ADAPTIVE_STATE.get(instId);
    if (!st || st.baseId !== currentId || st.tier !== tier || st.regime !== regime) {
      st = { baseId: currentId, chosenId: currentId, candId: null, candStreak: 0, lock: 0, tier, regime };
      ADAPTIVE_STATE.set(instId, st);
    }
    if (st.lock > 0) st.lock -= 1;

    if (st.lock === 0) {
      const hits = pool.filter((id) => probeSignal(id, tier, candles));
      if (hits.includes(st.chosenId)) {
        // 当前选中策略仍有信号 → 保持，清候选计数（不因别人信号更强而乱跳）
        st.candId = null; st.candStreak = 0;
      } else if (hits.length) {
        // 当前无信号、池内别的策略有信号 → 累计候选，连续 N 轮才切
        const top = hits[0];
        if (top === st.candId) st.candStreak += 1;
        else { st.candId = top; st.candStreak = 1; }
        if (st.candStreak >= ADAPTIVE_SWITCH_STREAK) {
          st.chosenId = top; st.candId = null; st.candStreak = 0; st.lock = ADAPTIVE_LOCK_ROUNDS;
        }
      } else {
        // 全都没信号 → 保持当前（fail-safe）
        st.candId = null; st.candStreak = 0;
      }
    }
    return packAdaptive(st.chosenId, tier) || packAdaptive(currentId, tier);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 信号状态化去重：同一「标的+策略+档位+方向」的信号持续存在时只 emit 一次。
// 背景：tradeLoop 每 3 秒扫描一次，持仓期间同一信号被重复 emit，events.jsonl
// 膨胀到几十万行。下单安全靠 position.decide() 的台账守卫，不依赖事件；
// 因此只对事件 emit 去重，evaluateWithCandles 每轮仍 return signal，
// 被风控/预算/AI 否决的信号下一轮仍会重试（绝不因去重漏掉恢复后的下单）。
// ---------------------------------------------------------------------------
const SIGNAL_STATE = new Map(); // key -> 上次 emit 的信号快照（当前活跃信号）
export function resetSignalState() { SIGNAL_STATE.clear(); }

// 身份签名：只含稳定字段，绝不含 refPrice/atr/sz/notional/margin/adx/partialPct/ts 等每轮噪声，
// 否则去重失效。加 tdMode/slBasis 以覆盖交易模式/止损基准切换。
export function signalKey(signal) {
  return [
    signal.instId, signal.instType, signal.strategyId, signal.tier,
    signal.posSide, signal.tdMode, signal.slBasis,
  ].join('|');
}

// ---------------------------------------------------------------------------
// 单标的求信号：拉 K 线 → 算指标 → 判方向 → 组止损止盈 → 算张数
// ---------------------------------------------------------------------------

// 纯计算部分：给定「最新在前」的 K 线，产出信号或 { skip }。
// 单独导出是为了能离线单测（不连网），也方便以后做回测。
export function evaluateWithCandles(config, inst, newestFirst, opts = {}) {
  let sel = selectedStrategy(config);
  if (!sel) return { skip: '未选择策略或档位（strategy.strategyId / strategy.tier）' };
  if (!isAllowedInstType(inst.instType)) {
    return { skip: `交易范围限制：${inst.instType} 不在 ${ALLOWED_INST_TYPES.join('/')} 内` };
  }

  if (!Array.isArray(newestFirst) || newestFirst.length < 60) {
    return { skip: `K 线不足（${newestFirst?.length ?? 0} 根）` };
  }

  // 判断结构用「已收盘」K 线：丢掉最新那根未收盘的
  const candles = ascending(newestFirst.filter((c) => c.confirmed));
  if (candles.length < 60) return { skip: `已收盘 K 线不足（${candles.length} 根）` };

  // 行情诊断（adaptive 与 regimeFilter 共用同一份结果，不额外取数）。
  const regimeInfo = regimeOf(candles);
  // 实际用于 regimeFilter 的行情口径：默认本地算；reader(demo) 跟随 live 时会被覆盖。
  let effectiveRegime = regimeInfo;

  // 自适应模式：按本币种的走势切换策略（K 线已就绪，不增加任何取数）。
  // 诊断不可用时沿用当前策略；只有真正换了策略才记录，便于事件流水追溯。
  // 跨盘共享（adaptiveShared）：live 写决策、demo 跟随，保证两盘运行时策略一致。
  let adaptiveUsed = null;
  if (config.strategy?.adaptive === true) {
    if (regimeInfo.ok) {
      const chosen = adaptiveStrategy(config, regimeInfo, inst.instId, candles);
      if (chosen && chosen.strategy.id !== config.strategy?.strategyId) {
        adaptiveUsed = {
          id: chosen.strategy.id,
          regime: regimeInfo.regime,
          adx: Number(regimeInfo.adx.toFixed(1)),
        };
        sel = chosen;
      }

      // 跨盘共享：reader(demo) 强制跟随 live 的选择与行情口径；
      // writer(live) 收集本轮决策（含 regime），供 demo 跟随，避免临界点两盘分叉。
      const sharedEnabled = config.strategy?.adaptiveShared === true;
      const role = sharedEnabled ? shareRole(config) : 'off';
      if (role === 'reader' && opts.sharedRead) {
        const forced = forcedDecisionOf(opts.sharedRead, inst.instId);
        if (forced) {
          // 用 live 的行情口径覆盖本地，使 regimeFilter 判定也与 live 一致。
          effectiveRegime = {
            ok: true,
            regime: forced.regime,
            adx: Number(forced.adx),
            direction: regimeInfo.direction,
            atrPct: regimeInfo.atrPct,
          };
          if (forced.chosenId !== sel.strategy.id) {
            const adopted = packAdaptive(forced.chosenId, normalizeTierId(config.strategy?.tier));
            if (adopted) {
              adaptiveUsed = {
                id: forced.chosenId,
                regime: forced.regime,
                adx: Number(forced.adx),
                adoptedFrom: 'live',
              };
              sel = adopted;
            }
          }
        }
      }
      if (role === 'writer' && opts.sharedDecisions instanceof Map) {
        opts.sharedDecisions.set(inst.instId, {
          chosenId: sel.strategy.id,
          regime: regimeInfo.regime,
          adx: Number(regimeInfo.adx.toFixed(1)),
          at: Date.now(),
        });
      }

      // 每次诊断都记一条决策（含未切换），方便事件流里追溯每个币种的判断依据
      emit(config, 'adaptive_decision', {
        instId: inst.instId,
        // reader 跟随 live 时展示 live 的行情口径，使两盘事件完全一致、便于核对。
        regime: effectiveRegime.regime ?? regimeInfo.regime,
        adx: Number((effectiveRegime.adx ?? regimeInfo.adx).toFixed(1)),
        chosen: sel.strategy.id,
        switched: !!adaptiveUsed,
        adoptedFrom: adaptiveUsed?.adoptedFrom || null,
        role,
      });
    }
  }

  const { strategy, params: p } = sel;

  // 行情硬过滤（独立于 adaptive 的开关）：策略与当前行情明确不相容时拒单，
  // 从源头避免"震荡市跑趋势策略"这类低质量信号。落在信号生成层，复用上面已算好的
  // regimeInfo，零额外取数，trader 层无需改动。
  // fail-open：诊断不可用（!ok）与 mixed（fit=neutral）均放行——这是策略择时，
  // 不属于资金安全红线；且中性区各策略自带 adxMin 已在策略层把关。
  // fail-closed 仅在明确 poor（trending+range 或 ranging+trend）时触发。
  if (config.strategy?.regimeFilter === true && effectiveRegime.ok) {
    const fit = strategyFit(strategy.id, effectiveRegime);
    if (fit.fit === 'poor') {
      emit(config, 'regime_filtered', {
        instId: inst.instId,
        strategyId: strategy.id,
        regime: effectiveRegime.regime,
        adx: Number(effectiveRegime.adx.toFixed(1)),
        reason: fit.reason,
      });
      return { skip: `行情硬过滤：${fit.reason}` };
    }
  }

  const evaluate = EVALUATORS[strategy.id];
  if (!evaluate) return { skip: `未知策略 ${strategy.id}` };

  // 指标
  const ind = buildIndicators(strategy.id, candles, p);
  const ctx = { candles, ind };

  // 方向
  const hit = evaluate(ctx, p);
  if (!hit) return { skip: null }; // 条件不满足，正常无信号

  // 多时间框架共振过滤：HTF 趋势与信号方向不一致时拒绝（只对「启用共振」时生效）
  if (opts.htfTrend) {
    const isLong = hit.side === 'buy';
    if ((isLong && opts.htfTrend !== 'up') || (!isLong && opts.htfTrend !== 'down')) {
      return { skip: `HTF 趋势（${opts.htfTrend}）与信号方向（${isLong ? '多' : '空'}）不一致，跳过` };
    }
  }

  // 止损止盈：都按风控档位的百分比从开仓价算，再对齐 tickSz。
  // （止损原本用 ATR，改成百分比后与 sizing 的单笔风险口径一致，也能同步到已有仓位。）
  const atrNow = lastNonNull(ind.atr);
  if (atrNow == null || atrNow <= 0) return { skip: 'ATR 不可用' };

  const spec = opts.spec || contractSpec(config, inst.instType, inst.instId);
  if (!spec.ok) return { skip: `合约规格取不到：${spec.error}` };
  const tickSz = spec.tickSz;

  const refPrice = hit.refPrice;
  // 止损：按风控档位的「止损 %」从开仓价算（与算张数用的 stopLossPct 同一口径，
  // 这样改配置能同步到已有仓位）。ATR 只用于记录波动率，不再决定止损位。
  const slPctCfg = Number(config.risk?.stopLossPct);
  if (!Number.isFinite(slPctCfg) || slPctCfg <= 0) return { skip: 'stopLossPct 不可用' };

  // 止损百分比：默认用配置的固定值；开 slAtrMult（>0）时改为「k × 当前 ATR%」，
  // 并按 slAtrMinPct / slAtrMaxPct 夹紧，避免异常波动把止损放到离谱位置。
  // ATR 越大 -> 止损越宽（低波动币如 BTC 会自动收紧，高波动币自动放宽）。
  const atrMult = Number(config.risk?.slAtrMult);
  let slPct = slPctCfg;
  let slBasis = 'pct';
  if (Number.isFinite(atrMult) && atrMult > 0) {
    const atrPct = (atrNow / refPrice) * 100;
    if (!Number.isFinite(atrPct) || atrPct <= 0) return { skip: `ATR% 异常（${atrPct}）` };
    const lo = Number(config.risk?.slAtrMinPct);
    const hi = Number(config.risk?.slAtrMaxPct);
    const minPct = Number.isFinite(lo) && lo > 0 ? lo : 1.0;
    const maxPct = Number.isFinite(hi) && hi > 0 ? hi : 8.0;
    slPct = Math.min(maxPct, Math.max(minPct, atrMult * atrPct));
    slBasis = 'atr';
  }
  // 期权：权利金波动远大于标的，ATR 归一化会把止损放到离谱位置（动辄 8% 上限），
  // 而且买方最大亏损天然就是权利金，所以不用 ATR，固定用档位的 stopLossPct。
  if (spec.isOption) { slPct = slPctCfg; slBasis = 'pct'; }
  const isLong = hit.side === 'buy';
  // 现货现金账户只能做多：做空信号（sell）直接跳过，绝不悄悄变成保证金卖空。
  if (spec.isSpot && !isLong) return { skip: '现货只做多：跳过做空信号' };
  // 期权只做买方（用户 2026-12-02 授权）：卖方需保证金且亏损可能远超本金，绝不自动做。
  if (spec.isOption && !isLong) return { skip: '期权只做买方：跳过做空信号' };
  const stopDistance = refPrice * (slPct / 100);
  const slPx = isLong ? refPrice - stopDistance : refPrice + stopDistance;

  // 止盈百分比来自风控档位；非数值则不下单（不猜一个止盈）
  const tpPctCfg = Number(config.risk?.takeProfitPct);
  if (!Number.isFinite(tpPctCfg) || tpPctCfg <= 0) return { skip: 'takeProfitPct 不可用' };
  // ATR 归一化时止盈按「原配置的盈亏比」同比放大，保持档位的 RR 语义不变。
  const tpPct = slBasis === 'atr' ? slPct * (tpPctCfg / slPctCfg) : tpPctCfg;
  // 两段止盈触发点同样按比例缩放（否则波动大的币永远到不了 7%）。
  const partialPct = slBasis === 'atr'
    ? Number((Number(config.risk?.partialTakePct || 0) * (slPct / slPctCfg)).toFixed(2))
    : null;
  const partialPct2 = slBasis === 'atr'
    ? Number((Number(config.risk?.partialTakePct2 || 0) * (slPct / slPctCfg)).toFixed(2))
    : null;
  const tpPx = isLong ? refPrice * (1 + tpPct / 100) : refPrice * (1 - tpPct / 100);

  const slTick = roundToTick(slPx, tickSz);
  const tpTick = roundToTick(tpPx, tickSz);

  // 止损必须落在价格正确一侧，否则拒绝（防止百分比/规格异常导致挂反）
  if (isLong && !(slTick < refPrice && tpTick > refPrice)) {
    return { skip: `止损止盈价位异常（多单：SL ${slTick} / TP ${tpTick} / 现价 ${refPrice}）` };
  }
  if (!isLong && !(slTick > refPrice && tpTick < refPrice)) {
    return { skip: `止损止盈价位异常（空单：SL ${slTick} / TP ${tpTick} / 现价 ${refPrice}）` };
  }

  // 张数：按权益 + 档位（失败则该标的跳过，不猜仓位）
  const eq = opts.equity != null
    ? { ok: true, equity: opts.equity }
    : equityOf(config);
  if (!eq.ok) return { skip: `账户权益取不到：${eq.error}` };

  const currentNotional = opts.currentNotional || 0;
  let size;
  if (spec.isOption) {
    // 期权（反向合约、只做买方、无杠杆）：权利金以标的币计价，
    // 每张权利金 USDT = premiumPx × ctVal × 标的价，用 computeOptionSize 单独算。
    const und = underlyingUsdOf(config, inst.instId);
    if (!und.ok) return { skip: `期权标的价取不到：${und.error}` };
    size = computeOptionSize({
      equityUsd: eq.equity,
      premiumPx: refPrice,
      ctVal: spec.ctVal,
      underlyingPx: und.price,
      positionPct: config.risk.positionPct,
      riskPerTradePct: config.risk.riskPerTradePct,
      maxMargin: opts.maxMargin != null ? opts.maxMargin : undefined,
      lotSz: spec.lotSz,
      minSz: spec.minSz,
    });
  } else {
    size = computeSize({
      equityUsd: eq.equity,
      price: refPrice,
      ctVal: spec.ctVal,
      positionPct: config.risk.positionPct,
      // 现货现金账户无杠杆：按 leverage=1 全额付款，避免名义被放大数倍超预算。
      leverage: spec.isSpot ? 1 : config.risk.leverage,
      riskPerTradePct: config.risk.riskPerTradePct,
      stopLossPct: config.risk.stopLossPct,
      maxOrderSize: config.risk.maxOrderSize,
      maxTotalPosition: config.risk.maxTotalPosition,
      currentNotional,
      // 程序可支配总额里还剩多少保证金（由 trader 传入；未传 = 不按预算约束）
      maxMargin: opts.maxMargin != null ? opts.maxMargin : undefined,
      lotSz: spec.lotSz,
      minSz: spec.minSz,
    });
  }
  if (size.sz == null) {
    emit(config, 'size_skipped', { instId: inst.instId, reasons: size.reasons });
    return { skip: `仓位不足最小张数：${size.reasons[size.reasons.length - 1] || ''}` };
  }

  const signal = {
    instId: inst.instId,
    instType: inst.instType,
    sector: inst.sector,
    strategyId: strategy.id,
    tier: sel.tier,
    // 自适应模式下：实际用的策略可能不同于配置值；记录切换依据供事件流追溯
    adaptive: adaptiveUsed
      ? { active: true, from: config.strategy?.strategyId, to: strategy.id,
          regime: adaptiveUsed.regime, adx: adaptiveUsed.adx }
      : { active: false },
    side: hit.side,
    // 现货无 posSide（只做多）；期权买方统一记 long（无 posSide 概念）。
    posSide: (spec.isSpot || spec.isOption) ? 'long' : hit.posSide,
    tdMode: spec.isSpot ? 'cash' : resolveTdMode(config),
    // 期权不支持市价单 → 限价（带 px）。
    ordType: spec.isOption ? 'limit' : 'market',
    ...(spec.isOption ? { px: refPrice } : {}),
    sz: size.sz,
    refPrice,
    // 止损止盈（触发价）：期权不挂交易所 OCO（语义不同、流动性差），只记入台账由程序侧判断。
    slTriggerPx: spec.isOption ? null : slTick,
    slOrdPx: spec.isOption ? null : -1,   // -1 = 市价止损，避免跳空挂不上
    tpTriggerPx: spec.isOption ? null : tpTick,
    tpOrdPx: spec.isOption ? null : -1,
    atr: atrNow,
    stopDistance,
    slPct: Number(slPct.toFixed(4)),
    tpPct: Number(tpPct.toFixed(4)),
    slBasis,
    // ATR 归一化时该笔信号自己的两段止盈触发点（%），null = 沿用风控配置
    partialPct,
    partialPct2,
    notional: size.notional,
    margin: size.margin,
    leverage: (spec.isSpot || spec.isOption) ? 1 : config.risk.leverage,
    binding: size.binding,
    reason: hit.reason,
  };
  // 状态化去重：同一身份签名只 emit 一次；价格/ATR 等噪声变化不重复落盘。
  // return signal 每轮保留，风控/预算/AI 否决后下一轮仍会重试（绝不因去重漏单）。
  const key = signalKey(signal);
  if (!SIGNAL_STATE.has(key)) {
    SIGNAL_STATE.set(key, true);
    emit(config, 'signal', signal);
  }
  return { signal };
}

// 用本轮实际产出的信号 key 对账：消失的 key 落一条 signal_cleared 并清理状态，
// 这样「消失后再出现」会重新 emit 一次 signal（代表新的一次信号事件）。
export function reconcileSignalState(config, activeKeys) {
  const active = activeKeys instanceof Set ? activeKeys : new Set(activeKeys || []);
  for (const key of [...SIGNAL_STATE.keys()]) {
    if (!active.has(key)) {
      SIGNAL_STATE.delete(key);
      emit(config, 'signal_cleared', { key });
    }
  }
}

// 返回 signal 或 { skip: reason }。
export function evaluateInstrument(config, inst, opts = {}) {
  const sel = selectedStrategy(config);
  if (!sel) return { skip: '未选择策略或档位（strategy.strategyId / strategy.tier）' };
  if (!isAllowedInstType(inst.instType)) {
    return { skip: `交易范围限制：${inst.instType} 不在 ${ALLOWED_INST_TYPES.join('/')} 内` };
  }
  const bar = config.strategy?.bar || DEFAULT_BAR;

  // 1) K 线
  const cres = market.candles(config, inst.instId, bar, CANDLE_LIMIT);
  if (!cres.ok) {
    return { skip: candleErrorSkip(config, inst.instId, cres.error, bar) };
  }
  const raw = Array.isArray(cres.data) ? cres.data : (cres.data?.data || []);
  const newestFirst = raw.map((row) => {
    if (!Array.isArray(row) || row.length < 5) return null;
    return {
      ts: Number(row[0]),
      open: Number(row[1]), high: Number(row[2]), low: Number(row[3]), close: Number(row[4]),
      vol: Number(row[5]) || 0,
      confirmed: row.length > 8 ? String(row[8]) === '1' : true,
    };
  }).filter(Boolean);

  // 2) 多时间框架共振：只有 HTF（高级别 K 线）趋势与信号方向一致时才放行。
  //    bar='15m'、htfBar='4H' 时：15m 多单需要 4H 趋势为多头，15m 空单需要 4H 趋势为空头。
  //    这能大幅减少「反趋势入场」导致的滞后亏损。未启用共振（htfBar===bar）则跳过。
  let htfTrend = null; // 'up' | 'down' | null
  if (htfEnabled(config)) {
    const htf = htfBarOf(config);
    const hcres = market.candles(config, inst.instId, htf, CANDLE_LIMIT);
    if (hcres.ok) {
      const hraw = Array.isArray(hcres.data) ? hcres.data : (hcres.data?.data || []);
      const hcandles = hraw.map((row) => {
        if (!Array.isArray(row) || row.length < 5) return null;
        return { close: Number(row[4]) };
      }).filter(Boolean);
      if (hcandles.length >= 60) {
        const hcloses = hcandles.map((c) => c.close);
        const hFast = lastNonNull(ema(hcloses, 20));
        const hSlow = lastNonNull(ema(hcloses, 60));
        if (hFast != null && hSlow != null && hSlow > 0) {
          htfTrend = hFast > hSlow ? 'up' : hFast < hSlow ? 'down' : null;
        }
      }
    } else {
      candleErrorSkip(config, inst.instId, hcres.error, htf);
    }
  }

  // 3) 交给纯计算部分，带入 htfTrend 做方向过滤
  return evaluateWithCandles(config, inst, newestFirst, { ...opts, htfTrend });
}

// 遍历所有已确认交易标的（只读扫描）。返回 { signals, skips, scanned }。
export function scanDetailed(config, instruments, opts = {}) {
  const signals = [];
  const skips = [];
  const eq = opts.equity != null ? { ok: true, equity: opts.equity } : equityOf(config);

  // 跨盘共享决策编排（adaptiveShared）：
  //   writer(live)：新建本轮决策 Map，逐个标的收集，扫完一次性原子写盘。
  //   reader(demo)：扫之前读一次共享文件，本轮所有标的强制跟随。
  //   读不到/过期/异常 → sharedRead.ok=false → 各标的回退本地 adaptive 自算（fail-safe）。
  const sharedEnabled = config.strategy?.adaptiveShared === true;
  const role = sharedEnabled ? shareRole(config) : 'off';
  const sharedDecisions = role === 'writer' ? new Map() : null;
  const sharedRead = role === 'reader' ? readSharedDecisions(config) : null;
  if (role === 'reader' && !sharedRead.ok) {
    emit(config, 'adaptive_share_fallback', { reason: sharedRead.reason });
  }

  // 每轮只取一次权益/限频友好；单标的规格也可复用
  for (const inst of instruments) {
    if (!isAllowedInstType(inst.instType)) {
      skips.push({ instId: inst.instId, reason: '范围外' });
      continue;
    }
    const r = evaluateInstrument(config, inst, {
      ...opts,
      equity: eq.ok ? eq.equity : null,
      sharedDecisions,
      sharedRead,
    });
    if (r.signal) signals.push(r.signal);
    else if (r.skip) skips.push({ instId: inst.instId, reason: r.skip });
  }

  // writer 扫完落盘：把 Map 转成 { instId: decision } 对象。
  if (role === 'writer' && sharedDecisions.size > 0) {
    const decisions = Object.fromEntries(sharedDecisions);
    const wr = writeSharedDecisions(config, decisions);
    if (!wr.ok) emit(config, 'adaptive_share_error', { reason: wr.reason });
  }

  // 信号状态化去重对账：本轮活跃信号之外的 key 落一条 signal_cleared 并清理状态，
  // 使「消失后再出现」能重新 emit signal（事件仅作审计/展示，不影响下单与台账守卫）。
  reconcileSignalState(config, signals.map(signalKey));
  return { signals, skips, scanned: instruments.length, equity: eq.ok ? eq.equity : null };
}

// 兼容旧调用方：只要信号数组。
export function scan(config, instruments, opts = {}) {
  return scanDetailed(config, instruments, opts).signals;
}
