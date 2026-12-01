// engine/_test_trade_once_safety.mjs — 回归：tradeOnce 不因安全内核初始化顺序崩溃（TDZ）
// 2.8.0 曾把 const sf 定义晚于使用点，导致真实循环 ReferenceError → 熔断停摆。
// 本测试构造「有交易目标但无有效预算」的隔离配置，tradeOnce 会走到一致性校验
// （sf 使用点）后因预算闸早返回，全程不下单、不写真实台账、不碰交易所。
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tradeOnce } from './trader.js';
import { defaultConfig } from './config.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const dir = mkdtempSync(join(tmpdir(), 'trade-once-safety-'));
const cfg = defaultConfig();
// 一个 SWAP 交易目标 + 无预算：足以走到一致性校验，但预算闸会拒单（零下单）。
cfg.scope = { sectors: { '测试板块': ['BTC-USDT-SWAP'] }, instruments: { '测试板块': ['BTC-USDT-SWAP'] } };
cfg.engine.budgetUsd = '[待补充:程序可支配总金额（USDT）]';
cfg.engine.programLedger = join(dir, 'program_positions-test.json');
cfg.engine.logPath = join(dir, 'events-test.jsonl');
cfg.engine.orderGuard = { ...(cfg.engine.orderGuard || {}), cooldownMs: 180000 };
cfg.strategy.strategyId = 'dual-ma-cross';
cfg.strategy.tier = 'balanced';

console.log('[1] tradeOnce 走到一致性校验不抛 TDZ / ReferenceError');
let threw = null, summary = null;
try { summary = tradeOnce(cfg); } catch (e) { threw = e; }
ok('tradeOnce 不抛异常', threw === null, threw ? String(threw.stack || threw) : '');
ok('返回 summary 对象', summary && typeof summary === 'object', JSON.stringify(summary));
ok('零下单（预算闸拒单）', summary && summary.placed === 0, JSON.stringify(summary));
if (threw && /sf is not defined|before initialization|Cannot access/.test(String(threw.message))) {
  console.log('    ↑ 这是 2.8.0 的 TDZ bug 回归，必须修复');
}

console.log('[2] 熔断标记存在时 tradeOnce 早返回、零下单');
// 手动写一个熔断标记，验证 safetyTrip 分支（何时 summary 定义顺序正确）。
writeFileSync(join(dir, 'safety-trip-test.json'), JSON.stringify({
  ts: new Date().toISOString(), reason: '测试熔断', kind: 'critical',
}), 'utf8');
let threw2 = null, summary2 = null;
try { summary2 = tradeOnce(cfg); } catch (e) { threw2 = e; }
ok('熔断分支不抛异常', threw2 === null, threw2 ? String(threw2.stack || threw2) : '');
ok('熔断标记 → safetyTripped', summary2 && summary2.safetyTripped === true, JSON.stringify(summary2));
ok('熔断标记 → 零下单', summary2 && summary2.placed === 0, JSON.stringify(summary2));

rmSync(dir, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
if (fail) process.exitCode = 1;
