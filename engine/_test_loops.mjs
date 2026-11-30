// 循环状态与启动对账的离线测试。
// 这套逻辑一旦错了，就会出现「界面显示未运行、实盘在悄悄下单」——
// 所以这里覆盖：pid 存活判断、坏状态文件、恢复哪些、杀掉哪些孤儿。
import assert from 'node:assert/strict';
import {
  pidAlive, parseLoopState, reconcileDecision, orphanTradePids,
} from './loops.js';

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
}


//[10] desired（用户勾选意图）必须与 pid 分开保存 —— 面板重启会带走子进程(pid 失效)，
// 但「勾选过」的意图要留着，否则重启后勾选框自己消失（用户反复报的 bug）。
t('desired:true 且无 pid 的记录保留', () => {
  const r = parseLoopState('{"trade:live":{"pid":null,"desired":true}}');
  assert.ok(r['trade:live'], '记录必须保留');
  assert.equal(r['trade:live'].desired, true, '勾选意图要保留');
  assert.equal(r['trade:live'].pid, null, '没有 pid 也要保留记录');
});
t('desired:false 且无 pid 的记录丢弃（=不恢复）', () => {
  const off = parseLoopState('{"trade:demo":{"pid":null,"desired":false}}');
  assert.equal(off['trade:demo'], undefined, '取消勾选的记录不保留、不恢复');
});
t('既无 pid 也无 desired 的记录不保留', () => {
  const r = parseLoopState('{"trade:live":{"pid":0}}');
  assert.equal(r['trade:live'], undefined);
});
t('有 pid 时照常保留并带 desired', () => {
  const r = parseLoopState('{"trade:live":{"pid":1,"desired":true}}');
  assert.equal(r['trade:live'].pid, 1);
  assert.equal(r['trade:live'].desired, true);
});
t('缺 desired 字段时按 false 处理', () => {
  const r = parseLoopState('{"trade:live":{"pid":1}}');
  assert.equal(r['trade:live'].desired, false);
});

console.log('[1] pidAlive');
t('自身 pid 算活', () => assert.equal(pidAlive(process.pid), true));
t('明显的死 pid 算死', () => assert.equal(pidAlive(999999999), false));
t('0 / 负数 / 非数字算死', () => {
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive('abc'), false);
  assert.equal(pidAlive(null), false);
});
t('EPERM 视为存活（进程在、只是不归我们管）', () => {
  const kill = () => { const e = new Error('nope'); e.code = 'EPERM'; throw e; };
  assert.equal(pidAlive(123, kill), true);
});
t('ESRCH 视为死亡', () => {
  const kill = () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; };
  assert.equal(pidAlive(123, kill), false);
});

console.log('[2] parseLoopState 容错');
t('空文本 → {}', () => assert.deepEqual(parseLoopState(''), {}));
t('坏 JSON → {}', () => assert.deepEqual(parseLoopState('{oops'), {}));
t('BOM 前缀可解析', () => {
  const r = parseLoopState('\uFEFF{"trade:live":{"pid":42}}');
  assert.equal(r['trade:live'].pid, 42);
});
t('数组/字符串不算对象', () => {
  assert.deepEqual(parseLoopState('[1,2]'), {});
  assert.deepEqual(parseLoopState('"x"'), {});
});
t('未知槽位被丢弃', () => {
  const r = parseLoopState('{"trade:x":{"pid":1},"trade:demo":{"pid":2}}');
  assert.equal(r['trade:x'], undefined);
  assert.equal(r['trade:demo'].pid, 2);
});
t('pid 非法被丢弃', () => {
  assert.deepEqual(parseLoopState('{"trade:live":{"pid":"abc"}}'), {});
  assert.deepEqual(parseLoopState('{"trade:live":{"pid":0}}'), {});
});
t('缺字段补空串', () => {
  const r = parseLoopState('{"watch":{"pid":7}}');
  assert.equal(r.watch.pid, 7);
  assert.equal(r.watch.startedAt, '');
  assert.equal(r.watch.cfgFile, '');
});

console.log('[3] reconcileDecision 启动对账');
t('活着的保留、死了的丢弃', () => {
  const state = { 'trade:live': { pid: 11 }, 'trade:demo': { pid: 22 }, watch: { pid: 33 } };
  const alive = (p) => p === 11 || p === 33;
  const r = reconcileDecision(state, alive);
  assert.deepEqual(Object.keys(r.keep).sort(), ['trade:live', 'watch']);
  assert.deepEqual(r.dropped, ['trade:demo']);
});
t('全死 → keep 空、dropped 全列', () => {
  const r = reconcileDecision({ 'trade:live': { pid: 1 }, watch: { pid: 2 } }, () => false);
  assert.deepEqual(r.keep, {});
  assert.deepEqual(r.dropped.sort(), ['trade:live', 'watch']);
});
t('空状态不炸', () => {
  assert.deepEqual(reconcileDecision({}, () => true), { keep: {}, dropped: [] });
  assert.deepEqual(reconcileDecision(null, () => true), { keep: {}, dropped: [] });
});

console.log('[4] orphanTradePids 孤儿识别');
t('未登记的进程被揪出来', () => {
  const state = { 'trade:live': { pid: 100 }, watch: { pid: 200 } };
  assert.deepEqual(orphanTradePids([100, 300, 400], state), [300, 400]);
});
t('登记过的不会被误杀', () => {
  assert.deepEqual(orphanTradePids([100], { 'trade:live': { pid: 100 } }), []);
});
t('空输入返回空数组', () => {
  assert.deepEqual(orphanTradePids([], {}), []);
  assert.deepEqual(orphanTradePids(null, null), []);
});

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
