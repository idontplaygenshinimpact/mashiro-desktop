# 安卓调试 APK 构建与真机复现（M3b）

## APK 已产出（CI 构建，2026-12-03）

本机缺 SDK 36 / JDK 21，改用**手动触发的 GitHub Actions**出包，构建已成功。

| 项 | 值 |
|---|---|
| APK | `dist/apk/mashiro-debug.apk`（4,124,815 字节） |
| **SHA-256** | `738cb250cd492ee39c4304ab81465d00e2a458562dc3ea02ad15af4294854dc5` |
| 包名 | `app.mashiro.review` |
| 构建 commit | `ef8e636` |
| 构建环境 | ubuntu-latest · JDK 21 (temurin) · SDK Platform 36 |
| CI 运行 | [run 47095733591](https://github.com/idontplaygenshinimpact/mashiro-desktop/actions/runs/47095733591) |
| 信任锚点 | APK 内 CA 指纹 `06:96:01:94:…:9C:31`，与 `data/card-sync-cert/ca.crt` 一致 |

下载与校验：

```bash
bash scripts/fetch-ci-apk.sh            # 取最近一次成功构建
# 或指定 run：bash scripts/fetch-ci-apk.sh 47095733591
```

重新出包：GitHub → Actions → **Android Debug APK** → Run workflow（可选填 `api_base`）。

> ⚠️ APK 内置的信任锚点绑定当前服务端证书（SAN=`192.168.45.103`）。换网络/换机器后需重跑
> `node bin/card-sync-cert.mjs <dir> <新IP>`（自动同步 DER 到 res/raw）并重新触发 CI。

## 本机环境结论（为什么走 CI）

| 依赖 | 要求 | 本机实测 | 结论 |
|---|---|---|---|
| JDK | 21（Gradle 8.14 / AGP 支持） | 默认 `java 1.8.0_151`；全盘扫描最高 `jdk-17`（17.0.12 LTS） | ❌ 不满足 21 |
| Android SDK | Platform 36 + Build Tools | `ANDROID_HOME` / `ANDROID_SDK_ROOT` 均未设置；全盘扫描无 Android Studio / SDK | ❌ 缺失 |
| adb | 真机调试 | 未安装 | ❌ 缺失 |
| 真机 | 物理 Android 设备 + USB 调试 | 无设备接入 | ❌ 缺失 |

本机 SDK 下载实测 ~100KB/s（146MB 需 25 分钟以上），不可行。改用 CI 出包，**真机验收仍需物理设备**（见第三节）。

## 一、构建步骤（本机有环境时）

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

## 二、APK 内 HTTPS 信任配置（已落地，无需手机装 CA）

自签 CA 的问题：Android 应用默认只信任系统 CA，用户安装的 CA 在 Android 7+ 对普通 App 不生效。
调试 APK 已通过 Android 网络安全配置显式信任测试 CA：

- `mobile/android/app/src/main/res/xml/network_security_config.xml`：`<debug-overrides>` 里追加 `<certificates src="@raw/mashiro_ca_der" />`
- `mobile/android/app/src/main/AndroidManifest.xml`：`<application android:networkSecurityConfig="@xml/network_security_config" ...>`
- `mobile/android/app/src/main/res/raw/mashiro_ca_der.der`：DER 格式 CA（由 `node bin/card-sync-cert.mjs <dir> <IP>` 自动生成并同步）
- `<debug-overrides>` 只在 `android:debuggable=true` 的 debug APK 生效；release 构建不信任此 CA
- 已移除 `capacitor.config.json` 里无效的 `CapacitorHttp.enabled` 残留（插件未安装，配置误导；请求实际走 WebView fetch，因此网络安全配置生效）
- 证书 SAN 绑定局域网 IP（本机实测 `192.168.45.103`），换网络后需重新生成证书并 `npm run android:sync`
- Android WebView 默认从 `https://localhost` 发起跨域请求。同步接口对该源、`capacitor://localhost` 和 `http://localhost` 允许预检，实际拉卡和评分照常校验 Bearer 凭据。若另有跨域 HTTPS 前端，用 `MIANSHI_CARD_SYNC_ORIGIN` 指定其完整源，包含非默认端口时也须填写。由同步服务直接提供的同源网页可以直接访问 API。

**验证 CA 与服务端证书同源**：
```bash
openssl x509 -inform DER -in mobile/android/app/src/main/res/raw/mashiro_ca_der.der -noout -fingerprint -sha256
# 输出应与 data/card-sync-cert/ca.crt 的 sha256 指纹一致（本机实测 06:96:01:94:...:9C:31）
```

## 三、真机复现步骤（按验收清单）

1. **联机拉卡**：打开 App → 连接学习服务 → 填 HTTPS 地址（`https://<局域网IP>:8911`）和凭据 → 同步 → 确认看到桌面发布的样卡（题面 / 参考答案 / 来源）。APK 已内置 CA 信任，无需在手机系统安装证书。
2. **飞行模式**：开飞行 → 翻卡 → 评分（如"模糊"）→ 确认卡片显示"待同步"，状态栏提示离线模式与本地卡数。
3. **强制停止后重开**：系统设置 → 强制停止 App → 重新打开 → 确认同一张卡仍在、待同步评分仍在、凭据无需重输（已改 localStorage 持久化）。
4. **恢复联网补传**：关飞行 → 自动同步 → 确认待同步条数归零、下次复习时间更新。
5. **桌面核对**：桌面联机视图拉同一张卡 → 评分与下次到期时间与手机一致。

## 四、真机交付字段（APK 已填，设备字段待真机）

```
APK SHA-256：738cb250cd492ee39c4304ab81465d00e2a458562dc3ea02ad15af4294854dc5  ← 已由 CI 产出
APK 包名：app.mashiro.review
构建时间：2026-12-03T11:25:09Z   构建环境：ubuntu-latest / JDK 21 (temurin) / SDK 36
服务地址：https://192.168.45.103:8911（凭据脱敏）

设备型号：________        ← 待接入真机后填（adb shell getprop ro.product.model）
系统版本：Android ____（API ____）  ← 待接入真机后填
样卡 ID：________        ← Electron 发布的同一张卡
评分与下次到期时间：手机端 ____ / 桌面端 ____（必须一致）
```

## 五、浏览器预验（本机已验证，替代真机）

- `tests/card-sync-client.test.mjs`：两个独立 Chromium 会话验证离线评分、刷新后补传、冲突提示、读回一致 —— **已通过**。
- `tests/card-sync-m3a.test.mjs`：判错 → 出卡 → 发布 → 重复发布幂等 —— **已通过**。

浏览器预验覆盖同步语义；真机特有的"强制停止 / 飞行模式 / 安装 APK"必须在有 SDK 的机器补做。

跨域预检（真机 WebView 从 `capacitor://localhost` 拉 HTTPS 服务时浏览器自动发出的 `OPTIONS`）已固化在
`tests/card-sync.test.mjs`，白名单来源 204、陌生来源 403、无凭据业务请求 401。这条路径同源 Chromium 覆盖不到。
