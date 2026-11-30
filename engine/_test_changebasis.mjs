// engine/_test_changebasis.mjs
// 涨跌% 基准（today=sodUtc8 / 24h=open24h）：纯函数，不联网、不下单。
// 背景：用户反馈悬浮窗涨跌与 OKX App「完全反了」——本程序用 24h 口径（当时 +5%），
//       OKX App 行情列表用今日口径（当时 −1.5%）。默认必须与 App 一致。
import { defaultConfig, changeBasisOf, changePct, CHANGE_BASES } from './config.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

// 一组真实快照（DOGE-USDT-SWAP）：24h 涨、今日跌，正是用户说的「反了」。
const LAST = 0.05423;
const OPEN24H = 0.05167;   // -> +4.95%
const SOD_UTC8 = 0.05512;  // -> -1.61%

console.log('[1] 默认基准是 today（与 OKX App 行情列表一致）');
{
  const c = defaultConfig();
  ok('defaultConfig 的 watch.changeBasis = today', c.watch.changeBasis === 'today', String(c.watch.changeBasis));
  ok('changeBasisOf(默认配置) = today', changeBasisOf(c) === 'today');
}

console.log('[2] 非法/缺失取值一律回落到 today（不允许算出与 App 不一致的数）');
{
  ok('缺失 -> today', changeBasisOf({}) === 'today');
  ok('空字符串 -> today', changeBasisOf({ watch: { changeBasis: '' } }) === 'today');
  ok('垃圾值 -> today', changeBasisOf({ watch: { changeBasis: 'yesterday' } }) === 'today');
  ok('大写 24H -> 24h', changeBasisOf({ watch: { changeBasis: ' 24H ' } }) === '24h');
  ok('CHANGE_BASES 只含 today/24h', CHANGE_BASES.join() === 'today,24h');
}

console.log('[3] today 用 sodUtc8，24h 用 open24h（同一快照符号可以相反）');
{
  const t = changePct(LAST, OPEN24H, 'today', SOD_UTC8);
  const h = changePct(LAST, OPEN24H, '24h', SOD_UTC8);
  ok('today = -1.61%（今日跌）', t === -1.61, String(t));
  ok('24h = +4.95%（24h 涨）', h === 4.95, String(h));
  ok('两种口径符号相反（正是用户报告的现象）', t < 0 && h > 0);
  ok('today 不读 open24h 的符号', Math.sign(t) !== Math.sign(h));
}

console.log('[4] 缺 sodUtc8 时 today 退回 open24h（不整行变 —）');
{
  const v = changePct(LAST, OPEN24H, 'today', null);
  ok('sodUtc8 缺失 -> 退回 24h 值 +4.95%', v === 4.95, String(v));
  ok('sodUtc8 = 0 也退回', changePct(LAST, OPEN24H, 'today', 0) === 4.95);
}

console.log('[5] 脏数据返回 null（界面显示 —，绝不显示错误的 0%）');
{
  ok('last 非数字 -> null', changePct('abc', OPEN24H) === null);
  ok('基准为 0 -> null', changePct(LAST, 0, '24h') === null);
  ok('last 缺失 -> null', changePct(null, OPEN24H) === null);
  ok('字符串数字仍可算', changePct('0.05423', '0.05167', '24h') === 4.95);
}

console.log('[6] 保留 2 位小数');
{
  const v = changePct(100, 97, '24h');
  ok('(100-97)/97 = 3.09%', v === 3.09, String(v));
  ok('结果最多 2 位小数', Number.isInteger(v * 100));
}

console.log(`\n${pass} passed / ${fail} failed`);
process.exit(fail ? 1 : 0);
