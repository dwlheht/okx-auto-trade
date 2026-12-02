// engine/_test_beijing_time.mjs
// 北京时间工具：日志与盯盘页面时间都用北京时间（用户 m31012 要求）。
// 关键点：带 +08:00 偏移，Date.parse 可解析、字符串排序与真实时间一致。
import assert from 'node:assert/strict';
import { beijingISO } from './util.js';

let pass = 0, fail = 0;
function ok(label, cond, extra = '') { if (cond) { pass++; console.log('  PASS ' + label); } else { fail++; console.log('  FAIL ' + label, extra); } }

console.log('\n[BJ-TIME] beijingISO 北京时间转换');
{
  const t = new Date('2026-12-02T16:00:00.000Z');
  const b = beijingISO(t);
  ok('UTC 16:00 → 北京 00:00（次日）', b.startsWith('2026-12-03T00:00:00'), b);
  ok('带 +08:00 偏移而非 Z', b.endsWith('+08:00'), b);
  ok('Date.parse 仍解析为同一时刻', Date.parse(b) === t.getTime());
}

console.log('\n[BJ-TIME] 排序与解析正确性');
{
  const a = beijingISO(new Date('2026-12-02T01:00:00Z'));
  const c = beijingISO(new Date('2026-12-02T02:00:00Z'));
  ok('北京时间字符串倒序 = 时间倒序', 'b'.localeCompare('a') > 0 && c.localeCompare(a) > 0);
  ok('不同时区输入都能解析', Number.isFinite(Date.parse(a)) && Number.isFinite(Date.parse(c)));
  ok('非法输入回落到有效 ISO', !Number.isNaN(Date.parse(beijingISO('not-a-date'))));
}

console.log('\n[BJ-TIME] 与系统 UTC 时钟的一致性');
{
  const now = new Date();
  const b = beijingISO(now);
  // 北京时间 = UTC + 8h，时钟字段应正确
  const hoursBj = Number(b.slice(11, 13));
  const hoursUtc = now.getUTCHours();
  ok('北京小时 = UTC 小时 +8（模 24）', hoursBj === (hoursUtc + 8) % 24, `bj=${hoursBj} utc=${hoursUtc}`);
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
