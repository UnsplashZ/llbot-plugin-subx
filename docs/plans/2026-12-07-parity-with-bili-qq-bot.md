# SubX 插件能力对齐计划（对照 `bili-qq-bot`）

> 基准版本：`bili-qq-bot@8f8088e` → `llbot-plugin-subx@8f4fc36`
> 目标：让 `llbot-plugin-subx` 在 **链接解析能力、卡片渲染效果、视频与外站媒体下载投递、订阅推送能力与核心分群配置** 上与原仓库 `bili-qq-bot` 达到同等完整度。
> 明确排除（不纳入本期）：B 站关注分组同步、`@全体` 推送规则、复杂调试指令（如 `/查询订阅`）、独立 WebUI 面板（插件依托 llbot 宿主配置与核心指令）。

---

## 一、全量差距矩阵

### P0 核心缺失（整条链路未实现）

| 编号 | 模块 | 缺口说明 | 原仓参考 | 目标归属 |
| --- | --- | --- | --- | --- |
| P0-1 | B 站视频自动下载与多 P 续下 | 解析普通视频后自动下载首 P 发 MP4；`/下载 P{n}` 多 P 续下；360p–1080p+ 清晰度选择与失败降画质；DASH 音视频并行下载 + FFmpeg 无重编码混流（无 ffmpeg 时回退单流 MP4）；备用 CDN、时长/体积/并发(3)/目录(5GiB)配额、取消与自动/手动清理（`/下载状态`、`/清理下载`） | `src/services/videoDownloadService.js`、`src/services/bili_server_core/download/`、`src/commands/download.js` | Wave 1C + Wave 2B |
| P0-2 | 抖音 / 小红书媒体自动投递 | 预览卡片发送后异步投递抖音视频 MP4、抖音图集（≤9 张、单图 ≤10 MiB）、抖音 Live Photo（≤4 组、封面+短视频、单段 ≤30 MiB）、小红书视频 MP4（Referer/Cookie/时长/体积限制） | `src/services/externalMediaDeliveryService.js`、`src/services/link/linkTypes/douyin*.js`、`xhs*.js` | Wave 1C + Wave 2B |
| P0-3 | 订阅：UP 主专栏投稿独立追踪 | 独立轮询 UP 主专栏列表、维护 `cv` 水位并按 `article` 卡投递；过滤动态流中的专栏自动动态防重复 | `src/services/subscription/updateChecker/modules/unifiedChecks.js` | Wave 2B |
| P0-4 | 订阅：视频下载一次、多群扇出 | 视频投稿推送按入选群最高清晰度下载一次并向符合条件的多个群投递，独立记录媒体投递状态 | `src/services/videoDownloadService.js` (`downloadAndSendToGroups`) | Wave 1C + Wave 2B |

### P1 关键能力残缺或降级

| 编号 | 模块 | 缺口说明 | 原仓参考 | 目标归属 |
| --- | --- | --- | --- | --- |
| P1-1 | 动态 / Opus 互转与正文补全 | `cv` ↔ `opus` 跨类型互转；正文降级或含图片占位符时回查 Opus 详情或 Article 摘要；话题节点注入；转发 `orig` 兼容 `orig.item` 与 `origArticle` | `dynamic_service.py`、`article_service.py`、`opus_enricher.py` | Wave 1A |
| P1-2 | 动态附加卡与内嵌资源卡 | `additional.vote` 调投票 API 补全选项/票数/参与人数；`opus_link_cards`、`common`、`live_rcmd`、内嵌视频/番剧/直播/专栏/通用卡结构化提取 | `opus_additional_service.py`、`embeddedResourceResolver.js` | Wave 1A |
| P1-3 | 作者装扮字段与补查 | 补读 `decoration_card` 与 `fan.num_desc`；`enrichCardAuthor` 合并装扮卡/编号/颜色；订阅动态也补齐作者信息 | `dynamic_author_service.py` | Wave 1A |
| P1-4 | 直播间解析 | 改用 `getInfoByRoom` 获取 `watched_show`（看过人数）与规范 `room_id`（旧接口兜底）；补全主播等级/认证 | `feed_service.py`、`renderers/live.js` | Wave 1A |
| P1-5 | 用户空间解析 | 补充 `up_stat`（总播放量 `archive_view`）、粉丝勋章（`fans_medal`）、抓取并挂载最新一条动态（`latestDynamic`） | `user_service.py`、`renderers/user.js` | Wave 1A |
| P1-6 | 专栏 / 视频 / 番剧 / 扩展类型补强 | 专栏检测 `cv`→`opus` canonical 与发布时间兜底；视频区分 `interactive_video`（`is_stein_gate`）、充电标识与 `pages`；番剧补地区/风格/排期/影视状态；收藏夹子类型容错、话题与笔记兜底 | `video_service.py`、`bangumi_service.py`、`resource_service.py` | Wave 1A |
| P1-7 | 小红书去重与外站解析兼容 | 同消息小红书去重优先保留带 `xsec_token` 版本（含短链展开覆盖）；小红书补移动风控头、子域跳转、多路径状态与多视频流/时长格式兼容；抖音补 `/aweme/v1/web/aweme/detail/` 与 429/5xx 重试；区分 `douyin_live_photo` / `xhs_video`；提取外站富文本节点 | `link/index.js`、`douyinService.js`、`xiaohongshuService.js` | Wave 1B |
| P1-8 | 卡片渲染视觉对齐（Satori） | 富文本图文混排（B 站 `[emoji]` 图片、`#话题#`、`@用户`、链接图标高亮）；动态投票进度条/内嵌资源卡/`origArticle`；重点色优先粉丝色/装扮卡色；`user` 最近动态区与粉丝勋章；`article` 紧凑三行摘要（`display: block` + `lineClamp: 3`）；`bangumi` 布局与排期；`subscriptionList` 分区全量展示；左上角类型标签开关 | `src/services/imageGenerator/` | Wave 2A |
| P1-9 | 订阅归类、聚合轮询与可靠性 | 区分主动视频动态与自动投稿动态；过滤开播自动动态；修复直播状态 `2`（轮播）误触开播；按 `(kind, id)` 聚合拉取一次多群扇出；HTTP `429` 纳入风控退避；已登录单路失败不中止其他子路；队首连续失败退避/死信保护 | `src/services/subscription/updateChecker/` | Wave 2B |
| P1-10 | 凭据、失败降级与分群配置 | 公开接口失效 Cookie 剥离匿名重试；解析失败向用户发送降级文本+原链接；`/subx状态` 展示账号身份；支持分群覆盖（平台开关、冷却、夜间模式、UID、标签开关、下载策略、用户黑名单） | `src/config/groupConfig.js`、`src/commands/settings.js`、`linkPipeline.js` | Wave 1A + Wave 2B |

### P2 细节对齐

- `/取消订阅` 支持当前群已订阅 UP 主用户名匹配；`/取消订阅番剧` 支持 `md`/`ep` 输入。
- `/subx帮助` 渲染为帮助卡片图片（渲染失败回退文本）。
- 8 种扩展类型保留副标题与封面资源角标；图集 `+N` 右下角样式与多图长图角标对齐。
- `buvid3` 存在但缺 `buvid4` 时补齐 `buvid4`；夜间模式起止时间相等按全天深色处理；多条独立 Ark JSON 逐卡提取。

---

## 二、多路子代理（`codex::auto/gpt-6.2-sol`, `xhigh`）并行落地编排

为避免并行编辑冲突，采用 **Wave 0（共享契约）→ Wave 1（3 路并行）→ Wave 2（2 路并行）→ Wave 3（集成验收）** 的无冲突文件所有权划分：

### Wave 0：共享类型契约（主协调器先行）
- **改动文件**：`src/types.ts`
- **目标**：一次性向后兼容地扩展 `CardType`、`CardData`（`richText`、`titleRichText`、`vote`、`embeddedCards`、`latestDynamic`、`pages`、`isInteractive`、`isCharging`、`isArticleOrig`、`roomId`、`canonicalUrl`、`subtitle`、`sections`、`livePhotoCount`）、`CardAuthor`（`medalName`、`medalLevel`、`nameplate`、`cardFocusColor`）与 `SubscriptionEvent`（`kind`、`videoBvid`、`videoDuration`），让后续所有并行子代理在同一类型契约下独立编译测试。

### Wave 1：三路并行（数据解析 + 下载引擎）

| 子代理 | 模型 | 独占文件范围 | 核心交付 |
| --- | --- | --- | --- |
| **Worker 1A** | `codex::auto/gpt-6.2-sol` (`xhigh`) | `src/core/bilibili/client.ts`、`src/core/bilibili/opus.ts`（新建）、`test/unit/bilibili/` | P1-1 ~ P1-6、B 站 `buvid4` 补齐与公开接口失效 Cookie 匿名重试、完整单测 |
| **Worker 1B** | `codex::auto/gpt-6.2-sol` (`xhigh`) | `src/core/links.ts`、`src/core/external.ts`、`test/unit/links/`、`test/unit/external/` | P1-7、多段 Ark JSON 逐卡提取、外站富文本节点提取、完整单测 |
| **Worker 1C** | `codex::auto/gpt-6.2-sol` (`xhigh`) | `src/core/media/*`（新建：`biliDownload.ts`、`externalDelivery.ts`、`cleanup.ts`、`index.ts`）、`test/unit/media/` | P0-1 / P0-2 / P0-4 的完整下载与清理引擎（DASH+ffmpeg/单流回退、多P记录、外站视频/图集/LivePhoto、配额与并发控制）、完整单测 |

### Wave 2：两路并行（卡片渲染 + 订阅/配置/指令整合）

| 子代理 | 模型 | 独占文件范围 | 核心交付 |
| --- | --- | --- | --- |
| **Worker 2A** | `codex::auto/gpt-6.2-sol` (`xhigh`) | `src/core/renderer/*`、`test/unit/renderer/`、`test/tools/render-smoke.ts` | P1-8 + P2 视觉对齐（表情与富文本混排、投票卡、内嵌资源卡、`origArticle`、`user` 最近动态区、`article` 三行摘要、`bangumi` 布局、`subscriptionList` 分区全量、`help` 卡、装扮重点色、标签开关）、渲染冒烟通过 |
| **Worker 2B** | `codex::auto/gpt-6.2-sol` (`xhigh`) | `src/config.ts`、`src/core/subscription/*`、`src/core/bilibili/auth.ts`、`src/commands/index.ts`、`src/index.ts`、`test/unit/subscription/`、`test/unit/plugin/` | P0-3 / P0-4 / P1-9 / P1-10 + P2 指令（专栏订阅、主动视频动态区分、开播防重、按源聚合扇出、429 退避与死信保护、视频/外站媒体 `afterSend` 投递、`/下载 P{n}` `/下载状态` `/清理下载`、分群配置覆盖、失败降级发送）、完整单测与宿主集成测试 |

### Wave 3：全量集成验证与收尾（主协调器）
- 执行 `npm run typecheck`、`npm test`、`npm run test:render`、`npm run build`。
- 修复跨模块边界问题，更新 `README.md` 与文档状态。

---

## 三、验收标准

1. `npm run typecheck` 零错误；
2. `npm test` 所有既有与新增单元测试、SDK 本地宿主集成测试全部通过；
3. `npm run test:render` 全量卡片（含动态表情/投票/内嵌卡/转发文章卡、直播 `watched_show`、用户最近动态、专栏三行摘要、抖音 Live Photo、小红书视频、订阅列表、帮助卡的日间与夜间主题）渲染通过；
4. `npm run build` 成功编译输出至 `lib/`。
