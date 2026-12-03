#!/usr/bin/env bash
# 从 CI 下载 Android 调试 APK 并校验 SHA-256。
# 用法：bash scripts/fetch-ci-apk.sh [run-id]   （不传 run-id 则取最近一次成功构建）
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

RUN_ID="${1:-}"
if [ -z "$RUN_ID" ]; then
  RUN_ID=$(gh run list --workflow=android-apk.yml --status=success --limit=1 --json databaseId --jq '.[0].databaseId')
  [ -n "$RUN_ID" ] || { echo "没有成功的 Android 构建记录，先在 Actions 页手动 Run workflow"; exit 1; }
fi
echo "[apk] 使用 run: $RUN_ID"

OUT="$ROOT/dist/apk"
rm -rf "$OUT"; mkdir -p "$OUT"
gh run download "$RUN_ID" -n mashiro-debug-apk -D "$OUT"

APK="$OUT/mashiro-debug.apk"
[ -f "$APK" ] || { echo "[apk] artifact 里没有 mashiro-debug.apk"; ls -la "$OUT"; exit 1; }

echo "[apk] SHA-256:"
sha256sum "$APK" 2>/dev/null || certutil -hashfile "$APK" SHA256

echo "[apk] 大小: $(wc -c < "$APK") 字节"
echo "[apk] 安装: adb install -r \"$APK\""
