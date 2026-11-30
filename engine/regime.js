// engine/regime.js
// 行情状态（趋势 / 震荡）诊断 + 策略适配度提示。
//
// 只做「提示」，绝不下单、绝不改任何下单决策：
//   - regimeOf() 用 ADX 把当前行情分成 trending（趋势）/ ranging（震荡）/ mixed（中性）
//   - strategyFit() 把每个策略映射成 good（适配）/ poor（不适用）/ neutral（中性）
//   - 界面据此在策略卡上打「适配 / 不适用」徽标，让用户自己决定换不换策略。
//
// 阈值依据（与 engine/strategies.js 里各策略自带的 adxMin/adxMax 口径一致）：
//   趋势类策略 adxMin 约 12~32（ADX 越高越稳），均值回归 adxMax 约 18~30（趋势太强就不逆势）。
//   因此取 ADX ≥ 25 为「趋势明确」、≤ 18 为「震荡区间」，之间为中性。
//
// 纯函数、离线可测，不 import 任何网络/文件模块。

import { adx, atr, ema, lastNonNull } from './math.js';
import { strategyIds } from './strategies.js';

export const ADX_TREND = 25;
export const ADX_RANGE = 18;

// 每个策略偏好的行情环境：'trend' 只在趋势里好用，'range' 只在震荡里好用。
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
});

// 输入：升序 K 线（含 close/high/low，可带 confirmed 字段）。
// 输出：{ ok:true, adx, direction, regime, atrPct } 或 { ok:false, reason }。
export function regimeOf(candles) {
  if (!Array.isArray(candles)) return { ok: false, reason: 'K 线不是数组' };
  const rows = candles.filter((c) => c && c.close != null && !(c.confirmed === false));
  if (rows.length < 60) return { ok: false, reason: `K 线不足（${rows.length} 根）` };

  const closes = rows.map((c) => c.close);
  const adxNow = lastNonNull(adx(rows, 14).adx);
  if (adxNow == null) return { ok: false, reason: 'ADX 不可用' };

  let regime;
  if (adxNow >= ADX_TREND) regime = 'trending';
  else if (adxNow <= ADX_RANGE) regime = 'ranging';
  else regime = 'mixed';

  // 方向：快慢 EMA 相对位置，仅作展示用，不参与适配判定。
  let direction = 'sideways';
  const ef = lastNonNull(ema(closes, 20));
  const es = lastNonNull(ema(closes, 60));
  if (ef != null && es != null && es > 0) {
    if (ef > es) direction = 'up';
    else if (ef < es) direction = 'down';
  }

  // 波动率（ATR 占价格百分比），仅作展示用。
  const price = rows[rows.length - 1].close;
  const atrNow = lastNonNull(atr(rows, 14));
  const atrPct = price > 0 && atrNow != null ? (atrNow / price) * 100 : null;

  return { ok: true, adx: adxNow, direction, regime, atrPct };
}

// 把策略映射成适配度。regimeInfo = regimeOf() 的返回值。
export function strategyFit(strategyId, regimeInfo) {
  if (!regimeInfo || !regimeInfo.ok || regimeInfo.regime == null) {
    return { fit: 'neutral', reason: '行情诊断不可用' };
  }
  const want = STRATEGY_REGIME[strategyId];
  if (!want) return { fit: 'neutral', reason: '该策略未标注适配环境' };
  const adxTxt = `ADX ${regimeInfo.adx.toFixed(0)}`;

  if (regimeInfo.regime === 'trending') {
    if (want === 'trend') return { fit: 'good', reason: `趋势明确（${adxTxt}），趋势类策略适用` };
    return { fit: 'poor', reason: `趋势明确（${adxTxt}），均值回归不宜逆势接刀` };
  }
  if (regimeInfo.regime === 'ranging') {
    if (want === 'range') return { fit: 'good', reason: `震荡区间（${adxTxt}），均值回归适用` };
    return { fit: 'poor', reason: `震荡（${adxTxt}），趋势策略假突破多、易被止损扫掉` };
  }
  // mixed：趋势/回归都不占优，不算「不适用」，只提示中性。
  return { fit: 'neutral', reason: `行情中性（${adxTxt}），趋势与均值回归都不占优` };
}

// 给界面 / 事件流用：列出所有策略对当前行情的适配度。
export function regimeSummary(regimeInfo) {
  const out = [];
  for (const id of strategyIds()) {
    out.push({ strategyId: id, ...strategyFit(id, regimeInfo) });
  }
  return out;
}
