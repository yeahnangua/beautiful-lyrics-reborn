# 独立歌词服务

[Docker Hub](https://hub.docker.com/r/yeahnangua/beautiful-lyrics-reborn-server) 上新发布的 `latest` 和完整提交 SHA 标签都支持 `linux/amd64` 和 `linux/arm64`。Docker 拉取时自动选择本机架构，Apple Silicon 上默认使用 ARM64。

Node.js 24 进程直接处理请求，使用本地 SQLite、内存缓存和限流，无需 Cloudflare 账号、D1、Analytics Engine、Redis 或外部数据库。Spotify 会话验证和各歌词源仍需要访问外网。

## 启动

在仓库根目录执行以下命令。

```sh
docker compose pull
docker compose up -d --wait
curl -fsS http://127.0.0.1:8787/healthz
```

Compose 运行歌词服务和独立的 `release-sync` 同步进程。只提供 API 时可以单独启动服务端镜像。

```sh
docker run -d --name lyrics --restart unless-stopped --stop-timeout 35 \
  -p 127.0.0.1:8787:8787 -v lyrics-data:/data \
  yeahnangua/beautiful-lyrics-reborn-server:latest
```

两种方式任选其一。Compose 自动给卷名添加项目名前缀。升级时沿用原来的卷。容器以 UID 1000 运行，使用宿主机目录时要保证该用户能读写。不要把数据目录放到 Web 根目录。

## 配置

Compose 从仓库根目录的 `.env` 读取配置。首次启动可留空，管理员登录默认关闭。使用独立的高强度密码和密钥，密钥可分别用 `openssl rand -hex 32` 生成。不要将配置文件提交到 Git。

| 环境变量 | 默认值和用途 |
| --- | --- |
| `PUBLIC_ORIGIN` | 默认按 HTTP 和 Host 生成。HTTPS 反代时设为完整外部来源，例如 `https://lyrics.txw.qzz.io`，不带路径或结尾斜杠。管理接口按此校验 Origin。 |
| `TRUST_PROXY` | 默认 `0`，限流使用直连地址。设为 `1` 时读取反代覆盖写入的单个 `X-Real-IP`。仅限可信反代能访问该端口时启用。 |
| `LYRICS_SESSION_SECRET` | 未设置时自动生成并保存到 `/data/session.key`。显式提供至少 32 字节。沿用旧签名密钥可保留有效会话，否则客户端需要重新获取会话。 |
| `ADMIN_PASSWORD`、`ADMIN_SESSION_SECRET` | 一起设置后启用管理登录。管理密钥至少 32 个字符，必须独立于歌词签名密钥。管理 Cookie 要求 HTTPS。 |
| `SPICY_LYRICS_KEY` | 可选。未配置时跳过这个源。 |
| `LYRICS_CACHE_MB` | 默认 128 MiB，填非负整数，0 关闭歌词缓存。限制的是缓存条目估算大小，进程总内存还包括运行时、在途请求等。 |
| `HOST`、`PORT` | 进程默认监听 `0.0.0.0:8787`。Compose 默认只在宿主机回环地址发布端口。 |
| `DATA_DIR`、`RELEASE_DIR` | 容器数据目录默认为 `/data`，Compose 把发布目录设为 `/releases/current`。本地 npm 启动时相对 Server 目录为 `data` 和 `../Extension/Builds/Release`。 |

## 生产切换

1. 在目标服务器运行单个实例。SQLite 使用 WAL 模式。启动时自动应用 `Server/migrations`，首次运行默认是空库。先备份原 D1。需要保留旧反馈、屏蔽策略和历史记录时，在切流前停止写入，将旧库业务表数据导入已初始化的 SQLite，核对 `lyric_reports`、`report_snapshots`、`source_blocks` 和历史表的行数。不要把旧表的建表语句直接重复应用到已初始化的库。已有兼容 SQLite 文件且含完整 `d1_migrations` 记录时，可停服替换 `lyrics.sqlite`。旧 Analytics Engine 数据不会自动导入。
2. 配置 HTTPS 和反代。以下 Nginx 片段用于同机反代直接接收用户连接的场景。另有 CDN 时先正确配置可信来源，确保 `$remote_addr` 是真实客户端地址。设置 `PUBLIC_ORIGIN` 和 `TRUST_PROXY=1`，再执行 `docker compose up -d --wait`。

```nginx
location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 40s;
    client_max_body_size 1m;
}
```

3. 先验证 `/healthz`、`/stats`、`/lyrics-policy/<曲目ID>`、`/Release/latest.json`、`/extension/latest.json` 和管理登录，再用 Spotify 客户端测试真实会话、歌词和全屏加载。代理不要缓存鉴权、歌词、反馈、管理接口或更新指针。可缓存文件名带哈希的发布资源。日志避免记录 Authorization、Cookie、X-Lyrics-Session 及完整请求参数。
4. 客户端继续访问原域名。将 `lyrics.txw.qzz.io` 的 Worker 自定义域名或路由切换到新源站，确认没有匹配该域名的 Worker 继续接收请求。若备用域名也指向原 Worker，同步调整。镜像上传不会自动完成切流。保留旧部署以便回退，回退前处理切流后新增的反馈和规则。
5. 升级前停服备份整个数据卷，包括签名密钥及 SQLite 相关文件。使用 `docker compose pull && docker compose up -d --wait` 升级。回退时可在 compose.yaml 中固定原版本，若数据库结构不兼容则同步恢复备份。不要用 `down -v` 清理生产实例。

## 运行特性

- 每个歌词请求都先鉴权并读取屏蔽策略。并发查询按歌曲、元数据、策略和缓存版本合并。只有有效歌词和经过确认的空结果进入内存缓存，沿用原来的 TTL。重启后缓存与每分钟限流计数重新开始。
- 反馈、后台会话、来源规则和统计保存在 SQLite。启动时和每 24 小时运行清理。统计按 UTC 自然日聚合，保留 90 天，每 5 秒以及正常关闭时写入。异常退出可能丢失最近几秒的统计。仪表盘缓存 10 分钟，P50/P95 由保留两位有效数字的毫秒直方图估算。
- 这是单实例部署。多副本需要另行共享数据、缓存和限流状态。请监控磁盘空间、内存、上游 429/超时和授权成功率，按实际流量评估容量。

## 插件资源更新

Compose 用独立的 `lyrics-releases` 卷保存插件发布文件。同步容器启动时立即检查 GitHub 的 `releases` 分支，随后每 5 分钟检查一次。它用 Git 浅拉取发布快照，校验加载器、清单和资源的 SHA-256，再原子切换 `current` 链接。同步失败时沿用上一版，首次同步完成前 API 可以独立使用。查看同步记录可执行 `docker compose logs release-sync`。

从旧的 Compose 部署升级时，先更新仓库中的 Compose 文件和 `Extension/Tasks` 脚本，沿用原来的项目名和数据卷，执行以下命令。先完成首次同步，再给歌词服务挂载只读资源卷。

```sh
docker compose up -d --wait release-sync
docker compose pull lyrics
docker compose up -d --wait lyrics
curl -fsS http://127.0.0.1:8787/Release/latest.json
```

使用单独的 `docker run` 部署且需要托管插件时，可在有 Git、Bash、GNU coreutils、flock 和 Node.js 24 的 Linux 主机上定时执行 `bash Extension/Tasks/SyncRelease.sh /srv/lyrics-releases`。首次同步后给服务容器添加 `-v /srv/lyrics-releases:/releases:ro -e RELEASE_DIR=/releases/current`。挂载父目录才能看到链接切换。自定义发布仓库可为同步脚本指定 `RELEASE_REPOSITORY`。

## 源码构建和持续发布

在仓库根目录执行 `docker build -t lyrics-server:local .` 即可构建服务端。使用 Node 24 本地开发时，在 `Server/` 下执行 `npm ci` 和 `npm run dev`。需要本地插件资源时，从仓库根目录运行 `node Extension/Tasks/PrepareRelease.mjs`。

在空白的测试实例上执行 `node Server/Tasks/SmokeServer.mjs` 验证 API。追加服务地址和清单路径可同时校验两条下载路由与资源哈希，例如 `node Server/Tasks/SmokeServer.mjs http://127.0.0.1:8787 /srv/lyrics-releases/current/latest.json`。该检查会提交一条测试统计。

- **Build and Publish Extension** 在插件代码变更时构建和测试插件，在 `main` 发布到 `releases` 分支，验证 jsDelivr 并更新 Marketplace 加载器。主包、全屏包和配套资源通过同步进程更新，服务容器可继续运行。
- **Build and Publish Server Image** 在服务端和镜像相关文件变更时构建 AMD64 和 ARM64 镜像，分别启动容器并运行冒烟测试。两者通过后，`main` 上的工作流先推送完整提交 SHA 标签，确认 Docker Hub 的清单包含两个架构，再更新 `latest` 并核对两个标签的清单。服务端升级需要拉取镜像并重建容器。
- 修改 `Universal/` 共享代码会触发两条工作流。两者都支持从 `main` 手动运行。

在 [Docker Hub](https://app.docker.com/settings/personal-access-tokens) 创建读写令牌，保存到 [Actions secrets](https://github.com/yeahnangua/beautiful-lyrics-reborn/settings/secrets/actions) 的 `DOCKERHUB_TOKEN`。用户名默认为仓库所有者，可设置 `DOCKERHUB_USERNAME` 覆盖。缺少令牌时，镜像工作流提供保留一天的测试镜像下载。
