# DualLane Mobile

Android 客户端由 Kotlin 宿主和随安装包提供的 React 界面组成。本分支版本为 [1.2.0](docs/releases/1.2.0.md)，配套 Web 与 Go 1.3.0。签名包和历史版本见 [GitHub Releases](https://github.com/timeStarry/duallane-mobile/releases)。

## 使用入口

底部提供「消息」「通讯录」「我」三个入口。已登录用户从「我」进入一对一加密直连，已连接的房间也可以从消息列表返回。访客从登录页进入一对一直连。空间治理和审计管理由 Web 提供。

| 使用场景 | 记录与权限 |
| --- | --- |
| 共享空间 | 服务端按成员身份和会话权限提供历史、搜索和附件，执行配额、留存与审计策略。消息列表预取不会标为已读。 |
| 私密直连 | 一对一临时房间使用端到端加密。本机只在内存保留房间内容，查找仅在当前房间进行。离开房间或进程结束后，未另存的文件和对话无法恢复。 |
| 另存文件 | 用户主动选择系统保存位置。已经另存的副本由所选文件提供方管理，离开房间不会删除这些副本。 |

## 代码与数据边界

- [原生宿主](android/app/src/main/java/com/timestarry/duallane/)管理系统返回、输入法、深链接、文件选择与另存、通知和后台连接。TokenVault 使用 Android Keystore 保护登录凭据。设备是否支持硬件密钥由系统决定。
- [共享空间状态](src/store/workspace-store.ts)负责会话摘要、消息窗口、发送确认、同步与读位。[缓存校验](src/store/workspace-cache.ts)按服务地址、登录标记和成员隔离本机数据。
- [直连房间](src/store/private-room.ts)独立管理连接、消息、附件与草稿。邀请链接的密钥片段不得进入后端请求、日志、事件统计或测试报告。
- [应用入口](src/App.tsx)按页面加载本地资源。热更新需要完整的构建目录及对应的原生能力。不得只替换入口脚本。
- [会话和文件验收](docs/mobile-session-and-private-files.md)记录了升级、旧宿主、登录失效、通知和文件访问的检查方法。

## 本地开发

使用项目声明的 pnpm 版本。Android 使用 SDK 36，最低 API 26，Java 源码目标为 17。本轮使用 JDK 21 验证。默认服务地址指向线上环境，联调应明确选用隔离服务及合成账号。

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm check
pnpm sync:android
cd android
./gradlew testDebugUnitTest assembleDebug
```

Windows 在 android 目录运行 `gradlew.bat testDebugUnitTest assembleDebug`。开发服务器用于布局和交互调试。系统授权、后台通知、原生登录、返回手势和安装升级需要 APK 验收。仅在品牌资源变更时运行 `pnpm build:icons`。

跨仓验收在主项目执行 `pnpm test:e2e:workspace-go`，将 `DUALLANE_MOBILE_E2E_ROOT` 设为本仓库路径。该流程使用真实 Go 和 PostgreSQL，浏览器模拟原生登录桥。旧宿主强制升级用例另需通过 `DUALLANE_TEST_APK_PATH` 提供用例指定摘要的公开测试包。请使用临时数据库，禁止连接生产服务。
