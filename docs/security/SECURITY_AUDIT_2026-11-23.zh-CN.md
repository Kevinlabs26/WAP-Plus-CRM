# BridgeCRM 安全审核 · 2026-11-23

## 项目与范围

BridgeCRM 是本地优先的 WhatsApp CRM。产品包括 React / TypeScript / Vite 桌面前端、Tauri / Rust / SQLCipher 原生层、Node / Bun 的 Baileys 子进程，以及 Kotlin / Java / Gradle Android Bridge。按单用户桌面应用审查，本机进程、外部网站、导入文件、经 Google 或 WhatsApp 收到的数据、Android 连接及 CI 依赖均视为独立信任边界。现场检查的是包含未提交改动的 0.1.86 工作区。

- 清单覆盖 npm 工作区的 3 份 package.json 和 3 份 lock（31 项 npm 直接依赖声明）、产品和兼容性工程的 2 份 Cargo.toml 和 Cargo.lock（产品有 32 项 Rust 直接依赖声明），以及 Android app 与构建插件的 Gradle 清单、锁文件及校验配置。复扫包含 1,437 个不同的生态、包名和版本组合，其中 Maven 294 个。包数包含工具链和可选目标平台，不等于生产包内实际可达的代码。
- 通过 OSV 对每个锁定版本查询。使用 WebSearch 按直接依赖名称核对安全公告，重点复查命中项及外部捆绑组件。单个搜索无结果不代表无漏洞。根工作区、桌面独立锁和 Baileys 独立锁的 npm audit 均未报告漏洞。本地未安装 cargo-audit，Rust 锁以 OSV 和 RustSec 交叉核查。
- 仓库有 989 个 Git 跟踪条目，另有本地未跟踪改动。代码人工检查重点是 Tauri 能力、Muse WebView、HTTP Bridge、Android 导入与消息、SQLCipher 和凭据路径、Google Sheets 链接及写回、工作簿导入、更新与 CI。未完成全部源文件逐行人工审核、所有 IPC 动态验证或出厂制品复验。

## 问题汇总

| 编号 | 类别 | 级别 | 位置 | 状态 |
|---|---|---|---|---|
| D01 | 依赖 | Medium | desktop/src-tauri/Cargo.lock:5026 | 已修复，url 2.5.9 |
| D02 | 依赖 | Medium，影响有条件 | desktop/src-tauri/Cargo.lock:611 | 已修复，cookie 0.18.3 |
| C01 | 代码 | Medium | android/app/src/main/java/com/wapplus/bridge/dispatch/MessageDispatcher.kt:255 | 已修复源码，完整 APK 验证待确认 |
| C02 | 代码 / CI | Low | .github/workflows/release.yml:38 | 已修复，构建期间不保留 checkout 凭据 |
| D03 | 依赖 | High（上游等级），产品可达性待确认 | desktop/src-tauri/Cargo.lock:2717 | 待开发者决定 |
| K01 | 密钥 | Medium | desktop/baileys-bridge/index.mjs:763 | 待开发者决定 |
| K02 | 密钥 | 待确认 | desktop/src-tauri/binaries 与本地历史构建目录 | 格式命中，待确认是否属于有效凭据 |
| D04 | 依赖 | Medium（Linux 条件） | desktop/src-tauri/Cargo.lock:1456 | 修复版本需跨分支升级，Linux 发布前决定 |
| D05 | 依赖 | Low | desktop/src-tauri/Cargo.toml:46 | sherpa-rs 维护与原生组件公告，版本映射待确认 |
| C03 | 代码 | Medium（部署条件） | android/app/src/main/AndroidManifest.xml:25 | 建议关注，非回环传输与认证需复核 |

## 已修复

1. **D01 URL 解析**。RustSec 指出特定 URL 计算 origin 时可能耗尽栈，造成进程退出。项目依赖栈包含 url，未确认产品可直接触发该 API 的路径。产品及兼容性工程锁定 2.5.9，Cargo 同时将 form_urlencoded 更新到 1.2.3，并重新解析了 cssparser-macros 的现有 syn 依赖。见 [RustSec 公告](https://rustsec.org/advisories/RUSTSEC-2026-0592.html)。
2. **D02 Cookie**。公告影响使用 private cookie 加密且在满足进程复制条件下的配置。Windows 产品 Cargo 特性树只启用 cookie 默认特性，未看到 private 特性。两份锁均升到 0.18.3。OSV 复扫已不再命中 D01、D02 的旧版本。见 [OSV 公告](https://osv.dev/vulnerability/RUSTSEC-2026-0594)。
3. **C01 Android 日志与错误回显**。收到无法解析的信封或异常后，以前会把异常及其原始消息写入设备日志并返给调用方。解析异常可能带有输入片段，日志可被具备日志读取权限的工具收集。现在日志仅记异常类名，客户端收到固定错误，并移除逐条打印来自信封的消息类型。
4. **C02 Windows 发布凭据**。Windows Release job 需要发布权限，但其安装和构建步骤不需要 checkout 留存 Git 凭据。禁用持久化后，发布 Action 仍可通过它自己的显式 token 完成上传。三个工作流未见 pull_request_target，已检查的外部 Action 均固定完整 SHA。

## 需要取舍与剩余风险

- **D03 OpenSSL**。产品锁中的 openssl-src 300.6.1+3.6.3 由 SQLCipher 构建链引入。上游 3.6.4 和 3.6.5 修复了多项问题，3.6 已结束公开支持。当前看到的是数据库构建路径，不能把上游 TLS、DTLS、QUIC 公告直接定性为产品可远程触发。选项为在隔离分支验证 3.5 LTS 的可重现构建，以及暂留现有版本并先核实两平台的实际链接与受影响 API。建议先走隔离验证，覆盖 Windows 和 Mac 的旧库、备份和读写。见 [OpenSSL 安全公告](https://www.openssl-library.org/news/vulnerabilities-3.6/)及 [源码包发布说明](https://docs.rs/crate/openssl-src/latest)。
- **K01 Baileys 会话材料**。当前使用多文件认证状态。能读取本地会话目录的进程或被公开的系统备份是主要风险。选项为引入可回滚的 OS 密钥保护迁移，或先核实 Windows / Mac 目录权限并限制备份包含这些文件。建议先做迁移设计和冷启动回归。
- **C03 Android 传输**。手机 TCP 服务绑定回环并检查认证。应用范围仍允许明文通信，能否全局关闭取决于现有设备配对与连接方式。建议先确认 USB 与网络连接兼容性，再选择收窄明文范围或迁移现有端点。
- **D04 和维护告警**。glib 0.18.5 的迭代器公告修复在 0.20.0，GTK 路径的实际调用待确认。Windows 目标依赖树未见 glib。chrono、proc-macro-error、zbus_names、zvariant 和 zvariant_derive 被 RustSec 标为停止维护，按维护风险记录。见 [glib 公告](https://rustsec.org/advisories/RUSTSEC-2024-0429.html)、[chrono 公告](https://rustsec.org/advisories/RUSTSEC-2026-0543.html)。
- **D05 语音引擎**。应用使用 sherpa-rs 的 Whisper 路径。另有原生 sherpa-onnx 离线 Transducer 解码器的未审定公告，不直接对应当前调用。实际捆绑原生版本与该解码器可达性待确认。建议先从构建产物确认版本，再决定替换或升级。见 [GitHub 公告](https://github.com/advisories/GHSA-f5q5-vp8g-wh4x)。
- **SheetJS 核对**。工作簿导入实际使用 CDN 的 xlsx 0.20.3。OSV 的 npm 包记录命中两条旧公告。公告对照的 CDN 修复分别是 0.19.3、0.20.2，当前锁高于两者，未作为已确认漏洞。见 [原型污染公告](https://github.com/advisories/GHSA-4r6h-8v6p-xvw6)、[正则拒绝服务公告](https://github.com/advisories/GHSA-5pgg-2g8v-p4x9)。
- **其他高危公告对照**。Vite 6.4.6 含公开的 6.x 修复，应用内生产构建不运行开发服务。zip 锁定 9.1.3 / 9.2.2，均达到相关公告的修复版本 9.0.0。见 [Vite 公告](https://github.com/vitejs/vite/security/advisories/GHSA-p4f5-76q4-ffq7)及 [RustSec zip 公告](https://rustsec.org/advisories/RUSTSEC-2026-0546.html)。
- **其他版本与功能对照**。Tokio 1.54.1 已修复 1.54.0 的 Interval 问题。OkHttp 4.12.0 相关公告有证书固定的前提，Android 源码中未发现设置 CertificatePinner，未确认该场景在产品中可达。暂无已核实的 4.x 修复版本。见 [Tokio 公告](https://rustsec.org/advisories/RUSTSEC-2026-0384.html)及 [OkHttp 公告](https://github.com/advisories/GHSA-p22c-cv6w-qc6x)。

## 凭据检索

扫描约 37,000 个工作区文件，包括经规则纳入的构建产物。Git 本地可达历史扫描 184 个提交及 4,024 个 blob，无超尺寸跳过。7 项历史格式命中来自测试夹具、URL 测试和私钥解析标记。当前构建产物中的格式命中未确认归属及有效性。扫描规则无法排除自定义格式的凭据或二进制压缩区域中的内容。

Git 只跟踪示例环境文件。已检查 .env、.env.local、.env.production.local、desktop/.env.local 的忽略规则。复用现有 .env.example。若后续确认任何凭据已提交或外泄，应在对应平台立即撤销并重新生成，删除代码或改用环境变量不够。

## 依赖版本附录

完整 npm 和 Rust 直接依赖声明、各锁的所有包版本、Android 锁定配置与补丁后的 OSV 数据信息，见本地生成的 [依赖清单](dependency-inventory.json) 和 [OSV 扫描](osv-audit.json)。

Android 直接依赖的锁定版本包括 Compose BOM 2024.10.01，UI / UI tooling preview / Debug UI tooling 1.7.5、Material3 1.3.1、Activity Compose 1.9.3、Lifecycle Runtime KTX 2.8.7、Core KTX 1.15.0、coroutines-android 1.9.0、serialization-json 1.7.3、OkHttp 4.12.0。构建插件为 AGP 8.7.2 和 Kotlin Android / Compose 插件 2.4.20，Wrapper 为 Gradle 8.14.7。独立兼容性工程直接依赖在其 Cargo.toml 中，其中可选 sherpa-onnx 为 2.0.1。

关键间接版本包括 esbuild 0.25.12 / 0.28.2、protobufjs 7.6.5、ws 8.21.1 / 8.21.2、wry 0.57.1、tauri-utils 2.10.2、zip 9.1.3 / 9.2.2、libsqlite3-sys 0.40.0、openssl-sys 0.9.116、openssl-src 300.6.1+3.6.3、rustls 0.23.46。Android 锁中包括 Netty 4.1.137.Final、protobuf-java 3.25.5、Guava 33.7.2-jre、Commons IO 2.15.1。npm 直接依赖的注册表元数据未返回弃用标记，不能据此排除维护停滞或仿冒依赖。

注册表最新发布中，franc-min 6.2.0 和 qrcode 1.5.4 均发布于 2024 年。作为维护观察项记录，暂无停维护的正式声明。抽查未发现搜索命中的仿冒包被列为项目依赖。

## 验证

- TypeScript、Vite 生产构建、Windows Baileys 编译与桥接冒烟测试通过。正常构建目录有旧文件无法覆盖，Vite 与 Baileys 使用新的临时输出目录验证。
- Windows 按 npm 脚本以项目固定的 Node 22.23.5 运行完整测试，1,631 项通过，1 项跳过。此前直接运行同一版本的测试时，本机 HTTPS 回环用例曾失败，定向重跑通过。见 [Node.js 安全发布](https://nodejs.org/en/blog/release/v22.23.5)。
- Windows Rust 单元测试 112 项通过，9 个本次新链接的集成套件共 192 项通过，两部分共 16 项由测试配置忽略。原 Cargo 合并命令因无法覆盖旧的应用可执行文件中断，随后单独执行 Cargo 库测试及这些新链接的集成测试二进制。
- Android Java 两项边界自检通过。Gradle 多次在构建任务开始前因为守护进程回环握手失败而停止，完整 Android APK 未通过此环境验证。
- macOS 安装包、真实 Muse / Google 登录数据、真实 Android 设备与最终签名产物未完成验证。
