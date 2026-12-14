# BridgeCRM 安全审核 · 2026-12-04

## 1. 项目与范围

基线为 `v0.1.100`（`78e4546`）。这是处理客户聊天及附件的本地 CRM。桌面使用 React、TypeScript、Vite、Tauri 2、Rust 和 SQLCipher。WhatsApp 子进程使用 Node／Bun 和 Baileys。Android Bridge 使用 Kotlin、Java 和 Gradle，发布使用 GitHub Actions。仓库另有 Rust 原生兼容性工程。没有发现独立浏览器扩展或 Python、Go、Maven POM、CocoaPods 产品清单。

盘点 1,082 个跟踪路径，其中 993 个匹配代码及配置文件扩展名。对源码树作信任边界模式筛查，重点人工复核网络入口、桌面权限、凭据、外部导航、解包和 CI。依赖审查覆盖 3 份 npm 锁、2 份 Cargo 锁和 2 份 Gradle 锁。直接声明包括 31 条 npm、32 条产品 Rust、9 条兼容性工程 Rust、11 条 Android 应用依赖及 3 个 Android 构建插件。基线 1,437 个不同的生态／包名／版本组合，修复后 1,436 个，其中 Maven 294 个。逐个锁定版本通过 OSV 批量查询，三份 npm 锁交叉运行 npm audit，再对命中和关键原生组件核对上游公告。本轮完成静态筛查及重点复核。全仓逐行人工审核、逐依赖独立关键词搜索和跨平台动态验收仍有未覆盖范围。

## 2. 问题汇总

| 编号 | 类别 | 严重级别 | 位置 | 状态 |
|---|---|---|---|---|
| D01 | 依赖 | High（上游 CVSS 7.5） | `package-lock.json:5565`、`desktop/baileys-bridge/package-lock.json:1830` | 已修复 |
| D02 | 依赖 | High（部分上游公告），本项目可达性待确认 | `desktop/src-tauri/Cargo.lock:2717` | Windows 隔离验证通过，正式替换待验证 |
| D03 | 依赖 | Low（RustSec 标记为不健全） | `desktop/src-tauri/Cargo.lock:1456` | 待开发者决定，Linux 条件风险 |
| C01 | 代码／诊断日志 | Low | `android/app/src/main/java/com/wapplus/bridge/net/BridgeServer.kt:143` | 已修复，Android 调试构建通过 |
| C02 | 代码／远端导航 | Low | `desktop/src-tauri/src/muse_web.rs:942`、`:1095` | 已加来源诊断，白名单待确认 |
| K01 | 密钥／防误提交 | Low | `.gitignore:56` | 已修复 |
| K02 | 密钥／历史构建产物 | 待确认 | `desktop/src-tauri/binaries/`、`tmp/` | 建议关注，格式匹配尚未证实为凭据 |
| D04 | 依赖／维护及制品 | 待确认 | `tools/prepare-ffmpeg.ps1`、`desktop/src-tauri/Cargo.lock` | 建议关注 |

## 3. 已修复

- **D01**。Baileys 的 WebSocket 客户端直接加载 `ws`。当已连接的 WebSocket 对端具备发送控制帧的能力时，旧版可能无限积压自动应答并耗尽桥接进程内存。正常生产目标是 WhatsApp 的 TLS 服务，实际暴露条件需要控制该连接的对端。上游修复起点是 `8.23.0`。根工作区和独立 sidecar 均固定 `8.23.1`，并更新对应锁项和注册表校验值。三份锁复扫均为零条 npm 公告。 [GitHub Advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) · [NVD](https://nvd.nist.gov/vuln/detail/CVE-2026-140009) · [ws 8.23.1](https://github.com/websockets/ws/releases/tag/8.23.1)
- **C01**。Android 本地桥接记录连接异常时曾输出异常原文。能够访问诊断日志的人可看到异常中携带的内部信息。改为只记录异常类名，连接关闭、认证和响应逻辑沿用现有代码。已复核该入口使用回环绑定、令牌比较及受限请求大小。
- **K01**。项目已忽略 `.env`、本机 Google 客户端配置和 PEM。补充忽略 `.key`、`.p12`、`.pfx`、`.jks`、`.keystore`，覆盖常见私钥和签名容器扩展名。现有 `.env.example` 已有空值模板。Git 当前只跟踪 `.env.example`。

## 4. 需要决定或后续验证

- **D02 · OpenSSL**。产品 SQLCipher 使用 vendored OpenSSL，锁定的 `openssl-src 300.6.1+3.6.3` 对应已停止支持的 3.6 分支。上游后续修复含 High。DTLS、QUIC、CRL 等具体受影响 API 在当前产品路径的可达性待确认。开发者选定的 3.5.10 LTS 已通过 Windows 隔离兼容验证。建议继续验证完整桌面应用及 Windows／macOS 打包，再决定正式替换。生产锁尚未调整。 [OpenSSL 3.5.10](https://github.com/openssl/openssl/releases/tag/openssl-3.5.10) · [生命周期](https://www.openssl-library.org/roadmap/) · [3.6 公告](https://www.openssl-library.org/news/vulnerabilities-3.6/) · [Rust 封装版本](https://docs.rs/crate/openssl-src/latest)
- **D03 · glib**。锁中的 `0.18.5` 命中 `VariantStrIter` 内存安全公告，修复从 `0.20.0` 起。前提是 Linux GTK 路径实际调用受影响迭代器，当前 Windows／macOS 交付未见该路径。可以在新增 Linux 交付前升级 GTK 家族，或先维持现有交付范围。建议采用后者并保留 Linux 发布门槛。 [RustSec](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
- **C02 · Muse**。两个远端 WebView 接受普通 HTTP(S) 跳转与弹窗。风险前提是用户经远端内容或登录跳转进入非预期来源。产品本地能力单独授权，自动提交前已有 Muse 精确 HTTPS 源校验。已加默认关闭的 `WAP_MUSE_TRACE_ORIGIN=1` 诊断。它只记录主窗口导航和弹窗发起时的协议、主机、端口，过滤账户信息、路径、查询和片段。无凭据请求仅确认 `https://muse.ai` 返回 401。授权登录及弹窗内后续跳转仍需观察，确认域名后再配置 HTTPS 白名单。
- **D04 · 原生制品及维护**。Windows 构建固定并验哈希的 FFmpeg 为 `9.0.2`；上游 `9.0.3` 源码已发布。同发布方的可信 Windows 制品和修复可达性待确认。RustSec 对 `chrono 0.4.45`、`proc-macro-error 1.0.4`、`zbus_names 4.3.4`、`zvariant 5.14.0`、`zvariant_derive 5.14.0` 的命中属于维护状态。npm 直接依赖的注册表元数据未返回弃用标记。Qrcode、franc-min 和 Android 锁中的较老版本列入维护观察。Baileys 锁指向 WhiskeySockets 发布的 `baileys 7.0.1`；名称相近包的安全事件不能直接套用到这个锁项。 [FFmpeg](https://www.ffmpeg.org/download.html) · [RustSec chrono](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) · [Baileys 安全公告](https://github.com/WhiskeySockets/Baileys/security)

## 5. 凭据与其他边界

- 模式扫描覆盖 41,008 个工作区文件；可达 Git 历史为 216 个提交、4,966 个 blob，历史无超尺寸跳过。历史命中位于解析器和测试夹具等位置，未确认真实生产密钥泄露。部分 FFmpeg 和 Baileys 历史二进制存在格式候选，来源与有效性待确认。压缩、编码、被扫描器排除的目录与格式以及实际发布制品仍有盲区。扫描仅输出命中位置和规则。已泄露或已提交过的生产密钥必须在对应平台撤销并重新生成，只删除代码里的值无法作废旧凭据。
- 范围包括 HTTP 请求边界、远端媒体 HTTPS 和 DNS／重定向约束、SQL 参数化和恢复、解包约束、Tauri capabilities、Android 导出组件及 CI。抽查未见新增的 SQL 注入、XSS、失效的 TLS 校验或无保护的 `pull_request_target` 用法。真实设备上的导入、更新签名和 OAuth 跳转仍有动态复核范围。
- SheetJS `0.20.3` 经官方 CDN 锁定，确实处理导入文件。OSV 的 npm 范围仍命中两项旧公告，官方修复版本分别是 `0.19.3` 和 `0.20.2`。Baileys 的旧 Critical 公告修复起点为 `7.0.0-rc12`，现用 `7.0.1`。 [SheetJS 原型污染](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6) · [SheetJS ReDoS](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9) · [Baileys 公告](https://github.com/advisories/GHSA-qvv5-jq5g-4cgg) · [OSV 查询方法](https://google.github.io/osv.dev/api/)

## 6. 依赖版本附录

- npm 桌面运行时：`@tauri-apps/api 2.12.5`、`@tauri-apps/plugin-notification 2.3.3`、`@tauri-apps/plugin-shell 2.3.5`、`@tauri-apps/plugin-updater 2.14.1`、`clsx 2.1.1`、`countries-and-timezones 3.11.0`、`drizzle-orm 0.45.3`、`emoji-picker-react 4.18.0`、`franc-min 6.2.0`、`libphonenumber-js 1.13.15`、`lucide-react 0.468.0`、`react 18.3.1`、`react-dom 18.3.1`、`react-virtuoso 4.18.11`、`tailwind-merge 2.6.1`、`xlsx 0.20.3`、`zustand 5.0.14`。
- npm 桌面开发：`@tauri-apps/cli 2.12.2`、`@types/react 18.3.31`、`@types/react-dom 18.3.7`、`@vitejs/plugin-react 4.7.0`、`autoprefixer 10.5.4`、`drizzle-kit 0.31.11`、`postcss 8.5.28`、`tailwindcss 3.4.19`、`typescript 5.9.3`、`vite 6.4.6`。Sidecar：`baileys 7.0.1`、`pino 10.3.1`、`qrcode 1.5.4`、开发工具 `bun 1.4.4`。
- Cargo 产品：`tauri-build 2.7.4`、`base64 0.22.1`、`reqwest 0.13.4`、`futures-util 0.3.33`、`sha2 0.10.9`、`ring 0.17.14`、`url 2.5.9`、`png 0.18.1`、`tauri 2.12.5`、`tauri-plugin-shell 2.3.5`、`tauri-plugin-notification 2.3.3`、`tauri-plugin-single-instance 2.4.4`、`tauri-plugin-updater 2.14.1`、`serde 1.0.229`、`serde_json 1.0.151`、`tokio 1.54.1`、`uuid 1.24.0`、`chrono 0.4.45`、`thiserror 2.0.21`、`tracing 0.1.44`、`tracing-subscriber 0.3.23`、`rusqlite 0.42.0`、`tar 0.4.46`、`bzip2 0.4.4`、`sherpa-rs 0.5.1`、`objc2-app-kit 0.3.2`、`objc2-foundation 0.3.2`、`security-framework 3.7.0`、`tauri-winrt-notification 0.7.3`、`windows-registry 0.6.1`、`windows 0.61.3`、`windows-sys 0.61.2`。
- Cargo 兼容性工程：`rusqlite 0.42.0`、`serde 1.0.229`、`serde_json 1.0.151`、`tauri 2.12.5`、`chrono 0.4.45`、`tracing 0.1.44`、可选 `sherpa-onnx 2.0.1`、测试 `bzip2 0.4.4` 和 `uuid 1.24.0`。
- Android：Compose BOM `2024.10.01`、UI／UI tooling preview／Debug UI tooling `1.7.5`、Material3 `1.3.1`、Activity Compose `1.9.3`、Lifecycle Runtime KTX `2.8.7`、Core KTX `1.15.0`、coroutines-android `1.9.0`、serialization-json `1.7.3`、OkHttp `4.12.0`。AGP `8.7.2`、Kotlin Android／Compose 插件 `2.4.20`，Gradle `8.14.7`。
- 关键间接依赖：`ws 8.23.1`、`libsignal 6.0.0`、`protobufjs 7.6.5`、`esbuild 0.25.12/0.28.2`、`wry 0.57.1`、`tauri-utils 2.10.2`、`zip 9.1.3/9.2.2`、`libsqlite3-sys 0.40.0`、`openssl-sys 0.9.116`、`openssl-src 300.6.1+3.6.3`、`rustls 0.23.46`、`sherpa-onnx-sys 2.0.1`、`netty-handler 4.1.137.Final`、`protobuf-java 3.25.5`、`guava 33.7.2-jre`、`commons-io 2.15.1`。

## 7. 验证

- 隔离目录 `npm ci` 和 `npm run check` 通过。1,817 项桌面测试通过、1 项跳过；通过 TypeScript／Vite、Bun sidecar 构建及 Mock Bridge 冒烟。本机 Node `22.23.2`，CI 指定 `22.23.5`。
- Windows Rust 原有测试共 274 项通过、17 项按配置忽略。加上 Muse 诊断后，单独重新运行新增的 URL 脱敏回归测试并通过。
- Windows x64 隔离构建校验了 OpenSSL 3.5.10 官方源码包的 SHA-256。SQLCipher 4.20.0 在运行时报告实际链接 3.5.10，并读写了由 3.6.3 创建的合成加密库。使用 `sqlcipher_export` 生成的加密副本可重新打开。3.6.3 能回读 3.5.10 写入的库，`integrity_check` 通过。完整应用打包、macOS 和真实账号验收待确认。
- Android 的有界输入与媒体分享 Java 检查均通过。初次 Gradle 守护进程握手失败，将 JVM 本机套接字临时目录设置到工作区后，`assembleDebug` 和 `testDebugUnitTest` 任务成功并重新生成调试 APK。测试任务未生成用例计数，实机运行仍待确认。 [JDK 本机套接字配置](https://docs.oracle.com/en/java/javase/21/core/java-networking.html)
- 本次修复保留在工作区。已发布的 `v0.1.100` 不包含这些安全修复。建议在签名和安装验证通过后另行发布补丁；无需更换已发布标签。
