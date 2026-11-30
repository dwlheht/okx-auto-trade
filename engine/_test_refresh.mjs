// engine/_test_refresh.mjs
// 行情刷新间隔（watch.refreshMs）：纯函数，不联网、不下单。
// 为什么有下限 2000ms：一轮全市场 tickers 要 3 次 CLI 调用（本机实测 1.5~1.8s），
// 而 OKX 行情接口官方限速是 20 次/2s（按 IP）——再快只会排队，不会更快。
import {
  defaultConfig,
  refreshMsOf,
  REFRESH_MIN_MS,
  REFRESH_MAX_MS,
  REFRESH_DEFAULT_MS,
} from './config.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] 常量与默认值');
{
  ok('下限 = 2000ms', REFRESH_MIN_MS === 2000, String(REFRESH_MIN_MS));
  ok('上限 = 60000ms', REFRESH_MAX_MS === 60000, String(REFRESH_MAX_MS));
  ok('默认 = 3000ms', REFRESH_DEFAULT_MS === 3000, String(REFRESH_DEFAULT_MS));
  const c = defaultConfig();
  ok('defaultConfig().watch.refreshMs = 3000', c.watch.refreshMs === 3000, String(c.watch.refreshMs));
  ok('refreshMsOf(默认配置) = 3000', refreshMsOf(c) === 3000, String(refreshMsOf(c)));
}

console.log('[2] 正常值原样通过');
{
  ok('2000 -> 2000', refreshMsOf({ watch: { refreshMs: 2000 } }) === 2000);
  ok('3000 -> 3000', refreshMsOf({ watch: { refreshMs: 3000 } }) === 3000);
  ok('5000 -> 5000', refreshMsOf({ watch: { refreshMs: 5000 } }) === 5000);
  ok('60000 -> 60000', refreshMsOf({ watch: { refreshMs: 60000 } }) === 60000);
}

console.log('[3] 低于下限一律抬到 2000（保护官方限速）');
{
  ok('1 -> 2000', refreshMsOf({ watch: { refreshMs: 1 } }) === 2000, String(refreshMsOf({ watch: { refreshMs: 1 } })));
  ok('500 -> 2000', refreshMsOf({ watch: { refreshMs: 500 } }) === 2000);
  ok('1999 -> 2000', refreshMsOf({ watch: { refreshMs: 1999 } }) === 2000);
  ok('负数 -> 默认 3000', refreshMsOf({ watch: { refreshMs: -5 } }) === 3000);
}

console.log('[4] 高于上限一律压到 60000');
{
  ok('60001 -> 60000', refreshMsOf({ watch: { refreshMs: 60001 } }) === 60000);
  ok('1e9 -> 60000', refreshMsOf({ watch: { refreshMs: 1e9 } }) === 60000);
}

console.log('[5] 缺失/非法值回落到默认 3000');
{
  ok('无 watch -> 3000', refreshMsOf({}) === 3000);
  ok('watch 为空对象 -> 3000', refreshMsOf({ watch: {} }) === 3000);
  ok('undefined -> 3000', refreshMsOf(undefined) === 3000);
  ok('null -> 3000', refreshMsOf(null) === 3000);
  ok('非数字字符串 -> 3000', refreshMsOf({ watch: { refreshMs: 'abc' } }) === 3000);
  ok('0 -> 3000', refreshMsOf({ watch: { refreshMs: 0 } }) === 3000);
}

console.log('[6] 字符串数字与小数值');
{
  ok("'4000' -> 4000", refreshMsOf({ watch: { refreshMs: '4000' } }) === 4000);
  ok('3000.6 -> 3001（四舍五入）', refreshMsOf({ watch: { refreshMs: 3000.6 } }) === 3001);
  ok('结果必是整数', Number.isInteger(refreshMsOf({ watch: { refreshMs: 3210.4 } })));
}

console.log('[7] 结果永远落在 [2000, 60000] 内');
{
  const probes = [-1e9, 0, 1, 1999, 2000, 3000, 60000, 60001, 1e9, NaN, Infinity, -Infinity, 'x'];
  let bad = 0;
  for (const v of probes) {
    const got = refreshMsOf({ watch: { refreshMs: v } });
    if (!(Number.isFinite(got) && got >= REFRESH_MIN_MS && got <= REFRESH_MAX_MS)) {
      bad++;
      console.log('    out of range:', JSON.stringify(v), '->', got);
    }
  }
  ok('13 个极端输入全部收口到合法区间', bad === 0, '越界 ' + bad + ' 个');
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);
