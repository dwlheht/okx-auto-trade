#!/usr/bin/env node
/**
 * README 单文件校验器。
 *
 * 历史（用户 2026-11-30 要求）：
 *   曾有「完整版 / 缺省版」双 README：
 *     - `README.full.md` 完整版源文件（不入库、不进包）
 *     - `README.md` 缺省版（由完整版裁掉「策略库与风险档位」生成）
 *
 * 现状（用户 2026-12-02 要求，改为单一 README）：
 *   **只维护一份 `README.md`**，内容 = 原完整版全文（含策略原理、参数对照表）。
 *   - 不再有 `README.full.md`
 *   - 不再生成 `okx-auto-trade-README-full-<版本>.md` 留档
 *   - 打包时直接把仓库根的 `README.md` 放进 zip
 *
 * 本脚本现在的职责从「生成」变成「校验 + 生成参数表」：
 *   1. `--check`（默认）校验 README.md 结构完整、必需章节都在；
 *   2. `--gen-params` 由 `engine/strategies.js` 的真实参数重新生成
 *      「策略库 11 策略 × 3 档位 完整参数对照表（9 启用 + 2 停用）」，避免文档与代码漂移。
 *
 * 用法：
 *   node scripts/readme-variants.mjs              # 校验 README.md
 *   node scripts/readme-variants.mjs --gen-params # 重新生成参数对照表并写回
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

/** 唯一的 README 文件（入库、进包、GitHub 首页展示）。 */
export const README_FILE = 'README.md';

/**
 * 用户 2026-12-02 要求：README 开头必须有作者声明，**每次更新都要带上**。
 * `engine/_test_readme.mjs` 会逐条断言这些片段存在且位于前 20 行内，
 * 漏掉就让测试失败、发版流程走不下去。
 */
export const AUTHOR_NOTICE_MARKERS = [
  '我不是程序员，不会编程，全部用的免费大模型写的',
  '随缘更新，随缘更新，随缘更新',
];

/**
 * README 必须包含的章节（安全红线段不能丢）。
 * 合并成单一 README 后，策略原理也公开，所以这些都在必需清单里。
 */
export const REQUIRED_SECTIONS = [
  '## 快速上手',
  '## 依据的两个官方仓库',
  '## 策略库与风险档位',
  '### 策略库 11 策略 × 3 档位 完整参数对照表（9 启用 + 2 停用）',
  '### 持仓规则',
  '### 策略与风控的安全边界',
];

/** 参数对照表的起点锚点（`--gen-params` 据此替换整段）。 */
export const PARAM_TABLE_HEADING = '### 策略库 11 策略 × 3 档位 完整参数对照表（9 启用 + 2 停用）';
/** 参数对照表的终点锚点（下一个同级或更高级标题）。 */
export const PARAM_TABLE_END = '### 行情适配提示';

/**
 * 校验 README 文本结构。
 * @param {string} text README 全文
 * @returns {{ ok: boolean, missing: string[], problems: string[] }}
 */
export function checkReadme(text) {
  const t = String(text);
  const missing = REQUIRED_SECTIONS.filter((s) => !t.includes(s));
  const problems = [];
  for (const marker of AUTHOR_NOTICE_MARKERS) {
    if (!t.includes(marker)) problems.push(`缺少作者声明片段「${marker}」`);
  }
  const head = t.split('\n').slice(0, 20).join('\n');
  if (!head.includes(AUTHOR_NOTICE_MARKERS[0])) {
    problems.push('作者声明不在开头（应在前 20 行内）');
  }
  if (t.split('\n').length < 300) problems.push('README 内容过短，疑似被误删');
  return { ok: missing.length === 0 && problems.length === 0, missing, problems };
}

/**
 * 由 `engine/strategies.js` 的 STRATEGIES 生成参数对照表 markdown。
 * @param {Array} strategies STRATEGIES 数组
 * @returns {string} markdown 表格（每个策略一张小表）
 */
export function buildParamTables(strategies) {
  const out = [];
  strategies.forEach((s, idx) => {
    const keys = [...new Set(Object.values(s.tiers).flatMap((t) => Object.keys(t)))];
    const disabled = s.status === 'disabled';
    out.push(`#### ${s.name} · \`${s.id}\`${disabled ? '（**已停用**）' : ''}`);
    out.push('');
    if (disabled) {
      out.push('> **已停用（2026-12-25 回溯评估）**：回溯发现该策略在 25 天/210 天样本上失效（均值回归族在趋势行情反复被打脸），'
        + '界面不再提供新选；已存在的配置继续按原参数运行，不静默改动。');
      out.push('');
    }
    // 前 10 个策略表用 HTML + colgroup 固定列宽：参数列 40%、三档各 20%，
    // 让 10 张表列宽一致、参数名一排显示（Markdown 表格按内容自适应宽度，会参差）。
    // 第 11 个（多因子）参数多且长，保留原 Markdown 表。
    if (idx < 10) {
      out.push('<table>');
      out.push('<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>');
      out.push('<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>');
      for (const k of keys) {
        const vals = ['aggressive', 'balanced', 'steady'].map((t) => {
          const v = s.tiers[t]?.[k];
          return v === undefined ? '—' : String(v);
        });
        out.push(`<tr><td><code>${k}</code></td>${vals.map((v) => `<td>${v}</td>`).join('')}</tr>`);
      }
      out.push('</table>');
    } else {
      out.push('| 参数 | 激进 | 平衡 | 稳健 |');
      out.push('| --- | --- | --- | --- |');
      for (const k of keys) {
        const vals = ['aggressive', 'balanced', 'steady'].map((t) => {
          const v = s.tiers[t]?.[k];
          return v === undefined ? '—' : String(v);
        });
        out.push(`| \`${k}\` | ${vals.join(' | ')} |`);
      }
    }
    out.push('');
  });
  return out.join('\n').trim();
}

async function main() {
  const argv = process.argv.slice(2);
  const path = join(ROOT, README_FILE);
  if (!existsSync(path)) {
    console.error(`[readme] 找不到 ${README_FILE}`);
    process.exit(1);
  }

  if (argv.includes('--gen-params')) {
    const { STRATEGIES } = await import(join(ROOT, 'engine', 'strategies.js'));
    let text = readFileSync(path, 'utf8');
    const start = text.indexOf(PARAM_TABLE_HEADING);
    const end = text.indexOf(PARAM_TABLE_END);
    if (start < 0 || end < 0 || end <= start) {
      console.error(`[readme] 找不到参数表锚点（${PARAM_TABLE_HEADING} / ${PARAM_TABLE_END}）`);
      process.exit(1);
    }
    const body = buildParamTables(STRATEGIES);
    const rebuilt = text.slice(0, start)
      + `${PARAM_TABLE_HEADING}\n\n`
      + '下表由 `engine/strategies.js` 的 `STRATEGIES` 实际参数生成，与程序运行值完全一致'
      + '（改代码后请重跑 `node scripts/readme-variants.mjs --gen-params` 更新）。\n\n'
      + '**通用规则**：后半段对全部 11 个策略都一样（档位决定风控，不随策略变；'
      + '其中 9 个启用、2 个已停用），'
      + '前半段是各策略自己的参数。\n\n'
      + body + '\n\n'
      + text.slice(end);
    writeFileSync(path, rebuilt);
    console.log(`[readme] 参数对照表已重新生成（${STRATEGIES.length} 个策略）`);
    return;
  }

  const r = checkReadme(readFileSync(path, 'utf8'));
  if (r.missing.length) console.error('[readme] 缺少章节:\n  ' + r.missing.join('\n  '));
  if (r.problems.length) console.error('[readme] 问题:\n  ' + r.problems.join('\n  '));
  if (!r.ok) process.exit(1);
  console.log('[readme] 校验通过');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
