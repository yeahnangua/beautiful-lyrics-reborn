# 歌词反馈与诊断后台

## 目标与完成范围

用户可在普通歌词页或全屏歌词页点击旗帜按钮，选择问题类型，选填说明和邮箱。弹窗打开时捕获歌曲、来源、播放位置、歌词偏移、扩展版本、缓存标志及原始和显示歌词快照。维护者可在同域 /admin 查询反馈、撤销自动屏蔽、记录内部备注并导出 JSON。

一次有效的歌词错误、时间不同步或版本错配反馈即可全局屏蔽这首歌的当前来源和歌词类型。提交者的播放器立即尝试换源。其他用户在下次加载歌曲时应用规则。显示问题、其他类型及缺少有效凭证的反馈仅保存记录。

## 来源与指纹

保持现有歌词 JSON 顶层结构，新增可选字段，兼容旧客户端：

```json
{
  "Type": "Syllable",
  "Source": {
    "Provider": "netease",
    "Transport": "direct",
    "TrackId": "12345",
    "MatchedTitle": "实际匹配标题"
  },
  "RequestId": "11111111-1111-1111-1111-111111111111",
  "RetrievedAt": "2026-09-30T08:00:00.000Z",
  "LyricsHash": "64 位十六进制 SHA-256",
  "Content": []
}
```

- `Provider`：`qqmusic`、`kugou`、`netease`、`spicylyrics`、`applemusic`、`lrc.red`、`spotify`、`deezer`、`youtube`、`genius`、`lrclib`。反馈校验接受 `lrc.red` 中的点号。
- `Transport`：Apple Music 使用 `lyrically`，插件先在本地取得歌曲 ID，再由 Worker 请求 Paxsenix 的 Apple Music 歌词接口；其他现用来源为 `direct`。其他 Lyrically 代理路径仍停用，历史缓存、反馈和统计记录继续兼容。
- `TrackId` 是上游歌曲 ID、hash、视频 ID 或 Genius 歌词页面路径；酷狗直连提供 `LyricsId`。没有可用字段时省略，绝不以一次新请求补猜旧歌词来源。
- `MatchedTitle` 是上游实际匹配标题，能获取时保留。
- `RequestId` 标识本次服务端请求；即使采用 CDN 缓存，每次网络响应也生成独立 ID。插件纯本地复用保留取得该份歌词时的 ID。
- `RetrievedAt` 为本次服务端请求开始时间，使用 UTC ISO 8601；纯本地复用保持原值。
- `LyricsHash` 覆盖歌词内容和时间轴，计算时排除来源、请求元数据、反馈凭证和兜底标志。
- 服务端在读取共享缓存后为每次响应单独签发 `ReportToken`，绑定歌曲、平台、歌词类型、指纹、请求 ID、获取时间及匿名额度标识，有效期 30 天。插件通过反馈顶层字段 `reportToken` 提交凭证。共享缓存、诊断和反馈快照均排除该字段。
- `ReportFallback: true` 表示本次返回了自动屏蔽的兜底歌词。播放器仍会尝试从补充查询中获取可用替代来源。

选源遵循逐字竞速、现场版优选、逐行回退与纯文本回退逻辑。所有逐字来源并发请求，共享包含元数据查询在内的 15 秒预算；取得可用的非现场版逐字结果后立即返回。逐字来源均未命中或超时后进入最多 10 秒的逐行阶段，纯文本只在逐行阶段也未取得同步歌词后使用。日志记录来源实际请求耗时，不包含现场版优选的等待时间。

插件原始与转换缓存版本同步提升到 12，避免复用旧选源策略的结果；转换用 `structuredClone` 保留来源元数据。本地缓存期限仍为普通歌词 2 天、逐字歌词 30 天；它与服务端 CDN 的 TTL 分别管理。复用转换缓存前校验 `RequestId` 和 `LyricsHash`，不同结果重新转换。当前原始快照保存在 `SongProviderLyrics`；`SongLyricsFromCache` 仅标识原始歌词来自本地缓存。

## 请求诊断

每次通过鉴权和路由检查的歌词请求生成唯一 ID。Workers Logs 可用该 ID 查找歌词结果，日志包含歌曲、耗时和最终来源。结果为 `success`、`none`、`failed` 或 `cancelled`。服务端未处理的查询异常返回 502，规则不可用返回 503；无歌词仍维持空 200 响应。

每个来源尝试包含：来源名称、`metadata` / `syllable` / `line` / `static` 阶段、开始时间、耗时、结果、可用歌词类型、匹配来源信息、成功与未取得歌词的匹配条目列表（`matches`）、重试次数和上游 HTTP 事件。来源结果区分 `success`、`none`、`failed`、`timeout`、`cancelled`。竞速胜出后，未完成来源会取消并记录；逐字和逐行阶段仍共享原有预算。

上游事件只保存域名与路径、HTTP 状态、耗时和结果；不保存请求/响应头、查询参数或响应体。访问令牌、Cookie、酷狗 accesskey、带凭据的完整 URL 不进入诊断存储。任意异常消息不直接保存，使用固定的错误描述。

Analytics Engine 分别记录用户请求、实际回源和来源尝试；缓存命中只增加请求及命中计数。`LyricsOrigin` 把实际回源的查询详情连同触发它的请求 ID 写到 Workers Logs。缓存命中、并发合并的等待者和未取得可验证回源响应的请求由默认入口记录摘要。找到歌词显示 `✅`，无歌词显示 `❌`，仅实际采用 CDN 缓存时追加“命中缓存”。失败和取消保留原文字。维护者可以先按 `requestId` 搜索，再按 `originRunId` 找到来源尝试。

D1 里的 `lyric_requests`、`provider_attempts` 和 `lyric_origin_runs` 只提供历史诊断。历史查询按请求 ID 读取，时间分页和过期清理使用时间索引。内嵌尝试、分表尝试，以及 gzip + Base64 和明文回源记录都可读取。

用户上报时，D1 保存原始歌词和显示歌词快照。有可关联的历史诊断时，反馈也保存诊断副本，原记录清理后仍可查看。新反馈可用保存的请求 ID 到 Workers Logs 查近期诊断。

## 公开反馈接口

`POST /reports`，`Content-Type: application/json`，允许公开跨域请求。

```json
{
  "submissionId": "客户端为一次弹窗生成的 UUID",
  "track": { "id": "SpotifyID", "name": "歌曲", "artists": ["歌手"] },
  "category": "other",
  "description": "可选说明",
  "email": "",
  "source": { "Provider": "spotify", "Transport": "direct", "TrackId": "SpotifyID" },
  "requestId": "原始歌词请求 UUID，可省略",
  "retrievedAt": "可省略",
  "lyricsHash": "可省略",
  "playbackPosition": 10,
  "lyricsOffset": 0.2,
  "extensionVersion": "5.2.2",
  "fromCache": true,
  "original": { "Type": "Static", "Lines": [{ "Text": "歌词" }] },
  "displayed": { "Type": "Static", "Lines": [{ "Text": "歌词" }] }
}
```

- 问题类型：`lyrics`（歌词错误）、`timing`（时间不同步）、`version`（版本错配）、`display`（显示问题）、`other`（其他，默认值）。
- 邮箱最多 254 字符，非空时校验格式；说明最多 2,000 字符。
- 限制流式请求体为 1 MiB；类型错误返回 400，非 JSON 返回 415，超限返回 413。
- 每 IP 每分钟最多 5 次新提交，D1 原子计数，超限返回 429 和 `Retry-After: 60`；数据库内只保存 IP 的 SHA-256 限流键。计数达到 5 后，拒绝请求不再递增计数，避免持续重复写入；后台登录使用相同策略。
- `submissionId` 唯一约束与事务保证重试、并发提交幂等。重复已持久化提交返回同一反馈 ID，不重复占用限流次数。
- 新反馈返回 201，已保存的提交返回 200。响应包含 `id` 和 `action`。处理结果包括 `blocked`、`already_blocked`、`recorded`、`limited`、`protected` 和 `revoked`。重试时已撤销的规则返回 `revoked`。
- 普通反馈另有全站每分钟 60 次、每个 UTC 日 500 条的限制。当天容量用尽时返回 429、`daily_limit` 和距下个 UTC 日的重试秒数。
- 原始和显示快照仅接收歌词字段，未知附加对象不会进入快照；歌词文字和空白按原样保存。
- 旧服务端/未知来源反馈允许缺省元数据，后台显示 `unknown` 和日志可用状态。

弹窗同步捕获歌曲和快照，因此用户输入期间切歌不会改变上报对象。提交中禁用按钮，超时或失败保留输入及提交 ID，可重试。关闭弹窗或销毁视图会取消客户端等待、清理 DOM 和监听；已到达服务端的事务可正常完成。无歌词或本地/DJ 歌曲隐藏入口，加载期间禁用。

## 管理后台

入口：`https://lyrics.txw.qzz.io/admin`。

接口：

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/admin/api/login` | POST | `{ "password": "管理密码" }` |
| `/admin/api/logout` | POST | 撤销当前会话并清 Cookie |
| `/admin/api/reports` | GET | 反馈列表 |
| `/admin/api/reports/:id` | GET | 反馈、两份快照、诊断副本及历史 |
| `/admin/api/reports/:id` | PATCH | `{ "status": "resolved", "note": "内部备注" }` |
| `/admin/api/reports/:id/undo` | POST | 传入列表返回的 `autoBlockId` 作为 `blockId`，撤销这一次自动屏蔽。规则已变更时返回 409 |
| `/admin/api/requests` | GET | 历史请求列表 |
| `/admin/api/requests/:id` | GET | 历史请求及可用的回源诊断 |
| `/admin/api/source-blocks` | GET | 来源屏蔽规则列表 |
| `/admin/api/source-blocks/:id` | GET | 规则及操作历史 |
| `/admin/api/source-blocks` | PUT | 幂等添加、修改或停用规则 |

列表每页 50 条，按时间和 UUID 倒序，通过响应 `nextCursor` 作为下次查询的 `cursor` 参数。查询参数：`q`（歌曲/歌手子串）、`spotifyId`、`requestId`、`source`、`from`、`to`；反馈另支持 `category`、`status`；请求日志另支持 `outcome`。时间过滤为可解析的 ISO 时间，界面将本地时间转换成 UTC。

反馈状态为 `pending`、`in_progress`、`resolved`、`ignored`。每次状态/备注保存都产生操作时间、状态和本次备注的历史记录。JSON 导出包含详情、快照及历史。“本次获取记录”和“生成歌词时的查询记录”分别显示请求与回源诊断，后者缺失时显示不可用。界面以 `textContent` 显示用户输入和快照，不执行其中 HTML。

使用独立管理密码和 HMAC-SHA-256 签名会话。会话有效期 12 小时，Cookie 为 `__Host-lyrics_admin`，带 `HttpOnly`、`Secure`、`SameSite=Strict`、`Path=/`。D1 存储有效会话 ID，退出时撤销；修改会话密钥使已有签名失效。密码比较经过固定长度 SHA-256 摘要后逐字节比较。

全部后台数据接口鉴权。登录每 IP 每分钟最多 5 次；所有非 GET 操作要求 `Origin` 与 Worker 同源。后台无通配 CORS，详情及 API 禁止缓存；页面 CSP 限制跨域连接、嵌入和对象。后台只显示登录表单时不暴露反馈数据。生产登录应使用 HTTPS。

## 按歌曲、来源和歌词类型屏蔽

规则唯一匹配 **Spotify ID + 来源平台 + 歌词类型**，覆盖该平台的直连及代理。例如 `1rutoX4kIkjtKW8OqBNYFP / qqmusic / Syllable` 只屏蔽这首歌的 QQ 逐字歌词，不影响其他歌曲、平台或 QQ 的逐行歌词。
自动屏蔽按滚动时间窗口计数。只有新生效的自动规则占用额度。超过额度时，在普通反馈容量内继续保留记录。

| 范围 | 每小时 | 每 24 小时 |
| --- | ---: | ---: |
| 同一 Spotify 访问凭证 | 5 | — |
| 同一 IPv4 地址或 IPv6 /64 网段 | 10 | 20 |
| 同一首歌 | — | 2 |
| 全站 | — | 200 |

后台默认合并歌曲、来源、类型、指纹和问题类别相同的已验证反馈，可在详情查看关联记录。列表和详情都可撤销自动屏蔽。撤销后恢复该来源，并对同一首歌、来源、类型和指纹保护 30 天。管理员在来源编辑页停用自动规则也会触发保护。启用的手动屏蔽始终优先。

自动规则生效 30 天后，后续请求绕过共享缓存复查。再次取得对应来源和歌词类型时，指纹变化即自动恢复，指纹相同则续期 30 天。暂时取不到该来源时，继续等待下次复查。

反馈详情的“屏蔽此来源的此类歌词”根据反馈 Spotify ID、`Source.Provider` 和原始快照 `Type` 打开预填表单，展示范围、原因及现有操作历史。来源未知时禁用快捷操作。保存规则与反馈状态相互独立；需要标记处理结果时仍单独保存反馈状态。

后台“来源屏蔽”页可手动添加规则，按 Spotify ID、来源、歌词类型及状态筛选，查看历史、修改原因或选择“恢复来源”。默认显示屏蔽中的规则，选择“已恢复”或“全部”可查看停用规则。

`PUT /admin/api/source-blocks` 请求示例：

```json
{
  "spotifyId": "1rutoX4kIkjtKW8OqBNYFP",
  "provider": "qqmusic",
  "lyricsType": "Syllable",
  "enabled": true,
  "reason": "已确认逐字时间轴不同步"
}
```

- 类型仅接受 `Syllable`、`Line`、`Static`；平台接受服务端 `sourceProviders` 中的来源，包括 `lrc.red`；Spotify ID 沿用现有非空字母数字、最多 100 字符校验。原因最多 2,000 字符，可以留空。
- 可附带 `reportId`，服务端校验反馈歌曲、平台及原始歌词类型与规则一致；不存在返回 404，不一致返回 400。省略时保留现有关联，反馈清理后仍能修改规则。
- 返回 200 与规则详情，包含 `id`、匹配条件、`enabled`、原因、关联反馈、创建／更新时间和 `history`。相同 PUT 重试或并发不会新增重复规则、重复历史或刷新更新时间；实际更改与历史写入处于同一 D1 事务。
- `enabled: false` 恢复来源；规则及历史保留。规则不随反馈过期删除。仅持有反馈 UUID 不授予管理权限。
- 列表每页 50 条，按创建时间及 UUID 倒序，支持 `spotifyId`、`source`、`lyricsType`、`enabled=true/false` 和返回的 `nextCursor`。

每次新歌词请求在选源前按歌曲读取规则。手动屏蔽长期生效，严格过滤匹配结果。自动屏蔽的结果只在其他逐字、逐行和纯文本来源均不可用时兜底。

请求诊断包含 `sourceBlocks` 和 `sourcePolicyStatus`。来源尝试的 `blockAction` 区分跳过请求和过滤结果。使用兜底歌词时，对应来源尝试会标记为 `selected`。

公开只读 `GET /lyrics-policy/:spotifyId` 返回：

```json
{ "blocks": [{ "provider": "qqmusic", "lyricsType": "Syllable" }] }
```

接口允许跨域，无需 Spotify token，禁止缓存，只公开启用的匹配条件，不公开原因、关联反馈或操作历史。数据库未配置或读取失败返回 503。服务端新歌词请求同样先读取规则；缺失、失败或超过 2 秒预算时返回 `503 source_policy_unavailable` 和 `Retry-After: 5`，本次不访问缓存或上游。

扩展立即显示有效本地缓存，并后台查询规则；同歌曲共享查询，包含读取响应体在内最多等 2 秒，切歌取消当前等待。命中规则时只删除该歌曲的原始及转换缓存，然后重新获取歌词；缺少来源且存在规则也重新获取。规则超时、网络失败、旧服务端返回 404 或响应无效时仍允许本地复用，下次成功读取规则再校验。此离线例外只适用于插件已有缓存，服务端不会按空规则放行。新歌词直接由 Worker 过滤，不重复查询规则。本地期限保持逐字 30 天、其他 2 天，偏移量设置不受影响。

自动规则额外返回 `kind: "auto"`。插件复用本地缓存时在后台检查规则，命中后清理该曲目缓存并换源。自动换源期间保留原歌词，切歌后的迟到响应会被丢弃。撤销后已缓存的替代歌词按原有期限过期。

## 数据库与保留期

按顺序应用 `Server/migrations/0001_feedback.sql` 至 `0007_automatic_feedback.sql`。独立服务在启动时自动执行缺失的 SQLite 迁移。使用 D1 时先应用迁移再发布 Worker。现有屏蔽规则按手动规则保留。

- `lyric_requests`：历史请求诊断与检索字段，较新的历史记录通过 `originRunId` 关联实际查询。
- `lyric_origin_runs`：历史回源诊断，支持压缩和明文格式。
- `provider_attempts`：早期分表保存的来源尝试。
- `diagnostic_daily_budget`：记录每个 UTC 日已完成的清理批数和反馈条数。
- `lyric_reports`：反馈元数据、诊断副本、当前状态。
- `report_snapshots`：两份歌词快照，随反馈级联删除。
- `report_history`：状态和备注历史，随反馈级联删除。
- `rate_limits`：短期原子限流记录。
- `admin_sessions`：可撤销会话 ID 与到期时间。
- `source_blocks`：按歌曲、平台和歌词类型唯一的规则，包含停用记录和原因。
- `source_block_history`：规则实际变更历史、指纹及管理员恢复保护期限。
- `auto_block_events` 保存实际生效的自动屏蔽事件及匿名限流键，每次清理移除超过 24 小时的事件。

每日 UTC 19:15（北京时间次日 03:15）清理 14 天前的历史请求及回源记录、365 天前的反馈、失效会话和旧限流计数。每个 UTC 日最多 3 批，重试和并发执行共享这一上限。每批最多删除 1,000 条旧来源尝试、1,000 条已无分表尝试的过期请求、1,000 条过期回源诊断、100 条反馈及其关联证据、1,000 条限流记录和 100 条会话。清理从最早的历史诊断开始，分表尝试清完后才删除其请求。每批独立提交，异常时保留已完成的进度。剩余记录在以后批次继续清理。

## 本地验证

```sh
cd Server
npm ci
npm test
npm run typecheck
npx wrangler d1 migrations apply FEEDBACK_DB --local
npx wrangler dev --local --port 8787 \
  --var ADMIN_PASSWORD:local-feedback-test \
  --var ADMIN_SESSION_SECRET:local-only-session-signing-key-for-feedback-tests
```

`wrangler.toml` 的全零 D1 UUID 仅用于本地开发和 dry-run。通过 `http://localhost:8787/admin` 登录测试。生产 Secret 不应写在 CLI 参数或提交到 Git；本地私有配置可以放在已忽略的 `Server/.dev.vars`。需要手动测试清理时按 Wrangler 启动提示访问 `http://localhost:8787/cdn-cgi/handler/scheduled`。

```sh
cd Extension
deno check Source/main.ts Spices/Build/Bundle.ts
node --test Tests/*.test.mjs
deno task release
cd ../Server
npx wrangler deploy --dry-run
```

集成测试用 Miniflare 的本地 D1 执行全部迁移及事务，覆盖反馈快照、输入约束、并发幂等、限流、分页、处理历史、鉴权和存储失败。歌词命中和回源均验证零诊断写入，Workers Logs 可按请求 ID 关联并发合并的回源。清理测试覆盖同日并发、次日续跑、批次异常后重试及历史快照保留。`EXPLAIN QUERY PLAN` 验证历史请求详情和时间分页使用索引。

屏蔽测试覆盖跨路径一致性、回退、元数据保留、规则故障返回 503、规则并发幂等和清理后规则保留。历史诊断测试覆盖 gzip 中文、明文和分表旧记录，以及归档后保留反馈证据。

浏览器本地验证使用实际弹窗模块、模拟播放器状态和本地 Worker：桌面与 390px 窄屏下验证输入、失败重试、成功回执、切歌对象固定，后台验证登录、筛选、详情、状态备注、快照文本显示和退出。模拟播放器验证不能替代生产 Spotify 环境的最终安装验收。

## 上线顺序

1. 沿用已有 `beautiful-lyrics-feedback`；仅首次安装时创建并保存 UUID。
2. 在 `wrangler.toml` 填入真实 UUID，或配置 CI secret `FEEDBACK_DATABASE_ID`。数据库 ID 不是密码；不要填零 UUID 到生产。
3. 用 `npx wrangler secret put ADMIN_PASSWORD` 设置独立管理密码，用 `npx wrangler secret put ADMIN_SESSION_SECRET` 设置至少 32 字符的随机签名密钥（可用 `openssl rand -hex 32` 生成）。
4. 执行 `node Tasks/Deploy.mjs`。脚本校验 UUID，在同目录生成临时配置，先执行远程 D1 迁移再部署 Worker；迁移失败即停止发布，最后删除临时文件。
5. 验证新 Worker 的 `/admin` 登录、反馈查询、来源元数据、请求与实际查询诊断；验证 `/lyrics-policy/:spotifyId` 只返回启用条件。旧扩展仍兼容新 Worker。未配置反馈 D1 时，新歌词请求和反馈接口返回 503；插件已有本地歌词仍可按离线例外复用。
6. 发布新扩展。现有 GitHub Actions 已将迁移接入发布步骤，使用 `FEEDBACK_DATABASE_ID`、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`；令牌需具备 Worker 发布和 D1 管理权限。D1 迁移与 Worker 配置应先准备完成，再更新扩展发布指针。若要求严格分开发行，可先单独部署 Worker，再运行扩展发布流水线。
7. 安装后测试普通和全屏入口，填写过程中切歌、未填写邮箱、缓存读取上报，后台确认歌曲/指纹/来源/关联日志一致。
8. 验证“已缓存该平台逐字歌词 → 后台屏蔽 → 下一次加载该歌曲改用允许的来源”的完整链路；恢复规则后现有缓存保留到期。不要求老扩展主动失效缓存。

`main` 上的扩展、共享代码、服务端或发布工作流改动会触发现有发布流水线。普通部署通过 `cross_version_cache=true` 保留 CDN 内容；影响歌词结果的改动由 `lyricsCacheVersion` 手动隔离。具体上线结果见当次缓存验收记录。

## 回滚

歌词专用 D1 删除后，优先将当前 Worker 的 `LYRICS_CACHE_MODE` 改为 `off`，使用无缓存回源恢复服务。鉴权、限流和规则读取继续执行。不要回滚到仍依赖旧歌词数据库的历史部署。

保留全部反馈迁移和数据，不通过删除反馈 D1 或反向清空表回退。维护版本应保留新旧诊断读取、压缩封装解码和屏蔽规则检查能力。若要撤销管理登录，轮换 `ADMIN_SESSION_SECRET`。缓存内容版本升级不会修改插件的歌词偏移量或其他用户设置。

屏蔽规则恢复通过后台停用对应规则，保留操作历史。扩展需要回退时使用上一份 `latest.json` 及其不可变构建文件，并保留当前服务端接口和鉴权兼容性。不可变 `.mjs` 发布包通过 `.gitattributes` 禁止换行转换，保持跨平台检出后的字节与发布哈希一致。

参考：[Cloudflare D1 Worker API（事务批量操作）](https://developers.cloudflare.com/d1/worker-api/d1-database/)、[D1 本地开发](https://developers.cloudflare.com/d1/best-practices/local-development/)。
