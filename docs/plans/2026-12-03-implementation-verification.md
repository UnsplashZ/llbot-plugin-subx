# SubX 实施与验收记录

日期：2026-12-03。工作目录：`/Users/zheng/dev/Github/llbot-plugin-subx`。

用途：供开发、维护和验收人员查阅实施结果与验证边界。第一至五节保留首次验收快照；最新完成状态见[第六节](#六视觉对齐与功能收尾)。

首次验收已实现可构建的 llbot 插件、链接与平台内容解析、PNG 卡片渲染、B 站扫码与续期逻辑，以及带持久化待发队列的群订阅。依赖安装、TypeScript 构建、210 项测试和 26 张卡片实际渲染已通过；SDK 本地测试宿主的加载与生命周期、真实打包、编译入口及解压包入口的 WebP 渲染均已验证。入口冒烟复用仓库依赖，全新生产依赖安装、线上平台、真实扫码续期、生产群发与实际宿主部署不在已验证范围内。

本文依据原有 [IMPLEMENTATION_PLAN.md](../IMPLEMENTATION_PLAN.md)、当前源码和测试，以及父任务提供的实跑结果编写。文档整理阶段只读核对文件清单、测试实现、渲染 manifest 和字体大小，没有重跑安装、测试或构建。联系表的人工检查结果由父任务提供；本次打包与入口冒烟结果也依据父任务提供的新证据补记，未改动源码或测试。

## 一、核心交付及计划对应关系

| 阶段 | 实施结果 | 主要位置 | 验收范围 |
| --- | --- | --- | --- |
| M1：脚手架、链接和 HTTP | ESM TypeScript 插件，精简 Schema，消息元素提取，22 类平台链接与短链识别，安全跳转和冷却去重 | `package.json`、`src/index.ts`、`src/config.ts`、`src/message.ts`、`src/core/links.ts`、`src/core/http.ts` | 构建、链接与网络单测、本地 SDK 消息测试通过 |
| M2：B 站、认证和核心卡片 | WBI、视频/番剧/动态/专栏/直播/用户内容映射，扫码登录、独立凭据持久化和自动续期，Satori + resvg WASM 渲染 | `src/core/bilibili/`、`src/core/storage.ts`、`src/core/renderer/` | 认证与客户端 fixture 测试、真实本地渲染通过；平台线上接口与真实账号流程未验证 |
| M3：外部平台与长尾 | 抖音视频/图集/Live Photo、小红书笔记与页面状态解析；B 站收藏夹、音频、歌单、话题、合集/系列、文集、笔记和课堂卡片；WebP 实际解码转 PNG | `src/core/external.ts`、`src/core/bilibili/client.ts`、`src/core/renderer/webp.ts` | 外部客户端 fixture 测试、长尾卡片渲染和 WebP 像素验证通过 |
| M4：订阅与指令 | 7 条命令，按机器人/群/订阅对象隔离，首次基线、游标、去重、待发队列、失败重试、风控退避和卸载取消 | `src/commands/index.ts`、`src/core/subscription/`、`src/index.ts` | 本地存储、调度、指令和 SDK 宿主测试通过；生产群发未验证 |
| M5：构建、打包与交付文档 | `lib/` 构建完成，字体与资产纳入压缩包，README 和本记录完成 | `package.json`、`assets/fonts/`、`README.md`、本记录 | 构建、打包 dry-run、真实打包及解压包入口的加载与 WebP 渲染已通过；冒烟复用仓库依赖，未验证全新生产依赖安装或实际宿主部署 |

### 与原计划的具体实现差异

- 原计划的 `core/linkResolver/` 收敛为 `core/links.ts` 与 `core/http.ts`，`core/external/` 收敛为 `core/external.ts`。文件数随实际模块规模压平，链接、传输与平台映射边界仍分别保留，这是目录组织调整。
- 原计划提到“基于 `ctx.storage` 的原子持久化”。实际 SDK 接口只需提供 `ctx.storage.dir()`；原子文件更新由本插件的 `AtomicStore` 实现，不是调用 SDK 原子存储 API。
- 原计划配置说明中“扫码自动写入”以实际实现为准：扫码和自动续期写入独立凭据文件，不回写宿主配置。手动配置未变化时保留扫码凭据，显式修改手动配置后在下次加载时采用新值。
- 原计划“重启不重推”适用于已确认落盘事件。消息发送成功到确认落盘之间仍有崩溃重复窗口，投递契约为 at-least-once，不承诺 exactly-once。
- 不提供独立 WebUI；宿主读取导出的 `Config` Schema 生成配置表单。原有 `docs/IMPLEMENTATION_PLAN.md` 保留不改。

## 二、实现契约

### 链接、网络和平台解析

消息入口读取文本、链接和 QQ JSON 卡片，跳过引用消息与媒体属性中的链接。链接解析支持平台直链、短链、转义 URL、Markdown 与 QQ 卡片嵌套内容，提供 `smart`、`whitelist`、`all` 探测策略，以及域名忽略、缓存和并发限制。

`SafeHttpClient` 校验协议、端口、目标域名和 DNS 返回地址，拒绝私网及保留地址，将实际连接固定到已校验的公开 IP；每跳重新校验，跨源跳转移除敏感请求头，并限制响应体、超时与取消。B 站凭据限定在相应 B 站请求内，小红书 Cookie 限定在小红书请求内。网络单测含将校验结果送入原生 socket lookup 的路径，但在 TCP 连接前停止，不构成真实公网平台调用证据。

B 站客户端处理 WBI 签名和内容字段映射；订阅数据抓取保留无损数字 ID，处理分页、旧置顶、同秒投稿、直播状态和番剧发布状态。抖音实现接口及页面数据回退，小红书实现桌面/移动页面状态解析与 ID 匹配。这些行为的验收依据是 fixture 与 mock 响应，不能据此认定线上接口当前可用。

### 配置、权限与凭据

配置保留群白名单/黑名单、预览冷却、链接探测、平台开关、账号凭据、日夜主题和订阅设置。黑名单优先；B 站默认开启，抖音和小红书默认关闭。三个凭据字段使用 `secret` 角色声明，供宿主密码掩码显示；未进行生产 WebUI 实机验收。

7 条命令为 `/subx帮助`、`/登录B站`、`/订阅用户`、`/取消订阅`、`/订阅番剧`、`/取消订阅番剧`、`/订阅列表`。扫码登录要求宿主 `owner` 权限且只允许私聊；订阅管理要求在启用的群中进行，启用订阅与 B 站解析。`subscription.adminUsers` 留空时使用宿主 `admin` 权限；非空时只允许名单内的用户。该名单不赋予扫码登录权限。

扫码成功后以新凭据替换当前值，自动续期使用修订号防止旧请求覆盖新登录账号；新凭据先落盘，再确认旧令牌失效，待确认状态可在重启后继续。配置指纹未变化时继续使用持久化凭据，显式修改手动配置后重新采用配置值。存储文件为 `bilibili-credentials.json`。

`AtomicStore` 在 `ctx.storage.dir()` 返回目录内按文件路径串行读改写，校验 JSON 结构，创建权限为 `0600` 的临时文件，写入并同步文件后在同目录重命名。串行队列在同一进程内共享；没有跨进程锁，也没有目录 fsync，因此不把这项实现描述为跨进程协调或断电耐久性保证。相关测试实际读写临时文件，验证并发更新、文件权限以及损坏 JSON 被拒绝。

### 订阅投递

订阅键包含机器人 ID、群 ID、对象类型和对象 ID。新增订阅先建立当前基线，跳过历史内容；轮询将新事件与新游标一并写入 `subscriptions.json` 的待发队列，发送成功后才移除待发事件并记入已投递记录。失败事件留在原群队列，下轮先重试；一次轮询不会并发重入，取消订阅后旧请求不会恢复该订阅。

平台抓取失败保留旧游标；`-352`、`-412` 触发指数退避。卸载取消定时任务与进行中请求，并等待任务和持久化完成。投递使用 **at-least-once**：如果宿主发送成功后、确认落盘前进程崩溃，重启会再次尝试同一事件。现有单测覆盖正常确认后的重启去重和失败队列重试，不等于真实生产崩溃或 exactly-once 验证。

### 渲染与字体

卡片使用 Satori 排版、resvg WASM 输出 PNG，宽度固定为 1100 px。包括日间/夜间和上海时区定时切换、圆角渐变、类型角标、头像与认证信息、横向及竖向封面、多图、转发原动态、统计与二维码。卡片渲染失败时消息入口回退为文本与原始链接。

外部图片经过限额与格式检查，WebP 由 `@jsquash/webp` 的本地 WASM 解码成 PNG 后交给渲染器，支持 VP8、VP8L 与带透明度的 VP8X。坏图丢弃，其他图片及卡片正文继续渲染。字体为两个静态 TTF，包含普通与粗体中文字形，随包保留 SIL OFL 1.1：

| 文件 | 字重 | 实际字节数 |
| --- | --- | ---: |
| `assets/fonts/NotoSansSC-Regular.ttf` | 400 | 21659448 |
| `assets/fonts/NotoSansSC-Bold.ttf` | 700 | 21638588 |

来源与许可证见 [字体说明](../../assets/fonts/README.md) 和 [OFL.txt](../../assets/fonts/OFL.txt)。测试确认 TTF 包含 `glyf`、不含可变字体 `fvar` 表，且标题/正文的真实中文字形与缺字图形不同。

## 三、已执行的验证

### 环境与命令结果

实跑环境为本机 Node.js `v24.14.1`、npm `11.11.0`；锁定依赖中的 SDK 为 `1.0.1`，TypeScript 为 `5.9.3`，Vitest 为 `4.1.12`。以下执行结果由父任务提供，文档阶段核对了对应脚本及测试实现：

| 项目 | 已执行命令或检查 | 结果与边界 |
| --- | --- | --- |
| 依赖安装 | `npm install --cache .npm-cache --no-audit --no-fund` | 成功，最终输出 `up to date in 154ms` |
| 构建与类型检查 | `npm run build` | `tsc -p tsconfig.json`，exit 0；生成 `lib/`。没有将未单独执行的 `npm run typecheck` 记为实跑 |
| 测试 | `npm test` | Vitest `4.1.12`，9 个文件、210 项全部通过，耗时 11.65 秒 |
| 渲染冒烟 | `npm run test:render` | 实际生成并验证 26 张卡片 PNG，另有联系表与 manifest |
| 渲染器定向测试 | `test/unit/renderer/renderer.test.ts` | 36 项通过，包含真实字体/渲染、真实 WebP 解码与像素比较；这是 210 项中的子集，不另加总 |
| 本地 SDK 宿主 | `test/unit/integration/plugin.test.ts` | 真实 `createTestApp` 加载、7 条命令注册、权限、消息处理、去重/回退和卸载；平台客户端、认证与渲染器被 mock |
| 打包预检 | npm pack dry-run 文件清单 | 75 entries，含 `lib/`、字体、许可证、README 与包清单；真实打包及入口运行结果见下列记录 |
| 真实打包 | `npm pack --ignore-scripts --pack-destination test/output --json --cache .npm-cache` | 成功，产物为 `test/output/llbot-plugin-subx-0.1.0.tgz`，75 entries；压缩包约 23.4 MB，解包内容约 43.7 MB |
| 编译入口渲染 | 直接使用编译后的 `lib/` 入口渲染真实 WebP 封面 | 成功生成 `test/output/compiled-entry-webp.png`，1100 × 544，116814 bytes |
| 解压包入口冒烟 | 在 `test/output/package-smoke/` 解压并加载包内 `lib/index.js`，执行 WebP 解码与 Satori + resvg 渲染 | `Config`、`apply`、`inject`、`name` 加载成功；使用包内两个字体并生成 PNG，像素检查通过，0 次网络请求；复用仓库 `node_modules` |

### 编译入口与解压包冒烟产物

真实压缩包为 [`test/output/llbot-plugin-subx-0.1.0.tgz`](../../test/output/llbot-plugin-subx-0.1.0.tgz)，解压目录为 `test/output/package-smoke/`。解压包冒烟确认加载的是包内 `assets/fonts/` 的两个字体，而非源码目录中的字体，并真实解码 WebP 封面后经 Satori + resvg 输出 PNG。

| 产物 | 尺寸（px） | PNG 字节数 | 验证结果 |
| --- | --- | ---: | --- |
| [`test/output/compiled-entry-webp.png`](../../test/output/compiled-entry-webp.png) | 1100 × 544 | 116814 | 直接从编译入口渲染成功 |
| [`test/output/packed-entry-webp.png`](../../test/output/packed-entry-webp.png) | 1100 × 544 | 117518 | 解压包入口渲染成功，72684 个精确预期颜色像素，0 次网络请求 |

这些冒烟复用了仓库的 `node_modules`，尚未执行全新环境中的生产依赖安装或实际宿主部署。以上为新增的入口与打包验证证据，源码和测试未改动，原有 210 项测试及 26 个渲染 fixture 的统计保持不变。

### 测试证据索引

| 测试文件 | 主要验证内容 |
| --- | --- |
| `test/unit/network/http.test.ts` | 公网地址策略、DNS pinning、重定向与敏感头处理、流式大小限制、总时限、队列和取消 |
| `test/unit/links/resolver.test.ts` | 22 类链接的规范化、QQ/Markdown/转义、签名 query、短链、探测策略、缓存、并发和取消 |
| `test/unit/bilibili/auth.test.ts` | WBI、扫码状态、Cookie 原值、重启、配置变化、修订号竞争、轮换后确认和中止恢复 |
| `test/unit/bilibili/client.test.ts` | 核心/长尾内容映射、凭据域、分页与水位、无损 ID、直播与番剧事件、错误和风控传播 |
| `test/unit/external/client.test.ts` | 抖音 API/页面回退、图集与 Live Photo、小红书页面状态、目标 ID 与凭据范围、取消 |
| `test/unit/commands/commands.test.ts` | Schema 默认值、群范围、消息元素边界、订阅目标解析、管理员名单和登录权限声明 |
| `test/unit/subscription/subscription.test.ts` | 实际文件更新与 `0600` 权限、基线、重启去重、群隔离、待发重试、风控退避、取消订阅与停止 |
| `test/unit/renderer/renderer.test.ts` | 36 项真实渲染/解码验证、日夜时钟、字体、转发、稀疏数据、坏图回退和二维码输出 |
| `test/unit/integration/plugin.test.ts` | SDK 本地宿主集成；替换平台与渲染依赖后的加载、权限、消息与生命周期 |

客户端 fixture 测试确实执行对应客户端代码，但外部响应由测试构造；SDK 集成测试确实执行插件入口和宿主框架，但不调用真实平台 API 或真实卡片渲染。两者与独立的真实渲染测试共同提供本地证据，不能合并描述为线上端到端通过。

### 渲染产物与人工检查

实际输出清单为 [`test/output/render-manifest.json`](../../test/output/render-manifest.json)，人工检查对象为 [`test/output/contact-sheet.png`](../../test/output/contact-sheet.png)。文档阶段已确认 manifest 中 26 个文件均存在，宽度均为 1100 px，高度范围为 543–1589 px。

| 卡片类型 | 主题 | 数量 | 单张高度（px） |
| --- | --- | ---: | ---: |
| `video` | light + night | 2 | 1238 |
| `bangumi` | light + night | 2 | 1068 |
| `dynamic` | light + night | 2 | 1589 |
| `article` | light + night | 2 | 990 |
| `live` | light + night | 2 | 1187 |
| `user` | light + night | 2 | 587 |
| `douyin` | light + night | 2 | 852 |
| `xiaohongshu` | light + night | 2 | 852 |
| `subscriptionList` | light + night | 2 | 543 |
| `favorite_list`、`audio`、`audio_list`、`topic`、`channel_series`、`article_list`、`note`、`cheese_video` | 各 light | 8 | 1330 |
| 合计 | 9 类双主题 + 8 类单主题 | 26 | 543–1589 |

渲染脚本使用 `PNG.sync.read(..., { checkCRC: true })` 进行完整 PNG CRC 校验与解码，检查尺寸、像素缓冲长度、正文/插图像素、日夜底色，并逐模块对比二维码矩阵。fixture 图片使用本地 data URI，脚本确认没有额外 HTTP 请求。以上是样本内容与输出像素校验，不是线上图片下载或手机实际扫码成功的证明。

父任务已人工查看联系表，确认中文可读、日夜主题、圆角渐变、转发嵌套、竖版封面与二维码显示。WebP 定向测试另行真实解码 VP8、VP8L、VP8X：覆盖 data URI 和 mock HTTP 输入、转 PNG 后精确 RGBA（含透明度）、字节/尺寸/像素限额、坏图不影响其他图片，以及抖音/小红书 WebP 封面与等价 PNG 的最终渲染一致性。

## 四、完整文件清单

以下按任务提供的初始文件边界划分，排除 `node_modules/`、`lib/`、`.npm-cache/`、`test/output/`、`.git/` 后用 `rg --files --hidden` 收集。新增文件共 **44 项**，含本验收记录；原有 `.gitignore` 与 `docs/IMPLEMENTATION_PLAN.md` 不计入新增。README 属于本轮实现交付，本次文档整理在其已有内容上修订。

### 新增：包配置、用户文档和验收记录（6 项）

```text
README.md
package.json
package-lock.json
tsconfig.json
vitest.config.ts
docs/plans/2026-12-03-implementation-verification.md
```

### 新增：字体与授权材料（4 项）

```text
assets/fonts/NotoSansSC-Regular.ttf
assets/fonts/NotoSansSC-Bold.ttf
assets/fonts/OFL.txt
assets/fonts/README.md
```

### 新增：实现源码（23 项）

```text
src/index.ts
src/config.ts
src/types.ts
src/message.ts
src/commands/index.ts
src/core/cache.ts
src/core/http.ts
src/core/links.ts
src/core/external.ts
src/core/storage.ts
src/core/bilibili/auth.ts
src/core/bilibili/client.ts
src/core/bilibili/credentials.ts
src/core/bilibili/wbi.ts
src/core/renderer/format.ts
src/core/renderer/images.ts
src/core/renderer/index.ts
src/core/renderer/qr.ts
src/core/renderer/theme.ts
src/core/renderer/wasm.ts
src/core/renderer/webp.ts
src/core/subscription/scheduler.ts
src/core/subscription/store.ts
```

### 新增：测试与渲染工具（11 项）

```text
test/fixtures/renderer.ts
test/tools/render-smoke.ts
test/unit/bilibili/auth.test.ts
test/unit/bilibili/client.test.ts
test/unit/commands/commands.test.ts
test/unit/external/client.test.ts
test/unit/integration/plugin.test.ts
test/unit/links/resolver.test.ts
test/unit/network/http.test.ts
test/unit/renderer/renderer.test.ts
test/unit/subscription/subscription.test.ts
```

### 原有文件及生成产物

| 路径 | 状态 |
| --- | --- |
| `.gitignore` | 原有文件，本轮实现追加 `.npm-cache/` 忽略规则；本次文档整理未修改 |
| `docs/IMPLEMENTATION_PLAN.md` | 原有计划，未修改 |
| `lib/` | 构建生成的 JavaScript、声明文件与 source map；单列为产物，不计入新增源码清单 |
| `test/output/` | 26 张卡片 PNG、`contact-sheet.png`、`render-manifest.json`、`llbot-plugin-subx-0.1.0.tgz`、`package-smoke/` 解压目录、`compiled-entry-webp.png`、`packed-entry-webp.png` 及测试使用的临时目录；单列为验证产物，不计入新增源码清单 |
| `node_modules/`、`.npm-cache/` | 本地依赖与安装缓存，不计入交付源码清单 |

## 五、未验证项及交付边界

| 项目 | 当前结论 | 对使用的影响 |
| --- | --- | --- |
| 真实线上 B 站、抖音、小红书接口 | 未实测 | fixture 通过不保证当前线上响应、签名、风控与账号条件可用 |
| 真实扫码、账号续期与手机扫码二维码 | 未实测 | 状态机、持久化及二维码像素通过，不等于真实账号认证闭环 |
| 生产 llbot 安装、群发及账号权限 | 未实测、未部署 | 本地 SDK 测试不替代真实机器人、适配器、群权限与消息送达验证 |
| 最低 Node.js `22.15` | 仅在包中声明，未实跑 | 本轮通过的运行环境是 Node.js `24.14.1` |
| 全新环境中的生产依赖安装 | 未实测 | 真实压缩包及其入口冒烟已通过，但复用了仓库 `node_modules`，尚不能确认仅安装生产依赖后的独立运行结果 |
| 视觉比较范围 | 本地样本已渲染并人工检查 | 没有宣称与参考仓库逐像素一致，也没有覆盖所有线上内容长度与素材 |

本次 doc-writer 仅通过 `apply_patch` 更新 `README.md` 和本记录，保留原 44 项新增文件清单，未修改源码、测试、配置、字体或原有实施计划。未重跑测试或构建，未执行网络或 Git 操作，未部署、未 push。后续全新生产依赖安装、实际宿主部署、扫码、真实平台访问和生产投递需要独立实机验收结果，不能用本地测试替代。

## 六、视觉对齐与功能收尾

视觉对齐已提交为 `7c58aee`（`feat(renderer): align preview cards 1:1 with bili-qq-bot visual design`）；功能收尾已实现在当前工作区，依据为 `git diff HEAD`。本节更新当前命令数、测试数、渲染数和打包文件数，前文数字仅属于首次验收快照。

### 已完成内容

| 项目 | 当前实现与范围 |
| --- | --- |
| 1:1 视觉对齐 | `layout.ts`、`icons.ts` 与主题实现外置 SVG 类型角标、默认 96 px 作者头像、挂件、认证角标和装扮卡；图文单图保留自然比例并限制最大高度，统计栏使用 Material SVG，无额外 SubX 水印或二维码页脚。用户说明见 [README 卡片渲染](../../README.md#卡片渲染)。 |
| `buvid3` / `buvid4` 自动指纹 | `BiliClient` 在 Cookie 缺少 `buvid3` 时请求 `/x/frontend/finger/spi`，追加两个指纹供 API 与 WBI 请求使用。并发请求复用同一任务，成功缓存 6 小时，失败缓存 1 分钟并保留原 Cookie；已有 `buvid3` 时不替换。 |
| 资料与开播回退 | 用户资料接口返回 `-352`、`-412` 或 `-403` 时回退到 `/x/web-interface/card`；回退资料缺少 `live_room` 时再查 `/room/v1/Room/getRoomInfoOld`，补全匿名访问下的用户卡片与开播检测路径。 |
| `userFeed` 部分失败处理 | 匿名请求中，投稿、动态、直播子流遇到 `-352` / `-412` 时仅保留失败子流的原游标，其他成功子流继续推进；三路均失败则抛错。投稿流不可用时保留动态中的投稿通知，以 `video:*` 事件键与恢复后的投稿流去重；登录态或其他错误仍上抛。 |
| 平台图片 `Referer` | `ImageLoader` 按域名及其子域名匹配，为 B 站、抖音和小红书图片附带相应站点的 `Referer`；无关或仿冒域名不添加。 |
| 状态命令 | 新增 `/subx状态`，别名 `/subx_status`，共 8 条命令。通过当前 `/x/web-interface/nav` 响应判断登录状态，并显示启用平台、本群订阅数和轮询设置；查询失败显示“暂时无法确认”。私聊可用，禁用群不响应，不输出凭据。 |
| URL 取消订阅 | `/取消订阅` 接受数字 UID 或空间 URL；`/取消订阅番剧` 接受数字 season ID、`ss` 前缀或 season URL。取消操作无需抓取用户资料或卡片；`md` / `ep` 目标解析仍属于新增订阅能力。状态和取消命令均跳过普通链接预览。 |
| 插件清单清理 | `llbot.icon` 为 `sparkles`，`llbot.details` 为 `README.md`；`llbot.service.required` 与入口 `inject` 均为 `bots`、`commands`、`http`、`timer`，移除未使用的可选 `ffmpeg` / `ai` 服务声明。 |
| 运行诊断 | 入口记录启用平台和轮询设置；解析失败日志保留错误码与上下文，脱敏凭据并去除 URL 查询参数。 |

### 最终本地验证

测试总数按本次任务提供的最终实跑结果记录；只读核对的 Vitest `4.1.12` 缓存中，9 个测试文件均为 `failed: false`。本次文档更新未重跑测试、构建或打包。

| 项目 | 最终结果 | 证据与边界 |
| --- | --- | --- |
| 单元、fixture 与 SDK 本地宿主测试 | **9 个文件，290/290 项通过** | 覆盖指纹缓存、匿名回退、部分子流失败、恢复后去重、图片请求头、命令权限与脱敏。`createTestApp` 验证 8 条命令及别名，但平台、认证与渲染器被 mock，不属于真实容器验收。 |
| 渲染冒烟 | **48/48 张通过** | `test/output/render-manifest.json` 记录 24 组样例 × 日间/夜间；逐张只读解码并复核 PNG CRC、字节数与尺寸，均宽 1100 px，高 400–2027 px。素材来自本地 fixture，不构成线上素材或跨渲染器逐像素一致证明。 |
| `npm pack` | **`llbot-plugin-subx-0.1.0.tgz`，23.4 MB，81 个文件** | 现有 `test/output/llbot-plugin-subx-0.1.0.tgz` 为 23,366,691 bytes，含新增布局和图标模块；包内清单及本次功能收尾涉及的编译模块与本地 `lib/` 一致。压缩包保留打包时的 README，本次文档更新后未重打包。 |

渲染产物见 [manifest](../../test/output/render-manifest.json) 和[联系表](../../test/output/contact-sheet.png)，压缩包见 [llbot-plugin-subx-0.1.0.tgz](../../test/output/llbot-plugin-subx-0.1.0.tgz)。

### 待确认事项

- **真实 `llbot` 容器实机验证**：尚无可确认的本轮结果；安装、加载、真实适配器权限及群消息送达仍待验收。
- **真实平台与账号流程**：B 站、抖音、小红书线上请求，真实扫码、续期与线上图片获取仍待验收；本地 fixture 和 48 张渲染结果不能替代这些证据。
- **独立运行环境**：全新生产依赖安装与最低 Node.js `22.15` 未实测；既有入口冒烟复用仓库依赖。

相关文档：[返回 README](../../README.md)、[原实施计划](../IMPLEMENTATION_PLAN.md)、[字体说明](../../assets/fonts/README.md)。本次仅修改 README 与本记录，未修改代码、配置或测试，未执行 Git 写操作，也未访问 `bili-qq-bot` 仓库。
