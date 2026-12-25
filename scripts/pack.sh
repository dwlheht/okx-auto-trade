#!/usr/bin/env bash
# 打包脚本。
#
# 用法：
#   OKX_PACK_APPROVED=1 scripts/pack.sh <上一版zip> <新版本号> [下载目录]
# 例：
#   OKX_PACK_APPROVED=1 scripts/pack.sh /vol4/1000/下载/okx-auto-trade-2.9.5.zip 2.9.6
#
# 强制规则（用户 2026-12-17 要求）：生成新安装包前必须先取得用户明确同意。
#   必须显式传入 OKX_PACK_APPROVED=1，否则脚本直接拒绝执行，避免自动打包误发布。
#
# 它做四件事：
#   1. 校验 README.md（单文件，含作者声明与全部必需章节；参数对照表可由
#      `node scripts/readme-variants.mjs --gen-params` 由代码重新生成）；
#   2. 以上一版 zip 的文件清单为准收集文件（排除 data/），包内 README.md 就是仓库根那份；
#   3. 打成 `/vol4/1000/下载/okx-auto-trade-<版本>.zip` 并 chmod 644；
#   4. 打印解压验证与凭据扫描命令（扫描必须由调用方确认结果为空）。
#
# 历史（2026-11-30 ~ 2026-12-02）：曾有 README 双版本（完整版 README.full.md +
# 缺省版 README.md），并在下载目录留档 `okx-auto-trade-README-full-<版本>.md`。
# 用户 2026-12-02 要求合并为单一 README，上述双版本流程已移除。
set -euo pipefail

if [ "${OKX_PACK_APPROVED:-}" != "1" ]; then
  echo "[pack] 已拒绝：生成新安装包前必须先取得用户明确同意。" >&2
  echo "[pack] 同意后请用：OKX_PACK_APPROVED=1 scripts/pack.sh <上一版zip> <新版本号> [下载目录]" >&2
  exit 1
fi

PREV_ZIP="${1:?用法: pack.sh <上一版zip> <新版本号> [下载目录]}"
VERSION="${2:?用法: pack.sh <上一版zip> <新版本号> [下载目录]}"
DL_DIR="${3:-/vol4/1000/下载}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PKG_VERSION="$(node -p "require('./package.json').version")"
if [ "$PKG_VERSION" != "$VERSION" ]; then
  echo "[pack] package.json 版本是 $PKG_VERSION，与传入的 $VERSION 不一致，先 bumpVersion 再打包" >&2
  exit 1
fi

# 0) 工作区必须干净：下面只从已提交快照取文件（git archive HEAD），
#    工作区里的未提交改动不会进包。
#    历史事故（2026-12-25 3.2.1）：改了 README/ui/index.html 但还没提交就打包，
#    结果包内是上一版的旧内容（连 package.json 版本都停在上一版），
#    用户装完才发现界面还是旧文案。这里直接中止，逼着先提交再打包。
DIRTY="$(git status --porcelain | grep -v -E '^\?\? (data/|ui_server\.log)' || true)"
if [ -n "$DIRTY" ]; then
  echo "[pack] 中止：工作区有未提交改动。打包只取已提交快照（git archive HEAD），这些改动不会进包：" >&2
  echo "$DIRTY" >&2
  echo "[pack] 请先 git add + git commit，再重新打包。" >&2
  exit 1
fi

# 1) README 校验（单文件；含作者声明、策略原理、安全边界）
node scripts/readme-variants.mjs

# 2) 收集文件：以 git 追踪的文件为准（含未提交的新文件），
#    这样新增 engine/xxx.js 不会像历史上那样被漏掉。
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
{
  git ls-files
} | sed 's|^\./||' \
  | grep -v -E '^(data/|node_modules/|\.git/)' \
  | grep -v -E '^(config\.json|config\.profiles\.json|README\.full\.md)$' \
  | grep -v -E '(\.zip|\.log|\.jsonl)$' \
  | sort -u > "$WORK/manifest.txt"

# 保险：如果上一版 zip 里有文件不在 git 里（历史遗留），也一并收进来
unzip -Z1 "$PREV_ZIP" 2>/dev/null | grep -v '/$' | sed 's|^okx-auto-trade/||' | grep -v '^data/' >> "$WORK/manifest.txt"
sort -u -o "$WORK/manifest.txt" "$WORK/manifest.txt"

COUNT=0
# 只从「已提交内容」取文件，绝不从工作区取。
# 原因：本仓库可能有并行开发（历史 2.5.0 坏包事故 = 打包时把未完成的半成品带进包，
# 包内 strategy.js 引用了包里不存在的模块，安装即 ERR_MODULE_NOT_FOUND）。
# 用 `git archive HEAD` 把已提交快照解出来，未提交/未跟踪的改动天然进不了包。
mkdir -p "$WORK/pkg"
git archive --format=tar HEAD | tar -x -C "$WORK/pkg" 2>/dev/null
if [ ! -f "$WORK/pkg/package.json" ]; then
  echo "[pack] git archive 失败，无法从 HEAD 取快照，中止" >&2
  exit 1
fi

# 按清单裁剪：清单来自 git ls-files + 上一版 zip 遗留，data/ 与敏感文件已排除。
# 注意 git archive 会把整个 HEAD 树解出来，所以这里改为「删掉不在清单里的」。
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  KEEP="$WORK/keep.txt"
  printf '%s\n' "$rel" >> "$KEEP"
done < "$WORK/manifest.txt"
# 清单里若出现 HEAD 中不存在的文件（上一版 zip 的历史遗留），跳过并提示。
# 绝不从工作区补——工作区可能有并行开发的未提交改动，补进去就是 2.5.0 那种坏包。
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  [ -f "$WORK/pkg/$rel" ] && continue
  echo "[pack] 跳过 HEAD 中不存在的文件（不从工作区补）: $rel" >&2
done < "$WORK/manifest.txt"

# 删掉 HEAD 里存在但清单外的东西（config.json、data/、凭据等）
( cd "$WORK/pkg" && find . -type f | sed 's|^\./||' ) | while IFS= read -r rel; do
  grep -qxF "$rel" "$WORK/manifest.txt" || rm -f "$WORK/pkg/$rel"
done
find "$WORK/pkg" -type d -empty -print0 2>/dev/null | xargs -0 -r rmdir 2>/dev/null || true

COUNT=$(cd "$WORK/pkg" && find . -type f | wc -l)

# 打包前最后一道自检：快照里的 package.json 版本必须等于目标版本，
# 且关键文案必须是当前版本（历史事故 3.2.1：包内停在 3.2.0，界面还是「十一选一」）。
SNAP_VER="$(node -p "require('$WORK/pkg/package.json').version" 2>/dev/null || echo '')"
if [ "$SNAP_VER" != "$VERSION" ]; then
  echo "[pack] 中止：快照 package.json 版本是 $SNAP_VER，与目标版本 $VERSION 不一致。" >&2
  echo "[pack] HEAD 快照落后于工作区 —— 先把改动提交再打包。" >&2
  exit 1
fi

echo "[pack] 收集 $COUNT 个文件"

# 3) 打包
OUT="$DL_DIR/okx-auto-trade-$VERSION.zip"
# 先在临时目录生成再 mv：zip -qr 对已存在的同名 zip 是「追加」而非「覆盖」，
# 直接对目标路径打包会让上一次的内容残留（踩过一次：改好的包仍带旧文件）。
TMP_ZIP="$WORK/out.zip"
( cd "$WORK/pkg" && zip -qr "$TMP_ZIP" . )
mv -f "$TMP_ZIP" "$OUT"
chmod 644 "$OUT"
echo "[pack] 已生成 $OUT（$(stat -c %s "$OUT") 字节）"

# 5) 打包后自检（脚本内直接做，不靠人肉看）
#    历史事故（2026-12-25 3.2.1）：包内是上一版快照，README/界面文案全旧，
#    用户装完才发现。这里把包解开，逐个关键文件与 HEAD 快照比对，并核对版本号。
VERIFY_DIR="$WORK/verify"
mkdir -p "$VERIFY_DIR"
unzip -q -o "$OUT" -d "$VERIFY_DIR"
V_VER="$(node -p "require('$VERIFY_DIR/package.json').version" 2>/dev/null || echo '')"
if [ "$V_VER" != "$VERSION" ]; then
  echo "[pack] 自检失败：包内 package.json 版本是 $V_VER，目标版本 $VERSION。中止。" >&2
  exit 1
fi
for rel in README.md ui/index.html engine/strategies.js engine/config.js ui/server.js; do
  [ -f "$VERIFY_DIR/$rel" ] || { echo "[pack] 自检失败：包内缺 $rel" >&2; exit 1; }
  if ! diff -q "$VERIFY_DIR/$rel" "$WORK/pkg/$rel" >/dev/null; then
    echo "[pack] 自检失败：包内 $rel 与快照不一致" >&2
    exit 1
  fi
done
echo "[pack] 自检通过：包内版本 $V_VER，关键文件与快照一致"

# 4) 验证提示
cat <<EOF

后续必须手动确认（脚本不代替判断）：
  1. 解压到临时目录后跑 npm test，确认全绿：
       mkdir -p /tmp/v$VERSION && cd /tmp/v$VERSION && unzip -q -o "$OUT" && npm test
  2. 凭据指纹扫描必须为空：
       cd /tmp/v$VERSION && grep -rlE '"(api_key|secret_key|passphrase)"\s*:\s*"[^"]{4,}' . | head
  3. 确认包内 README.md 是完整版（含作者声明、策略原理、安全边界）：
       head -10 /tmp/v$VERSION/README.md
       grep -c '## 策略库与风险档位' /tmp/v$VERSION/README.md
       grep -c '策略与风控的安全边界' /tmp/v$VERSION/README.md
EOF
