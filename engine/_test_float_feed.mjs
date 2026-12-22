// engine/_test_float_feed.mjs
// 悬浮窗滚动播报的纯逻辑：选项校验、RSS 解析、K线/多空比/主动买卖量/资金费率/清算地图整理。
// 纯函数，不联网、不写盘。
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FLOAT_FEED_KEYS, FLOAT_FEED_DEFAULT, normalizeFloatFeed, validateFloatFeedList,
  decodeXmlEntities, parseRssItems, parseCandles, parseTakerVolume,
  parseLongShortRatio, parseFundingRate, summarizeLiquidations,
} from './float_feed.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

let pass = 0, fail = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS', name); }
  else { fail++; console.log('  FAIL', name, extra); }
}

console.log('[1] 选项白名单与默认值');
{
  ok('六项选项齐全', FLOAT_FEED_KEYS.join(',') === 'news,longShort,funding,takerVolume,klines,liquidation', FLOAT_FEED_KEYS.join(','));
  ok('默认只显示即时大新闻', FLOAT_FEED_DEFAULT.join(',') === 'news', FLOAT_FEED_DEFAULT.join(','));
  ok('缺失回退默认', normalizeFloatFeed(undefined).join(',') === 'news');
  ok('null 回退默认', normalizeFloatFeed(null).join(',') === 'news');
  ok('非数组回退默认', normalizeFloatFeed('news').join(',') === 'news');
  ok('空数组保留（都不显示）', Array.isArray(normalizeFloatFeed([])) && normalizeFloatFeed([]).length === 0);
  ok('过滤未知项并保持顺序', normalizeFloatFeed(['klines', 'bogus', 'news', 'klines']).join(',') === 'klines,news');
  ok('保存时未知项拒绝', (() => { try { validateFloatFeedList(['news', 'bogus']); return false; } catch { return true; } })());
  ok('保存时非数组拒绝', (() => { try { validateFloatFeedList('news'); return false; } catch { return true; } })());
  ok('保存时去重', validateFloatFeedList(['news', 'klines', 'news']).join(',') === 'news,klines');
  ok('保存空数组合法', validateFloatFeedList([]).length === 0);
}

console.log('[2] XML 实体与 RSS 解析');
{
  ok('CDATA 去壳', decodeXmlEntities('<![CDATA[<b>标题</b> & 内容]]>') === '<b>标题</b> & 内容');
  ok('数字实体', decodeXmlEntities('&#20013;&#x6587;') === '中文');
  ok('命名实体', decodeXmlEntities('a &amp; b &lt;c&gt; &quot;d&quot;') === 'a & b <c> "d"');
  const xml = `<rss><channel>
    <item><title><![CDATA[微软警告 &amp; 人工智能]]></title><link>https://example.com/a</link><pubDate>Mon, 22 Dec 2026 08:00:00 GMT</pubDate></item>
    <item><title>  第二条 &lt;b&gt;新闻&lt;/b&gt;  </title><link>https://example.com/b</link></item>
    <item><title>   </title><link>https://example.com/c</link></item>
    <item><title>第三条</title><link>https://example.com/d</link><pubDate>bad-date</pubDate></item>
  </channel></rss>`;
  const items = parseRssItems(xml, 8);
  ok('跳过空标题', items.length === 3, String(items.length));
  ok('标题文本正确', items[0].title === '微软警告 & 人工智能', items[0].title);
  ok('链接正确', items[0].link === 'https://example.com/a');
  ok('日期解析', items[0].ts > 0);
  ok('坏日期为 0', items[2].ts === 0);
  ok('limit 生效', parseRssItems(xml, 1).length === 1);
  ok('坏输入返回空', parseRssItems(null).length === 0);
}

console.log('[3] K线涨跌幅');
{
  const r = parseCandles([['2', '1', '3', '0.5', '110'], ['1', '1', '2', '0.5', '100']]);
  ok('涨跌幅计算', r && Math.abs(r.pct - 10) < 1e-9 && r.close === 110 && r.prevClose === 100);
  ok('不足两根返回 null', parseCandles([['1', '1', '2', '0.5', '100']]) === null);
  ok('非数组返回 null', parseCandles(null) === null);
  ok('收盘价非法返回 null', parseCandles([['2', '1', '3', '0.5', 'x'], ['1', '1', '2', '0.5', '100']]) === null);
  ok('前收为 0 返回 null', parseCandles([['2', '1', '3', '0.5', '110'], ['1', '1', '2', '0.5', '0']]) === null);
}

console.log('[4] 主动买卖量与多空比（显式按时间倒序取最新）');
{
  const tv = parseTakerVolume([['1000', '9', '10'], ['3000', '30', '20'], ['2000', '5', '6']]);
  ok('taker 取最新', tv && tv.ts === 3000 && tv.sellUsd === 30 && tv.buyUsd === 20);
  ok('taker 空返回 null', parseTakerVolume([]) === null);
  ok('taker 坏行被过滤', parseTakerVolume([['x', '1', '2']]) === null);
  const ls = parseLongShortRatio([['100', '1.5'], ['300', '2.81'], ['200', '2']]);
  ok('多空比取最新', ls && ls.ratio === 2.81);
  ok('多空比空返回 null', parseLongShortRatio(null) === null);
}

console.log('[5] 资金费率');
{
  const f = parseFundingRate([{ instId: 'BTC-USDT-SWAP', fundingRate: '0.0001', nextFundingTime: '1797955200000', ts: '1' }]);
  ok('费率百分比', f && Math.abs(f.ratePct - 0.01) < 1e-12 && Math.abs(f.rate - 0.0001) < 1e-12, JSON.stringify(f));
  ok('币种字段保留', f && f.instId === 'BTC-USDT-SWAP');
  ok('CLI 对象兼容', Math.abs(parseFundingRate({ fundingRate: '0.0001' }).ratePct - 0.01) < 1e-12);
  ok('非法费率返回 null', parseFundingRate([{ fundingRate: 'abc' }]) === null);
  ok('空返回 null', parseFundingRate([]) === null);
}

console.log('[6] 清算地图摘要');
{
  const now = 1_000_000_000_000;
  const items = [{
    instId: 'BTC-USDT-SWAP',
    details: [
      { bkPx: '105', posSide: 'long', sz: '10', ts: String(now - 1000) },
      { bkPx: '100', posSide: 'long', sz: '20', ts: String(now - 1000) },
      { bkPx: '95', posSide: 'short', sz: '5', ts: String(now - 1000) },
      { bkPx: '90', posSide: 'long', sz: '100', ts: String(now - 48 * 3600 * 1000) }, // 超窗
    ],
  }];
  const r = summarizeLiquidations(items, { instId: 'BTC-USDT-SWAP', ctVal: 0.01, nowMs: now });
  ok('按 sz×ctVal×价 估算多单金额', r && Math.abs(r.longUsd - (10 * 0.01 * 105 + 20 * 0.01 * 100)) < 1e-9, JSON.stringify(r));
  ok('空单金额', r && Math.abs(r.shortUsd - 5 * 0.01 * 95) < 1e-9);
  ok('超窗被过滤且数量 3', r && r.count === 3);
  ok('最密集档为多单', r && r.top && r.top.side === 'long' && r.top.usd >= 0);
  ok('ctVal 缺失返回 null', summarizeLiquidations(items, { ctVal: 0, nowMs: now }) === null);
  ok('没有条目返回 null', summarizeLiquidations([], { ctVal: 0.01, nowMs: now }) === null);
  ok('instId 不匹配返回 null', summarizeLiquidations(items, { instId: 'ETH-USDT-SWAP', ctVal: 0.01, nowMs: now }) === null);
}

console.log('[7] 联动静态检查');
{
  const server = readFileSync(join(ROOT, 'ui', 'server.js'), 'utf8');
  const html = readFileSync(join(ROOT, 'ui', 'index.html'), 'utf8');
  const client = readFileSync(join(ROOT, 'client.js'), 'utf8');
  const refresher = readFileSync(join(ROOT, 'ui', 'feed_refresher.js'), 'utf8');
  ok('server 有 /api/float-feed 路由', server.includes("'/api/float-feed'"));
  ok('server 启动/停止播报子进程', server.includes('startFloatFeed') && server.includes('feedProc'));
  ok('设置页六项选项', FLOAT_FEED_KEYS.every((k) => html.includes('data-feed="' + k + '"')));
  ok('设置页保存 floatFeed', html.includes('post(\'/api/prefs\',{floatFeed:list})'));
  ok('client 轮询 float-feed', client.includes("'/api/float-feed'"));
  ok('client 折叠与滚动动画', client.includes('setCollapsed') && client.includes('okx-feed-mq'));
  ok('子进程读偏好与输出', refresher.includes('normalizeFloatFeed') && refresher.includes('float_feed'));
  ok('子进程走 okx-pilot 代理', refresher.includes('okx-pilot') && refresher.includes('pilot-cache.json'));
}

console.log(pass + ' passed, ' + fail + ' failed');
if (fail > 0) process.exit(1);
