# AGENTS.md — OKX自动交易 插件工程规则

本文件是**强制规则**，在本工程内工作的任何 agent 都必须遵守。

## 1. 插件名称

插件对外显示名一律是 **OKX自动交易**（无空格）。

- `package.json` 的 `name` 保持 `@local/okx-auto-trade` **不变** —— 改名会破坏已安装 bundle 的 `link:` 链接与 `cordis.patch.yml` 里的 `id`。
- 用户可见处（设置页标题、页脚、locale 的 `meta.title`、悬浮窗标题、文档标题、CLI 横幅）都用「OKX自动交易」。
- 内部注释里描述功能时可以说「自动买卖」，但**产品名**不能写成「OKX 自动买卖与盯盘」这类旧名。

## 2. 版本号规则

版本号一律 **三段式 `<主版本>.<次版本>.<修订号>`**，用**两个小数点**分隔，只允许纯数字：

```
1.4.2
```

| 改动性质 | 改哪一段 | 例子 |
|---|---|---|
| **大版本更新** | 第一段 | `1.4.2` → `2.0.0`（次版本、修订号归零） |
| **功能更新** | 中间段 | `1.4.2` → `1.5.0`（修订号归零） |
| **bug 修复** | 最后一段 | `1.4.2` → `1.4.3` |

补充约束：

- 不写 `v` 前缀、不写四段、不写 `-beta`/`+build` 后缀、不用日期当版本号。
- 只递增、不回退；同一版本号不得重复发布不同内容。
- 一次改动既有功能又有修复 ⇒ 按**最高等级**取段。

### 单一事实源

唯一权威是 `package.json` 的 `version`。**其它任何地方不得手写版本号**：

- 代码：`import { VERSION } from './engine/version.js'`
- 界面：`GET /api/state` 返回 `version`，页脚 `#verLbl` 显示 `v<版本>`
- skill：`skills/okx-auto-trade/SKILL.md` 的 `metadata.version` 必须与 `package.json` 一致
- 打包文件名：`okx-auto-trade-<版本>.zip`

### 发版动作

1. 用 `bumpVersion(v, 'major'|'minor'|'patch')` 算出新版本（不要手敲，避免进位算错）。
2. 改 `package.json` 的 `version`。
3. 同步 `skills/okx-auto-trade/SKILL.md` 的 `metadata.version`。
4. 跑 `npm test` —— `engine/_test_version.mjs` 会校验格式合法、代码与 `package.json` 一致、skill 与 `package.json` 一致。
5. 重新打包。

完整说明见 [docs/VERSIONING.md](docs/VERSIONING.md)。

## 3. 交易安全边界（不得放宽）

- 可交易类型只有三种：`SWAP`（永续）、`FUTURES`（交割）、`SPOT`（现货）。
  - `SPOT` 限制：**只做多、不加杠杆（不调 leverage）、`tdMode=cash`、不传 `posSide`/`reduceOnly`**；`sell` 信号一律跳过。
  - `OPTION` 仍然**只读**，永不进 `tradeTargets`、不产生委托。
  - `config.js` 的 `ALLOWED_INST_TYPES = ['SWAP','FUTURES','SPOT']`；往里加 `OPTION` 或其它类型必须被拒。
- `tradeTargets` 为空 ⇒ 零订阅、零下单。
- 风控任一项非数值 ⇒ `riskCheck` fail-closed 拒单。
- 凭据只在 `~/.okx/config.toml`，`config.json` 永不存 `api_key`/`secret_key`/`passphrase`。
- `ui/server.js` 只监听 `127.0.0.1`。
- 改版本号、改文案都不许顺手改这些边界。

### 3.1 资金上限硬约束（2026-11-26 事故后新增，不得放宽）

**任何情况下，程序占用的总保证金都不允许超出 `engine.budgetUsd`。这是硬上限，不是软提示。**

- 预算闸 `budgetCheck` 必须基于「程序真实占用的全部保证金」，而不是只信台账。台账可能因为 bug 失真（历史事故：`netOwnFromFills` 空单方向算反 → 空单被误判为已平 → 台账被清空 → 预算闸以为没占用 → 重复开仓累积到预算的 7 倍）。
- 对账/去重逻辑必须**同时正确处理多头和空单**：多头开仓=buy、平仓=sell；空单开仓=sell、平仓=buy。方向算反会让程序仓被误清、去重失效。
- 任何"判仓是否还在"的逻辑，遇到不确定（成交缺失、方向无法判定、台账与实盘对不上）必须 **fail-closed**：宁可当作"仓还在、不再开新仓"，绝不当作"没仓、可以继续开"。
- 单笔下单前必须过预算闸；不过就拒单并发 `order_error`/alert，**绝不允许"先开再说"**。
- 这条规则优先级高于"不错过信号"——宁可漏单，不可超预算。

### 3.2 安装包归档（长期约定）

- `/vol4/1000/下载/okx-auto-trade-<版本>.zip` 逐版留档，**发新版只新增、绝不删除旧包**（用户明确要求，便于回滚与对比）。
- 打包时必须排除 `data/`、`config.json`、`config.profiles.json`、`*.toml`；打包后必须跑一次凭据指纹扫描（api_key / secret_key / passphrase 及其片段）确认为空。
- **打包统一走 `scripts/pack.sh <上一版zip> <新版本号>`**，不要手搓 zip：它会按 git 追踪文件生成清单（新增文件不会漏）、重新生成缺省版 `README.md` 作为包内 `README.md`、并把完整版 README 复制到下载目录。

### 3.3 README 双版本（用户 2026-11-30 要求）

- 文件职责（唯一约定）：
  - `README.full.md` = **完整版源文件**，人工维护，**已 gitignore 不入库**。改文档只改它。
  - `README.md` = **缺省版**，由 `node scripts/readme-variants.mjs` 生成，**入库**。
  - `/vol4/1000/下载/okx-auto-trade-README-full-<版本>.md` = 完整版留档（打包时生成），后期预留作其它用途。
- 缺省版相对完整版：删掉「## 策略库与风险档位（8 策略 × 10 档位）」整节（八策略原理、
  十档位说明、8×10 参数对照表、行情适配提示、持仓规则、仓位怎么算）；
  **保留**「策略与风控的安全边界」并提升为 `## 风控与安全边界`（安全红线不能删）。
- 缺省版就是**打进 zip 并作为 GitHub 仓库首页展示**的那份 —— 仓库根 `README.md` 必须始终是缺省版。
- 改了 README 章节标题 → 必须同步 `scripts/readme-variants.mjs` 里的三个锚点常量，
  否则 `engine/_test_readme.mjs` 会失败（这是故意的，防止裁剪静默失效）。
- 改了文档 → 改 `README.full.md`，再跑 `node scripts/readme-variants.mjs` 重新生成 `README.md`，
  **不要直接编辑 `README.md`**（是生成物，会被覆盖）。
