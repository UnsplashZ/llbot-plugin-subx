# llbot-plugin-subx 架构方案与实施计划

## 1. 项目目标与定位

将 `SubX-bot`（参考源仓库 `/Users/zheng/dev/Github/bili-qq-bot`）的核心链接解析、视觉预览卡片渲染与 B 站订阅推送能力重构为 **LuckyLillia Bot（llbot）独立可安装插件**。

- **运行形态**：纯 Node.js（ESM + TypeScript，`node >= 22.15`），零 Python、零 Chromium、零系统 FFmpeg 强依赖。
- **配置形态**：**不构建独立自定义 WebUI**，仅通过 `@luckylillia-dev/plugin-sdk` 导出精简清晰的 `Schema.object(...)` 配置项，由 llbot 自带 WebUI 自动生成配置表单；B 站登录通过聊天指令发送二维码扫码完成并支持 Cookie 自动续期。
- **视觉目标**：使用 `satori` + `@resvg/resvg-wasm` + 内嵌中文字体（`NotoSansSC`）渲染 PNG 卡片，与参考源仓库 `src/services/imageGenerator/` + `src/utils/designSystem.js` 的视觉风格保持基本一致（圆角大卡片、柔和渐变背景、日间/夜间主题、类型角标、圆形头像与认证信息、封面/多图排版、统计栏、二维码与底部标识）。

## 2. 宿主环境与参考基准

- **插件 SDK**：`@luckylillia-dev/plugin-sdk`（`^1.0.1`），`devDependencies` 中可使用 `"@luckylillia-dev/plugin-sdk": "npm:@luckylillia/plugin-sdk@^1.0.1"` 或本地安装验证。
- **必需宿主服务**：`inject = ['bots', 'commands', 'http', 'timer']`
- **可选宿主服务**：`optional = ['ffmpeg', 'ai']`（一期不强依赖，留扩展点）
- **本地参考实现**：
  - 源功能与视觉参考：`/Users/zheng/dev/Github/bili-qq-bot`
    - 链接提取与防 SSRF 重定向：`src/services/link/`（`urlRedirectResolver.js`、`linkExtractor.js`、`structuredLinkParser.js`、`regexLinkParser.js`、`shortLinkExpander.js`、`messageLinkNormalizer.js`、`index.js`）
    - 外部平台解析：`src/services/externalParsers/`（`douyinService.js`、`xiaohongshuService.js`、`externalShortLinkExpander.js`）
    - 卡片视觉与主题：`src/utils/designSystem.js`、`src/shared/previewGradientModel.cjs`、`src/services/imageGenerator/core/theme.js`、`src/services/imageGenerator/renderers/*`
    - B 站接口与订阅模型：`src/services/bili_server_core/services/*`、`src/services/subscription/*`、`src/commands/subscription.js`
  - llbot 插件规范参考：参考 `linyuchen/lucky-lillia-plugin-blipreview`（已在 `ssh docker` 的 `/data/AppData/bili-qq-bot/llbot/data/plugins/@luckylillia-dev/plugin-blipreview` 运行，可只读参考其 `package.json`、`src/index.ts`、`src/config.ts`、`src/wbi.ts`、`src/login.ts`、`src/credentials.ts`、`src/refresh.ts`）。

## 3. 目录结构规划

```text
llbot-plugin-subx/
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── README.md
├── docs/
│   └── IMPLEMENTATION_PLAN.md
├── assets/
│   └── fonts/                   # 内嵌 NotoSansSC 字体（Regular / Bold）
├── src/
│   ├── index.ts                 # 插件入口：export { name, inject, Config, apply }
│   ├── config.ts                # 精简 Schemastery 配置定义
│   ├── core/
│   │   ├── linkResolver/        # 防 SSRF 重定向解析 + 22 种链接提取 + QQ JSON 卡片提取
│   │   ├── bilibili/            # 纯 TS B 站 API（WBI、扫码登录、自动续期、视频/番剧/动态/专栏/直播/用户/长尾）
│   │   ├── external/            # 抖音 / 小红书解析
│   │   ├── renderer/            # Satori + resvg-wasm 卡片渲染（日间/夜间主题、各类卡片与订阅列表）
│   │   └── subscription/        # ctx.storage 持久化、水位去重、轮询调度、推送分发
│   └── commands/                # 扫码登录、订阅用户、订阅番剧、取消订阅、订阅列表、帮助
└── test/                        # vitest 单元测试 + 卡片 PNG 渲染冒烟脚本
```

## 4. 精简配置设计（`src/config.ts`）

只保留必要且高频的配置项，避免在 llbot WebUI 中出现冗长配置：

- `enabledGroups` / `disabledGroups`：群生效范围控制（默认空=全群启用，或白名单模式）
- `cacheDuration`：单群同链接冷却秒数（默认 `180`）
- `linkResolver`：`probeUnknownUrls`（默认 `true`）、`probeMode`（`smart` / `whitelist` / `all`）、`timeoutMs`（默认 `3000`）、`ignoredDomains`
- `platforms`：B 站（默认开）、抖音（默认关）、小红书（默认关）+ 可选 `xiaohongshuCookie`（`secret`）
- `bilibili`：`cookie`（`secret`，扫码自动写入）、`refreshToken`（`secret`）
- `rendering`：`nightMode`（`off` / `on` / `timed`）、`nightStart` / `nightEnd`、`showId`（默认 `true`）、`gradientColor1` / `gradientColor2`
- `subscription`：`enabled`（默认 `true`）、`checkIntervalSeconds`（默认 `60`）、`adminUsers`（允许管理订阅的 QQ 列表）

## 5. 分阶段实施计划

### M1：仓库脚手架 + 通用链接解析 & 防 SSRF 内核
1. 初始化 `package.json`（`type: "module"`、`llbot` manifest、`scripts: build / test / typecheck`）、`tsconfig.json`、`vitest.config.ts`、`.gitignore`。
2. 完整迁移并 TypeScript 化 `urlRedirectResolver`（含私网/保留 IP 拦截、DNS pinning、总/单跳超时、并发限流、URL/域名 LRU 缓存、尾点规范化）与 `linkExtractor` / `structuredLinkParser` / `regexLinkParser` / `messageLinkNormalizer`（含 QQ JSON 小程序卡片提取与转义 query 去重）。
3. 编写 `src/config.ts` 与 `src/index.ts` 基础骨架（消息监听、单群冷却去重、指令注册框架）。
4. 编写对应 Vitest 单元测试并全部通过。

### M2：纯 TS B 站 API + 扫码登录/续期 + Satori 卡片渲染引擎（核心解析 MVP）
1. 实现纯 TS B 站客户端：
   - `wbi.ts`：WBI 密钥获取、缓存与参数签名。
   - `auth.ts`：基于 `ctx.storage` 的原子凭据持久化、聊天指令 `/登录B站` 扫码登录轮询、Cookie 自动续期。
   - 核心内容抓取：`video`（视频/互动视频）、`bangumi`（ss/ep/md）、`dynamic`（动态/Opus/转发）、`article`（专栏）、`live`（直播间）、`user`（用户空间）。
2. 搭建 `satori` + `@resvg/resvg-wasm` 渲染引擎：
   - 内嵌中文字体，实现图片拉取缓存与安全回退。
   - 复用参考仓库 `designSystem.js` + `previewGradientModel.cjs` 的颜色、渐变、圆角、排版层级与日间/夜间主题。
   - 实现 `video`、`bangumi`、`dynamic`、`article`、`live`、`user` 6 类核心卡片与降级文本格式。
3. 补充渲染冒烟测试（输出各类样本 PNG 到 `test/output/` 供视觉比对）与 API 单测。

### M3：抖音 / 小红书解析 + B 站长尾类型补齐
1. 迁移 `douyin.ts`（视频/图集/Live Photo/短链）与 `xiaohongshu.ts`（笔记/短链/Cookie），实现抖音与小红书卡片渲染（保持竖版封面自适应，避免留白问题）。
2. 补齐 B 站长尾类型：收藏夹、合集/系列、音频/歌单、话题、课堂、笔记及通用卡片渲染。
3. 补充对应单元测试与渲染验证。

### M4：完整订阅系统 + 指令与定时推送
1. 实现基于 `ctx.storage` 的原子订阅存储（群订阅列表 + 推送水位去重，重启不重推）。
2. 实现指令：`/订阅用户 <uid>`、`/取消订阅 <uid>`、`/订阅番剧 <season_id|md|ep|url|短链>`、`/取消订阅番剧 <season_id>`、`/订阅列表`（输出订阅列表视觉卡片）、`/登录B站`、`/subx帮助`。
3. 基于 `ctx.timer` 实现轮询调度器（UP 主动态/投稿、直播开播、番剧更新），内置请求节流与风控退避（`-352` / `-412`）。
4. 补充订阅存储、轮询去重与指令解析单元测试。

### M5：构建打包、文档与实机联调准备
1. 确认 `npm run build`、`npm test`、类型检查全部通过，产出的 `lib/` 与 `assets/` 可直接被 llbot 加载。
2. 完善 `README.md`（安装方式、配置说明、指令列表、开发与测试命令）。
3. 预留后续在服务器 `llbot` 上本地安装实测与 npm 发布的条件（不主动修改服务器或推送远端）。

## 6. 质量与约束

- 不修改源参考仓库 `/Users/zheng/dev/Github/bili-qq-bot` 的任何文件。
- 不在日志中泄露 B 站 `cookie` / `refreshToken` 或小红书 `cookie`。
- 所有网络探测默认经过防 SSRF 的 `urlRedirectResolver`。
- 渲染失败时优雅降级为纯文本摘要 + 原始链接，不阻断消息响应。
