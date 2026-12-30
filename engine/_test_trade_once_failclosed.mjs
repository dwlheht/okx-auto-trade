// engine/_test_trade_once_failclosed.mjs
// 2026-12-31 模拟盘重复开仓事故回归：tradeOnce 一手查询失败时必须 fail-closed
// 本轮零动作（不下单、不平仓、不写台账），绝不把失败当作空仓放行。
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerHooks } from 'node:module';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const root = pathToFileURL(join(process.cwd(), 'engine') + '/').href;
const dir = mkdtempSync(join(tmpdir(), 'trade-once-failclosed-'));
const INST = 'BTC-USDT-SWAP';
const ledgerPath = join(dir, 'program_positions-test.json');
const eventsPath = join(dir, 'events-test.jsonl');
const cooldownPath = join(dir, 'order-cooldown-test.json');

// 用模块钩子把 trader.js 的 scanDetailed / account.positions / trade.fills|place|close
// 替换成可控只读替身；替身除这些入口外全部透传真实实现，不碰真实交易所与工程台账。
const stubDir = join(dir, 'stubs');
const { mkdirSync } = await import('node:fs');
mkdirSync(stubDir, { recursive: true });
writeFileSync(join(stubDir, 'strategy.mjs'),
  `import * as real from '${root}strategy.js';\nexport * from '${root}strategy.js';\n` +
  `export function scanDetailed(...a) { return globalThis.__OKX_TEST_SCAN__(real, ...a); }\n`, 'utf8');
writeFileSync(join(stubDir, 'okx.mjs'),
  `import * as real from '${root}okx.js';\nexport * from '${root}okx.js';\n` +
  `export const account = { ...real.account, positions: (...a) => globalThis.__OKX_TEST_POSITIONS__(real, ...a) };\n` +
  `export const trade = { ...real.trade,\n` +
  `  fills: (...a) => globalThis.__OKX_TEST_FILLS__(real, ...a),\n` +
  `  place: (...a) => globalThis.__OKX_TEST_PLACE__(real, ...a),\n` +
  `  close: (...a) => globalThis.__OKX_TEST_CLOSE__(real, ...a) };\n`, 'utf8');
const stubUrls = new Map([
  [`${root}strategy.js`, pathToFileURL(join(stubDir, 'strategy.mjs')).href],
  [`${root}okx.js`, pathToFileURL(join(stubDir, 'okx.mjs')).href],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const mapped = stubUrls.get(new URL(specifier, context.parentURL || root).href);
    if (mapped && context.parentURL === `${root}trader.js`) return { url: mapped, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { tradeOnce } = await import(`${root}trader.js`);
const { defaultConfig } = await import(`${root}config.js`);
const cfg = defaultConfig();
cfg.mode = 'demo';
cfg.profile = 'demo';
cfg.account = { uid: '545723105948661575', verifiedAt: '2026-11-26T01:30:23.816Z', perm: 'read_only,trade', label: '模拟盘' };
cfg.scope = { allowedInstTypes: ['SWAP'], sectors: { '自选永续合约': [{ instId: INST, instType: 'SWAP' }] } };
cfg.watch = { ...(cfg.watch || {}), symbols: [{ instId: INST, instType: 'SWAP' }], alertRules: [] };
cfg.risk = { ...(cfg.risk || {}), maxOrderSize: '', maxTotalPosition: '' };
cfg.engine.enabled = true;
cfg.engine.dryRun = false;
cfg.engine.budgetUsd = 100;
cfg.engine.programLedger = ledgerPath;
cfg.engine.logPath = eventsPath;
cfg.engine.cooldownPath = cooldownPath;
cfg.engine.orderGuard = { ...(cfg.engine.orderGuard || {}), cooldownMs: 0 };
cfg.strategy.strategyId = 'dual-ma-cross';
cfg.strategy.tier = 'balanced';
const ledgerSeed = [{ instId: INST, instType: 'SWAP', posSide: 'short', sz: 0.31, margin: 12, notional: 14800, tdMode: 'isolated', ts: new Date().toISOString(), source: 'program' }];
writeFileSync(ledgerPath, JSON.stringify({ entries: ledgerSeed }, null, 2), 'utf8');

let placeCalls = 0, closeCalls = 0;
function resetStubs() {
  placeCalls = 0; closeCalls = 0;
  globalThis.__OKX_TEST_SCAN__ = () => ({
    signals: [{
      instId: INST, instType: 'SWAP', posSide: 'short', side: 'sell',
      strategyId: 'dual-ma-cross', tier: 'balanced', confidence: 0.9,
      refPrice: 47800, sz: 0.31, margin: 12, notional: 14800,
      leverage: 10, tdMode: 'isolated', openSide: 'sell', closeSide: 'buy',
      slTriggerPx: 49234, tpTriggerPx: 43976, reason: '测试合成信号',
    }],
    skips: [], scanned: 1,
  });
  globalThis.__OKX_TEST_POSITIONS__ = () => ({ ok: true, data: [] });
  globalThis.__OKX_TEST_FILLS__ = () => ({ ok: true, data: [] });
  globalThis.__OKX_TEST_PLACE__ = () => { placeCalls++; return { ok: false, error: 'PROBE_BLOCKED' }; };
  globalThis.__OKX_TEST_CLOSE__ = () => { closeCalls++; return { ok: false, error: 'PROBE_BLOCKED' }; };
}
function events() {
  return existsSync(eventsPath)
    ? readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function ledgerEntries() {
  return JSON.parse(readFileSync(ledgerPath, 'utf8')).entries;
}
function ledgerIntact() {
  return JSON.stringify(ledgerEntries()) === JSON.stringify(ledgerSeed);
}

resetStubs();
try {
  console.log('[1] account.positions 失败（模拟 12-30 auth_error）→ fail-closed');
  globalThis.__OKX_TEST_POSITIONS__ = () => ({ ok: false, error: 'auth_error where trader:equity category unknown' });
  const s1 = tradeOnce(cfg);
  ok('summary.positionsQueryFailed=true', s1.positionsQueryFailed === true, JSON.stringify(s1));
  ok('零下单', s1.placed === 0 && placeCalls === 0);
  ok('零平仓', closeCalls === 0);
  ok('台账未被改写', ledgerIntact());
  ok('落盘 positions_query_failed', events().some((e) => e.type === 'positions_query_failed'));

  console.log('[2] trade.fills 失败 → fail-closed');
  resetStubs();
  globalThis.__OKX_TEST_FILLS__ = () => ({ ok: false, error: 'fills_timeout' });
  const s2 = tradeOnce(cfg);
  ok('summary.fillsQueryFailed=true', s2.fillsQueryFailed === true, JSON.stringify(s2));
  ok('零下单', s2.placed === 0 && placeCalls === 0);
  ok('台账未被改写', ledgerIntact());
  ok('落盘 fills_query_failed', events().some((e) => e.type === 'fills_query_failed'));

  console.log('[3] 12-30 事故复现：台账被误删 + 持仓快照滞后，仅有 0.48 程序开仓成交');
  resetStubs();
  writeFileSync(ledgerPath, JSON.stringify({ entries: [] }, null, 2), 'utf8');
  const openedAt = 1798603588198;
  globalThis.__OKX_TEST_FILLS__ = () => ({ ok: true, data: [
    { instId: INST, posSide: 'short', side: 'sell', fillSz: '0.48', fillTime: String(openedAt), clOrdId: 'okxamy9m4y0h000', tradeId: '1' },
  ] });
  const s3 = tradeOnce(cfg);
  ok('ledgerRecovered=1（不再误判幽灵敞口）', s3.ledgerRecovered === 1, JSON.stringify(s3));
  ok('零下单', s3.placed === 0 && placeCalls === 0);
  const entries = ledgerEntries();
  ok('台账补记漏记的 0.48 敞口', entries.some((e) => Math.abs(Number(e.sz) - 0.48) < 1e-6));
  ok('补记条目带 openedAtMs 与 clOrdId',
    entries.some((e) => e.recovered && e.openedAtMs === openedAt && String(e.clOrdId || '').startsWith('recovered:')));
  ok('落盘 ledger_gap_unverified', events().some((e) => e.type === 'ledger_gap_unverified'));

  console.log('[4] 补记后下一轮：持仓快照仍滞后，台账不得被 reconcile 重新删掉（终止补记/删除循环）');
  resetStubs();
  const s4 = tradeOnce(cfg);
  ok('skippedExisting=1（补记仓保留，同向信号被拒）', s4.skippedExisting === 1, JSON.stringify(s4));
  ok('零下单', s4.placed === 0 && placeCalls === 0);
  ok('补记的 0.48 未被 reconcile 反复删除（终止补记/删除循环）',
    ledgerEntries().some((e) => e.recovered && Math.abs(Number(e.sz) - 0.48) < 1e-6), JSON.stringify(ledgerEntries()));
  ok('落盘 position_skip', events().some((e) => e.type === 'position_skip' && e.source === 'ledger'));
} finally {
  resetStubs();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
