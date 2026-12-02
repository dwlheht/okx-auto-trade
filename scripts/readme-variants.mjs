#!/usr/bin/env node
/**
 * README 双版本生成器。
 *
 * 背景（用户 2026-11-30 明确要求）：
 *   1. 「完整版」README 保留全部内容，放到下载文件夹，预留作其它用途；
 *   2. 「缺省版」README 去掉「策略库与风险档位」的原理介绍，
 *      既打包进 zip，也作为 GitHub 仓库首页展示的那份。
 *
 * 文件职责（本工程唯一约定，见 AGENTS.md 3.3）：
 *   - `README.full.md`  ← **完整版源文件，人工维护，已 gitignore 不入库**
 *   - `README.md`        ← **缺省版，本脚本产出，入库**（GitHub 首页 / zip 内 README.md）
 *   - `okx-auto-trade-README-full-<版本>.md` ← 完整版留档（下载目录）
 *
 * 所以：改文档要改 `README.full.md`，然后跑本脚本重新生成 `README.md`；
 * 缺省版本身是生成物，**不要直接编辑 `README.md`**（会被覆盖）。
 *
 * 缺省版删掉的区间：`## 策略库与风险档位（11 策略 × 3 档位）` 开始，
 * 到 `### 策略与风控的安全边界` 之前为止（含八策略原理、三档位说明、
 * 8×3 参数对照表、行情适配提示、持仓规则、仓位怎么算）。
 * 「策略与风控的安全边界」这一节**保留**（它是安全红线，不是原理介绍），
 * 并把它从 `###` 提升为 `## 风控与安全边界`，避免删掉父节后成为孤立子标题。
 *
 * 用法：
 *   node scripts/readme-variants.mjs                # 只重新生成 README.md
 *   node scripts/readme-variants.mjs --out-dir DIR  # 同时把完整版复制到 DIR
 */
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 完整版源文件（本地维护，不入库）。 */
export const FULL_FILE = 'README.full.md';
/** 缺省版产出位置（入库，GitHub 首页 + zip 内 README.md）。 */
export const SLIM_FILE = 'README.md';

/** 完整版里要裁掉的章节起点（缺省版从这里开始不收录）。 */
export const STRATEGY_SECTION = '## 策略库与风险档位（11 策略 × 3 档位）';
/** 裁剪到此为止（这一节保留，因为它是安全边界而不是原理介绍）。 */
export const KEEP_BOUNDARY = '### 策略与风控的安全边界';
/** 保留小节的新标题（提升一级，否则父节被删后层级断裂）。 */
export const BOUNDARY_HEADING = '## 风控与安全边界';

/**
 * 把完整 README 文本裁成缺省版。
 * @param {string} full 完整版 README 文本
 * @returns {{ text: string, removedLines: number, ok: boolean, reason?: string }}
 */
export function slimReadme(full) {
  const lines = String(full).split('\n');
  const start = lines.findIndex((l) => l.trim() === STRATEGY_SECTION);
  const end = lines.findIndex((l) => l.trim() === KEEP_BOUNDARY);
  if (start < 0) return { text: String(full), removedLines: 0, ok: false, reason: `找不到起点「${STRATEGY_SECTION}」` };
  if (end < 0 || end <= start) return { text: String(full), removedLines: 0, ok: false, reason: `找不到终点「${KEEP_BOUNDARY}」` };
  const kept = [...lines.slice(0, start), ...lines.slice(end)];
  // 把保留的小节标题提升一级
  const at = kept.findIndex((l) => l.trim() === KEEP_BOUNDARY);
  if (at >= 0) kept[at] = BOUNDARY_HEADING;
  return { text: kept.join('\n'), removedLines: end - start, ok: true };
}

/**
 * 判断一份文本是不是「缺省版」（已裁掉策略原理、保留安全边界）。
 * @param {string} text
 * @returns {boolean}
 */
export function isSlimReadme(text) {
  const t = String(text);
  return !t.includes(STRATEGY_SECTION) && t.includes(BOUNDARY_HEADING);
}

/** 缺省版顶部加一行 HTML 注释，提醒这是生成物（GitHub 渲染时不可见）。 */
export const GENERATED_NOTE = '<!-- 本文件由 scripts/readme-variants.mjs 从 README.full.md 自动生成，请勿直接编辑；改文档请改 README.full.md 后重跑脚本。 -->';

/**
 * 用户 2026-12-02 要求：README 开头必须有作者声明，**每次更新都要带上**。
 * 声明写在 README.full.md 顶部（缺省版由本脚本生成时自动继承），
 * `engine/_test_readme.mjs` 会逐条断言这些片段存在且位于前 20 行内，
 * 漏掉就让测试失败、发版流程走不下去。
 */
export const AUTHOR_NOTICE_MARKERS = [
  '我不是程序员，不会编程，全部用的免费大模型写的',
  '随缘更新，随缘更新，随缘更新',
];

function main() {
  const argv = process.argv.slice(2);
  const outDirIdx = argv.indexOf('--out-dir');
  const outDir = outDirIdx >= 0 ? resolve(argv[outDirIdx + 1] || '.') : null;

  const fullPath = join(ROOT, FULL_FILE);
  const slimPath = join(ROOT, SLIM_FILE);

  if (!existsSync(fullPath)) {
    // 完整版源文件缺失（例如从 GitHub 克隆的仓库，那里本来就没有它）。
    // 此时只要 README.md 已经是缺省版就算正常状态，不报错。
    if (existsSync(slimPath) && isSlimReadme(readFileSync(slimPath, 'utf8'))) {
      console.log(`[readme] 没有 ${FULL_FILE}，但 ${SLIM_FILE} 已是缺省版，无需重新生成`);
      return;
    }
    console.error(`[readme] 找不到完整版源文件：${fullPath}\n` +
      `        完整版是本地维护的源文件（已 gitignore）。从 GitHub 克隆的仓库没有它，\n` +
      `        只能生成缺省版；需要重生成请先补回 ${FULL_FILE}。`);
    process.exit(1);
  }

  const full = readFileSync(fullPath, 'utf8');
  const { text, removedLines, ok, reason } = slimReadme(full);
  if (!ok) {
    console.error('[readme] 裁剪失败：' + reason + '（完整 README 结构可能变了，请更新本脚本的锚点）');
    process.exit(1);
  }

  const out = GENERATED_NOTE + '\n' + text;
  writeFileSync(slimPath, out);
  console.log(`[readme] 缺省版 → ${SLIM_FILE}（删掉 ${removedLines} 行原理介绍，${out.split('\n').length} 行）`);

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const dest = join(outDir, `okx-auto-trade-README-full-${pkg.version}.md`);
    copyFileSync(fullPath, dest);
    console.log(`[readme] 完整版 → ${dest}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
