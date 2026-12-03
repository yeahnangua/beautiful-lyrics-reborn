# macOS 实机验收：Claude 报告修复候选版

日期：2026-12-03。基于本地 `main` 的 `cf7d879757b66a89e36c7be880403dd6fa12d4b7` 及上一轮审阅修复。本记录描述提交前完成的实机验收；测试期间没有部署 Worker。

## 环境与安装

- 通过 `ssh -p 6868 txw@127.0.0.1` 连接 Mac mini，macOS 27.3，Apple Silicon，Spicetify 2.46.7。
- 开始测试时 Spotify 为 1.3.10.2586。安装后重启触发 Spotify 自带更新，升至 1.3.11.2657，并覆盖了 Spicetify 注入。执行 `spicetify backup apply` 后恢复，再次验证全部 17 种模式。
- 使用原 `/Applications/Spotify.app`。通过仅绑定回环地址的 9222 调试端口和 SSH 转发操作真实 Spotify 渲染进程。
- SSH 最初被 macOS App 管理权限拦截，用户调整权限后重新连接，`spicetify apply` 成功。没有修改 TCC 数据库、关闭 SIP 或绕过系统权限。
- 最终安装 `beautiful-lyrics-reborn-acceptance.mjs`，为自带全部 Folia 资源的离线候选包。应用目录文件和重启后实际执行的脚本 SHA-256 均为 `f053ea5bbfe1a9f59a1944439acbddfc81b6b025a13747babb5362624f50a1db`。
- Marketplace 原 Beautiful Lyrics 条目已停用，以免重复加载；adblock 条目保留。旧配置及旧候选文件备份在 Mac 的 `/Users/txw/blr-acceptance-20261203/`，Marketplace 清单备份在下述证据目录。
- 这是本地验收安装，不会自动跟随线上扩展更新；正式发布后需要切回 Marketplace 加载器。

## 实机结果

| 项目 | 观察结果 |
| --- | --- |
| 模式挂载 | Classic、Cadenza、Partita、Cappella、Tilt、Claddagh、Monet、Diorama、Pendolo、Sonnet、Tempera、Lumiere、Still、Nebbia、Hanabi、Machi、Metaphor 均成功挂载，没有渲染错误降级。最终安装在 Spotify 1.3.11 再跑一遍，全部通过，每个模式只有一个播放键。 |
| 歌词与播放 | 真实《信仰》歌词请求返回 200；重复打开歌词页和全屏新增请求为 0。实际播放、暂停、切歌和键盘进度调整正常。Classic / Partita 暂停在 80 秒时分别有 6 个可见词。 |
| 全屏与焦点 | 原生全屏成功进入；Escape 先关闭设置面板，再退出视图；关闭后 Spotify 主界面恢复。修复后播放中聚焦音量条，移出鼠标仍保持展开和焦点。 |
| 中文界面 | 反馈表单、无歌词状态及重试按钮显示中文；Monet 封面位置按钮不再显示原始翻译键。反馈只打开和取消，没有发送报告。 |
| Cappella 资源 | 在线候选首次进入 Cappella 才请求约 902 KB 的 WebP JSON 资源包；此前进入其他模式没有请求。重复进入不再下载。选择内置头像后显示 9 个头像，实际使用的两张 256×256 图片均解码成功。 |
| 全屏在线加载 | 首页及歌词页不下载 Folia 运行时；首次全屏请求运行时，正常主源响应期间没有启动备用全屏镜像。后续进入复用内存或 Cache API。 |
| 减少动效 | 在运行时首次加载前设定 `prefers-reduced-motion: reduce`，播放胶囊宽度直接从 580 到 780，展开区 CSS transition 为 0 秒。此项验证偏好开关，不表示所有视觉模式停止动画。 |
| 小窗口 | 850×650 渲染视口中播放胶囊位于 x=35、y=491，大小 780×135，未超出视口。使用 CDP 调整渲染视口，不等同于手工拖动 macOS 窗框。 |
| 反复开关 | Classic / Machi 交替开关 5 次，每次关闭后 Folia 宿主数为 0，播放栏入口保持一份，Spotify 主界面恢复。没有据此宣称长期内存零增长。 |

在线候选资源由测试进程响应其原有资源 URL，字节为当前构建输出，校验及导入仍由真实扩展执行。因此它验证加载时机、实际宿主执行与资源解码，不代表这些尚未发布的文件已经能从生产 CDN 下载。最终持久安装使用离线包，并在没有候选资源拦截的情况下核对执行哈希。

## 请求异常与预取

这些场景在真实 Spotify 和真实播放队列中执行，但为稳定复现，替换了指定歌曲的歌词响应和 iTunes 搜索响应。它们验证客户端行为，不是生产上游故障采样。

- 下一首《外面的世界 - 现场版》预取先请求一次，再带新取得的 ISRC 补充一次，两次 URL 不同。确认无歌词后切歌、打开歌词页和全屏，总请求仍为 2，没有再次查询；负缓存有效期约 360 分钟。
- 手动重试带 `refresh=1`。首个响应为 503、`Retry-After: 1`，约 1.03 秒后重试一次，再恢复真实缓存中取得的逐行歌词。
- 429 只请求一次，不产生无歌词缓存，页面提供重试入口；全屏点击重试后带 `refresh=1`，恢复歌词。
- 已删除上述测试写入的无歌词缓存并恢复原歌曲缓存。候选在线构建缓存和未发布版本指针已清理，正式缓存目录未整体清空。

## 本轮补修

1. `Extension/Folia/src/Controls.tsx`：将鼠标悬停与键盘焦点分开记录。原实现用同一状态，鼠标移出后会将键盘操作区设为 inert，使音量条丢失焦点。
2. `Extension/Folia/src/i18n.ts`：补齐 Monet 封面位置调整的两个中英文提示。
3. `Extension/Source/LyricViews/Page/Contained.ts` 和 `Universal/Modules/LyricsText.ts`：无歌词页面复用中英文文本，修复中文重试按钮上方仍显示英文的情况。
4. `Extension/Folia/tests/fullscreen.spec.ts`：新增播放中鼠标移出时保留键盘焦点的回归用例，也验证焦点离开后仍悬停时保持展开。原代码实测失败，修复并重建后通过。
5. `Extension/Spices/Spicetify/Services/Player/LyricsFetch.ts`：将 fetcher 参数声明为实际接收字符串 URL 的调用类型，修复 Deno 对三个 `FetchLyrics` 调用报的类型不兼容。未改变请求运行逻辑。

本轮定向验证：44 项加载器、歌词请求、指标和播放器运行测试通过；3 项浏览器用例通过；Folia 和 Deno 主入口类型检查通过。类型修正后再跑 3 项歌词请求测试通过。在线、离线构建均成功。上一轮 Worker 和完整浏览器套件结果见原审阅任务，本轮没有重新跑完整 Worker 套件。

Spotify 1.3.11 的完整 17 模式遍历使用 `9ad936dda812d884892215cea86856df5096b8b10333365396adab1ff5baec1a`。最后仅修正 fetcher 类型声明及源码缩进后重建为上述 `f053ea5b…`，重新应用、重启，核对运行哈希，并复测全屏、播放、焦点与退出。最终未重复整套 17 模式遍历。

## 恢复与限制

结束时恢复《信仰》、暂停、13204 毫秒、音量 1，以及原 Monet 模式、背景、字号和字幕偏好。留下已验证的本地候选扩展，保持单一实例。

开始阶段仍观察到 Marketplace 存储配额、Spotify 自身请求错误和 `enqueueSnackbar` 错误；没有将它们记作候选扩展修复项。Spotify 1.3.11 重装后本次模式与交互检查未捕获到 pageerror，但这不代表后台日志始终无错误。

未覆盖生产 Worker 新代码、生产缓存命中率、真实 CDN 发布可达性、长时间功耗或内存稳定性。没有复跑 2026-11-26 的帧率基准，不能用本次成功挂载宣称各模式达到指定帧率。

## 本地证据

原始数据位于被 Git 忽略的 `Server/.wrangler/macos-acceptance-20261203/`：

- `installed-verification.json`：实际运行哈希、中文提示、焦点、恢复状态。
- `modes.json`、`installed-modes.json`：更新前在线候选和更新后持久安装的 17 模式结果。
- `live-lyrics.json`、`prefetch-miss.json`、`retry-503.json`、`retry-429.json`、`fullscreen-retry.json`：请求计数与恢复证据。
- `focus-bug-before.json`、`controls-fixed.json`、`final-offline-checks.json`、`reduced-motion.json`、`lifecycle.json`：交互回归、退出和布局检查。
- `mode-*.png`、`cappella-builtin.png`、`installed-monet.png`、`feedback-chinese.png`、`narrow-layout.png`：实机截图。
- `preferences-before.json`、`marketplace-before.json`、`cache-backup.json`、`cleanup.json`：恢复用备份及清理记录。
- `focused-tests.log`、`build-*-final.log`、`deno-check.log`：本地验证日志。
