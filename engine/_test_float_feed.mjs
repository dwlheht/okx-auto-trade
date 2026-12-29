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
  mergeNewsItems, mergeNewsByPriority, parseBinanceKlines, parseCoinGlassPrice, parseBinanceTakerVolume,
  parseCoinGlassLongShortCard, parseCoinGlassTakerVolume,
  parseCoinGlassFundingList, parseCoinGlassLiquidation, parseSessionLiquidation,
  isChineseNewsTitle, parseTranslatedTitle, formatCoinGlassEthNews,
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

console.log('[7] 多源解析（Binance / CoinGlass / 多路 RSS）');
{
  const k = parseBinanceKlines([
    [1000, '1', '2', '0.5', '100', '0', '1999', '0'],
    [2000, '1', '2', '0.5', '110', '0', '2999', '0'],
  ]);
  ok('Binance K线升序取最后两根', k && Math.abs(k.pct - 10) < 1e-9, JSON.stringify(k));
  const cgPrice = parseCoinGlassPrice([
    [1700000000, '1', '2', '0', '100', '0'],
    [1700003600, '1', '2', '0', '105', '0'],
  ]);
  ok('CoinGlass 秒级K线涨跌幅', cgPrice && Math.abs(cgPrice.pct - 5) < 1e-9, JSON.stringify(cgPrice));
  const cgUnsorted = parseCoinGlassPrice([
    [1700003600, '1', '2', '0', '105', '0'],
    [1700000000, '1', '2', '0', '100', '0'],
  ]);
  ok('CoinGlass 乱序K线也按时间升序处理', cgUnsorted && Math.abs(cgUnsorted.pct - 5) < 1e-9);
  const bv = parseBinanceTakerVolume([
    [0, 0, 0, 0, 0, 0, 0, '100', 0, 0, '60'],
    [3600000, 0, 0, 0, 0, 0, 0, '200', 0, 0, '120'],
  ]);
  ok('Binance 主动买卖量（买/卖 USD）', bv && Math.abs(bv.buyUsd - 180) < 1e-9 && Math.abs(bv.sellUsd - 120) < 1e-9, JSON.stringify(bv));
  const cgls = parseCoinGlassLongShortCard({ longVolUsd: 600, shortVolUsd: 400 });
  ok('CoinGlass 24H 多空比（成交量）', cgls && Math.abs(cgls.ratio - 1.5) < 1e-9);
  const ctv = parseCoinGlassTakerVolume({ longVolUsd: 600, shortVolUsd: 400 });
  ok('CoinGlass 主动买卖量', ctv && ctv.buyUsd === 600 && ctv.sellUsd === 400);
  const cgf = parseCoinGlassFundingList([{ symbol: 'BTC', stableCoin: [
    { exName: 'Binance', instrumentId: 'BTCUSDT', fundingRate: 0.0123, nextFundingTime: 111 },
    { exName: 'OKX', instrumentId: 'BTC-USDT-SWAP', fundingRate: 0.01, nextFundingTime: 222 },
  ] }], { coin: 'BTC', instId: 'BTC-USDT-SWAP' });
  ok('CoinGlass 资金费率优先匹配 OKX 永续', cgf && cgf.instId === 'BTC-USDT-SWAP' && Math.abs(cgf.ratePct - 0.01) < 1e-12 && Math.abs(cgf.rate - 0.0001) < 1e-12 && cgf.nextFundingTime === 222, JSON.stringify(cgf));
  const cgl = parseCoinGlassLiquidation({ longLiquidationUsd: 100, shortLiquidationUsd: 50 }, { coin: 'BTC' });
  ok('CoinGlass 清算摘要（24H 多/空）', cgl && cgl.longUsd === 100 && cgl.shortUsd === 50 && cgl.totalUsd === 150 && cgl.top === null && cgl.coin === 'BTC');
  ok('CoinGlass 清算空数据返回 null', parseCoinGlassLiquidation({ longLiquidationUsd: 0, shortLiquidationUsd: 0 }) === null);
  const liqZones = summarizeLiquidations([{ instId: 'BTC-USDT-SWAP', details: [
    { bkPx: 50100, posSide: 'short', sz: 100, ts: 1798220000000 },
    { bkPx: 50200, posSide: 'short', sz: 200, ts: 1798220001000 },
    { bkPx: 48900, posSide: 'long', sz: 300, ts: 1798220002000 },
  ] }], { instId: 'BTC-USDT-SWAP', ctVal: 0.01, nowMs: 1798220003000, refPx: 49500 });
  ok('清算地图分上方/下方密集区', liqZones && liqZones.topAbove && liqZones.topAbove.side === 'short' && liqZones.topBelow && liqZones.topBelow.side === 'long' && liqZones.topAbove.price > 49500 && liqZones.topBelow.price < 49500, JSON.stringify(liqZones));
  const n1 = parseRssItems('<rss><channel><item><title>来源一 A</title><link>https://a</link><pubDate>Mon, 22 Dec 2026 08:00:00 GMT</pubDate></item><item><title>Source B</title><link>https://b</link><pubDate>Mon, 22 Dec 2026 07:00:00 GMT</pubDate></item></channel></rss>', 8, 'cn');
  const n2 = parseRssItems('<rss><channel><item><title>source b</title><link>https://b2</link><pubDate>Mon, 22 Dec 2026 09:00:00 GMT</pubDate></item><item><title>来源一 A</title><link>https://a2</link><pubDate>Mon, 22 Dec 2026 10:00:00 GMT</pubDate></item><item><title>来源二 C</title><link>https://c</link><pubDate>Mon, 22 Dec 2026 06:00:00 GMT</pubDate></item></channel></rss>', 8, 'en');
  const merged = mergeNewsItems([n1, n2], 8);
  ok('多路 RSS 合并去重（忽略大小写/链接）', merged.length === 3 && merged.every((x) => x.title), JSON.stringify(merged.map((x) => x.title)));
  ok('新闻来源标记保留', n1[0].source === 'cn' && n2[0].source === 'en');
  ok('中文标题判定：中文通过', isChineseNewsTitle('比特币突破十万美元') === true);
  ok('中文标题判定：中英混排通过', isChineseNewsTitle('BTC 现货 ETF 净流入') === true);
  ok('中文标题判定：纯英文被过滤', isChineseNewsTitle('Bitcoin hits $100k') === false);
  ok('中文标题判定：空值被过滤', isChineseNewsTitle('') === false && isChineseNewsTitle(null) === false);
  ok('翻译结果解析：正常中文译文', parseTranslatedTitle({ responseStatus: 200, responseData: { translatedText: '比特币突破 10 万美元' } }) === '比特币突破 10 万美元');
  ok('翻译结果解析：配额用尽丢弃', parseTranslatedTitle({ responseStatus: 200, quotaFinished: true, responseData: { translatedText: '比特币' } }) === '');
  ok('翻译结果解析：非 200 丢弃', parseTranslatedTitle({ responseStatus: 403, responseData: { translatedText: '比特币' } }) === '');
  ok('翻译结果解析：译文仍是英文丢弃', parseTranslatedTitle({ responseStatus: 200, responseData: { translatedText: 'Bitcoin hits 100k' } }) === '');
  ok('翻译结果解析：异常结构丢弃', parseTranslatedTitle(null) === '' && parseTranslatedTitle('x') === '');
  ok('合并按时间倒序', merged[0].ts >= merged[1].ts && merged[1].ts >= merged[2].ts);
  ok('合并 limit 生效', mergeNewsItems([n1, n2], 2).length === 2);
}

console.log('[8] 联动静态检查');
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
  ok('CoinGlass/Binance/OKX 三源已接入', refresher.includes('data-api.binance.vision') && refresher.includes('capi.coinglass.com'));
  const cgFirst = (fn) => {
    const start = refresher.indexOf('async function ' + fn + '(');
    if (start < 0) return false;
    const end = refresher.indexOf('\nasync function ', start + 1);
    const body = refresher.slice(start, end < 0 ? undefined : end);
    const cg = body.indexOf("['coinglass'");
    const okx = body.indexOf("['okx'");
    if (cg >= 0) return okx < 0 || cg < okx;
    return body.includes("cgGet('/api/futures/liquidation/today?symbol='") && !body.includes('okxGet');
  };
  ok('播报五类统计均以 CoinGlass 为主源', ['fetchLongShort', 'fetchFunding', 'fetchTakerVolume', 'fetchKlines', 'fetchLiquidation'].every(cgFirst));
  ok('CoinGlass 主源不标注、辅助源标注', client.includes("s === 'okx' ? '（OKX）'") && !client.includes("s === 'coinglass' ? '（CoinGlass）'"));
  ok('OKX 熔断与超时保护', refresher.includes('okxBlockedUntil') && refresher.includes('OKX_COOLDOWN_MS') && refresher.includes('withTimeout'));
  ok('中英文 RSS 来源与英文翻译接入', refresher.includes("url: 'https://cn.cointelegraph.com/rss'") && refresher.includes("url: 'https://cointelegraph.com/rss'") && refresher.includes('mymemory.translated.net') && refresher.includes('translateToChinese') && refresher.includes('parseTranslatedTitle') && refresher.includes('isChineseNewsTitle'));
  ok('新闻展示前再次校验中文', refresher.includes('mergeNewsByPriority(lists, NEWS_MAX_ITEMS).filter((it) => isChineseNewsTitle(it.title))'));
  const prio = mergeNewsByPriority([
    [{ title: 'CoinGlass ETH 行情', source: 'coinglass' }],
    [{ title: '币安公告一', source: 'binance' }, { title: '币安公告二', source: 'binance' }],
    [{ title: 'OKX 公告一', source: 'okx' }],
  ], 8);
  ok('新闻严格按 CoinGlass→币安→OKX 优先级合并', prio.map((x) => x.source).join(',') === 'coinglass,binance,binance,okx', JSON.stringify(prio));
  ok('新闻第一来源 CoinGlass ETH 中文消息、第二三来源币安与 OKX',
    refresher.indexOf('fetchCoinGlassEthNews()') < refresher.indexOf('fetchBinanceAnnouncements')
    && refresher.indexOf('fetchBinanceAnnouncements') < refresher.indexOf('fetchOkxAnnouncements')
    && refresher.indexOf('fetchOkxAnnouncements') < refresher.indexOf('fetchCoinTelegraphNews')
    && refresher.includes('formatCoinGlassEthNews')
    && refresher.includes('BINANCE_ANNOUNCEMENT_BASE')
    && refresher.includes('OKX_ANNOUNCEMENT_URL'));
  const ethNews = formatCoinGlassEthNews({
    ticker: { price: 1537.82, priceChangePercent: -3.59 },
    openInterest: [{ openInterest: 7087392996, oichangePercent: -4.77 }],
    liq: { longLiquidationUsd: 45368466, shortLiquidationUsd: 15724771 },
    ls: { longVolUsd: 13117988851, shortVolUsd: 13523656270 },
    stats: { volUsd: 147270324212, liquidationH24VolUsd: 321830826 },
  }, { ts: 1798475926167 });
  ok('CoinGlass ETH 行情生成全中文消息', ethNews && ethNews.source === 'coinglass' && ethNews.title.includes('ETH 现价 $1,537.82') && ethNews.title.includes('24h -3.59%') && ethNews.title.includes('多单爆仓') && ethNews.title.includes('空单爆仓') && isChineseNewsTitle(ethNews.title), JSON.stringify(ethNews));
  ok('仓位数据只读 OKX 快照', refresher.includes('readonly_snapshot-') && refresher.includes('readOpenPositions'));
  ok('无开仓币种时资金费率回退关注永续或 BTC', refresher.includes('function fundingInsts(open, watch)') && refresher.includes('fetchFunding(open, prev, watchInsts)') && refresher.includes("if (!out.length) out.push({ coin: 'BTC', instId: 'BTC-USDT-SWAP' })") && !client.includes('当前无开仓币种'));
  const sessLiq = parseSessionLiquidation('- **清算地图**：未清算合计 761.1M，多空各 50%，单档最大 41.3M；上方空单密集 50,069（29.7M）、49,769（21.2M）、50,327（20.5M）；下方多单密集 48,737（41.3M）、49,081（29.7M）、48,265（21.7M）', { ts: 1798225700000 });
  ok('解析开仓提示会话 CoinGlass 清算地图上下密集区', sessLiq && sessLiq.totalUsd === 761100000 && sessLiq.aboveLevels.length === 3 && sessLiq.belowLevels.length === 3 && sessLiq.topAbove.price === 50069 && sessLiq.topBelow.price === 48737 && sessLiq.source === 'coinglass', JSON.stringify(sessLiq));
  ok('清算地图直接取开仓提示会话并详细播报上下密集区', client.includes("zone('上方空单密集', liq.topAbove, liq.aboveLevels) + zone('下方多单密集', liq.topBelow, liq.belowLevels)") && refresher.includes('const fromSession = readBtcSessionLiquidation()') && refresher.includes('BTC_SESSION_FILE') && !refresher.includes('out.levelsSource ='));
  ok('清算地图固定只用 CoinGlass', !refresher.includes('liquidation-orders') && refresher.includes("cgGet('/api/futures/liquidation/today?symbol='") && refresher.includes("source: 'coinglass'"));
  ok('清算地图金额统一以 M 显示', client.includes('function feedMoneyM(v)') && client.includes("'$' + (n / 1e6).toFixed(1) + 'M'") && client.includes("'(' + feedMoneyM(t.usd) + ')'") && client.includes("' 24h 多单 ' + feedMoneyM(liq.longUsd) + ' / 空单 ' + feedMoneyM(liq.shortUsd)"));
}

console.log(pass + ' passed, ' + fail + ' failed');
if (fail > 0) process.exit(1);
