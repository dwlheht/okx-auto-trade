// engine/_test_event_merge.mjs
// 事件流水双盘合并：按 ts 倒序 + 截断 + 保留 mode 盘别标注。
import assert from 'node:assert/strict';
import { mergeEventsByTime } from './event_merge.js';

let pass = 0, fail = 0;
function ok(label, cond) { if (cond) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label); } }

console.log('\n[EVT-MERGE] 按时间倒序');
const ev = [
  { ts: '2026-12-02T01:00:00Z', type: 'order_placed', mode: 'demo' },
  { ts: '2026-12-02T02:00:00Z', type: 'heartbeat', mode: 'live' },
  { ts: '2026-12-01T23:00:00Z', type: 'position_closed', mode: 'live' },
];
const sorted = mergeEventsByTime(ev, 10);
ok('最新事件排最前', sorted[0].type === 'heartbeat');
ok('最旧事件排最后', sorted[2].type === 'position_closed');

console.log('\n[EVT-MERGE] 截断 limit');
ok('limit=2 只返回 2 条', mergeEventsByTime(ev, 2).length === 2);
ok('截断后仍是最新两条', mergeEventsByTime(ev, 2).map(x => x.type).join(',') === 'heartbeat,order_placed');

console.log('\n[EVT-MERGE] 保留 mode 盘别');
ok('mode 字段被保留', sorted.every(x => x.mode === 'live' || x.mode === 'demo'));
ok('不修改原数组', ev[0].type === 'order_placed');

console.log('\n[EVT-MERGE] 边界');
ok('空数组返回空', mergeEventsByTime([], 10).length === 0);
ok('非数组返回空', mergeEventsByTime(null, 10).length === 0);
ok('limit<=0 返回全部', mergeEventsByTime(ev, 0).length === 3);
ok('ts 缺失的事件排最后', mergeEventsByTime([{ ts: '', type: 'a' }, { ts: '2026-01-01', type: 'b' }], 10)[1].type === 'a');

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
