# SubX

**SubX** 是基于原项目 [SubX-bot](https://github.com/UnsplashZ/SubX-bot) 精简适配而来的 [LuckyLillia Bot（llbot）](https://github.com/LuckyLilliaDev/LuckyLilliaBot) 多平台链接预览、媒体下载与 B 站订阅插件。相比独立部署版去除了外部浏览器（Puppeteer）等重型依赖，改用轻量级 Satori + resvg WASM 渲染与原生 llbot WebUI 管理，开箱即用。

## 核心功能

- **多平台链接卡片预览（22 种类型）**
  - **B 站**：视频（BV/av/分 P/互动视频）、番剧/影视（ss/ep/md）、动态与图文（Opus）、直播间、专栏文章、UP 主空间、收藏夹/合集与 `b23.tv` 短链。
  - **抖音 / 小红书**（按需开启）：视频、图文笔记、实况图与平台短链。
- **高颜值 Satori 卡片渲染**
  - 宽度 1100 px，使用 Satori + resvg WASM 输出 PNG，支持浅色、深色与按上海时区自动切换的定时深色模式，支持自定义渐变背景色。
  - 支持头像挂件、认证角标、装扮卡与粉丝编号、单图自然比例/多图九宫格、B 站超长图自动 CDN 预览适配、相对时间（`刚刚` / `x分钟前` / `x小时前` / `昨天` 等）与互动数据栏；渲染异常时自动降级为纯文本。
- **原生 WebUI 管理面板**
  - 集成于 llbot 后台「SubX 设置」，提供 **群管理 / 订阅 / 解析与下载 / 平台账号** 四个标签页。
  - 支持多 Bot 视图、群列表勾选启用、QQ 官方机器人 OpenID 手动录入与群备注、单群精细覆盖以及可视化主题配色。
- **B 站订阅推送**
  - 支持订阅 UP 主（动态、投稿、专栏、开播）与番剧更新；新增订阅时以当前水位建基线，不刷屏历史内容。
  - 每个机器人、群和订阅对象独立维护待发队列，失败自动重试。
- **媒体下载与自动清理**
  - 可按需开启 B 站视频（支持清晰度、时长与体积上限及多 P 点播 `/下载 P2`）、抖音、小红书视频及订阅视频自动下载发送，发送完成后定时自动清理临时文件。
- **安全与可靠存储**
  - 外部请求均经过防 SSRF 的 HTTP 客户端（校验公网 IP 并在跳转时复检）。
  - 凭据、分群配置与订阅状态通过原子写入保存在插件数据目录，不依赖外部数据库。

---

## 安装与快速上手

### 1. 安装插件

- **插件市场安装（推荐）**：在 llbot WebUI 的「插件市场」中搜索 `llbot-plugin-subx` 直接安装。
- **手动 / 本地包安装**：要求 Node.js `>= 22.15`，从 GitHub Release 下载 `.tgz` 或本地构建后在 llbot 插件管理页安装。

### 2. 三步开始使用

1. **启用目标群**：打开 llbot 后台 **SubX 设置 → 群管理**，勾选需要生效的群并保存（插件默认**全部群关闭**，仅勾选的群生效）。
2. **登录 B 站（推荐）**：宿主管理员（`owner`）私聊机器人发送 `/登录B站`，使用 B 站 App 扫码确认（二维码有效期 3 分钟），可显著提升动态/高画质视频解析成功率。
3. **测试效果**：在已启用的群里发送任意 B 站链接，机器人会自动回复预览卡片。

---

## 原生 WebUI 管理面板

在 llbot 后台打开 **SubX 设置**，包含 4 个功能页：

| 页面 | 主要能力 |
| --- | --- |
| **群管理** | 切换已连接 Bot（支持 NTQQ 与 QQ 官方机器人），勾选启用群聊，为官方机器人 OpenID 设置可读备注，以及配置单群精细覆盖（独立开关平台、深色模式、冷却、下载参数与黑名单）。 |
| **订阅** | 直观查看/新增/删除各群的 UP 主与番剧订阅，配置轮询开关、轮询间隔与聊天指令管理员名单。 |
| **解析与下载** | 配置 B 站 / 抖音 / 小红书解析开关、冷却时间、短链探测、卡片深色模式与渐变主题色、视频下载清晰度/时长/体积限制及下载目录清理。 |
| **平台账号** | 查看 B 站登录状态（通过私聊 `/登录B站` 扫码登录与自动续期）及配置小红书 Cookie。 |

---

## 聊天命令

### 常用命令

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/subx帮助` | 所有人 | 以卡片形式查看命令帮助。 |
| `/subx状态`（别名 `/subx_status`） | 所有人 | 查看已启用平台、B 站登录状态、本群订阅数、主题与下载配置。 |
| `/登录B站` | 宿主 `owner`（仅私聊） | 发送 B 站登录二维码，扫码后自动保存并续期凭据。 |

### 订阅管理（仅已启用群可用）

| 命令 | 说明 |
| --- | --- |
| `/订阅用户 <UID\|空间链接>` | 订阅 UP 主的动态、视频、专栏与开播。 |
| `/取消订阅 <UID\|空间链接\|用户名>` | 取消当前群的 UP 主订阅。 |
| `/订阅番剧 <ss\|md\|ep\|链接>` | 订阅番剧更新（支持短链与剧集链接）。 |
| `/取消订阅番剧 <ss\|md\|ep\|链接>` | 取消当前群的番剧订阅。 |
| `/订阅列表` | 以卡片形式查看本群全部 UP 主与番剧订阅及待重试条数。 |

> 权限说明：`subscription.adminUsers` 留空时由宿主校验 `admin` 权限；填写后仅名单内用户可使用订阅管理命令（不授予 `/登录B站` 权限）。

### 媒体下载与分群设置

| 命令 | 权限 | 说明 |
| --- | --- | --- |
| `/下载 <分P>` | 所有人 | 下载本会话最近预览的 B 站视频指定分 P，例如 `/下载 P2`。 |
| `/下载状态` | 管理员 | 查看插件下载目录文件数与磁盘占用。 |
| `/清理下载` | 管理员 | 立即清空插件下载目录（有活跃下载任务时自动跳过）。 |
| `/subx设置 <项目> [参数]` | 管理员（群聊） | 在群内快速调整本群覆盖项：支持 `深色模式`、`冷却`、`显示UID`、`标签`、`功能`、`下载`、`黑名单`。 |

---

## 配置项与默认值

推荐优先通过 **WebUI（SubX 设置）** 调整；下方为全局 Schema 默认值：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabledGroups` | `[]` | 已启用群列表；**默认全部关闭**，仅列表内的群生效。 |
| `disabledGroups` | `[]` | 群黑名单（兼容旧配置，命中时强制禁用）。 |
| `cacheDuration` | `180` | 同机器人、同会话、同链接的预览冷却秒数（`0–86400`，`0` 关闭）。 |
| `linkResolver.probeUnknownUrls` | `true` | 是否探测非平台直链的公开跳转。 |
| `linkResolver.probeMode` | `smart` | `smart` 智能探测 / `whitelist` 仅已知短链 / `all` 全部公开 URL。 |
| `linkResolver.timeoutMs` | `3000` | 跳转探测超时（`500–15000` 毫秒）。 |
| `linkResolver.ignoredDomains` | `[]` | 忽略解析的域名及其子域名。 |
| `platforms.bilibili` | `true` | 开启 B 站链接解析。 |
| `platforms.douyin` | `false` | 开启抖音链接解析。 |
| `platforms.xiaohongshu` | `false` | 开启小红书链接解析。 |
| `platforms.xiaohongshuCookie` | `""` | 小红书 Cookie（仅发往小红书站点）。 |
| `rendering.nightMode` | `off` | `off` 浅色 / `on` 深色 / `timed` 按上海时区定时切换。 |
| `rendering.nightStart` / `nightEnd` | `20:00` / `07:00` | 定时深色模式起止时间。 |
| `rendering.showId` | `true` | 在卡片上显示内容 ID。 |
| `rendering.showTypeBadge` | `true` | 在卡片左上角显示内容类型标签。 |
| `rendering.gradientColor1` / `2` | `#D8C7F1` / `#BFE6E2` | 卡片背景渐变起止色。 |
| `download.enabled` | `false` | 预览 B 站视频时自动下载并发送。 |
| `download.resolution` | `1080p` | B 站下载目标清晰度（`360p` / `480p` / `720p` / `1080p` / `1080p+`）。 |
| `download.maxDurationSeconds` | `600` | 可下载视频的最大时长（秒）。 |
| `download.maxFileSizeMb` | `100` | 单文件体积上限（MB）。 |
| `download.douyinEnabled` | `false` | 自动下载并发送抖音媒体。 |
| `download.xiaohongshuEnabled` | `false` | 自动下载并发送小红书视频。 |
| `download.subscriptionVideoEnabled` | `false` | 订阅推送时附带发送视频文件。 |
| `download.autoDeleteSeconds` | `60` | 媒体发送完成后的延迟清理时间（秒）。 |
| `subscription.enabled` | `true` | 开启群订阅管理与定时轮询推送。 |
| `subscription.checkIntervalSeconds` | `60` | 轮询间隔（`30–86400` 秒）。 |
| `subscription.adminUsers` | `[]` | 订阅管理员 QQ / OpenID 列表。 |

---

## 字体与轻量化包体

为保持 npm 安装包轻量化（约 238 kB），发布包不内嵌数十 MB 的字体文件。首次渲染卡片时，插件按以下三级顺序自动加载并缓存字体到插件数据目录：

1. **主字体 `NotoSansSC`**（Regular / Bold）：优先通过国内镜像（`ghfast.top`、`gh-proxy.org`）下载并校验 SHA-256，失败后回退至 GitHub / jsDelivr。
2. **备选字体 `MiSans`**（Regular / Bold）：主字体不可用时自动切换并校验字体文件头。
3. **系统字体兜底**：完全离线环境下自动扫描容器/系统字体目录（支持通过环境变量 `SUBX_FONT_DIR` 指定自定义字体目录），优先选用中文字体。

字体来源与开源协议见 [字体说明](assets/fonts/README.md)。

---

## 本地开发

需要 Node.js `>= 22.15`，宿主 SDK 为 `@luckylillia-dev/plugin-sdk@^1.0.1`。

```sh
npm install
npm run typecheck
npm test
npm run build
npm run test:render
npm pack
```

- `npm run build`：编译 TypeScript 到 `lib/`（含 `lib/webui/index.js`）。
- `npm test`：运行 Vitest 单元与集成测试。
- `npm run test:render`：生成各卡片类型的日/夜间渲染冒烟图。

## 开源协议

[MIT](LICENSE)
