// engine/version.js
// 版本号单一事实源：唯一权威是 package.json 的 version，其它任何地方
// （界面页脚、状态胶囊、CLI、skill 元数据、打包文件名）都从这里取或与它比对。
//
// 版本规则（与 AGENTS.md「版本号规则」、docs/VERSIONING.md 一致）：
//   三段式 <主版本>.<次版本>.<修订号>，用两个小数点分隔，只允许纯数字。
//   主版本：大版本更新 —— 不兼容变更、架构级重构、包名/入口/配置结构变更（须用户明确要求）。
//   次版本：里程碑功能升级 —— 仅用户明确要求升中间号时使用。
//   修订号：常规发布（默认） —— 普通新功能、bug 修复、优化、界面/文案/文档调整一律只递增末尾修订号。
// 不允许出现 v 前缀、四段、日期号、build 号；版本号只能递增，不能回退。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PKG_FILE = join(HERE, '..', 'package.json');

/** 严格三段式：纯数字 . 纯数字 . 纯数字，无 v 前缀、无预发布后缀。 */
export const SEMVER_RE = /^\d+\.\d+\.\d+$/;

/** 三段全部是安全整数（防 01.2.3 / 99999999999999999999 这类越界值）。 */
export function isVersion(v) {
  if (typeof v !== 'string' || !SEMVER_RE.test(v)) return false;
  return v.split('.').every((s) => {
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 0 && String(n) === s;
  });
}

/** '1.2.3' -> {major:1, minor:2, patch:3}；非法直接抛，不做静默回落。 */
export function parseVersion(v) {
  if (!isVersion(v)) throw new Error(`版本号必须是三段式 <主>.<次>.<修>，收到：${JSON.stringify(v)}`);
  const [major, minor, patch] = v.split('.').map(Number);
  return { major, minor, patch };
}

/** {major,minor,patch} -> '1.2.3' */
export function formatVersion({ major, minor, patch }) {
  return `${major}.${minor}.${patch}`;
}

/**
 * 按规则递增：
 *   'major' 大版本更新 -> x+1.0.0（次版本与修订号归零；须用户明确要求）
 *   'minor' 里程碑功能升级 -> x.y+1.0（修订号归零；仅用户明确要求时使用）
 *   'patch' 常规发布（默认，含普通新功能/修复/优化）-> x.y.z+1
 */
export function bumpVersion(v, kind) {
  const { major, minor, patch } = parseVersion(v);
  if (kind === 'major') return `${major + 1}.0.0`;
  if (kind === 'minor') return `${major}.${minor + 1}.0`;
  if (kind === 'patch') return `${major}.${minor}.${patch + 1}`;
  throw new Error(`bumpVersion 的 kind 只能是 major / minor / patch，收到：${JSON.stringify(kind)}`);
}

/** 从 package.json 读版本；读不到或格式非法时回落到 0.0.0（界面不能因此打不开）。 */
export function readVersion(file = PKG_FILE) {
  try {
    const pkg = JSON.parse(readFileSync(file, 'utf8'));
    const v = String(pkg.version || '');
    return isVersion(v) ? v : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** 本插件当前版本（模块加载时读一次，与 package.json 永远一致）。 */
export const VERSION = readVersion();
