// engine/_test_board_bots.mjs
// 看板与悬浮窗两个机器人板块（合约马丁格尔/现货马丁格尔）的静态回归。
// 只做源码级断言（不启动服务、不访问网络）：确保后端市场视图、看板页签、悬浮窗板块与
// 「悬浮窗去掉交易范围文字」都按需求落地。2026-12-26：合约网格与现货网格已删除。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const server = read('ui/server.js');
const html = read('ui/index.html');
const client = read('client.js');
const dataRefresher = read('ui/data_refresher.js');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name); }
};

console.log('[1] 后端 marketView 返回两个机器人板块');
const BOTS = [
  ['contractMartingale', 'CONTRACT_MARTINGALE'],
  ['spotMartingale', 'SPOT_MARTINGALE'],
];
for (const [key, bot] of BOTS) {
  ok(`marketView 返回 ${key} 板块`, server.includes(`${key}: botSector('${bot}',`));
}
ok('marketView 不再返回网格板块', !server.includes('contractGrid:') && !server.includes('spotGrid:'));
ok('server.js 引入 readBotState/botStateKey', server.includes('readBotState, botStateKey'));
ok('botSector 行附带 botEnabled/botLayers/botAvgPx', server.includes('botEnabled: enabled') && server.includes('botLayers: Number(st?.layers)') && server.includes('botAvgPx: Number(st?.avgPx)'));
ok('botSector 返回有仓位的 positions 列表', server.includes('positions,') && server.includes('const positions = [];') && server.includes('botPosSide: p.posSide'));
ok('机器人有仓位来自两盘台账与状态', server.includes("const botRunConfig = (id)") && server.includes('readLedger(cfg)') && server.includes("sid.startsWith('bot:')"));

console.log('[2] 盯盘看板两个机器人页签（网格页签已删）');
for (const [key] of BOTS) {
  ok(`看板有 ${key} 按钮`, html.includes(`data-k="${key}"`) && html.includes(`switchMarket('${key}')`));
  ok(`看板 HINT 有 ${key}`, html.includes(`${key}: '`));
}
ok('看板不再有网格页签', !html.includes('data-k="contractGrid"') && !html.includes('data-k="spotGrid"'));
ok('看板行显示机器人层数标签', html.includes('i.botLayers>0'));
ok('看板空提示使用后端 hint', html.includes('const mainEmpty = d.hint ? d.hint'));

console.log('[3] 悬浮窗两个机器人板块并去掉交易范围文字');
for (const [key] of BOTS) {
  ok(`悬浮窗 BOARD_META 有 ${key}`, client.includes(`${key}: { label:`));
}
ok('悬浮窗 BOARD_KEYS 含四个板块', /const BOARD_KEYS = \['live', 'demo', 'contractMartingale', 'spotMartingale'\]/.test(client));
ok('悬浮窗不再有网格板块', !client.includes('contractGrid') && !client.includes('spotGrid'));
ok('悬浮窗已移除 SCOPE_NAMES', !client.includes('SCOPE_NAMES'));
ok('悬浮窗已移除 scopeChips', !client.includes('scopeChips'));
ok('悬浮窗不再渲染「交易范围」只读行', !client.includes("zh ? '交易范围' : 'Scope'"));
ok('悬浮窗不再从 /api/state 读取交易范围', !client.includes('setScope('));
ok('悬浮窗渲染机器人板块（botBoard）', client.includes('const botBoard = (key, meta, isFirst)') && client.includes('botBoard(k, BOARD_META[k], i === 0)'));
ok('悬浮窗行显示机器人层数', client.includes('Number(r.botLayers) > 0'));
ok('悬浮窗控制栏按 BOARD_KEYS 渲染按钮', client.includes('BOARD_KEYS.map(ctrlBtn)'));
ok('悬浮窗从 /api/quotes 的 market 取板块行情', client.includes('setMarket(q.market && typeof q.market === \'object\' ? q.market : null)'));

console.log('[4] 悬浮窗机器人板块：只显示有仓位币种 / 颜色');
ok('机器人板块用 positions（有仓位币种）而非主流行情', client.includes('const list = Array.isArray(d.positions) ? d.positions : [];'));
ok('有仓位（含手动仓）机器人板块自动展示，按钮选中即展示，显式隐藏优先于自动展示', client.includes('const shown = BOARD_KEYS.filter(') && client.includes('!!emptyFlash[k] || (!hiddenBoards[k] && boardShown(k) && (dualHasPos(k) || botHasPos(k)))') && client.includes('return !!(showBoard[k] || botHasPos(k));') && client.includes('const HIDDEN_KEY') && client.includes('const [hiddenBoards, setHiddenBoards]'));
ok('按钮点击按当前是否真的可见决定隐藏/显示（默认自动出现的合马点一次即隐藏）', client.includes('const wasVisible = shown.includes(pid);') && client.includes('const nextVisible = !wasVisible;') && client.includes('const next = { ...h, [pid]: !nextVisible };'));
ok('实盘/模拟盘有仓位或该盘循环运行时点「实」「虚」才显示（未运行且空仓不出空窗口）', client.includes('const dualHasPos = (k) => {') && client.includes("if (k === 'live' || k === 'demo') return !!(showBoard[k] && (dualHasPos(k) || dualRunning(k)));") && client.includes('const emptyDual = (pid === \'live\' || pid === \'demo\') && !dualHasPos(pid);'));
ok('悬浮窗从 /api/state 同步两盘循环运行状态并渲染「运行中 · 暂无仓位」', client.includes('const [loopRunning, setLoopRunning]') && client.includes('s.loops.tradeLive') && client.includes('s.loops.tradeDemo') && client.includes("zh ? '运行中 · 暂无仓位' : 'Running · no position'"));
ok('无仓位点右上角按钮弹 5 秒临时窗口（带原因），之后自动消失', client.includes('const [emptyFlash, setEmptyFlash]') && client.includes('setTimeout(() => setEmptyFlash({}), 5000)') && client.includes('if (!wasVisible && !canStay && !emptyFlash[pid]) { flashEmpty(pid); return; }') && client.includes("zh ? '实盘循环未运行且无仓位' : 'Live loop not running, no position'") && client.includes('offHint || (zh ? \'未开仓\' : \'No position\')'));
ok('botHasPos 按 positions 与 exchangeBots 判断有仓位', client.includes('const botHasPos = (k) => {') && client.includes('d.positions.length > 0') && client.includes('d.exchangeBots.length > 0'));
ok('做多红色 / 做空绿色字体', client.includes("isLong ? '#f6465d' : '#2ebd85'") && client.includes("botSide === 'short' ? '#2ebd85' : '#f6465d'"));
ok('合约马丁格尔板块文字浅黄色', client.includes("contractMartingale: { label: zh ? '合约马丁格尔' : 'Swap Martingale', accent: '#f5e6a8'"));
ok('现货马丁格尔板块文字亮灰紫', client.includes("spotMartingale: { label: zh ? '现货马丁格尔' : 'Spot Martingale', accent: '#c8a2ff'"));

console.log('[5] 右上角两机器人按钮默认不选中 / 我的仓位去掉 #短号 / 交易范围虚线框动态介绍');
ok('右上角两个机器人按钮默认不选中', client.includes("const DEFAULT_BOARDS = { live: true, demo: true, contractMartingale: false, spotMartingale: false };"));
ok('loadBoards 按默认偏好初始化且隔离旧版偏好', client.includes("BOARDS_KEY = 'okx-float-boards-v2'") && client.includes("typeof a[k] === 'boolean' ? a[k] : DEFAULT_BOARDS[k]"));
ok('我的仓位币种后不再显示 #短号', !html.includes('manualPosTag') && !html.includes('slice(-4)') && html.includes('data-posid="${esc(p.posId || \'\')}"'));
ok('交易范围虚线框改为动态容器', html.includes('id="scopeTypeDetail"') && !html.includes('期权 OPTION</b>：勾选后纳入自动买卖'));
ok('四种交易范围都有完整介绍', ['SWAP','SPOT','CONTRACT_MARTINGALE','SPOT_MARTINGALE'].every((t) => html.includes(`  ${t}: '<b>`)));
ok('勾选变化时虚线框内容随之重绘', html.includes("const detail = document.getElementById('scopeTypeDetail');") && html.includes('picked.map(t => `<div>${SCOPE_TYPE_INFO[t] || \'\'}</div>`)'));

console.log('[6] 交易范围合约 SWAP 必选、不能取消勾选');
ok('合约 SWAP 勾选框标注必选且带说明', html.includes('id="f_scopeType_SWAP"') && html.includes('（必选）') && html.includes('title="合约 SWAP 为必选交易范围，不能取消勾选"'));
ok('界面始终强制勾选合约 SWAP', html.includes("set('f_scopeType_SWAP', true);"));
ok('toggleScopeType 拦截 SWAP 取消并提示', html.includes("if(type === 'SWAP' && !want){") && html.includes('合约 SWAP 为必选交易范围，不能取消勾选'));
ok('虚线框 SWAP 介绍注明必选', html.includes('合约 SWAP（永续，必选）') && html.includes('此项为必选交易范围，不能取消勾选'));
ok('后端 setScopeTypes 强制保留 SWAP', server.includes("const typesRaw = ['SWAP', ...(Array.isArray(body?.types) ? body.types : curTypes)];"));

console.log('[7] 交易所侧机器人只读展示 + 未启用该交易范围标注');
ok('后端两板块返回 exchangeBots（只读快照，按 algoId 合并去重）', server.includes('exchangeBots: exchangeBotRows(botType)') && server.includes('const seen = new Set();'));
ok('后端提示文案指向「实盘设置 → 交易范围」', server.includes('在「实盘设置 → 交易范围」勾选'));
ok('悬浮窗机器人板块渲染交易所机器人行（_x 后缀）', client.includes('const exBots = (Array.isArray(d.exchangeBots) ? d.exchangeBots : [])') && client.includes('rowNode(r, idx, key + \'_x\')'));
ok('交易所机器人行标签显示「手」、程序仓「程」且无「只读」字样', client.includes("isExchangeBot ? (zh ? '手' : 'M')") && client.includes("(zh ? '程' : 'P')") && client.includes('OKX 交易所侧机器人，请在 OKX 网页/App 管理') && !client.includes('交易所机器人·只读') && !client.includes("borderRadius: '50%'"));
ok('悬浮窗不显示「未启用该交易范围」文字', !client.includes('未启用该交易范围') && !client.includes('当前无开仓币种'));
ok('悬浮窗选中板块未开仓标注「未开仓」', client.includes('zh ? \'未开仓\' : \'No position\''));
ok('控制栏选中实线框、未选中无边框，四类文字用各自板块色', client.includes('const visible = shown.includes(pid);') && client.includes('border: visible ? \'1px solid \' + meta.accent : \'1px solid transparent\'') && client.includes('color: meta.accent') && !client.includes("color: off ? '#f0a020' : meta.accent") && !client.includes("'dashed'"));
ok('悬浮窗列宽 120/60/60/54/44/40、间隔 4px 且表头与行一致（总宽 418 ≤ 427）', (client.match(/gridTemplateColumns: '120px 60px 60px 54px 44px 40px'/g) || []).length === 2 && (client.match(/gap: 4/g) || []).length >= 2);
ok('悬浮窗去掉强平列、开仓价插入作为第 2 列（行与表头一致）', !client.includes('强平价（交易所实仓）') && !client.includes("zh ? '强平' : 'Liq'") && client.includes("zh ? '开仓' : 'Entry'") && client.includes("zh ? '开仓价（交易所实仓）' : 'Entry price (exchange)'") && client.includes('const avgPx = pp.find((p) => Number(p.avgPx) > 0)?.avgPx ?? null;') && client.includes('}, avgText),'));
ok('刷新器低频拉取交易所机器人写快照', dataRefresher.includes('fetchExchangeBots(config)') && dataRefresher.includes('snap.exchangeBots = cachedExchangeBots'));
ok('合约马丁格尔专属表头「均价 / 止盈价」', client.includes('const tableHead = (alt = false)') && client.includes("alt ? (zh ? '均价' : 'Avg')") && client.includes("alt ? (zh ? '止盈价' : 'TP')") && client.includes("key === 'contractMartingale' ? tableHead(true)"));
ok('合约马丁格尔交易所行显示均价与止盈价', client.includes("isExchangeBot && String(r.botType || '') === 'CONTRACT_MARTINGALE'") && client.includes('isContractMartingaleEx ? pxFmt(pp[0]?.avgPx) : fmt(r.last)') && client.includes('pxFmt(pp[0]?.tpPx)'));
ok('悬浮窗表格行与表头全部居中对齐', (client.match(/textAlign: 'center'/g) || []).length >= 12 && !/textAlign: 'right'/.test(client.slice(client.indexOf('const rowNode'), client.indexOf('const tableHead') + 600)));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
