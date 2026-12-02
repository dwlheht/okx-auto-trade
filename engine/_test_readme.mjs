/**
 * README 双版本生成器的离线单测（scripts/readme-variants.mjs）。
 *
 * 用户 2026-11-30 的要求：完整版 README 留档到下载目录，缺省版（去掉策略与
 * 风险档位原理介绍）打包进 zip、并作为 GitHub 仓库首页那份。
 *
 * 文件职责（AGENTS.md 3.3）：
 *   README.full.md 完整版源文件（本地维护，gitignore，不入库）
 *   README.md       缺省版（入库，GitHub 首页 / zip 内 README.md）
 *
 * 这里锁住「裁哪一段」的语义，以及「仓库里那份必须是缺省版」，
 * 防止以后有人改了 README 标题导致裁剪静默失效、或把完整版误提交进仓库。
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  slimReadme, isSlimReadme,
  STRATEGY_SECTION, KEEP_BOUNDARY, BOUNDARY_HEADING,
  FULL_FILE, SLIM_FILE, GENERATED_NOTE, AUTHOR_NOTICE_MARKERS,
} from '../scripts/readme-variants.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; } catch (e) { fail++; console.error(`  FAIL ${name}: ${e.message}`); }
}

const SAMPLE = [
  '# 插件',
  '',
  '## 快速上手',
  '安装说明',
  '',
  STRATEGY_SECTION,
  '',
  '### 八种策略：适用行情与信号逻辑',
  '这里是原理介绍，缺省版不该出现。',
  '',
  '### 11 策略 × 3 档位 完整参数对照表',
  '| 档位 | SL |',
  '',
  KEEP_BOUNDARY,
  '',
  '- 未选策略 → 零下单。',
  '',
  '## API 对接',
  'CLI 说明',
].join('\n');

t('删掉策略原理、保留安全边界', () => {
  const r = slimReadme(SAMPLE);
  assert.equal(r.ok, true);
  assert.ok(!r.text.includes(STRATEGY_SECTION), '不应保留策略原理标题');
  assert.ok(!r.text.includes('原理介绍'), '不应保留原理正文');
  assert.ok(!r.text.includes('完整参数对照表'), '不应保留参数对照表');
  assert.ok(r.text.includes(BOUNDARY_HEADING), '应保留安全边界并提升为二级标题');
  assert.ok(r.text.includes('零下单'), '安全边界正文要保留');
  assert.ok(r.text.includes('## 快速上手') && r.text.includes('## API 对接'), '其余章节要保留');
  assert.ok(r.removedLines > 0, '应记录删除行数');
});

t('删除行数等于区间长度', () => {
  const r = slimReadme(SAMPLE);
  const lines = SAMPLE.split('\n');
  const start = lines.indexOf(STRATEGY_SECTION);
  const end = lines.indexOf(KEEP_BOUNDARY);
  assert.equal(r.removedLines, end - start);
});

t('缺锚点时不静默裁坏（ok=false 且原文返回）', () => {
  const r = slimReadme('# 只有标题\n\n## 别的章节\n');
  assert.equal(r.ok, false);
  assert.ok(r.reason.includes('找不到'));
  assert.equal(r.removedLines, 0);
});

t('只有起点没有终点也判失败', () => {
  const r = slimReadme(`# x\n${STRATEGY_SECTION}\n### 某个小节\n`);
  assert.equal(r.ok, false);
  assert.ok(r.reason.includes(KEEP_BOUNDARY));
});

t('isSlimReadme 能区分完整版与缺省版', () => {
  assert.equal(isSlimReadme(SAMPLE), false, '含策略原理标题的应判为非缺省版');
  const r = slimReadme(SAMPLE);
  assert.equal(isSlimReadme(r.text), true, '裁剪结果应判为缺省版');
});

t('仓库里的 README.md 必须是缺省版（GitHub 首页展示的就是它）', () => {
  const slimPath = join(ROOT, SLIM_FILE);
  assert.ok(existsSync(slimPath), `仓库根缺少 ${SLIM_FILE}`);
  const text = readFileSync(slimPath, 'utf8');
  assert.ok(!text.includes(STRATEGY_SECTION),
    `仓库根 ${SLIM_FILE} 仍是完整版（含「${STRATEGY_SECTION}」），GitHub 首页会展示策略原理介绍；` +
    '请跑 node scripts/readme-variants.mjs 重新生成');
  assert.ok(text.includes(BOUNDARY_HEADING), `仓库根 ${SLIM_FILE} 应保留「${BOUNDARY_HEADING}」`);
  assert.ok(text.includes(GENERATED_NOTE), `仓库根 ${SLIM_FILE} 应带生成物提示头`);
  assert.ok(text.split('\n').length > 100, '缺省版不应被裁得只剩骨架');
});

t('完整版源文件存在时，裁剪结果与仓库 README.md 一致', () => {
  const fullPath = join(ROOT, FULL_FILE);
  if (!existsSync(fullPath)) return; // GitHub 克隆的仓库没有完整版源文件，跳过
  const full = readFileSync(fullPath, 'utf8');
  const r = slimReadme(full);
  assert.equal(r.ok, true, `${FULL_FILE} 结构变了，请同步 scripts/readme-variants.mjs 的锚点`);
  const expected = GENERATED_NOTE + '\n' + r.text;
  const actual = readFileSync(join(ROOT, SLIM_FILE), 'utf8');
  assert.equal(actual, expected,
    `${SLIM_FILE} 与 ${FULL_FILE} 不一致：改文档后请重跑 node scripts/readme-variants.mjs`);
});

// 用户 2026-12-02 要求：README 开头必须有作者声明，且「每次更新都要带上」。
// 这里锁死在两个文件上，任何一次改文档漏掉声明都会让发版流程失败。
t('README 开头必须带作者声明（每次更新都要带上）', () => {
  for (const f of [SLIM_FILE, FULL_FILE]) {
    const p = join(ROOT, f);
    if (!existsSync(p)) continue; // 完整版在 GitHub 克隆里不存在，跳过
    const text = readFileSync(p, 'utf8');
    for (const marker of AUTHOR_NOTICE_MARKERS) {
      assert.ok(text.includes(marker),
        `${f} 缺少作者声明片段「${marker}」；` +
        '这是用户要求每次更新都带上的声明，不要删');
    }
    // 声明必须在文件靠前的位置（前 20 行内），不能被挤到文末
    const head = text.split('\n').slice(0, 20).join('\n');
    assert.ok(head.includes(AUTHOR_NOTICE_MARKERS[0]),
      `${f} 的作者声明不在开头（应在前 20 行内）`);
  }
});

console.log(`\n[test:readme] ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
