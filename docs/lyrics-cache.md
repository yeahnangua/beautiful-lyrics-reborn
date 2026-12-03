# 服务端歌词缓存

歌词正文保存在 Cloudflare Workers Cache。默认入口每次执行鉴权、限流和来源屏蔽规则读取，再通过内部的 LyricsOrigin.fetch 访问缓存。只有未命中时才运行歌词查询服务。

歌词专用 D1、歌曲索引和缓存 URL 表均已退出运行链路。FEEDBACK_DB 继续负责规则、反馈、请求诊断及实际查询诊断。插件也按来源设置本地缓存有效期，Unison 的社区更正和署名使用短缓存更新。

## 请求与缓存边界

1. 插件继续 GET /lyrics/:spotifyId，携带现有 Spotify bearer 和歌词会话。
2. 默认入口先验证会话及原有 token/IP 限流，再读取该歌曲的来源屏蔽规则。
3. 未配置规则库、读取失败或超过 2 秒预算时返回 503 source_policy_unavailable 和 Retry-After: 5，不读取歌词缓存。
4. 通过 ctx.exports.LyricsOrigin.fetch 访问内部缓存；不进行公网重定向，不回调公共歌词 URL。
5. 缓存未命中时先查逐字歌词，最长 15 秒。1.25 秒仍在查询时，提前探测 Spotify 和 LRCLIB 的逐行歌词，保留逐字优先级。各逐行查询最多有 10 秒，最后回退到纯文本。QQ 音乐与网易云直连在每个阶段的主来源查完或等待 450 毫秒后启动。
6. 默认入口校验结果身份、有效期、来源及内容哈希，生成本次 RequestId / RetrievedAt，再追加一次展示署名。

内部路径：

    /lyrics-body/v{lyricsCacheVersion}/{spotifyId}/{metadataHash}/{policyHash}

metadataHash 根据固定字段顺序包含歌名、歌手、专辑、时长、ISRC、Apple Music ID、对应标题和可选的 apple 查询模式。保留歌手顺序，统一处理空值，忽略未知查询参数。policyHash 根据启用的 provider + lyricsType 组合排序去重后生成。两个指纹均使用 SHA-256。

版本 2 在 normalizeMetadata 中将有效时长四舍五入为整数秒，取整后不大于零则省略。缓存键和传给 LyricsOrigin 的查询上下文使用同一个归一化值，歌词匹配及末行结束时间据此生成。默认入口仍使用本次请求的原始时长追加署名，保留最后 100 毫秒的精确高亮时间。

不同有效用户使用相同查询上下文时共享缓存；Apple Music ID、归一化后的时长等上下文不同则区分。凭证、请求 ID、客户端版本和请求时间不进入键。ctx.props 保持为空。

内部请求从白名单重新构造，不继承外部 Cookie、会话头、Cache-Control、条件请求或转发覆盖头。Spotify token 只通过内部临时头供回源使用；中文上下文使用 UTF-8 / Base64 编码。内部请求及凭证不进入缓存或日志。

## 缓存对象与 TTL

缓存封装保存结构版本、曲目及上下文指纹、标准化歌词、来源及必要署名、内容哈希、originRunId、生成和到期时间。当前请求 ID、获取时间、查询诊断和生成的展示署名行不保存到缓存。

| 类型 | TTL | 内部 Cache-Control |
| --- | --- | --- |
| Syllable | 30 天 | public, max-age=2592000, must-revalidate |
| Line | 14 天 | public, max-age=1209600, must-revalidate |
| Static | 3 天 | public, max-age=259200, must-revalidate |
| Unison（所有类型） | 10 分钟 | public, max-age=600, must-revalidate |

Unison 的服务端和插件本地缓存均为 10 分钟。回源时使用限量 ETag 快照发送 If-None-Match；只有上游返回 304 才能复用快照，修改歌词或提交者署名后返回的新正文会替换快照。快照最多保存 32 条、2 MB、1 小时，不作为上游不可用时的过期兜底。

版本 4 加入 Better Lyrics 和 Unison，插件原始与转换后歌词缓存同步升级为版本 13，避免旧逐字结果遮住新来源。

确认无歌词的内部结果缓存 30 分钟。至少一个独立于 Spotify 的来源明确返回缺歌，且查询未出现失败、超时、取消、退避或元数据缺失时，才使用这项缓存。其他空结果和错误使用 no-store。外部空响应的 X-Lyrics-Result 区分 none 和 unconfirmed。插件将确认缺歌缓存 6 小时，暂时复用同一首歌的未确认空结果 1 分钟，避免预取和前台重复查询。用户主动重新加载时跳过本地缓存，必要时绕过内部负缓存。

外部响应始终保留 private, no-store，以及 CDN-Cache-Control / Cloudflare-CDN-Cache-Control 的 no-store。X-Lyrics-Cache 显示内部 hit / miss / bypass / unknown；未访问缓存时省略。未知或失败的缓存调用仍计入尝试，不因缺少成功响应而从命中率分母消失。

## 跨部署共享与版本

默认入口缓存关闭，只有 LyricsOrigin 开启。cross_version_cache=true，普通部署继续复用已有歌词。

src/cache-version.ts 的 lyricsCacheVersion 是唯一的缓存内容版本，同时控制路径、封装校验和统计标记。以下改动需要评估并提升该版本：

- 返回格式或署名语义发生不兼容变化。
- 选源、歌曲匹配、歌词转换、缓存键归一化发生影响结果的变化。
- TTL 或来源许可规则要求立即撤销旧内容。

界面、文档及单纯日志改动不提升该版本。不要把扩展版本号或每次构建的版本 ID 放进缓存键。

当前缓存版本为 7，启用了确认缺歌缓存，并调整了逐行探测顺序。插件原始与转换歌词沿用版本 15。

来源屏蔽仍按每次请求读到的规则快照生效。变化后的规则使用新 policyHash，命中后还会检查实际 Source.Provider + Type。正在进行的请求只写入原规则对应的键。插件本地缓存的离线例外仍保留，下次成功读到规则时重新校验。

内容校验失败的 HIT 由 LyricsOrigin.purgeEntry 按完整 cachePath 清理。用户主动刷新负缓存并找到歌词时，也清理对应的负缓存条目。默认入口的缓存空间与它不同。缓存调用总预算为 27 秒：保留现有逐字 15 秒与逐行 10 秒，再为内部传输和响应处理留 2 秒余量。缓存异常最多允许一次 no-store 恢复，沿用同一个截止时间，不重新获得整轮预算。正常的无歌词或上游错误不额外重跑。

Cloudflare 自身合并同键并发请求，不增加分布式协调存储。因此不再提供原 D1 写入时的原子质量比较保证。

## 日志、诊断与统计

在 Workers Logs 里查看歌词排查日志。`LyricsOrigin` 为每次实际回源输出一条 `lyrics-query`，包含触发回源的请求 ID、来源尝试和上游结果。默认入口为缓存命中保留 `lyrics-query` 摘要，并用 `lyrics-request` 记录合并等待者或未取得可验证回源响应的请求。

    [lyrics-query] 成都 — 赵雷 | ✅ | 命中缓存 | 来源：lrc.red | 逐字 | 18ms
    [lyrics-query] 成都 — 赵雷 | ✅ | 来源：lrc.red | 逐字 | 1320ms
    [lyrics-query] 成都 — 赵雷 | ❌ | 来源：无 | 1320ms

耗时为示例。没有采用缓存时不显示缓存提示；查询失败、查询已取消保留文字。结构化 outcome 继续使用 success / none / failed / cancelled。

用反馈里的 `RequestId` 搜索字段 `requestId`。如果找到的是缓存命中或并发合并的请求摘要，再用摘要中的 `originRunId` 查找回源日志。

新请求和回源诊断只写 Workers Logs。用户反馈仍保存原始歌词、显示歌词和请求 ID。历史 D1 诊断仍可读取，并按每日预算逐步清理。详细保留规则见 [歌词反馈与诊断后台](lyrics-feedback-and-diagnostics.md#数据库与保留期)。

统计按执行位置分开：

- server:request：每次用户请求，包含缓存状态和 workers-cache-vN 标记。
- server:origin：每次实际回源，记录进入 HTTP 传输的上游请求数。
- provider:*：统计实际运行的来源尝试，并按故障类型汇总失败。
- auth:*：按会话或歌词接口统计鉴权结果和 HTTP 状态。
- client:lyrics_load：分类记录客户端加载失败原因，并标记未确认的空结果。

/stats 的 metrics.cache 按 cacheVersion 区分旧 D1 与新 CDN 数据，metrics.origins 提供实际回源计数。流量上涨时比较每次请求对应的回源次数，不只比较总量。

## 基线与流量验收

2026-11-10 15:05 北京时间，切换前 Analytics Engine 加权统计：

| 窗口 | 命中 | 未命中 | 命中率 |
| --- | ---: | ---: | ---: |
| 近 24 小时 | 1,631 | 7,765 | 17.36% |
| 近 7 天 | 12,874 | 68,843 | 15.75% |

相同 24 小时内保留的 6,230 条 D1 诊断只覆盖部分流量，不能当作完整总体。样本包含 3,700 首歌、4,092 个元数据变体；370 首歌存在多个变体，其中 334 首时长不同、80 首 Apple Music ID 有变化，原因可能重叠。

2026-11-11 对同一份样本模拟整数秒归一化：时长仍有差异的歌曲从 334 首降到 94 首，元数据变体从 4,092 个降到 3,858 个。这只衡量样本内的分键变化，不代表生产命中率已经提高，也不将时长差异较大的记录强行合并。

按时间从空缓存回放这批记录，并假设成功结果可重新取得、不淘汰缓存：仅歌曲与规则键得到 151 次命中，加入 metadataHash 后为 110 次，差 41 次、0.66 个百分点。对应冷启动回放命中率为 2.42% 与 1.77%。这不是 CDN 实际命中率预测：记录不完整，部分元数据可能已由上游补全，源可用性和 CDN 淘汰也无法据此确定。

验收分两阶段：

1. 上线功能验收：真实 Cloudflare 必须通过首次 MISS、重复 HIT、不同凭证共享、跨部署复用、来源屏蔽、独立请求 ID 和匿名拒绝。
2. 流量验收：前 7 天标为冷启动观察；此后滚动 7 天且有效请求不少于 6,000 时，命中率目标至少 12.75%，即旧 7 天基线允许下降 3 个百分点。同时实际回源/有效请求不超过旧基线的 1.10 倍，约 0.927。

新命中率分母包括 hit、miss、bypass、unknown；鉴权和规则读取失败另外观察。实际回源计数用于识别并发合并，不能简单把全部 miss 等同于独立回源。达到流量与时间条件之前，验收状态是待观察，不能宣称稳定期通过。

低于目标时检查元数据变体、BYPASS/UNKNOWN、跨版本设置和 CDN 淘汰，不自动去掉 metadataHash，也不因为命中率低而关闭缓存或清空内容。

## 部署与回退

Wrangler 固定为 4.159.0，Workers 类型使用配套版本，兼容日期 2026-11-10。运行时入口为 src/worker.ts，业务工厂可在 Node 测试中独立使用。

1. 执行服务端测试、类型检查、wrangler deploy --dry-run；配置变化后重新生成 worker-configuration.d.ts。
2. 通过原有鉴权部署检查，执行 FEEDBACK_DB 的新增迁移。
3. 发布新 Worker，验证真实请求与缓存，不读取或回填旧歌词正文。
4. 确认新版本不再依赖旧库后，删除准确匹配的 lyrics-cache 数据库；保留反馈库。

2026-11-10 已完成生产切换及旧库删除，功能测试、短时生产检查和待观察指标见 [当次验收记录](lyrics-cache-verification-2026-11-10.md)。

LYRICS_CACHE_MODE 默认 workers-cache，改为 off 时绕过缓存，但仍执行鉴权、限流和屏蔽规则。旧库删除后用这一模式回退，不回滚到依赖旧歌词库的历史版本。

Workers Cache 没有独立缓存存储费，命中及内部缓存入口调用仍计 Worker 请求。容量、请求额度和 CPU 用量分别观察。

参考：[Workers Cache](https://developers.cloudflare.com/workers/cache/)、[配置](https://developers.cloudflare.com/workers/cache/configuration/)、[缓存键](https://developers.cloudflare.com/workers/cache/cache-keys/)、[清理作用域](https://developers.cloudflare.com/workers/cache/purge/)。
