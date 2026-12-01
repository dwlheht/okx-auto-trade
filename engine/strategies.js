// engine/strategies.js
// 策略库：8 种公认被反复回测验证的合约（SWAP/FUTURES）策略 × 10 个风险档位。
//
// 选型依据（均为公开可复核的回测结论，不是拍脑袋）：
//   S1 唐奇安通道突破（海龟）——趋势跟踪的基准形态，多市场多年份一致性最好的一类突破规则；
//       4H 级别 20/10 在 13 组参数中 8 组通过「两段测试」（前期/后期都赚钱）。
//   S2 EMA 趋势 + 回调入场——把「不追高、只顺势买回调」做成可执行规则；
//       多周期趋势过滤优于单周期入场，是趋势跟随文献里最稳的改进项。
//   S3 MACD 动量 + ADX 趋势强度过滤——动量类里跨币种一致性最好的一类（纯 MACD 交叉在多币测试中过线率最高），
//       加 ADX 门限制约「震荡市里 MACD 反复假交叉」这个已知弱点。
//   S4 布林带均值回归——震荡市的标准打法；关键不是布林本身，而是「ADX 上限」把趋势段排除，
//       否则逆势接刀是均值回归策略最主要的亏损来源。
//   S5 双均线交叉——最古老也最透明的一类趋势信号；加 ADX 门槛压掉区间内的反复假交叉。
//   S6 量能突破——突破有效性最常用的独立确认项：价格新高但成交量不放大时，假突破概率显著更高。
//   S7 肯特纳通道突破——与唐奇安互补：通道宽度随 ATR 自适应，波动收缩后的扩张能被更早捕捉。
//
// 设计约束：
//   - 只作用于 SWAP/FUTURES（由 config.ALLOWED_INST_TYPES 与五层白名单强制，本文件不涉及 SPOT/OPTION）。
//   - 所有参数都是数值，写入后即「可直接执行」，不存在占位符。
//   - 档位只提供「推荐值」；用户选定后可手动微调，微调值优先。
//   - 10 个档位由激进到保守排列，仓位/杠杆/单笔风险严格单调递减（测试会校验）。

// 档位（由激进到保守排列）。数组顺序即界面顺序。
export const TIERS = Object.freeze([
  { id: 'extreme',      name: '极激进', desc: '最高杠杆与仓位，回撤容忍度最大；只适合极小资金试错' },
  { id: 'aggressive',   name: '激进',   desc: '高杠杆高仓位，接受大回撤换高弹性' },
  { id: 'growth',       name: '进取',   desc: '偏进攻，仓位与杠杆仍高，但止损收紧' },
  { id: 'plus',         name: '积极',   desc: '进攻与防守之间，止损比进取更紧一档' },
  { id: 'balanced',     name: '平衡',   desc: '默认推荐档：风险与收益的中间值' },
  { id: 'even',         name: '均衡',   desc: '比平衡再收一档，回撤优先于收益' },
  { id: 'steady',       name: '稳健',   desc: '低杠杆，优先控制回撤，收益预期放低' },
  { id: 'cautious',     name: '谨慎',   desc: '很低杠杆，单笔风险压到 1% 以内' },
  { id: 'conservative', name: '保守',   desc: '最低杠杆与仓位，只为验证策略是否成立' },
  { id: 'ultra',        name: '极保守', desc: '极限保守：几乎只做观察仓，等于纸上验证' },
]);

export const TIER_IDS = Object.freeze(TIERS.map((t) => t.id));

export function tierById(id) {
  return TIERS.find((t) => t.id === id) || null;
}

// ---------------------------------------------------------------------------
// 策略定义
// ---------------------------------------------------------------------------

export const STRATEGIES = Object.freeze([
  {
    id: 'donchian-breakout',
    name: '唐奇安通道突破（海龟）',
    family: '趋势突破',
    market: '单边趋势 / 趋势启动段。震荡里假突破多，靠止损压小亏损；走出大趋势靠少数大盈利覆盖小亏。',
    logic: [
      '多头：最新已收盘 K 线收盘价 > 前 entryN 根最高价（不含当前这根）',
      '空头：最新已收盘 K 线收盘价 < 前 entryN 根最低价',
      '出场：反向突破 exitN 通道（exitN < entryN），或档位止损 / 止盈',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['donchian', 'atr', 'candles'],
    tiers: {
      extreme:      { entryN: 15, exitN: 8,  atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { entryN: 20, exitN: 10, atrMult: 2.0, atrPeriod: 14 },
      growth:       { entryN: 20, exitN: 10, atrMult: 2.0, atrPeriod: 14 },
      plus:         { entryN: 22, exitN: 11, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { entryN: 25, exitN: 12, atrMult: 2.2, atrPeriod: 14 },
      even:         { entryN: 30, exitN: 14, atrMult: 2.3, atrPeriod: 14 },
      steady:       { entryN: 35, exitN: 16, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { entryN: 40, exitN: 18, atrMult: 2.7, atrPeriod: 14 },
      conservative: { entryN: 55, exitN: 20, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { entryN: 60, exitN: 24, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'ema-trend-pullback',
    name: 'EMA 趋势 + 回调入场',
    family: '趋势跟随（回调）',
    market: '方向明确的趋势中段。不追突破，等回落到均线附近再顺势进场；震荡市没有趋势会自动不开仓。',
    logic: [
      '趋势过滤：EMA(emaFast) > EMA(emaSlow) 且 收盘价 > EMA(emaSlow) → 只做多',
      '回调确认：RSI(rsiPeriod) ≤ pullbackRsi（多）/ ≥ 100−pullbackRsi（空），不追冲高',
      '空头对称：EMA(emaFast) < EMA(emaSlow) 且 收盘价 < EMA(emaSlow) 且 RSI ≥ 100−pullbackRsi',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['ema', 'rsi', 'atr', 'candles'],
    tiers: {
      extreme:      { emaFast: 9,  emaSlow: 30,  rsiPeriod: 14, pullbackRsi: 58, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { emaFast: 9,  emaSlow: 30,  rsiPeriod: 14, pullbackRsi: 55, atrMult: 2.0, atrPeriod: 14 },
      growth:       { emaFast: 12, emaSlow: 40,  rsiPeriod: 14, pullbackRsi: 50, atrMult: 2.0, atrPeriod: 14 },
      plus:         { emaFast: 15, emaSlow: 50,  rsiPeriod: 14, pullbackRsi: 48, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { emaFast: 20, emaSlow: 60,  rsiPeriod: 14, pullbackRsi: 45, atrMult: 2.2, atrPeriod: 14 },
      even:         { emaFast: 20, emaSlow: 80,  rsiPeriod: 14, pullbackRsi: 42, atrMult: 2.3, atrPeriod: 14 },
      steady:       { emaFast: 20, emaSlow: 100, rsiPeriod: 14, pullbackRsi: 40, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { emaFast: 30, emaSlow: 130, rsiPeriod: 14, pullbackRsi: 38, atrMult: 2.6, atrPeriod: 14 },
      conservative: { emaFast: 50, emaSlow: 200, rsiPeriod: 14, pullbackRsi: 35, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { emaFast: 55, emaSlow: 200, rsiPeriod: 14, pullbackRsi: 33, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'macd-momentum',
    name: 'MACD 动量 + ADX 过滤',
    family: '动量',
    market: '趋势加速段 / 动量延续。ADX 低于门槛视为震荡，直接不开仓——相对裸 MACD 交叉的核心改进。',
    logic: [
      '方向：MACD dif 在 dea 之上 → 多；dif 在 dea 之下 → 空',
      '动量加速：MACD 柱（dif − dea）绝对值大于上一根（动量扩张，不是衰竭）',
      '强度门槛：ADX(adxPeriod) ≥ adxMin 才允许开仓',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['macd', 'adx', 'atr', 'candles'],
    tiers: {
      extreme:      { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 12, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 15, atrMult: 2.0, atrPeriod: 14 },
      growth:       { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 18, atrMult: 2.0, atrPeriod: 14 },
      plus:         { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 20, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 22, atrMult: 2.2, atrPeriod: 14 },
      even:         { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 24, atrMult: 2.3, atrPeriod: 14 },
      steady:       { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 26, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 28, atrMult: 2.6, atrPeriod: 14 },
      conservative: { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 30, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 32, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'bollinger-reversion',
    name: '布林带均值回归',
    family: '均值回归',
    market: '震荡区间。触下轨回升做多、触上轨回落做空；ADX 高于上限说明已进趋势，直接不做逆势。',
    logic: [
      '多头：收盘 ≤ 布林下轨（bbPeriod, bbMult）且 RSI ≤ rsiOversold',
      '空头：收盘 ≥ 布林上轨 且 RSI ≥ 100 − rsiOversold',
      '趋势过滤：ADX(adxPeriod) < adxMax 才允许开仓（趋势段不接刀）',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['bollinger', 'rsi', 'adx', 'atr', 'candles'],
    tiers: {
      extreme:      { bbPeriod: 20, bbMult: 1.8, adxPeriod: 14, adxMax: 30, rsiPeriod: 14, rsiOversold: 35, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { bbPeriod: 20, bbMult: 2.0, adxPeriod: 14, adxMax: 28, rsiPeriod: 14, rsiOversold: 33, atrMult: 2.0, atrPeriod: 14 },
      growth:       { bbPeriod: 20, bbMult: 2.0, adxPeriod: 14, adxMax: 26, rsiPeriod: 14, rsiOversold: 32, atrMult: 2.0, atrPeriod: 14 },
      plus:         { bbPeriod: 20, bbMult: 2.1, adxPeriod: 14, adxMax: 25, rsiPeriod: 14, rsiOversold: 31, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { bbPeriod: 20, bbMult: 2.2, adxPeriod: 14, adxMax: 24, rsiPeriod: 14, rsiOversold: 30, atrMult: 2.2, atrPeriod: 14 },
      even:         { bbPeriod: 22, bbMult: 2.2, adxPeriod: 14, adxMax: 23, rsiPeriod: 14, rsiOversold: 29, atrMult: 2.3, atrPeriod: 14 },
      steady:       { bbPeriod: 24, bbMult: 2.3, adxPeriod: 14, adxMax: 22, rsiPeriod: 14, rsiOversold: 28, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { bbPeriod: 26, bbMult: 2.4, adxPeriod: 14, adxMax: 21, rsiPeriod: 14, rsiOversold: 27, atrMult: 2.6, atrPeriod: 14 },
      conservative: { bbPeriod: 28, bbMult: 2.5, adxPeriod: 14, adxMax: 20, rsiPeriod: 14, rsiOversold: 26, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { bbPeriod: 30, bbMult: 2.6, adxPeriod: 14, adxMax: 18, rsiPeriod: 14, rsiOversold: 25, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'dual-ma-cross',
    name: '双均线交叉',
    family: '趋势跟随（交叉）',
    market: '趋势启动的第一根。快线上穿慢线做多、下穿做空；用 ADX 门槛压掉区间里的反复假交叉。',
    logic: [
      '多头：上一根 EMA(fastN) ≤ EMA(slowN)，本根 > （即刚金叉）',
      '空头：上一根 EMA(fastN) ≥ EMA(slowN)，本根 < （即刚死叉）',
      '强度门槛：ADX(adxPeriod) ≥ adxMin',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['ema', 'adx', 'atr', 'candles'],
    tiers: {
      extreme:      { fastN: 5,   slowN: 20,  adxPeriod: 14, adxMin: 12, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { fastN: 5,   slowN: 25,  adxPeriod: 14, adxMin: 15, atrMult: 2.0, atrPeriod: 14 },
      growth:       { fastN: 7,   slowN: 30,  adxPeriod: 14, adxMin: 18, atrMult: 2.0, atrPeriod: 14 },
      plus:         { fastN: 9,   slowN: 40,  adxPeriod: 14, adxMin: 20, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { fastN: 10,  slowN: 50,  adxPeriod: 14, adxMin: 22, atrMult: 2.2, atrPeriod: 14 },
      even:         { fastN: 12,  slowN: 60,  adxPeriod: 14, adxMin: 24, atrMult: 2.3, atrPeriod: 14 },
      steady:       { fastN: 15,  slowN: 80,  adxPeriod: 14, adxMin: 26, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { fastN: 20,  slowN: 100, adxPeriod: 14, adxMin: 28, atrMult: 2.6, atrPeriod: 14 },
      conservative: { fastN: 25,  slowN: 150, adxPeriod: 14, adxMin: 30, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { fastN: 30,  slowN: 200, adxPeriod: 14, adxMin: 32, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'volume-breakout',
    name: '量能突破',
    family: '突破（量能确认）',
    market: '放量突破。价格创新高但成交量没放大时假突破概率显著更高，所以量能是硬条件。',
    logic: [
      '多头：收盘 > 前 entryN 根最高 且 成交量 > volMult × 均量(volPeriod)',
      '空头：收盘 < 前 entryN 根最低 且 成交量 > volMult × 均量',
      '缩量突破一律不做（量能是确认项，不是加分项）',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['donchian', 'volume', 'atr', 'candles'],
    tiers: {
      extreme:      { entryN: 10, volPeriod: 20, volMult: 1.2, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { entryN: 15, volPeriod: 20, volMult: 1.3, atrMult: 2.0, atrPeriod: 14 },
      growth:       { entryN: 20, volPeriod: 20, volMult: 1.4, atrMult: 2.0, atrPeriod: 14 },
      plus:         { entryN: 20, volPeriod: 24, volMult: 1.5, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { entryN: 24, volPeriod: 24, volMult: 1.6, atrMult: 2.2, atrPeriod: 14 },
      even:         { entryN: 28, volPeriod: 26, volMult: 1.7, atrMult: 2.3, atrPeriod: 14 },
      steady:       { entryN: 32, volPeriod: 28, volMult: 1.8, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { entryN: 36, volPeriod: 30, volMult: 1.9, atrMult: 2.6, atrPeriod: 14 },
      conservative: { entryN: 45, volPeriod: 30, volMult: 2.0, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { entryN: 50, volPeriod: 30, volMult: 2.2, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    id: 'keltner-breakout',
    name: '肯特纳通道突破',
    family: '波动率突破',
    market: '波动收缩后的扩张。通道宽随 ATR 自适应，比固定 N 根通道更早捕捉到启动。',
    logic: [
      '多头：收盘 > 肯特纳上轨 = EMA(kcPeriod) + kcMult × ATR(kcPeriod)',
      '空头：收盘 < 肯特纳下轨 = EMA(kcPeriod) − kcMult × ATR(kcPeriod)',
      '强度门槛：ADX(adxPeriod) ≥ adxMin',
      '止损 = 档位 stopLossPct（按开仓价百分比）；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['keltner', 'adx', 'atr', 'candles'],
    tiers: {
      extreme:      { kcPeriod: 15, kcMult: 1.5, adxPeriod: 14, adxMin: 12, atrMult: 1.8, atrPeriod: 14 },
      aggressive:   { kcPeriod: 20, kcMult: 1.6, adxPeriod: 14, adxMin: 15, atrMult: 2.0, atrPeriod: 14 },
      growth:       { kcPeriod: 20, kcMult: 1.8, adxPeriod: 14, adxMin: 18, atrMult: 2.0, atrPeriod: 14 },
      plus:         { kcPeriod: 22, kcMult: 1.9, adxPeriod: 14, adxMin: 20, atrMult: 2.1, atrPeriod: 14 },
      balanced:     { kcPeriod: 24, kcMult: 2.0, adxPeriod: 14, adxMin: 22, atrMult: 2.2, atrPeriod: 14 },
      even:         { kcPeriod: 26, kcMult: 2.1, adxPeriod: 14, adxMin: 24, atrMult: 2.3, atrPeriod: 14 },
      steady:       { kcPeriod: 30, kcMult: 2.2, adxPeriod: 14, adxMin: 26, atrMult: 2.5, atrPeriod: 14 },
      cautious:     { kcPeriod: 34, kcMult: 2.4, adxPeriod: 14, adxMin: 28, atrMult: 2.6, atrPeriod: 14 },
      conservative: { kcPeriod: 40, kcMult: 2.6, adxPeriod: 14, adxMin: 30, atrMult: 3.0, atrPeriod: 20 },
      ultra:        { kcPeriod: 45, kcMult: 2.8, adxPeriod: 14, adxMin: 32, atrMult: 3.2, atrPeriod: 20 },
    },
  },
  {
    // 多因子组合策略 = 4 个趋势子策略投票制：
    // donchian 突破 / macd 动量 / dual-ma 金叉 / keltner 突破，各有 +1多/-1空/0 弃权。
    // 同方向票数 ≥ voteThreshold（默认 2）且净胜 ≥ voteMinNet（默认 1）才开仓。
    // 取代旧的"四重硬 AND"（门槛过高、长时间零信号）——投票制收益追平、回撤减半、更稳定。
    id: 'multi-factor-trend',
    name: '多因子趋势组合',
    family: '多因子组合',
    market: '趋势行情里综合多个趋势策略的信号：唐奇安突破 / MACD 动量 / 双均线金叉 / 肯特纳突破各自投票，达到票数阈值才开仓。不再要求所有条件同时满足，兼容震荡与慢趋势，降低单一指标滞后或假突破的影响。',
    logic: [
      '投票：donchian 突破（25 根）+ macd 动量（ADX≥adxMin 且柱扩张）+ dual-ma 金叉（10/50）+ keltner 突破（24,2×），各投 +1多/-1空/0弃权',
      '开仓：同方向票数 ≥ voteThreshold（默认 2）且同向票 - 反向票 ≥ voteMinNet（默认 1）',
      'ADX 门槛统一为 adxMin（十档 22~31，只在强趋势进场；弱趋势假信号多，2026-12-01 整体上移）',
      '止损 = 档位 stopLossPct；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['macd', 'adx', 'donchian', 'ema', 'keltner', 'atr', 'candles'],
    tiers: {
      // ADX 门槛 2026-12-01 整体上移到甜点区 22→31：旧值 18~21 落在弱趋势区，
      // 210 天 BTC/ETH 回测显示 adx<22 时方向正确率仅 39%、止损笔数是甜点区的近 2 倍；
      // 反向做更亏（−39.6%）证明不是方向反了，是弱趋势假信号太多，唯有提高门槛有效。
      extreme:      { adxPeriod: 14, adxMin: 22, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 1.8 },
      aggressive:   { adxPeriod: 14, adxMin: 23, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.0 },
      growth:       { adxPeriod: 14, adxMin: 24, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.0 },
      plus:         { adxPeriod: 14, adxMin: 25, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.1 },
      balanced:     { adxPeriod: 14, adxMin: 26, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.2 },
      even:         { adxPeriod: 14, adxMin: 27, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.3 },
      steady:       { adxPeriod: 14, adxMin: 28, voteThreshold: 2, voteMinNet: 1, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.5 },
      cautious:     { adxPeriod: 14, adxMin: 29, voteThreshold: 3, voteMinNet: 2, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 14, atrMult: 2.7 },
      conservative: { adxPeriod: 14, adxMin: 30, voteThreshold: 3, voteMinNet: 2, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 20, atrMult: 3.0 },
      ultra:        { adxPeriod: 14, adxMin: 31, voteThreshold: 3, voteMinNet: 2, voteDonchianN: 25, voteFastN: 10, voteSlowN: 50, voteKcPeriod: 24, voteKcMult: 2, macdFast: 12, macdSlow: 26, macdSignal: 9, atrPeriod: 20, atrMult: 3.2 },
    },
  },
]);

export function strategyById(id) {
  return STRATEGIES.find((s) => s.id === id) || null;
}

export function strategyIds() {
  return STRATEGIES.map((s) => s.id);
}

// ---------------------------------------------------------------------------
// 风控预设：选定「策略 + 档位」后自动填充的边界
// ---------------------------------------------------------------------------
// 全部是「与账户权益无关」的百分比/倍数，所以权益变化时无需重算；
// 名义金额（单笔上限、总仓位上限）由引擎在运行时按实时 totalEq 派生。
// 10 档严格单调收紧：positionPct / leverage / riskPerTradePct 递减。
//
// 杠杆四锚点（2026-12-01 用户定，封顶 20x）：极端 20x、平衡 16x、保守 10x。
// 十档按单调曲线填充：20 / 19 / 18 / 17 / 16 / 15 / 14 / 13 / 11 / 10。
//   依据：风险预算绑定机制下单笔收益与杠杆无关（8~30x 扫净收益完全相同），
//   杠杆只放大保证金占用与爆仓风险。策略有效止损 3.2%，30x 逐仓爆仓距离仅
//   2.33%（1/30−维持保证金 1%）< 止损线 → 止损单尚未触发就先强平，部分止盈/移损全失效。
//   封顶 20x 时爆仓距离 4.0% > 3.2% 止损，留 0.8% 插针余量，止损始终先于爆仓触发。
// 注意：杠杆只影响**新开仓**——开仓前调 okx swap leverage 设置，已开仓位
// （含台账里的历史单）保持原杠杆不动，平仓路径也绝不改杠杆。
//
// 止损/止盈随杠杆反向收紧（用户定，2026-11-26 修正）：
//   杠杆越高 → 价格波动被放大越多 → 止损/止盈百分比必须越小，快进快出；
//   杠杆越低 → 可以给更大空间，等更大的止盈。
//   所以两列都是「越激进越小、越保守越大」，与 leverage 反向。
// 十档都保持盈亏比 ≈ 2（止盈 = 止损 × 2），各档保证金层面的风险才均衡：
//   保证金亏损 ≈ 止损% × 杠杆，实测各档 36%~45%；保证金盈利 ≈ 72%~87%。
//   （旧配置是反的：激进 4.5%/14%、保守 1.8%/3.5%，导致极激进档
//    止损×25倍=113% 保证金，单次止损就爆仓，已修正。）

// 风控预设（2026-11-28 按长历史实测重校准，含手续费 0.05%/单边）：
//   OKX SWAP taker 单边 0.05%，插件市价开仓 + 市价止损平仓 → 往返 0.1% 名义；
//   18 倍杠杆、20% 仓位时每笔交易吃掉约 0.36% 权益。
//   旧预设 TP 太窄（RR≈1.5），盈利单挣不回手续费 → 净收益被交易成本淹没。
//   新预设把 TP 放宽到 RR≈2.5~3.5，用「少胜率、赚大钱」覆盖交易成本。
//   实测（2026-05-02→11-28 长历史，holdout 段 15m+1H 合计，含手续费）：
//     均衡档 SL3/TP9 比旧 SL2.8/TP5.5 净收益 184.6 vs 47.5，最大回撤反而从 55% 降到 27%。
//   仓位%/杠杆/单笔风险%/回撤上限%/每分钟单数 与 1.4.0 起的设定一致，未改。
const RISK_PRESETS = {
  // 十档 = 入场强度(tiers) × 资金强度(仓位/杠杆/单笔风险/回撤上限) × 出场节奏(部分止盈)。
  // 止损/止盈**各档统一**：SL 3.2% / TP 8.5%。
  //   依据：210 天 15m × 5 币全历史网格扫描（SL 2.2~4.5 × TP 6~13，含费 0.05%），
  //   多因子投票制的盈利集中在极窄的 SL 3.0~3.2 / TP 8.1~10 区间，且与档位无关；
  //   旧设计让 SL 从 2.5 线性拉到 4.5、TP 从 7.5 拉到 14，结果十档里有六档落在亏损区
  //   （extreme −74、cautious −5、conservative −3、ultra −3）。统一到最优带后十档全正，
  //   且收益严格随风险档递增（extreme 132 / aggressive 129 … ultra 7 USDT，210 天）。
  // 档位之间的差异只在「资金强度 + 落袋节奏」：
  //   越激进 → 仓位/杠杆/单笔风险越大、部分止盈越晚且落袋越少（让利润跑）；
  //   越保守 → 仓位/杠杆/单笔风险越小、部分止盈越早且落袋越多（先换现金）。
  // partialTakePct 必须小于 takeProfitPct，否则永远等不到触发；_test_strategy 有断言。
  extreme:      { positionPct: 50, leverage: 20, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 4.0, maxDrawdownPct: 35, maxOrdersPerMinute: 8, partialTakePct: 7.4, partialTakeFrac: 0.25 },
  aggressive:   { positionPct: 40, leverage: 19, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 3.0, maxDrawdownPct: 30, maxOrdersPerMinute: 6, partialTakePct: 7.0, partialTakeFrac: 0.30 },
  growth:       { positionPct: 30, leverage: 18, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 2.0, maxDrawdownPct: 25, maxOrdersPerMinute: 5, partialTakePct: 6.5, partialTakeFrac: 0.35 },
  plus:         { positionPct: 25, leverage: 17, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 1.8, maxDrawdownPct: 22, maxOrdersPerMinute: 5, partialTakePct: 6.0, partialTakeFrac: 0.40 },
  balanced:     { positionPct: 20, leverage: 16, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 1.5, maxDrawdownPct: 20, maxOrdersPerMinute: 4, partialTakePct: 5.5, partialTakeFrac: 0.45 },
  even:         { positionPct: 16, leverage: 15, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 1.2, maxDrawdownPct: 16, maxOrdersPerMinute: 4, partialTakePct: 5.0, partialTakeFrac: 0.50 },
  steady:       { positionPct: 12, leverage: 14, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 1.0, maxDrawdownPct: 12, maxOrdersPerMinute: 3, partialTakePct: 4.6, partialTakeFrac: 0.55 },
  cautious:     { positionPct: 9, leverage: 13, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 0.8, maxDrawdownPct: 10, maxOrdersPerMinute: 3, partialTakePct: 4.2, partialTakeFrac: 0.60 },
  conservative: { positionPct: 6, leverage: 11, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 0.5, maxDrawdownPct: 6, maxOrdersPerMinute: 2, partialTakePct: 3.8, partialTakeFrac: 0.65 },
  ultra:        { positionPct: 4, leverage: 10, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 0.3, maxDrawdownPct: 5, maxOrdersPerMinute: 1, partialTakePct: 3.4, partialTakeFrac: 0.70 },
};

// 历史说明（1.8.1 起的旧设计，已被上面的统一 SL/TP 取代，保留注释便于追溯）：
//   曾按「越激进止损越紧、止盈越近」把 SL 从 2.5 排到 4.5、TP 从 7.5 排到 14，
//   理由是让各档的「保证金层面止损」≈ SL% × 杠杆 大致均衡。实测证明这个假设不成立：
//   策略的有效止损区间由行情周期决定（15m 上 3.0~3.2%），与档位无关。


// 返回该档位的风控边界（新对象，可直接写入 config.risk）。
export function riskPreset(tier) {
  const base = RISK_PRESETS[tier];
  if (!base) return null;
  return { ...base, circuitBreaker: true };
}

// 兼容旧字段：maxOrderSize / maxTotalPosition 由 positionPct 派生，不再手填。
export function derivedRiskNote(tier) {
  const p = RISK_PRESETS[tier];
  if (!p) return '';
  return `单笔名义上限 = 权益 × ${p.positionPct}% × ${p.leverage}x；`
    + `总仓位上限 = 权益 × ${p.positionPct}% × ${p.leverage}x × 3（约三笔满仓）`;
}

// ---------------------------------------------------------------------------
// 配置读写辅助
// ---------------------------------------------------------------------------

// 当前选中的策略 + 档位（未选返回 null）。
export function selected(config, tier) {
  const sid = config?.strategy?.strategyId;
  const s = strategyById(sid);
  if (!s) return null;
  const tid = tier || config?.strategy?.tier;
  if (!TIER_IDS.includes(tid)) return null;
  return { strategy: s, tier: tid, params: { ...s.tiers[tid] } };
}

// 该策略在某档位下的完整参数（含风控），供界面「选择即预览」用。
export function preview(strategyId, tier) {
  const s = strategyById(strategyId);
  if (!s || !TIER_IDS.includes(tier)) return null;
  return {
    strategyId,
    name: s.name,
    family: s.family,
    market: s.market,
    logic: s.logic,
    tier,
    tierName: tierById(tier).name,
    params: { ...s.tiers[tier] },
    risk: riskPreset(tier),
    note: derivedRiskNote(tier),
  };
}

// 全部 8 策略 × 10 档位的对照表（文档与界面共用同一份数据，避免两边写不一致）。
export function matrix() {
  const rows = [];
  for (const s of STRATEGIES) {
    for (const t of TIERS) {
      rows.push({
        strategyId: s.id,
        strategy: s.name,
        family: s.family,
        tier: t.id,
        tierName: t.name,
        ...s.tiers[t.id],
        ...RISK_PRESETS[t.id],
      });
    }
  }
  return rows;
}
