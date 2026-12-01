// engine/_test_reload.mjs
// 常驻循环热更新：reloadLoopConfig 从运行副本重读配置，并把「锁定的状态文件路径」
// 覆盖回原值 —— 参数即时生效，但台账/日志落点绝不漂移（漂移会让熔断状态/程序台账丢失）。
// 只用本地临时文件，不联网、不下单。
import { reloadLoopConfig } from './config.js';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const dir = mkdtempSync(join(tmpdir(), 'okx-reload-'));
const file = join(dir, 'run.json');
const base = {
  engine: { programLedger: './data/program_positions-LIVE.json', logPath: './data/events-LIVE.jsonl' },
  watch: { intervalMs: 15000 },
  risk: { maxOrdersPerMinute: 5 },
};
writeFileSync(file, JSON.stringify(base), 'utf8');

console.log('[1] 无锁：重读后用新值');
{
  writeFileSync(file, JSON.stringify({
    engine: { programLedger: './other.json', logPath: './other.jsonl' },
    watch: { intervalMs: 3000 },
    risk: { maxOrdersPerMinute: 9 },
  }), 'utf8');
  const c = reloadLoopConfig(file);
  ok('返回新配置对象', c != null);
  ok('intervalMs 读到新值 3000', c?.watch?.intervalMs === 3000, c?.watch?.intervalMs);
  ok('maxOrdersPerMinute 读到新值 9', c?.risk?.maxOrdersPerMinute === 9, c?.risk?.maxOrdersPerMinute);
  ok('无锁时台账路径照用新值', c?.engine?.programLedger === './other.json');
}

console.log('[2] 有锁：路径强制回写锁定值，参数仍用新值');
{
  const c = reloadLoopConfig(file, {
    programLedger: './data/program_positions-LIVE.json',
    logPath: './data/events-LIVE.jsonl',
  });
  ok('台账路径锁定不被配置改动覆盖', c?.engine?.programLedger === './data/program_positions-LIVE.json', c?.engine?.programLedger);
  ok('日志路径锁定不被配置改动覆盖', c?.engine?.logPath === './data/events-LIVE.jsonl', c?.engine?.logPath);
  ok('参数仍取新值 intervalMs=3000', c?.watch?.intervalMs === 3000, c?.watch?.intervalMs);
}

console.log('[3] 只锁其中一项');
{
  writeFileSync(file, JSON.stringify({
    engine: { programLedger: './NEW-ledger.json', logPath: './NEW-events.jsonl' },
  }), 'utf8');
  const c = reloadLoopConfig(file, { logPath: './LOCKED-events.jsonl' });
  ok('锁定的 logPath 回写', c?.engine?.logPath === './LOCKED-events.jsonl', c?.engine?.logPath);
  ok('未锁的 programLedger 用新值', c?.engine?.programLedger === './NEW-ledger.json', c?.engine?.programLedger);
  const c2 = reloadLoopConfig(file, { programLedger: './LOCKED-ledger.json' });
  ok('锁定的 programLedger 回写', c2?.engine?.programLedger === './LOCKED-ledger.json', c2?.engine?.programLedger);
  ok('未锁的 logPath 用新值', c2?.engine?.logPath === './NEW-events.jsonl', c2?.engine?.logPath);
}

console.log('[4] 空 engine：有锁时能补建 engine 段');
{
  writeFileSync(file, JSON.stringify({ watch: { intervalMs: 8000 } }), 'utf8');
  const c = reloadLoopConfig(file, { programLedger: './LOCK-ledger.json' });
  ok('engine 段被补建', c?.engine != null);
  ok('锁定路径写入补建的 engine', c?.engine?.programLedger === './LOCK-ledger.json', c?.engine?.programLedger);
}

console.log('[5] 读取失败：返回 null（调用方 fail-safe）');
{
  writeFileSync(file, '{ this is not valid json', 'utf8');
  const c = reloadLoopConfig(file, { programLedger: './LOCK-ledger.json' });
  ok('坏 JSON 返回 null', c === null);
  const c2 = reloadLoopConfig(join(dir, 'not-exist.json'));
  // 文件不存在时 loadConfig 用默认配置，不算失败 —— 只验证不抛异常
  ok('不存在文件不抛异常（用默认值）', c2 != null);
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
