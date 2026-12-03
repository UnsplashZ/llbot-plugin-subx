# SubX

本文供插件使用者和维护者了解功能、配置与验证状态。

SubX 是 LuckyLillia Bot（llbot）的链接预览与 B 站订阅插件。把支持的链接发给机器人或发到已启用的群，机器人会回复预览卡片。默认开启 B 站，可按需开启抖音和小红书。

插件识别 22 种平台链接类型，包含 B 站视频、番剧、用户空间、动态、直播、专栏和收藏夹，以及抖音、小红书内容和平台短链。卡片宽 1100 px，使用 Satori 排版和 resvg WASM 输出 PNG，支持浅色、深色和按时段切换。渲染失败时回退为文本预览。外部图片、平台 API 和跳转探测通过防 SSRF 的 HTTP 客户端请求。客户端校验 DNS 解析出的地址，将连接固定到已校验的公开 IP，并在跳转时重新校验目标。

## 构建与安装

需要 Node.js ≥ 22.15。插件使用纯 TypeScript，构建为 ESM。宿主 SDK 为 `@luckylillia-dev/plugin-sdk@^1.0.1`（peer dependency），本地开发用 npm 别名 `npm:@luckylillia/plugin-sdk@^1.0.1` 安装到同一导入名。

```sh
npm install
npm run build
npm run typecheck
npm test
npm run test:render
```

`build` 将插件编译到 `lib/`，同时进行 TypeScript 类型检查；`typecheck` 单独检查类型而不生成文件，`test` 运行 Vitest，`test:render` 运行卡片渲染冒烟检查。构建后，通过当前 llbot 版本支持的本地插件安装入口加载包。如果入口接受本地 npm 压缩包，可执行 `npm pack` 生成 `.tgz` 后选择该文件。入口导出 `name`（`subx`）、`inject`、`Config` 和 `apply`，需要宿主提供 `bots`、`commands`、`http` 和 `timer` 服务。配置由宿主读取精简的 `Config` Schema，插件没有独立 WebUI。

## 聊天命令

| 命令 | 用法 |
| --- | --- |
| `/subx帮助` | 查看命令帮助。 |
| `/subx状态`（别名 `/subx_status`） | 查看启用平台、B 站登录状态、本群订阅数及轮询开关和间隔。所有用户可查询，支持私聊；禁用群不响应。登录查询失败时显示“暂时无法确认”。 |
| `/登录B站` | 宿主 `owner` 私聊机器人后，用 B 站 App 扫码并在手机上确认。二维码有效期为 3 分钟。 |
| `/订阅用户 <目标>` | 在当前群订阅 UP 主的动态、投稿和开播。目标可填数字 UID 或用户空间链接。 |
| `/取消订阅 <目标>` | 用数字 UID 或用户空间链接取消当前群的 UP 主订阅。 |
| `/订阅番剧 <目标>` | 订阅番剧更新。支持数字 season ID、带 `ss`、`md` 或 `ep` 前缀的 ID、番剧链接和可解析的短链。 |
| `/取消订阅番剧 <目标>` | 用数字 season ID、`ss` 加数字或番剧 season 链接（`/bangumi/play/ss<id>`）取消订阅。可从订阅列表查到 season ID。 |
| `/订阅列表` | 查看当前机器人在本群的订阅对象、ID 和待重试条数。 |

五条订阅管理命令（含列表）仅在已启用订阅的群内可用。`subscription.adminUsers` 留空时由宿主检查 `admin` 权限，填写后仅名单内的 QQ 号可管理订阅。名单不授予扫码登录权限。群黑名单优先于白名单，白名单留空时启用所有未被屏蔽的群。

## 卡片渲染

卡片已按参考设计完成 1:1 视觉对齐：类型角标位于内层卡片外，使用 SVG 图标；作者区采用默认 96 px 头像，支持头像挂件、SVG 认证角标和装扮卡。图文单图按自然宽高比显示，高度上限为 1500 px；多图使用网格，统计栏使用 Material SVG 图标。卡片不附加 SubX 水印或二维码页脚，登录二维码仍由 `/登录B站` 单独发送。

## 配置默认值

| 配置项 | 默认值 | 含义 |
| --- | --- | --- |
| `enabledGroups` | `[]` | 群号字符串白名单，留空允许所有群。 |
| `disabledGroups` | `[]` | 群号字符串黑名单，匹配时优先禁用。 |
| `cacheDuration` | `180` | 同一机器人、会话和链接的预览冷却秒数，范围 0–86400，0 关闭。 |
| `linkResolver.probeUnknownUrls` | `true` | 探测非平台直链的公开跳转。 |
| `linkResolver.probeMode` | `smart` | `smart` 智能探测，`whitelist` 仅探测已知短链，`all` 探测所有公开 URL。 |
| `linkResolver.timeoutMs` | `3000` | 跳转探测总超时，范围 500–15000 毫秒。 |
| `linkResolver.ignoredDomains` | `[]` | 忽略指定域名及其子域名。 |
| `platforms.bilibili` | `true` | 开启 B 站预览。 |
| `platforms.douyin` | `false` | 开启抖音预览。 |
| `platforms.xiaohongshu` | `false` | 开启小红书预览。 |
| `platforms.xiaohongshuCookie` | `""` | 小红书 Cookie，仅发往小红书站点。 |
| `bilibili.cookie` | `""` | 手动配置的 B 站 Cookie。 |
| `bilibili.refreshToken` | `""` | 与 B 站 Cookie 配套的续期令牌。 |
| `rendering.nightMode` | `off` | `off` 浅色，`on` 深色，`timed` 按上海时区切换。 |
| `rendering.nightStart` | `20:00` | 定时深色开始时间。 |
| `rendering.nightEnd` | `07:00` | 定时深色结束时间。 |
| `rendering.showId` | `true` | 在卡片上显示内容 ID。 |
| `rendering.gradientColor1` | `#D8C7F1` | 渐变起始色。 |
| `rendering.gradientColor2` | `#BFE6E2` | 渐变结束色。 |
| `subscription.enabled` | `true` | 开启群订阅管理和轮询推送。 |
| `subscription.checkIntervalSeconds` | `60` | 轮询间隔，范围 30–86400 秒。 |
| `subscription.adminUsers` | `[]` | 订阅管理员 QQ 号字符串列表。 |

三个凭据字段 `platforms.xiaohongshuCookie`、`bilibili.cookie`、`bilibili.refreshToken` 均以 `secret` 角色声明，供宿主表单以密码掩码显示。

## 凭据与订阅投递

推荐由宿主 `owner` 私聊扫码登录。扫码获得的 B 站 Cookie 和续期令牌优先作为当前凭据，独立保存到插件数据目录的 `bilibili-credentials.json`，不回写宿主 WebUI 的配置字段。手动配置未变化时，重启继续使用已保存的扫码或续期凭据；显式修改手动配置后，下次加载会采用新的配置值。

持久化由插件的 `AtomicStore` 实现：通过 `ctx.storage.dir()` 获取目录，在同一进程内按文件路径串行更新，再写入权限为 `0600` 的临时文件、同步文件并重命名替换目标文件。这不依赖 SDK 提供原子读写 API，也不提供跨进程写锁。

添加订阅时，插件用当前内容建立基线，跳过已有动态、投稿或剧集。后续轮询把新事件加入待发队列（outbox），与新游标一并原子写入 `subscriptions.json`。每个机器人、群和订阅对象有独立队列。发送成功后记录确认，失败的事件留在原队列，下次轮询优先重试。投递采用至少一次语义：若宿主已经发送消息，而进程在确认落盘前崩溃，重启后可能再次发送同一条消息。

字体来源和授权见[字体说明](assets/fonts/README.md)。

## 验证状态

2026-12-03 最新本地验证结果如下；详细依据见[实施与验收记录的最新状态](docs/plans/2026-12-03-implementation-verification.md#六视觉对齐与功能收尾)。

| 验证范围 | 结果与边界 |
| --- | --- |
| 单元、fixture 与 SDK 本地宿主测试 | 9 个测试文件、290/290 项通过。SDK `1.0.1` 的 `createTestApp` 覆盖加载、8 条命令及状态别名、权限、消息处理和卸载；平台客户端、认证与渲染器在该集成测试中使用 mock，平台客户端单测使用 fixture。 |
| 实际渲染 | 24 组样例各渲染日间和夜间主题，共 48/48 张 PNG 通过，宽度均为 1100 px；含真实字体和 WebP 解码验证。使用本地素材，不代表线上图片下载或与参考截图逐像素一致。 |
| `npm pack` | 已生成 [`llbot-plugin-subx-0.1.0.tgz`](test/output/llbot-plugin-subx-0.1.0.tgz)，约 23.4 MB、81 个文件；本次只读核对现有压缩包，未重新打包。 |
| 真实 `llbot` 容器实机验证 | 尚无可确认的本轮验收记录。容器安装与加载、真实平台请求、扫码续期和群消息送达均不能由上述本地测试推定通过。 |

既有构建与入口冒烟使用 Node.js `v24.14.1`、npm `11.11.0`，并复用仓库的 `node_modules`；全新环境的生产依赖安装及最低 Node.js `22.15` 仍待验证。本次仅更新文档，未重跑测试、构建或部署。相关文档：[实施与验收记录](docs/plans/2026-12-03-implementation-verification.md)、[字体说明](assets/fonts/README.md)。
