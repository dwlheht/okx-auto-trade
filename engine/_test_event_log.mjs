// engine/_test_event_log.mjs
// 事件日志白名单：只落「真实成交 / 重大安全 / 程序错误」三类，
// 高频噪声（tick / 快照 / 信号 / 意图 / skip）不落盘。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emit, shouldLog, LOGGABLE_EVENTS } from './events.js';

let pass = 0, fail = 0;
function ok(label, cond) { if (cond) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label); } }

const dir = mkdtempSync(join(tmpdir(), 'evlog-'));

console.log('\n[EVT-LOG] 白名单分类');
ok('order_placed 落盘（真实成交）', shouldLog({}, 'order_placed'));
ok('position_closed 落盘（真实成交）', shouldLog({}, 'position_closed'));
ok('partial_taken 落盘（真实成交）', shouldLog({}, 'partial_taken'));
ok('manual_order_placed 落盘（真实成交）', shouldLog({}, 'manual_order_placed'));
ok('safety_trip 落盘（重大安全）', shouldLog({}, 'safety_trip'));
ok('ledger_gap_detected 落盘（重大安全）', shouldLog({}, 'ledger_gap_detected'));
ok('exposure_mismatch 落盘（重大安全）', shouldLog({}, 'exposure_mismatch'));
ok('order_error 落盘（程序错误）', shouldLog({}, 'order_error'));
ok('auth_error 落盘（程序错误）', shouldLog({}, 'auth_error'));
ok('ledger_error 落盘（程序错误）', shouldLog({}, 'ledger_error'));

console.log('\n[EVT-LOG] 高频噪声不落盘');
for (const t of ['signal', 'signal_cleared', 'adaptive_decision', 'positions_snapshot',
  'trade_tick', 'trade_tick_done', 'watch_tick', 'order_intent', 'close_intent',
  'budget_rejected', 'order_guard_cooldown', 'quote', 'account_snapshot',
  'partial_take_skip', 'regime_filtered', 'scan_skips']) {
  ok(`${t} 不落盘`, shouldLog({}, t) === false);
}
// 2026-12-31 重复开仓排障需要：同向仓位门禁拒单必须留痕
ok('position_skip 落盘（重复开仓门禁拒单留痕）', shouldLog({}, 'position_skip'));
for (const t of ['ledger_gap_unverified', 'positions_query_failed', 'fills_query_failed']) {
  ok(`${t} 落盘（fail-closed 留痕）`, shouldLog({}, t));
}

console.log('\n[EVT-LOG] alert 按级别');
ok('alert critical 落盘', shouldLog({}, 'alert', { level: 'critical' }));
ok('alert warn 落盘', shouldLog({}, 'alert', { level: 'warn' }));
ok('alert info 不落盘', shouldLog({}, 'alert', { level: 'info' }) === false);

console.log('\n[EVT-LOG] 全量开关（测试/调试用）');
ok('logAllEvents=true 时 signal 也落盘', shouldLog({ engine: { logAllEvents: true } }, 'signal'));
ok('logAllEvents=true 时 trade_tick 也落盘', shouldLog({ engine: { logAllEvents: true } }, 'trade_tick'));

console.log('\n[EVT-LOG] emit 落盘行为');
const logPath = join(dir, 'events.jsonl');
const cfg = { engine: { logPath } };
emit(cfg, 'signal', { x: 1 });          // 噪声：不落
emit(cfg, 'order_placed', { instId: 'BTC-USDT-SWAP' }); // 成交：落
emit(cfg, 'adaptive_decision', { x: 2 }); // 噪声：不落
emit(cfg, 'safety_trip', { reason: 'test' }); // 安全：落
const lines = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
ok('文件只写入 2 条', lines.length === 2);
ok('第 1 条是 order_placed', lines[0]?.type === 'order_placed');
ok('第 2 条是 safety_trip', lines[1]?.type === 'safety_trip');
ok('emit 仍返回完整记录（含被过滤事件）', emit(cfg, 'signal', { y: 3 }).type === 'signal');
ok('LOGGABLE_EVENTS 含核心三类事件',
  LOGGABLE_EVENTS.has('order_placed') && LOGGABLE_EVENTS.has('safety_trip') && LOGGABLE_EVENTS.has('order_error'));

console.log('\n[EVT-LOG] 低频心跳落盘');
ok('heartbeat 落盘（证明循环存活）', shouldLog({}, 'heartbeat'));
const hbLog = join(dir, 'hb.jsonl');
const hbCfg = { engine: { logPath: hbLog } };
emit(hbCfg, 'heartbeat', { note: '自动买卖循环运行正常' });
const hbLines = existsSync(hbLog) ? readFileSync(hbLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
ok('心跳事件写入文件', hbLines.length === 1 && hbLines[0]?.type === 'heartbeat');
ok('心跳含 note 字段', hbLines[0]?.note === '自动买卖循环运行正常');

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
