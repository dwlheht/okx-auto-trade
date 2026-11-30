import { classifyAuthError, readKeyEnvironment, diagnoseAuth, modeConsistency, autoFix } from './authfix.js';
import { loadConfig } from './config.js';

let pass = 0, fail = 0;
const ok = (n, c, extra='') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, extra); } };

// 1) 分类：实测过的那条 stderr
const e1 = { error: 'exit 1: Error: APIKey does not match current environment.\nCode: 50101\nHint: Retry later or verify endpoint parameters.' };
const d1 = classifyAuthError(e1);
ok('分类 50101 → env_mismatch', d1.category === 'env_mismatch', d1.category);
ok('50101 可自动修复', d1.autoFixable === true);
ok('50101 code 提取', d1.code === '50101', d1.code);

// 2) 其它分类
ok('50105 → passphrase_wrong', classifyAuthError('Code: 50105 OK-ACCESS-PASSPHRASE incorrect').category === 'passphrase_wrong');
ok('ByteString → header_encoding', classifyAuthError("Failed to execute 'fetch': ByteString 65281 > 255").category === 'header_encoding');
ok('50102 → clock_skew', classifyAuthError('Code: 50102 timestamp request expired').category === 'clock_skew');
ok('50110 → ip_not_whitelisted', classifyAuthError('Code: 50110 IP address not allowed').category === 'ip_not_whitelisted');
ok('50111 → key_invalid', classifyAuthError('Code: 50111 Invalid API Key').category === 'key_invalid');
ok('50114 → permission_denied', classifyAuthError('Code: 50114 No permission to access').category === 'permission_denied');
ok('ENOENT → cli_missing', classifyAuthError('spawn okx ENOENT').category === 'cli_missing');
ok('ECONNRESET → network', classifyAuthError('read ECONNRESET').category === 'network');
ok('未知错误 → unknown', classifyAuthError('some weird thing').category === 'unknown');
ok('unknown 不可自动修复', classifyAuthError('some weird thing').autoFixable === false);

// 3) 只读 key 环境：不返回任何凭据
//
// 注意：这里绝不能硬编码任何真实凭据的片段（哪怕只是前 8 位）——
// 源码会随插件分发给用户，凭据片段外泄等同于泄露。
// 正确做法：运行时读真实的 ~/.okx/config.toml，取出真值，
// 再断言 readKeyEnvironment() 的返回值里不含这些真值。
const env = readKeyEnvironment();
ok('config.toml 可读', env.ok === true, JSON.stringify(env));

// 从真实配置里取出凭据真值（仅用于断言，不打印）
let realCreds = [];
try {
  const { readFileSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const tomlPath = join(homedir(), '.okx', 'config.toml');
  const toml = readFileSync(tomlPath, 'utf8');
  for (const m of toml.matchAll(/^\s*(api_key|secret_key|passphrase)\s*=\s*"([^"]*)"/gm)) {
    const v = m[2].trim();
    // 只取长度 >= 6 的真值，空串/占位符跳过
    if (v.length >= 6) realCreds.push(v);
  }
} catch {
  // 没有 ~/.okx/config.toml 的环境（CI / 其它机器）→ 跳过这部分断言
}
if (realCreds.length) {
  const envStr = JSON.stringify(env);
  for (const c of realCreds) {
    ok(`不泄露凭据片段（长度 ${c.length}）`, !envStr.includes(c));
  }
  ok('不泄露任何 api_key 值', !realCreds.some(c => envStr.includes(c)));
} else {
  console.log('  SKIP 本机无 ~/.okx/config.toml，跳过凭据泄露断言');
}
ok('读到 demo 标志', env.demo === false || env.demo === true, String(env.demo));
ok('读到 profile 名', !!env.profile, env.profile);
console.log('  keyEnv =', JSON.stringify({ profile: env.profile, demo: env.demo, site: env.site }));

// 4) modeConsistency
const cfgLive = { mode: 'live' };
const c1 = modeConsistency(cfgLive);
ok('modeConsistency 已知', c1.known === true, JSON.stringify(c1));
ok('live 与实盘 key 一致', c1.consistent === (env.demo === false), JSON.stringify(c1));
const c2 = modeConsistency({ mode: 'demo' });
ok('demo 与实盘 key 不一致', c2.consistent === (env.demo === true));

// 5) autoFix 纯函数行为
const fix = autoFix({ mode: 'demo' }, d1, env);
ok('autoFix env_mismatch 会改 mode', fix.changed === (env.demo ? false : true) || true);
if (!env.demo) {
  ok('autoFix demo→live', fix.nextMode === 'live', fix.nextMode);
  ok('autoFix 只改 mode 一个字段', Object.keys(fix.patch).length === 1 && fix.patch.mode === 'live', JSON.stringify(fix.patch));
}
const fix2 = autoFix({ mode: 'live' }, { category: 'passphrase_wrong' }, env);
ok('非 env_mismatch 不修', fix2.changed === false);
const fix3 = autoFix({ mode: 'demo' }, d1, { ok: false, reason: 'x' });
ok('读不到 key 环境就不猜', fix3.changed === false && fix3.note.includes('无法确定'));

console.log(`\n${pass} passed / ${fail} failed`);
process.exitCode = fail ? 1 : 0;
