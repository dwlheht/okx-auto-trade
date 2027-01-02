<div align="center">

# ⚠️ 作者声明

### 我不是程序员，不会编程，全部用的免费大模型写的

# 🔥 随缘更新，随缘更新，随缘更新！

</div>

---

# OKX自动交易（DeepSeek Harness）

![市场卡片图标](assets/icon-180.png)

> **安装**：`git+https://github.com/dwlheht/okx-auto-trade.git`（DSH → 插件 → 添加插件）。
> 已收录进 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 社区插件市场；
> 也可自建索引源订阅：`https://dwlheht.github.io/okx-auto-trade/index.json`。
>
> **风险提示**：本插件连接真实交易账户，涉及资金操作。默认全部关闭（`enabled=false`、`dryRun=true`），
> 需要显式配置并手动启动交易循环才会下单。请先用模拟盘验证，自行承担使用风险。

> 版本号规则见 [docs/VERSIONING.md](docs/VERSIONING.md)：三段式 `<主>.<次>.<修>`，两个小数点分隔；**常规发布默认只升末尾修订号（patch），里程碑功能升级升中间段、大版本更新升第一段仅在明确要求时使用**。单一事实源是 `package.json` 的 `version`，界面页脚与 skill 元数据都由它派生。

用 OKX 官方开源方案接 OKX API，做「按板块自动买卖 + 盯盘」。官方轮子已经把 OKX V5 的签名、鉴权、限频、下单、行情、机器人全封装好了，本插件**不重写轮子**，只做三件事：接线、补盯盘常驻循环、补自动扫单引擎。

## 功能预览

![悬浮窗：关注行情实时价与涨跌，浏览器内浮层](docs/preview/preview-09.png)

![盯盘看板首页：关注标的实时行情与K线图](docs/preview/preview-03.png)

![我的仓位：实时持仓，每秒刷新](docs/preview/preview-04.png)

![配置：外观、基本](docs/preview/preview-05.png)

![配置：关注的交易货币、策略选择](docs/preview/preview-06.png)

![配置：风险档位、风控边界](docs/preview/preview-07.png)

![配置：外部 AI 否决门](docs/preview/preview-08.png)

![事件流水：日志](docs/preview/preview-02.png)

## 快速上手（第一次用照这个走）

### 1. 前置依赖

| 依赖 | 要求 | 检查 |
|---|---|---|
| DeepSeek Harness | 能打开 Plugins 页 | — |
| Node.js | 18 及以上 | `node -v` |
| OKX 官方 CLI | 必需 | `okx --version` |
| Python | **不需要**（1.0.0 起悬浮窗改为浏览器内浮层） | — |

装 CLI：`npm install -g @okx_ai/okx-trade-cli`

### 2. 安装插件

把 `okx-auto-trade` 目录放到不会被清理的位置，二选一：

- **图形界面**：DSH → Plugins → Add plugin → 选这个目录
- **交给 agent**：说「安装本地插件 &lt;目录路径&gt;」，会调用 `install_bundle`

装完重启 DSH，设置页左侧出现「OKX自动交易」。

### 3. 配置凭据

**凭据不进插件目录**，只写在 `~/.okx/config.toml`（由官方 CLI 管理）：

```bash
okx config init
```

按提示填 API Key / Secret / Passphrase。**建议只给「读取 + 交易」权限，不要开提现。**

### 4. 首次配置（设置页 →「OKX自动交易」）

打开方式：DSH 左下角「更多」→「设置」→ 左侧「OKX自动交易」。设置页是「盯盘看板」「系统设置」「风险控制」「实盘设置」「事件流水」五个菜单。

1. **「系统设置 → 基本」卡**：填账户 UID → 点「绑定账户」。插件调官方 CLI 分别读回实盘与模拟盘这把 key 的真实 UID 逐字比对，两盘都一致才写盘（两盘共用这一套绑定）。同一张卡还能调「间隔 ms / 刷新 ms / K 线周期」。「系统设置」还包含「外观」「关注的交易货币」卡（原始配置入口已移除，避免手改整份 JSON 导致异常）。
2. **「系统设置 → 关注的交易货币」卡**：一格一个标的，点一下即落盘。勾上的标的只要其类型在「交易范围」里勾选过就纳入自动买卖：永续按档位杠杆、现货只做多不加杠杆。**全部取消 = 零订阅、零下单**。
3. **「风险控制 → 策略选择」**：九选一（11 策略库中已停用 `bollinger-reversion`、`rsi-extreme`）→ 「风险档位」三选一（激进/平衡/稳健）→ 点「应用（自动填风控）」，风控边界数值自动填入，之后仍可逐项微调。策略选择与风险档位整体位于「风险控制」菜单。
4. **「风险控制 → 风控边界」卡**：当前控件包括 `positionPct`（仓位%）、`leverage`（杠杆）、`stopLossPct`、`takeProfitPct`、`partialTakePct`、`partialTakePct2`、`partialTakeFrac`、`slAtrMult`、`riskPerTradePct`、`maxDrawdownPct`、`maxOrdersPerMinute`、`circuitBreaker`（熔断开关）、`tdMode`（保证金模式）。任何一项非数字即拒单；**熔断开关必须为 true 才允许真实下单**。「风险控制」还包含「外部 AI 否决门」卡。
5. **「盯盘看板 → 我的仓位」卡**：实时显示持仓（标的 / 方向 / 倍数 / 本金 USDT / 开仓价 / 最新价 / 强平价 / 浮盈），倍数、本金与强平价取交易所实仓真实值。**平铺显示，实盘/模拟盘靠币种颜色区分**（实盘红 `#f6465d`、模拟盘蓝 `#4a9eff`），不再分组标题。程序仓每行右端有「平仓」按钮，走 reduceOnly 市价单，只减不反手；**手动仓按 OKX 分仓合约逐条显示（一笔独立子仓位 / posId 一行，币种后面不显示 `#短号`，posId 仅保留在行属性中用于对账与平仓），不再显示「交易所合仓 — 程序仓」的合仓差额数据**；没有 posId 的合仓行不会标成手动仓。手动仓也可点「平仓」按钮（只平手动差额张数，绝不误平程序仓）。显示哪些仓由「**仓位显示**」卡两个开关控制（见下）。
6. **「实盘设置 → 仓位显示」卡**：两个开关——「显示程序仓」（默认开）、「显示手动仓」（默认关）。程序仓按程序台账显示；手动仓按交易所分仓合约（每笔独立子仓位各自张数、本金、开仓价、浮盈）显示，不再把同币种同方向的手动加仓并进程序仓。**这两个开关只改界面显示口径，不参与风控与预算计算**——引擎算预算用的始终是程序自己的台账。

在全部确认前引擎处于 **fail-closed**：任何 `[待补充]` 没填完一律拒单。

### 5. 启动交易

位置：「实盘设置」页第二张卡「运行模式」，就在「自动买卖循环」上方。

- **实盘 / 模拟盘共用一套设置，只有交易循环启停各自独立，可同时开启。** 每一盘都有自己的「启动/停止交易循环」勾选框；两边各跑各的进程、各写各的台账与日志（`data/program_positions-<盘>.json` / `events-<盘>.jsonl`），但策略、风控、交易范围、关注货币、预算、只演练、允许对冲与账户绑定都共用，自动保存时同步写两盘。
- 勾选某盘的「启动/停止交易循环」= 启动/停止该盘交易循环（几秒内进程退出），悬浮窗对应板块立刻消失；取消勾选只停这一盘，不影响另一盘循环。
- 共用的两个引擎开关：
  - **「只演练（不真下单，两盘共用）」**：同时作用于实盘与模拟盘，勾上后即使循环在跑也只记意图，不真实下单。
  - **「允许同币种多空并存（两盘共用）」**：同时作用于两盘，勾上后持多时遇到做空信号不再先平多，而是两边各开一笔（同向仍只持一笔）。
- 没有「编辑实盘配置 / 编辑模拟盘配置」的切换：「系统设置」与「风险控制」是同一份共用表单，修改后自动保存并写两盘（`POST /api/mode/switch` 仅保留兼容）。账户绑定在「基本」卡只有一个「绑定账户」按钮，两盘都校验通过才同时绑定。
- **实盘 = `mode=live`（真钱下单）；模拟盘 = `mode=demo`（OKX 沙盒，假钱）。** 沙盒里同样是真实下单，能看到持仓/成交/盈亏，用来验证策略效果。
- 「自动买卖循环」卡里是**一份共用预算**（实盘与模拟盘同值）。这笔钱只约束自动程序自己的仓位；人工下的仓既不计入额度，也不会被程序平掉或改动。
- 杠杆随策略档位自动设置（下单前调 `okx swap leverage`），三档 19/16/14x，**封顶 20x**：风险预算绑定机制下单笔收益与杠杆无关（8~30x 扫净收益完全相同），杠杆只放大保证金占用与爆仓风险；逐仓维持保证金率 1% 时 30x 爆仓距离仅 2.33% < 3.0~3.3% 梯度止损线，止损单尚未触发就先强平，故封顶 20x（爆仓距离 4.0% > 3.3%，留 0.7% 插针余量）。保证金模式在「风控边界」选：逐仓（默认，风险隔离）/ 全仓（共享保证金）。

> **`mode` 与 `dryRun` 是两件事**：`mode` 决定走哪套接口（live 真钱 / demo 假钱），`dryRun` 决定是否真实下单。推荐 `live + false`（真钱真下单）、`demo + false`（沙盒真实下单，能看持仓与成交）。

## 依据的两个官方仓库

| 仓库 | 用途 | npm 包 |
|---|---|---|
| [okx/agent-trade-kit](https://github.com/okx/agent-trade-kit) | MCP server + CLI，170 个工具<br>market / spot / swap / futures / option<br>account / bot / earn / news / smartmoney / event | `@okx_ai/okx-trade-mcp`<br>`@okx_ai/okx-trade-cli`<br>（1.5.1，Node>=18） |
| [okx/agent-skills](https://github.com/okx/agent-skills) | 官方 agent skills<br>market / trade / portfolio / bot / earn<br>smartmoney / sentiment / auth / skill-mp | `skills/` 目录 |

官方是「按需调用的工具」，没有常驻循环，所以补：

- **盯盘** `engine/watch.js`：按 `watch.intervalMs` 轮询 ticker / candles / 账户持仓，按 `watch.alertRules` 分级告警，事件落 `data/events.jsonl` 可回放。
- **自动买卖** `engine/trader.js` + `engine/strategy.js` + `engine/risk.js`：遍历已确认「板块↔标的」→ 策略信号 → 风控前置 → 官方 CLI 下单 → 查单/对账。

## 目录

```
okx-auto-trade/
├── package.json                 # DSH bundle 清单（dsh.bundle.patch / dsh.client 指向下）
├── cordis.patch.yml             # 注册本插件宿主入口（只插本插件，交易走官方 CLI，不依赖 MCP）
├── index.js                     # 宿主半侧：DSH Web 同源反向代理 /api/okx -> 127.0.0.1:8765
├── client.js                    # 浏览器半侧：设置页 iframe + shell.overlay 行情浮层（只读，不下单）
├── config.example.json          # 配置模板：全部 [待补充] + 空集合
├── config.selftest.json         # 仅结构自检用（示意值，不接真实账户）
├── locale/en.json, zh.json      # 插件标题/说明
├── icon.svg                     # 插件图标
├── docs/DETAIL.md              # 插件详情
├── docs/VERSIONING.md          # 版本号规则（三段式；大版本/功能/bug 分别改哪一段）
├── skills/okx-auto-trade/SKILL.md  # DSH skill（硬规则 + 命令）
├── ui/
│   ├── server.js   # 本地 Web UI 服务（127.0.0.1:8765，零第三方依赖）
│   └── index.html  # 五项菜单：盯盘看板 / 系统设置 / 风险控制(策略与档位) / 实盘设置 / 事件流水
└── engine/
    ├── config.js     # 配置加载 + [待补充] 门禁 preflight + 范围白名单
    ├── okx.js        # 官方 CLI 适配层（只读行情 / 账户 / 下单路由）
    ├── events.js     # 事件落库(JSONL) + 告警分发
    ├── util.js       # 数值抽取 / 比较 / 限频
    ├── math.js       # 本地指标计算：SMA/EMA/RSI/ATR/MACD/ADX/唐奇安
    ├── indicators.js # 官方指标输出严格解析（K 线、tick/lot 对齐）
    ├── strategies.js # 策略库：11 策略（9 启用 + 2 停用）× 3 档位 + 风控预设（唯一数据源）
    ├── sizing.js     # 仓位换算：三重预算取最小 → 手数
    ├── strategy.js   # 信号判定（按所选策略+档位，已收盘 K 线）
    ├── risk.js       # 风控前置（fail-closed）
    ├── budget.js     # 程序可支配总金额 + 程序自有仓位台账（资金上限硬约束）
    ├── order-guard.js # 防重复下单三道防线：同币冷却 / 查未完成委托 / 查可用余额
    ├── safety.js     # 运行期安全内核：异常聚合、连续失败熔断、台账偏差检测
    ├── position.js   # 「程序自己的仓位」判定与平仓计划（纯函数）
    ├── partial.js    # 部分止盈：浮盈达阈值时 reduceOnly 平掉一部分
    ├── regime.js     # 行情状态诊断（趋势/震荡/蓄势/急变四态）+ 策略适配度
    ├── adaptive-share.js # 跨进程共享自适应决策：live 写入、demo 跟随
    ├── trade-sync.js  # 同步开单共享成交意图：live 写、demo 读、幂等游标
    ├── trade-sync-signal.js # 同步跟随信号：语义抄实盘，张数按跟随盘预算重算
    ├── event_merge.js # 事件流水双盘合并（实盘+模拟盘按时间倒序）
    ├── loops.js      # 循环状态纯函数：进程存活判断、状态解析、启动对账
    ├── profiles.js   # 实盘 / 模拟盘两份 profile（共用设置同步写入）
    ├── account.js    # 账户绑定：填 OKX UID，调官方 CLI 读回真实 uid 比对
    ├── authfix.js    # 私有接口鉴权失败的自动诊断 + 自动修复建议
    ├── ai.js         # 外部 AI 否决门（可选，默认关闭）
    ├── trader.js     # 自动买卖流程 + 常驻循环
    ├── watch.js      # 盯盘单轮 + 常驻循环
    ├── backtest.mjs  # 离线回测基座（不连网、不下单、不读写凭据）
    ├── version.js    # 版本号单一事实源（读 package.json；校验/递增纯函数）
    ├── cli.js        # 独立运行入口 status/matrix/preset/check/doctor/watch/trade
    └── _test_*.mjs   # 离线单测（覆盖策略/风控/预算/同步开单等，全量 npm test 一键回归）
```

## 硬门禁（默认全关，安全边界）

未给出的信息一律 `[待补充:……]`，**不假设、不缩小、不扩展**交易范围：

- `[待补充:「所有的板块」的具体范围]`、`[待补充:交易品种]`、`[待补充:策略规则]`、`[待补充:账户权限]`、`[待补充:风控边界]`、`[待补充:实盘/模拟盘]`、`[待补充:插件目标平台]`、`[待补充:运行环境]`。

门禁规则（`engine/config.js` preflight + `engine/risk.js`）：

1. 交易目标集合为空（`scope.sectors` 与盯盘货币里都没有 SWAP/SPOT）⇒ 遍历集合为空 ⇒ **零订阅、零展示、零下单**。
2. 风控边界任一为 `[待补充]` ⇒ `riskCheck` fail-closed 拒单（宁可不下，不擅自放宽）。
3. `mode` 未填 `demo`/`live`、`engine.enabled=false`、或 `engine.dryRun=true` ⇒ 不过门禁，只记录「下单意图」，绝不真实下单。注意 `mode` 与 `dryRun` 是两件事：`mode` 决定走实盘还是沙盒接口，`dryRun` 决定是否真实下单；`demo + dryRun=false` 是「沙盒假钱 + 真实下单」，能看到持仓与成交。
4. 启动交易：在「实盘设置」页「运行模式」勾选 **实盘** 或 **模拟盘**（可同时，各自独立启停），勾上即启动该盘循环（`POST /api/loop/start {kind:'trade:live'|'trade:demo'}`），取消即停。仍需清单全绿 + 共用预算已填 + 不含 `[待补充]`。
5. **手动挂单防重（按方向）**：自动下单前 `engine/order-guard.js` 会查该币种的未完成委托单；若存在**同币种、同方向**的挂单（开多遇 buy/long 挂单、开空遇 sell/short 挂单），跳过本次自动开单，避免与手动挂单重复建仓；**反方向挂单不拦、其他币种不受影响**。挂单方向无法判定时 fail-closed 保守跳过。这条同时覆盖插件内手动挂单与 OKX 网页/App 挂的委托单。
6. **最低可用资金硬规则（2026-12-22）**：开新仓前校验 OKX 账户 USDT 可用余额 `availBal`，**可用资金不到 100 USDT，或可用余额取不到，一律 fail-closed 拒绝开新单**；自动开单与手动开单（现货买入、合约开多/开空）都适用。**平仓/减仓不受此限**（`reduceOnly` 平仓、现货卖出、程序代平手动仓等不拦）。不得通过 `engine.orderGuard.checkAvailableBalance` 等配置开关关闭或放宽本规则。

## 安装与运行

> **装到另一台机器**：见 [INSTALL.md](./INSTALL.md)（前置依赖、安装步骤、常见问题）。
> 也可直接分发 `npm pack` 生成的 tarball。

```bash
# 1) 官方轮子（[待补充:运行环境] 确认后）
npm install -g @okx_ai/okx-trade-cli
okx config init                    # 凭据只写本机 ~/.okx/config.toml，不进本仓库

# 2) DSH 插件：Plugins → Add plugin 选本目录（或 profile install_bundle）
#    cordis.patch.yml 只注册本插件宿主入口，交易全部走官方 CLI，
#    不依赖 MCP server，干净机器上也能直接装。
#    想额外用官方 MCP 工具，请用 DSH 的 MCP 设置页单独加
#    @okx_ai/okx-trade-mcp，不要写进本包（那需要 dsh-mcp-client，并非每台客户端都有）。

# 3) 配置
cp config.example.json config.json
#    填 mode/scope.sectors/watch，逐项清掉 [待补充]
#    账户不用填 profile 名：只填 OKX 账户 UID → 界面点「绑定账户」（两盘共用绑定），或
#    node engine/cli.js --config config.json bind --uid <你的 OKX UID>
#      （插件调官方 CLI 读回这把 key 的真实 uid 比对，一致才写盘并回填权限）
#    策略与风控不用手填：界面点选策略卡 + 档位 → 自动填入，或
#    node engine/cli.js --config config.json preset --strategy <id> --tier <id>

# 4) 独立引擎（不依赖 DSH 也能跑）
node engine/cli.js --config config.json status       # 门禁状态 + [待补充] 清单
node engine/cli.js --config config.json matrix       # 11 策略 × 3 档位完整参数表（9 启用 + 2 停用）
node engine/cli.js --config config.json doctor       # 官方 CLI 体检 + 只读行情
node engine/cli.js --config config.json watch-once   # 盯盘单轮
node engine/cli.js --config config.json trade-once   # 扫描单轮（不过门禁不下单）
node engine/cli.js --config config.json watch        # 常驻盯盘
node engine/cli.js --config config.json trade        # 常驻自动买卖
```

自检（不接账户）：`node engine/cli.js --config config.selftest.json status` / `watch-once` / `trade-once`。`config.selftest.json` 已带 `donchian-breakout + balanced` 与对应风控数值，但仍是 `enabled=false / dryRun=true`，只验结构不真下单。

离线单测一把跑完：`npm test`（当前 **662 项**，覆盖策略库、信号判定、交易目标、组单参数、仓位规则、预算台账、行情适配、刷新间隔、涨跌口径、版本号、鉴权分类、profiles、部分止盈、常驻循环等）。

## 交易范围与盯盘货币

设置页「实盘设置」页有独立的「交易范围」卡，**四种范围各自是什么、能不能自动买卖，一眼看清**（2026-12-26 已移除交割期货、期权、合约网格、现货网格）：

| 类型 | 代码 | 自动买卖 | 手动买卖 | 说明 |
| --- | --- | --- | --- | --- |
| 合约（永续） | `SWAP` | ✅ **必选**（不可取消勾选） | ✅ | 双向持仓，按档位杠杆 |
| 现货 | `SPOT` | ✅ 可勾选 | ✅ | **只做多**；不加杠杆（`tdMode=cash`）；不传 `posSide`/`reduceOnly` |
| 合约马丁格尔 | `CONTRACT_MARTINGALE` | ✅ 可勾选 | — | 程序内马丁策略（非交易所机器人），作用于 `SWAP`，受全部风控/预算闸约束 |
| 现货马丁格尔 | `SPOT_MARTINGALE` | ✅ 可勾选 | — | 程序内马丁策略，作用于 `SPOT`（只做多） |

- **「交易范围」卡**：**四个勾选框**（合约 SWAP / 现货 SPOT / 合约马丁格尔 / 现货马丁格尔）控制哪些范围纳入自动买卖，全部多选、勾完立刻落盘（`POST /api/scope/types`，字段 `scope.allowedInstTypes` 与 `scope.allowedBotTypes`），下一轮扫描即生效。**其中「合约 SWAP」为必选、不能取消勾选**（界面拦截取消，后端 `POST /api/scope/types` 也会强制保留 `SWAP`）；其余三项合计至少保留一种，否则自动买卖零目标。
  - 机器人类型是**程序内策略**，不是 OKX 交易所机器人：马丁信号与现有策略走同一条下单链路（预算闸 / 最低可用资金 / 风控 / 强制止损闸 / 防重复 / 台账）；同一标的按「合约马丁 → 现货马丁」优先级只运行一个。
  - 卡片下方**虚线框按当前勾选动态显示对应的完整介绍**（四种类型各自说明入场/加仓/止盈与限制，取消勾选即移除该段说明）。
  - 悬浮窗**不显示**交易范围文字；交易范围只在设置页勾选/切换，悬浮窗只按板块展示实盘/模拟盘持仓与两个机器人板块。实盘 / 模拟盘板块在**对应盘有仓位、或该盘交易循环单独在运行时**，点右上角「实」「虚」才显示窗口（运行中但空仓时显示「运行中 · 暂无仓位」，按钮悬停提示「运行中 · 暂无仓位」；未运行且无仓位时点按钮不出空窗口，悬停提示「未运行且无仓位，暂不显示窗口」）；右上角「合马 / 现马」两个按钮**默认不选中**，只控制板块显隐（存 `localStorage`，不影响交易）：点一次 = 隐藏，**即使该板块有仓位也不再自动出现**；再点一次 = 恢复显示。机器人板块的自动展示也受这个显式隐藏约束，刷新/重启后保持。两个机器人板块有仓位（程序仓，或马丁格尔板块的手动仓）时自动展示，按钮选中则即使未开仓也照常出现并标注「未开仓」，板块头部不显示「未启用该交易范围」文字，未启用时只在控制栏按钮悬停提示「在『实盘设置 → 交易范围』勾选」（按钮文字分别用板块各自的颜色：合约马丁格尔浅黄、现货马丁格尔亮灰紫；选中为对应色实线框、未选中无边框）；只显示有仓位的币种，币种文字颜色：做多红 / 做空绿；板块标题颜色：合约马丁格尔浅黄、现货马丁格尔亮灰紫。
  - `config.js`：`ALLOWED_INST_TYPES = ['SWAP','SPOT']`（自动与手动同一份）；`normalizeScopeTypes()` 统一校验，服务端不信任前端。
  - `inspectInstruments()` 把越界标的放进 `excludedInstruments`，`preflight()` 有越界项即 `canTrade=false`；`riskCheck` 再按类型白名单拒一次（`scope_rejected`）。
- **现货的两个硬限制（写死，不可配置）**：
  1. **只做多**：`sell` 信号一律跳过（`strategy.js`「现货只做多」）。
  2. **买入按 USDT 金额下单**：OKX 统一账户现货市价买入必须 `--tgtCcy quote_ccy`（传币数量即使金额远超最小额也会报 `51020`，2026-12-02 demo 实测），所以界面「买入币」的数量单位是 **USDT**；卖出仍按币数量（base_ccy 实测正常），平仓用**真实余额币数**（不用台账估算值，避免残留 dust）。
- **关注清单是统一一份、勾选式**（「系统设置」页「关注的交易货币」卡）：一格一个标的，点一下勾上、再点一下取消，**勾完立刻落盘**（`POST /api/watch/toggle` + `POST /api/scope/toggle`）。
  - 勾上的标的若类型在「交易范围」内 → 纳入自动买卖。
  - 候选默认 5 币：`BTC/ETH/SOL/DOGE/OKB-USDT-SWAP`；需要别的用「手动添加」，类型下拉 `SWAP`/`SPOT`，候选列表从当前环境实时拉取（`/api/available-instruments`）。
  - **全部取消 ⇒ 交易目标为空 ⇒ 零订阅、零下单**，这条硬门禁不变。
  - 服务端 `setScopeItem()` 两道校验：`isValidInstId` 正则 + `isAllowedInstType`；上限 50 个；POST 需 `x-okx-ui: 1`。
  - 勾选即时写盘，所以表单自动保存**不会重写** `scope.sectors` / `watch.symbols`（`buildConfigFromForm()` 保留服务端当前值）。
- **交易目标是两处并集**：`tradeTargetsOf()` = `scope.sectors ∪ watch.symbols`（类型属于交易范围勾选类型的，按 instId 去重）。
- **刷新间隔**：`watch.refreshMs` 默认 **3000 ms**、下限 **2000 ms**（看板 / 悬浮窗 / ticker 缓存共用）；`watch.intervalMs` 控制盯盘轮询，默认 1000 ms、下限 1000 ms。
- **关注管理在系统设置页「关注的交易货币」卡（常显不折叠）；原始配置入口已移除**（所有设置通过分区表单自动保存，避免手改整份 JSON 覆盖刚勾选的范围/关注）。

## 运行模式（实盘 / 模拟盘，可同时跑）

设置页「实盘设置」页第二张卡「运行模式」，位于「自动买卖循环」上方。

- **交易循环启停各盘独立**：实盘、模拟盘各有自己的勾选框，**可以同时开启**，两边各起一个 `engine/cli.js trade --config data/run/<盘>.json --quiet` 进程，各写自己的台账（`data/program_positions-<盘>.json`）与日志（`data/events-<盘>.jsonl`），各有自己的只读快照（`data/readonly_snapshot-<盘>.json`）。
- **每盘各自的启动/停止勾选框**（`POST /api/loop/start {kind:'trade:live'|'trade:demo'}` / `POST /api/loop/stop`）：SIGTERM 后进程几秒内退出，悬浮窗对应板块立刻消失；操作只影响该盘循环。
- **设置共用**：策略、风控、交易范围、关注货币、预算、只演练、允许对冲与账户 UID 绑定都只有一套；界面自动保存会同步写入 `live` 与 `demo` 两份 profile（`config.profiles.json`），两盘同时生效。预算共用（`POST /api/profile/budget {budgetUsd}`），只演练/允许对冲共用（`POST /api/profile/engine {dryRun|allowHedge}`），账户绑定两盘都校验通过才写（`POST /api/account/bind {uid}`）。界面不再有「编辑实盘配置 / 编辑模拟盘配置」和「配置编辑对象」卡。
- **两个共用引擎开关**（同时写两盘，`POST /api/profile/engine {dryRun|allowHedge}`）：
  - `engine.dryRun`（「只演练（不真下单）」）：两盘共用，true 时即使循环在跑也只记意图。
  - `engine.allowHedge`（「允许同币种多空并存」）：两盘共用，true 时 `decide()` 不再 close-first，同标的多空可并存；同向仍只持一笔。
- **`mode` 与 `dryRun` 是两件事**：`mode` 决定走哪套接口（live=实盘真钱 / demo=沙盒假钱），`dryRun` 决定是否真实下单。推荐组合：`live+ false`（真钱真下单）、`demo + false`（沙盒真实下单，能看持仓/成交/盈亏）。
- **面板手动重启不会自动恢复循环**：走外部启动路径不触发 `index.js` 的版本升级恢复逻辑；发版触发的自动重启才恢复。

## 同步开单（实盘主导 · 模拟盘跟随，验证策略有效性）

设置页「实盘设置」页「同步开单」卡，一个开关同时写两盘（`POST /api/trade-sync {enabled}`），**默认关闭**（关闭时两盘各自独立扫描，原行为不变）。

- **开启后**：实盘（writer）照原策略独立决策下单，每次真实成交后把成交意图（方向、策略、止损止盈语义）写到共享文件 `data/shared/trade-sync-orders.json`；模拟盘（reader）停止自身扫描，只消费未跟随过的实盘订单，在相同时刻、相同方向、相同策略跟随开仓。
- **张数按共用预算缩放**：跟随者用 `computeSize` 按两盘共用的 `engine.budgetUsd` 重算张数，绝不照抄实盘金额。止损止盈百分比抄实盘那根 K 线的 ATR 归一化值，触发价按跟随者当前价重算。
- **绝不绕过安全边界**：跟随信号回到 `tradeOnce` 走与本盘正常信号完全相同的预算闸、风控、`scope` 越界、冷却、挂单/成交防重、可用余额、AI 否决门等全部链路；现货只做多、fail-closed 全部保留。被拒的订单不写游标，下一轮继续尝试（不会因暂时拒单就永久丢失）。
- **幂等去重**：以实盘 `clOrdId` 为唯一 id，跟随成功后写游标 `data/shared/trade-sync-cursor.json`，重启/多轮不会重复跟单；共享记录带 TTL（默认 60 秒），过期不再跟随（避免补一堆积压旧单）。
- **用途**：让两盘在同一策略、同一时刻、同一方向开仓，便于对照两盘盈亏曲线验证策略有效性（张数按共用预算缩放，收益率可直接比较）。

## 两段式部分止盈（1.9.0 引入，2026-12-20 改为两段）

程序仓浮盈达到第一阈值时自动下 `reduceOnly` 市价单平掉 **70%** 落袋，继续涨到第二阈值时把**剩余全部**平掉（该笔完全落袋）：

- **第一段**：浮盈达 `risk.partialTakePct` → 平掉 `risk.partialTakeFrac` 比例（三档统一 **70%**）。
- **第二段**：浮盈继续达 `risk.partialTakePct2` → reduceOnly 平掉剩余全部（100%，不再留仓给 TP/SL）。
- **默认开启**：选定档位后自动带上两段参数，无需手动开；未选档时三个值保持 `0` = 关闭（fail-closed，preflight 本就会因 `[待补充]` 字段拒单）。要手动改在「风险控制 → 风控边界」填触发%。
- **三档各有自己的两段触发%**（越保守两段触发都越早；第一段落袋比例统一 70%）：

  | 档位 | 第一段触发% | 第二段触发% | 第一段落袋 | 第二段落袋 |
  | --- | --- | --- | --- | --- |
  | 激进 `aggressive` | 5.0 | 7.0 | 70% | 剩余 100% |
  | 平衡 `balanced` | 4.5 | 6.5 | 70% | 剩余 100% |
  | 稳健 `steady` | 4.0 | 6.0 | 70% | 剩余 100% |

  约束：`pct1 < pct2 < takeProfitPct`（各档 TP 8.2 / 8.5 / 9.0，均大于二段 7.0 / 6.5 / 6.0）——否则第二段永远等不到（OCO 的 TP 会先全平）。
  2026-12-21 按 210 天 15m BTC 网格回测重定：原值（7/8、5.5/7.5、4.6/7）二段太贴 TP、一段太高，收益/回撤比普遍偏低；新值二段统一拉到 7 附近、间隔 2%，`engine/scan-partial.mjs` 可复现。2026-12-25 回溯复测了开启与关闭两段的对比：在 25d 5 标的口径下关闭两段收益反而更高（narrow 梯度 +588.1% vs 开启 +424.4%），但两段止盈按用户 2026-12-20 要求保留默认开启，以牺牲部分上行换取提前落袋与回撤控制；详见 `docs/STRATEGY_REVIEW_2026-12-25.md` 第 7.3 节。单利、仅参数间相对比较、非真实收益，单一 BTC 数据有过拟合风险，建议先小仓位观察。

- **与 ATR 归一化联动**：开了 `slAtrMult > 0`（止损按 ATR 缩放）后，两段的实际触发点都会**同比例缩放**——`实际触发% = partialTakePct(2) × (实际止损% / 配置止损%)`（`engine/strategy.js` 里 `slBasis === 'atr'` 的分支）。波动大时止损放宽，两段落袋点也随之推后；波动小时反过来。台账里记的是**触发那一刻的实际值**（`partialPct` / `partialPct2`），所以事后看回测口径要对得上。
  **2026-12-25 安全约束**：三档预设 `slAtrMult=0`（默认关闭）、`slAtrMaxPct` 与本档 `stopLossPct` 对齐（3.0 / 3.2 / 3.3），即手动开启 ATR 止损时**只收紧不放宽**，避免实际止损宽于 `computeSize` 的固定止损风险基数；回溯显示在「不放宽止损」约束下启用 ATR 止损 25d 略好但 210d 腰斩，故不默认开启。
- 只动台账里的程序仓、只减不加；每条仓按台账 `partialStage` 推进（0→1→2，全平后结束），重启不重复；旧台账 `partialDone=true` 视为已完成第一段。
- 第二段按台账剩余张数整笔全平（`closePlan` 会做 1e-8 归一，不会因取整留碎仓）；张数与交易所持仓不一致时跳过（防人工仓污染均价）；未过门禁（canTrade=false / dryRun=true）只记 `partial_take_intent` 不下单。
- 回测依据（210 天 15m 含费 0.05%）：把止盈整体缩小到 1.5~3% 全是负期望（1~3% 是噪音区，胜率能到 60% 仍亏）；「浮盈 +2% 先平一半、剩余跑 TP9%」把最大回撤从 87% 降到 46%、胜率从 27% 升到 54%，代价是净收益降到约 1/3——这是唯一兼顾「落袋」与「正期望」的做法。2026-12-20 改为两段（第一段 70%、第二段全平），三档触发点在此基础上单调调整。

## 行情首页（合约 / 现货 / 合约马丁格尔 / 现货马丁格尔 四页签 + 我的关注 + 涨跌%）

「盯盘看板」页顶部是行情首页，表格本身只读，**不会因为出现在这里就变成可交易**；但勾进「我的关注」的标的，只要它的类型在「交易范围」里勾选过，就会进交易目标（见「交易范围与盯盘货币」）：

- **时间一律北京时间**：事件流水、盯盘页时间戳都显示北京时间（UTC+8）——日志 `ts` 写成带 `+08:00` 偏移的 ISO（`Date.parse` 仍可解析、排序不受影响），前端统一按北京时间显示，历史 UTC 日志也能正确换算；时间戳只显示时钟读数，不带「更新」字样。
- **行情表格紧凑布局**：按内容宽度靠左排列、列间距收紧，右侧预留一列空白方便后续新增列信息。
- **四个页签**：`合约`（SWAP）、`现货`（SPOT）、`合约马丁格尔`（SWAP 行情）、`现货马丁格尔`（SPOT 行情）两个机器人板块，切换只改展示、不改任何配置。机器人板块的行上会附带该机器人类型的启用状态与当前层数标签（未启用时页签提示去「实盘设置 → 交易范围」勾选）。
  - 看板行情表格合并为一张表：**主流只显示前 5 个币种**，其后依次展示本类型「我的关注」（来自插件「系统设置 → 关注的交易货币」，按类型分页；与主流前 5 重复的标的只显示一次）。整表只读。
  - 现货页仅行情；SPOT 只有同时勾进「交易范围」才参与自动买卖（只做多、不加杠杆）。
- **关注的标的统一在「系统设置 → 关注的交易货币」卡里管理**（带实时价格、勾选即落盘）；看板行情表只读展示主流前 5 个币种与这些关注币种（关注排在其后），勾进关注的标的仍会进交易目标（类型须在「交易范围」里勾选过）。
- **涨跌百分比**：默认 **今日涨跌** `(last − sodUtc8) / sodUtc8 × 100`（`sodUtc8` = 北京时间今日 00:00 开盘价，与 **OKX App / 官网行情列表显示一致**）；可在设置页下拉切到 **24 小时涨跌** `(last − open24h) / open24h × 100`（滚动 24h，对应 OKX 字段 `open24h`）。两种口径同一天可以差好几个百分点甚至符号相反（例：全市场 24h 涨 5%、今日跌 1.5%），所以默认必须跟用户所见同口径；配置项是 `watch.changeBasis`（`today` / `24h`，非法值一律回落 `today`）。**红涨绿跌**（A 股配色）、保留 2 位；同时显示 24h 高/低。批量接口一次拿全市场（SPOT/SWAP），短 TTL 缓存（跟随 `watch.refreshMs`，默认 3 秒、下限 2 秒），前端按同一间隔自动刷新。基准缺失时显示 `—`，绝不显示错误的 0%。
- 行情统一走 `GET /api/quotes`：`market` 字段返回 `swap / spot` 两组（各含 `mainstream`、`favorites`）与 `contractMartingale / spotMartingale` 两个机器人板块（各含 `mainstream`、`favorites`、`positions`、`enabled`、`hint`，行上附 `botType` / `botEnabled` / `botLayers` / `botAvgPx`，`positions` 行另带 `botPosSide`，来自实盘+模拟盘两盘有仓位的机器人币种），并保留旧 `contract` 兼容，同时返回 `custom`、`confirmed`、`board`、`positionQuotes`；设置页看板、仓位表与浏览器浮层全部消费这同一份统一行情。`GET /api/market` 仅作兼容入口返回同一 `market` 视图。`/api/symbols` 增加 `spotPresets` 一键候选。

### 坐标图（点哪一行就看哪个标的）

行情表下方跟着一张 K 线图，默认显示当前页**第一行**，点任意一行（我的关注里的任一标的）就切过去：

- 手画蜡烛：`<svg>` 直接渲染，零依赖。红涨绿跌，影线=最高/最低、实心=开盘/收盘；最后一根若未收盘画成半透明。左侧价格轴 5 档，下方是起止时间与区间涨跌。支持鼠标滚轮缩放（以指针位置为锚点，最少 12 根）与按住左键拖动平移；切换标的或周期时恢复默认全量视图，默认视图跟随最新 K 线刷新。鼠标悬停在某根 K 线上时，图上会弹出该根 K 线的悬浮信息（时间、开盘/最高/最低/收盘、涨跌幅、成交量，未收盘会标注）。
- 周期五档：`15m / 1H / 4H / 1D / 1W`（对应官方 `market candles` 的 `--bar`；默认 1H）。切页签时保留已选标的；标的从当前页消失才回退到第一行。
- 只读接口 `GET /api/chart?instId=&bar=`（300 根，官方返回最新在前这里翻成旧→新；左侧价格刻度左对齐并收窄，给 K 线留出更多宽度；缓存取 `max(8 秒, watch.refreshMs)`，前端按「刷新间隔 × 3，最少 8 秒」自动刷新，窗口尺寸变化时重绘）。`instId` 不合法或 `bar` 不在白名单一律 400。
- 图表数据也走 `engine/okx.js` 的 `market.candles` 与 `engine/indicators.js` 的 `parseCandles`，和策略算指标用的是同一条链路 —— 图上看到的和策略判断用的是同一份 K 线。

## 设置界面（内嵌 + 本地 Web UI，零第三方依赖）

设置界面内嵌在 DSH 的插件设置分区里（iframe 载入本机 UI 服务），不弹独立窗口、不启动独立进程：
- DSH 设置页「OKX自动交易」分区里直接展示本机 UI 服务（iframe 载入 `http://127.0.0.1:8765`）——配置、盯盘与 K 线图直接显示在 harness 里。界面宽度自适应 iframe，**没有横向滚动条**，直接贴合设置面板宽度（表格、风控栅格、币种勾选格在窄栏里自动折行/收窄）。
- 网页方式保留（调试/远程看都方便）：
```bash
npm run ui        # 等价于 node ui/server.js
# 打开 http://127.0.0.1:8765   （也可在 DSH 里 sidebar_open 该地址）
```

## 背景色（主题）

系统设置页顶部「外观」卡可切 **跟随系统 / 亮色 / 暗色**，点一下立即生效并记住（存在 `ui_prefs.json`，与 `config.json` 完全分离，不参与引擎/风控/preflight）。「跟随系统」会跟随 Windows 的浅色/深色设置实时变化。

「外观」卡的 **滚动内容** 可自定义悬浮窗滚动播报窗口的播报项（保存到 `ui_prefs.json` 的 `floatFeed`，默认仅「即时大新闻」）：即时大新闻、24H 多空比、当前开仓币种资金费率（有多个开仓币种时依次显示并标注币种）、主动买卖量、K 线（周线 / 日线 / 4H / 1H）、清算地图；可多选轮流滚动，全部取消勾选时不显示滚动内容。

`ui/server.js` 只监听 `127.0.0.1`，复用 `engine/` 与官方 CLI，五项菜单：

- **盯盘看板**：行情首页（合约/现货切换 + 主流与我的关注行情 + 涨跌%，默认 **3 秒**自动刷新，可在「系统设置 → 基本」的「刷新 ms」改，下限 2000ms）、坐标图、我的仓位（平铺显示，实盘/模拟盘靠币种颜色区分；手动仓按分仓合约逐条显示，可平手动差额张数；显示口径由「仓位显示」卡两个开关控制）。盯盘循环在插件启动时自动开启，本页不再提供启停按钮。顶部状态条常驻显示 CLI / 鉴权 / 模式 / 可交易 / 盯盘 / 自动买卖六项。
- **系统设置**：卡片依次为外观、基本、关注的交易货币（原始配置入口已移除）。顶部「外观」卡可切主题并可开关悬浮窗、勾选滚动内容；「基本」卡压成**一行**（账户 UID / 「绑定账户」 / `interval(默认 1000ms)` / `refresh(刷新间隔，默认 3000ms，下限 2000)` / `bar` 控件并排，窄屏 <1000px 才换行）；「关注的交易货币」卡一格一个标的，点一下即落盘，可手动添加完整 instId。账户只填 OKX 账户 UID，点「绑定账户」由官方 CLI 分别读回实盘与模拟盘真实 uid 比对（两盘都一致才写、否则拒绝且配置不改）。**两页已没有「保存配置」按钮**：所有设置改动（风控数字、K 线周期、策略档位、AI 字段等）都会在改完后自动保存并即时生效（700ms 防抖），下一轮扫描起生效。自动保存写入工作区 `config.json`（已被 `.gitignore` 排除）。
- **风险控制**：卡片依次为**策略选择**（九选一，11 策略库中已停用 `bollinger-reversion`、`rsi-extreme`）、**风险档位**（三选一：激进/平衡/稳健）、**风控边界**、**外部 AI 否决门**。策略卡 + 档位按钮点选 → 「应用（自动填风控）」自动填入风控边界，之后仍可微调；风控固定 4 列多行，数字框限宽 150px、熔断下拉 240px，不会被拉成一条长条。任何一项非数字即拒单；熔断开关必须为 true 才允许真实下单。AI 设置卡底部有「**测试连通性**」按钮：先自动保存当前表单，再按已保存的 `endpoint` / `model` / `apiKey` 发一次极小的真实请求并显示耗时与回复（不写判定缓存、不发交易事件、不影响门控）；`endpoint` 填服务根地址（如 `https://api.deepseek.com` 或 `https://host/v1`）会自动补 `/chat/completions`，完整路径保持不变。
- **实盘设置**：启用前检查（模式/标的/风控/可支配总额 全绿才可启动，带「重新检查」）+ **运行模式**（一个面板上下两行：实盘/模拟盘各自「启动 / 停止交易循环」勾选框，各自独立；「只演练（不真下单）」「允许同币种多空并存」各一个共用勾选框，两盘共享）+ **交易范围**（四种范围勾选：合约 SWAP / 现货 SPOT / 合约马丁格尔 / 现货马丁格尔，点一下即落盘）+ **仓位显示**（显示程序仓/显示手动仓两个开关，勾选即时生效）+ **同步开单**（一个开关写两盘，默认关闭）+ **自动买卖循环**（卡内是一份共用预算 `engine.budgetUsd`「程序可支配金额 USDT」，实盘与模拟盘同值，填了才允许自动买卖；启动/停止用上方运行模式里的勾选框，启动需门禁全绿 + 二次确认）。
- **事件流水**：`data/events.jsonl` 最近 120 条，行情/信号/拒单/委托/告警可回放。

安全边界（写进服务端代码，不是口号）：

1. `config.json` **永不保存** `api_key/secret_key/passphrase`——任何写进来的密钥字段被拒；凭据只在 `~/.okx/config.toml`。
2. 所有写操作要求同源自定义头 `x-okx-ui: 1`；`OPTIONS` 预检只放行 `127.0.0.1|localhost` 来源（挡跨站调用）。
3. 门禁仍由 `engine/config.js preflight` 全权把关，界面不绕过；启用 ≠ 启动循环 ≠ 下单。
4. 从 CLI 回来的错误串统一 `redact()`（脱敏 UUID/32 位十六进制/OK-ACCESS 头）后才经界面回显，避免密钥泄漏。
5. 启动自动买卖前会二次 `preflight` + 预算校验，任一不过直接拒绝且**不改动配置**；`trade-once` / 交易循环在门禁已开时额外要求显式 `confirm`。

## 悬浮窗（浏览器内浮层，跨平台零依赖）

从 1.0.0 起，悬浮窗是 **DSH 页面内的浮层**（`client.js` 注册到 `shell.overlay` 的 `okx-auto-trade-float`），不依赖 Python / tkinter / Windows。缺点是 DSH 最小化或关闭后不显示。

**怎么用**：设置界面 **系统设置 → 外观 → 悬浮窗** 点「开启」，右上角出现浮层；点浮层右上角 × 或设置里「关闭」可关掉。

- **折叠与拖动**：点控制栏左侧「显示行情」按钮可隐藏悬浮窗（折叠后只保留「显示行情」按钮，再次点击展开）；展开时按住标题栏拖动，折叠后可按住「显示行情」按钮自由拖到页面任意位置（移动超过 4px 不触发点击）。双击标题栏贴回右上。
- **滚动播报窗口**：「显示行情」右侧是独立带边框的滚动窗口（14px 粗体白字，右侧板块按钮压缩间距并右对齐以让出宽度），默认滚动加密货币即时大新闻；滚动内容可在设置页 **系统设置 → 外观 → 滚动内容** 自定义勾选（即时大新闻 / 24H 多空比 / 当前开仓币种资金费率（多币种标币种轮流；无开仓币种时回退关注永续最多 3 个，仍为空则兜底 BTC）/ 主动买卖量 / 周线日线 4H 1H K 线 / 清算地图），数据由独立子进程每 15 秒刷新一次；其中清算地图直接读取「BTC 开仓提示（每 10 分钟）」会话最新推送中的 CoinGlass 消息，详细播报**上方空单密集**与**下方多单密集**各 2–3 个价位及金额（金额统一以 M 为单位）并标注消息时间（会话不可用时回退 CoinGlass 公开接口，固定只用 CoinGlass、不使用 OKX 强平明细）；行情与统计以 CoinGlass 公开接口为主、Binance 与 OKX 辅助，CoinGlass 超时或被限频时自动降级到辅助源并在播报中标注辅助来源（CoinGlass 主源不标注）；新闻来源按优先级取数：第一来源为已登录 CoinGlass 的 ETH 实时行情数据（现价、24h 涨跌、持仓、多空爆仓与主动买卖等，整理成中文消息并定时更新）；第二来源为币安公告、第三来源为 OKX 公告，前三级全部失败才回退 CoinTelegraph 中英文 RSS；英文标题经 MyMemory 免费翻译接口译为中文后展示，翻译失败的英文条目直接丢弃（不显示英文原文），保证新闻全部中文显示；**仓位与交易数据始终只读取 OKX**。

- **开关**：服务端 `/api/float/start|stop` 只写 `data/float.on` 标记。
- **两个板块（上下）+ 两个机器人板块**：上=实盘、下=模拟盘，各自是自己的台账数据，接口 `/api/positions/dual` 分别按 `data/run/live.json` 与 `data/run/demo.json` 读台账 + 各自只读快照；每条仓位带 `mode` 与 `source`（`program` / `manual`）。用**文字徽标**区分板块，不靠颜色分盘。板块内先列**程序仓**；**手动仓子区块只在「仓位显示 → 显示手动仓」勾选且确有手动仓时才出现**，手动仓按 OKX 分仓合约逐条显示（每条独立子仓位 / posId 一行，币种后面不显示 `#短号`），可平手动差额张数，绝不误平程序仓。另两个机器人板块（`合约马丁格尔` / `现货马丁格尔`）：有仓位时自动展示、未开仓且按钮未选中时默认隐藏；两个机器人板块还额外列出 **OKX 交易所侧机器人持仓**（`bot dca` 马丁格尔，由刷新器子进程低频写快照、主进程只读文件；按 `algoId` 合并两盘去重，币名后标「手」（程序仓标「程」），不提供任何操作入口，改参/平仓须在 OKX 网页或 App 操作），右上角控制栏对应按钮「合马 / 现马」**默认不选中**，只控制板块显隐，存 `localStorage`，不影响交易；**隐藏优先于“有仓位自动展示”**（点一次隐藏，永久不出现在悬浮窗，直到再点一次恢复）。按钮选中后即使未开仓也展示板块并标注「未开仓」；未启用该交易范围时，板块头部与控制栏按钮上标出「未启用该交易范围」（提示在「实盘设置 → 交易范围」勾选）。机器人程序仓来自 `/api/quotes` 的 `positions`，头部显示已启用/未启用，行上显示当前层数。悬浮窗不再显示交易范围文字。
- **按运行状态显示**：某盘循环单独在跑时，即使暂无仓位，点「实」「虚」也能看到该盘空板（显示「运行中 · 暂无仓位」）；循环停了且无仓位时对应板块不显示；两盘都停显示「自动买卖未运行」。
- **每行的颜色 = 方向**：纯多 `#f6465d`（红）、纯空 `#2ebd85`（绿）、无仓 `#e8eaf0`（白，开仓价与浮盈显示「—」）；板块标题颜色：合约马丁格尔 `#f5e6a8`（浅黄）、现货马丁格尔 `#c8a2ff`（亮灰紫，黑底清晰可读）。同币种多空并存时，一行 = 一笔仓（按 `posSide` 展开）。
- **六列表格**：标的 / 开仓价 / 最新价 / 涨跌% / **保证金（USDT，交易所实仓真实值）** / 浮盈，表头对齐、等宽数字（`tabular-nums`），无仓的行保证金与浮盈显示「—」。**合约马丁格尔板块**用专属表头「均价 / 止盈价」，交易所机器人行第 2、3 列分别显示开仓均价与止盈价（无止盈价显示「—」）。
- **板块头部的「总盈亏」= 程序仓 + 手动仓合计**（手动仓没勾选显示时就是程序仓合计）。两盘总盈亏字体固定宽度左对齐，数字位数不同时上下也对齐。控制栏不显示时间，「显示行情」后直接是滚动播报窗口。
- **操作**：按住标题栏拖动、双击贴回右上；按住行上下拖拽排序（存在浏览器 `localStorage`，不影响交易）；点 `×` 关闭。
- **价格格式**：`pxFmt` 按量级固定位数（≥10 两位、≥0.01 四位、其余六位），与面板「我的仓位」一致。
- **支持两种类型**：关注里的永续与现货都会显示（同一份行情快照）。
- **数据源**：`/api/state`、`/api/quotes`、`/api/positions`、`/api/positions/dual`、`/api/float-feed`，均复用服务端缓存。

## 账户绑定（填 UID，不填 profile）

用户只需要知道自己的 **OKX 账户 UID**（网页「账户总览」或 App「个人中心」可查），不需要理解 `~/.okx/config.toml` 里的 `[profiles.xxx]`。

- 界面：「系统设置 → 基本」的「账户 UID」填数字 → 点 **绑定账户**（实盘与模拟盘都校验通过后同时绑定）。
- 命令行：`node engine/cli.js bind --uid <UID>`（只读查看当前 key 属谁：`node engine/cli.js account`）。

校验方式是**读回比对**，不是信任输入：插件调官方 `okx account config`，拿到这把 API Key 的真实 `uid`，与用户填的 UID 逐字比较。

- 一致 → 写入 `account.uid` + `verifiedAt`，并回填 `mainUid / perm / label`，同时把 `account.permissions` 由手填说明改为**读回的真实权限摘要**（如「API Key 权限 read_only（只读）、trade（交易）；无提现/划转权限；IP 白名单：未设置；主账户」）。
- 不一致 → 400 拒绝，返回这把 key 实际归属的 uid，**配置文件一字不改**。
- 未校验（只填了 UID 没点绑定）→ `preflight` 加一条阻断「账户 UID 尚未校验」，`canTrade=false`。

因此「填了 UID」和「绑定成功」是两件事：绑定成功以 `verifiedAt` 有值为准，门禁只认后者。

## 私有鉴权失败的自动诊断与自动修复

私有接口（需要签名：balance / positions / 下单）失败时，插件不再只回一句错误，而是**先分类、再给可执行动作，能安全的就当场自动修**。实现在 `engine/authfix.js`。

十个分类（`classifyAuthError`）：`env_mismatch` / `passphrase_wrong` / `header_encoding` / `clock_skew` / `ip_not_whitelisted` / `key_invalid` / `permission_denied` / `cli_missing` / `network` / `unknown`，每个分类都带中文原因、建议、`actions`（`auto` / `manual` / `command`）。

**能自动修的只有一种**：`50101 API Key 与环境不匹配`（`env_mismatch`）。判据是本地 `~/.okx/config.toml` 里 `[profiles.default]` 的 `demo` 标志——插件只读 `demo/site/default_profile` 三个安全键，**api_key / secret_key / passphrase 永不进入返回值**（有单测断言三条凭据不出现在输出里）。判定后只改 `config.mode` 一个字段，然后**真的重发一次** `account balance` 验证；`enabled` / `dryRun` 一律不动，所以不会因为「修好了鉴权」就变成会自动下单。

其余九类只给建议、不改配置：口令错要去 OKX 换 Key、IP 没加白名单要去 OKX 后台加、时钟偏差要校系统时间、`ByteString ... 65535` 是全角字符进不了 HTTP 头。这些都不是插件能替用户决定的。

三个入口：

```bash
node engine/cli.js auth                # 诊断，只读，绝不写盘
node engine/cli.js auth --fix          # 诊断 + 允许写 mode 一个字段
node engine/cli.js account             # 只看这把 key 属于谁（uid/权限/acctLv）
```

- 界面：1.2.0 起「链路体检」板块已移除；私有鉴权失败时顶部状态条的「鉴权」pill 显示失败，分类诊断与自动修正走 CLI `auth` / `auth --fix` 或接口 `POST /api/auth/diagnose|fix`。
- 接口：`POST /api/auth/diagnose`（只读，绝不写盘）与 `POST /api/auth/fix`（写 mode 一个字段后立刻复诊），都需要 `x-okx-ui: 1`。
- 循环/单轮：`engine/watch.js` 与 `engine/trader.js` 用 `noteAuthFailure()` 落 `auth_error` 事件，**同一分类 60 秒内只落一次**（同一进程内去重；常驻 `watch`/`trade` 循环因此不会每秒刷屏，单轮命令每次运行至多一条），也不阻塞盯盘。

顺带修掉的一个真实问题：Windows PATH 里 `okx` 有三个同名产物（无扩展名 bash 脚本 / `okx.cmd` / `okx.ps1`），`cmd.exe` 会命中无扩展名那个，导致 **exit 0 但 stdout 全空**，旧代码误报「JSON 解析失败」。现在 `engine/okx.js` 的 `resolveCliCommand()` 按 `PATHEXT` 主动解析到 `okx.cmd`，并且在「退出码 0 但无输出」时单独报 `emptyOutput`，不再把真实原因藏起来。

## 策略库与风险档位（11 策略库：9 启用 + 2 停用，× 3 档位）

「风险控制」页不再手填阈值 JSON：**点策略卡 → 点档位 → 「应用（自动填风控）」**，风控边界自动填入，之后仍可逐项手动微调（自动保存并即时生效）。数据源只有一份 `engine/strategies.js`（界面、CLI、文档共用，不会漂移）。

档位于 2026-12-01 由 10 档精简为 3 档（激进 `aggressive` / 平衡 `balanced` / 稳健 `steady`）。审视发现原 10 档里仓位、杠杆、单笔风险、回撤上限、下单频率、部分止盈六个参数同向单调，本质是同一个风险维度；杠杆在风险预算绑定下 8~30x 净收益完全相同，不该单独做档位维度。因此只保留三个锚点档，原值原样沿用（实盘常用的 `aggressive` 零变化）。**老档位 id 自动兼容**：`extreme/growth/plus` 归并到 `aggressive`，`even` 归并到 `balanced`，`cautious/conservative/ultra` 归并到 `steady`，老配置文件无需手动改。

2026-12-25 已完成近 25 天 5 标的 + BTC 210 天长样本的 11 策略 × 3 档位回溯评估，详见 [docs/STRATEGY_REVIEW_2026-12-25.md](./docs/STRATEGY_REVIEW_2026-12-25.md)。同日按回溯结论整改：
- **三档止损/止盈/单笔风险做出梯度**：止损 3.0 / 3.2 / 3.3%、止盈 8.2 / 8.5 / 9.0%、单笔风险 7 / 6 / 5%（仓位 40/20/12%、杠杆 19/16/14x 不变，盈亏比 2.66~2.73）；保留两段止盈默认开启，`slAtrMult=0` 默认关闭且 `slAtrMaxPct` 与本档止损对齐（只收紧不放宽）。
- **停用 2 个均值回归策略**：`bollinger-reversion`、`rsi-extreme` 标记 `status:'disabled'`，界面不再提供新选（已有配置仍可运行，11 策略定义与参数表保留便于回滚）。
- **整改 2 个策略阈值**：`ema-trend-pullback` 激进档 `pullbackRsi 55→50`；`dual-ma-cross` 三档统一 `8/40 + adxMin 28`。

```bash
node engine/cli.js matrix                      # 打印 11 策略 × 3 档位完整参数表（含 2 个已停用）
node engine/cli.js preset --strategy <id> --tier <id>   # 命令行等价于界面点选
```

### 策略库 11 策略：适用行情与信号逻辑（9 启用 + 2 停用）

判定一律用**已收盘 K 线**（避免盘中假突破），周期默认 `1H`，每次取 300 根。

**1. 唐奇安通道突破（海龟）· `donchian-breakout` · 趋势突破**

- 适用行情：单边趋势 / 趋势启动段。震荡里假突破多，靠止损压小亏损；走出大趋势靠少数大盈利覆盖小亏。
- 信号：收盘价 > 之前 `entryN` 根的最高价（**不含当前这根**）→ 多；收盘价 < 之前 `entryN` 根的最低价 → 空。出场靠止损/止盈（见下面「持仓规则」）。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**2. EMA 趋势 + 回调入场 · `ema-trend-pullback` · 趋势跟随（回调）**

- 适用行情：方向明确的趋势中段。不追突破，等回落到均线附近再顺势进场；震荡市没有趋势会自动不开仓。
- 信号：`EMA(emaFast) > EMA(emaSlow)` 且 收盘价 > `EMA(emaSlow)` → 只做多，再要求 `RSI(rsiPeriod) ≤ pullbackRsi`（不追在冲高位置）；空头完全对称（`EMA(emaFast) < EMA(emaSlow)`、收盘价 < `EMA(emaSlow)`、`RSI ≥ 100 − pullbackRsi`）。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**3. MACD 动量 + ADX 过滤 · `macd-momentum` · 动量**

- 适用行情：趋势加速段 / 动量延续。`ADX < adxMin` 视为震荡直接不开仓——这是它相对裸 MACD 交叉的核心改进。
- 信号：`dif > dea` → 多头方向；要求 MACD 柱（`dif − dea`）绝对值大于上一根（动量在扩张而非衰竭）；且 `ADX(adxPeriod) ≥ adxMin` 才允许开仓。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**4. 布林带均值回归 · `bollinger-reversion` · 均值回归 · 🚫 已停用（2026-12-25 回溯评估）**

> 回溯结论：25 天样本勉强为正、210 天长样本为负（-10.86%），趋势行情里反复接刀，判定为不可靠 ⇒ 界面不再提供新选（`status:'disabled'`）。已存在的配置仍按原参数运行，不静默改动。参数表保留便于回滚对比。

- 适用行情：震荡区间。价格触下轨并回升做多、触上轨并回落做空；**ADX 高于上限说明已进趋势，直接不做逆势**（避免接刀）。
- 信号：收盘价 ≤ 布林下轨（`bbPeriod`、`bbMult`）且 `RSI(rsiPeriod) ≤ rsiOversold` → 多；收盘价 ≥ 上轨且 `RSI ≥ 100 − rsiOversold` → 空；且 `ADX(adxPeriod) < adxMax` 才允许开仓。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**5. 双均线交叉 · `dual-ma-cross` · 趋势跟随（交叉）**

- 适用行情：趋势启动的第一根。快线上穿慢线做多、下穿做空；用 `ADX ≥ adxMin` 压掉区间里的反复假交叉。
- 信号：上一根 `EMA(fastN) ≤ EMA(slowN)` 且本根 `>` → 金叉做多；反向为死叉做空。交叉判定只看相邻两根，不追已经走完的行情。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**6. 量能突破 · `volume-breakout` · 突破（量能确认）**

- 适用行情：放量突破。价格创新高但成交量没放大时假突破概率显著更高，所以**量能是硬条件，不是加分项**。
- 信号：收盘价 > 前 `entryN` 根最高 **且** 成交量 > `volMult × 均量(volPeriod)` → 多；反向为做空；缩量突破一律不做。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**7. 肯特纳通道突破 · `keltner-breakout` · 波动率突破**

- 适用行情：波动收缩后的扩张。通道宽随 ATR 自适应，比固定 N 根通道更早捕捉到启动。
- 信号：收盘价 > 上轨 `EMA(kcPeriod) + kcMult × ATR(kcPeriod)` 且 `ADX ≥ adxMin` → 多；跌破下轨 → 空。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**8. 波动率压缩突破 · `volatility-squeeze` · 蓄势后突破**

- 适用行情：低波动横盘蓄势后的方向选择。布林带宽（`(上轨−下轨)/中轨`）≤ `squeezePct` 判定为压缩状态，随后收盘价突破唐奇安通道才进场。
- 信号：带宽 ≤ `squeezePct` 且收盘价 > 前 `breakN` 根最高 → 多；< 最低 → 空。压缩不足时一律观望。
- 与肯特纳的区别：肯特纳用 ATR 自适应通道、任何波动都能出信号；本策略**先要求波动压缩**再等突破，专抓「横久必跌/必涨」的启动段，假突破更少。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**9. 量能能量突破 · `volume-energy` · 量价共振**

- 适用行情：急涨急跌的量价共振段。成交量与 OBV 斜率两个量能维度同时确认，过滤掉无量异动。
- 信号：量比（当前量 / `volPeriod` 根均量）≥ `volRatio` 且 OBV 斜率方向向上 → 多；斜率向下 → 空；量比不足不进场。
- 与量能突破的区别：`volume-breakout` 用价格创新高+量能确认（趋势族）；本策略直接用**量能自身**作为触发方向（急变族），量在价先。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**10. RSI 极端反转 · `rsi-extreme` · 超买超卖反转 · 🚫 已停用（2026-12-25 回溯评估）**

> 回溯结论：放宽阈值后仍不稳（25 天样本 -4.36%、210 天样本仅 +2.10%），同属均值回归族在趋势行情失效 ⇒ 界面不再提供新选（`status:'disabled'`）。已存在的配置仍按原参数运行，不静默改动。参数表保留便于回滚对比。

- 适用行情：无趋势区间里的超买超卖拐点。`ADX ≤ adxMax` 才允许开仓，避免在强趋势里逆势接刀。
- 信号：`RSI(rsiPeriod)` 从 `rsiOversold` 以下拐头向上 → 多；从 `100 − rsiOversold` 以上拐头向下 → 空。
- 与布林带均值回归的区别：布林带用价格触轨 + RSI 双确认；本策略只看 RSI 极端拐头、门槛更严，专抓情绪极值反转。
- 止损距离 = `atrMult × ATR(atrPeriod)`，止盈按档位 `takeProfitPct`。

**11. 多因子趋势组合 · `multi-factor-trend` · 跨类别投票**

- 适用行情：强趋势延续。**跨类别投票制**（2026-12-02 重构）——五个**不同类别**的因子各投一票（多 +1 / 空 −1 / 弃权 0），只有同向票数、净胜票、跨类别数三者都达标才开仓。
- 五个投票源（刻意跨类别而非同源，避免出现「4 票全是趋势因子」的退化）：
  1. 趋势：唐奇安突破，收盘价 > 前 `voteDonchianN` 根最高 → 多，< 最低 → 空；
  2. 动量：MACD `dif/dea` 方向一致且柱较上一根扩张，且 `ADX ≥ adxMin` → 同向票；
  3. 量能：OBV（能量潮）近 `obvSlopeN` 根斜率方向，超过 `obvEps` 噪声阈值才投；
  4. 波动：布林带宽 ≤ `squeezePct` 压缩后，收盘价突破唐奇安通道 → 同向票；
  5. 反转：RSI 在 `rsiOversold` 极端后拐头，且 `ADX ≤ adxMaxForReversion`（只在无趋势时生效）→ 同向票。
- 开仓条件：同向票 ≥ `voteThreshold` 且（同向 − 反向）≥ `voteMinNet` 且同向票来自 ≥ `crossFamilyMin`（默认 2）个**不同类别**。
- **为什么要跨类别**：历史实盘 4435 条多因子信号 100% 是单边票（无一次分歧），因子高度同源导致「投票」退化成「四个趋势指标同时点头」，入场滞后、被自适应切走。引入量能/波动/反转类别后，各因子在不同行情下各自发言，质量比数量更重要。
- 止损距离 = `atrMult × ATR(atrPeriod)`（可启用 ATR 归一化），止盈按档位 `takeProfitPct`，部分止盈按两段式落袋：一段 `partialTakePct` 平 `partialTakeFrac`（70%），二段 `partialTakePct2` 平掉剩余全部。

### 三个档位（由激进到保守）

| 档位 | id | 定位 | 老档位归并 |
| --- | --- | --- | --- |
| 激进 | `aggressive` | 高杠杆高仓位，接受大回撤换高弹性 | `extreme` / `growth` / `plus` |
| 平衡 | `balanced` | **默认推荐**：风险与收益的中间值 | `even` |
| 稳健 | `steady` | 低杠杆，优先控制回撤，收益预期放低 | `cautious` / `conservative` / `ultra` |

### 策略库 11 策略 × 3 档位 完整参数对照表（9 启用 + 2 停用）

下表由 `engine/strategies.js` 的 `STRATEGIES` 实际参数生成，与程序运行值完全一致（改代码后请重跑 `node scripts/readme-variants.mjs --gen-params` 更新）。

**通用规则**：后半段对全部 11 个策略都一样（档位决定风控，不随策略变；其中 9 个启用、2 个已停用），前半段是各策略自己的参数。

#### 唐奇安通道突破（海龟） · `donchian-breakout`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>entryN</code></td><td>20</td><td>25</td><td>35</td></tr>
<tr><td><code>exitN</code></td><td>10</td><td>12</td><td>16</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### EMA 趋势 + 回调入场 · `ema-trend-pullback`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>emaFast</code></td><td>9</td><td>20</td><td>20</td></tr>
<tr><td><code>emaSlow</code></td><td>30</td><td>60</td><td>100</td></tr>
<tr><td><code>rsiPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>pullbackRsi</code></td><td>50</td><td>45</td><td>40</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### MACD 动量 + ADX 过滤 · `macd-momentum`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>macdFast</code></td><td>12</td><td>12</td><td>12</td></tr>
<tr><td><code>macdSlow</code></td><td>26</td><td>26</td><td>26</td></tr>
<tr><td><code>macdSignal</code></td><td>9</td><td>9</td><td>9</td></tr>
<tr><td><code>adxPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>adxMin</code></td><td>15</td><td>22</td><td>26</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### 布林带均值回归 · `bollinger-reversion`（**已停用**）

> **已停用（2026-12-25 回溯评估）**：回溯发现该策略在 25 天/210 天样本上失效（均值回归族在趋势行情反复被打脸），界面不再提供新选；已存在的配置继续按原参数运行，不静默改动。

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>bbPeriod</code></td><td>20</td><td>20</td><td>24</td></tr>
<tr><td><code>bbMult</code></td><td>2</td><td>2.2</td><td>2.3</td></tr>
<tr><td><code>adxPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>adxMax</code></td><td>28</td><td>24</td><td>22</td></tr>
<tr><td><code>rsiPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>rsiOversold</code></td><td>33</td><td>30</td><td>28</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### 双均线交叉 · `dual-ma-cross`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>fastN</code></td><td>8</td><td>8</td><td>8</td></tr>
<tr><td><code>slowN</code></td><td>40</td><td>40</td><td>40</td></tr>
<tr><td><code>adxPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>adxMin</code></td><td>28</td><td>28</td><td>28</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### 量能突破 · `volume-breakout`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>entryN</code></td><td>15</td><td>24</td><td>32</td></tr>
<tr><td><code>volPeriod</code></td><td>20</td><td>24</td><td>28</td></tr>
<tr><td><code>volMult</code></td><td>1.3</td><td>1.6</td><td>1.8</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### 肯特纳通道突破 · `keltner-breakout`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>kcPeriod</code></td><td>20</td><td>24</td><td>30</td></tr>
<tr><td><code>kcMult</code></td><td>1.6</td><td>2</td><td>2.2</td></tr>
<tr><td><code>adxPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>adxMin</code></td><td>15</td><td>22</td><td>26</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
</table>

#### 波动率压缩蓄势突破 · `volatility-squeeze`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>bbPeriod</code></td><td>20</td><td>20</td><td>24</td></tr>
<tr><td><code>bbMult</code></td><td>2</td><td>2</td><td>2</td></tr>
<tr><td><code>squeezePct</code></td><td>8</td><td>6</td><td>5</td></tr>
<tr><td><code>breakN</code></td><td>20</td><td>25</td><td>30</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
</table>

#### 量能能量突破 · `volume-energy`

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>volPeriod</code></td><td>20</td><td>20</td><td>24</td></tr>
<tr><td><code>volRatio</code></td><td>1.3</td><td>1.6</td><td>1.8</td></tr>
<tr><td><code>obvSlopeN</code></td><td>5</td><td>8</td><td>10</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
</table>

#### RSI 极端反转 · `rsi-extreme`（**已停用**）

> **已停用（2026-12-25 回溯评估）**：回溯发现该策略在 25 天/210 天样本上失效（均值回归族在趋势行情反复被打脸），界面不再提供新选；已存在的配置继续按原参数运行，不静默改动。

<table>
<colgroup><col width="40%" style="width:40%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"><col width="20%" style="width:20%"></colgroup>
<tr><th>参数</th><th>激进</th><th>平衡</th><th>稳健</th></tr>
<tr><td><code>rsiPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>oversold</code></td><td>30</td><td>25</td><td>20</td></tr>
<tr><td><code>adxPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>adxMax</code></td><td>30</td><td>26</td><td>22</td></tr>
<tr><td><code>atrPeriod</code></td><td>14</td><td>14</td><td>14</td></tr>
<tr><td><code>atrMult</code></td><td>2</td><td>2.2</td><td>2.5</td></tr>
</table>

#### 多因子趋势组合 · `multi-factor-trend`

| 参数 | 激进 | 平衡 | 稳健 |
| --- | --- | --- | --- |
| `adxPeriod` | 14 | 14 | 14 |
| `adxMin` | 23 | 26 | 28 |
| `voteThreshold` | 2 | 2 | 2 |
| `voteMinNet` | 1 | 1 | 1 |
| `crossFamilyMin` | 2 | 2 | 2 |
| `voteDonchianN` | 25 | 25 | 25 |
| `macdFast` | 12 | 12 | 12 |
| `macdSlow` | 26 | 26 | 26 |
| `macdSignal` | 9 | 9 | 9 |
| `obvSlopeN` | 5 | 8 | 10 |
| `obvEps` | 0.001 | 0.001 | 0.001 |
| `volPeriod` | 20 | 20 | 24 |
| `bbPeriod` | 20 | 20 | 24 |
| `bbMult` | 2 | 2 | 2 |
| `squeezePct` | 8 | 6 | 5 |
| `rsiPeriod` | 14 | 14 | 14 |
| `rsiOversold` | 30 | 25 | 20 |
| `adxMaxForReversion` | 30 | 26 | 22 |
| `atrPeriod` | 14 | 14 | 14 |
| `atrMult` | 2 | 2.2 | 2.5 |

### 行情适配提示（`engine/regime.js`）

策略卡上会打「适配 / 不适用 / 中性」徽标：按最近 K 线的 **ADX + ATR% 相对分位**判断当下属于**四态之一**——趋势市（ADX≥25）、震荡市（ADX≤18 且波动率居中）、低波动蓄势（ADX≤18 且 ATR% 近 100 根 ≤25 分位）、高波动急变（ADX≤18 且 ATR% ≥75 分位），介于 18~25 为中性。趋势类策略（唐奇安 / 均线回调 / MACD / 双均线 / 量能突破 / 肯特纳 / 多因子）在趋势市标「适配」；布林带 / RSI 反转适配震荡市；波动压缩策略适配蓄势态；量能能量适配急变态；蓄势态下趋势突破标「中性」（等扩张，不强行判不适用）。**这只是提示，不干预下单**：即使选了「不适用」的策略，程序仍会照常出信号，只是提醒你当下行情信号质量可能较差。

### 持仓规则（每轮下单前执行）

1. **同向不加仓**：该标的已有程序自己开的同方向仓位 → 本轮跳过，不会每轮重复加仓。
2. **反向先平**：出现反向信号时，先按 `--reduceOnly` 市价平掉程序自己的那笔反向仓，本轮不再开新仓；下一轮重新评估。
3. **只碰自己的仓**：上面判断只认本地台账 `data/program_positions.json`（每笔带 `okxa…` 前缀 `clOrdId`）。用户手工开的仓不在台账里，**既不计入额度，也不会被平掉或改动**。
4. **额度自动释放**：台账里有、交易所已没有的仓（手动全部平掉了）会在下一轮对账时剔除，预算额度立刻释放。若手动只平掉一部分，台账按真实成交张数等比缩减、剩余仓位继续占额度（不会整条删），且预算闸始终用「台账 vs 成交独立敞口取大者」——绝不让野仓逃出额度。
5. **出场**：开仓时随单挂好止损（档位 `stopLossPct`，2026-12-25 起三档梯度 3.0 / 3.2 / 3.3%）与止盈（`takeProfitPct`，三档梯度 8.2 / 8.5 / 9.0%），任一触发即离场；另有两段式部分止盈（浮盈达一段 `partialTakePct` 平掉 70%，达二段 `partialTakePct2` 平掉剩余全部）。程序不做「反向突破平仓」。


#### 唐奇安通道突破（海龟）（`donchian-breakout`）

| 档位 | entryN | exitN | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 20 | 10 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 25 | 12 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 35 | 16 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### EMA 趋势 + 回调入场（`ema-trend-pullback`）

| 档位 | emaFast | emaSlow | rsiPeriod | pullbackRsi | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 9 | 30 | 14 | 55 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 20 | 60 | 14 | 45 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 20 | 100 | 14 | 40 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### MACD 动量 + ADX 过滤（`macd-momentum`）

| 档位 | macdFast | macdSlow | macdSignal | adxPeriod | adxMin | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 12 | 26 | 9 | 14 | 15 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 12 | 26 | 9 | 14 | 22 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 12 | 26 | 9 | 14 | 26 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### 布林带均值回归（`bollinger-reversion`）

| 档位 | bbPeriod | bbMult | adxPeriod | adxMax | rsiPeriod | rsiOversold | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 20 | 2 | 14 | 28 | 14 | 33 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 20 | 2.2 | 14 | 24 | 14 | 30 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 24 | 2.3 | 14 | 22 | 14 | 28 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### 双均线交叉（`dual-ma-cross`）

| 档位 | fastN | slowN | adxPeriod | adxMin | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 5 | 25 | 14 | 15 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 10 | 50 | 14 | 22 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 15 | 80 | 14 | 26 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### 量能突破（`volume-breakout`）

| 档位 | entryN | volPeriod | volMult | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 15 | 20 | 1.3 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 24 | 24 | 1.6 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 32 | 28 | 1.8 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### 肯特纳通道突破（`keltner-breakout`）

| 档位 | kcPeriod | kcMult | adxPeriod | adxMin | atrMult | atrPeriod | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 20 | 1.6 | 14 | 15 | 2 | 14 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 24 | 2 | 14 | 22 | 2.2 | 14 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 30 | 2.2 | 14 | 26 | 2.5 | 14 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

#### 多因子趋势组合（`multi-factor-trend`）

> 三条件同时成立才开仓：唐奇安方向 + MACD 动量共振 + 放量，再加 `ADX ≥ adxMin`。MACD 固定 12/26/9。

| 档位 | ADX≥ | 同向票≥ | 净胜≥ | 唐奇安N | 均线快/慢 | ATR× | 仓位% | 杠杆 | 止损% | 止盈% | 一段% | 二段% | 一段落袋 | 单笔风险% | 回撤上限% | 每分钟单数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 激进 | 23 | 2 | 1 | 25 | 10/50 | 2.0 | 40 | 19 | 3.2 | 8.5 | 7 | 8 | 70% | 6 | 30 | 6 |
| 平衡 | 26 | 2 | 1 | 25 | 10/50 | 2.2 | 20 | 16 | 3.2 | 8.5 | 5.5 | 7.5 | 70% | 6 | 20 | 4 |
| 稳健 | 28 | 2 | 1 | 25 | 10/50 | 2.5 | 12 | 14 | 3.2 | 8.5 | 4.6 | 7 | 70% | 6 | 12 | 3 |

### 仓位怎么算（`engine/sizing.js`）

单笔张数取**四重预算的最小值**，再按 `lotSz` 向下取整；不足 `minSz` 直接不下单并写明原因：

1. 单笔风险：`风险基数 × riskPerTradePct ÷ 止损距离`。**风险基数 = 程序额度闸 `engine.budgetUsd`，不是账户全部 USDT**（2026-12-03 起）：程序只动用分配给自己的额度，账户里其它资金不计入单笔风险；这样单笔占用受额度约束，不会一笔吃掉大半额度。
2. 仓位杠杆：`风险基数 × positionPct × leverage`
3. 硬上限：`maxOrderSize`（单笔）与 `maxTotalPosition − 当前敞口`（总仓位）
4. 程序剩余额度：`(budgetUsd − 已用保证金) × leverage`

`maxOrderSize / maxTotalPosition` 默认留空 → 由 `positionPct × leverage` 派生（总仓位上限 = 单笔上限 × 3），运行时按**额度闸 `budgetUsd`** 计算，不写死金额、也不用账户全部权益。三档 `riskPerTradePct` 统一 **6%**（2026-12-03）。

### 策略与风控的安全边界

- 未选策略或档位（仍是 `[待补充]`）→ `tradeOnce` 直接落 `no_strategy` 事件、**零信号零下单**，不猜默认策略。
- 风控 8 项必填（`positionPct/leverage/stopLossPct/takeProfitPct/riskPerTradePct/maxDrawdownPct/maxOrdersPerMinute/circuitBreaker`）任一 `[待补充]` → fail-closed 拒单；`circuitBreaker` 必须为 `true` 才允许真实下单。两段止盈的 `partialTakePct/partialTakePct2/partialTakeFrac` 不在必填里——默认 0 = 关闭，选档后由预设自动开启，不影响拒单判断。
- 档位只影响**参数**，不影响交易范围：策略信号仍必须在 `SWAP/SPOT` 白名单内（`risk.js` + `trader.js` 双重拦截）。
- **强制止损闸（绝不裸仓）**：程序开仓必须带合法止损位，否则 fail-closed 拒单。止损位按「开仓价 × 档位 `stopLossPct`（三档梯度 3.0 / 3.2 / 3.3%）」固定算出（默认 `slAtrMult=0`，即不按 ATR 浮动，与两段止盈的固定百分比口径一致；手动开启 ATR 时 `slAtrMaxPct ≤ 本档 stopLossPct`，只收紧不放宽）；`trader.js` 在下单前用 `stopLossGuard` 校验：多单止损须低于开仓价、空单须高于开仓价，止损位/开仓价缺失或非法一律拒单并发 `stop_loss_blocked` 事件。
- **最低可用资金硬规则**：账户可用 USDT 不到 100U 或可用余额取不到 → fail-closed 拒开新单（自动与手动开仓均适用）；平仓/减仓不受限；不能通过 `engine.orderGuard.checkAvailableBalance` 配置开关关闭或放宽。实现在 `engine/order-guard.js` 的 `checkMinOpenAvailable`。
- 点选/应用 ≠ 启用：仍需「实盘设置」页清单全绿 + 填好共用预算，并在「运行模式」勾选对应盘才真正启动。
- **程序可支配总金额（`engine.budgetUsd`）**：按**保证金占用**计，自动程序累计占用不能超过这个数；没填 → 自动买卖一律不下单（fail-closed）。它只约束程序自己的仓位：用户手工开的仓既不计入额度，也不会被程序平掉或改动。程序自有委托都带 `okxa…` 前缀的 `clOrdId`，仓位归属记在 `data/program_positions.json` 台账里，与用户持仓分开对账。
- **占用取「台账 vs 成交独立敞口」两者的大者**（2026-12-02 超预算事故后加固）：台账可能因「手动平仓只部分成交却整条删台账」而失真，残留仓位变成没记账的野仓。现在预算闸每轮用 `programExposureFromFills`（成交里 `okxa` 开仓净额）配真实持仓每保证金额独立算一遍程序占用，取 `max(台账, 独立敞口)` 作为已用额度——野仓也会被计入，绝不会因为台账少记就放行超预算下单。手动平仓也改为按真实成交张数等比缩减台账（部分成交只减对应张数、留剩余仓位占额度），不再“下单成功就整条删”。
- **开新仓前交易所实盘同向仓位交叉校验**（2026-12-30 模拟盘重复开仓事故后加固，2026-12-31 补全 fail-closed）：同向去重不再只信台账；下单前用 `engine/position-gate.js` 对照交易所真实持仓与 `okxa` 开仓成交（`cTime` 附近匹配），只要该方向还持有程序仓（或成交数据缺失无法排除），一律 fail-closed 拒开新仓；用户手工仓不触发本闸，马丁格尔同策略加仓按原规则放行。权益/持仓/现货持仓/成交任一查询失败时本轮直接 fail-closed 零动作，绝不当作空仓；台账敞口缺口必须有成交证明程序仓已全部平掉才判幽灵，否则补记台账并暂停本轮开仓；`reconcile` 在持仓快照为空但成交显示程序仓仍净持有时保留台账，终止补记/删除循环。
- **开仓方向按清算地图过滤**（2026-12-30 用户确认）：自动开新仓前读已登录浏览器的 CoinGlass 实时清算地图（`engine/liquidation-gate.js` 调 `btc-signal/coinglass_liq.mjs`），只过滤冲突方向、不改技术信号择时与止损止盈。当前价 **1.5% 内**上/下两侧清算金额相差 **≥ 1.2 倍**时视为单边密集：上方空单清算密集（轧空区）只许开多、否决开空；下方多单清算密集（轧多区）只许开空、否决开多。地图取不到、过期（>12 分钟）或基准价无效一律 fail-closed 拒开新仓；只约束后续开仓，不平已有仓。
- **运行期回撤上限闸（`maxDrawdownPct` 真正执行）**（2027-01-02 补上）：程序净值 = `budgetUsd` + 事件流水推算的累计已落袋盈亏 + 台账程序仓浮盈（按交易所真实 `ctVal` 折算，取不到就跳过并标 `partial`，绝不默认按 1 放大）；峰值落盘、重启不丢。回撤 `(峰值 − 当前) / 峰值 × 100` 达到档位上限（30 / 20 / 12%）即写熔断标记、停自动循环、须人工解除；预算/上限/回撤状态损坏一律 fail-closed 拒单。该值为风险闸近似口径，含事件流水里早期 CLI 非 JSON 行兼容，不作结算依据。
- **AI 放行后的单笔收紧优化（默认关闭）**（2027-01-02 新增）：`ai.optimizer.enabled` 默认 `false`，开启后仅当 AI `pass` 且触发条件（置信度 < 0.75、预算占用 ≥ 50%、同标的反向持仓、中性边缘行情）满足时才可能建议 `adjust`；白名单只许收紧（`sizeScale` 0.50~1.00、第一段落袋 `partialFrac` 向上至 0.85、`partialPct`/`partialPct2` 向下调且保持 `0 < pct1 < pct2 < takeProfitPct`），任一越界整份丢弃、按原档位参数走；优化仅作用于本单运行时参数（含对应台账条目），**绝不写 `config.json` 或三档预设**，收紧后用最终参数重跑预算闸/风控/止损校验。建议先开 `shadow=true` 影子观察，确认后再执行。外部 AI 否决门若鉴权失败（如 `HTTP 401`），发告警提示 fail-open 已放行、AI 风控实际未生效，请修复 Key 或改为 `fail-closed`。
- **保证金列与 OKX APP 对齐**（2027-01-02 新增）：悬浮窗与「我的仓位」的「保证金」列优先显示交易所**当前占用保证金**（实盘逐仓取 `account/positions` 的 `imr`，模拟盘取 `margin`），随浮亏变化、与 OKX APP 持仓页逐笔一致；交易所未返回占用保证金时才回退固定开仓本金 `principal`。持仓张数、开仓均价与浮盈仍直接来自交易所实仓快照，无本地推算。

## OKX API 对接方式（全部由官方 CLI 负责）

统一走 OKX V5：REST `https://www.okx.com`；四头鉴权 `OK-ACCESS-KEY` / `OK-ACCESS-SIGN`（Base64(HMAC-SHA256(secret, timestamp+method+requestPath+body))）/ `OK-ACCESS-TIMESTAMP` / `OK-ACCESS-PASSPHRASE`；模拟盘加 `x-simulated-trading: 1`（CLI 用 `--demo`）。本插件通过 `okx` CLI 子命令调用：

```
okx market ticker|candles|indicator|filter|funding-rate|open-interest ...
okx account balance|positions|max-size ...
okx spot place|cancel|get|orders|fills ...
okx swap place|cancel|close|leverage ...        (--posSide --tdMode)
okx futures place|cancel|get ...
okx bot grid create|stop / dca create|stop / recurring create ...
```

CLI 全局参数：`--profile <name>`、`--demo`、`--json`；退出码 0 成功 / 1 失败；批量只要一笔 `sCode != "0"` 即 exit 1。命令参考：agent-trade-kit `docs/cli-reference.md`（子命令用**空格**，不要写成连字符）。

## 自动买卖流程

`信号 → 风控前置(engine/risk.js) → 门禁(preflight) → 组单(engine/okx.js 按 instType 路由 swap/futures/spot) → 官方 CLI 下单 → 按 ordId 查单/对账 → 事件落库`。

信号来自 `engine/strategy.js`：按所选策略在已收盘 K 线上算指标（`engine/math.js` 本地计算，含唐奇安/EMA/RSI/MACD/ADX/ATR），命中即产出带 `slTriggerPx/tpTriggerPx` 的信号；张数由 `engine/sizing.js` 按档位与真实权益换算。旧的手填阈值规则（`strategy.rules`）保留字段但不再参与判定。

状态机意图：下单意图 → 已发 → 查单跟踪；撤改单、滑点上限、失败重试次数属 `[待补充:策略规则]` / `[待补充:风控边界]`。每笔 `signal / no_strategy / scope_rejected / risk_rejected / order_intent / order_placed / order_error / order_tracked` 都落 `engine.logPath` 用于对账回放。

## 盯盘

准实时实现：官方 CLI 是请求/响应式，本引擎用「定时轮询 + 事件落库」；若需原生 WebSocket 推送（`/ws/v5/public` 与 `/ws/v5/private`、心跳/重连/订阅恢复/REST 补洞），见 `[待补充:运行环境]` 的扩展点。告警通道取值 `[待补充:告警通道]`，未确认时默认只走 console，绝不擅自外发；选用 Webhook 才读 `watch.webhookUrl`。看板/面板渲染属 `[待补充:插件目标平台]`。

## 开发步骤（落地顺序）

1. 先对齐全部 `[待补充]` 项，产出「板块↔品种」清单与策略/风控参数表；不齐不写交易代码。
2. 装官方 MCP/CLI + okx config init，验证 `node engine/cli.js doctor` 只读行情通。
3. 模拟盘（`--demo`）验证 profile、限频、查撤单闭环。
4. 接盯盘数据层与告警（watch-once → watch）。
5. 接策略 + 风控前置，模拟盘零仓位跑信号（trade-once 看 `order_intent`）。
6. 灰度：单品种 → 单板块 → 多板块逐级放开；放开范围只取 `[待补充:「所有的板块」的具体范围]`，不自动扩到未确认板块。
7. 实盘与模拟盘共用一套设置（策略、风控、范围、预算、只演练、允许对冲、账户绑定都同时作用于两盘），只有交易循环启停各自独立，默认不自动启动交易循环。

> 字段与限频以当前官方 V5 文档为准；命令以 [agent-trade-kit](https://github.com/okx/agent-trade-kit) / [agent-skills](https://github.com/okx/agent-skills) 当前 README 为准，版本变更需回归。

## 常见问题

| 现象 | 处理 |
|---|---|
| 设置页空白 | 本地服务没起来。在插件目录跑 `node ui/server.js` 看报错；端口冲突设环境变量 `OKX_UI_PORT` |
| 设置页下半部有空白 | 2.0.7 已修（iframe 改为 flex 铺满面板高度）。如仍出现，刷新 DSH 页面 |
| 勾选框没勾但循环在跑 | 刷新页面，勾选状态由 `/api/state` 的循环状态回填 |
| 面板重启后循环没恢复 | 手动重启面板不会自动恢复交易循环，重新勾选一次即可（发版触发的自动重启会恢复） |
| 提示 CLI 未找到 | 装好官方 CLI 后重开终端，确认 `okx` 在 PATH |
| 报「服务未连接」 | 多为盯盘/轮询过频抢占 CPU；已内置缓存与节流，如仍出现可把配置里 `watch.intervalMs` 调到 10000 以上 |
| 涨跌幅和 OKX App 不一致 | 设置页「涨跌口径」切「今日 / 24 小时」 |
| 报 `50101 APIKey does not match current environment` | 实盘/沙盒密钥用错了环境。跑 `node engine/cli.js auth` 诊断，或 `auth --fix` 让插件自动修正 `mode` 一个字段 |
| 策略一直不下单 | 先 `node engine/cli.js status` 看门禁阻断项：交易目标为空、风控未填、预算未设都会 fail-closed 零下单 |
| 平仓报 `51121 Order quantity must be a multiple of the lot size` | 2.1.2 已修。若仍出现，升级到 2.1.2 以上 |

更多排障与诊断细节见 [INSTALL.md](./INSTALL.md)。
