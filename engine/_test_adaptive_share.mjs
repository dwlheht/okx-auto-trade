// engine/_test_adaptive_share.mjs
// 离线单测：跨盘共享自适应决策（engine/adaptive-share.js）。
// 只用临时目录，不连网、不碰真实 data/、不下单。
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SHARE_PATH, SHARE_STALE_MS, shareRole,
  readSharedDecisions, writeSharedDecisions, forcedDecisionOf, forcedStrategyOf,
} from './adaptive-share.js';

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '→', e.message); }
};

const dir = mkdtempSync(join(tmpdir(), 'okx-share-'));
const path = join(dir, 'adaptive-decisions.json');
const cfg = (profile) => ({
  profile,
  strategy: { adaptiveShared: true, adaptiveSharedPath: path },
});

console.log('\n[C1] 角色判定 shareRole');
t('live → writer', () => assert.equal(shareRole({ profile: 'live' }), 'writer'));
t('demo → reader', () => assert.equal(shareRole({ profile: 'demo' }), 'reader'));
t('无 profile → off', () => assert.equal(shareRole({}), 'off'));
t('测试 profile → off', () => assert.equal(shareRole({ profile: 'test' }), 'off'));

console.log('\n[C2] 读写往返');
t('文件不存在 → ok=false（fail-safe）', () => {
  const r = readSharedDecisions(cfg('demo'));
  assert.equal(r.ok, false);
  assert.ok(/不存在/.test(r.reason));
});
t('writer 写入后 reader 读回，决策一致', () => {
  const decisions = {
    'BTC-USDT-SWAP': { chosenId: 'donchian-breakout', regime: 'trending', adx: 34.2, at: Date.now() },
    'ETH-USDT-SWAP': { chosenId: 'multi-factor-trend', regime: 'mixed', adx: 21, at: Date.now() },
  };
  const wr = writeSharedDecisions(cfg('live'), decisions);
  assert.equal(wr.ok, true);
  assert.equal(existsSync(path), true);
  const r = readSharedDecisions(cfg('demo'));
  assert.equal(r.ok, true);
  assert.equal(r.writer, 'live');
  assert.deepEqual(r.decisions['BTC-USDT-SWAP'].chosenId, 'donchian-breakout');
  assert.deepEqual(r.decisions['ETH-USDT-SWAP'].regime, 'mixed');
});
t('原子写：临时文件不残留', () => {
  assert.equal(existsSync(path + '.tmp'), false);
});

console.log('\n[C3] 过期与来源校验');
t('决策过期（>STALE_MS）→ ok=false', () => {
  const old = Date.now() - SHARE_STALE_MS - 5000;
  const payload = { updatedAt: new Date(old).toISOString(), writer: 'live', decisions: {} };
  writeFileSync(path, JSON.stringify(payload), 'utf8');
  const r = readSharedDecisions(cfg('demo'));
  assert.equal(r.ok, false);
  assert.ok(/过期/.test(r.reason));
});
t('来源非 live → ok=false', () => {
  const payload = { updatedAt: new Date().toISOString(), writer: 'demo', decisions: {} };
  writeFileSync(path, JSON.stringify(payload), 'utf8');
  const r = readSharedDecisions(cfg('demo'));
  assert.equal(r.ok, false);
  assert.ok(/非 live/.test(r.reason));
});
t('updatedAt 无效 → ok=false', () => {
  writeFileSync(path, JSON.stringify({ updatedAt: 'bad', writer: 'live', decisions: {} }), 'utf8');
  assert.equal(readSharedDecisions(cfg('demo')).ok, false);
});

console.log('\n[C4] 强制决策提取');
t('正常读取 → forcedDecisionOf 返回完整决策', () => {
  const now = Date.now();
  writeSharedDecisions(cfg('live'), {
    'BTC-USDT-SWAP': { chosenId: 'donchian-breakout', regime: 'trending', adx: 34, at: now },
  }, now);
  const r = readSharedDecisions(cfg('demo'), now);
  const d = forcedDecisionOf(r, 'BTC-USDT-SWAP');
  assert.deepEqual(d, { chosenId: 'donchian-breakout', regime: 'trending', adx: 34 });
  assert.equal(forcedStrategyOf(r, 'BTC-USDT-SWAP'), 'donchian-breakout');
});
t('读失败 → forcedDecisionOf / forcedStrategyOf 均 null（回退自算）', () => {
  assert.equal(forcedDecisionOf({ ok: false }, 'BTC-USDT-SWAP'), null);
  assert.equal(forcedStrategyOf({ ok: false }, 'BTC-USDT-SWAP'), null);
});
t('缺失标的 → null', () => {
  const r = readSharedDecisions(cfg('demo'), Date.now());
  assert.equal(forcedDecisionOf(r, 'NOT-EXIST'), null);
});

console.log('\n[C5] 缺省常量与路径覆盖');
t('SHARE_PATH 指向 data/shared 下', () => assert.ok(SHARE_PATH.includes('data/shared/')));
t('SHARE_STALE_MS 为正数', () => assert.ok(SHARE_STALE_MS > 0));

// 清理临时目录
rmSync(dir, { recursive: true, force: true });

console.log(`\n结果: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
