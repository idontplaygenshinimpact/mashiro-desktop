# 安卓调试 APK 构建与真机复现（M3b）

## 本机环境结论（受阻，如实记录）

| 依赖 | 要求 | 本机实测 | 结论 |
|---|---|---|---|
| JDK | 21（Gradle 8.14 / AGP 支持） | `java version "1.8.0_151"` | ❌ 不满足 |
| Android SDK | Platform 36 + Build Tools | `ANDROID_HOME` / `ANDROID_SDK_ROOT` 均未设置，常见路径不存在 | ❌ 缺失 |
| adb | 真机调试 | 未安装 | ❌ 缺失 |
| Gradle | 8.14.3（wrapper 自动下载） | 无缓存，需联网首次拉取 | ⚠️ 依赖网络 |

**因此本机无法产出可安装 APK**。不伪造构建结果——下面是具备环境的机器上的完整复现步骤，以及本机已验证的浏览器预验替代。

## 一、构建步骤（在有 Android Studio 的机器执行）

前置：Android Studio 安装 SDK Platform 36 + Build Tools，JDK 21，`ANDROID_HOME` 指向 SDK 根目录。

```bash
cd D:/mianshi-agent/mobile
npm ci                       # 安装 Capacitor 8 依赖
npm run android:add          # 首次生成原生工程（已生成可跳过；重复执行会覆盖 android/ 目录）
npm run android:sync         # 把 www/ 同步到 android/app/src/main/assets/public
cd android
./gradlew assembleDebug      # Windows: gradlew.bat assembleDebug
```

产物：`mobile/android/app/build/outputs/apk/debug/app-debug.apk`

安装：`adb install -r app-debug.apk`（真机需开启 USB 调试）

## 二、真机复现步骤（按验收清单）

1. **联机拉卡**：打开 App → 连接学习服务 → 填 HTTPS 地址和凭据 → 同步 → 确认看到桌面发布的样卡（题面 / 参考答案 / 来源）。
2. **飞行模式**：开飞行 → 翻卡 → 评分（如"模糊"）→ 确认卡片显示"待同步"，状态栏提示离线模式与本地卡数。
3. **强制停止后重开**：系统设置 → 强制停止 App → 重新打开 → 确认同一张卡仍在、待同步评分仍在、凭据无需重输（已改 localStorage 持久化）。
4. **恢复联网补传**：关飞行 → 自动同步 → 确认待同步条数归零、下次复习时间更新。
5. **桌面核对**：桌面联机视图拉同一张卡 → 评分与下次到期时间与手机一致。

## 三、浏览器预验（本机已验证，替代真机）

- `tests/card-sync-client.test.mjs`：两个独立 Chromium 会话验证离线评分、刷新后补传、冲突提示、读回一致 —— **已通过**。
- `tests/card-sync-m3a.test.mjs`：判错 → 出卡 → 发布 → 重复发布幂等 —— **已通过**。

浏览器预验覆盖同步语义；真机特有的"强制停止 / 飞行模式 / 安装 APK"必须在有 SDK 的机器补做。

## 四、设备信息模板（真机交付时填写）

```
设备型号：________  系统版本：Android ____  APK SHA256：________
构建命令：cd mobile && npm ci && npm run android:sync && cd android && ./gradlew assembleDebug
复现时间：________  服务地址：https://________（凭据脱敏）
```
