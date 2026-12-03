#!/usr/bin/env bash
# 真机验收辅助（在有 adb + 物理 Android 设备的机器执行）
# 服务必须先启动：MIANSHI_CARD_SYNC_URL / TOKEN / CERT / KEY 见 docs/安卓调试APK构建与真机复现.md
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APK="$ROOT/mobile/android/app/build/outputs/apk/debug/app-debug.apk"
BASE="${MIANSHI_CARD_SYNC_URL:-https://192.168.45.103:8911}"
TOKEN="${MIANSHI_CARD_SYNC_TOKEN:?请设置 MIANSHI_CARD_SYNC_TOKEN}"

echo "[device] 设备信息"
adb devices | head -3
echo "型号: $(adb shell getprop ro.product.model)"
echo "系统: Android $(adb shell getprop ro.build.version.release) (API $(adb shell getprop ro.build.version.sdk))"

echo "[device] 安装 APK"
adb install -r "$APK"

echo "[device] APK SHA-256"
sha256sum "$APK" 2>/dev/null || certutil -hashfile "$APK" SHA256

echo ""
echo "===== 手动步骤（在真机上执行，逐项勾选） ====="
cat <<'STEPS'
[ ] 1. 打开 App → 连接学习服务 → 填 HTTPS 地址与凭据 → 同步
      确认看到从 Electron 发布的样卡（题面 / 参考答案 / 来源 practice:ch_*）
[ ] 2. 开飞行模式 → 翻卡 → 评分（如"模糊"）
      确认卡片显示"待同步"，状态栏提示离线模式与本地卡数
[ ] 3. 系统设置 → 强制停止 App → 重新打开
      确认同一张卡仍在、待同步评分仍在、凭据无需重输（localStorage 持久化）
[ ] 4. 关闭飞行模式 → 等待自动同步
      确认待同步条数归零，服务端 sequence 只增加一次
[ ] 5. 桌面联机视图刷新 → 确认同一张卡的评分与下次到期时间与手机一致
STEPS

echo ""
echo "===== 服务端核对命令（补传后执行） ====="
echo "NODE_EXTRA_CA_CERTS=<ca.crt 路径> MIANSHI_CARD_SYNC_URL=$BASE MIANSHI_CARD_SYNC_TOKEN=<token> \\"
echo "  node $ROOT/scripts/verify-card-sync-m4.mjs"
