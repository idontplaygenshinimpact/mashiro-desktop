#!/usr/bin/env bash
# 在有 JDK 21 + Android SDK 36 的机器上一键构建调试 APK，并输出真机交付所需字段。
# 用法：bash scripts/build-android-debug.sh
# 前置：ANDROID_HOME 指向 SDK 根目录；keytool/java 为 JDK 21。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/mobile"

echo "[apk] 环境检查"
command -v java >/dev/null || { echo "[apk] 缺少 java"; exit 1; }
java -version 2>&1 | head -1
[ -n "${ANDROID_HOME:-}" ] || { echo "[apk] 请设置 ANDROID_HOME"; exit 1; }
[ -d "$ANDROID_HOME/platforms/android-36" ] || { echo "[apk] 缺少 SDK Platform 36：$ANDROID_HOME/platforms/android-36"; exit 1; }

echo "[apk] 安装依赖并同步 Web 资源"
npm ci
npm run android:sync

echo "[apk] 构建 debug APK"
cd android
./gradlew assembleDebug --no-daemon

APK="app/build/outputs/apk/debug/app-debug.apk"
[ -f "$APK" ] || { echo "[apk] APK 未生成：$APK"; exit 1; }

echo ""
echo "===== 真机交付字段 ====="
echo "APK 路径: $(pwd)/$APK"
echo "APK SHA-256:"
sha256sum "$APK" 2>/dev/null || certutil -hashfile "$APK" SHA256
echo ""
echo "设备型号与系统版本（在真机 设置→关于手机 读取后填入文档）："
echo "  adb shell getprop ro.product.model"
echo "  adb shell getprop ro.build.version.release"
echo "  adb shell getprop ro.build.version.sdk"
echo ""
echo "安装: adb install -r $APK"
