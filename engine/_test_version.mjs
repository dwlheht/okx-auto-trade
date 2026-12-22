// engine/_test_version.mjs
// 版本号规则：三段式 <主>.<次>.<修>，两个小数点，纯数字；主=大版本、次=里程碑功能、修=常规发布（默认，含功能与修复）。
// 纯函数，不联网、不写盘。
import { readFileSync } from 'node:fs';
import {
  isVersion, parseVersion, formatVersion, bumpVersion, readVersion,
  SEMVER_RE, VERSION, PKG_FILE,
} from './version.js';

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] 合法三段式');
{
  ok('0.0.0', isVersion('0.0.0'));
  ok('0.1.0', isVersion('0.1.0'));
  ok('1.0.0', isVersion('1.0.0'));
  ok('1.2.3', isVersion('1.2.3'));
  ok('10.20.30', isVersion('10.20.30'));
  ok('999.999.999', isVersion('999.999.999'));
}

console.log('[2] 非法一律拒绝（不能靠静默回落掩盖写错）');
{
  ok('v 前缀被拒', !isVersion('v1.2.3'));
  ok('两段被拒', !isVersion('1.2'));
  ok('四段被拒', !isVersion('1.2.3.4'));
  ok('带 -beta 被拒', !isVersion('1.2.3-beta'));
  ok('带 build 被拒', !isVersion('1.2.3+build'));
  ok('空串被拒', !isVersion(''));
  ok('null 被拒', !isVersion(null));
  ok('数字类型被拒', !isVersion(1.23));
  ok('前导零被拒（01.2.3）', !isVersion('01.2.3'));
  ok('带空格被拒', !isVersion(' 1.2.3'));
  // 注：2026.11.25 语法上是合法三段式，校验器不该拦；「别用日期当版本」是约定，写在文档里。
  ok('日期形态语法合法（约定禁止，校验器不管）', isVersion('2026.11.25'));
  ok('越界大数被拒', !isVersion('99999999999999999999.0.0'));
}

console.log('[3] 解析 / 拼回');
{
  ok('parseVersion 1.2.3', JSON.stringify(parseVersion('1.2.3')) === '{"major":1,"minor":2,"patch":3}');
  ok('formatVersion 往返', formatVersion(parseVersion('4.5.6')) === '4.5.6');
  let threw = false;
  try { parseVersion('1.2'); } catch { threw = true; }
  ok('parseVersion 非法抛错', threw);
}

console.log('[4] 递增规则：主版本进位后次/修归零');
{
  ok('major 1.2.3 -> 2.0.0', bumpVersion('1.2.3', 'major') === '2.0.0');
  ok('major 0.9.9 -> 1.0.0', bumpVersion('0.9.9', 'major') === '1.0.0');
  ok('minor 1.2.3 -> 1.3.0', bumpVersion('1.2.3', 'minor') === '1.3.0');
  ok('minor 1.9.9 -> 1.10.0', bumpVersion('1.9.9', 'minor') === '1.10.0');
  ok('patch 1.2.3 -> 1.2.4', bumpVersion('1.2.3', 'patch') === '1.2.4');
  ok('patch 1.2.9 -> 1.2.10', bumpVersion('1.2.9', 'patch') === '1.2.10');
  ok('patch 0.0.0 -> 0.0.1', bumpVersion('0.0.0', 'patch') === '0.0.1');
  let threw = false;
  try { bumpVersion('1.2.3', 'feature'); } catch { threw = true; }
  ok('未知 kind 抛错', threw);
}

console.log('[5] package.json 与代码里的版本必须一致且合法');
{
  const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'));
  ok('package.json version 合法三段式', isVersion(pkg.version), String(pkg.version));
  ok('readVersion() === package.json', readVersion() === pkg.version, `${readVersion()} vs ${pkg.version}`);
  ok('导出的 VERSION === package.json', VERSION === pkg.version, `${VERSION} vs ${pkg.version}`);
  ok('SEMVER_RE 是全局无关的纯匹配', SEMVER_RE.source === '^\\d+\\.\\d+\\.\\d+$', SEMVER_RE.source);
}

console.log('[6] skill 元数据版本与 package.json 同步');
{
  const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'));
  const skill = readFileSync(new URL('../skills/okx-auto-trade/SKILL.md', import.meta.url), 'utf8');
  const m = skill.match(/^\s*version:\s*"([^"]+)"/m);
  ok('SKILL.md 有 version 字段', !!m, skill.slice(0, 0));
  ok('SKILL.md version 合法', m ? isVersion(m[1]) : false, m && m[1]);
  ok('SKILL.md version === package.json', m ? m[1] === pkg.version : false, m ? `${m[1]} vs ${pkg.version}` : '');
}

console.log(`\n${pass} passed / ${fail} failed`);
if (fail) process.exit(1);
