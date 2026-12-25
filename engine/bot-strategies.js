// engine/bot-strategies.js
// 交易范围新增的四类机器人策略：合约网格、合约马丁格尔、现货网格、现货马丁格尔。
// 设计原则：
//   1) 这些是「程序内策略状态机」，不调用 OKX 交易所侧机器人，也不新增任何绕过链路；
//      生成的信号与现有 11 策略库完全同一条下单链路（预算闸 / 最低可用资金 / 风控 /
//      强制止损闸 / 防重复 / 台账），所以不会绕过任何安全边界。
//   2) 每个机器人类型隐含一个底层 instType（合约网格/马丁 → SWAP，现货网格/马丁 → SPOT）。
//      同一标的若勾了多个机器人类型，按 BOT_SCOPE_TYPES 顺序只运行优先级最高的一个。
//   3) 状态（锚定价、已加仓层数、最近买入价、持仓量、均价）持久化在 bot-state*.json，
//      路径由台账路径派生，按实盘/模拟盘隔离。
//   4) 纯函数（gridPlan / martingalePlan）与 I/O 分开，便于离线单测。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  BOT_SCOPE_TYPES, BOT_SCOPE_INST, allowedBotTypes, resolveTdMode,
} from './config.js';
import { computeSize } from './sizing.js';
import { contractSpec, lastPrice } from './strategy.js';
import { roundToTick, roundToLot } from './indicators.js';
import { ledgerPath } from './budget.js';
import { emit } from './events.js';

// 内置参数（不新增配置项；如需调整可后续加配置，本次不动其它配置项）。
export const BOT_PARAMS = Object.freeze({
  CONTRACT_GRID: Object.freeze({ stepPct: 1, maxLevels: 5, mult: 1 }),
  CONTRACT_MARTINGALE: Object.freeze({ stepPct: 2, maxLayers: 4, mult: 2, takeProfitPct: 3 }),
  SPOT_GRID: Object.freeze({ stepPct: 1, maxLevels: 5, mult: 1 }),
  SPOT_MARTINGALE: Object.freeze({ stepPct: 2, maxLayers: 4, mult: 2, takeProfitPct: 3 }),
});

export function isGridBot(botType) {
  return botType === 'CONTRACT_GRID' || botType === 'SPOT_GRID';
}

// 台账路径派生机器人状态路径：program_positions-live.json → bot-state-live.json。
export function botStatePath(config) {
  const p = String(ledgerPath(config) || '');
  if (/program_positions(-[^.]+)?\.json$/.test(p)) {
    return p.replace(/program_positions(-[^.]+)?\.json$/, 'bot-state$1.json');
  }
  return `${p}.bot-state.json`;
}

export function readBotState(config) {
  const p = botStatePath(config);
  try {
    if (!existsSync(p)) return {};
    const obj = JSON.parse(readFileSync(p, 'utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch {
    return {};
  }
}

export function writeBotState(config, state) {
  const p = botStatePath(config);
  try {
    mkdirSync(dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(state || {}, null, 2), 'utf8');
    renameSync(tmp, p);
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, path: p, error: e.message };
  }
}

export function botStateKey(botType, instId) {
  return `${String(botType).toUpperCase()}|${String(instId).toUpperCase()}`;
}

export function botStrategyId(botType) {
  return `bot:${String(botType).toUpperCase()}`;
}

// 网格纯函数：跌到锚定价下方 stepPct 买入，再跌加仓（最多 maxLevels 层），
// 涨回最近买入价上方 stepPct 全部止盈。状态只读，不修改传入对象。
export function gridPlan({ px, state, params }) {
  const p = Number(px);
  const stepPct = Number(params?.stepPct);
  const maxLevels = Number(params?.maxLevels);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(stepPct) || stepPct <= 0) {
    return { action: 'hold', reason: '价格或参数无效' };
  }
  const st = state || {};
  const anchor = Number(st.anchorPx);
  const layers = Math.max(0, Number(st.layers) || 0);
  const lastBuy = Number(st.lastBuyPx);
  if (!Number.isFinite(anchor) || anchor <= 0) {
    return { action: 'hold', reason: '锚定价未初始化' };
  }
  if (layers > 0) {
    if (Number.isFinite(lastBuy) && lastBuy > 0 && p >= lastBuy * (1 + stepPct / 100)) {
      return { action: 'close', reason: `网格止盈：现价 ${p} 回到最近买入价 ${lastBuy} 上方 ${stepPct}%` };
    }
    if (layers < maxLevels && p <= anchor * (1 - (stepPct / 100) * (layers + 1))) {
      return { action: 'buy', layer: layers + 1, reason: `网格加仓：第 ${layers + 1} 层触发` };
    }
    return { action: 'hold' };
  }
  if (p <= anchor * (1 - stepPct / 100)) {
    return { action: 'buy', layer: 1, reason: '网格首买：跌破锚定价' };
  }
  return { action: 'hold' };
}

// 马丁格尔纯函数：首层直接开，价格每跌 stepPct 加一层（最多 maxLayers 层，金额按 mult 倍递增），
// 现价达到持仓均价上方 takeProfitPct 全部止盈。
export function martingalePlan({ px, state, params }) {
  const p = Number(px);
  const stepPct = Number(params?.stepPct);
  const maxLayers = Number(params?.maxLayers);
  const tpPct = Number(params?.takeProfitPct);
  if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(stepPct) || stepPct <= 0
      || !Number.isFinite(tpPct) || tpPct <= 0) {
    return { action: 'hold', reason: '价格或参数无效' };
  }
  const st = state || {};
  const layers = Math.max(0, Number(st.layers) || 0);
  const lastBuy = Number(st.lastBuyPx);
  const avgPx = Number(st.avgPx);
  if (layers <= 0) {
    return { action: 'open', layer: 1, reason: '马丁首层开仓' };
  }
  if (Number.isFinite(avgPx) && avgPx > 0 && p >= avgPx * (1 + tpPct / 100)) {
    return { action: 'close', reason: `马丁止盈：现价 ${p} 达到均价 ${avgPx} 上方 ${tpPct}%` };
  }
  if (layers < maxLayers && Number.isFinite(lastBuy) && lastBuy > 0 && p <= lastBuy * (1 - stepPct / 100)) {
    return { action: 'add', layer: layers + 1, reason: `马丁加仓：第 ${layers + 1} 层触发` };
  }
  return { action: 'hold' };
}

// 为一个标的按底层 instType 选机器人类型（按 BOT_SCOPE_TYPES 优先级取第一个）。
export function botTypeForInst(botTypes, instType) {
  const it = String(instType || '').toUpperCase();
  for (const t of BOT_SCOPE_TYPES) {
    if (botTypes.includes(t) && BOT_SCOPE_INST[t] === it) return t;
  }
  return null;
}

// 扫描机器人策略，生成与 scanDetailed 同形的信号。
// opts: { equity, currentNotional, maxOrderSize, maxTotalPosition, maxMargin }
export function scanBotStrategies(config, targets, opts = {}) {
  const botTypes = allowedBotTypes(config);
  const out = { signals: [], skips: [], scanned: 0 };
  if (!botTypes.length || !Array.isArray(targets) || !targets.length) return out;
  const state = readBotState(config);
  let dirty = false;
  const equityUsd = Number(opts.equity);
  const risk = config?.risk || {};
  const leverage = Number(risk.leverage);
  const slPct = Number(risk.stopLossPct);
  const tpPct = Number(risk.takeProfitPct);

  for (const inst of targets) {
    const instId = String(inst?.instId || '').trim();
    const instType = String(inst?.instType || '').toUpperCase();
    const botType = botTypeForInst(botTypes, instType);
    if (!botType) continue;
    out.scanned++;
    if (!instId) continue;
    const spec = contractSpec(config, instType, instId);
    if (!spec.ok) {
      out.skips.push({ instId, botType, reason: `合约规格取不到：${spec.error || 'unknown'}` });
      continue;
    }
    const lp = lastPrice(config, instId);
    if (!lp.ok || !(Number(lp.last) > 0)) {
      out.skips.push({ instId, botType, reason: `最新价取不到：${lp.error || 'unknown'}` });
      continue;
    }
    const px = Number(lp.last);
    const key = botStateKey(botType, instId);
    let st = state[key];
    if (!st || typeof st !== 'object' || !Number.isFinite(Number(st.anchorPx))) {
      st = { anchorPx: px, layers: 0, lastBuyPx: null, qty: 0, avgPx: 0 };
      state[key] = st;
      dirty = true;
    }
    const params = BOT_PARAMS[botType];
    const plan = isGridBot(botType)
      ? gridPlan({ px, state: st, params })
      : martingalePlan({ px, state: st, params });
    if (plan.action === 'hold') continue;

    if (plan.action === 'close') {
      out.signals.push({
        instId, instType, sector: inst.sector || '机器人策略',
        strategyId: botStrategyId(botType), botType, action: 'close',
        side: 'sell', posSide: 'long', reason: plan.reason,
      });
      continue;
    }

    // 开仓 / 加仓：止损止盈参数缺失 → fail-closed 跳过（与现有策略一致）。
    if (!Number.isFinite(slPct) || slPct <= 0 || !Number.isFinite(tpPct) || tpPct <= 0) {
      out.skips.push({ instId, botType, reason: '风控止损/止盈比例无效（fail-closed）' });
      continue;
    }
    if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
      out.skips.push({ instId, botType, reason: '权益取不到（不假设本金）' });
      continue;
    }
    const effLever = spec.isSpot ? 1 : leverage;
    if (!spec.isSpot && (!Number.isFinite(effLever) || effLever <= 0)) {
      out.skips.push({ instId, botType, reason: '杠杆无效' });
      continue;
    }
    const size = computeSize({
      equityUsd,
      price: px,
      ctVal: spec.ctVal,
      positionPct: Number(risk.positionPct),
      leverage: effLever,
      riskPerTradePct: Number(risk.riskPerTradePct),
      stopLossPct: slPct,
      maxOrderSize: opts.maxOrderSize,
      maxTotalPosition: opts.maxTotalPosition,
      currentNotional: opts.currentNotional,
      maxMargin: opts.maxMargin,
      lotSz: spec.lotSz,
      minSz: spec.minSz,
    });
    if (!(Number(size?.sz) > 0)) {
      out.skips.push({ instId, botType, reason: size?.binding || '算仓失败' });
      continue;
    }
    // 马丁格尔加仓金额按 mult^(layer-1) 放大；网格每层等额。
    const layer = Number(plan.layer) || 1;
    const mult = Math.pow(Number(params.mult) || 1, layer - 1);
    const rawSz = Number(size.sz) * mult;
    const sz = roundToLot(rawSz, spec.lotSz, spec.minSz);
    if (!(Number(sz) > 0)) {
      out.skips.push({ instId, botType, reason: '放大后张数低于最小下单量' });
      continue;
    }
    const ratio = sz / Number(size.sz);
    const notional = Number(size.notional) * ratio;
    const margin = Number(size.margin) * ratio;
    if (!(notional > 0) || !(margin > 0)) {
      out.skips.push({ instId, botType, reason: '名义或保证金无效' });
      continue;
    }
    const slTick = roundToTick(px * (1 - slPct / 100), spec.tickSz);
    const tpTick = roundToTick(px * (1 + tpPct / 100), spec.tickSz);
    if (!(slTick > 0) || !(tpTick > 0) || slTick >= px || tpTick <= px) {
      out.skips.push({ instId, botType, reason: '止损/止盈价不合法（fail-closed）' });
      continue;
    }
    out.signals.push({
      instId, instType, sector: inst.sector || '机器人策略',
      strategyId: botStrategyId(botType), botType, botLayer: layer,
      tier: config?.strategy?.tier ?? null,
      adaptive: { active: false },
      side: 'buy', posSide: 'long',
      tdMode: spec.isSpot ? 'cash' : resolveTdMode(config),
      ordType: 'market',
      sz, refPrice: px,
      slTriggerPx: slTick, slOrdPx: -1,
      tpTriggerPx: tpTick, tpOrdPx: -1,
      slPct, tpPct, slBasis: 'pct',
      notional, margin, leverage: effLever,
      binding: size.binding,
      allowAdd: layer > 1,
      botAnchorPx: Number(st.anchorPx),
      reason: plan.reason,
    });
  }
  if (dirty) {
    const w = writeBotState(config, state);
    if (!w.ok) emit(config, 'bot_state_write_error', { error: w.error });
  }
  return out;
}

// 下单成功后更新机器人状态（由 trader 在真实下单成功 / 全部平仓成功后调用）。
// fill: { sz } 实际成交张数（现货/期权回查值优先）。
export function noteBotOrder(config, signal, fill = {}) {
  if (!signal?.botType) return { ok: true };
  const state = readBotState(config);
  const key = botStateKey(signal.botType, signal.instId);
  let st = state[key];
  if (!st || typeof st !== 'object') {
    st = { anchorPx: Number(signal.refPrice) || null, layers: 0, lastBuyPx: null, qty: 0, avgPx: 0 };
  }
  if (signal.action === 'close') {
    st.layers = 0;
    st.lastBuyPx = null;
    st.qty = 0;
    st.avgPx = 0;
    st.anchorPx = null;
  } else {
    const layer = Number(signal.botLayer) || 1;
    const sz = Math.abs(Number(fill.sz) || 0);
    const px = Number(signal.refPrice) || 0;
    const prevQty = Number(st.qty) || 0;
    const newQty = prevQty + sz;
    if (newQty > 0 && px > 0) {
      st.avgPx = ((Number(st.avgPx) || 0) * prevQty + px * sz) / newQty;
    }
    st.qty = newQty;
    st.layers = layer;
    st.lastBuyPx = px > 0 ? px : st.lastBuyPx;
    if (!Number.isFinite(Number(st.anchorPx)) && px > 0) st.anchorPx = px;
  }
  state[key] = st;
  const w = writeBotState(config, state);
  if (!w.ok) emit(config, 'bot_state_write_error', { error: w.error });
  return { ok: w.ok, state: st };
}
