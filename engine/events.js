// engine/events.js
// 事件落库（JSONL 追加）+ 告警分发。
// 日志只保留三类：① 真实买卖成交 ② 重大安全事件 ③ 程序错误事件。
// 每轮 tick、行情快照、信号、意图/拒单/skip、台账正常轮次等高频噪声一律不落盘，
// 只保留内存/返回值语义——否则 events.jsonl 会被每分钟上千条噪声撑爆，
// 真正要看的成交与错误反而被淹没。熔断计数读内存 stats、对账读台账 JSON，
// 都不依赖本文件，过滤不影响交易安全。
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { beijingISO } from './util.js';

// 允许落库的三类事件白名单。
export const LOGGABLE_EVENTS = new Set([
  // ① 开盘买卖交易（真实成交结果，不含意图/拒单/skip）
  'order_placed',          // 下单成功
  'position_closed',       // 平仓成交
  'partial_taken',         // 部分止盈成交
  'manual_order_placed',   // 看板手动下单成交
  // ② 重大安全事件
  'safety_trip',           // 安全熔断触发
  'safety_trip_active',    // 熔断中仍尝试操作
  'safety_resumed',        // 人工解除熔断
  'safety_warn',           // 安全等级升级预警
  'ledger_gap_detected',   // 台账漏记实盘敞口
  'ledger_gap_phantom',    // 台账幽灵仓（实盘已无）
  'ledger_gap_unverified', // 台账敞口缺口无法证明已平仓 → fail-closed 补记暂停
  'positions_query_failed',// 交易所持仓查询失败 → fail-closed 本轮零动作
  'fills_query_failed',    // 交易所成交查询失败 → fail-closed 本轮零动作
  'position_skip',         // 交易所同向仓位交叉校验拒单（低频，重复开仓核查必需）
  'exposure_mismatch',     // 台账与实盘敞口不符
  'budget_missing',        // 取不到预算（fail-closed 拒单）
  'drawdown_tripped',      // 运行期回撤达到 maxDrawdownPct 上限（fail-closed 熔断）
  'drawdown_unavailable',  // 回撤闸数据不可用（fail-closed 拒单）
  // ③ 程序错误事件
  'order_error',                     // 下单失败
  'order_blocked_by_venue',          // 下单被交易所门槛拦下（期权未激活等，非程序故障）
  'close_blocked_by_venue',          // 平仓被交易所门槛拦下（非程序故障）
  'close_error',           // 平仓失败
  'trade_loop_error',      // 交易循环异常
  'watch_loop_error',      // 盯盘循环异常
  'watch_error',           // 盯盘异常
  'candles_error',         // K 线获取失败
  'ledger_error',          // 台账读取失败
  'ledger_write_error',    // 台账写入失败
  'cooldown_write_error',  // 冷却状态写入失败
  'auth_error',            // 鉴权失败
  'leverage_error',        // 设置杠杆失败
  'manual_order_error',    // 手动下单失败
  'partial_take_error',    // 部分止盈失败
  'ai_error',              // AI 否决门调用失败
  'ai_adjust',             // AI 放行后单笔收紧参数（影子或实际生效）
  'ai_adjust_rejected',    // AI 调整建议越界/解析失败，整份丢弃
  'adaptive_share_error',  // 自适应策略共享状态读写失败
  'alert_delivery_failed', // 告警外发失败
  // ④ 低频心跳：证明交易循环还活着（默认每 5 分钟一条，可在 engine.heartbeatMs 调整，0 关闭）
  'heartbeat',             // 交易循环运行正常
]);

// 是否落库。alert 按级别：critical/warn 属于安全或错误，保留；info 过滤。
// config.engine.logAllEvents=true 是调试/测试用的全量开关，生产不设。
export function shouldLog(config, type, payload = {}) {
  if (config?.engine?.logAllEvents === true) return true;
  if (LOGGABLE_EVENTS.has(type)) return true;
  if (type === 'alert') {
    const level = String(payload?.level || '').toLowerCase();
    return level === 'critical' || level === 'warn';
  }
  return false;
}

export function emit(config, type, payload = {}) {
  const rec = { ts: beijingISO(), type, ...payload };
  if (!shouldLog(config, type, payload)) return rec;
  const p = resolve(config.engine?.logPath || './data/events.jsonl');
  try {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {
    console.error(`[events] 落库失败: ${e.message}`);
  }
  return rec;
}

// 告警通道：console / webhook。通道取值本应来自 [待补充:告警通道]；
// 未确认时默认只走 console（绝不擅自外发）。
export function alert(config, level, message, extra = {}) {
  const rec = emit(config, 'alert', { level, message, ...extra });
  const ch = String(config.watch?.channels || '');
  const line = `[${level.toUpperCase()}] ${beijingISO(new Date(rec.ts)).replace('T', ' ').slice(0, 19)} ${message}`;
  if (level === 'critical' || level === 'warn') console.error(line);
  else console.log(line);

  const url = config.watch?.webhookUrl;
  if (ch.toLowerCase().includes('webhook') && url && !String(url).includes('[待补充')) {
    // 非阻塞外发；失败只记事件，不影响盯盘主循环。
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rec),
    }).catch((e) => emit(config, 'alert_delivery_failed', { error: String(e) }));
  }
  return rec;
}
