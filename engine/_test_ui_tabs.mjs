// engine/_test_ui_tabs.mjs
// 设置页五项菜单（盯盘看板 / 系统设置 / 风险控制 / 实盘设置 / 事件流水）与卡片归属的静态回归。
// 只做源码级断言（不启动服务、不访问网络）：确保策略选择与风险档位整体在「风险控制」页，
// 自动保存与反馈在拆分后的两页仍然生效。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'ui/index.html'), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name); }
};

console.log('[1] 菜单为五项且顺序固定');
const nav = html.split('<nav>')[1].split('</nav>')[0];
const buttons = [...nav.matchAll(/data-tab="([a-z]+)">([^<]+)</g)].map((m) => [m[1], m[2]]);
const EXPECT = [
  ['board', '盯盘看板'],
  ['system', '系统设置'],
  ['risk', '风险控制'],
  ['live', '实盘设置'],
  ['events', '事件流水'],
];
ok('五项菜单数量与顺序', JSON.stringify(buttons) === JSON.stringify(EXPECT));

console.log('[2] 五个 section 与菜单一一对应');
const sections = {};
for (const m of html.matchAll(/<section class="tab[^"]*" id="tab-([a-z]+)">([\s\S]*?)<\/section>/g)) {
  sections[m[1]] = m[2];
}
ok('五个 tab section 齐全', Object.keys(sections).length === 5 && EXPECT.every(([id]) => sections[id]));
ok('无 tab-config 旧 id 残留', !html.includes('tab-config'));

console.log('[3] 卡片归属：策略选择与风险档位整体移入风险控制');
const sys = sections.system || '';
const risk = sections.risk || '';
const live = sections.live || '';
for (const label of ['策略选择', '风险档位', '风控边界', '外部 AI 否决门']) {
  ok(`「${label}」在风险控制页`, risk.includes(`<h2>${label}`));
  ok(`「${label}」不在系统设置页`, !sys.includes(`<h2>${label}`));
}
for (const label of ['外观', '基本', '关注的交易货币']) {
  ok(`「${label}」保留在系统设置页`, sys.includes(label));
}
ok('系统设置页已移除「原始配置」卡', !sys.includes('原始配置') && !html.includes('id="rawCard"') && !html.includes("id='f_raw'"));
ok('策略选择提示为九选一', /策略选择 <span class="hint">九选一<\/span>/.test(risk));
ok('无 RAW_EDITED / f_raw 残留', !html.includes('RAW_EDITED') && !html.includes('f_raw'));
for (const label of ['启用前检查', '运行模式', '交易范围', '仓位显示', '同步开单', '自动买卖循环']) {
  ok(`「${label}」保留在实盘设置页`, live.includes(`<h2>${label}`));
}
ok('风险控制页有独立反馈区 riskMsg', risk.includes('id="riskMsg"'));
ok('系统设置页保留 cfgMsg', sys.includes('id="cfgMsg"'));

console.log('[4] 自动保存与反馈在两页均生效');
ok('输入/变更监听绑定 tab-system 与 tab-risk', html.includes("['tab-system','tab-risk']") && html.includes('onCfgFormEdit'));
ok('showSaveMsg 同时写 cfgMsg 与 riskMsg', /function showSaveMsg\(txt, ok\)\{\s*showMsg\('cfgMsg', txt, ok\);\s*showMsg\('riskMsg', txt, ok\);\s*\}/.test(html));
ok('自动保存成功/失败均走 showSaveMsg', html.includes('showSaveMsg(`✓ ${stamp} 已自动应用') && html.includes("showSaveMsg('⚠ 自动应用失败"));

console.log(`结果: ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
