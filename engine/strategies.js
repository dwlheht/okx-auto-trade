// engine/strategies.js
// 策略库：8 种公认被反复回测验证的合约（SWAP/FUTURES）策略 × 3 个风险档位。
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
//   - 3 个档位由激进到保守排列，仓位/杠杆/单笔风险严格单调递减（测试会校验）。
//   - 2026-12-01 档位由 10 档精简为 3 档（aggressive/balanced/steady），老档位 id 通过
//     normalizeTierId 兼容映射；用户已有的手动微调值（config 里的覆盖项）不受影响。

// 档位（由激进到保守排列）。数组顺序即界面顺序。
// 2026-12-01 精简：10 档 → 3 档。原审视发现 10 档中 6 个参数（仓位/杠杆/单笔风险/
// 回撤/频率/部分止盈）同向单调=单一风险维度，杠杆在风险预算绑定下 8~30x 净收益相同，
// 档位粒度冗余。保留 aggressive/balanced/steady 三个锚点并沿用原值——
// 用户实盘 tier=aggressive，零风险。老档位 id 通过 normalizeTierId 兼容。
export const TIERS = Object.freeze([
  { id: 'aggressive', name: '激进', desc: '高杠杆高仓位，接受大回撤换高弹性' },
  { id: 'balanced',   name: '平衡', desc: '默认推荐档：风险与收益的中间值' },
  { id: 'steady',     name: '稳健', desc: '低杠杆，优先控制回撤，收益预期放低' },
]);

export const TIER_IDS = Object.freeze(TIERS.map((t) => t.id));

// 老档位 id → 新档位 id 的兼容映射：老配置文件（config.json / config.profiles.json /
// data/run/*.json）里可能还写着 10 档里的任意 id，读取时统一归一化，避免加载失败。
// 映射原则：取风险强度最接近的新档位——极激进/进取/积极并入激进，均衡并入平衡，
// 谨慎/保守/极保守并入稳健。用户实盘 aggressive 不受影响。
export const TIER_ALIASES = Object.freeze({
  extreme: 'aggressive',
  aggressive: 'aggressive',
  growth: 'aggressive',
  plus: 'aggressive',
  balanced: 'balanced',
  even: 'balanced',
  steady: 'steady',
  cautious: 'steady',
  conservative: 'steady',
  ultra: 'steady',
});

// 把任意（含老）档位 id 归一化为当前有效的档位 id；未知 id 原样返回（交由调用方 fail-closed 拒绝）。
export function normalizeTierId(id) {
  return TIER_ALIASES[id] || id;
}

export function tierById(id) {
  return TIERS.find((t) => t.id === normalizeTierId(id)) || null;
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
      aggressive:   { entryN: 20, exitN: 10, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { entryN: 25, exitN: 12, atrMult: 2.2, atrPeriod: 14 },
      steady:       { entryN: 35, exitN: 16, atrMult: 2.5, atrPeriod: 14 },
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
      // 2026-12-25 回溯整改：pullbackRsi 55→50（55 过宽，25d −6.77%/210d −5.95%；50 后 +48.90%/+54.66%）
      aggressive:   { emaFast: 9,  emaSlow: 30,  rsiPeriod: 14, pullbackRsi: 50, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { emaFast: 20, emaSlow: 60,  rsiPeriod: 14, pullbackRsi: 45, atrMult: 2.2, atrPeriod: 14 },
      steady:       { emaFast: 20, emaSlow: 100, rsiPeriod: 14, pullbackRsi: 40, atrMult: 2.5, atrPeriod: 14 },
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
      aggressive:   { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 15, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 22, atrMult: 2.2, atrPeriod: 14 },
      steady:       { macdFast: 12, macdSlow: 26, macdSignal: 9, adxPeriod: 14, adxMin: 26, atrMult: 2.5, atrPeriod: 14 },
    },
  },
  {
    // 2026-12-25 回溯停用：25d 三档 −24.20%/−37.05%/−23.50%，210d 调优后仍 −10.86%；
    // 均值回归族在近 25 天与 210 天趋势行情里均失效，界面不再提供新选，保留定义供历史配置与回归测试。
    status: 'disabled',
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
      aggressive:   { bbPeriod: 20, bbMult: 2.0, adxPeriod: 14, adxMax: 28, rsiPeriod: 14, rsiOversold: 33, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { bbPeriod: 20, bbMult: 2.2, adxPeriod: 14, adxMax: 24, rsiPeriod: 14, rsiOversold: 30, atrMult: 2.2, atrPeriod: 14 },
      steady:       { bbPeriod: 24, bbMult: 2.3, adxPeriod: 14, adxMax: 22, rsiPeriod: 14, rsiOversold: 28, atrMult: 2.5, atrPeriod: 14 },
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
    // 2026-12-25 回溯整改：三档统一 8/40 + adxMin 28（原激进 5/25/15 在 210d −47.01%，
    // 且 25d 三档 −9.43%/+26.68%/+1.34% 不单调；统一后 25d 三档 +32.09%、210d +27.03%）。
    tiers: {
      aggressive:   { fastN: 8, slowN: 40, adxPeriod: 14, adxMin: 28, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { fastN: 8, slowN: 40, adxPeriod: 14, adxMin: 28, atrMult: 2.2, atrPeriod: 14 },
      steady:       { fastN: 8, slowN: 40, adxPeriod: 14, adxMin: 28, atrMult: 2.5, atrPeriod: 14 },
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
      aggressive:   { entryN: 15, volPeriod: 20, volMult: 1.3, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { entryN: 24, volPeriod: 24, volMult: 1.6, atrMult: 2.2, atrPeriod: 14 },
      steady:       { entryN: 32, volPeriod: 28, volMult: 1.8, atrMult: 2.5, atrPeriod: 14 },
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
      aggressive:   { kcPeriod: 20, kcMult: 1.6, adxPeriod: 14, adxMin: 15, atrMult: 2.0, atrPeriod: 14 },
      balanced:     { kcPeriod: 24, kcMult: 2.0, adxPeriod: 14, adxMin: 22, atrMult: 2.2, atrPeriod: 14 },
      steady:       { kcPeriod: 30, kcMult: 2.2, adxPeriod: 14, adxMin: 26, atrMult: 2.5, atrPeriod: 14 },
    },
  },
  {
    // S9 波动率压缩蓄势突破：用布林带宽（stdev/价格）度量波动收缩，
    // 带宽 ≤ squeezePct 视为「弹簧压紧」，随后价格突破唐奇安通道顺势进场。
    // 与唐奇安/肯特纳的正交点：它只在「低波动后的第一根扩张」出手，不在常态波动里追突破。
    id: 'volatility-squeeze',
    name: '波动率压缩蓄势突破',
    family: '波动率蓄势',
    market: '低波动横盘后的扩张启动。带宽收缩到历史低位说明多空蓄势，向上/向下突破通道时顺势进场，避免在常态波动里反复假突破。',
    logic: [
      '蓄势条件：布林带宽 = (上轨−下轨)/中轨 ≤ squeezePct（带宽处于压缩状态）',
      '多头：蓄势后收盘 > 前 breakN 根最高（不含当前根）',
      '空头：蓄势后收盘 < 前 breakN 根最低',
      '止损 = 档位 stopLossPct；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['bollinger', 'donchian', 'atr', 'candles'],
    tiers: {
      aggressive:   { bbPeriod: 20, bbMult: 2.0, squeezePct: 8, breakN: 20, atrPeriod: 14, atrMult: 2.0 },
      balanced:     { bbPeriod: 20, bbMult: 2.0, squeezePct: 6, breakN: 25, atrPeriod: 14, atrMult: 2.2 },
      steady:       { bbPeriod: 24, bbMult: 2.0, squeezePct: 5, breakN: 30, atrPeriod: 14, atrMult: 2.5 },
    },
  },
  {
    // S10 量能能量突破：成交量是独立于价格的确认维度（原 8 策略里只有 volume-breakout 用了量，
    // 且它是价格突破+放量的组合）。本策略用「量比 = 当前量 / 均量」的持续放大 + OBV 方向斜率，
    // 构造纯量能驱动的进场信号，与价格型趋势因子正交。
    id: 'volume-energy',
    name: '量能能量突破',
    family: '量能驱动',
    market: '资金持续流入/流出的急变段。量比连续放大且能量潮（OBV）方向一致时进场，捕捉价格尚未充分反映的资金动能。',
    logic: [
      '多头：量比 = 当前成交量 / 均量(volPeriod) ≥ volRatio，且 OBV 斜率 > 0（资金净流入）',
      '空头：量比 ≥ volRatio，且 OBV 斜率 < 0（资金净流出）',
      '量比不足一律不做（量能是硬确认项）',
      '止损 = 档位 stopLossPct；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['volume', 'obv', 'atr', 'candles'],
    tiers: {
      aggressive:   { volPeriod: 20, volRatio: 1.3, obvSlopeN: 5, atrPeriod: 14, atrMult: 2.0 },
      balanced:     { volPeriod: 20, volRatio: 1.6, obvSlopeN: 8, atrPeriod: 14, atrMult: 2.2 },
      steady:       { volPeriod: 24, volRatio: 1.8, obvSlopeN: 10, atrPeriod: 14, atrMult: 2.5 },
    },
  },
  {
    // S11 RSI 极端反转：均值回归家族的独立成员，与布林带正交。
    // 布林用「价格 vs 统计通道」，本策略用「RSI 超买超卖 + 背离确认」，
    // 只在 RSI 走到极端且随后回落/回升（拐头）时进场，不接下落中的刀。
    // 2026-12-25 回溯停用：稳健档原阈值 20/22 零信号，放宽到 25/26 后 25d 仍 −4.36%、
    // 210d 仅 +2.10%（10 笔），与布林带同属均值回归族，趋势市不稳定；界面不再提供新选。
    status: 'disabled',
    id: 'rsi-extreme',
    name: 'RSI 极端反转',
    family: '均值回归（RSI）',
    market: '超买超卖后的均值回归。RSI 触及极端区后拐头才进场，配合 ADX 上限排除强趋势里的假超买超卖。',
    logic: [
      '多头：上一根 RSI ≤ oversold 且本根 RSI > 上一根（超卖后拐头向上），ADX < adxMax',
      '空头：上一根 RSI ≥ 100−oversold 且本根 RSI < 上一根（超买后拐头向下），ADX < adxMax',
      'ADX 高于上限说明进入强趋势，不做逆势反转',
      '止损 = 档位 stopLossPct；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['rsi', 'adx', 'atr', 'candles'],
    tiers: {
      aggressive:   { rsiPeriod: 14, oversold: 30, adxPeriod: 14, adxMax: 30, atrPeriod: 14, atrMult: 2.0 },
      balanced:     { rsiPeriod: 14, oversold: 25, adxPeriod: 14, adxMax: 26, atrPeriod: 14, atrMult: 2.2 },
      steady:       { rsiPeriod: 14, oversold: 20, adxPeriod: 14, adxMax: 22, atrPeriod: 14, atrMult: 2.5 },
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
      '跨类别投票（2026-12-02 重构）：趋势(donchian突破)/动量(MACD)/量能(OBV斜率)/波动(布林带宽压缩后突破)/反转(RSI极端拐头) 五类各 1 票，+1多/-1空/0弃权',
      '开仓：同方向票数 ≥ voteThreshold（默认 2）且同向票 - 反向票 ≥ voteMinNet（默认 1）且同向票来自 ≥ crossFamilyMin（默认 2）个不同类别——避免 4 个同源趋势因子退化成单边票',
      'ADX 门槛 adxMin（三档 23~28）用于趋势/动量票；反转票要求 ADX≤adxMaxForReversion 只在无趋势时生效；波动票要求带宽≤squeezePct 压缩后突破',
      '止损 = 档位 stopLossPct；止盈 = 档位 takeProfitPct',
    ],
    indicators: ['donchian', 'macd', 'adx', 'rsi', 'obv', 'volume', 'bollinger', 'atr', 'candles'],
    tiers: {
      // ADX 门槛 2026-12-01 整体上移到甜点区 23→28（原十档 22~31）。
      // 210 天 BTC/ETH 回测显示 adx<22 时方向正确率仅 39%、止损笔数是甜点区的近 2 倍；
      // 反向做更亏（−39.6%）证明不是方向反了，是弱趋势假信号太多，唯有提高门槛有效。
      aggressive:   { adxPeriod: 14, adxMin: 23, voteThreshold: 2, voteMinNet: 1, crossFamilyMin: 2, voteDonchianN: 25, macdFast: 12, macdSlow: 26, macdSignal: 9, obvSlopeN: 5, obvEps: 0.001, volPeriod: 20, bbPeriod: 20, bbMult: 2, squeezePct: 8, rsiPeriod: 14, rsiOversold: 30, adxMaxForReversion: 30, atrPeriod: 14, atrMult: 2.0 },
      balanced:     { adxPeriod: 14, adxMin: 26, voteThreshold: 2, voteMinNet: 1, crossFamilyMin: 2, voteDonchianN: 25, macdFast: 12, macdSlow: 26, macdSignal: 9, obvSlopeN: 8, obvEps: 0.001, volPeriod: 20, bbPeriod: 20, bbMult: 2, squeezePct: 6, rsiPeriod: 14, rsiOversold: 25, adxMaxForReversion: 26, atrPeriod: 14, atrMult: 2.2 },
      steady:       { adxPeriod: 14, adxMin: 28, voteThreshold: 2, voteMinNet: 1, crossFamilyMin: 2, voteDonchianN: 25, macdFast: 12, macdSlow: 26, macdSignal: 9, obvSlopeN: 10, obvEps: 0.001, volPeriod: 24, bbPeriod: 24, bbMult: 2, squeezePct: 5, rsiPeriod: 14, rsiOversold: 20, adxMaxForReversion: 22, atrPeriod: 14, atrMult: 2.5 },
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
// 3 档严格单调收紧：positionPct / leverage / riskPerTradePct 递减。
//
// 杠杆四锚点（2026-12-01 用户定，封顶 20x）：极端 20x、平衡 16x、保守 10x。
//   依据：风险预算绑定机制下单笔收益与杠杆无关（8~30x 扫净收益完全相同），
//   杠杆只放大保证金占用与爆仓风险。策略有效止损 3.2%，30x 逐仓爆仓距离仅
//   2.33%（1/30−维持保证金 1%）< 止损线 → 止损单尚未触发就先强平，部分止盈/移损全失效。
//   封顶 20x 时爆仓距离 4.0% > 3.2% 止损，留 0.8% 插针余量，止损始终先于爆仓触发。
// 2026-12-01 精简为 3 档后，杠杆取原十档中的三个锚点：激进 19x / 平衡 16x / 稳健 14x。
// 注意：杠杆只影响**新开仓**——开仓前调 okx swap leverage 设置，已开仓位
// （含台账里的历史单）保持原杠杆不动，平仓路径也绝不改杠杆。
//
// 止损/止盈随杠杆反向收紧（用户定，2026-11-26 修正）：
//   杠杆越高 → 价格波动被放大越多 → 止损/止盈百分比必须越小，快进快出；
//   杠杆越低 → 可以给更大空间，等更大的止盈。
//   所以两列都是「越激进越小、越保守越大」，与 leverage 反向。
// 三档都保持盈亏比 ≈ 2（止盈 = 止损 × 2），各档保证金层面的风险才均衡：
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
  // 三档 = 入场强度(tiers) × 资金强度(仓位/杠杆/单笔风险/回撤上限) × 出场节奏(部分止盈)。
  // 止损/止盈**各档统一**：SL 3.2% / TP 8.5%（2026-12-01 精简为三档后沿用原十档的最优带）。
  //   依据：210 天 15m × 5 币全历史网格扫描（SL 2.2~4.5 × TP 6~13，含费 0.05%），
  //   多因子投票制的盈利集中在极窄的 SL 3.0~3.2 / TP 8.1~10 区间，且与档位无关；
  //   旧设计让 SL 从 2.5 线性拉到 4.5、TP 从 7.5 拉到 14，结果十档里有六档落在亏损区
  //   （extreme −74、cautious −5、conservative −3、ultra −3）。统一到最优带后十档全正，
  //   且收益严格随风险档递增（extreme 132 / aggressive 129 … ultra 7 USDT，210 天）。
  // 2026-12-25 回溯整改：三档止损/止盈/单笔风险做出温和梯度（详见 docs/STRATEGY_REVIEW_2026-12-25.md）：
  //   越激进 → 仓位/杠杆/单笔风险更大、止损更宽、止盈更远（让利润跑）；
  //   越保守 → 仓位/杠杆/单笔风险更小、止损更紧、止盈更近但盈亏比略高（先换现金）。
  //   梯度经 25d 5 标的 + 210d BTC 对照筛选：3.0/8.2/7、3.2/8.5/6、3.3/9.0/5
  //   在「两段止盈开启、ATR 止损默认关闭」下 25d 424.4%、210d 295.9%（4 代表策略 × 3 档合计），
  //   优于 mild(8/6/4) 且保留风险分级；SL×杠杆 < 100%、爆仓距离 > SL、盈亏比 2.66~2.73 均不放松。
  //   两段式部分止盈（2026-12-20 用户要求，2026-12-25 回溯确认保留）：第一段统一平 70%、第二段全平剩余。
  //   slAtrMult 默认 0（关闭）：在「slAtrMaxPct ≤ 本档 SL」的安全约束下，启用 ATR 止损
  //   25d 略好但 210d 腰斩（narrow 295.9% → 219.3%）；不放宽止损上限则不宜默认开启。
  //   slAtrMaxPct 与本档 SL 对齐：用户手动开启 ATR 止损时只收紧不放宽，防止实际止损宽于
  //   computeSize 按固定 stopLossPct 计算的风险基数。
  // 约束：pct1 < pct2 < takeProfitPct —— 否则第二段永远等不到（OCO 的 TP 会先全平）。_test_strategy 有断言。
  aggressive:   { positionPct: 40, leverage: 19, stopLossPct: 3.0, takeProfitPct: 8.2, riskPerTradePct: 7.0, maxDrawdownPct: 30, maxOrdersPerMinute: 6, partialTakePct: 5.0, partialTakeFrac: 0.70, partialTakePct2: 7.0, slAtrMult: 0, slAtrMinPct: 1.5, slAtrMaxPct: 3.0 },
  balanced:     { positionPct: 20, leverage: 16, stopLossPct: 3.2, takeProfitPct: 8.5, riskPerTradePct: 6.0, maxDrawdownPct: 20, maxOrdersPerMinute: 4, partialTakePct: 4.5, partialTakeFrac: 0.70, partialTakePct2: 6.5, slAtrMult: 0, slAtrMinPct: 1.5, slAtrMaxPct: 3.2 },
  steady:       { positionPct: 12, leverage: 14, stopLossPct: 3.3, takeProfitPct: 9.0, riskPerTradePct: 5.0, maxDrawdownPct: 12, maxOrdersPerMinute: 3, partialTakePct: 4.0, partialTakeFrac: 0.70, partialTakePct2: 6.0, slAtrMult: 0, slAtrMinPct: 1.5, slAtrMaxPct: 3.3 },
};


// 返回该档位的风控边界（新对象，可直接写入 config.risk）。
export function riskPreset(tier) {
  const base = RISK_PRESETS[normalizeTierId(tier)];
  if (!base) return null;
  return { ...base, circuitBreaker: true };
}

// 兼容旧字段：maxOrderSize / maxTotalPosition 由 positionPct 派生，不再手填。
export function derivedRiskNote(tier) {
  const p = RISK_PRESETS[normalizeTierId(tier)];
  if (!p) return '';
  return `单笔名义上限 = 权益 × ${p.positionPct}% × ${p.leverage}x；`
    + `总仓位上限 = 权益 × ${p.positionPct}% × ${p.leverage}x × 3（约三笔满仓）`;
}

// ---------------------------------------------------------------------------
// 配置读写辅助
// ---------------------------------------------------------------------------

// 当前选中的策略 + 档位（未选返回 null）。老档位 id 会被归一化。
export function selected(config, tier) {
  const sid = config?.strategy?.strategyId;
  const s = strategyById(sid);
  if (!s) return null;
  const tid = normalizeTierId(tier || config?.strategy?.tier);
  if (!TIER_IDS.includes(tid)) return null;
  return { strategy: s, tier: tid, params: { ...s.tiers[tid] } };
}

// 该策略在某档位下的完整参数（含风控），供界面「选择即预览」用。
export function preview(strategyId, tier) {
  const s = strategyById(strategyId);
  const tid = normalizeTierId(tier);
  if (!s || !TIER_IDS.includes(tid)) return null;
  return {
    strategyId,
    name: s.name,
    family: s.family,
    market: s.market,
    logic: s.logic,
    tier: tid,
    tierName: tierById(tid).name,
    params: { ...s.tiers[tid] },
    risk: riskPreset(tid),
    note: derivedRiskNote(tid),
  };
}

// 全部 11 策略（9 启用 + 2 停用）× 3 档位的对照表（文档与界面共用同一份数据，避免两边写不一致）。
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
