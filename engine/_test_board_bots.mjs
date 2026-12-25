// engine/_test_board_bots.mjs
// 看板与悬浮窗新增四个机器人板块（合约网格/合约马丁格尔/现货网格/现货马丁格尔）的静态回归。
// 只做源码级断言（不启动服务、不访问网络）：确保后端市场视图、看板页签、悬浮窗板块与
// 「悬浮窗去掉交易范围文字」都按需求落地。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const server = read('ui/server.js');
const html = read('ui/index.html');
const client = read('client.js');

let pass = 0, fail = 0;
const ok = (name, cond) => {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name); }
};

console.log('[1] 后端 marketView 返回四个机器人板块');
const BOTS = [
  ['contractGrid', 'CONTRACT_GRID'],
  ['contractMartingale', 'CONTRACT_MARTINGALE'],
  ['spotGrid', 'SPOT_GRID'],
  ['spotMartingale', 'SPOT_MARTINGALE'],
];
for (const [key, bot] of BOTS) {
  ok(`marketView 返回 ${key} 板块`, server.includes(`${key}: botSector('${bot}',`));
}
ok('server.js 引入 readBotState/botStateKey', server.includes('readBotState, botStateKey'));
ok('botSector 行附带 botEnabled/botLayers/botAvgPx', server.includes('botEnabled: enabled') && server.includes('botLayers: Number(st?.layers)') && server.includes('botAvgPx: Number(st?.avgPx)'));
ok('botSector 返回有仓位的 positions 列表', server.includes('positions,') && server.includes('const positions = [];') && server.includes('botPosSide: p.posSide'));
ok('机器人有仓位来自两盘台账与状态', server.includes("const botRunConfig = (id)") && server.includes('readLedger(cfg)') && server.includes("sid.startsWith('bot:')"));

console.log('[2] 盯盘看板新增四个页签');
for (const [key] of BOTS) {
  ok(`看板有 ${key} 按钮`, html.includes(`data-k="${key}"`) && html.includes(`switchMarket('${key}')`));
  ok(`看板 HINT 有 ${key}`, html.includes(`${key}: '`));
}
ok('看板行显示机器人层数标签', html.includes('i.botLayers>0'));
ok('看板空提示使用后端 hint', html.includes('const mainEmpty = d.hint ? d.hint'));

console.log('[3] 悬浮窗新增四个板块并去掉交易范围文字');
for (const [key] of BOTS) {
  ok(`悬浮窗 BOARD_META 有 ${key}`, client.includes(`${key}: { label:`));
}
ok('悬浮窗 BOARD_KEYS 含六个板块', /const BOARD_KEYS = \['live', 'demo', 'contractGrid', 'contractMartingale', 'spotGrid', 'spotMartingale'\]/.test(client));
ok('悬浮窗已移除 SCOPE_NAMES', !client.includes('SCOPE_NAMES'));
ok('悬浮窗已移除 scopeChips', !client.includes('scopeChips'));
ok('悬浮窗不再渲染「交易范围」只读行', !client.includes("zh ? '交易范围' : 'Scope'"));
ok('悬浮窗不再从 /api/state 读取交易范围', !client.includes('setScope('));
ok('悬浮窗渲染四个机器人板块（botBoard）', client.includes('const botBoard = (key, meta, isFirst)') && client.includes('botBoard(k, BOARD_META[k], i === 0)'));
ok('悬浮窗行显示机器人层数', client.includes('Number(r.botLayers) > 0'));
ok('悬浮窗控制栏按 BOARD_KEYS 渲染按钮', client.includes('BOARD_KEYS.map(ctrlBtn)'));
ok('悬浮窗从 /api/quotes 的 market 取板块行情', client.includes('setMarket(q.market && typeof q.market === \'object\' ? q.market : null)'));

console.log('[4] 悬浮窗机器人板块：未开仓默认隐藏 / 只显示有仓位币种 / 颜色');
ok('机器人板块用 positions（有仓位币种）而非主流行情', client.includes('const list = Array.isArray(d.positions) ? d.positions : [];'));
ok('未开仓机器人板块默认隐藏（shown 过滤）', client.includes('const shown = BOARD_KEYS.filter((k) => showBoard[k] && (k === \'live\' || k === \'demo\' || botHasPos(k)));'));
ok('botHasPos 按 positions 判断有仓位', client.includes('const botHasPos = (k) => {') && client.includes('d.positions.length > 0'));
ok('做多红色 / 做空绿色字体', client.includes("isLong ? '#f6465d' : '#2ebd85'") && client.includes("botSide === 'short' ? '#2ebd85' : '#f6465d'"));
ok('中性网格币种棕色字体', client.includes("botGrid ? '#b07a45'"));
ok('合约网格板块文字黄色', client.includes("contractGrid: { label: zh ? '合约网格' : 'Swap Grid', accent: '#f0b90b'"));
ok('合约马丁格尔板块文字浅黄色', client.includes("contractMartingale: { label: zh ? '合约马丁格尔' : 'Swap Martingale', accent: '#f5e6a8'"));
ok('现货网格板块文字亮灰蓝紫', client.includes("spotGrid: { label: zh ? '现货网格' : 'Spot Grid', accent: '#9fb4ff'"));
ok('现货马丁格尔板块文字亮灰紫', client.includes("spotMartingale: { label: zh ? '现货马丁格尔' : 'Spot Martingale', accent: '#c8a2ff'"));

console.log('[5] 右上角四按钮默认不选中 / 我的仓位去掉 #短号 / 交易范围虚线框动态介绍');
ok('右上角四个机器人按钮默认不选中', client.includes("const DEFAULT_BOARDS = { live: true, demo: true, contractGrid: false, contractMartingale: false, spotGrid: false, spotMartingale: false };"));
ok('loadBoards 按默认偏好初始化且隔离旧版偏好', client.includes("BOARDS_KEY = 'okx-float-boards-v2'") && client.includes("typeof a[k] === 'boolean' ? a[k] : DEFAULT_BOARDS[k]"));
ok('我的仓位币种后不再显示 #短号', !html.includes('manualPosTag') && !html.includes('slice(-4)') && html.includes('data-posid="${esc(p.posId || \'\')}"'));
ok('交易范围虚线框改为动态容器', html.includes('id="scopeTypeDetail"') && !html.includes('期权 OPTION</b>：勾选后纳入自动买卖'));
ok('八种交易范围都有完整介绍', ['SWAP','FUTURES','SPOT','OPTION','CONTRACT_GRID','CONTRACT_MARTINGALE','SPOT_GRID','SPOT_MARTINGALE'].every((t) => html.includes(`  ${t}: '<b>`)));
ok('勾选变化时虚线框内容随之重绘', html.includes("const detail = document.getElementById('scopeTypeDetail');") && html.includes('picked.map(t => `<div>${SCOPE_TYPE_INFO[t] || \'\'}</div>`)'));

console.log('[6] 交易范围合约 SWAP 必选、不能取消勾选');
ok('合约 SWAP 勾选框标注必选且带说明', html.includes('id="f_scopeType_SWAP"') && html.includes('（必选）') && html.includes('title="合约 SWAP 为必选交易范围，不能取消勾选"'));
ok('界面始终强制勾选合约 SWAP', html.includes("set('f_scopeType_SWAP', true);"));
ok('toggleScopeType 拦截 SWAP 取消并提示', html.includes("if(type === 'SWAP' && !want){") && html.includes('合约 SWAP 为必选交易范围，不能取消勾选'));
ok('虚线框 SWAP 介绍注明必选', html.includes('合约 SWAP（永续，必选）') && html.includes('此项为必选交易范围，不能取消勾选'));
ok('后端 setScopeTypes 强制保留 SWAP', server.includes("const typesRaw = ['SWAP', ...(Array.isArray(body?.types) ? body.types : curTypes)];"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
