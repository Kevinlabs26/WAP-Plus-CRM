# BridgeCRM 安全审核 · 2026-11-29

0.1.92 发布跟进。开发者确认 C04 在 32 MiB 告警、64 MiB 暂停接收。测试覆盖超过告警线仍能回放，以及达到暂停线后已接收记录能完整回放。

## 1. 项目与范围

审核基线为 WAP Plus CRM 0.1.91、Git `31dc1aa` 和当时的本地改动。项目有 React／TypeScript／Vite 桌面前端、Tauri 2／Rust／SQLCipher 原生层、Node／Bun 与 Baileys 子进程、Kotlin／Java Android Bridge，以及 GitHub Actions 发布流程。Node 使用 npm 工作区，Rust 使用 Cargo，Android 使用 Gradle Wrapper、依赖锁及校验元数据。项目另有独立的原生兼容性验证工程。本次未见独立浏览器扩展或 Python、Go、Maven、CocoaPods 产品依赖清单。

- 盘点 1,050 个 Git 跟踪条目。对 947 个代码和配置文件、约 18 万行作静态模式索引。人工复核重点为 IPC、WebView、原生路径与解包、网络和媒体边界、认证状态与凭据、最近变更、安装包和 CI。全文件自动扫描与重点人工复核已经完成，全仓逐行人工复核、完整动态渗透验证和跨平台运行验收仍待确认。
- 3 份 npm 清单有 31 条直接声明。产品 Rust 有 32 条直接声明，兼容性验证工程有 9 条。Android 应用有 11 条直接依赖声明，另有 3 个构建插件。覆盖 3 份 npm 锁、2 份 Cargo 锁和 2 份 Gradle 锁，共 1,437 个不同的生态、包名及锁定版本组合，其中 Maven 294 个。该数字包含开发工具和可选平台依赖。
- 对每个锁定组合查询 OSV。逐项检索直接依赖及工具链的公开公告，交叉核对 GitHub Advisory Database、RustSec、NVD 与维护方公告。对 FFmpeg、OpenSSL、Node、Bun 和 Gradle 跟进各自的独立公告。三份 npm 锁分别运行 npm audit，均返回 0 条公告。本机未安装 cargo-audit，Cargo 锁使用 OSV 与 RustSec 核对。公告未命中只反映当前数据源和版本映射。

## 2. 问题汇总

| 编号 | 类别 | 严重级别 | 位置 | 状态 |
|---|---|---|---|---|
| C01 | 代码／路径边界 | Medium | `desktop/baileys-bridge/encryptedAuthState.mjs:33` | 已修复 |
| C02 | 代码／异常清理 | Low | `desktop/baileys-bridge/encryptedAuthState.mjs:98` | 已修复 |
| C03 | 代码／日志 | Low | `desktop/baileys-bridge/httpServer.mjs:137`、`:152`、`:605`、`:649` | 已修复 |
| D01 | 依赖／原生 OpenSSL | High（上游评级） | `desktop/src-tauri/Cargo.lock:2717` | 待开发者决定，产品可达性待确认 |
| D02 | 依赖／GTK | Medium（Linux 条件风险） | `desktop/src-tauri/Cargo.lock:1456` | 待开发者决定 |
| D03 | 依赖／维护 | Low | `desktop/src-tauri/Cargo.lock:558`、`:3820` | 建议关注 |
| D04 | 依赖／FFmpeg 制品 | 待确认 | `tools/prepare-ffmpeg.ps1:4` | 建议关注 Windows 发布者制品 |
| C04 | 代码／接收内存 | Medium（可用性） | `desktop/baileys-bridge/eventSpool.mjs` | 0.1.92 已增加暂停阈值 |
| K01 | 密钥／更新签名配置 | Medium（可用性） | `desktop/src-tauri/tauri.conf.json:55` | 待开发者决定 |
| K02 | 密钥／制品格式命中 | 待确认 | `desktop/src-tauri/binaries/` | 待确认 |
| C05 | 代码／WebView | Low | `desktop/src-tauri/src/muse_web.rs:930`、`:1077` | 建议关注登录导航范围 |

## 3. 已修复问题

- **C01**。认证缓存路径由 Baileys key 类别和 ID 组成。原实现处理了斜杠与冒号，Windows 反斜杠仍可进入文件路径。异常标识符到达 key 存储时，读、写或删除可能脱离账号目录。已在三类操作共享的文件名校验中拒绝反斜杠和 NUL。原有合法文件名映射、AES-GCM 格式与明文迁移继续工作。测试覆盖正常回读，以及异常标识符的读、写、删除均被拒绝。远端协议是否能将此类标识符传到该接口仍待确认。
- **C02**。写入串行队列通过一个无人接收的派生 Promise 清理尾部。磁盘异常时，即使调用方处理了原错误，派生 Promise 仍可能报未处理拒绝。清理现在在成功和失败分支均执行，原错误由调用方正常接收。读写校验错误统一进入异步调用者的错误处理。测试覆盖落盘失败后同名密钥可安全重试。
- **C03**。同步日志曾持久化异常原文。语音发送日志另有调用方提供的 MIME、时长以及聊天消息 ID。读取或分享诊断日志时，这些数据有暴露或串联会话的风险。现仅保留同步阶段、发送结果和必要的输入长度，保留受认证 API 返回给界面的错误反馈。

## 4. 需要决定的问题

- **D01 · OpenSSL**。SQLCipher 使用 `bundled-sqlcipher-vendored-openssl`，实际锁 `openssl-src 300.6.1+3.6.3`。OpenSSL 3.6.4 和 3.6.5 上游已修复多项问题，含 High。项目的直接接触路径是数据库加密构建链，DTLS、QUIC、CRL 等公告前提在当前调用链的可达性待确认。上游兼容 3.x crate 的已核对版本停在 3.6.3，更新现有 FFI 小版本不足以取得新的原生修复。选择为先隔离验证 3.5 LTS 的固定来源构建，或暂保留并核实可达 API，或评估 4.x。建议先隔离验证，覆盖旧 SQLCipher 库、备份、读写和两端打包。 [OpenSSL 公告](https://www.openssl-library.org/news/vulnerabilities-3.6/) · [openssl-src 版本](https://docs.rs/crate/openssl-src/latest) · [openssl-sys 依赖](https://docs.rs/crate/openssl-sys/latest)
- **D02 · glib**。锁中的 0.18.5 受 `VariantStrIter` 不健全实现影响。使用该 GTK 迭代器的 Linux 构建才可能触发，Windows 和 macOS 产品的实际路径尚无证据。修复在 0.20.0，需协调 GTK 依赖分支。选择为在计划支持 Linux 时升级并验证 GTK 链，或当前维持 Windows／macOS 目标。建议 Linux 发布前处理。 [RustSec](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)
- **C04 · 历史接收**。审核基线只报告积压并继续接收，持续流量可能推高内存。开发者确认保留 32 MiB 告警，加上 64 MiB 接收暂停阈值。达到阈值的记录先进入写入队列，恢复时落盘并回放。实机长时间同步待确认。
- **K01 · 更新签名**。上一轮本机 Windows 打包已明确报告私钥与内置公钥不匹配。通过自动更新使用该本机构建会失败。选择为查找匹配的现有密钥，或规划支持旧客户端的轮换，或继续手动分发。建议先确认已有匹配密钥和 CI Secret，保持客户端验签开启。该告警本身不构成密钥泄露证据。
- **C05 · Muse**。远端 WebView 可导航到 HTTP 或 HTTPS。远端 WebView 的产品能力与本地控制视图分开，发送提示词前已有精确 Muse HTTPS 来源检查。风险取决于用户进入非预期站点的路径。选择为核对实际 OAuth 回调后收窄域名和协议，或保留当前登录兼容性。建议先记录完整登录跳转链再收窄。

## 5. 依赖核对与版本附录

| 组件 | 实际版本与核对结果 |
|---|---|
| Baileys | `7.0.0-rc14` 用于真实 WhatsApp 收发与同步，超过 Critical 公告修复版 `7.0.0-rc12`。名称相近的恶意 npm 包与当前锁项名称不同。 [维护方公告](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-qvv5-jq5g-4cgg) |
| Vite | `6.4.6`，Critical 虚拟模块公告已有 6.x 修复，最新检索到的另一条公告针对 beta。开发服务器默认回环，生产包使用静态资产。 [公告列表](https://github.com/vitejs/vite/security/advisories) |
| SheetJS | 锁指向官方 CDN `xlsx 0.20.3`，生产使用工作簿导入。OSV 按 npm 注册表范围命中两项，官方 CDN 修复版分别为 0.19.3 和 0.20.2。 [原型污染](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6) · [正则拒绝服务](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9) |
| Bun | 锁定 `1.4.4`，用于编译并作为子进程运行时，已达到 Brotli 越界写和 emSign 信任链问题的修复版本。 [Brotli](https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p) · [证书](https://github.com/oven-sh/bun/security/advisories/GHSA-26q8-h657-pf84) |
| Drizzle ORM、tar、Gradle | 分别锁在 `0.45.3`、`0.4.46`、`8.14.7`，达到所核查的 SQL 标识符、PAX 解析和 daemon 注册表公告的修复版本。 [Drizzle](https://github.com/drizzle-team/drizzle-orm/security/advisories/GHSA-gpj5-g38j-94v9) · [tar](https://github.com/advisories/GHSA-3pv8-6f4r-ffg2) · [Gradle](https://github.com/gradle/gradle/security/advisories/GHSA-pcp8-98xm-c6pr) |
| Tauri updater | `2.14.1` 本地源码实现了签名内版本比对，项目启用 `requireSignedVersion`。这覆盖了所核对的未签名版本回滚场景。当前本地密钥不匹配是独立的交付问题 K01。 [公开公告](https://github.com/advisories/GHSA-p8c6-29q6-cqw7) |
| Node | CI 固定 `22.23.5`，本机默认 `22.23.2`。本机验证结果记录实际版本，发布验证应采用项目指定版本。Windows 子进程使用上述 Bun 编译版本。 [Node 安全发布](https://nodejs.org/en/blog/release/v22.23.5) |
| FFmpeg | Windows 固定 `9.0.2`，构建验证发布者 ZIP 与 EXE 哈希。上游已发布 `9.0.3` 源码，当前构建路径对应的 Windows 制品及哈希待确认。出入站媒体是否命中 9.0.3 的具体修复也待确认。 [FFmpeg 发布页](https://ffmpeg.org/download.html) · [Windows 构建发布者](https://github.com/GyanD/codexffmpeg/releases) |
| 维护状态 | RustSec 标记 `chrono`、`proc-macro-error`、`zbus_names`、`zvariant`、`zvariant_derive` 为停止维护。产品的 `sherpa-rs 0.5.1` 维护和原生语音库版本映射仍待确认。当前 npm 注册表对 31 项直接声明未返回弃用标记。`franc-min` 和 `qrcode` 最近锁定版本发布较早，列为观察。 [chrono](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) · [OSV 数据](../../tmp/security-2026-11-29/osv.json) |

### 全部直接依赖（锁定版本）

- npm 桌面运行时。 `@tauri-apps/api 2.12.5`、`@tauri-apps/plugin-notification 2.3.3`、`@tauri-apps/plugin-shell 2.3.5`、`@tauri-apps/plugin-updater 2.14.1`、`clsx 2.1.1`、`countries-and-timezones 3.11.0`、`drizzle-orm 0.45.3`、`emoji-picker-react 4.18.0`、`franc-min 6.2.0`、`libphonenumber-js 1.13.15`、`lucide-react 0.468.0`、`react 18.3.1`、`react-dom 18.3.1`、`react-virtuoso 4.18.11`、`tailwind-merge 2.6.1`、`xlsx 0.20.3`、`zustand 5.0.14`。
- npm 桌面开发。 `@tauri-apps/cli 2.12.2`、`@types/react 18.3.31`、`@types/react-dom 18.3.7`、`@vitejs/plugin-react 4.7.0`、`autoprefixer 10.5.4`、`drizzle-kit 0.31.11`、`postcss 8.5.28`、`tailwindcss 3.4.19`、`typescript 5.9.3`、`vite 6.4.6`。Baileys 子进程。 `baileys 7.0.0-rc14`、`pino 10.3.1`、`qrcode 1.5.4`、开发工具 `bun 1.4.4`。
- Cargo 产品。 `tauri-build 2.7.4`、`base64 0.22.1`、`reqwest 0.13.4`、`futures-util 0.3.33`、`sha2 0.10.9`、`ring 0.17.14`、`url 2.5.9`、`png 0.18.1`、`tauri 2.12.5`、`tauri-plugin-shell 2.3.5`、`tauri-plugin-notification 2.3.3`、`tauri-plugin-single-instance 2.4.4`、`tauri-plugin-updater 2.14.1`、`serde 1.0.229`、`serde_json 1.0.151`、`tokio 1.54.1`、`uuid 1.24.0`、`chrono 0.4.45`、`thiserror 2.0.21`、`tracing 0.1.44`、`tracing-subscriber 0.3.23`、`rusqlite 0.42.0`、`tar 0.4.46`、`bzip2 0.4.4`、`sherpa-rs 0.5.1`、`objc2-app-kit 0.3.2`、`objc2-foundation 0.3.2`、`security-framework 3.7.0`、`tauri-winrt-notification 0.7.3`、`windows-registry 0.6.1`、`windows 0.61.3`、`windows-sys 0.61.2`。锁内同时包含部分库的间接版本。
- Cargo 兼容性工程。 `rusqlite 0.42.0`、`serde 1.0.229`、`serde_json 1.0.151`、`tauri 2.12.5`、`chrono 0.4.45`、`tracing 0.1.44`、可选 `sherpa-onnx 2.0.1`、测试用 `bzip2 0.4.4`、`uuid 1.24.0`。
- Android。Compose BOM `2024.10.01`、UI／UI tooling preview／Debug UI tooling `1.7.5`、Material3 `1.3.1`、Activity Compose `1.9.3`、Lifecycle Runtime KTX `2.8.7`、Core KTX `1.15.0`、coroutines-android `1.9.0`、serialization-json `1.7.3`、OkHttp `4.12.0`。构建插件 AGP `8.7.2`，Kotlin Android／Compose `2.4.20`。
- 关键间接依赖。 `esbuild 0.25.12/0.28.2`、`protobufjs 7.6.5`、`ws 8.21.1/8.21.2`、`wry 0.57.1`、`tauri-utils 2.10.2`、`zip 9.1.3/9.2.2`、`libsqlite3-sys 0.40.0`、`openssl-sys 0.9.116`、`openssl-src 300.6.1+3.6.3`、`rustls 0.23.46`、`netty-handler 4.1.137.Final`、`protobuf-java 3.25.5`、`Guava 33.7.2-jre`、`Commons IO 2.15.1`。 [逐锁版本清单](../../tmp/security-2026-11-29/inventory.json)

## 6. 凭据与信任边界

- 扫描工作区 2,361 个普通文件，纳入配置、测试、文档、生成的前端和原生 sidecar。另抽查现有 Windows 主程序、EXE／MSI 安装包及 Android APK 的可读字节。Git 本地可达历史覆盖 223 个提交、5,345 个 blob，未跳过超尺寸 blob。历史中 18 个命中位于解析器、URL 校验测试、测试私钥样本等位置。检查期间仅输出位置和规则。
- 受扫的源码和可达 Git 历史未确认生产 API Key、Token 或私钥泄露。FFmpeg 与 Baileys 二进制存在格式候选，归属及有效性待确认。压缩和自定义编码内容仍有扫描盲区。Git 仅跟踪 `.env.example`。已验证本地环境文件、Tauri 签名私钥和 Google 配置的忽略规则。`.env.example` 已只含变量名和空值。
- 现有 Windows 主程序确实内嵌 Google `installed` 类型 OAuth 客户端 ID 与客户端参数。Google 将该类型视为可分发的公开客户端。用户的访问令牌和服务账号私钥是不同的凭据。发现实际泄露的生产凭据时，必须在对应平台撤销并重新生成，清理仓库中的值本身无法使旧凭据失效。 [Google OAuth 客户端类型](https://developers.google.com/identity/protocols/oauth2#installed)
- 当前 Baileys 认证文件已有使用 OS 保护主密钥和 AES-GCM 的迁移。旧备份或从旧版保留的明文文件仍待逐台确认。Android 清晰文本网络配置默认关闭，对回环有限例外。已复核 sidecar Origin 白名单、令牌校验、媒体 HTTPS 与 DNS 限制、原生解包路径与尺寸约束、发布工作流 checkout 凭据和 Action SHA。未发现项目使用 `pull_request_target`。

## 7. 验证和剩余范围

- 9 项定向测试通过，覆盖认证缓存迁移、目录边界、同步策略和 Vertex。Mock Bridge 冒烟通过。审核基线有 1 项 C04 失败。合入已确认的暂停阈值后，0.1.92 全量桌面测试 1,756 项通过、1 项跳过、零失败。
- TypeScript 类型检查、Vite 生产构建和 Bun Windows 子进程编译通过。输出写入新的临时目录。Rust 原生库 117 项通过、8 项按配置忽略。Android 现有 Java 有界输入与媒体分享检查通过。完整 Android Gradle 构建因本机 daemon 回环握手问题尚待验证。
- Windows 已有的 0.1.91 安装包用于本轮制品检查，本轮代码修复的安装与签名、macOS、真实账号与设备验收待确认。
