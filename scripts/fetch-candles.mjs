#!/usr/bin/env node
// scripts/fetch-candles.mjs —— 分页拉取 OKX 历史 K 线，供离线回测/参数扫描使用。
// 只用公开行情接口（okx market candles），不碰凭据、不下单。
// 用法：node scripts/fetch-candles.mjs [instId] [bar] [days] [out]
//   instId 默认 BTC-USDT-SWAP，bar 默认 15m，days 默认 210，out 默认 data/btc-15m-210d.json

import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [instId = 'BTC-USDT-SWAP', bar = '15m', daysArg = '210', outArg = 'data/btc-15m-210d.json'] = process.argv.slice(2);
const days = Number(daysArg);
if (!Number.isFinite(days) || days <= 0) throw new Error(`days 非法：${daysArg}`);

const barMs = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1H': 36e5, '2H': 72e5, '4H': 144e5 }[bar];
if (!barMs) throw new Error(`未知 bar：${bar}`);
const need = Math.ceil(days * 864e5 / barMs);
const cutoff = Date.now() - days * 864e5;

function call(args) {
  const txt = execFileSync('okx', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const clean = txt.split('\n').filter((l) => !l.startsWith('Update available') && !l.startsWith('Run: npm')).join('\n');
  const data = JSON.parse(clean);
  if (!Array.isArray(data)) throw new Error(`返回非数组：${clean.slice(0, 200)}`);
  return data;
}

// 最新在前；OKX candles 的 after 游标 = 返回早于该 ts 的数据（往历史翻页）。
const bars = new Map();
let after = null;
let page = 0;
console.log(`拉取 ${instId} ${bar} 目标 ≥${need} 根（约 ${days} 天）…`);
while (bars.size < need) {
  const args = ['market', 'candles', instId, '--bar', bar, '--limit', '300', '--json'];
  if (after) args.push('--after', after);
  let chunk;
  try { chunk = call(args); } catch (e) { console.error(`第 ${page} 页失败：${e.message}`); break; }
  if (!chunk.length) { console.log(`第 ${page} 页空，停止`); break; }
  for (const row of chunk) bars.set(String(row[0]), row);
  const oldest = chunk.reduce((m, r) => (Number(r[0]) < m ? Number(r[0]) : m), Number(chunk[0][0]));
  if (oldest <= cutoff) { console.log(`已覆盖 ${days} 天`); break; }
  if (after && oldest >= after) { console.log('游标不再前进，停止'); break; }
  after = String(oldest);
  page += 1;
  if (page % 10 === 0) console.log(`  已翻 ${page} 页，累计 ${bars.size} 根`);
  if (page > 200) { console.error('翻页超过 200 次，强制停止'); break; }
}

// backtest.mjs 的 loadCandles 接受「最新在前」的 OKX 原始数组；按 ts 降序输出。
const sorted = [...bars.values()].sort((a, b) => Number(b[0]) - Number(a[0]));
const out = resolve(outArg);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(sorted));
const oldest = sorted[sorted.length - 1][0];
const newest = sorted[0][0];
const fmt = (t) => new Date(Number(t)).toISOString().slice(0, 16).replace('T', ' ');
console.log(`完成：${sorted.length} 根写入 ${out}`);
console.log(`跨度 ${fmt(oldest)} ~ ${fmt(newest)} UTC`);
