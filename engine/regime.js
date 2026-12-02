// engine/regime.js
// 行情状态诊断 + 策略适配度提示。
//
// 只做「提示」，绝不下单、绝不改任何下单决策：
//   - regimeOf() 用 ADX + ATR% 把当前行情分成四态 + 中性：
//       trending（趋势）/ ranging（震荡）/ squeeze（低波动蓄势）/ volatile（急涨急跌）/ mixed（中性）
//   - strategyFit() 把每个策略映射成 good（适配）/ poor（不适用）/ neutral（中性）
//   - 界面据此在策略卡上打「适配 / 不适用」徽标，让用户自己决定换不换策略；
//     regimeFilter 开关打开时，仅 poor 才在信号生成层拒单。
//
// 阈值依据：
//   ADX ≥ 25 趋势明确、≤ 18 震荡区间、之间中性（与策略自带 adxMin/adxMax 口径一致）。
//   低波动/高波动用 ATR% 的「近 100 根相对分位」判定（25 分位以下=蓄势，75 分位以上=急变），
//   不写死绝对阈值，避免不同品种价格量级差异导致误判。
//
// 2026-12-02 扩展：由 trend/range 二态扩为四态（用户诉求「策略种类偏少」）。
//   mixed 保留为内部中性态：strategyFit 返回 neutral，regimeFilter 对其 fail-open。
//   对外策略环境为四态，mixed 仅表示「无明确环境、各策略自带门槛把关」。
//
// 纯函数、离线可测，不 import 任何网络/文件模块。

import { adx, atr, ema, lastNonNull } from './math.js';
import { strategyIds } from './strategies.js';

export const ADX_TREND = 25;
export const ADX_RANGE = 18;
// ATR% 分位判定参数（相对分位，自适应品种）
export const ATR_LOOKBACK = 100; // 分位回看根数（CANDLE_LIMIT=300 足够）
export const ATR_SQUEEZE_Q = 0.25; // ≤ 25 分位判为低波动蓄势
export const ATR_VOLATILE_Q = 0.75; // ≥ 75 分位判为高波动急变

// 每个策略偏好的行情环境（四态之一）：
//   'trend' 趋势 / 'range' 震荡 / 'squeeze' 低波动蓄势 / 'volatile' 急涨急跌
// 与 strategies.js 的 STRATEGIES 一一对应（_test_regime.mjs 会断言键集一致）。
export const STRATEGY_REGIME = Object.freeze({
  'donchian-breakout': 'trend',
  'ema-trend-pullback': 'trend',
  'macd-momentum': 'trend',
  'bollinger-reversion': 'range',
  'dual-ma-cross': 'trend',
  'volume-breakout': 'trend',
  'keltner-breakout': 'trend',
  'multi-factor-trend': 'trend',
  'volatility-squeeze': 'squeeze',
  'volume-energy': 'volatile',
  'rsi-extreme': 'range',
});

// 行情态 → 策略偏好标签的映射（mixed 无对应，返回 null）。
export const REGIME_TO_FAMILY = Object.freeze({
  trending: 'trend',
  ranging: 'range',
  squeeze: 'squeeze',
  volatile: 'volatile',
});

// 输入：升序 K 线（含 close/high/low，可带 confirmed 字段）。
// 输出：{ ok:true, adx, direction, regime, atrPct, atrPctLow, atrPctHigh } 或 { ok:false, reason }。
export function regimeOf(candles) {
  if (!Array.isArray(candles)) return { ok: false, reason: 'K 线不是数组' };
  const rows = candles.filter((c) => c && c.close != null && !(c.confirmed === false));
  if (rows.length < 60) return { ok: false, reason: `K 线不足（${rows.length} 根）` };

  const closes = rows.map((c) => c.close);
  const adxNow = lastNonNull(adx(rows, 14).adx);
  if (adxNow == null) return { ok: false, reason: 'ADX 不可用' };

  // ATR% 相对分位：每根 K 线的 ATR(14)/收盘价，取近 ATR_LOOKBACK 根的 25/75 分位。
  const atrSeries = atr(rows, 14);
  const atrPctSeries = [];
  for (let j = 0; j < rows.length; j++) {
    const a = atrSeries[j];
    if (a != null && rows[j].close > 0) atrPctSeries.push((a / rows[j].close) * 100);
  }
  const recent = atrPctSeries.slice(-ATR_LOOKBACK).slice().sort((x, y) => x - y);
  const q = (p) => (recent.length ? recent[Math.floor((recent.length - 1) * p)] : null);
  const atrPctLow = q(ATR_SQUEEZE_Q);
  const atrPctHigh = q(ATR_VOLATILE_Q);
  const price = rows[rows.length - 1].close;
  const atrNow = lastNonNull(atrSeries);
  const atrPct = price > 0 && atrNow != null ? (atrNow / price) * 100 : null;

  // 四态判定：ADX 优先分趋势/非趋势，非趋势里再用 ATR% 分位细分蓄势/急变/震荡。
  let regime;
  if (adxNow >= ADX_TREND) {
    regime = 'trending';
  } else if (adxNow <= ADX_RANGE) {
    // 只有当近 100 根的 ATR% 分位跨度足够大（>10%）才细分蓄势/急变；
    // 波动率恒定的窄幅震荡里 25/75 分位几乎相等，浮点噪声会让分位误判成 volatile/squeeze。
    const spreadEnough = atrPctLow != null && atrPctHigh != null && atrPctHigh > atrPctLow * 1.1;
    if (atrPct != null && spreadEnough) {
      if (atrPct <= atrPctLow) regime = 'squeeze';
      else if (atrPct >= atrPctHigh) regime = 'volatile';
      else regime = 'ranging';
    } else {
      regime = 'ranging';
    }
  } else {
    regime = 'mixed';
  }

  // 方向：快慢 EMA 相对位置，仅作展示用，不参与适配判定。
  let direction = 'sideways';
  const ef = lastNonNull(ema(closes, 20));
  const es = lastNonNull(ema(closes, 60));
  if (ef != null && es != null && es > 0) {
    if (ef > es) direction = 'up';
    else if (ef < es) direction = 'down';
  }

  return { ok: true, adx: adxNow, direction, regime, atrPct, atrPctLow, atrPctHigh };
}

// 把策略映射成适配度。regimeInfo = regimeOf() 的返回值。
export function strategyFit(strategyId, regimeInfo) {
  if (!regimeInfo || !regimeInfo.ok || regimeInfo.regime == null) {
    return { fit: 'neutral', reason: '行情诊断不可用' };
  }
  const want = STRATEGY_REGIME[strategyId];
  if (!want) return { fit: 'neutral', reason: '该策略未标注适配环境' };
  const adxTxt = `ADX ${regimeInfo.adx.toFixed(0)}`;
  const family = REGIME_TO_FAMILY[regimeInfo.regime];

  // mixed：无明确环境，不算不适用，只提示中性（各策略自带门槛把关）。
  if (!family) return { fit: 'neutral', reason: `行情中性（${adxTxt}），各类策略都不占优` };

  if (family === want) {
    const label = { trend: '趋势', range: '震荡', squeeze: '低波动蓄势', volatile: '高波动急变' }[want];
    return { fit: 'good', reason: `${label}环境（${adxTxt}），${strategyId} 适用` };
  }

  // 跨态的兼容关系：蓄势后常接趋势突破，趋势策略在 squeeze 不算 poor（中性）；
  // 反之高波动里均值回归风险大，明确判 poor。
  if (family === 'squeeze' && want === 'trend') {
    return { fit: 'neutral', reason: `低波动蓄势（${adxTxt}），趋势突破可等扩张，不强行判不适用` };
  }
  if (family === 'trend') {
    return { fit: 'poor', reason: `趋势明确（${adxTxt}），非趋势策略不宜逆势` };
  }
  if (family === 'volatile' && want === 'range') {
    return { fit: 'poor', reason: `高波动急变（${adxTxt}），均值回归逆势接刀风险大` };
  }
  return { fit: 'poor', reason: `${family}环境（${adxTxt}），${strategyId} 不适用` };
}

// 给界面 / 事件流用：列出所有策略对当前行情的适配度。
export function regimeSummary(regimeInfo) {
  const out = [];
  for (const id of strategyIds()) {
    out.push({ strategyId: id, ...strategyFit(id, regimeInfo) });
  }
  return out;
}
