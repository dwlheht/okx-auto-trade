// engine/_test_profiles.mjs
// 实盘/模拟盘两份配置（profile）的行为约定：
//   1) 两份各自独立，互不覆盖；
//   2) profile 的 mode/dryRun 语义是硬约束（live ⇒ dryRun=false，demo ⇒ dryRun=true）；
//   3) 凭据永远不许进 profiles 文件；
//   4) 写 profiles 是原子的（不留半截文件）。
// 纯离线：只读写临时目录，不联网、不碰真实配置。
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PROFILE_IDS, PROFILE_LABELS, findSecretKeys, normalizeProfileConfig,
  splitIntoProfiles, readProfiles, writeProfiles, activeProfileId, setProfileBudgetValue,
} from './profiles.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

const tmp = mkdtempSync(join(tmpdir(), 'okx-profiles-'));
const PF = join(tmp, 'config.profiles.json');

console.log('[1] profile id / 标签');
{
  ok('PROFILE_IDS = live,demo', JSON.stringify(PROFILE_IDS) === '["live","demo"]', JSON.stringify(PROFILE_IDS));
  ok('标签齐全', PROFILE_LABELS.live === '实盘' && PROFILE_LABELS.demo === '模拟盘');
}

console.log('[2] mode 是硬约束；dryRun 由用户自由选');
{
  const l = normalizeProfileConfig('live', { mode: 'demo', engine: { dryRun: true } });
  ok('live 强制 mode=live', l.mode === 'live', l.mode);
  ok('live 强制 enabled=true', l.engine.enabled === true);
  ok('live 不改 dryRun（尊重用户的演练选择）', l.engine.dryRun === true, String(l.engine.dryRun));

  const d = normalizeProfileConfig('demo', { mode: 'live', engine: { dryRun: false } });
  ok('demo 强制 mode=demo', d.mode === 'demo', d.mode);
  ok('demo 保留 dryRun=false（模拟盘真实下单到沙盒，才能跑出数据）', d.engine.dryRun === false, String(d.engine.dryRun));

  const x = normalizeProfileConfig('garbage', {});
  ok('未知 id 归为 demo（绝不当成实盘）', x.mode === 'demo', x.mode);
  ok('未知 id 的 dryRun 默认 true（更安全）', x.engine.dryRun === true);
  ok('不改动其它字段', normalizeProfileConfig('live', { risk: { stopLossPct: 3 } }).risk.stopLossPct === 3);
  ok('不丢原 engine 字段', normalizeProfileConfig('demo', { engine: { budgetUsd: 100 } }).engine.budgetUsd === 100);
  ok('dryRun 只认布尔：truthy 字符串归 false（只演练）', normalizeProfileConfig('demo', { engine: { dryRun: 'yes' } }).engine.dryRun === false);
  ok('live profile 绑 profile=live（读实盘密钥）', normalizeProfileConfig('live', {}).profile === 'live');
  ok('demo profile 绑 profile=demo（读沙盒密钥）', normalizeProfileConfig('demo', {}).profile === 'demo');
  ok('原 profile 字段被 id 覆盖（防错配）', normalizeProfileConfig('live', { profile: 'demo' }).profile === 'live');
}

console.log('[3] 从一份配置拆成两份');
{
  const cur = { mode: 'demo', engine: { dryRun: false, budgetUsd: 100 }, strategy: { strategyId: 'macd-momentum' } };
  const s = splitIntoProfiles(cur, 'demo');
  ok('拆出 live 与 demo 两份', !!s.live && !!s.demo);
  ok('demo 那份保留原值', s.demo.engine.budgetUsd === 100);
  ok('demo 那份 mode 正确', s.demo.mode === 'demo');
  ok('demo 那份 dryRun 保留 false（模拟盘真实下单）', s.demo.engine.dryRun === false);
  ok('live 那份 mode 正确', s.live.mode === 'live');
  ok('live 那份 dryRun 也保留（不擅自改用户的演练选择）', s.live.engine.dryRun === false);
  ok('两份独立（改一份不影响另一份）', (() => {
    const t = splitIntoProfiles(cur, 'demo');
    t.live.engine.budgetUsd = 999;
    return t.demo.engine.budgetUsd === 100;
  })());
}

console.log('[4] 读写往返');
{
  const p = { live: { mode: 'live', engine: { dryRun: false } }, demo: { mode: 'demo', engine: { dryRun: true } } };
  writeProfiles(PF, p);
  ok('文件已生成', existsSync(PF));
  const r = readProfiles(PF);
  ok('读回 live', r.live.mode === 'live');
  ok('读回 demo', r.demo.mode === 'demo');
  ok('读回内容一致', JSON.stringify(r) === JSON.stringify(p));
  ok('不留临时文件', !existsSync(`${PF}.tmp`));
  ok('写入的是合法 JSON', (() => { try { JSON.parse(readFileSync(PF, 'utf8')); return true; } catch { return false; } })());
}

console.log('[5] 坏文件 / 不存在 → null（不抛）');
{
  ok('不存在返回 null', readProfiles(join(tmp, 'nope.json')) === null);
  writeFileSync(join(tmp, 'bad.json'), '{不是 json', 'utf8');
  ok('坏 JSON 返回 null', readProfiles(join(tmp, 'bad.json')) === null);
  writeFileSync(join(tmp, 'arr.json'), '[1,2,3]', 'utf8');
  ok('数组返回 null', readProfiles(join(tmp, 'arr.json')) === null);
  writeFileSync(join(tmp, 'empty.json'), '{}', 'utf8');
  ok('空对象返回 null', readProfiles(join(tmp, 'empty.json')) === null);
  // BOM 也要能读（Windows 记事本/PowerShell 常见）
  writeFileSync(join(tmp, 'bom.json'), '\uFEFF{"live":{"mode":"live"}}', 'utf8');
  ok('带 BOM 也能读', (readProfiles(join(tmp, 'bom.json'))?.live?.mode) === 'live');
}

console.log('[6] 凭据不许进 profiles');
{
  ok('找到 apiKey', findSecretKeys({ a: { apiKey: 'x' } }).length === 1);
  ok('找到 secret_key', findSecretKeys({ secret_key: 'x' }).length === 1);
  ok('找到 passphrase', findSecretKeys({ ai: { passphrase: 'x' } }).length === 1);
  ok('普通字段不算', findSecretKeys({ strategyId: 'x', budget: 1 }).length === 0);
  ok('空字符串不算凭据（ai.apiKey 默认空）', findSecretKeys({ ai: { apiKey: '' } }).length === 0);
  ok('纯空白不算凭据', findSecretKeys({ ai: { apiKey: '   ' } }).length === 0);
  ok('ai.apiKey 有值也允许（AI 服务 key，非 OKX 凭据）', findSecretKeys({ ai: { apiKey: 'sk-xxx' } }).length === 0);
  ok('非 ai 路径的 apiKey 有值仍被拦', findSecretKeys({ other: { apiKey: 'sk-xxx' } }).length === 1);
  ok('顶层 apiKey 有值仍被拦', findSecretKeys({ apiKey: 'sk-xxx' }).length === 1);
  ok('live profile 内 ai.apiKey 允许写', (() => {
    try { writeProfiles(PF, { live: { ai: { apiKey: 'sk-xxx' } } }); return true; } catch { return false; }
  })());
  let threw = false;
  try { writeProfiles(PF, { live: { apiKey: 'leak' } }); } catch { threw = true; }
  ok('写含凭据的文件被拒', threw);
  ok('写含空 apiKey 的文件不报错', (() => {
    try { writeProfiles(PF, { live: { ai: { apiKey: '' } } }); return true; } catch { return false; }
  })());
}

console.log('[7] 当前生效的是哪个 profile');
{
  ok('mode=live → live', activeProfileId({ mode: 'live' }) === 'live');
  ok('mode=demo → demo', activeProfileId({ mode: 'demo' }) === 'demo');
  ok('mode 缺失但 dryRun=false → live', activeProfileId({ engine: { dryRun: false } }) === 'live');
  ok('mode 缺失且 dryRun=true → demo', activeProfileId({ engine: { dryRun: true } }) === 'demo');
  ok('什么都没有 → demo（更安全）', activeProfileId({}) === 'demo');
}

console.log('[8] 双盘并行：台账/日志按 profile 分文件');
{
  // 默认（不开双盘）：路径不变 —— 升级不能弄丢老用户的台账
  const a = normalizeProfileConfig('live', { engine: {} });
  ok('默认不改台账路径', a.engine.programLedger === undefined, a.engine.programLedger);
  ok('默认不改日志路径', a.engine.logPath === undefined, a.engine.logPath);
  // 显式开双盘：两边各写各的
  const l = normalizeProfileConfig('live', { dualMode: true, engine: {} });
  const d = normalizeProfileConfig('demo', { dualMode: true, engine: {} });
  ok('双盘开：live 台账分开', l.engine.programLedger === './data/program_positions-live.json', l.engine.programLedger);
  ok('双盘开：demo 台账分开', d.engine.programLedger === './data/program_positions-demo.json', d.engine.programLedger);
  ok('双盘开：live 日志分开', l.engine.logPath === './data/events-live.jsonl', l.engine.logPath);
  ok('双盘开：demo 日志分开', d.engine.logPath === './data/events-demo.jsonl', d.engine.logPath);
  ok('双盘开：两边台账不同', l.engine.programLedger !== d.engine.programLedger);
  ok('双盘开：两边日志不同', l.engine.logPath !== d.engine.logPath);
  ok('双盘开：mode 仍正确', l.mode === 'live' && d.mode === 'demo');
  ok('双盘开：profile 名绑死', l.profile === 'live' && d.profile === 'demo');
}

console.log('[9] 实盘/模拟盘预算独立设置（互不影响）');
{
  const base = {
    live: normalizeProfileConfig('live', { engine: { budgetUsd: 50 } }),
    demo: normalizeProfileConfig('demo', { engine: { budgetUsd: 100 } }),
  };
  // 改实盘预算
  const a = setProfileBudgetValue(base, 'live', 77);
  ok('实盘预算改为 77', a.profiles.live.engine.budgetUsd === 77, String(a.profiles.live.engine.budgetUsd));
  ok('改实盘不动模拟盘（仍 100）', a.profiles.demo.engine.budgetUsd === 100, String(a.profiles.demo.engine.budgetUsd));
  ok('原对象未被修改', base.live.engine.budgetUsd === 50, String(base.live.engine.budgetUsd));
  // 改模拟盘预算
  const b = setProfileBudgetValue(a.profiles, 'demo', 222);
  ok('模拟盘预算改为 222', b.profiles.demo.engine.budgetUsd === 222, String(b.profiles.demo.engine.budgetUsd));
  ok('改模拟盘不动实盘（仍 77）', b.profiles.live.engine.budgetUsd === 77, String(b.profiles.live.engine.budgetUsd));
  ok('mode/profile 硬约束不破坏', b.profiles.live.mode === 'live' && b.profiles.demo.mode === 'demo');
  // 非法值
  let threw = false;
  try { setProfileBudgetValue(base, 'live', -1); } catch { threw = true; }
  ok('负数预算被拒', threw);
  threw = false;
  try { setProfileBudgetValue(base, 'live', 0); } catch { threw = true; }
  ok('零预算被拒', threw);
  threw = false;
  try { setProfileBudgetValue(base, 'live', 'abc'); } catch { threw = true; }
  ok('非数字预算被拒', threw);
  threw = false;
  try { setProfileBudgetValue(base, 'bogus', 100); } catch { threw = true; }
  ok('未知 profile 被拒', threw);
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed / ${fail} failed`);
if (fail) process.exit(1);
