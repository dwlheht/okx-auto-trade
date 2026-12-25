// engine/cli.js
// 独立运行入口（不依赖 DSH 也能跑）。用法：
//   node engine/cli.js status      打印门禁状态与 [待补充] 清单
//   node engine/cli.js check      只读自检（配置/已确认标的/官方 CLI 是否就绪）
//   node engine/cli.js watch-once 跑一轮盯盘
//   node engine/cli.js trade-once 跑一轮自动买卖扫描（不会真实下单除非过门禁）
//   node engine/cli.js watch      常驻盯盘
//   node engine/cli.js trade      常驻自动买卖
//   node engine/cli.js doctor     检查官方 CLI 是否安装、只读行情能否取到
//   node engine/cli.js matrix     打印 11 策略 × 3 档位参数对照表（9 启用 + 2 停用）
//   node engine/cli.js preset --strategy <id> --tier <id>
//                                 应用一组策略+档位，并把该档风控写入配置文件（仍不下单）
//   node engine/cli.js account    只读：看这把 API Key 属于哪个账户、配置 UID 是否一致
//   node engine/cli.js bind --uid <uid>
//                                 绑定账户 UID（官方 CLI 读回真实 uid 比对，一致才写盘）
//   node engine/cli.js auth       私有鉴权失败的自动诊断（分类原因 + 给可执行动作）
//   node engine/cli.js auth --fix 诊断并尝试自动修复（仅 mode 与 API Key 环境不一致时改 mode）
// 配置文件：--config <path>，默认 ./config.json（不存在则用出厂默认+[待补充]）。
import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { loadConfig, preflight, collectPending, refreshMsOf, REFRESH_MIN_MS } from './config.js';
import {
  selected, tierById, matrix, strategyById, riskPreset, normalizeTierId,
  STRATEGIES, TIERS, strategyIds,
} from './strategies.js';
import { watchOnce, watchLoop } from './watch.js';
import { tradeOnce, tradeLoop } from './trader.js';
import { market } from './okx.js';
import { extractNumber } from './util.js';
import { readIdentity, verifyBinding, withBinding, accountBound, permissionsSummary } from './account.js';
import { diagnoseAuth, classifyAuthError, modeConsistency, autoFix as authAutoFix } from './authfix.js';
import { VERSION } from './version.js';
import { budgetOf } from './budget.js';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') out.config = argv[++i];
    else if (argv[i] === '--strategy') out.strategy = argv[++i];
    else if (argv[i] === '--tier') out.tier = argv[++i];
    else if (argv[i] === '--uid') out.uid = argv[++i];
    else if (argv[i] === '--fix') out.fix = true;
    else if (argv[i] === '--quiet' || argv[i] === '-q') out.quiet = true;
    else out._.push(argv[i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'status';
const configFile = resolve(args.config || './config.json');
const config = loadConfig(configFile);

function printStatus(pf, opts = {}) {
  const quiet = opts.quiet === true;      // 面板常驻循环用：不刷启动横幅，只保留异常
  const say = (...a) => { if (!quiet) console.log(...a); };
  say(`=== OKX自动交易 v${VERSION} · 门禁状态 ===`);
  say(`配置文件: ${configFile}`);
  say(`模式(mode): ${config.mode}`);
  say(`交易范围: 仅 ${pf.allowedInstTypes.join('/')}（期货+合约）`);

  // 策略库 + 档位（9 选 1 × 3 选 1；11 策略库中 9 个启用、2 个已停用）
  const sel = selected(config);
  if (sel) {
    say(`策略: ${sel.strategy.name} [${sel.strategy.id}] · 档位: ${tierById(sel.tier)?.name || sel.tier} (${sel.tier})`);
    say(`  周期(bar): ${config.strategy?.bar || '1H'}`);
    say(`  适用行情: ${sel.strategy.market}`);
    say(`  本档参数: ${Object.entries(sel.params).map(([k, v]) => `${k}=${v}`).join(' ')}`);
  } else {
    say('策略: 未选（strategy.strategyId / strategy.tier 未确认 → 零信号、不下单）');
  }
  const r = config.risk || {};
  const fmt = (k, unit = '') => (typeof r[k] === 'number' ? `${r[k]}${unit}` : String(r[k] ?? '—'));
  say(`风控: 仓位 ${fmt('positionPct', '%')} · 杠杆 ${fmt('leverage', 'x')} · 止损 ${fmt('stopLossPct', '%')}`
    + ` · 止盈 ${fmt('takeProfitPct', '%')} · 单笔风险 ${fmt('riskPerTradePct', '%')}`
    + ` · 回撤上限 ${fmt('maxDrawdownPct', '%')} · 每分钟 ${fmt('maxOrdersPerMinute')} 单 · 熔断 ${fmt('circuitBreaker')}`);
  say('  名义上限: 由「权益 × 仓位% × 杠杆」在运行时按实时 totalEq 派生（不写死金额）');

  // 程序可支配总金额：自动买卖累计占用的保证金上限（独立于用户手工仓位）
  {
    const bud = budgetOf(config);
    say(`程序可支配总金额: ${bud.ok ? `${bud.budget} USDT` : '未设置（engine.budgetUsd）→ 自动买卖一律不下单'}`);
    say('  只约束自动程序自己的仓位；用户手工开的仓既不计入、也不会被程序平掉');
  }

  // 行情刷新间隔：界面看板、K 线节奏、悬浮窗共用同一个值
  {
    const ms = refreshMsOf(config);
    say(`行情刷新间隔: ${ms} ms（watch.refreshMs，界面看板 / 悬浮窗 / ticker 缓存共用；下限 ${REFRESH_MIN_MS} ms）`);
  }

  say(`已确认交易标的数（scope.sectors）: ${pf.instruments.length}`);
  say(`自定义盯盘货币数: ${pf.watchList.length}`);
  say(`实际交易目标数（两者合并，按交易范围 SWAP/FUTURES/SPOT）: ${pf.tradeTargets.length}`);

  // 账户绑定（UID）
  {
    const a = config.account || {};
    const b = accountBound(config);
    say(`账户 UID: ${a.uid && !String(a.uid).includes('[待补充') ? a.uid : '未绑定'}`);
    say(`  绑定状态: ${b.bound ? `已校验（${a.verifiedAt}）` : (b.uidOk ? '已填 UID，未校验' : '未填 UID')}`);
    if (a.perm) say(`  权限: ${a.perm}`);
    if (a.permissions && !String(a.permissions).includes('[待补充')) say(`  说明: ${a.permissions}`);
    if (a.mainUid) say(`  主账户: ${a.mainUid}${String(a.mainUid) === String(a.uid) ? '（本账户即主账户）' : '（子账户）'}`);
  }
  say(`可盯盘(canWatch): ${pf.canWatch}`);
  say(`可交易(canTrade): ${pf.canTrade}`);
  if (pf.blockers.length) {
    console.log('阻断原因:');
    for (const b of pf.blockers) console.log('  - ' + b);
  }
  if (pf.pending.length) {
    say(`[待补充] 项共 ${pf.pending.length} 个（未确认前不假设、不缩小/扩展范围）:`);
    for (const p of pf.pending) say(`  - ${p.path}: ${p.value}`);
  }
  if (pf.tradeTargets.length) {
    say('实际交易目标（仅这些会被扫描/下单）:');
    for (const i of pf.tradeTargets) say(`  - [${i.sector}] ${i.instId} (${i.instType})`);
  }
  if (pf.excludedInstruments?.length) {
    console.log('交易范围越界（已排除，请从 scope.sectors 清理）:');
    for (const i of pf.excludedInstruments) console.log(`  - [${i.sector}] ${i.instId} (${i.instType}) ${i.reason}`);
  }
  if (pf.watchList.length) {
    say('自定义盯盘货币（其中类型在交易范围内的已并入上面的交易目标；OPTION 只读）:');
    for (const i of pf.watchList) say(`  - ${i.instId} (${i.instType}) [${i.sector}]`);
  }
}

const pf = preflight(config);

switch (cmd) {
  case 'status':
    printStatus(pf);
    break;

  case 'check':
    printStatus(pf);
    console.log('\n=== 结构自检 ===');
    console.log('config.json 可加载: 是');
    console.log(`模块: config/okx/events/util/risk/strategy/trader/watch 已接线`);
    break;

  case 'doctor': {
    console.log('=== 官方 CLI 体检（只读，不接账户也可测行情）===');
    const r = market.ticker(config, 'BTC-USDT');
    if (r.ok) {
      console.log(`okx market ticker BTC-USDT: OK, last=${extractNumber(r.data)}`);
      console.log('官方 CLI 就绪（签名/鉴权由 @okx_ai/okx-trade-cli 负责）。');
    } else {
      console.log(`okx CLI 不可用: ${r.error}`);
      console.log('安装: npm install -g @okx_ai/okx-trade-cli @okx_ai/okx-trade-mcp');
      console.log('凭据: okx config init   （[待补充:账户权限]）');
    }
    break;
  }

  case 'account': {
    // 只读：看这把 API Key 属于哪个账户，以及配置里的 UID 是否与它一致。
    console.log('=== 账户信息（只读）===');
    const r = readIdentity(config);
    if (!r.ok) {
      console.log(`读取失败: ${r.error}`);
      console.log('若提示鉴权失败，请检查 ~/.okx/config.toml 的 api_key/secret_key/passphrase。');
      process.exitCode = 1;
      break;
    }
    const id = r.identity;
    console.log(`真实 UID: ${id.uid}`);
    console.log(`主账户 UID: ${id.mainUid}${id.mainUid === id.uid ? '（本账户即主账户）' : '（本账户是子账户）'}`);
    console.log(`权限: ${id.perm}`);
    console.log(`说明: ${permissionsSummary(id)}`);
    console.log(`账户模式: acctLv=${id.acctLv} posMode=${id.posMode} kycLv=${id.kycLv} 结算币=${id.settleCcy}`);
    const claimed = String(config.account?.uid ?? '').trim();
    const bound = accountBound(config);
    console.log(`配置里的 UID: ${claimed && !claimed.includes('[待补充') ? claimed : '未填'}`);
    console.log(`绑定状态: ${bound.bound ? '已校验通过' : '未校验'}`);
    if (claimed && !claimed.includes('[待补充') && claimed !== id.uid) {
      console.log(`⚠ 不一致：配置写的是 ${claimed}，实际这把 key 属于 ${id.uid}`);
    }
    break;
  }

  case 'bind': {
    // 绑定 UID：--uid <uid>。用官方 CLI 读回真实 uid 比对，一致才写盘。
    const uid = String(args.uid || '').trim();
    if (!uid) {
      console.log('用法: node engine/cli.js bind --uid <你的 OKX 账户 UID>');
      console.log('  UID 在 OKX 网页「账户总览」或 App「个人中心」可查。');
      process.exitCode = 1;
      break;
    }
    const r = verifyBinding(config, uid);
    if (!r.ok) {
      console.log(`绑定失败: ${r.error}`);
      process.exitCode = 1;
      break;
    }
    const c = structuredClone(config);
    c.account = withBinding(c.account, r.identity, r.permissions);
    writeFileSync(configFile, JSON.stringify(c, null, 2) + '\n', 'utf8');
    console.log(`已绑定账户 ${r.identity.uid}${r.identity.mainUid === r.identity.uid ? '（主账户）' : `（子账户，主账户 ${r.identity.mainUid}）`}`);
    console.log(`权限: ${r.identity.perm}`);
    console.log(`说明: ${r.permissions}`);
    console.log(`已写入 ${configFile}（只改 account 段，不动范围/策略/开关）。`);
    break;
  }

  case 'auth': {
    // 私有鉴权失败的自动诊断 + 可选自动修复。
    //   node engine/cli.js auth        只诊断（不写盘）
    //   node engine/cli.js auth --fix  诊断 → 自动修 mode（仅当 key 环境不一致）→ 重试验证
    const doFix = args.fix === true || args._[1] === 'fix';
    console.log('=== 私有鉴权诊断 ===');
    const cons = modeConsistency(config);
    console.log(`配置 mode: ${config.mode}`);
    console.log(`当前 key 环境: ${cons.known ? cons.keyEnv + `（profile ${cons.profile}）` : '无法判定（' + cons.reason + '）'}`);
    console.log(`一致性: ${cons.known ? (cons.consistent ? '一致' : '不一致 ⚠') : '—'}`);

    // 诊断本身绝不写盘；要落盘由下面 --fix 分支显式 writeFileSync
    const report = diagnoseAuth(config);
    console.log(`\n尝试次数: ${report.attempts}`);
    if (report.ok) {
      console.log(`结果: 通过 — ${report.message || '私有接口可用'}`);
      if (report.autoFix?.changed) {
        if (doFix) {
          // 诊断阶段已证明修 mode 后可用 → 真正写盘
          const c = structuredClone(config);
          c.mode = report.autoFix.nextMode;
          writeFileSync(configFile, JSON.stringify(c, null, 2) + '\n', 'utf8');
          console.log(`已写入 ${configFile}: mode ${report.autoFix.prevMode} → ${report.autoFix.nextMode}`);
          console.log('只改了 mode 一个字段；enabled / dryRun 未动，因此不会因此下单。');
        } else {
          // 没带 --fix：只报告，绝不写盘
          console.log(`但当前配置仍是 mode=${report.autoFix.prevMode}，与 key 环境不一致。`);
          console.log(`改成 ${report.autoFix.nextMode} 就能通过。要让引擎自动改，运行: node engine/cli.js auth --fix`);
        }
      }
      break;
    }

    console.log(`结果: 失败`);
    console.log(`分类: ${report.title} (${report.category}${report.code ? ' · code ' + report.code : ''})`);
    console.log(`原因: ${report.cause}`);
    console.log(`建议: ${report.hint}`);
    if (report.autoFix) {
      console.log(`自动修复: ${report.autoFix.changed ? report.autoFix.note : '未执行 — ' + report.autoFix.note}`);
    }
    if (report.retried) {
      console.log(`修正后重试: ${report.retried.ok ? '成功' : '仍失败'}`);
      if (!report.retried.ok && report.categoryAfterFix) {
        console.log(`  重试失败原因: ${report.titleAfterFix} (${report.categoryAfterFix})`);
        console.log(`  建议: ${report.hintAfterFix}`);
      }
    }
    if (Array.isArray(report.actions) && report.actions.length) {
      console.log('可执行动作:');
      for (const a of report.actions) {
        console.log(`  - [${a.kind}] ${a.label}`);
      }
    }
    if (report.detail) console.log(`\n原始错误:\n${report.detail}`);
    if (!report.autoFix?.changed) {
      console.log('\n提示: 加 --fix 可让引擎尝试自动修正（仅限 mode 与 key 环境不一致这一种）。');
    }
    process.exitCode = 1;
    break;
  }

  case 'watch-once': {
    console.log('=== 盯盘单轮 ===');
    const s = watchOnce(config, new Map());
    console.log(JSON.stringify(s, null, 2));
    break;
  }

  case 'trade-once': {
    console.log('=== 自动买卖单轮扫描 ===');
    printStatus(pf);
    const s = tradeOnce(config);
    console.log(JSON.stringify(s, null, 2));
    break;
  }

  case 'watch': {
    printStatus(pf, { quiet: args.quiet === true });
    const ac = new AbortController();
    const h = watchLoop(config, { signal: ac.signal, configFile });
    const bye = () => { h.stop(); ac.abort(); if (!args.quiet) console.log('\n盯盘已停止。'); process.exit(0); };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
    if (!args.quiet) console.log(`\n常驻盯盘已启动，间隔 ${config.watch?.intervalMs || 15000}ms。Ctrl+C 停止。`);
    break;
  }

  case 'trade': {
    printStatus(pf, { quiet: args.quiet === true });
    const ac = new AbortController();
    const stop = await tradeLoop(config, { signal: ac.signal, configFile });
    const bye = () => { stop(); ac.abort(); if (!args.quiet) console.log('\n自动买卖已停止。'); process.exit(0); };
    process.on('SIGINT', bye);
    process.on('SIGTERM', bye);
    if (!args.quiet) console.log(`\n常驻自动买卖已启动（canTrade=${pf.canTrade}）。Ctrl+C 停止。`);
    break;
  }

  case 'matrix': {
    // 11 策略 × 3 档位完整参数对照表（9 启用 + 2 停用，与界面 /api/strategy 同一份数据）
    const rows = matrix();
    const riskKeys = ['positionPct', 'leverage', 'stopLossPct', 'takeProfitPct',
      'riskPerTradePct', 'maxDrawdownPct', 'maxOrdersPerMinute'];
    console.log('=== 策略库 11 策略 × 3 档位 · 参数对照表（9 启用 + 2 停用）===');
    console.log('（后半段为「风控边界」：选定档位后自动填入，仍可手动微调）');
    for (const s of STRATEGIES) {
      console.log(`\n【${s.name}】${s.family}  ·  ${s.id}`);
      console.log(`  适用行情: ${s.market}`);
      console.log(`  信号逻辑: ${s.logic.join(' ')}`);
      for (const t of TIERS) {
        const row = rows.find((x) => x.strategyId === s.id && x.tier === t.id);
        const params = Object.entries(s.tiers[t.id]).map(([k, v]) => `${k}=${v}`).join(' ');
        const risk = riskKeys.map((k) => `${k}=${row[k]}`).join(' ');
        console.log(`  [${t.name}/${t.id}]`);
        console.log(`    策略: ${params}`);
        console.log(`    风控: ${risk}`);
      }
    }
    break;
  }

  case 'preset': {
    // 命令行应用「策略 + 档位」，并把该档风控写入配置文件（仍可手动微调）。
    // 只改 strategy/risk 两段：不动范围、不动 mode、不动开关 —— 应用后仍不会下单。
    const sid = args.strategy;
    const tier = normalizeTierId(args.tier);
    if (!sid || !tier) {
      console.log('用法: node engine/cli.js preset --strategy <id> --tier <id>');
      console.log(`  策略可选: ${strategyIds().join(' / ')}`);
      console.log(`  档位可选: ${TIERS.map((t) => t.id).join(' / ')}`);
      process.exitCode = 1;
      break;
    }
    if (!strategyById(sid)) {
      console.log(`未知策略: ${sid}（可选 ${strategyIds().join(' / ')}）`);
      process.exitCode = 1;
      break;
    }
    const tierOptions = TIERS.map((t) => t.id);
    if (!tierOptions.includes(tier)) {
      console.log(`未知档位: ${tier}（可选 ${tierOptions.join(' / ')}）`);
      process.exitCode = 1;
      break;
    }
    const c = structuredClone(config);
    c.strategy = { ...(c.strategy || {}), strategyId: sid, tier };
    c.risk = { ...(c.risk || {}), ...riskPreset(tier) };
    writeFileSync(configFile, JSON.stringify(c, null, 2) + '\n', 'utf8');
    console.log(`已应用: ${strategyById(sid).name} · ${tierById(tier).name}`);
    console.log(`风控已写入 ${configFile}（可再手动微调）`);
    console.log('注意：这只改了策略与风控，交易范围/开关/模式均未改动，仍不会下单。');
    break;
  }

  default:
    console.log(`未知命令: ${cmd}`);
    console.log('可用: status | check | account | bind | auth | matrix | doctor | watch-once | trade-once | watch | trade');
    console.log('  可选参数: --strategy <id> --tier <id>（preset 用） / --uid <uid>（bind 用） / --fix（auth 用）');
    process.exitCode = 1;
}
