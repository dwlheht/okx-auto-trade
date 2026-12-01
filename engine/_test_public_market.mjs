// 验证「四处行情统一」：公开行情命令走公开通道（不带 --demo/--profile，
// 与环境无关），私有命令（账户/下单）仍按 live/demo 隔离。
import { buildArgv, globalArgs, market, account, trade } from './okx.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const has = (arr, x) => arr.includes(x);

console.log('[1] publicData=true：公开行情只带 --json，剥离 demo/profile');
{
  const demoCfg = { mode: 'demo', profile: 'demo' };
  const pub = buildArgv(demoCfg, ['market', 'tickers', 'SWAP'], true);
  ok('公开行情不含 --demo', !has(pub, '--demo'), pub.join(' '));
  ok('公开行情不含 --profile', !has(pub, '--profile'), pub.join(' '));
  ok('公开行情带 --json', has(pub, '--json'), pub.join(' '));
  ok('公开行情命令本身保留', pub[0] === 'market' && pub[1] === 'tickers', pub.join(' '));

  // live 与 demo 的公开通道参数必须完全一致（四处同源的前提）
  const pubLive = buildArgv({ mode: 'live', profile: 'live' }, ['market', 'candles', 'X', '--bar', '15m'], true);
  const pubDemo = buildArgv(demoCfg, ['market', 'candles', 'X', '--bar', '15m'], true);
  ok('live/demo 公开行情参数完全相同', JSON.stringify(pubLive) === JSON.stringify(pubDemo),
    `${pubLive.join(' ')} vs ${pubDemo.join(' ')}`);
}

console.log('[2] publicData=false：私有命令保留环境隔离');
{
  const demoPriv = buildArgv({ mode: 'demo', profile: 'demo' }, ['account', 'balance'], false);
  ok('demo 私有命令带 --demo', has(demoPriv, '--demo'), demoPriv.join(' '));
  ok('demo 私有命令带 --profile demo', demoPriv[demoPriv.indexOf('--profile') + 1] === 'demo', demoPriv.join(' '));
  const livePriv = buildArgv({ mode: 'live' }, ['account', 'balance'], false);
  ok('live 私有命令不带 --demo', !has(livePriv, '--demo'), livePriv.join(' '));
  ok('私有命令带 --profile', has(livePriv, '--profile'), livePriv.join(' '));
}

console.log('[3] market.* 全部走公开通道，instrumentsEnv 走环境通道');
{
  // 通过给 okx 注入的 argv 间接验证：直接检查函数是否带 publicData 标记。
  // 这里用 argv 结构断言 market 函数确实只带 --json（无 demo/profile）。
  const cfg = { mode: 'demo', profile: 'demo' };
  for (const [name, call] of [
    ['ticker', () => market.ticker(cfg, 'OKB-USDT-SWAP')],
    ['tickers', () => market.tickers(cfg, 'SWAP')],
    ['candles', () => market.candles(cfg, 'OKB-USDT-SWAP', '15m', 5)],
    ['instruments', () => market.instruments(cfg, 'SWAP')],
  ]) {
    const r = call();
    // 命令若真执行，argv 中不应出现 --demo/--profile
    const argv = String(r?.argv || '');
    ok(`market.${name} 公开通道（argv 无 --demo/--profile）`,
      !argv.includes('--demo') && !argv.includes('--profile'), argv);
  }
  // instrumentsEnv 环境版：即使因无 CLI 执行失败，也应保留 profile 参数
  const envR = market.instrumentsEnv(cfg, 'SWAP');
  ok('market.instrumentsEnv 保留环境参数', String(envR?.argv || '').includes('--profile'), String(envR?.argv || ''));
}

console.log('[4] globalArgs 原有语义不被破坏');
{
  const demo = globalArgs({ mode: 'demo' });
  ok('globalArgs demo 仍带 --demo', has(demo, '--demo'));
  const live = globalArgs({ mode: 'live' });
  ok('globalArgs live 仍不带 --demo', !has(live, '--demo'));
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
