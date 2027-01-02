// engine/trader.js
// 自动买卖流程：策略信号 -> 风控前置 -> 组单 -> 官方 CLI 下单 -> 跟踪/对账。
// 硬门禁：preflight.canTrade=false 或 dryRun=true 时绝不真实下单。
//
// 相对旧版的改动：
//   1) 信号来自「策略库 + 档位」（engine/strategy.js），不再是手填阈值
//   2) 风控用运行时派生的名义上限（按实时 totalEq × positionPct × leverage）
//   3) 下单前统一把止损止盈挂上（slTriggerPx / tpTriggerPx），不是裸市价单
//   4) 只用「程序自己的仓位」算已用敞口 —— 用户手工开的仓既不计额度、也不阻拦程序
//   5) 新增 engine.budgetUsd 硬上限：程序累计占用保证金不能超过这笔钱
import { preflight, isAllowedInstType, deriveRiskCaps, reloadLoopConfig, ALLOWED_INST_TYPES, resolveTdMode, allowedBotTypes, botInstTypesFor } from './config.js';
import { scanDetailed, equityOf, contractSpec, lastPrice } from './strategy.js';
import { scanBotStrategies, noteBotOrder } from './bot-strategies.js';
import { computeSize } from './sizing.js';
import { riskCheck } from './risk.js';
import { trade, account } from './okx.js';
import { emit, alert } from './events.js';
import { makeRateLimiter } from './util.js';
import { noteAuthFailure } from './authfix.js';
import { budgetOf, budgetCheck, sizingEquityOf, readLedger, writeLedger, reconcile, makeClOrdId, programExposureFromFills, programExposureMargin } from './budget.js';
import { decide, closePlan, normalizePosSide } from './position.js';
import { checkExchangeSameSidePosition } from './position-gate.js';
import { checkLiquidationGate } from './liquidation-gate.js';
import { partialTakeOf, partialTakePlan } from './partial.js';
import { roundToLot } from './indicators.js';
import { stopLossGuard } from './stop-loss-guard.js';
import { readDrawdownState, writeDrawdownState, readEventRows, realizedPnlFromEvents, unrealizedPnlOf, evaluateDrawdown } from './drawdown.js';

// 同步开单（实盘主导、模拟盘跟随）：共享订单的读写与幂等去重。
import {
  syncRole, writeSharedOrders, readSharedOrders, readSyncCursor, writeSyncCursor,
  pendingFollowOrders, orderSyncId, writerAppend,
} from './trade-sync.js';
import { buildFollowSignal } from './trade-sync-signal.js';

import { aiGateSync } from './ai.js';
import { optimizerOf, shouldOptimize, validateAdjust, applyAdjust } from './ai-optimizer.js';
import {
  orderGuardOf, readCooldowns, writeCooldowns, checkCooldown, markCooldown,
  checkRecentActivity, checkAvailableBalance, usdtAvailableFromBalance,
  checkMinOpenAvailable, MIN_OPEN_AVAILABLE_USD, DEFAULT_COOLDOWN_MS,
} from './order-guard.js';
import {
  safetyConfigOf, readSafetyState, writeSafetyState, readTripMarker, setTripMarker,
  evaluateBudget, evaluateConsistency, classifyExposureCoverage, evaluateStrategyFit, decideTick,
} from './safety.js';

// 交易所侧门槛类错误（不是程序故障，不该触发熔断）：
//   51198 = 期权合约未在网页/App 期权链激活（外部操作，插件无法代做）；
//   50016 = ordType 与 instId 不匹配（历史上期权市价被拒，现已强制限价）。
// 这类错误每轮都会出现（只要合约没激活），若计入 errors 会在 errorTrip(3) 轮后误熔断。
const VENUE_GATE_RE = /\b(51198|50016)\b/;
export function isVenueGateError(err) { return VENUE_GATE_RE.test(String(err || '')); }

// 把 CLI orders 返回（可能是 [..] / {data:[..]} / [{data:[..]}]）拍平成行数组。
function flattenOrders(data) {
  let rows = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : []);
  if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
  return rows;
}

// 取交易所真实持仓行（含用户手工仓）。只用来对账，不直接当程序敞口。
function positionsOf(config) {
  const res = account.positions(config);
  if (!res.ok) return { ok: false, rows: [], error: res.error };
  let rows = Array.isArray(res.data) ? res.data : [];
  if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
  return { ok: true, rows, error: null };
}

// 现货持仓不在 account.positions 里，要从 account.balance 的 coin 明细构造 pseudo 持仓行。
// 只为台账里出现的 SPOT 标的构造（base 币 = instId 的 '-' 前半段，如 BTC-USDT → BTC）。
// 返回 { ok, rows:[{instId,posSide:'long',pos,notionalUsd,markPx}] }。
function spotPositionsOf(config, entries) {
  const spotEntries = (entries || []).filter((e) => String(e.instType).toUpperCase() === 'SPOT');
  if (!spotEntries.length) return { ok: true, rows: [] };
  const res = account.balance(config);
  if (!res.ok) return { ok: false, rows: [], error: res.error };
  let data = Array.isArray(res.data) ? res.data[0] : res.data;
  if (Array.isArray(data?.data)) data = data.data[0];
  const details = Array.isArray(data?.details) ? data.details : [];
  const byCcy = new Map();
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    byCcy.set(String(d.ccy || '').toUpperCase(), {
      eq: Math.abs(Number(d.eq) || 0),
      eqUsd: Math.abs(Number(d.eqUsd) || 0),
    });
  }
  const rows = [];
  for (const e of spotEntries) {
    const base = String(e.instId).split('-')[0].toUpperCase();
    const coin = byCcy.get(base);
    if (!coin || !(coin.eq > 0)) continue;
    rows.push({
      instId: e.instId, posSide: 'long', pos: coin.eq,
      notionalUsd: coin.eqUsd, markPx: coin.eq > 0 ? coin.eqUsd / coin.eq : 0,
    });
  }
  return { ok: true, rows };
}

// 取台账里每个合约的成交明细（只对台账里出现的合约拉，省调用）。
// 用途：判断「台账那笔程序仓是否还真实存在」—— 实盘同向持仓可能全是用户手工开的，
// 只看总张数会被 min(台账, 实盘) 误判成程序仓（曾把用户 2.07 张人工 ETH 当成程序仓显示）。
// 失败不阻断交易：拿不到成交明细就退回原来的「只按持仓张数」对账。
function fillsForLedger(config, entries, extraInstIds = []) {
  // 2026-11-26 事故：台账漏记的程序仓（SOL 空单 17.87 张）从不被查成交，
  // 预算闸只信台账 → 形同虚设。这里把交易范围内的标的也纳入查询，
  // 才能发现「台账没有、但实盘有程序敞口」的仓位。
  const ids = [...new Set([
    ...(entries || []).map((e) => String(e.instId).toUpperCase()),
    ...extraInstIds.map((x) => String(x).toUpperCase()),
  ].filter(Boolean))];
  if (!ids.length) return { ok: true, map: {} };
  const map = {};
  let any = false;
  for (const instId of ids) {
    const instType = (entries.find((e) => String(e.instId).toUpperCase() === instId) || {}).instType || 'SWAP';
    const r = trade.fills(config, instType, instId);
    if (!r.ok) continue;
    let rows = Array.isArray(r.data) ? r.data : [];
    if (rows.length && Array.isArray(rows[0]?.data)) rows = rows[0].data;
    map[instId] = rows;
    any = true;
  }
  return any ? { ok: true, map } : { ok: false, map: {} };
}

// 兜底：某些返回结构里没有 notionalUsd，用「张数 × 标记价」保守估计（仅用于旧口径展示）。
function notionalOfRows(rows) {
  let sum = 0;
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const nUsd = Number(r.notionalUsd);
    if (Number.isFinite(nUsd)) { sum += Math.abs(nUsd); continue; }
    const pos = Number(r.pos);
    const mark = Number(r.markPx);
    if (Number.isFinite(pos) && Number.isFinite(mark)) sum += Math.abs(pos * mark);
  }
  return sum;
}

// 两段式部分止盈：程序仓浮盈达到阈值时 reduceOnly 分批落袋。
//   第一段（partialStage 0→1）：达 partialTakePct% → 平 partialTakeFrac 比例（默认 70%）；
//   第二段（partialStage 1→2）：达 partialTakePct2% → 平掉剩余全部（全平）。
// 只动台账里的程序仓、只减不加、按阶段推进、未过门禁只记意图。
// 返回 { changed, count }：changed 用于让调用方落盘台账。
function checkPartialTakes(config, pf, rows, rec) {
  const cfgAll = partialTakeOf(config.risk);
  if (!cfgAll.enabled) return { changed: false, count: 0, enabled: false };
  let changed = false;
  let count = 0;
  for (const e of rec.kept) {
    // 机器人策略（网格/马丁）的仓位由策略状态机自己管理平仓，不走两段式部分止盈。
    if (String(e.strategyId || '').startsWith('bot:')) continue;
    const row = (rows || []).find((r) => r
      && String(r.instId).toUpperCase() === String(e.instId).toUpperCase()
      && normalizePosSide(r.posSide) === normalizePosSide(e.posSide));
    // 台账条目可能带自己的触发点（ATR 归一化按波动率缩放），优先用它；否则用档位配置。
    // partialTakePlan 会按 e.partialStage 决定当前用 pct（第一段）还是 pct2（第二段）。
    const pct = Number.isFinite(Number(e.partialPct)) && Number(e.partialPct) > 0
      ? Number(e.partialPct) : cfgAll.pct;
    const pct2 = Number.isFinite(Number(e.partialPct2)) && Number(e.partialPct2) > pct
      ? Number(e.partialPct2) : cfgAll.pct2;
    const frac = Number.isFinite(Number(e.partialFrac)) && Number(e.partialFrac) > 0 && Number(e.partialFrac) < 1
      ? Number(e.partialFrac) : cfgAll.frac;
    const plan = partialTakePlan({ entry: e, row, pct, pct2, frac });
    if (!plan.ok) {
      // 「未达阈值」是常态，不刷日志；其它原因才记，方便排查为何没减。
      if (!/未达 /.test(plan.reason)) {
        emit(config, 'partial_take_skip', {
          instId: e.instId, posSide: e.posSide, stage: plan.stage ?? null, reason: plan.reason,
        });
      }
      continue;
    }
    const spec = contractSpec(config, e.instType || 'SWAP', e.instId);
    if (!spec.ok) {
      emit(config, 'partial_take_skip', { instId: e.instId, reason: `取不到合约规格：${spec.error}` });
      continue;
    }
    const szOwn = Math.abs(Number(e.sz) || 0);
    // 第一段按比例、按 lotSz/minSz 向下取整；第二段全平直接用台账张数（closePlan 会 1e-8 归一），
    // 避免向下取整留碎仓导致平不干净。两段都不允许 sz<=0；第一段必须有剩余（sz<szOwn）。
    const sz = plan.final ? szOwn : roundToLot(plan.sz, spec.lotSz, spec.minSz);
    if (!(sz > 0) || (!plan.final && !(sz < szOwn))) {
      emit(config, 'partial_take_skip', {
        instId: e.instId, stage: plan.stage,
        reason: `减仓张数按 lotSz=${spec.lotSz} 取整后为 ${sz}（台账 ${szOwn} 张），跳过`,
      });
      continue;
    }
    const order = { ...e, sz };
    const cp = closePlan(order, e.instType, config);
    if (!cp.ok) {
      emit(config, 'partial_take_skip', { instId: e.instId, reason: `组单失败：${cp.reason}` });
      continue;
    }
    const clOrdId = makeClOrdId(900);  // 900+ 段专给部分止盈，避免与开仓序号的 clOrdId 撞车
    if (!pf.canTrade) {
      emit(config, 'partial_take_intent', {
        ...cp.order, clOrdId, stage: plan.stage,
        profitPct: Number(plan.profitPct.toFixed(2)),
        note: '未过门禁 —— 只记录部分止盈意图，未真实下单',
        blockers: pf.blockers,
      });
      continue;
    }
    const res = trade.place(config, cp.order.instType, { ...cp.order, clOrdId });
    if (!res.ok) {
      emit(config, 'partial_take_error', {
        instId: e.instId, stage: plan.stage, argv: res.argv, error: res.error,
      });
      alert(config, 'critical', `部分止盈下单失败 ${e.instId}: ${res.error}`, { instId: e.instId });
      continue;
    }
    const ord = Array.isArray(res.data) ? res.data[0] : res.data;
    const newSz = Number((szOwn - sz).toFixed(12));
    const ratio = szOwn > 0 ? newSz / szOwn : 0;
    e.sz = newSz;
    e.margin = Math.max(0, Number(e.margin) || 0) * ratio;
    e.notional = Math.max(0, Number(e.notional) || 0) * ratio;
    // 阶段推进：第一段写 partialStage=1（并保留 partialDone 兼容旧读法），第二段写 2（全平）。
    e.partialStage = plan.stage;
    e.partialDone = true;
    e.partialAt = new Date().toISOString();
    e.partialSz = sz;
    if (plan.final) e.partialPct2 = Number(plan.profitPct.toFixed(2));
    else e.partialPct = Number(plan.profitPct.toFixed(2));
    changed = true;
    count++;
    emit(config, 'partial_taken', {
      instId: e.instId, posSide: e.posSide, instType: e.instType,
      stage: plan.stage, final: plan.final,
      profitPct: Number(plan.profitPct.toFixed(2)),
      closedSz: sz, remainSz: newSz,
      avgPx: plan.avgPx, markPx: plan.markPx,
      ordId: ord?.ordId || null, clOrdId,
      note: plan.final
        ? '第二段止盈：剩余全部平仓（reduceOnly），该笔已完全落袋'
        : '第一段止盈：只减仓 70%（reduceOnly），剩余 30% 等第二段阈值或 TP/SL',
    });
  }
  return { changed, count, enabled: true };
}

// 单轮扫描。返回本轮摘要（供 loop / CLI status 使用）。
export function tradeOnce(config, { limiter } = {}) {
  const pf = preflight(config);
  // 运行期安全内核（2026-12-01 系统性防御）：读熔断标记 + 历史安全状态。
  // 必须在函数最开头初始化 —— 一致性校验（下方）就会用到 sf（TDZ 教训）。
  const sf = safetyConfigOf(config);
  const safetyTrip = sf.enabled ? readTripMarker(config) : null;
  let safetyState = sf.enabled ? readSafetyState(config) : null;
  const criticals = []; // 本轮累计的严重异常（资金/台账红线）
  // 扫描目标 = 已确认交易标的（SWAP/SPOT，用户已确认盯盘合约也能交易）
  const targets = pf.tradeTargets;
  const summary = {
    scanned: targets.length,
    signals: 0,
    placed: 0,
    rejected: 0,
    errors: 0,
    // 被交易所门槛拦下的单（期权未激活 51198 / ordType 不符 50016）：
    // 不是程序故障，不计入 errors（否则 errorTrip=3 轮后误熔断），单独计数便于排查。
    venueBlocked: 0,
    skips: 0,
    canTrade: pf.canTrade,
    blockers: pf.blockers,
    strategyId: config.strategy?.strategyId ?? null,
    tier: config.strategy?.tier ?? null,
  };
  emit(config, 'trade_tick', { scanned: targets.length, canTrade: pf.canTrade });
  // 已熔断 → 本轮零下单（fail-closed）。熔断标记需人工解除，不因重启/时间自动恢复。
  if (safetyTrip) {
    summary.safetyTripped = true;
    summary.safetyTripReason = safetyTrip.reason;
    emit(config, 'safety_trip_active', { reason: safetyTrip.reason, kind: safetyTrip.kind, ts: safetyTrip.ts });
    return summary;
  }

  // 运行期回撤上限闸：maxDrawdownPct 不再只是展示值。
  // 达上限 → 写熔断标记（与 safety 同一机制，需人工解除）+ 本轮零下单。
  // 数据不完整（budgetUsd / 状态文件 / 事件流水异常）→ fail-closed 拒单。
  const ddState = readDrawdownState(config);
  const ddLimit = Number(config.risk?.maxDrawdownPct);
  const budNow = budgetOf(config);
  const ddEnabled = Number.isFinite(ddLimit) && ddLimit > 0 && ddLimit <= 100;
  let realizedNow = null;
  if (ddEnabled) {
    try {
      realizedNow = realizedPnlFromEvents(readEventRows(config), ddState, config);
      const dd = evaluateDrawdown({
        budgetUsd: budNow.ok ? budNow.budget : null,
        maxDrawdownPct: ddLimit,
        realizedPnlUsd: realizedNow.pnlUsd,
        unrealizedPnlUsd: 0, // 浮盈在持仓对账完成后再补算，此处先做快速熔断判定
        state: ddState,
      });
      const nextState = { ...dd.state, realizedPnlUsd: realizedNow.pnlUsd, realizedEventTs: realizedNow.lastTs || ddState.realizedEventTs };
      summary.drawdown = { pct: dd.ok ? Number(dd.drawdownPct.toFixed(4)) : null, limit: ddLimit, ok: dd.ok };
      if (!dd.ok) {
        summary.drawdownUnavailable = true;
        emit(config, 'drawdown_unavailable', { reason: dd.reason, partial: realizedNow.partial });
        return summary;
      }
      if (dd.tripped) {
        const t = setTripMarker(config, true, { reason: dd.reason, kind: 'drawdown', ts: nextState.updatedAt });
        summary.safetyTripped = true;
        summary.safetyTripReason = dd.reason;
        emit(config, 'drawdown_tripped', { reason: dd.reason, drawdownPct: dd.drawdownPct, limit: ddLimit, markerWritten: t.ok, error: t.error });
        alert(config, 'critical', `回撤熔断：${dd.reason}。自动循环将停止，需人工检查后解除`, { reason: dd.reason });
        return summary;
      }
      writeDrawdownState(config, nextState);
    } catch (e) {
      summary.drawdownUnavailable = true;
      emit(config, 'drawdown_unavailable', { reason: `事件流水读取失败: ${e.message}` });
      return summary;
    }
  }

  // 无交易目标：零信号、零下单
  if (targets.length === 0) return summary;

  // 未选策略/档位：不猜默认策略，直接零信号
  const sel = config.strategy?.strategyId;
  const tier = config.strategy?.tier;
  if (!sel || !tier || String(sel).includes('[待补充') || String(tier).includes('[待补充')) {
    emit(config, 'no_strategy', { note: '未选择策略或档位 → 零信号（不猜默认策略）' });
    return summary;
  }

  // 实时权益 → 派生名义上限。取不到就不下单（不假设本金）。
  const eq = equityOf(config);
  const caps = deriveRiskCaps(config, eq.ok ? eq.equity : null);
  const posRes = positionsOf(config);
  summary.equity = eq.ok ? eq.equity : null;
  // 2026-12-31 重复开仓根因①：持仓查询失败曾静默当作「空仓」，
  // 让 0.6 同向仓位门禁与幽灵敞口判据同时失效 → 必须 fail-closed 本轮零动作。
  if (!posRes.ok) {
    summary.positionsQueryFailed = true;
    emit(config, 'positions_query_failed', {
      error: posRes.error,
      note: '交易所持仓查询失败 → fail-closed：本轮不开新仓、不平仓、不动台账',
    });
    return summary;
  }

  // 台账对账：只算「程序自己还占着」的保证金与名义。
  // 用户手工开的仓（台账里没有）完全不计入 —— 程序既不因它拒单，也不会去动它。
  const ledger = readLedger(config);
  if (ledger.error) {
    summary.ledgerError = ledger.error;
    emit(config, 'ledger_error', { error: ledger.error, note: '台账不可读 → 本轮按零额度处理但拒绝下新单' });
  }
  // 拉「台账合约 + 所有交易标的」的成交，一次搞定两件事：
  //   ① 给 reconcile 判「台账那笔程序仓是否还在」；
  //   ② 独立核对「台账漏记的程序敞口」（2026-11-26 事故防线）。
  const allTargetsFills = fillsForLedger(config, ledger.entries, targets.map((t) => t.instId));
  const fillsMap = allTargetsFills.ok ? allTargetsFills.map : null;
  // 现货 pseudo 持仓行：从 balance coin 明细构造，供 reconcile 判定现货程序仓是否还在。
  // 成交明细查询失败同样不能静默放行：fillsMap=null 会让独立敞口/同向仓位校验
  // 完全失去一手证据（2026-12-31 重复开仓链路中的关键盲区）。
  if (!allTargetsFills.ok) {
    summary.fillsQueryFailed = true;
    emit(config, 'fills_query_failed', {
      note: '交易所成交明细查询失败 → fail-closed：本轮不开新仓、不平仓、不动台账',
    });
    return summary;
  }
  const spotRes = spotPositionsOf(config, ledger.entries);
  if (!spotRes.ok) {
    summary.spotPositionsQueryFailed = true;
    emit(config, 'positions_query_failed', {
      error: spotRes.error,
      note: '现货持仓查询失败 → fail-closed：本轮不开新仓、不平仓、不动台账',
    });
    return summary;
  }
  const spotIds = new Set(targets.filter((t) => String(t.instType).toUpperCase() === 'SPOT')
    .map((t) => String(t.instId).toUpperCase()));
  const posRows = posRes.ok ? posRes.rows : [];
  const rec = reconcile(ledger.entries, posRows, fillsMap, spotRes.rows, { keepWhenPositionMissing: true });
  // 持仓对账完成后补算程序持仓浮盈，重新评估回撤（含浮亏造成的水下回撤）。
  if (ddEnabled) {
    const unreal = unrealizedPnlOf(rec.kept, posRows, config);
    try {
      const realizedNow = realizedPnlFromEvents(readEventRows(config), ddState, config);
      const dd2 = evaluateDrawdown({
        budgetUsd: budNow.ok ? budNow.budget : null,
        maxDrawdownPct: ddLimit,
        realizedPnlUsd: realizedNow.pnlUsd,
        unrealizedPnlUsd: unreal.pnlUsd,
        state: ddState,
      });
      summary.drawdown = { pct: dd2.ok ? Number(dd2.drawdownPct.toFixed(4)) : null, limit: ddLimit, ok: dd2.ok, unrealizedUsd: unreal.pnlUsd, partialUnrealized: unreal.partial };
      if (!dd2.ok) {
        summary.drawdownUnavailable = true;
        emit(config, 'drawdown_unavailable', { reason: dd2.reason, partial: realizedNow.partial });
        return summary;
      }
      if (dd2.tripped) {
        const t = setTripMarker(config, true, { reason: dd2.reason, kind: 'drawdown', ts: dd2.state.updatedAt });
        summary.safetyTripped = true;
        summary.safetyTripReason = dd2.reason;
        emit(config, 'drawdown_tripped', { reason: dd2.reason, drawdownPct: dd2.drawdownPct, limit: ddLimit, unrealizedUsd: unreal.pnlUsd, markerWritten: t.ok, error: t.error });
        alert(config, 'critical', `回撤熔断：${dd2.reason}。自动循环将停止，需人工检查后解除`, { reason: dd2.reason });
        return summary;
      }
      writeDrawdownState(config, { ...dd2.state, realizedPnlUsd: realizedNow.pnlUsd, realizedEventTs: realizedNow.lastTs || ddState.realizedEventTs });
    } catch (e) {
      summary.drawdownUnavailable = true;
      emit(config, 'drawdown_unavailable', { reason: `事件流水读取失败: ${e.message}` });
      return summary;
    }
  }
  if (rec.dropped.length) {
    // 仓位已平/已减 → 释放额度并落盘
    writeLedger(config, rec.kept);
    emit(config, 'ledger_pruned', { dropped: rec.dropped.length, kept: rec.kept.length });
  }

  // 独立敞口核对（2026-11-26 事故后新增的硬约束防线）：
  // 台账可能因 bug 漏记程序仓（空单方向算反被误清）→ 只信台账会让预算闸形同虚设。
  // 从「所有交易标的」的成交独立算程序敞口；若台账没记但成交显示仍净持有，
  // fail-closed：补记台账 + 本轮直接返回不开新仓（下一轮用补好的台账重新对账）。
  if (fillsMap) {
    const exposure = programExposureFromFills(fillsMap, { spotInstIds: spotIds });
    const ledgerKeys = new Set(rec.kept.map((e) => `${String(e.instId).toUpperCase()}|${String(e.posSide || '').toLowerCase()}`));
    // 交叉校验：成交净额说「还持有」，但交易所此刻这个方向根本没有持仓时，
    // 说明那些成交早已被人工平掉（clOrdId 为空的手工平仓也会进 fills，
    // 但只按 okxa 开仓统计时净额可能残留）。这种「幽灵敞口」绝不能补记台账，
    // 否则每轮都会写一条假仓位、把同向信号永久挡住。
    const liveSideSz = new Map();
    for (const r of posRows) {
      const k = `${String(r.instId).toUpperCase()}|${String(r.posSide || '').toLowerCase()}`;
      const sz = Math.abs(Number(r.pos) || 0);
      liveSideSz.set(k, (liveSideSz.get(k) || 0) + sz);
    }
    const missing = exposure.positions.filter((p) => {
      const k = `${String(p.instId).toUpperCase()}|${p.posSide}`;
      if (ledgerKeys.has(k)) return false;
      const liveSz = liveSideSz.get(k) || 0;
      if (!(liveSz > 0)) {
        // 2026-12-31 重复开仓根因②：旧判据只看「posRows 无该方向」就断定为
        // 历史手工平仓残留，结果把真实程序仓（auth_error 导致持仓查询失败/滞后）
        // 误判为幽灵 → 台账漏记 → 冷却过期后第二笔同向重复开仓。
        // 现在必须看到该程序仓「确实被平掉」的成交证据（程序仓开盘后，
        // 该方向平仓成交累计 >= 净开仓量），否则一律视为数据不足：
        // 补记台账 + 本轮 fail-closed 暂停开新仓，绝不静默放行。
        const fillsFor = Array.isArray(fillsMap[String(p.instId).toUpperCase()])
          ? fillsMap[String(p.instId).toUpperCase()] : [];
        const openSide = p.posSide === 'short' ? 'sell' : 'buy';
        const closeSide = p.posSide === 'short' ? 'buy' : 'sell';
        const since = (Number(p.openedAtMs) || 0) - 5000;
        let openedSz = 0;
        let closedSz = 0;
        for (const f of fillsFor) {
          if (!f || typeof f !== 'object') continue;
          if (f.posSide && String(f.posSide).toLowerCase() !== p.posSide) continue;
          const t = Number(f.fillTime ?? f.ts) || 0;
          if (since && t && t < since) continue;
          const sz = Math.abs(Number(f.fillSz) || 0);
          if (!(sz > 0)) continue;
          const side = String(f.side || '').toLowerCase();
          if (side === openSide && String(f.clOrdId || '').startsWith('okxa')) openedSz += sz;
          else if (side === closeSide) closedSz += sz;
        }
        const definitelyClosed = openedSz > 0 && closedSz >= openedSz - 1e-8;
        if (definitelyClosed) {
          emit(config, 'ledger_gap_phantom', {
            instId: p.instId, posSide: p.posSide, netSz: p.netSz,
            note: '成交已确认该程序仓全部平掉且交易所无持仓（幽灵敞口）→ 不补记台账',
          });
          return false;
        }
        emit(config, 'ledger_gap_unverified', {
          instId: p.instId, posSide: p.posSide, netSz: p.netSz,
          liveSz, openedSz, closedSz,
          note: '成交未确认平仓且交易所持仓不可信/无此方向 → 数据不足，fail-closed 补记台账并暂停本轮',
        });
        return true;
      }
      return true;
    });
    if (missing.length) {
      emit(config, 'ledger_gap_detected', {
        note: '台账漏记的程序敞口（成交里 clOrdId=okxa 的开仓仍净持有）→ fail-closed：补记台账并暂停本轮开新仓',
        positions: missing,
      });
      for (const p of missing) {
        const instType = (targets.find((t) => String(t.instId).toUpperCase() === String(p.instId).toUpperCase()) || {}).instType || 'SWAP';
        rec.kept.push({
          instId: p.instId, instType, posSide: p.posSide,
          sz: p.netSz, margin: 0, notional: 0, // 保证金/名义下一轮 reconcile 会按实盘占比补正
          tdMode: 'isolated', ts: new Date(p.openedAtMs).toISOString(),
          recovered: true,
          clOrdId: `recovered:${p.instId}:${p.posSide}:${p.openedAtMs}`,
          openedAtMs: p.openedAtMs,
          // 补记的是「成交里 clOrdId=okxa 且仍净持有」的程序敞口，本来就是程序的仓，
          // 标 source=program 让悬浮窗/我的仓位照常显示（否则会被当成人工仓隐藏）。
          source: 'program',
        });
      }
      writeLedger(config, rec.kept);
      summary.programOwnNotional = rec.notional;
      summary.programOwnMargin = rec.margin;
      summary.ledgerRecovered = missing.length;
      alert(config, 'critical', `台账漏记 ${missing.length} 笔程序敞口，已补记并暂停本轮开仓（详见事件 ledger_gap_detected）`);
      return summary;
    }
  }
  summary.programOwnNotional = rec.notional;
  summary.programOwnMargin = rec.margin;
  summary.currentNotional = rec.notional;
  summary.accountNotional = posRes.ok ? notionalOfRows(posRes.rows) : null;
  if (posRes.ok) {
    emit(config, 'positions_snapshot', {
      programNotional: rec.notional,
      programMargin: rec.margin,
      accountNotional: summary.accountNotional,
      note: 'accountNotional 含用户手工仓，仅展示；额度判断只用 program*',
    });
  }

  // 预算闸：没设 engine.budgetUsd 就一个单都不下（fail-closed，不猜金额）。
  const bud = budgetOf(config);
  summary.budgetUsd = bud.ok ? bud.budget : null;
  summary.budgetOk = bud.ok;
  if (!bud.ok) {
    summary.budgetReason = bud.reason;
    emit(config, 'budget_missing', { reason: bud.reason });
  }

  // 安全内核·节点①：跨层一致性校验 —— 台账占用 vs 独立成交敞口（两份独立数据源交叉验证）。
  // 台账可能因 bug 失真（历史事故：空单方向算反被误清、fills 窗口挤出），
  // 偏差超容忍比例 → 本轮拒单 + 记为 critical（连续/严重即熔断）。
  // 独立敞口用 programExposureFromFills（clOrdId 前缀 okxa），与台账同源不同路。
  if (sf.enabled) {
    const exposure = programExposureFromFills(fillsMap, { spotInstIds: new Set() });
    // 独立敞口只返回张数，用台账里同标的的每保证金占比折算成美元保证金口径再比。
    let independentMargin = 0;
    for (const p of exposure.positions) {
      const match = rec.kept.find((e) => String(e.instId).toUpperCase() === String(p.instId).toUpperCase() && e.posSide === p.posSide);
      const perSzMargin = match && Number(match.sz) > 0 ? Number(match.margin) / Number(match.sz) : 0;
      independentMargin += p.netSz * perSzMargin;
    }
    // 关键：fills 是滚动窗口，老仓的开仓成交会被挤出 → 独立敞口可能只覆盖部分台账仓。
    // 此时「台账 10.24 / 独立 3.74」的偏差是数据不全的假象，不是两份完整数据矛盾。
    // 只有覆盖率 trustworthy（全覆盖 or 幽灵敞口）且偏差显著才判 critical 熔断；
    // 部分覆盖/算不出 → 只记 warning，绝不熔断正常认领仓（2026-12-01 误熔断教训）。
    const hasIndependent = exposure.positions.length > 0 && independentMargin > 0;
    const ledgerKeys = rec.kept
      .filter((e) => Number(e.sz) > 0)
      .map((e) => `${String(e.instId).toUpperCase()}|${String(e.posSide || '').toLowerCase()}`);
    const exposureKeys = exposure.positions
      .filter((p) => Number(p.netSz) > 0)
      .map((p) => `${String(p.instId).toUpperCase()}|${String(p.posSide || '').toLowerCase()}`);
    const coverage = classifyExposureCoverage({ ledgerKeys, exposureKeys });
    const cons = evaluateConsistency({
      ledgerMargin: rec.margin, independentMargin, tolerancePct: sf.exposureTolerancePct,
    });
    summary.consistency = cons;
    summary.exposureCoverage = coverage;
    if (!cons.pass && hasIndependent && coverage.trustworthy) {
      criticals.push({ type: 'exposure_mismatch', reason: cons.reason });
      emit(config, 'exposure_mismatch', { reason: cons.reason, ledgerMargin: rec.margin, independentMargin, diffPct: cons.diffPct, coverage: coverage.kind });
    } else if (!cons.pass) {
      emit(config, 'exposure_check_unavailable', {
        note: coverage.kind === 'partial'
          ? '独立成交敞口只覆盖部分台账仓（老成交被 fills 窗口挤出）→ 偏差是数据不全假象，不升级 critical'
          : '独立成交敞口算不出（fills 历史可能不全）→ 不升级 critical，仅记录；台账对账仍按原逻辑',
        ledgerMargin: rec.margin, independentMargin, coverage: coverage.kind,
      });
    }
  }

  if (!eq.ok) summary.authDiag = noteAuthFailure(config, eq, { where: 'trader:equity' });
  else if (!posRes.ok) summary.authDiag = noteAuthFailure(config, posRes, { where: 'trader:positions' });
  else if (ledger.error) summary.authDiag = { kind: 'ledger', note: ledger.error };

  // 1) 策略扫描（只读）。单笔金额的风险基数按额度闸（budgetUsd）算，而不是账户全部 USDT：
  //    程序只应动用分配给它的额度，账户里其它资金不算进风险基数（2026-12-03 用户要求）。
  //    原实现用账户 USDT（demo 实测 4980）当基数，单笔风险 9% → 一笔就吃掉 737 保证金、
  //    两笔顶满 1000 额度闸。改用 budgetUsd 后单笔风险 = budget × riskPerTradePct，
  //    张数真正受额度约束，不再出现「一笔用光大半额度」。
  //    budget 缺失时回退账户权益（budget_missing 会让预算闸 fail-closed 拒单，不会真下单）。
  //    同时把「程序已用名义 / 剩余可用保证金」透传下去，按剩余额度收窄张数。
  const remainBudgetMargin = bud.ok ? Math.max(0, bud.budget - rec.margin) : undefined;
  const sizingEquity = sizingEquityOf(bud.ok ? bud.budget : null, eq.ok ? eq.equity : null);

  // 同步开单（用户 m31930）：实盘主导、模拟盘跟随、跟随者按自己预算算张数。
  //   - writer（live）：照常独立扫描下单，下单成功后把成交意图写共享文件。
  //   - reader（demo）：跳过自身独立扫描，改为消费实盘共享订单，转成自己的 signal
  //     （方向/策略语义抄实盘，张数按自己预算重算），再走下面完全相同的风控/预算/门禁链路。
  //   - off（默认）：完全沿用原逻辑，零行为变化。
  const role = syncRole(config);
  let signals = [];
  let skips = [];
  let followCursor = null;   // reader 本轮游标（seen + 成功跟随的 id）
  if (role === 'reader') {
    const shared = readSharedOrders(config);
    const cursor = readSyncCursor(config);
    const pending = pendingFollowOrders(shared, cursor);
    followCursor = pending.seen;
    const targetIds = new Set(targets.map((t) => String(t.instId).toUpperCase()));
    for (const ord of pending.orders) {
      const oid = orderSyncId(ord);
      // 只跟随本盘交易范围内的标的（安全边界，越界不跟）。
      if (!targetIds.has(String(ord.instId).toUpperCase())) {
        emit(config, 'sync_follow_skip', { id: oid, instId: ord.instId, reason: '标的不在本盘交易范围' });
        continue;
      }
      const built = buildFollowSignal(config, ord, {
        sizingEquity, currentNotional: rec.notional, maxMargin: remainBudgetMargin,
      });
      if (built.skip) {
        emit(config, 'sync_follow_skip', { id: oid, instId: ord.instId, reason: built.skip });
        continue;
      }
      signals.push(built.signal);
    }
    summary.syncRole = 'reader';
    summary.syncPending = pending.orders.length;
    if (!shared.ok) summary.syncReadReason = shared.reason;
  } else {
    // 交易范围新增的四类机器人策略（2026-12-25 用户要求）：合约网格/合约马丁格尔作用于 SWAP，
    // 现货网格/现货马丁格尔作用于 SPOT。机器人优先于技术策略：被机器人隐含类型覆盖的标的
    // 不再跑技术策略，避免同一标的两个策略同时开仓/互相干扰。
    const botTypes = allowedBotTypes(config);
    const botInsts = new Set(botInstTypesFor(botTypes));
    const techTargets = targets.filter((t) => !botInsts.has(String(t.instType).toUpperCase()));
    const botTargets = targets.filter((t) => botInsts.has(String(t.instType).toUpperCase()));
    const detailed = scanDetailed(config, techTargets, {
      equity: sizingEquity,
      currentNotional: rec.notional,
      maxMargin: remainBudgetMargin,
    });
    const bot = scanBotStrategies(config, botTargets, {
      equity: sizingEquity,
      currentNotional: rec.notional,
      maxOrderSize: caps.maxOrderSize,
      maxTotalPosition: caps.maxTotalPosition,
      maxMargin: remainBudgetMargin,
    });
    signals = [...detailed.signals, ...bot.signals];
    skips = [...detailed.skips, ...bot.skips];
    summary.botSignals = bot.signals.length;
    summary.syncRole = role; // 'writer' 或 'off'
  }
  summary.signals = signals.length;
  summary.skips = skips.length;
  if (skips.length) {
    emit(config, 'scan_skips', { skips: skips.slice(0, 20) });
  }

  const rate = limiter || makeRateLimiter(Number(config.risk?.maxOrdersPerMinute) || 5);

  // 防重复下单三道防线（2026-12-01 事故后新增）：
  //   ① 同币开仓冷却（持久状态，重启后仍生效）；② 下单前紧邻查挂单+成交；③ 账户实际可用余额。
  // 冷却状态按 profile 隔离落盘；每轮读入、下单成功后写回。
  const og = orderGuardOf(config);
  const cooldownState = readCooldowns(config);
  let cooldownDirty = false;

  // 本轮内滚动累加，避免同一轮多标的并发加仓突破预算/总上限
  // 2026-12-02 资金事故根因②修复：预算闸的「已用保证金」不能只信台账。
  // 台账可能因手动部分平仓整条删而失真（野仓逃出预算闸 → 重复开仓超预算）。
  // 用成交独立算出的程序净敞口 × 真实持仓每保证金额，作为占用的硬下限。
  let exposureFloor = 0;
  if (fillsMap) {
    const expAll = programExposureFromFills(fillsMap, { spotInstIds: spotIds });
    const expMargin = programExposureMargin(expAll, posRows);
    exposureFloor = expMargin.marginUsd;
    if (exposureFloor > 0) {
      emit(config, 'exposure_floor', {
        note: '成交独立口径的程序净敞口保证金（用作预算闸下限，野仓也会被计入）',
        marginUsd: exposureFloor,
        positions: expMargin.positions.map((p) => `${p.instId}|${p.posSide}|${p.netSz.toFixed(4)}=${p.marginUsd.toFixed(2)}`),
      });
    }
  }
  let ownMargin = Math.max(rec.margin, exposureFloor);
  let ownNotional = rec.notional;
  let ledgerDirty = rec.dropped.length > 0;
  let seq = 0;

  // 2.5) 部分止盈（默认关闭）：程序仓浮盈达标 → reduceOnly 减掉一部分落袋。
  //      放在开新仓之前：先把该收的收了，再按剩下的额度算新仓。
  const partial = checkPartialTakes(config, pf, posRows, rec);
  if (partial.changed) {
    ledgerDirty = true;
    summary.partialTaken = (summary.partialTaken || 0) + partial.count;
  }

  // 平掉一条「程序自己的」反向仓位（reduceOnly，绝不可能反手开新仓）。
  // 成功就从台账摘掉它并释放对应额度；用户手工仓永远不在台账里，所以不可能被这里选中。
  const closeOwn = (entry, clOrdId) => {
    // 现货平仓必须用「真实余额币数」：台账 sz 是下单时的估算，市价按 USDT 金额成交后
    // 实际到手币数会有微小差异（含手续费/滑点），用估算值会平不干净、残留 dust。
    // 余额行来自本轮 spotPositionsOf（同一轮内不会被别的动作改动），找不到就退回台账值。
    let closeEntry = entry;
    if (String(entry.instType).toUpperCase() === 'SPOT' && spotRes && spotRes.ok) {
      const liveSpot = (spotRes.rows || []).find(
        (r) => String(r.instId).toUpperCase() === String(entry.instId).toUpperCase(),
      );
      if (liveSpot && Number(liveSpot.pos) > 0) closeEntry = { ...entry, sz: Number(liveSpot.pos) };
    }
    const plan = closePlan(closeEntry, closeEntry.instType, config);
    if (!plan.ok) {
      emit(config, 'close_rejected', { instId: entry.instId, reason: plan.reason });
      return false;
    }
    if (!pf.canTrade) {
      emit(config, 'close_intent', {
        ...plan.order, clOrdId,
        note: '未过门禁 —— 只记录平仓意图，未真实下单',
        blockers: pf.blockers,
      });
      return false;
    }
    const res = trade.place(config, plan.order.instType, { ...plan.order, clOrdId });
    if (!res.ok) {
      if (isVenueGateError(res.error)) {
        summary.venueBlocked = (summary.venueBlocked || 0) + 1;
        emit(config, 'close_blocked_by_venue', {
          instId: entry.instId, error: res.error,
          note: '交易所门槛（期权未激活），非程序故障，不计熔断；下一轮会重试',
        });
        return false;
      }
      summary.errors++;
      emit(config, 'close_error', { instId: entry.instId, argv: res.argv, error: res.error });
      alert(config, 'critical', `平仓失败 ${entry.instId}: ${res.error}`, { instId: entry.instId });
      return false;
    }
    const ord = Array.isArray(res.data) ? res.data[0] : res.data;
    // 盈亏估算（非交易所结算值）：用台账入场参考价 vs 市价，按方向算。
    // 只在两边价都有且为正时给数，否则 null —— 绝不编造 pnl。
    const openPx = Number(entry.openPx) || null;
    const closePx = Number(plan.avgPx || plan.markPx || ord?.avgPx || ord?.px) || null;
    const dir = entry.posSide === 'long' ? 1 : entry.posSide === 'short' ? -1 : 0;
    const pnlPct = openPx && closePx && dir && openPx > 0
      ? Number((dir * ((closePx - openPx) / openPx) * 100).toFixed(4)) : null;
    emit(config, 'position_closed', {
      instId: entry.instId, posSide: entry.posSide, sz: plan.order.sz,
      ordId: ord?.ordId || null, clOrdId, reason: plan.order.reason,
      strategyId: entry.strategyId ?? null, tier: entry.tier ?? null,
      openPx, closePx, pnlPct, pnlBasis: '估算(入场参考价vs市价,不含手续费)',
    });
    // 台账摘掉这条，额度随之释放（已用保证金/名义同步扣减）
    const idx = rec.kept.indexOf(entry);
    if (idx >= 0) {
      rec.kept.splice(idx, 1);
      ledgerDirty = true;
      ownMargin = Math.max(0, ownMargin - (Number(entry.margin) || 0));
      ownNotional = Math.max(0, ownNotional - (Number(entry.notional) || 0));
    }
    return true;
  };

  for (const s of signals) {
    const szBefore = s.sz;
    // 0) 扫单层硬约束：只认 ALLOWED_INST_TYPES（第三道保险）
    if (!isAllowedInstType(s.instType)) {
      summary.rejected++;
      emit(config, 'scope_rejected', {
        instId: s.instId, instType: s.instType, strategyId: s.strategyId,
        note: `交易范围仅限 ${ALLOWED_INST_TYPES.join('/')}，越界信号已丢弃`,
      });
      continue;
    }

    // 0.1) 机器人策略平仓信号：按 strategyId 只平「该机器人策略自己的台账仓」，
    //      绝不动其它策略或用户手工仓；全部平掉后才重置机器人状态。
    if (s.action === 'close') {
      const sameKey = (e) => String(e.instId).toUpperCase() === String(s.instId).toUpperCase()
        && String(e.strategyId || '') === String(s.strategyId || '');
      const entries = rec.kept.filter(sameKey);
      if (!entries.length) {
        summary.botCloseSkips = (summary.botCloseSkips || 0) + 1;
        continue;
      }
      let closedAny = false;
      for (const e of entries) {
        if (closeOwn(e, makeClOrdId(seq++))) closedAny = true;
      }
      if (closedAny && !rec.kept.some(sameKey)) {
        noteBotOrder(config, s, {});
      }
      continue;
    }

    // 0.5) 仓位去重 + 反向先平（防「每秒重复加仓」与「多空同时挂着」）
    //      循环默认 1 秒一轮，信号只要还在就会每轮再下单 —— 必须在这里挡住。
    //      机器人策略（网格/马丁）允许对同一 strategyId 的同向仓加仓（s.allowAdd=true）。
    const dc = decide(s, rec.kept, {
      allowHedge: config?.engine?.allowHedge === true,
      allowAdd: s.allowAdd === true,
    });
    if (dc.action === 'skip') {
      summary.skippedExisting = (summary.skippedExisting || 0) + 1;
      emit(config, 'position_skip', { instId: s.instId, posSide: s.posSide, reason: dc.reason, source: 'ledger' });
      continue;
    }
    if (dc.action === 'close-first') {
      summary.closedFirst = (summary.closedFirst || 0) + 1;
      closeOwn(dc.entry, makeClOrdId(seq++));
      // 平完这一轮不开新仓：等下一轮重新评估，避免同一秒内来回打。
      continue;
    }

    // 0.6) 交易所实盘同向仓位交叉校验（2026-12-30 模拟盘重复开仓事故防线）：
    //      ledger 可能因快照滞后/误删漏记一笔程序仓；下单前必须看交易所真实持仓，
    //      只要同向还有程序仓（cTime 附近有 clOrdId=okxa 开仓成交，或数据不足）
    //      就 fail-closed 拒单，绝不重复加仓。用户手工仓不触发本闸。
    const exGate = checkExchangeSameSidePosition({
      signal: s,
      positionRows: posRows,
      fillsByInst: fillsMap,
      ledgerEntries: rec.kept,
      spotInstIds: spotIds,
      equityQueryOk: eq.ok,
      positionsQueryOk: posRes.ok,
      fillsQueryOk: allTargetsFills.ok,
    });
    if (exGate.blocked) {
      summary.rejected++;
      summary.exchangePositionBlocked = (summary.exchangePositionBlocked || 0) + 1;
      emit(config, 'position_skip', {
        instId: s.instId, posSide: s.posSide, reason: exGate.reason, source: 'exchange',
        note: '交易所实盘交叉校验：同向程序仓仍在，禁止重复开仓',
      });
      continue;
    }

    // 0.7) 清算地图方向闸（用户 2026-12-30 确认）：
    //      开新仓前按已登录 CoinGlass 实时清算地图过滤冲突方向，不改技术信号择时；
    //      近处 1.5% 内两侧金额差 ≥ 1.2 倍 → 只许顺密集侧开仓；地图过期/取不到 fail-closed。
    const lg = checkLiquidationGate(s);
    if (!lg.pass) {
      summary.rejected++;
      summary.liquidationBlocked = (summary.liquidationBlocked || 0) + 1;
      emit(config, 'liquidation_direction_blocked', {
        instId: s.instId, posSide: s.posSide, refPrice: s.refPrice,
        reason: lg.reason, aboveUsd: lg.aboveUsd, belowUsd: lg.belowUsd,
      });
      continue;
    }

    // 1) 预算闸（独立于风控，用的钱只算程序自己的）
    if (!bud.ok) {
      summary.rejected++;
      summary.budgetBlocked = (summary.budgetBlocked || 0) + 1;
      emit(config, 'budget_rejected', { instId: s.instId, reason: bud.reason });
      continue;
    }
    const bc = budgetCheck({ budgetUsd: bud.budget, usedMargin: ownMargin, needMargin: s.margin });
    if (!bc.pass) {
      summary.rejected++;
      summary.budgetBlocked = (summary.budgetBlocked || 0) + 1;
      emit(config, 'budget_rejected', { instId: s.instId, reason: bc.reason });
      continue;
    }

    // 1.5) 最低可用资金硬规则（用户 2026-12-22 要求）：账户可用 USDT 不到 100U 不开新单。
    //      独立于 orderGuard.checkAvailableBalance 开关（该开关不能关闭或放宽本规则）；
    //      这里只走开新仓路径，平仓/减仓不经过本闸。可用余额取不到 → fail-closed 拒单。
    const minAvailUsd = usdtAvailableFromBalance(eq.ok ? { ok: true, data: [eq.raw] } : null);
    const minAvail = checkMinOpenAvailable({ availableUsd: minAvailUsd });
    if (!minAvail.pass) {
      summary.rejected++;
      summary.minAvailableBlocked = (summary.minAvailableBlocked || 0) + 1;
      emit(config, 'min_available_blocked', {
        instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
        availableUsd: minAvailUsd, minUsd: MIN_OPEN_AVAILABLE_USD, reason: minAvail.reason,
      });
      continue;
    }

    // 2) 风控前置（fail-closed）。currentNotional 传程序自有名义，不含用户手工仓。
    const rc = riskCheck(config, s, {
      confirmedInstIds: pf.confirmedInstIds,
      limiter: rate,
      currentNotional: ownNotional,
      maxOrderSize: caps.maxOrderSize,
      maxTotalPosition: caps.maxTotalPosition,
    });
    if (!rc.pass) {
      summary.rejected++;
      emit(config, 'risk_rejected', {
        instId: s.instId, strategyId: s.strategyId, reasons: rc.reasons,
      });
      continue;
    }

    // 3) 下单门禁：未过门禁 -> 仅记录意图，绝不真实下单
    if (!pf.canTrade) {
      summary.rejected++;
      emit(config, 'order_intent', {
        instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
        sz: s.sz, refPrice: s.refPrice, notional: s.notional, margin: s.margin,
        slTriggerPx: s.slTriggerPx, tpTriggerPx: s.tpTriggerPx,
        strategyId: s.strategyId, tier: s.tier, reason: s.reason,
        note: '未过门禁（待补充项 / dryRun / 开关）——仅记录意图，未下单',
        blockers: pf.blockers,
      });
      continue;
    }

    // 3.1) 强制止损闸（用户 2026-12-21 要求）：开仓必须带合法止损位，绝不裸仓。
    //      放在下单门禁之后：dryRun/待补充项/未过门禁已被上面的 order_intent 分支挡掉，
    //      不会因本闸产生告警噪音；本闸在任何交易所副作用（杠杆设置/下单）之前 fail-closed。
    //      期权买方豁免（亏损封顶=权利金、不挂 OCO），其余类型无合法止损位一律拒单。
    const slg = stopLossGuard(s, config);
    if (!slg.pass) {
      summary.rejected++;
      summary.stopLossBlocked = (summary.stopLossBlocked || 0) + 1;
      emit(config, 'stop_loss_blocked', {
        instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
        strategyId: s.strategyId, tier: s.tier, refPrice: s.refPrice ?? null,
        slTriggerPx: s.slTriggerPx ?? null, reason: slg.reason,
        note: '强制止损闸：无合法止损位，fail-closed 拒单（绝不裸仓）',
      });
      alert(config, 'warn', `强制止损闸拒单 ${s.instId}：${slg.reason}`, { instId: s.instId });
      continue;
    }

    // 3.4) 外部 AI 否决门（可选，默认关闭）。放在杠杆设置之前：被拒不产生任何交易所副作用。
    //      AI 只有一票否决权、没有开单权。判定在 cooldown 内复用（持久缓存）；
    //      没有判定时由 aiGateSync 后台发射请求，本轮按 ai.failMode 临时裁决
    //      （closed=暂拒等下一轮复用判定，open=放行）；同一判定只提示一次（repeat）。
    const aiRes = aiGateSync(config, {
      instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
      strategyId: s.strategyId, tier: s.tier, adaptive: s.adaptive,
      reason: s.reason, refPrice: s.refPrice, sz: s.sz,
      notional: s.notional, margin: s.margin,
      slTriggerPx: s.slTriggerPx, tpTriggerPx: s.tpTriggerPx, atr: s.atr,
      // 与 engine/sizing.js 的单笔风险基数保持同一口径：优先 budgetUsd，缺失才回退账户权益。
      equityUsd: (bud.ok && Number.isFinite(Number(bud.budget)) && Number(bud.budget) > 0)
        ? Number(bud.budget) : (eq.ok ? eq.equity : null),
      programNotional: ownNotional,
      budgetUsd: bud.ok ? bud.budget : null,
    });
    if (aiRes.verdict === 'veto') {
      summary.rejected++;
      summary.aiVeto = (summary.aiVeto || 0) + 1;
      if (!aiRes.repeat) {
        const pending = aiRes.source === 'pending_closed';
        emit(config, 'ai_veto', {
          instId: s.instId, side: s.side, posSide: s.posSide, source: aiRes.source,
          confidence: aiRes.confidence ?? null, reason: aiRes.reason,
          note: pending
            ? 'AI 判定进行中，fail-closed 暂拒（判定回来后下一轮自动复用）'
            : '外部 AI 否决本单（仅否决权，无开单权）',
        });
        alert(
          config,
          pending ? 'info' : 'warn',
          `${pending ? 'AI 判定进行中' : '外部 AI 否决'} ${s.instId} ${s.posSide === 'short' ? '空' : '多'}单：${aiRes.reason}`,
          { instId: s.instId, source: aiRes.source },
        );
      }
      continue;
    }

    // 3.42) AI 放行后的单笔收紧优化（默认关闭；先影子记录、后实际执行）。
    //       只作用于本单运行时参数，绝不写 config.json / 三档预设；越界整份丢弃。
    const optCfg = optimizerOf(config);
    const riskBase = config.risk || {};
    if (optCfg.enabled && aiRes.adjust) {
      const trigger = shouldOptimize({
        confidence: aiRes.confidence,
        budgetUsd: bud.ok ? bud.budget : null,
        programMarginUsd: ownMargin,
        atr: s.atr,
        atrHighThreshold: Number.isFinite(Number(riskBase.slAtrMaxPct)) ? Number(riskBase.slAtrMaxPct) : null,
        regime: s.regime,
        hedged: Boolean(rec.kept.some((e) => String(e.instId).toUpperCase() === String(s.instId).toUpperCase()
          && e.posSide !== s.posSide)),
      }, optCfg);
      const check = trigger.trigger ? validateAdjust(aiRes.adjust, riskBase) : { ok: false, adjust: null, rejected: [{ field: 'adjust', reason: trigger.reason }] };
      if (check.ok) {
        const applied = applyAdjust(s, check.adjust, optCfg);
        s = applied.signal;
        // 把本单两段止盈参数写进台账条目，partiallyTake 会优先读 e.partialPct / e.partialPct2 / e.partialFrac。
        emit(config, 'ai_adjust', {
          instId: s.instId, side: s.side, posSide: s.posSide,
          shadow: optCfg.shadow, applied: applied.applied,
          confidence: aiRes.confidence ?? null, trigger: trigger.reason,
          before: { sz: szBefore, partialTakePct: Number(riskBase.partialTakePct), partialTakeFrac: Number(riskBase.partialTakeFrac), partialTakePct2: Number(riskBase.partialTakePct2) },
          adjust: check.adjust,
          note: optCfg.shadow ? '影子模式：仅记录建议，不改本单参数' : '仅收紧本单运行时参数，不写全局配置',
        });
      } else if (trigger.trigger) {
        emit(config, 'ai_adjust_rejected', {
          instId: s.instId, side: s.side, posSide: s.posSide,
          confidence: aiRes.confidence ?? null, rejected: check.rejected,
          note: 'AI 参数建议越界/不合法 → 整份丢弃，按原档位参数走',
        });
      }
    }

    // 3.445) 收紧后的最终硬门禁复校验：预算闸、最低可用资金、风控、止损全部以最终参数重跑一遍。
    //       任何一项不过即 fail-closed 拒单（AI 调整绝不能绕过硬边界）。
    if (s.aiAdjusted) {
      const bc2 = budgetCheck({ budgetUsd: bud.budget, usedMargin: ownMargin, needMargin: s.margin });
      if (!bc2.pass) { summary.rejected++; summary.budgetBlocked = (summary.budgetBlocked || 0) + 1; emit(config, 'budget_rejected', { instId: s.instId, reason: bc2.reason, afterAiAdjust: true }); continue; }
      const rc2 = riskCheck(config, s, {
        confirmedInstIds: pf.confirmedInstIds, limiter: { allow: () => true },
        currentNotional: ownNotional, maxOrderSize: caps.maxOrderSize, maxTotalPosition: caps.maxTotalPosition,
      });
      if (!rc2.pass) { summary.rejected++; emit(config, 'risk_rejected', { instId: s.instId, reasons: rc2.reasons, afterAiAdjust: true }); continue; }
      const slg2 = stopLossGuard(s, config);
      if (!slg2.pass) { summary.rejected++; emit(config, 'stop_loss_blocked', { instId: s.instId, reason: slg2.reason, afterAiAdjust: true }); continue; }
    }

    // 3.45) 防重复下单三道防线（用户 2026-12-01 要求）。放在 AI 门之后、杠杆设置之前：
    //       被拒不产生任何交易所副作用（不查杠杆、不下单）。三道全过才放行。
    // ① 同币开仓冷却：N 分钟内同币同向不再开新仓（持久状态）。
    if (og.cooldownMs > 0) {
      const cd = checkCooldown(cooldownState, s.instId, s.posSide, og.cooldownMs, Date.now());
      if (cd.blocked) {
        summary.rejected++;
        summary.cooldownBlocked = (summary.cooldownBlocked || 0) + 1;
        emit(config, 'order_guard_cooldown', { instId: s.instId, posSide: s.posSide, reason: cd.reason, waitMs: cd.waitMs });
        continue;
      }
    }

    // ② 下单前紧邻查询同币未完成挂单 + 最近程序开仓成交。
    //    接口取不到时对应项传 undefined（视为"未提供"跳过该项，但①和③仍守着）；
    //    返回了异常结构（非数组）由 checkRecentActivity fail-closed 拒单。
    if (og.checkOpenOrders || og.checkRecentFills) {
      let openOrders;
      if (og.checkOpenOrders) {
        const ordRes = trade.orders(config, s.instType, s.instId);
        openOrders = ordRes.ok ? flattenOrders(ordRes.data) : undefined;
      }
      let recentFills;
      if (og.checkRecentFills) {
        recentFills = Array.isArray(fillsMap?.[String(s.instId).toUpperCase()])
          ? fillsMap[String(s.instId).toUpperCase()]
          : undefined;
      }
      const ra = checkRecentActivity({
        openOrders, recentFills, instId: s.instId, posSide: s.posSide,
        recentOpenWindowMs: og.cooldownMs || DEFAULT_COOLDOWN_MS,
      });
      if (ra.blocked) {
        summary.rejected++;
        summary.activityBlocked = (summary.activityBlocked || 0) + 1;
        emit(config, 'order_guard_activity', { instId: s.instId, posSide: s.posSide, reason: ra.reason });
        continue;
      }
    }

    // ③ 账户实际可用 USDT：本单保证金同时不得超过预算余额（已由预算闸保证）与账户可用。
    //    复用 eq.raw（equityOf 已查过 balance），取不到 availBal 则 fail-closed 拒单。
    if (og.checkAvailableBalance) {
      const avail = usdtAvailableFromBalance(eq.ok ? { ok: true, data: [eq.raw] } : null);
      const ab = checkAvailableBalance({ availableUsd: avail, needMargin: s.margin });
      if (!ab.pass) {
        summary.rejected++;
        summary.balanceBlocked = (summary.balanceBlocked || 0) + 1;
        emit(config, 'order_guard_balance', { instId: s.instId, needMargin: s.margin, availableUsd: avail, reason: ab.reason });
        continue;
      }
    }

    // 3.5) 先按策略档位设置交易所杠杆，再下单。
    //   place 命令不支持 --lever，不设就用账户默认值（cross=100/isolated=15），
    //   与策略显示/算张数用的杠杆不一致。杠杆取信号里的 s.leverage（由当前档位决定，
    //   切换档位会自动跟随）；只在这次开新仓前设，平历史仓路径（closeOwn）绝不改杠杆。
    //   对冲模式(long_short_mode)下逐仓须分别设 long/short；设置为软失败：
    //   设不上去就放弃本次开仓（fail-safe），绝不在错误杠杆上下单。
    const wantLever = Number(s.leverage);
    const mgnMode = String(s.tdMode || 'isolated').toLowerCase() === 'cross' ? 'cross' : 'isolated';
    const isSpot = String(s.instType).toUpperCase() === 'SPOT';
    // 现货现金账户无杠杆概念：跳过 setLeverage（否则 spot leverage 命令在 cash 账户失败 → 现货永不下单）。
    if (!isSpot && Number.isFinite(wantLever) && wantLever > 0) {
      const levRes = trade.setLeverage(config, s.instType, s.instId, wantLever, mgnMode, s.posSide);
      if (!levRes.ok) {
        summary.errors++;
        emit(config, 'leverage_error', {
          instId: s.instId, leverage: wantLever, mgnMode, posSide: s.posSide,
          error: levRes.error, note: '杠杆设置失败，放弃本次开仓（避免在错误杠杆上下单）',
        });
        alert(config, 'critical', `设置杠杆失败 ${s.instId}: ${levRes.error}`, { instId: s.instId });
        continue;
      }
    }

    // 4) 真实组单 + 官方 CLI 下单（带止损止盈 + clOrdId 程序标记）
    const clOrdId = makeClOrdId(seq++);
    // 现货买入按 USDT 金额下单（实测：币数量在统一账户会报 51020）。
    // 卖出仍走币数量，见 placeOrderArgs 注释。
    const orderFields = { ...s, clOrdId };
    if (isSpot && String(s.side).toLowerCase() === 'buy') {
      const quoteSz = Number(s.notional) > 0 ? Number(Number(s.notional).toFixed(6)) : 0;
      if (quoteSz > 0) { orderFields.tgtCcy = 'quote_ccy'; orderFields.szQuote = quoteSz; }
    }
    const res = trade.place(config, s.instType, orderFields);
    if (!res.ok) {
      // 交易所门槛（未激活/ordType 限制）≠ 程序故障：只记 warning，不计熔断错误。
      if (isVenueGateError(res.error)) {
        summary.venueBlocked = (summary.venueBlocked || 0) + 1;
        emit(config, 'order_blocked_by_venue', {
          instId: s.instId, instType: s.instType, error: res.error,
          note: '交易所门槛（期权需先在网页/App 期权链激活该合约），非程序故障，不计熔断',
        });
        continue;
      }
      summary.errors++;
      emit(config, 'order_error', { instId: s.instId, argv: res.argv, error: res.error });
      alert(config, 'critical', `下单失败 ${s.instId}: ${res.error}`, { instId: s.instId });
      continue;
    }
    summary.placed++;
    const ord = Array.isArray(res.data) ? res.data[0] : res.data;
    emit(config, 'order_placed', {
      instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
      sz: s.sz, notional: s.notional, margin: s.margin,
      refPrice: s.refPrice ?? null, openPx: s.refPrice ?? null,
      slTriggerPx: s.slTriggerPx, tpTriggerPx: s.tpTriggerPx,
      strategyId: s.strategyId, tier: s.tier,
      ordId: ord?.ordId || ord?.clOrdId || null, clOrdId,
    });

    // 同步开单·writer：实盘真实成交后，把成交意图写共享文件供模拟盘跟随。
    //   - 用 clOrdId 作全局唯一 id（跟随者据此幂等去重）；
    //   - 带策略语义（slPct/tpPct/slBasis/partialPct），让跟随者复现同一策略；
    //   - 只写方向/语义，不写金额 —— 跟随者按自己预算重算张数。
    //   - reader 下的单不会走到这里写共享（syncRole 校验 + 下面 followCursor 只更新游标）。
    if (role === 'writer') {
      const sw = writerAppend(config, {
        id: clOrdId, clOrdId, ordId: ord?.ordId || ord?.clOrdId || null,
        instId: s.instId, instType: s.instType, side: s.side, posSide: s.posSide,
        strategyId: s.strategyId ?? null, tier: s.tier ?? null,
        slPct: s.slPct ?? null, tpPct: s.tpPct ?? null,
        slBasis: s.slBasis || 'pct', partialPct: s.partialPct ?? null,
        refPrice: s.refPrice ?? null, ts: new Date().toISOString(),
      });
      if (!sw.ok) emit(config, 'sync_write_error', { instId: s.instId, reason: sw.reason });
      else summary.syncWritten = (summary.syncWritten || 0) + 1;
    }
    // 同步开单·reader：跟随成功，把该订单 id 并入本轮游标（轮末统一写回，防重复跟单）。
    if (role === 'reader' && s._syncId && followCursor) {
      if (!followCursor.includes(s._syncId)) followCursor.push(s._syncId);
      summary.syncFollowed = (summary.syncFollowed || 0) + 1;
    }

    // 下单成功后登记同币冷却时间戳（本轮内内存、轮末统一落盘），
    // 防止同一根 K 线内/接下来 N 分钟再次对同币开新仓。
    if (og.cooldownMs > 0) {
      markCooldown(cooldownState, s.instId, s.posSide, Date.now());
      cooldownDirty = true;
    }

    // 5) 记账：这笔单占用的额度从此刻起只属于程序
    // 现货买单是按 USDT 金额成交的，实际到手币数与下单前估算的 s.sz 有微小差异；
    // 台账记「实际成交币数」，部分止盈/展示才准（平仓另用余额兜底，见 closeOwn）。
    // 现货按 USDT 金额成交可能部分成交：回查真实成交量，
    // 否则台账 sz 与实际持仓不一致（下一轮对账会误判/平不干净）。
    let spotFilledSz = 0;
    if (isSpot && ord?.ordId) {
      const det = trade.get(config, s.instType, s.instId, ord.ordId);
      let dd = Array.isArray(det.data) ? det.data[0] : det.data;
      if (Array.isArray(dd?.data)) dd = dd.data[0];
      const fill = Number(dd?.accFillSz);
      if (Number.isFinite(fill) && fill > 0) spotFilledSz = fill;
    }
    const recSz = spotFilledSz > 0 ? spotFilledSz : Math.abs(Number(s.sz) || 0);
    const recMargin = Math.abs(Number(s.margin) || 0);
    const recNotional = Math.abs(Number(s.notional) || 0);
    if (recSz > 0) {
      rec.kept.push({
        instId: s.instId, instType: s.instType, posSide: s.posSide || 'net',
        sz: recSz, margin: recMargin, notional: recNotional,
        tdMode: s.tdMode || 'isolated',
        openPx: s.refPrice ?? null, strategyId: s.strategyId ?? null, tier: s.tier ?? null,
        ordId: ord?.ordId || null, clOrdId, ts: new Date().toISOString(),
        // 该笔自己的出场参数（ATR 归一化时每笔不同）；缺省走风控配置
        slPct: s.slPct ?? undefined,
        tpPct: s.tpPct ?? undefined,
        partialPct: s.partialPct ?? undefined,
        partialPct2: s.partialPct2 ?? undefined,
        partialFrac: s.partialFrac ?? undefined,
        slBasis: s.slBasis || 'pct',
      });
      ledgerDirty = true;
    }
    // 机器人策略（网格/马丁）真实下单成功后推进策略状态（层数/最近买入价/均价）。
    if (s.botType) {
      const nb = noteBotOrder(config, s, { sz: recSz });
      if (!nb.ok) emit(config, 'bot_state_write_error', { instId: s.instId });
    }
    ownMargin += recMargin;
    ownNotional += recNotional;

    // 6) 跟踪 / 对账
    if (ord?.ordId) {
      const g = trade.get(config, s.instType, s.instId, ord.ordId);
      emit(config, 'order_tracked', { instId: s.instId, ordId: ord.ordId, ok: g.ok });
    }
  }

  if (ledgerDirty) {
    const w = writeLedger(config, rec.kept);
    if (!w.ok) emit(config, 'ledger_write_error', { error: w.error });
  }
  // 冷却状态落盘（轮末统一写一次，避免每单一次 IO；原子替换）。
  if (cooldownDirty) {
    const cw = writeCooldowns(config, cooldownState);
    if (!cw.ok) emit(config, 'cooldown_write_error', { error: cw.error });
  }
  // 同步开单·reader：本轮有跟随成功 → 写回游标（含新成功的 id），防下一轮重复跟单。
  // 只在真正下单成功后才记入（followCursor 仅在下单成功分支 push），被风控/预算拒的
  // 订单不写游标 → 下一轮继续尝试，绝不一笔跟单因暂时拒单就永久丢失。
  if (role === 'reader' && followCursor && summary.syncFollowed > 0) {
    const cw = writeSyncCursor(config, followCursor);
    if (!cw.ok) emit(config, 'sync_cursor_write_error', { reason: cw.reason });
  }

  summary.programOwnMarginAfter = ownMargin;

  // 运行期安全内核·节点②：按轮聚合异常，达阈值自动熔断（失败则停止循环 + 落标记）。
  // 拒单（各类 blocked/rejected）本质是「系统正常工作、拒绝信号」，全是预期行为
  //（持仓冷却、预算用满、AI 否决、风控不过都会每轮持续拒），计入会导致正常持仓/配置
  // 运行几轮就误熔断 —— 这是新方案自身不能引入的严重问题。故 rejected 传 0，
  // 熔断只依据「下单/循环错误累计」和「critical 事件」这两个真正的故障信号。
  if (sf.enabled && safetyState) {
    const decision = decideTick(safetyState, {
      placed: summary.placed,
      rejected: 0,
      errors: summary.errors,
      criticals,
    }, sf);
    safetyState = decision.state;
    summary.safety = { severity: decision.severity, action: decision.action, reason: decision.reason };
    writeSafetyState(config, safetyState);
    if (decision.action === 'warn') {
      emit(config, 'safety_warn', { reason: decision.reason, consecutiveRejects: safetyState.consecutiveRejects, consecutiveErrors: safetyState.consecutiveErrors });
    } else if (decision.action === 'trip') {
      // 熔断：落标记 + 告警 + 停止本盘自动循环（下一次面板重启不会自动恢复，需人工解除）。
      const t = setTripMarker(config, true, { reason: decision.reason, kind: decision.severity, ts: new Date().toISOString() });
      summary.safetyTripped = true;
      emit(config, 'safety_trip', { reason: decision.reason, markerWritten: t.ok, error: t.error });
      alert(config, 'critical', `安全熔断：${decision.reason}。自动循环将停止，需人工检查后解除`, { reason: decision.reason });
      // 不在此处直接停进程：tradeOnce 也用于单次 CLI 调用，没有常驻循环句柄。
      // 由 tradeLoop 的 run() 读 summary.safetyTripped 后自行 clearInterval 退出；
      // 面板侧靠 trip 标记文件阻止重启自动恢复（需人工解除）。
    }
  }

  emit(config, 'trade_tick_done', summary);
  return summary;
}

// 常驻循环（自动买卖）。intervalMs 由 watch.intervalMs 控制。
// 热更新：每轮开头从 configFile（运行副本）重读配置，改输入框后下一轮即生效，无需重启进程。
// 安全约束：台账/日志路径在启动时锁定，重读时被强制覆盖回原值 —— 防止路径漂移导致
//   熔断状态/台账丢失（这是比「参数即时生效」更高优先级的硬约束）。
export async function tradeLoop(config, { signal, configFile } = {}) {
  // 启动时锁定台账/日志路径。热更新只允许改「参数」，不允许改「状态文件在哪」。
  const lockedLedger = config?.engine?.programLedger;
  const lockedLog = config?.engine?.logPath;
  let cfg = config;
  let limMax = Number(cfg.risk?.maxOrdersPerMinute) || 5;
  let lim = makeRateLimiter(limMax);
  let timer = null;
  let halted = false;
  let lastHeartbeat = 0;

  // 每轮重读运行副本。失败（文件半写/短暂不可读）时静默沿用上一份配置 fail-safe，
  // 不 emit 错误日志 —— 原子写已把半写窗口压到最小，避免抖动刷屏淹没真正的错误。
  const reload = () => {
    if (!configFile) return;
    const fresh = reloadLoopConfig(configFile, { programLedger: lockedLedger, logPath: lockedLog });
    if (!fresh) return; // 半写/短暂不可读 → 沿用旧 cfg，fail-safe
    cfg = fresh;
    const wantMax = Number(cfg.risk?.maxOrdersPerMinute) || 5;
    if (wantMax !== limMax) { lim = makeRateLimiter(wantMax); limMax = wantMax; }
  };

  const halt = (reason) => {
    halted = true;
    if (timer) { clearTimeout(timer); timer = null; }
    emit(cfg, 'trade_loop_halted', { reason });
    process.exitCode = 42; // 非 0：面板/运维据此识别是安全熔断退出
  };
  const run = () => {
    if (signal?.aborted || halted) return;
    reload();                       // 热更新：先重读配置
    // 低频心跳：证明循环还活着。默认 5 分钟一条，engine.heartbeatMs=0 关闭。
    // 只 emit 事件，不碰交易/台账/熔断；失败（emit 内部吞错）不影响主流程。
    const hbMs = Number(cfg.engine?.heartbeatMs ?? 300000);
    if (hbMs > 0 && Date.now() - lastHeartbeat >= hbMs) {
      lastHeartbeat = Date.now();
      emit(cfg, 'heartbeat', { note: '自动买卖循环运行正常' });
    }
    const sf = safetyConfigOf(cfg); // 安全配置也按最新值重算
    try {
      const s = tradeOnce(cfg, { limiter: lim });
      // 成功路径：tradeOnce 内部已完整维护 safetyState（拒单/错误/critical/熔断判定）。
      // 这里绝不重复 decideTick —— 否则 rejected:0 会误清刚累计的拒单数。
      if (s?.safetyTripped) halt(s.safetyTripReason || s.safety?.reason || '安全熔断');
    } catch (e) {
      emit(cfg, 'trade_loop_error', { error: String(e.stack || e) });
      // tradeOnce 抛异常 → 内部 decideTick 没跑到，这里补记「循环异常」累计。
      // 必须重新读文件（tradeOnce 各轮会改写它），不能用过时闭包值。
      if (sf.enabled) {
        const cur = readSafetyState(cfg);
        const d = decideTick(cur, { placed: 0, rejected: 0, errors: 1 }, sf);
        writeSafetyState(cfg, d.state);
        if (d.action === 'trip') {
          setTripMarker(cfg, true, { reason: `循环异常累计熔断：${d.reason}`, kind: 'critical' });
          alert(cfg, 'critical', `自动买卖循环连续异常，已熔断停止：${d.reason}`);
          halt(d.reason);
        }
      }
    } finally {
      // 动态间隔：每轮结束后按当前 intervalMs 重新调度，让「间隔 ms」改动也即时生效。
      if (!halted && !signal?.aborted) {
        const iv = Math.max(1000, Number(cfg.watch?.intervalMs) || 15000);
        timer = setTimeout(run, iv);
      }
    }
  };
  run(); // 立即跑第一轮（原 setInterval 是等一个周期才首跑，这里保持即时性）
  return () => { if (timer) clearTimeout(timer); };
}
