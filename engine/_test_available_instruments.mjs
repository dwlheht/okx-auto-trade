// engine/_test_available_instruments.mjs — 回归：手动添加期货的实时候选
// 2026-12-01 事故：placeholder 写死过期合约 BTC-USD-261127，用户照抄被
// assertInstrumentExists 拒绝，误以为"添加期货不生效"。修复：提供当前环境
// 真实 live 标的候选。本测试用 mock market.instruments 验证候选过滤逻辑。
import { strict as assert } from 'node:assert/strict';

// 复刻 availableInstruments 的纯过滤逻辑（ui/server.js 与此处同源规则）
function filterLiveInstruments(data) {
  const rows = Array.isArray(data) ? data : [];
  const flat = rows.length && rows[0]?.data ? rows[0].data : rows;
  return flat
    .filter((x) => x && x.instId && String(x.state || '').toLowerCase() === 'live')
    .map((x) => ({ instId: x.instId, ctType: x.ctType || '', ctValCcy: x.ctValCcy || '' }));
}

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}

console.log('[1] 过滤掉非 live 状态的期货');
t('只保留 live，排除 expired/pause', () => {
  const data = [
    { instId: 'BTC-USD-261225', state: 'live', ctType: 'inverse' },
    { instId: 'BTC-USD-250101', state: 'expired', ctType: 'inverse' },
    { instId: 'ETH-USD-261225', state: 'pause', ctType: 'inverse' },
  ];
  const out = filterLiveInstruments(data);
  assert.equal(out.length, 1);
  assert.equal(out[0].instId, 'BTC-USD-261225');
});

console.log('[2] 兼容 data[0].data 嵌套结构');
t('嵌套结构正确展开', () => {
  const data = [{ data: [
    { instId: 'SOL-USD-261225', state: 'live' },
    { instId: 'SOL-USD-270129', state: 'live' },
  ] }];
  const out = filterLiveInstruments(data);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(x => x.instId), ['SOL-USD-261225', 'SOL-USD-270129']);
});

console.log('[3] 容错：空/异常输入不抛');
t('空数组返回空', () => assert.deepEqual(filterLiveInstruments([]), []));
t('非数组返回空', () => assert.deepEqual(filterLiveInstruments(null), []));
t('脏数据跳过', () => {
  const out = filterLiveInstruments([{ state: 'live' }, { instId: 'X', state: 'live' }, null]);
  assert.equal(out.length, 1);
  assert.equal(out[0].instId, 'X');
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
