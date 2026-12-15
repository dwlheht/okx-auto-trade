#!/usr/bin/env node
/**
 * README 结构测试（单文件版）。
 *
 * 历史：曾有「完整版 README.full.md / 缺省版 README.md」双版本，
 * 本测试原先校验两者一致性。用户 2026-12-02 要求合并为单一 README，
 * 现在只校验 `README.md` 自身：作者声明在开头、必需章节齐全、
 * 参数对照表与 `engine/strategies.js` 的真实参数一致。
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  README_FILE, AUTHOR_NOTICE_MARKERS, REQUIRED_SECTIONS,
  checkReadme, buildParamTables, PARAM_TABLE_HEADING, PARAM_TABLE_END,
} from '../scripts/readme-variants.mjs';
import { STRATEGIES } from '../engine/strategies.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log(`  PASS ${name}`); }
  catch (e) { fail++; console.log(`  FAIL ${name}\n        ${e.message}`); }
}

const readmePath = join(ROOT, README_FILE);
const text = existsSync(readmePath) ? readFileSync(readmePath, 'utf8') : '';

t('仓库根必须有 README.md', () => {
  assert.ok(existsSync(readmePath), `仓库根缺少 ${README_FILE}`);
});

t('README 开头必须带作者声明（每次更新都要带上）', () => {
  for (const marker of AUTHOR_NOTICE_MARKERS) {
    assert.ok(text.includes(marker), `缺少作者声明片段「${marker}」；这是用户要求每次更新都带上的声明，不要删`);
  }
  const head = text.split('\n').slice(0, 20).join('\n');
  assert.ok(head.includes(AUTHOR_NOTICE_MARKERS[0]), '作者声明不在开头（应在前 20 行内）');
});

t('README 必须包含全部必需章节', () => {
  for (const s of REQUIRED_SECTIONS) {
    assert.ok(text.includes(s), `缺少章节「${s}」`);
  }
});

t('checkReadme 对当前 README 返回 ok', () => {
  const r = checkReadme(text);
  assert.equal(r.ok, true, `缺失章节: ${r.missing.join(', ')}；问题: ${r.problems.join(', ')}`);
});

t('参数对照表与 engine/strategies.js 的真实参数一致', () => {
  const start = text.indexOf(PARAM_TABLE_HEADING);
  const end = text.indexOf(PARAM_TABLE_END);
  assert.ok(start >= 0 && end > start, '找不到参数对照表锚点');
  const actual = text.slice(start, end);
  // 每个策略的参数表都必须能在 README 里找到（逐参数值核对）
  // 前 10 个用 HTML 表格行，第 11 个（多因子）用 Markdown 行。
  STRATEGIES.forEach((s, idx) => {
    const keys = [...new Set(Object.values(s.tiers).flatMap((x) => Object.keys(x)))];
    for (const k of keys) {
      const vals = ['aggressive', 'balanced', 'steady']
        .map((tier) => (s.tiers[tier]?.[k] === undefined ? '—' : String(s.tiers[tier][k])));
      const row = idx < 10
        ? `<tr><td><code>${k}</code></td>${vals.map((v) => `<td>${v}</td>`).join('')}</tr>`
        : `| \`${k}\` | ${vals.join(' | ')} |`;
      assert.ok(actual.includes(row),
        `策略 ${s.id} 的参数 ${k} 与 README 不一致（期望行「${row}」）；` +
        '请跑 node scripts/readme-variants.mjs --gen-params 重新生成');
    }
  });
});

t('buildParamTables 覆盖全部策略', () => {
  const md = buildParamTables(STRATEGIES);
  for (const s of STRATEGIES) {
    assert.ok(md.includes(`\`${s.id}\``), `参数表缺少策略 ${s.id}`);
  }
  assert.ok(STRATEGIES.length === 11, `策略数应为 11，实际 ${STRATEGIES.length}`);
});

t('README 不应残留旧的「双版本」说法', () => {
  assert.ok(!text.includes('README.full.md'), 'README 里不应再提 README.full.md（双版本流程已废弃）');
});

console.log(`\n[test:readme] ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
