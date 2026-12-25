// engine/_test_exchange_bots.mjs
// OKX 交易所侧机器人只读映射单测 —— 纯函数，不发 CLI。
import { mapDcaBots, mapGridBots } from './exchange_bots.js';
import { readFileSync } from 'node:fs';

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; } else { fail++; console.log('FAIL:', name); } };

const orders = [
  { algoId: '4199208468252868608', state: 'running', instId: 'BTC-USDT-SWAP', direction: 'long', lever: '9', investmentAmt: '172.95', totalPnl: '22.30' },
  { algoId: '999', state: 'stopped', instId: 'BTC-USDT-SWAP', direction: 'long' },
  { state: 'running', instId: 'BTC-USDT-SWAP' },
];
const positions = {
  '4199208468252868608': {
    instId: 'BTC-USDT-SWAP', sz: '0.38', avgPx: '50149.61', upl: '-2.93',
    notionalUsd: '187.52', liqPx: '', tpPx: '51754.4',
  },
};

const dca = mapDcaBots(orders, positions, 'contract_dca');
ok('只保留 running 且有 algoId 的机器人', dca.length === 1);
ok('合约 DCA 映射为 SWAP 与只读来源', dca[0].instType === 'SWAP' && dca[0].source === 'exchange_bot');
ok('方向/张数兼容持仓行字段', dca[0].posSide === 'long' && dca[0].direction === 'long' && dca[0].pos === 0.38 && dca[0].sz === 0.38);
ok('价格/盈亏/名义按数值归一', dca[0].avgPx === 50149.61 && dca[0].upl === -2.93 && dca[0].notionalUsd === 187.52 && dca[0].liqPx === 0);
ok('algoId 与投入/累计盈亏保留', dca[0].algoId === '4199208468252868608' && dca[0].investmentAmt === 172.95 && dca[0].totalPnl === 22.3);
ok('空订单返回空数组', mapDcaBots([], {}, 'spot_dca').length === 0);
ok('现货 DCA 映射为 SPOT', mapDcaBots([{ algoId: '1', state: 'running', instId: 'ETH-USDT' }], { 1: { instId: 'ETH-USDT', sz: '0.1', upl: '1.2' } }, 'spot_dca')[0].instType === 'SPOT');

const grid = mapGridBots([{ algoId: 'g1', state: 'running', instId: 'BTC-USDT-SWAP', direction: 'neutral', lever: '3' }], { g1: { instId: 'BTC-USDT-SWAP', sz: '1', avgPx: '50000', upl: '0.5' } }, 'contract_grid');
ok('网格机器人映射为 SWAP 只读行', grid.length === 1 && grid[0].instType === 'SWAP' && grid[0].source === 'exchange_bot' && grid[0].upl === 0.5);

const refresher = readFileSync(new URL('../ui/data_refresher.js', import.meta.url), 'utf8');
ok('刷新器在慢周期拉取交易所机器人写只读快照', refresher.includes('fetchExchangeBots(config)') && refresher.includes('snap.exchangeBots = cachedExchangeBots'));
const server = readFileSync(new URL('../ui/server.js', import.meta.url), 'utf8');
ok('主进程只读快照、不直接调交易所机器人 CLI', !server.includes('fetchExchangeBots('));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
