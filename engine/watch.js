// engine/watch.js
// 盯盘功能：轮询官方只读行情 + 账户/持仓，按已确认告警规则分级告警，事件落库可回放。
// 盯盘清单 = 用户自定义 watch.symbols（可增删）∪ 已确认交易标的。
// 盯盘本身只读（不产生信号/委托）；但其中 SWAP/FUTURES 会被 trader 一并纳入扫描（用户已确认）。
// 交易范围的硬约束（SWAP/FUTURES/SPOT，且需在 scope.allowedInstTypes 内）只作用于自动买卖；
// 盯盘允许看四类参考价；是否纳入自动买卖由 scope.allowedInstTypes 决定（期权仅买方）。
// 注：官方 CLI 是请求/响应式，本引擎用「定时轮询 + 断线/缺口标记」实现准实时盯盘；
// 若要原生 WebSocket 推送，见 README [待补充:运行环境] 的扩展点。
import { preflight, reloadLoopConfig } from './config.js';
import { market, account } from './okx.js';
import { extractNumber, compare } from './util.js';
import { emit, alert } from './events.js';
import { noteAuthFailure } from './authfix.js';

// 单轮盯盘：对每个自定义盯盘货币取 ticker / candles，再套告警规则。
export function watchOnce(config, state) {
  const pf = preflight(config);
  const list = pf.watchList;
  const summary = { instruments: list.length, watchCount: pf.watchCount, snapshots: 0, alerts: 0, errors: 0 };

  if (!pf.canWatch) {
    emit(config, 'watch_tick', { instruments: 0, note: '自定义盯盘货币为空 → 零订阅、零展示' });
    return summary;
  }

  const bar = config.watch?.bar || '1H';
  const alertRules = Array.isArray(config.watch?.alertRules) ? config.watch.alertRules : [];

  for (const inst of list) {
    // ticker / 最新价
    const t = market.ticker(config, inst.instId);
    if (!t.ok) {
      summary.errors++;
      emit(config, 'watch_error', { instId: inst.instId, cmd: 'ticker', error: t.error });
      continue;
    }
    const last = extractNumber(t.data);
    // K 线（用于展示/回放）
    const c = market.candles(config, inst.instId, bar, 5);
    if (!c.ok) emit(config, 'watch_error', { instId: inst.instId, cmd: 'candles', error: c.error });

    const snapshot = {
      instId: inst.instId,
      instType: inst.instType,
      sector: inst.sector,
      last,
      ts: new Date().toISOString(),
      candlesOk: c.ok,
    };
    summary.snapshots++;
    state.set(inst.instId, snapshot);
    emit(config, 'quote', snapshot);

    // 告警规则（field 支持 last / chg24hPct 等；value 为阈值）
    for (const rule of alertRules) {
      if (!rule || rule.field !== 'last') continue; // 其它字段待 [待补充:盯盘指标] 确认后扩展
      const th = Number(rule.value);
      if (!Number.isFinite(th)) continue;
      if (!compare(rule.op || 'gt', last, th)) continue;
      const key = `${inst.instId}:${rule.id}`;
      const now = Date.now();
      const lastFired = state.get('cooldown:' + key) || 0;
      if (now - lastFired < (Number(rule.cooldownMs) || 60000)) continue;
      state.set('cooldown:' + key, now);
      summary.alerts++;
      alert(config, rule.level || 'warn',
        `${inst.instId} last=${last} ${rule.op || 'gt'} ${th}（${inst.sector}）`,
        { instId: inst.instId, ruleId: rule.id, last });
    }
  }

  // 账户/持仓快照（持仓浮亏类告警需在 [待补充:风控边界] 确认后补规则）
  const bal = account.balance(config);
  const pos = account.positions(config);
  // 私有接口失败：分类落事件（同一类 60s 内只记一次，避免 1 秒轮询刷屏），不阻塞盯盘
  if (!bal.ok) noteAuthFailure(config, bal, { where: 'watch:balance' });
  if (!pos.ok) noteAuthFailure(config, pos, { where: 'watch:positions' });
  emit(config, 'account_snapshot', { balanceOk: bal.ok, positionsOk: pos.ok });

  emit(config, 'watch_tick_done', summary);
  return summary;
}

// 常驻盯盘循环。热更新：每轮重读运行副本，改输入框后下一轮即生效。
// 锁定 logPath 防漂移（告警/事件必须继续落到同一个文件，不能因配置改动换文件）。
export function watchLoop(config, { signal, configFile } = {}) {
  const state = new Map();
  const lockedLog = config?.engine?.logPath;
  let cfg = config;
  let timer = null;
  const reload = () => {
    if (!configFile) return;
    const fresh = reloadLoopConfig(configFile, { logPath: lockedLog });
    if (fresh) cfg = fresh; // null = 半写/短暂不可读 → 沿用旧配置 fail-safe
  };
  const run = () => {
    if (signal?.aborted) return;
    reload();
    try {
      watchOnce(cfg, state);
    } catch (e) {
      emit(cfg, 'watch_loop_error', { error: String(e.stack || e) });
    } finally {
      if (!signal?.aborted) {
        const iv = Math.max(1000, Number(cfg.watch?.intervalMs) || 15000);
        timer = setTimeout(run, iv);
      }
    }
  };
  run();
  return { stop: () => { if (timer) clearTimeout(timer); }, state };
}
