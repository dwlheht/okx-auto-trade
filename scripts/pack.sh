#!/usr/bin/env bash
# 打包脚本（固化「README 双版本」流程，见 scripts/readme-variants.mjs）。
#
# 用法：
#   scripts/pack.sh <上一版zip> <新版本号> [下载目录]
# 例：
#   scripts/pack.sh /vol4/1000/下载/okx-auto-trade-2.2.7.zip 2.2.8
#
# 它做四件事：
#   1. 由完整版源文件 README.full.md 重新生成缺省版 README.md（进包 + 进仓库），
#      并把完整版 README 复制到下载目录 `okx-auto-trade-README-full-<版本>.md`；
#   2. 以上一版 zip 的文件清单为准收集文件（排除 data/），包内 README.md 用缺省版；
#   3. 打成 `/vol4/1000/下载/okx-auto-trade-<版本>.zip` 并 chmod 644；
#   4. 打印解压验证与凭据扫描命令（扫描必须由调用方确认结果为空）。
#
# 注意：新增文件时必须手动补进清单（历史上漏过 engine/profiles.js、engine/loops.js）。
set -euo pipefail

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

# 1) README 双版本：重生成缺省版 README.md + 完整版留档到下载目录
node scripts/readme-variants.mjs --out-dir "$DL_DIR"

# 缺省版自检：必须已裁掉策略原理、必须保留安全边界
if grep -q '## 策略库与风险档位' README.md; then
  echo "[pack] README.md 仍含「策略库与风险档位」，缺省版生成异常，中止打包" >&2
  exit 1
fi
if ! grep -q '^## 风控与安全边界' README.md; then
  echo "[pack] README.md 缺「## 风控与安全边界」，中止打包" >&2
  exit 1
fi

# 2) 收集文件：以 git 追踪的文件为准（含未提交的新文件），
#    这样新增 engine/xxx.js 不会像历史上那样被漏掉。
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
{
  git ls-files
  git ls-files --others --exclude-standard
} | sed 's|^\./||' \
  | grep -v -E '^(data/|node_modules/|\.git/)' \
  | grep -v -E '^(config\.json|config\.profiles\.json|README\.full\.md)$' \
  | grep -v -E '(\.zip|\.log|\.jsonl)$' \
  | sort -u > "$WORK/manifest.txt"

# 保险：如果上一版 zip 里有文件不在 git 里（历史遗留），也一并收进来
unzip -Z1 "$PREV_ZIP" 2>/dev/null | grep -v '/$' | sed 's|^okx-auto-trade/||' | grep -v '^data/' >> "$WORK/manifest.txt"
sort -u -o "$WORK/manifest.txt" "$WORK/manifest.txt"

COUNT=0
while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  if [ "$rel" = "README.md" ]; then
    # 缺省版进 zip（就是仓库根那份生成物）
    mkdir -p "$WORK/pkg"
    cp README.md "$WORK/pkg/README.md"
    COUNT=$((COUNT + 1))
    continue
  fi
  if [ ! -f "$rel" ]; then
    echo "[pack] 跳过不存在的文件: $rel" >&2
    continue
  fi
  mkdir -p "$WORK/pkg/$(dirname "$rel")"
  cp "$rel" "$WORK/pkg/$rel"
  COUNT=$((COUNT + 1))
done < "$WORK/manifest.txt"

echo "[pack] 收集 $COUNT 个文件"

# 3) 打包
OUT="$DL_DIR/okx-auto-trade-$VERSION.zip"
( cd "$WORK/pkg" && zip -qr "$OUT" . )
chmod 644 "$OUT"
echo "[pack] 已生成 $OUT（$(stat -c %s "$OUT") 字节）"

# 4) 验证提示
cat <<EOF

后续必须手动确认（脚本不代替判断）：
  1. 解压到临时目录后跑 npm test，确认全绿：
       mkdir -p /tmp/v$VERSION && cd /tmp/v$VERSION && unzip -q -o "$OUT" && npm test
  2. 凭据指纹扫描必须为空：
       cd /tmp/v$VERSION && grep -rlE '"(api_key|secret_key|passphrase)"\s*:\s*"[^"]{4,}' . | head
  3. 确认包内 README.md 是缺省版（不含「## 策略库与风险档位」，含「## 风控与安全边界」）：
       grep -c '## 策略库与风险档位' /tmp/v$VERSION/README.md || true
       grep -c '^## 风控与安全边界' /tmp/v$VERSION/README.md || true
EOF
