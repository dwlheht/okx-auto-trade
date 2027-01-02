/*
 * 浏览器半侧（DSH 设置菜单入口 + 行情浮层）。
 * 1) 在「设置」里注册一个 OKX 分区，内嵌本机 UI 服务（同源 /api/okx 反向代理）。
 * 2) 在 shell.overlay 注册一个浏览器内行情浮层：零系统依赖、跨平台、远程可用。
 *    开关状态来自面板 POST /api/float/start|stop 写的 data/float.on 标记，
 *    经 /api/state 的 float.running 下发；浮层只做只读行情展示，不下单、不读密钥。
 * 约定：factory id 必须等于包名；React 来自宿主，不重复打包。
 */

window.__ModuleLoader__.load({
  id: '@local/okx-auto-trade',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // 同源相对路径：iframe 经 DSH Web 的 /api/okx 前缀反向代理到本机 127.0.0.1:8765。
    // 用相对路径而非 127.0.0.1，远程访问（fnOS 网关 / DSH remote / 端口映射/VPN）
    // 时浏览器不会把地址解析成用户自己设备，面板始终回到承载 DSH Web 的宿主。
    const UI_URL = '/api/okx';
    // 沿用旧版桌面悬浮窗（float_watch.py）的字体：微软雅黑。
    // 之前浏览器浮层用 system-ui + 等宽 monospace，观感与旧版不一致。
    const FONT_FAMILY = '"Microsoft YaHei UI", "Microsoft YaHei", "微软雅黑", system-ui, -apple-system, "Segoe UI", sans-serif';
    // 浮层与设置页都面向中文用户：固定中文，避免浏览器语言为英文时浮层出现
    // 「Live / Demo / UPL」这类英文标识，与用户要求「用文字区分实盘和模拟盘」不一致。
    const zh = true;

    // 配置界面内嵌：iframe 载入同源面板（/api/okx/），无独立窗口、无独立进程。
    // 背景留空（transparent）而不是写死深色：DSH 亮色主题下不会突兀地出现一块黑，
    // 面板自己没起来时也不会只剩一块纯黑——下面会先探测 /api/health 再决定渲染什么。
    // 高度自适应：原来写死 560px，在高的设置面板里下方会留一大块空白。
    // 先按视口给个合理初值，加载后同源测量 iframe 内文档高度再贴合（见 Panel 里的 fit）。
    // 高度铺满设置面板：外层 flex + iframe flex:1，iframe 严格等于外层可用高度，
    // 不再用固定 px（原来 560 会在高的面板里留下半屏空白），也不按内容高度撑开
    // （那会让设置页变成一整屏超长、要滚到很远）。
    const iframe = h('iframe', {
      src: UI_URL + '/',
      style: {
        width: '100%',
        flex: '1 1 auto',
        minHeight: 520,
        border: 0,
        background: 'transparent',
        display: 'block',
      },
    });

    function Panel() {
      // loading: 正在探测面板 | ok: 面板可达，渲染 iframe | fail: 面板没起来，给提示 + 重试
      const [phase, setPhase] = React.useState('loading');
      const [err, setErr] = React.useState('');
      const [tick, setTick] = React.useState(0);

      React.useEffect(() => {
        let stop = false;
        setPhase('loading');
        setErr('');
        // 同源探测：/api/okx 经 DSH Web 反向代理到本机 8765。返回非 2xx 说明后端没起来，
        // 此时 iframe 里只会是一片空白（旧版写死深色底 → 用户看到「黑色背景窗口」）。
        fetch(UI_URL + '/api/health', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
          .then(() => { if (!stop) setPhase('ok'); })
          .catch((e) => {
            if (stop) return;
            setPhase('fail');
            setErr(String((e && e.message) || e));
          });
        return () => { stop = true; };
      }, [tick]);

      if (phase === 'ok') return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 520 } }, iframe);

      if (phase === 'fail') {
        return h(
          'div',
          {
            style: {
              maxWidth: 720, padding: '28px 24px', borderRadius: 10,
              border: '1px solid rgba(128,128,128,.35)', background: 'rgba(128,128,128,.06)',
              lineHeight: 1.75, fontSize: 13,
            },
          },
          h('div', { style: { fontWeight: 600, marginBottom: 8 } }, 'OKX 面板服务未启动'),
          h('div', { style: { opacity: 0.75 } }, `本机 127.0.0.1:8765 连不上（${err}）。`),
          h('div', { style: { opacity: 0.75, marginTop: 6 } },
            '面板是独立进程，DSH 重启不会自动拉起它。请在插件目录执行：'),
          h('pre', {
            style: {
              margin: '10px 0 0', padding: '10px 12px', borderRadius: 6,
              background: 'rgba(128,128,128,.12)', fontSize: 12, overflowX: 'auto',
            },
          }, 'cd /vol5/@appshare/fn-deepseek-harness/okx-auto-trade\nnohup node ui/server.js > ui_server.log 2>&1 &'),
          h('button', {
            onClick: () => setTick((n) => n + 1),
            style: {
              marginTop: 14, padding: '7px 18px', borderRadius: 7, cursor: 'pointer',
              border: '1px solid rgba(128,128,128,.45)', background: 'transparent',
              color: 'inherit', fontSize: 13,
            },
          }, '重新连接')
        );
      }

      return h('div', { style: { padding: '40px 24px', opacity: 0.6, fontSize: 13 } }, '正在连接面板…');
    }

    // ---------------- 浏览器内行情浮层 ----------------
    const FLOAT_REFRESH_MS = 1000;   // 浮层行情轮询间隔：价格走 OKX WebSocket 实时推送（亚秒级写快照），前端 1s 拉取即可让数字 <3s 同步显示
    // 浮层设计宽度 = 列总宽 392(144+56+48+38+62+44) + gap 15(3×5) + 左右 padding 20 = 427；
    // 不再多留右侧空白，窄屏下缩放比 = (视口宽-16)/427，比原来(462)更大 → 整体等比放大。
    const FLOAT_DESIGN_W = 427;
    const FLOAT_MIN_SCALE = 0.58;    // 缩放下限：再小字就不好读了；极窄屏仍可拖动查看
    const ORDER_KEY = 'okx-float-order-v1'; // 拖拽排序的本地持久化（纯前端，不写配置）
    const BOARDS_KEY = 'okx-float-boards-v2'; // 各板块「显示/隐藏」偏好（纯 UI，不碰交易循环/配置）
    // 用户显式「隐藏」的板块：优先级高于“有仓位自动显示”。存独立 key，避免和 v2 的默认偏好混在一起。
    const HIDDEN_KEY = 'okx-float-boards-hidden-v1';
    const DEFAULT_HIDDEN = { live: false, demo: false, contractMartingale: false, spotMartingale: false };
    function loadHiddenBoards() {
      try {
        const a = JSON.parse(localStorage.getItem(HIDDEN_KEY) || '{}');
        const out = { ...DEFAULT_HIDDEN };
        for (const k of BOARD_KEYS) if (typeof a[k] === 'boolean') out[k] = a[k];
        return out;
      } catch (_) {
        return { ...DEFAULT_HIDDEN };
      }
    }
    const BOARD_KEYS = ['live', 'demo', 'contractMartingale', 'spotMartingale'];
    // 右上角两个机器人板块默认不选中；实盘/模拟盘默认选中。
    // 用 v2 key 隔离 v1 旧偏好（v1 里四个默认全开），避免老用户被旧值强行打开。
    const DEFAULT_BOARDS = { live: true, demo: true, contractMartingale: false, spotMartingale: false };

    function loadBoards() {
      try {
        const a = JSON.parse(localStorage.getItem(BOARDS_KEY) || '{}');
        const out = {};
        for (const k of BOARD_KEYS) out[k] = typeof a[k] === 'boolean' ? a[k] : DEFAULT_BOARDS[k];
        return out;
      } catch (_) {
        return { ...DEFAULT_BOARDS };
      }
    }
    function loadOrder() {
      try { const a = JSON.parse(localStorage.getItem(ORDER_KEY) || '[]'); return Array.isArray(a) ? a : []; }
      catch (_) { return []; }
    }
    function sortByOrder(list, order) {
      const rank = (id) => { const i = order.indexOf(id); return i < 0 ? 1e9 : i; };
      return [...list].sort((a, b) => rank(a.instId) - rank(b.instId));
    }

    // 滚动播报文本：把已勾选的各类公开数据拼成一条跑马灯文本。
    // 多币种资金费率按币种逐条显示并标注币种；K线按「周线/日线/4H/1H」顺序。
    function feedMoney(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      const abs = Math.abs(n);
      if (abs >= 1e8) return '$' + (n / 1e8).toFixed(2) + '亿';
      if (abs >= 1e4) return '$' + (n / 1e4).toFixed(1) + '万';
      return '$' + n.toFixed(0);
    }
    function feedMoneyM(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      const abs = Math.abs(n);
      if (abs >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
      if (abs >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
      return '$' + n.toFixed(0);
    }
    function feedTime(ts) {
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) return '';
      const d = new Date(n + 8 * 3600 * 1000);
      const p = (x) => String(x).padStart(2, '0');
      return p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
    }
    function feedPct(v) {
      const n = Number(v);
      if (!Number.isFinite(n)) return '—';
      return (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
    }
    function buildFeedText(feed) {
      if (!feed || typeof feed !== 'object') return '';
      const sel = Array.isArray(feed.selected) ? feed.selected : ['news'];
      const parts = [];
      // 主源 CoinGlass 不标注；辅助源 Binance / OKX 与混源标注，便于识别口径变化。
      const srcTag = (s) => s === 'binance' ? '（Binance）' : s === 'okx' ? '（OKX）' : s === 'mixed' ? '（多源）' : '';
      if (sel.includes('news') && Array.isArray(feed.news)) {
        for (const it of feed.news.slice(0, 5)) {
          const t = String((it && it.title) || '').trim();
          if (t) parts.push('新闻：' + t + (it && it.source === 'binance' ? '（币安）' : it && it.source === 'okx' ? '（OKX）' : ''));
        }
      }
      if (sel.includes('longShort') && feed.longShort) {
        const ls = feed.longShort;
        if (Number.isFinite(Number(ls.ratio))) {
          parts.push('24H多空比 ' + (ls.coin || '') + ' ' + Number(ls.ratio).toFixed(2) + srcTag(ls.source));
        }
      }
      if (sel.includes('funding') && Array.isArray(feed.funding)) {
        for (const f of feed.funding) {
          if (!f) continue;
          const pct = (Number(f.ratePct) >= 0 ? '+' : '') + Number(f.ratePct).toFixed(4) + '%';
          const t = feedTime(f.nextFundingTime);
          parts.push('资金费率 ' + (f.coin || '') + ' ' + pct + (t ? '（下次 ' + t + '）' : '') + srcTag(f.source));
        }
      }
      if (sel.includes('takerVolume') && feed.takerVolume) {
        const tv = feed.takerVolume;
        const buy = Number(tv.buyUsd);
        const sell = Number(tv.sellUsd);
        const total = buy + sell;
        const buyShare = total > 0 ? (buy / total * 100).toFixed(1) + '%' : '—';
        parts.push('主动买卖 ' + (tv.coin || '') + ' 24H 买 ' + feedMoney(buy) + ' / 卖 ' + feedMoney(sell) + '（买占 ' + buyShare + '）' + srcTag(tv.source));
      }
      if (sel.includes('klines') && feed.klines && feed.klines.bars) {
        const b = feed.klines.bars;
        const segs = [];
        for (const [k, label] of [['1W', '周线'], ['1D', '日线'], ['4H', '4H'], ['1H', '1H']]) {
          if (b[k] !== undefined && b[k] !== null) segs.push(label + ' ' + feedPct(b[k]));
        }
        if (segs.length) parts.push('K线 ' + (feed.klines.coin || '') + ' ' + segs.join(' / ') + srcTag(feed.klines.source));
      }
      if (sel.includes('liquidation') && feed.liquidation) {
        const liq = feed.liquidation;
        const fmtLevels = (list) => (list || []).slice(0, 3).map((t) =>
          Number(t.price).toLocaleString('en-US', { maximumFractionDigits: 2 }) + '(' + feedMoneyM(t.usd) + ')'
        ).join(' / ');
        let s = '清算地图 ' + (liq.coin || '') + ' 24h 多单 ' + feedMoneyM(liq.longUsd) + ' / 空单 ' + feedMoneyM(liq.shortUsd);
        const zone = (label, t, list) => {
          const detail = fmtLevels(list && list.length ? list : (t ? [t] : []));
          return detail ? ' · ' + label + ' ' + detail : '';
        };
        s += zone('上方空单密集', liq.topAbove, liq.aboveLevels) + zone('下方多单密集', liq.topBelow, liq.belowLevels);
        if (!liq.aboveLevels && !liq.belowLevels && liq.top && Number.isFinite(Number(liq.top.usd))) {
          s += zone('最密集区', liq.top, [liq.top]);
        }
        parts.push(s + (liq.from === 'btc-session' ? '（CoinGlass ' + feedTime(liq.ts) + '）' : srcTag(liq.source)));
      }
      return parts.join('　◆　');
    }

    function FloatWidget() {
      const [on, setOn] = React.useState(false);       // 开关是否打开
      const [rows, setRows] = React.useState([]);       // 统一行（关注 ∪ 持仓，每行含行情 + 持仓字段，已按自定义顺序）
      const [quotes, setQuotes] = React.useState([]);   // 只有关注币的行情（两盘板块共用，位置按自定义顺序）
      const [orderTick, setOrderTick] = React.useState(0); // 行序变化时触发重渲染
      const [market, setMarket] = React.useState(null); // /api/quotes 的 market 视图（四个机器人板块用）
      // 视口宽度：手机/窄屏下浮层等比缩放适配。DSH 主页面有 viewport width=device-width，
      // 手机浏览器内 window.innerWidth 是真实 CSS 像素屏宽，据此检测窄屏最可靠（比 UA 准）。
      const [vpW, setVpW] = React.useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1200));
      React.useEffect(() => {
        const onResize = () => {
          const w = window.innerWidth;
          setVpW(w);
          // 横竖屏切换/窗口缩放后，若已手动拖过浮层，把 x 夹回新视口内，避免越界抓不到。
          setPos((p) => {
            if (p.x == null) return p;
            const s = Math.max(FLOAT_MIN_SCALE, Math.min(1, (w - 16) / FLOAT_DESIGN_W));
            const maxX = Math.max(0, w - FLOAT_DESIGN_W * s - 8);
            return { ...p, x: Math.max(0, Math.min(maxX, p.x)) };
          });
        };
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
      }, []);
      const [pos, setPos] = React.useState({ x: null, y: 96 }); // 右上角为基准；x=null 表示贴右
      const [uplSum, setUplSum] = React.useState({ total: 0, has: false }); // 全部持仓的未实现总盈亏（右上角关闭钮左侧显示）
      const drag = React.useRef(null);        // 标题栏拖动
      const suppressToggleClick = React.useRef(false); // 拖动结束后抑制那次补发的 click，避免误展开
      // 双盘持仓：每盘只保留 program(程序仓) 桶；手动仓一律不显示（2026-12-03 用户要求）。
      const emptyBucket = () => ({ program: [], manual: [] });
      const [dualPos, setDualPos] = React.useState({ live: emptyBucket(), demo: emptyBucket() });
      // 两盘交易循环是否各自在运行（来自 /api/state 的 loops.tradeLive / loops.tradeDemo），
      // 只读展示用：运行中且空仓时，点「实」「虚」也能看到「运行中·暂无仓位」的空板，
      // 不再像「点不动」；循环未启动且空仓时点按钮仍不出空窗口。
      const [loopRunning, setLoopRunning] = React.useState({ live: false, demo: false });
      // 各盘板块「显示/隐藏」偏好（纯 UI：只决定浮层里显不显示该盘行情，不碰交易循环）。
      const [showBoard, setShowBoard] = React.useState(loadBoards);
      // 显式隐藏的板块（优先于“有仓位自动显示”）：点一次合马/现马 = 隐藏；
      // 再点一次 = 恢复显示；偏好存在 localStorage，刷新与重启都保持。
      const [hiddenBoards, setHiddenBoards] = React.useState(loadHiddenBoards);
      // 实盘/模拟盘板块：有仓位，或该盘交易循环单独在运行时，点「实」「虚」才显示窗口；
      // 两盘都空仓且循环未启动时点按钮不出空窗口。
      // 过滤口径与 boardRows/boardUpl 一致：pos !== 0 且按程序/手动桶归属。
      const dualHasPos = (k) => {
        const b = dualPos[k] || {};
        const valid = (l, isProgram) => (Array.isArray(l) ? l : []).some((p) => {
          if (!p || Number(p.pos) === 0) return false;
          if (isProgram) return (p.source || (p.clOrdId ? 'program' : 'manual')) === 'program';
          return String(p.source || '').toLowerCase() === 'manual';
        });
        return valid(b.program, true) || valid(b.manual, false);
      };
      // 机器人板块显示有仓位的币种（含程序仓与 OKX 交易所侧机器人仓）；未开仓且按钮未选中时隐藏。
      const botHasPos = (k) => {
        const d = market && market[k];
        return !!(d && ((Array.isArray(d.positions) && d.positions.length > 0)
          || (Array.isArray(d.exchangeBots) && d.exchangeBots.length > 0)));
      };
      const dualRunning = (k) => !!loopRunning[k];
      // 统一的板块显隐判定：显式隐藏优先；实盘/模拟盘须有仓位或本盘循环正在运行。
      const boardShown = (k) => {
        if (hiddenBoards[k]) return false;
        if (k === 'live' || k === 'demo') return !!(showBoard[k] && (dualHasPos(k) || dualRunning(k)));
        return !!(showBoard[k] || botHasPos(k));
      };
      // 无仓位板块的 5 秒临时弹窗：点「实」「虚」或选中无仓位机器人板块时短暂显示，
      // 5 秒后自动消失，避免空仓时一直占着窗口；有仓位的板块照常常驻。
      const [emptyFlash, setEmptyFlash] = React.useState({});
      const emptyFlashTimer = React.useRef(null);
      const flashEmpty = (pid) => {
        setEmptyFlash((f) => ({ ...f, [pid]: true }));
        if (emptyFlashTimer.current) clearTimeout(emptyFlashTimer.current);
        emptyFlashTimer.current = setTimeout(() => setEmptyFlash({}), 5000);
      };
      React.useEffect(() => () => {
        if (emptyFlashTimer.current) clearTimeout(emptyFlashTimer.current);
      }, []);
      // 首次加载无板块时的提示只显示 5 秒；点击按钮的空仓反馈由 emptyFlash 负责。
      const [bothHiddenHint, setBothHiddenHint] = React.useState(false);
      React.useEffect(() => {
        const timer = setTimeout(() => setBothHiddenHint(true), 5000);
        return () => clearTimeout(timer);
      }, []);
      // 本次会话内手动点了「隐藏浮层」：只影响显示，不写后端 float.on。
      // 轮询据此不再把浮层拉回来；刷新页面后标记消失，浮层照常出现。
      const hiddenByMe = React.useRef(false);
      // 悬浮窗滚动播报窗口（即时新闻/多空比/资金费率/主动买卖量/K线/清算地图）。
      const [feed, setFeed] = React.useState(null);
      const [collapsed, setCollapsed] = React.useState(false); // 「显示行情」点一下折叠，再点展开
      const orderRef = React.useRef(loadOrder()); // 行显示顺序（instId[]）
      const rowDrag = React.useRef(null);     // 行排序拖动源索引

      // 关注 + 仓位置为一份统一列表：每个关注的币带持仓标记；持仓但没关注的币补一行
      // （无行情，价格/涨跌列显示 —）。纯本地，无网络。
      const applyQuotes = React.useCallback((q, pf) => {
        if (!q) return;
        // 持仓按标的归组（对冲模式下同一标的可能多空两侧都持有，故存数组）。
        const posMap = {};
        if (pf && Array.isArray(pf.positions)) {
          for (const p of pf.positions) {
            if (!p || Number(p.pos) === 0) continue;
            const k = String(p.instId).toUpperCase();
            (posMap[k] = posMap[k] || []).push(p);
          }
        }
        // 全部持仓的未实现总盈亏（含未关注的补行仓位），供右上角「总盈亏」显示。
        let ut = 0, uh = false;
        if (pf && Array.isArray(pf.positions)) {
          for (const p of pf.positions) {
            if (p && Number(p.pos) !== 0) { uh = true; if (typeof p.upl === 'number') ut += p.upl; }
          }
        }
        setUplSum({ total: ut, has: uh });
        // 悬浮窗行情池：关注 + 交易目标 + 主流看板 + 持仓行情（后端 positionQuotes）。
        // 持仓币不在关注/主流列表时（如 ETH），也要有最新价与涨跌，不能显示 null。
        const quotePool = [];
        const poolSeen = new Set();
        for (const list of [q.custom, q.confirmed, q.board, q.positionQuotes]) {
          if (!Array.isArray(list)) continue;
          for (const x of list) {
            if (!x || !x.ok) continue;
            const k = String(x.instId || '').toUpperCase();
            if (!k || poolSeen.has(k)) continue;
            poolSeen.add(k);
            quotePool.push(x);
          }
        }
        const quoteById = new Map(quotePool.map((x) => [String(x.instId).toUpperCase(), x]));
        const watched = (Array.isArray(q.custom) ? q.custom.filter((x) => x && x.ok) : [])
          .map((x) => ({ ...x, __pos: posMap[String(x.instId).toUpperCase()] || [] }));
        const seen = new Set(watched.map((x) => String(x.instId).toUpperCase()));
        const extra = Object.keys(posMap)
          .filter((k) => !seen.has(k))
          .map((k) => {
            const p = posMap[k][0];
            const qq = quoteById.get(String(p.instId).toUpperCase());
            return {
              instId: p.instId, ok: true,
              last: qq && typeof qq.last === 'number' ? qq.last : null,
              changePct: qq && typeof qq.changePct === 'number' ? qq.changePct : null,
              __pos: posMap[k],
            };
          });
        setRows(sortByOrder(watched.concat(extra).slice(0, 50), orderRef.current));
        setQuotes(quotePool);
        setMarket(q.market && typeof q.market === 'object' ? q.market : null);
      }, []);

      // 单独拉行情 + 持仓 + 程序仓位（供瞬时开关消息用）。
      const refreshRows = React.useCallback(async () => {
        try {
          const [q, pf] = await Promise.all([
            fetch(UI_URL + '/api/quotes').then((r) => (r.ok ? r.json() : null)),
            fetch(UI_URL + '/api/positions').then((r) => (r.ok ? r.json() : null)),
          ]);
          applyQuotes(q, pf);
        } catch (e) { /* 面板未启动时不打扰 */ }
      }, [applyQuotes]);

      // 双盘持仓：从 /api/positions/dual 获取实盘+模拟盘两份，各自带 mode 标识
      const fetchDualPositions = React.useCallback(async () => {
        try {
          const r = await fetch(UI_URL + '/api/positions/dual', { credentials: 'omit' });
          if (!r.ok) return;
          const { live: livePos, demo: demoPos } = await r.json();
          setDualPos({
            live: { program: livePos.positions || [], manual: livePos.manual || [] },
            demo: { program: demoPos.positions || [], manual: demoPos.manual || [] },
          });
        } catch (e) { /* 静默忽略，不打扰主流程 */ }
      }, []);

      // 轮询开关状态 + 行情 + 持仓 + 双盘持仓。同源请求，带 x-okx-ui 头（面板 POST 校验，GET 不校验）。
      React.useEffect(() => {
        let alive = true;
        let timer = null;
        const tick = async () => {
          try {
            // 开关、行情、持仓、程序仓位四路并行一次往返，不再串行多趟等待。
            const [s, q, pf, dp] = await Promise.all([
              fetch(UI_URL + '/api/state').then((r) => (r.ok ? r.json() : null)),
              fetch(UI_URL + '/api/quotes').then((r) => (r.ok ? r.json() : null)),
              fetch(UI_URL + '/api/positions').then((r) => (r.ok ? r.json() : null)),
              fetch(UI_URL + '/api/positions/dual').then((r) => (r.ok ? r.json() : null)),
            ]);
            // hiddenByMe：本次会话手动隐藏后不再被轮询拉回（但不动后端 float.on，
            // 也不碰任何交易设置）。刷新页面即失效，浮层照常出现。
            const enabled = !!(s && s.float && s.float.running) && !hiddenByMe.current;
            setOn(enabled);
            if (s) setLoopRunning({
              live: !!(s.loops ? s.loops.tradeLive : s.running && s.running.live),
              demo: !!(s.loops ? s.loops.tradeDemo : s.running && s.running.demo),
            });
            if (enabled) {
              applyQuotes(q, pf);
              setDualPos(dp
                ? {
                    live: { program: dp.live.positions || [], manual: dp.live.manual || [] },
                    demo: { program: dp.demo.positions || [], manual: dp.demo.manual || [] },
                  }
                : { live: emptyBucket(), demo: emptyBucket() });
            }
          } catch (e) { /* 面板未启动时不打扰 */ }
          if (alive) timer = setTimeout(tick, FLOAT_REFRESH_MS);
        };
        tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [refreshRows, fetchDualPositions]);

      // 瞬时开关：iframe 设置页点「开启/关闭」后 postMessage 过来，立即生效，
      // 不再等 5s 轮询。打开时顺手拉一次行情；关闭时清空。
      React.useEffect(() => {
        const onMsg = (ev) => {
          if (ev.origin !== location.origin || !ev.data || ev.data.type !== 'okx-float-now') return;
          const enabled = !!ev.data.on;
          hiddenByMe.current = false;   // 设置页的开关是显式意图，覆盖本次的手动隐藏
          setOn(enabled);
          if (enabled) refreshRows(); else setRows([]);
          // 把下一次轮询稍微推迟，避免刚操作完又立刻拉一遍
        };
        window.addEventListener('message', onMsg);
        return () => window.removeEventListener('message', onMsg);
      }, [refreshRows]);

      // 滚动播报数据：子进程每 15s 刷新写 data/float_feed.json，这里每 5s 拉一次即可。
      React.useEffect(() => {
        if (!on) return undefined;
        let alive = true;
        let timer = null;
        const tick = async () => {
          try {
            const r = await fetch(UI_URL + '/api/float-feed', { cache: 'no-store' });
            if (r.ok) {
              const j = await r.json();
              if (alive) setFeed(j);
            }
          } catch (_) { /* 面板未启动时不打扰 */ }
          if (alive) timer = setTimeout(tick, 5000);
        };
        tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
      }, [on]);

      // 行拖拽排序：重排顺序并持久化；立即更新本地 rows，不等下次轮询。
      const onRowDrop = (idx) => (e) => {
        e.preventDefault();
        const from = rowDrag.current;
        rowDrag.current = null;
        if (from == null || from === idx) return;
        const next = [...rows];
        const [moved] = next.splice(from, 1);
        next.splice(idx, 0, moved);
        orderRef.current = next.map((r) => r.instId);
        try { localStorage.setItem(ORDER_KEY, JSON.stringify(orderRef.current)); } catch (_) {}
        setRows(next);
      };

      // 拖动浮层：用 window 级监听，不依赖 setPointerCapture（某些宿主会静默失败，
      // 导致指针一移出标题栏拖动就断）。拖柄 = 控制栏 + 两个板块头部（按钮除外），
      // 指针按在浮层任意非交互空白区都能拖，整块始终留在程序窗口内。
      const onFloatDragStart = (e) => {
        if (e.button !== 0) return;
        // 按钮/开关是交互控件，不抢它们的点击
        if (e.target.closest('button, input, select, a')) return;
        const box = e.currentTarget.closest('[data-okx-float]');
        if (!box) return;
        // getBoundingClientRect 返回的是 transform 缩放后的实际视觉尺寸，
        // 夹取边界用它才准（缩放后浮层变窄，可拖范围随之变大）。
        const r = box.getBoundingClientRect();
        drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height, sx: e.clientX, sy: e.clientY, moved: false };
        e.preventDefault();
      };
      // 折叠后「显示行情」按钮是唯一可见控件，按住它也能拖动浮层；
      // 不调用 preventDefault，短按仍会触发 click 展开，移动超过阈值则抑制那次 click。
      const onToggleDragStart = (e) => {
        if (!collapsed || e.button !== 0) return;
        const box = e.currentTarget.closest('[data-okx-float]');
        if (!box) return;
        const r = box.getBoundingClientRect();
        drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height, sx: e.clientX, sy: e.clientY, moved: false };
      };
      React.useEffect(() => {
        const move = (e) => {
          const d = drag.current;
          if (!d) return;
          if (!d.moved && Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) > 4) {
            d.moved = true;
            suppressToggleClick.current = true;
          }
          // 按浮层实际宽高夹取，保证整块（含标题栏）始终留在程序窗口内，
          // 不会像旧版那样往下拖出窗口后抓不到。
          const maxX = Math.max(0, window.innerWidth - (d.w || 470));
          const maxY = Math.max(0, window.innerHeight - (d.h || 40));
          const x = Math.max(0, Math.min(maxX, e.clientX - d.dx));
          const y = Math.max(0, Math.min(maxY, e.clientY - d.dy));
          setPos({ x, y });
        };
        const up = () => {
          const d = drag.current;
          drag.current = null;
          if (d && d.moved) setTimeout(() => { suppressToggleClick.current = false; }, 0);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
        return () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
        };
      }, []);

      if (!on) return null;

      // 窄屏等比缩放：视口宽不足容纳设计宽度时，按 (视口宽-边距)/设计宽 缩小，
      // 下限 FLOAT_MIN_SCALE 保证字号仍可读；桌面端 uiScale=1 与原来完全一致。
      const uiScale = Math.max(FLOAT_MIN_SCALE, Math.min(1, (vpW - 16) / FLOAT_DESIGN_W));
      const pinRight = pos.x === null; // 贴右（未拖过）vs 已拖到具体 x
      // 贴右时以右上角为变换原点，缩放后右边缘仍贴视口右侧；拖过后以左上角为原点，
      // 坐标与拖拽夹取一致，不会出现缩放后位置跳变。
      const maxX = Math.max(0, vpW - FLOAT_DESIGN_W * uiScale - 8);
      // 折叠态宽度是 fit-content（仅「显示行情」按钮），允许贴到视口任意位置；
      // 展开态才按完整浮层宽度夹取。拖动时 move 已按实际宽高夹取，不会越界。
      const leftPx = pinRight ? undefined : (collapsed ? Math.max(0, pos.x) : Math.max(0, Math.min(maxX, pos.x)));
      // 外层只负责定位与字体；边框/背景/圆角都下放到每个板块（两个板块各是一份原窗口样式）。
      const boxStyle = {
        position: 'fixed',
        top: pos.y,
        ...(pinRight ? { right: 16 } : { left: leftPx, right: 'auto' }),
        zIndex: 60,
        width: FLOAT_DESIGN_W,
        transform: `scale(${uiScale})`,
        transformOrigin: pinRight ? 'top right' : 'top left',
        color: '#e8eaf0',
        font: `12px/1.5 ${FONT_FAMILY}`,
        userSelect: 'none',
      };
      // 原窗口外观：每个板块复制一份
      const boardStyle = {
        background: 'rgba(18,22,28,.96)',
        border: '1px solid #2b323d',
        borderRadius: 10,
        boxShadow: '0 8px 30px rgba(0,0,0,.55)',
        backdropFilter: 'blur(6px)',
        overflow: 'hidden',
      };
      const headStyle = {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        // 左侧「实盘/模拟盘」文字左移：左内边距 10→4（用户 2026-12-21 要求）
        padding: '6px 10px 6px 4px', cursor: 'move', touchAction: 'none',
        borderBottom: '1px solid #232a34',
      };
      const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 }));
      // 价格专用格式：按量级固定小数位（>=10 两位、>=0.01 四位、更小六位），
      // 与面板「我的仓位」的开仓价口径一致；不再把 83.203962 原样摊成六位。
      const pxFmt = (n) => {
        if (n == null) return '—';
        const v = Number(n);
        if (!Number.isFinite(v)) return '—';
        const a = Math.abs(v);
        const d = a >= 10 ? 2 : (a >= 0.01 ? 4 : 6);
        return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
      };
      const pct = (n) => (n == null ? '—' : (n >= 0 ? '+' : '') + Number(n).toFixed(2) + '%');
      // 期权 instId 太长（ETH-USD-261225-2000-C），浮层列宽只有 116px，缩成 ETH-1225-2000C；
      // 交割保持原样（BTC-USD-261225，14 字符正好放下）；永续/现货原样。
      const dispName = (id) => {
        const s = String(id || '').toUpperCase();
        const opt = /^(.*?)-(?:USD|USDT)-(\d{6})-(\d+)-([CP])$/.exec(s);
        if (opt) return `${opt[1]}-${opt[2].slice(2)}-${opt[3]}${opt[4]}`;
        return s;
      };
      // 「我的仓位」区块辅助：程序仓位（台账）的最新价从已渲染的关注/持仓行里取，不额外发请求。

      // ---- 双盘展示 ----
      // 每个板块 = 原窗口样式复制一份（头部 + 该盘列表）：上=实盘，下=模拟盘。
      // 板块只用文字标识盘别（「实盘」「模拟盘」徽标 + 头部文字），不靠颜色区分数据来源。
      // bucket: 'program'（程序仓，默认）；'manual'（手动仓，仅当设置页勾选「显示手动仓」时后端才返回）。
      const boardRows = (modeKey, bucket = 'program') => {
        const bucketObj = dualPos[modeKey] || {};
        const posList = bucket === 'manual'
          ? (Array.isArray(bucketObj.manual) ? bucketObj.manual : [])
          : (Array.isArray(bucketObj.program) ? bucketObj.program : []);
        const posMap = {};
        for (const p of posList) {
          if (!p || Number(p.pos) === 0) continue;
          // 兼容旧版数据结构：若后端还没分桶（返回的是平铺数组），按 source/clOrdId 归到程序仓。
          if (bucket === 'program') {
            const src = p.source || (p.clOrdId ? 'program' : 'manual');
            if (src !== 'program') continue;
          } else if (String(p.source || '').toLowerCase() !== 'manual') {
            continue;
          }
          const k = String(p.instId).toUpperCase();
          (posMap[k] = posMap[k] || []).push(p);
        }
        // 列表 = 只显示有持仓的币（用户 2026-12-21 要求：未持仓的不显示）。
        // 关注列表外的程序仓（例如刚改了关注）也补上，避免漏掉自己的仓。
        // 一行 = 一笔仓。同一个币如果同时持多和空（allowHedge），就展开成两行：
        // 多单一行（币名红）、空单一行（币名绿），两行各自显示自己的开仓价与浮盈。
        const baseRows = [];
        for (const q of (Array.isArray(quotes) ? quotes : [])) {
          const ps = posMap[String(q.instId).toUpperCase()] || [];
          if (ps.length === 0) continue; // 未持仓的币不进列表（不再显示无仓的价格监控行）
          for (const p of ps) {
            baseRows.push({ ...q, __pos: [p], __side: String(p.posSide || '').toLowerCase() });
          }
        }
        const seen = new Set(baseRows.map((x) => String(x.instId).toUpperCase()));
        const extraRows = [];
        for (const k of Object.keys(posMap).filter((k) => !seen.has(k))) {
          for (const p of posMap[k]) {
            extraRows.push({ instId: p.instId, ok: true, last: null, changePct: null, __pos: [p], __side: String(p.posSide || '').toLowerCase() });
          }
        }
        return sortByOrder(baseRows.concat(extraRows).slice(0, 50), orderRef.current);
      };
      const boardUpl = (modeKey, bucket = 'program') => {
        const bucketObj = dualPos[modeKey] || {};
        const l = bucket === 'manual'
          ? (Array.isArray(bucketObj.manual) ? bucketObj.manual : [])
          : (Array.isArray(bucketObj.program) ? bucketObj.program : []);
        let t = 0, has = false;
        for (const p of l) {
          if (!p || Number(p.pos) === 0) continue;
          // 每桶只统计自己那类仓的盈亏；程序桶兼容旧数据按 source/clOrdId 判定。
          if (bucket === 'program') {
            const src = p.source || (p.clOrdId ? 'program' : 'manual');
            if (src !== 'program') continue;
          } else if (String(p.source || '').toLowerCase() !== 'manual') {
            continue;
          }
          has = true; t += Number(p.upl) || 0;
        }
        return { total: t, has };
      };
      const onRowDropIn = (modeKey) => (idx) => (e) => {
        e.preventDefault();
        const from = rowDrag.current;
        rowDrag.current = null;
        if (from == null || from === idx) return;
        const cur = boardRows(modeKey);
        const next = [...cur];
        const [moved] = next.splice(from, 1);
        if (!moved) return;
        next.splice(idx, 0, moved);
        orderRef.current = next.map((r) => r.instId);
        try { localStorage.setItem(ORDER_KEY, JSON.stringify(orderRef.current)); } catch (_) {}
        setOrderTick((t) => t + 1);
      };

      const rowNode = (r, idx, modeKey) => {
        const up = Number(r.changePct) > 0;
        const down = Number(r.changePct) < 0;
        const color = up ? '#f6465d' : down ? '#2ebd85' : '#c8ced8';
        const pp = Array.isArray(r.__pos) ? r.__pos : [];
        const holding = pp.length > 0;
        const isLong = pp.some((p) => /long/i.test(String(p.posSide)));
        const isShort = pp.some((p) => /short/i.test(String(p.posSide)));
        // 方向不再单独占一列文字：币名颜色就是方向信号——多=红 / 空=绿 / 无仓位=白。
        // 机器人行（马丁格尔）：按方向（多红/空绿）。
        // 同币种多空并存时展开成两行，每行只带自己那一条，所以这里不会再出现「双向」。
        const isExchangeBot = /_x$/.test(modeKey);
        // 合约马丁格尔的交易所机器人行：第2列显示开仓均价、第3列显示止盈价（对应专属表头）。
        const isContractMartingaleEx = isExchangeBot && String(r.botType || '') === 'CONTRACT_MARTINGALE';
        const isBotRow = !!r.botType || isExchangeBot;
        const botGrid = /GRID$/.test(String(r.botType || ''));
        const botSide = String(r.botPosSide || pp[0]?.direction || '').toLowerCase();
        const posColor = isBotRow
          ? (botGrid ? '#b07a45' : (botSide === 'short' ? '#2ebd85' : '#f6465d'))
          : (!holding ? '#e8eaf0' : isLong ? '#f6465d' : '#2ebd85');
        // 本金列优先显示交易所当前占用保证金（App 持仓页口径：实盘 imr / 模拟盘 margin），
        // 与 OKX APP 逐笔对齐；交易所没给这个字段时回退到固定开仓本金 principal（
        // 各笔开仓名义之和 ÷ 最终杠杆，用户 2026-12-04 口径：倍数一样逐笔相加、
        // 倍数不一样换算成最终倍数），再退回 notionalUsd/lever 兜底。
        const principal = pp.reduce((a, p) => {
          const exMargin = Number(p.exchangeMargin);
          if (Number.isFinite(exMargin) && exMargin > 0) return a + exMargin;
          const apiPrincipal = Number(p.principal);
          if (Number.isFinite(apiPrincipal) && apiPrincipal > 0) return a + apiPrincipal;
          const n = Number(p.notionalUsd ?? p.notional) || 0;
          const lv = Number(p.lever) || 0;
          return a + (n > 0 && lv > 0 ? n / lv : (Number(p.margin) || 0));
        }, 0);
        const hasMargin = pp.length > 0 && principal > 0;
        const marginText = hasMargin ? principal.toFixed(principal < 10 ? 3 : 2) : '—';
        // 开仓价取交易所实仓快照（多空并存时取已有仓里第一个有效值，用户 2027-01-01 要求）。
        const avgPx = pp.find((p) => Number(p.avgPx) > 0)?.avgPx ?? null;
        const avgText = pxFmt(avgPx);
        const upl = pp.reduce((a, p) => a + (Number(p.upl) || 0), 0);
        const uplColor = !holding ? '#5a6270' : (upl >= 0 ? '#f6465d' : '#2ebd85');
        const isOpt = /-[CP]$/.test(String(r.instId || ''));
        // 分仓合约标识：OKX 分仓模式下一个 posId = 一个独立分仓合约，行 key 必须带上它
        // （同 instId+posSide 多个分仓时否则 React key 冲突）。
        const subPosId = (pp.length === 1 && pp[0] && pp[0].posId != null && String(pp[0].posId) !== '')
          ? String(pp[0].posId) : '';
        // 来源标签：有仓的行在币名后显示「手动」/「程序」文字，替代原来的分仓 #ID。
        // 来源由 board 传入的 modeKey 决定：手动仓行带 _m 后缀（live_m/demo_m），程序仓行不带。
        // 价格监控行（无仓，__pos 为空）不显示标签。subPosId 仍用于 React key 区分多分仓。
        const isManual = /_m$/.test(modeKey);
        const srcTag = holding
          ? (isExchangeBot ? (zh ? '手' : 'M') : (isManual ? (zh ? '手' : 'M') : (zh ? '程' : 'P')))
          : '';
        // 只有实盘/模拟盘板块的行可拖动排序；机器人板块是行情列表，不参与持仓排序。
        const draggableRow = /^(live|demo)(_m)?$/.test(modeKey);
        const tooltip = holding
          ? (isExchangeBot ? (zh ? 'OKX 交易所侧机器人，请在 OKX 网页/App 管理\n' : 'OKX exchange bot\n') : '')
            + pp.map((p) => `${p.instId} ${/long/i.test(String(p.posSide)) ? (zh ? '多' : 'L') : (zh ? '空' : 'S')} ${p.pos} 张 · ${zh ? '开仓' : 'avg'} ${pxFmt(p.avgPx)} · ${zh ? '名义' : 'notional'} ${fmt(p.notionalUsd ?? p.notional)} USDT${p.posId ? ` · ${zh ? '分仓' : 'pos'} ${p.posId}` : ''}`).join(' / ')
          : (isOpt
            ? (zh ? `${r.instId}\n期权买方权利金：价格以标的币计价（如 0.007 ETH/张）` : `${r.instId}\nOption premium priced in the underlying coin`)
            : (draggableRow ? (zh ? '拖动排序' : 'drag to reorder') : r.instId));
        return h('div', {
          key: modeKey + '|' + r.instId + '|' + (r.__side || '') + '|' + subPosId + '|' + idx,
          draggable: draggableRow,
          onDragStart: (e) => { rowDrag.current = idx; try { e.dataTransfer.effectAllowed = 'move'; } catch (_) {} },
          onDragOver: (e) => e.preventDefault(),
          onDrop: draggableRow ? onRowDropIn(modeKey)(idx) : undefined,
          title: tooltip,
          style: {
            display: 'grid',
            // 列宽（用户 2027-01-01 要求：去掉强平列，开仓价插入作为第 2 列）：
            // 标的120 / 开仓60 / 最新60 / 涨跌54 / 本金44 / 浮盈40；gap 4；
            // 总宽 418 ≤ FLOAT_DESIGN_W(427)。表头两处需保持一致。
            gridTemplateColumns: '120px 60px 60px 54px 44px 40px',
            gap: 4,
            padding: '4px 10px', alignItems: 'center', cursor: draggableRow ? 'grab' : 'default',
            fontFamily: FONT_FAMILY, fontVariantNumeric: 'tabular-nums',
          },
        },
          h('span', {
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'center', color: posColor, fontWeight: holding ? 600 : 400, fontSize: 11 },
          }, dispName(r.instId),
            srcTag ? h('span', { style: { marginLeft: 4, fontSize: 10, fontWeight: 400, opacity: .6 } }, srcTag) : null,
            Number(r.botLayers) > 0
              ? h('span', { style: { marginLeft: 4, fontSize: 10, fontWeight: 400, opacity: .7, color: '#f0a020' } }, r.botLayers + (zh ? '层' : 'L'))
              : null),
          h('span', {
            style: { textAlign: 'center', color: avgPx != null ? '#c8ced8' : '#5a6270', fontSize: 11 },
            title: zh ? '开仓价（交易所实仓）' : 'Entry price (exchange)',
          }, avgText),
          h('span', { style: { textAlign: 'center' } }, isContractMartingaleEx ? pxFmt(pp[0]?.avgPx) : fmt(r.last)),
          isContractMartingaleEx
            ? h('span', {
                style: { textAlign: 'center', color: Number(pp[0]?.tpPx) > 0 ? '#f0a020' : '#5a6270' },
                title: zh ? '止盈价（交易所机器人）' : 'Take-profit price (exchange bot)',
              }, pxFmt(pp[0]?.tpPx))
            : h('span', { style: { textAlign: 'center', color } }, pct(r.changePct)),
          h('span', { style: { textAlign: 'center', color: hasMargin ? '#c8ced8' : '#5a6270' } }, marginText),
          h('span', { style: { textAlign: 'center', color: uplColor } }, holding ? (upl >= 0 ? '+' : '') + upl.toFixed(2) : '—')
        );
      };

      // 交易范围标签已按用户要求从悬浮窗移除（交易范围只在设置页修改）。
      // 表头行：实盘/模拟盘与机器人板块共用；合约马丁格尔板块用「均价 / 止盈价」专属表头。
      const tableHead = (alt = false) => h('div', {
        title: zh ? '拖动行可排序 · 红=持多 绿=持空' : 'drag rows · red=long green=short',
        style: {
          display: 'grid', gridTemplateColumns: '120px 60px 60px 54px 44px 40px',
          gap: 4, padding: '4px 10px', opacity: .5, fontSize: 10,
        },
      },
        h('span', { style: { textAlign: 'center' } }, zh ? '标的' : 'Symbol'),
        h('span', { style: { textAlign: 'center' } }, zh ? '开仓' : 'Entry'),
        h('span', { style: { textAlign: 'center' } }, alt ? (zh ? '均价' : 'Avg') : (zh ? '最新' : 'Last')),
        h('span', { style: { textAlign: 'center' } }, alt ? (zh ? '止盈价' : 'TP') : (zh ? '涨跌' : 'Chg')),
        h('span', { style: { textAlign: 'center' }, title: zh ? '占用保证金（与 OKX APP 一致）' : 'Margin (matches OKX App)' }, zh ? '保证金' : 'Margin'),
        h('span', { style: { textAlign: 'center' } }, zh ? '浮盈' : 'UPL')
      );

      // 单个板块：原头部样式 + 原列表样式，只把数据换成该盘的那一份。
      // 仓位显示口径由后端 config.view 决定（默认只显示程序仓；手动加仓已并入程序仓张数）。
      // 手动仓只有在设置页勾选「显示手动仓」时后端才会返回，这里才渲染对应子区块。
      const board = (modeKey, label, accent, bg, isFirst) => {
        const progList = boardRows(modeKey, 'program');
        const manList = boardRows(modeKey, 'manual');
        const progU = boardUpl(modeKey, 'program');
        const manU = boardUpl(modeKey, 'manual');
        // 头部总盈亏 = 程序仓 + 手动仓（手动仓已显示时一并计入）。
        const uplTotal = progU.total + manU.total;
        const uplHas = progU.has || manU.has;
        const allCount = progList.length + manList.length;
        return h('div', {
          key: modeKey,
          style: isFirst ? boardStyle : { ...boardStyle, marginTop: 8 },
        },
          h('div', {
            onPointerDown: onFloatDragStart,
            onDoubleClick: () => setPos({ x: null, y: 96 }),
            style: headStyle,
          },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, letterSpacing: '.3px' } },
              h('span', {
                style: { padding: '1px 6px', background: bg, borderRadius: 3, color: accent, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap' },
              }, label),
              h('span', { style: { fontSize: 11, opacity: .8 } }, `· ${allCount}`)),
            h('span', { style: { display: 'flex', gap: 8, alignItems: 'center', width: 132, flexShrink: 0, justifyContent: 'flex-start' } },
              h('span', {
                style: { fontSize: 11, fontVariantNumeric: 'tabular-nums', opacity: uplHas ? 1 : .55, textAlign: 'left' },
                title: zh ? '未实现总盈亏（程序仓+手动仓）' : 'Unrealized PnL (program + manual)',
              },
                (zh ? '总盈亏 ' : 'UPL '),
                uplHas
                  ? h('span', { style: { color: uplTotal >= 0 ? '#f6465d' : '#2ebd85', fontWeight: 600 } },
                      (uplTotal >= 0 ? '+' : '') + uplTotal.toFixed(2))
                  : h('span', { style: { opacity: .5 } }, '—')),
            )   // 关闭右侧 span
          ),    // 关闭头部 div
          isFirst ? tableHead() : null,
          // 程序仓列表（子区块小标题按要求删掉）；
          // 空仓但本盘循环在跑时给一行「运行中 · 暂无仓位」，让点「实」「虚」看得到窗口状态。
          h('div', { style: { padding: '2px 0 6px' } },
            allCount === 0
              ? h('div', { style: { padding: '6px 4px', fontSize: 11, opacity: .65, textAlign: 'center' } },
                  dualRunning(modeKey)
                    ? (zh ? '运行中 · 暂无仓位' : 'Running · no position')
                    : (zh ? '实盘循环未运行且无仓位' : 'Live loop not running, no position'))
              : progList.map((r, idx) => rowNode(r, idx, modeKey))),
          // 手动仓行：只有设置页勾选「显示手动仓」且确有手动仓时才出现。
          // 小标题「手动仓」已按用户要求去掉，来源改由每行币名后的「手动」/「程序」文字标签区分。
          manList.length
            ? h('div', { style: { padding: '0 0 6px' } },
                manList.map((r, idx) => rowNode(r, idx, modeKey + '_m')))
            : null,
        );
      };

      // 机器人板块（合约马丁格尔/现货马丁格尔；合约网格/现货网格已删除）：
      // 先列程序机器人仓（来自 /api/quotes 的 positions），再列 OKX 交易所侧机器人仓
      // （exchangeBots：交易所 DCA 马丁格尔，只读展示，不提供操作入口）；不参与持仓排序。
      // 按钮选中但未开仓时板块照常出现并标注「未开仓」；未启用交易范围时标注原因。
      const botBoard = (key, meta, isFirst) => {
        const d = (market && market[key]) || { positions: [] };
        const list = Array.isArray(d.positions) ? d.positions : [];
        const exBots = (Array.isArray(d.exchangeBots) ? d.exchangeBots : []).map((r) => ({
          ...r,
          __pos: [r.__bot || {}],
        }));
        const total = list.length + exBots.length;
        const off = market && market[key] && market[key].enabled === false;
        const offHint = off ? (market[key].hint || '') : '';
        return h('div', {
          key,
          style: isFirst ? boardStyle : { ...boardStyle, marginTop: 8 },
        },
          h('div', {
            onPointerDown: onFloatDragStart,
            onDoubleClick: () => setPos({ x: null, y: 96 }),
            style: headStyle,
          },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, letterSpacing: '.3px' } },
              h('span', {
                style: { padding: '1px 6px', background: meta.bg, borderRadius: 3, color: meta.accent, fontSize: 10, fontWeight: 700, whiteSpace: 'nowrap' },
              }, meta.label),
              h('span', { style: { fontSize: 11, opacity: .8 } }, `· ${total}`)),
            h('span', {
              style: { fontSize: 11, opacity: .55, color: '#c8ced8', whiteSpace: 'nowrap' },
            }, total ? (zh ? '已启用' : 'On') : (zh ? '未开仓' : 'No position')),
          ),
          key === 'contractMartingale' ? tableHead(true) : (isFirst ? tableHead(false) : null),
          h('div', { style: { padding: '2px 0 6px' } },
            total === 0
              ? h('div', { style: { padding: '6px 4px', fontSize: 11, opacity: .65, textAlign: 'center' } },
                  offHint || (zh ? '未开仓' : 'No position'))
              : [
                  ...list.map((r, idx) => rowNode({ ...r, __pos: [] }, idx, key)),
                  ...exBots.map((r, idx) => rowNode(r, idx, key + '_x')),
                ]),
        );
      };

      const BOARD_META = {
        live: { label: zh ? '实盘' : 'Live', accent: '#f6465d', bg: 'rgba(246,70,93,.18)' },
        demo: { label: zh ? '模拟盘' : 'Demo', accent: '#4a9eff', bg: 'rgba(74,158,255,.18)' },
        // 板块文字颜色：合约马丁格尔浅黄 / 现货马丁格尔亮灰紫（黑底清晰可读）。
        contractMartingale: { label: zh ? '合约马丁格尔' : 'Swap Martingale', accent: '#f5e6a8', bg: 'rgba(245,230,168,.16)' },
        spotMartingale: { label: zh ? '现货马丁格尔' : 'Spot Martingale', accent: '#c8a2ff', bg: 'rgba(200,162,255,.16)' },
      };
      // 纯显示开关：只切换该板块在浮层里显不显示，完全不碰后台交易循环/配置。
      // 点击语义按「当前板块是否真的可见」判断：可见 → 隐藏，不可见 → 显示。
      // 这样默认未选中但因有仓位自动出现的合马/现马，点一次就能直接隐藏。
      // 偏好存 localStorage（下次刷新仍保持），刷新/重启都不影响真实交易。
      const toggleBoard = (pid) => {
        const hasPos = pid === 'live' || pid === 'demo' ? dualHasPos(pid) : botHasPos(pid);
        // 按「当前板块是否真的可见」决定动作：可见就隐藏（含 5 秒临时弹窗），不可见才弹窗/显示。
        // 空仓板块（含运行中的虚拟盘）点开只弹 5 秒临时窗口，5 秒后自动消失，不常驻；
        // 有仓位才写回显示偏好常驻。这样点「虚」能立刻隐藏，再点看 5 秒窗口后自动收掉。
        const wasVisible = shown.includes(pid);
        const canStay = hasPos;
        if (!wasVisible && !canStay && !emptyFlash[pid]) { flashEmpty(pid); return; }
        const nextVisible = !wasVisible;
        setEmptyFlash({});
        setShowBoard((s) => {
          const next = { ...s, [pid]: nextVisible };
          try { localStorage.setItem(BOARDS_KEY, JSON.stringify(next)); } catch (_) {}
          return next;
        });
        // 隐藏同时落在「显式隐藏」集合里：隐藏后即使有仓位也不自动出现；
        // 恢复时清掉显式隐藏，立即显示（不再等下一次轮询/有新仓位）。
        setHiddenBoards((h) => {
          const next = { ...h, [pid]: !nextVisible };
          try { localStorage.setItem(HIDDEN_KEY, JSON.stringify(next)); } catch (_) {}
          return next;
        });
      };
      // 控制栏常驻：每个板块一个按钮，只控制板块显隐，不动交易。
      const CTRL_LABEL = {
        live: zh ? '实' : 'Live', demo: zh ? '虚' : 'Demo',
        contractMartingale: zh ? '合马' : 'SM', spotMartingale: zh ? '现马' : 'SM',
      };
      const shown = BOARD_KEYS.filter((k) => (
        !!emptyFlash[k] || (!hiddenBoards[k] && boardShown(k) && (dualHasPos(k) || botHasPos(k)))
      ));
      const ctrlBtn = (pid) => {
        const meta = BOARD_META[pid];
        // 按钮选中框跟随板块实际显示状态：空仓点击弹 5 秒窗口时同步亮框，窗口消失后同步熄灭。
        const visible = shown.includes(pid);
        const off = pid !== 'live' && pid !== 'demo' && market && market[pid] && market[pid].enabled === false;
        const offHint = off ? (market[pid].hint || '') : '';
        const emptyDual = (pid === 'live' || pid === 'demo') && !dualHasPos(pid);
        const emptyHint = emptyDual
          ? (dualRunning(pid)
              ? (zh ? '运行中 · 暂无仓位 · ' : 'running, no position · ')
              : (zh ? '未运行且无仓位，暂不显示窗口 · ' : 'not running, no position · '))
          : '';
        return h('button', {
          key: pid,
          title: `${meta.label} · ${off ? offHint + ' · ' : ''}${emptyHint}${visible ? (zh ? '点击隐藏该板块（不影响交易）' : 'click to hide (trading unaffected)') : (zh ? '点击显示该板块' : 'click to show')}`,
          onClick: () => toggleBoard(pid),
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            minWidth: 18, padding: '1px 3px', borderRadius: 4, cursor: 'pointer',
            font: '10px/16px ' + FONT_FAMILY, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap',
            background: visible ? meta.bg : 'transparent',
            border: visible ? '1px solid ' + meta.accent : '1px solid transparent',
            color: meta.accent,
          },
        }, CTRL_LABEL[pid] || meta.label);
      };
      const feedText = buildFeedText(feed);
      const feedEmpty = feed && Array.isArray(feed.selected) && feed.selected.length === 0
        ? (zh ? '未选择滚动内容' : 'No feed selected')
        : (zh ? '播报加载中…' : 'Loading feed…');
      const feedDur = Math.max(12, Math.min(120, Math.round((feedText || feedEmpty).length * 0.5)));
      const toggleBtn = (extraStyle) => h('button', {
        onClick: () => {
          if (suppressToggleClick.current) return;
          setCollapsed((c) => !c);
        },
        onPointerDown: collapsed ? onToggleDragStart : undefined,
        title: collapsed ? (zh ? '点击展开悬浮窗，按住可拖动' : 'click to expand, hold to drag') : (zh ? '点击隐藏悬浮窗' : 'click to collapse'),
        style: { flex: 'none', padding: '2px 5px', borderRadius: 4, cursor: collapsed ? 'move' : 'pointer', touchAction: 'none',
          font: '11px/16px ' + FONT_FAMILY, background: 'transparent',
          border: '1px solid #2b323d', color: '#c8ced8', whiteSpace: 'nowrap', ...extraStyle },
      }, zh ? '显示行情' : 'Show boards');
      const controlBar = collapsed
        ? h('div', {
            onPointerDown: onFloatDragStart,
            style: { ...boardStyle, padding: '4px 6px', marginBottom: 0,
              display: 'inline-flex', alignItems: 'center', cursor: 'move', touchAction: 'none' },
          }, toggleBtn())
        : h('div', {
            onPointerDown: onFloatDragStart,
            style: { ...boardStyle, padding: '4px 6px', marginBottom: 8,
              display: 'flex', alignItems: 'center', gap: 3, justifyContent: 'space-between', cursor: 'move', minWidth: 0 },
          },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 3, flex: 1, minWidth: 0 } },
              toggleBtn(),
              h('div', { style: { flex: 1, minWidth: 0, overflow: 'hidden', height: 20, display: 'flex', alignItems: 'center',
                padding: '0 4px', borderRadius: 4, border: '1px solid #2b323d', background: 'rgba(255,255,255,.04)',
                color: '#ffffff', font: '700 14px/20px ' + FONT_FAMILY } },
                feedText
                  ? h('span', { style: { display: 'inline-block', whiteSpace: 'nowrap', paddingLeft: '100%', fontSize: 14, lineHeight: '20px', fontWeight: 700, color: '#ffffff', animation: `okx-feed-mq ${feedDur}s linear infinite`, willChange: 'transform' } }, feedText)
                  : h('span', { style: { fontSize: 12, opacity: .8, whiteSpace: 'nowrap' } }, feedEmpty)),
            ),
            h('span', { style: { display: 'flex', gap: 2, flexShrink: 0, marginLeft: 'auto', justifyContent: 'flex-end' } }, BOARD_KEYS.map(ctrlBtn)),
          );
      // 按显示偏好渲染板块（纯 UI），与后台交易是否运行无关。
      // 有仓位/选中/本盘循环运行时板块常驻；空仓点按钮只弹 5 秒临时窗口（带原因），之后自动消失。
      return h('div', { 'data-okx-float': '1', style: { ...boxStyle, ...(collapsed ? { width: 'fit-content' } : {}) } },
        h('style', null, '@keyframes okx-feed-mq{0%{transform:translateX(0)}100%{transform:translateX(-100%)}}'),
        controlBar,
        collapsed ? null : (
          shown.length === 0
            ? (bothHiddenHint ? null : h('div', { style: { ...boardStyle, padding: '14px 12px', textAlign: 'center', opacity: .75 } },
                BOARD_KEYS.every((k) => hiddenBoards[k])
                  ? (zh ? '全部板块都已隐藏（交易不受影响）' : 'All boards hidden (trading unaffected)')
                  : (zh ? '当前无持仓，板块暂不显示（交易不受影响）' : 'No positions to show (trading unaffected)')))
            : shown.map((k, i) => (k === 'live' || k === 'demo')
                ? board(k, BOARD_META[k].label, BOARD_META[k].accent, BOARD_META[k].bg, i === 0)
                : botBoard(k, BOARD_META[k], i === 0))
        ),
      );
    }

    const btnStyle = {
      background: 'transparent', border: '1px solid #2b323d', color: '#c8ced8',
      borderRadius: 4, width: 20, height: 20, lineHeight: '18px',
      cursor: 'pointer', padding: 0, fontSize: 13,
    };

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots;
        if (!slots) return;
        // 设置页内嵌面板
        slots.inject('settings.section', () =>
          slots.register(
            {
              name: 'settings.section',
              id: 'okx-auto-trade',
              order: 48,
              label: zh ? 'OKX自动交易' : 'OKX auto-trading',
            },
            Panel
          )
        );
        // 浏览器内行情浮层：跨平台、远程可用、零系统依赖
        slots.inject('shell.overlay', () =>
          slots.register(
            {
              name: 'shell.overlay',
              id: 'okx-auto-trade-float',
            },
            FloatWidget
          )
        );
      },
    };
  },
});
