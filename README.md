# Langfuse 可观测平台（langfuse）

[![Check and build](https://github.com/0x00-Migration/app-langfuse-ibh4/actions/workflows/check.yml/badge.svg)](https://github.com/0x00-Migration/app-langfuse-ibh4/actions/workflows/check.yml)

Star Hunter 千星项目迁移挑战赛项目，参赛账号 `ibh4`，应用 ID `langfuse`。

把上游 **Langfuse 4.92.0** 的完整可观测平台搬进 Dopame OS：注册登录、项目与 API 密钥、调用链上报与追踪、提示词版本、数据集与评分都在本机运行。PostgreSQL、ClickHouse、Redis、MinIO、Langfuse Web 与 Worker 全部随安装包携带，不需要 Docker、不需要联网、不需要现场安装任何服务。

## 1. 上游项目、版本与许可证

| 组成 | 版本 / 来源 | 许可证 |
| --- | --- | --- |
| Langfuse | 4.92.0，https://github.com/langfuse/langfuse | MIT |
| Langfuse Web / Worker 镜像 | `ghcr.io/langfuse/langfuse:4.92.0`、`ghcr.io/langfuse/langfuse-worker:4.92.0`（linux/amd64） | MIT |
| Node.js | 22.21.1，官方 linux-x64 tarball | MIT |
| PostgreSQL | 17.12，源码构建 | PostgreSQL License |
| ClickHouse | 26.3.77.6 LTS，官方 GitHub release | Apache-2.0 |
| Redis | 7.4.12，源码构建（MALLOC=libc） | RSALv2 / SSPLv1 |
| MinIO | Chainguard 镜像 `cgr.dev/chainguard/minio`（RELEASE.2026-11-23T00-10-37Z） | AGPL-3.0 |
| Prisma CLI / Engine | 6.19.3，随 Langfuse 镜像 | Apache-2.0 |

许可证原文随安装包保留在 Langfuse 应用目录与 `THIRD_PARTY_NOTICES.md`。应用自身只新增 Dopame 适配层，未修改 Langfuse 上游源码。

## 2. 相对原项目改了什么，为什么

Langfuse 官方部署方式是 Docker Compose 拉起 PostgreSQL、ClickHouse、Redis、MinIO、Web、Worker 六个容器。Dopame OS 的限制是：不支持 iframe；任何顶层导航都会重建窗口并重启应用后端；ES 模块只能来自应用包内的本地文件；窗口对一个请求的等待时间约 12 秒。因此本项目增加了一层薄适配：

- **自带运行时**：把六个组件打包成 `rootfs.tar.gz`，首次启动解包到应用数据目录，之后不再解包；不依赖评测机上的 Docker、Python、Node、数据库或对象存储。
- **服务编排**：Bun 后端按顺序拉起 PostgreSQL → Redis → MinIO → ClickHouse，执行 Prisma / ClickHouse 迁移，再启动 Langfuse Web 与 Worker；后端重启时优先复用仍在运行的服务。
- **静态入口 + 同源反向代理**：窗口入口是包内的静态 `bootstrap.html`（只有应用的入口页面才会被授予 `acde:actions`）。启动页轮询 `/__lf/status`，就绪后取回 `/__lf/app`，把 Langfuse 页面装入同一个 document；后端把页面与 API 全部代理到本机 Langfuse Web。站内导航由 Next.js 客户端路由完成，不触发顶层跳转。
- **地址归一**：静态入口在窗口中实际位于 `/bootstrap.html`，Next 会把它当成受保护路由。挂载前用 `history.replaceState` 把地址改回 `/`，登录后的 `targetPath` 和客户端路由都按根路径工作。
- **启动页**：首屏不依赖尚未启动的 Langfuse；展示阶段、耗时与日志，失败时给出具体错误和「重试启动」。就绪后按 DOM 顺序逐个重建脚本并等待 `onload`（`async=false`、跳过 `nomodule`），适配 Turbopack 的分块加载顺序。
- **窗口引擎适配**：Dopame 窗口没有 `navigationStart` 性能标记，挂载前补 `performance.mark('navigationStart', { startTime: 0 })`，否则 Next 的性能测量会抛错并白屏。
- **测试页**：在 Langfuse 页面右下角注入「上报测试调用链 / 项目密钥」小工具，不修改上游前端代码，满足核心清单里的“从测试页上报一条调用链”。
- **总管 actions**：9 个 `acde:actions` 处理器内联注册在入口页 `bootstrap.html`，通过同源 `/__lf/action` 交给 Bun 后端执行真实的 Langfuse API / ClickHouse 查询。（外部 `/actions.js` 在 guest 中不会获得 `acde:actions`，因此不使用。）

## 3. 程序结构与通信方式

```
Dopame 窗口 (http://acde.local)
   │  同源 fetch / 页面导航
   ▼
Bun 后端（acde 私有 Unix socket）
   ├── HTTP 反向代理 → Langfuse Web（127.0.0.1:3300，Next.js + Turbopack）
   ├── 注入启动页 / 测试工具条
   └── 服务编排
        ├── PostgreSQL 17.12   127.0.0.1:55432   （应用数据、认证、项目、提示词、数据集、评分）
        ├── Redis 7.4.12       127.0.0.1:56379   （BullMQ 队列）
        ├── ClickHouse 26.3    127.0.0.1:58123 / 58124（追踪、观测、评分聚合）
        ├── MinIO             127.0.0.1:59000   （事件与媒体对象，S3 兼容）
        ├── Langfuse Web      127.0.0.1:3300
        └── Langfuse Worker   无监听端口（消费队列）
```

- 数据目录：`$ACDE_APP_DATA`（默认 `~/.local/share/acde/apps/langfuse`），包含 `pg/`、`ch/`、`redis/`、`minio/`、`logs/`、`secrets.json`。关闭窗口或重启应用不会清空。
- 密钥：`secrets.json` 首次启动生成（NextAuth/SALT/ENCRYPTION_KEY、各服务密码、项目 API 密钥），权限 600。
- 与 Langfuse 的通信：同源 HTTP 代理；事件上报走 OpenTelemetry `POST /api/public/otel/v1/traces`（Langfuse v4 的 events_only 模式），评分走 `/api/public/scores`。
- 迁移：Prisma 迁移 513 个，ClickHouse 迁移由 Langfuse 自带 `migrate` 执行；成功标记写入数据目录，重启不重复执行。
- 本机不监听公网：所有服务只绑定 `127.0.0.1`。

## 4. 随包资源与可复现构建

`scripts/fetch-runtime.py` 是可复现的运行时构建脚本，固定：

- Langfuse `4.92.0` 的 web / worker 镜像（GHCR，按 amd64 清单拉取并解包）；
- Node `22.21.1`（官方 tarball + SHASUMS256 校验）；
- PostgreSQL `17.12`（源码构建，`--without-readline --without-zlib --without-icu`）；
- Redis `7.4.12`（源码构建，`MALLOC=libc`）；
- ClickHouse `26.3.77.6` LTS（官方 release + sha512 校验）；
- MinIO（Chainguard 镜像固定 digest `sha256:29e32381bc88…`）。

输出 `public/runtime/rootfs.tar.gz` 与 `manifest.json`（版本、镜像层 digest、rootfs 大小、archive sha256）。运行时解包后约 2.2 GB，压缩包 645 MB；构建脚本在 CI 中运行，仓库不提交大文件。

```bash
python3 scripts/fetch-runtime.py          # 已存在则跳过
python3 scripts/fetch-runtime.py --force  # 强制重建
```

## 5. 从全新克隆构建（Linux x86_64）

```bash
# Ubuntu 24.04 / x86_64
curl -fsSL https://pkgs.dopame.ai/acdev/install.sh | sh -s -- --version 1.2.3
export PATH="$HOME/.acdev/bin:$PATH"
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.5"
sudo apt-get install -y build-essential bison flex
bun install --frozen-lockfile
python3 scripts/fetch-runtime.py   # 下载/编译运行时（约 10 分钟）
acdev check --platform linux
acdev build                        # 输出 .acde/
```

CI（GitHub Actions，`ubuntu-24.04`）使用同样的步骤：安装 acdev 1.2.3 与 Bun、缓存运行时、构建 `rootfs.tar.gz`、`acdev check/build` 并上传 `.acde` artifact。

首次启动把运行时解包到数据目录（约 30–90 秒），然后初始化 PostgreSQL、执行迁移、启动 Web/Worker；启动页会显示每个阶段。

## 6. 首次使用与账号

- 默认管理员：`admin@langfuse.local` / `Langfuse123!`（随包初始化，可在 Settings 修改）。
- 首次登录后进入 **Projects**，已自动创建 **Demo** 项目；`Go to project` 进入项目。
- 项目 API 密钥：Settings → API Keys；也可点页面右下角「项目密钥」直接读取。
- 注册：登录页 `Sign up` 可创建新账号；自托管默认允许注册。
- 不需要在终端执行任何命令。

## 7. 核心功能清单与验证步骤（每条都实测）

| # | 核心功能 | 操作 | 预期 | 实测结果 |
| --- | --- | --- | --- | --- |
| 1 | 注册登录并建项目，拿到密钥 | 打开应用 → 登录 `admin@langfuse.local` / `Langfuse123!` → Projects 中的 Demo → Go to project → Settings → API Keys；或点右下角「项目密钥」 | 登录成功，Demo 项目存在，能读到 `pk-lf-…` / `sk-lf-…` | WSL 与 Dopame VM 中均登录成功；Demo 项目可见；`get_project_keys` 返回项目密钥；VM 中「项目密钥」面板显示 `Public: pk-lf-61cfe01b…`、`Secret: sk-lf-6db6ef2c…`、`Project: Demo (proj-langfuse-local)` |
| 2 | 从测试页上报一条调用链，界面里出现 | 点右下角「上报测试调用链」→ 等待提示 → 左侧 **Tracing** | 调用链出现在追踪列表，名称「Dopame 测试调用链」 | 提示“已上报调用链「Dopame 测试调用链」，ID 113914f9a61e…”；Tracing 列表出现该名称；OTel 上报 HTTP 200，`events_core` 有记录 |
| 3 | 新建提示词并发布第二个版本 | 左侧 **Prompts** → New prompt 创建；再次保存为新版本（或调用 `create_prompt_version` 两次） | 版本 1 与版本 2，v2 为 production/latest | 动作返回 `version: 1` 与 `version: 2`，`labels: ["production","latest"]`；E2E 中 Prompts 页面显示 `e2e-prompt`，VM 中显示 `vm-prompt` |
| 4 | 建数据集并给一条追踪打分 | 左侧 **Datasets** → New dataset → 添加 item；Tracing → 打开调用链 → 添加评分（或调用 `create_dataset` / `create_dataset_item` / `score_trace`） | 数据集、条目与评分都写入并能在界面看到 | 数据集/条目/评分均返回 ID；E2E 中 Datasets 页面显示 `e2e-dataset`；VM 中 Datasets 页面显示 `vm-dataset`，Scores 页面显示 `quality = 0.90`（Comment「VM 评分」） |

> 说明：Langfuse v4 默认 `events_only` 写入模式，追踪通过 OpenTelemetry 上报；旧版 `trace-create` ingestion 事件只接受评分事件。这是上游 4.x 的设计，README 的验证步骤按 v4 写。

## 8. 「优秀」自检（按最新验收标准）

| 标准 | 本项目的做法与证据 |
| --- | --- |
| 一次装好 | 在 Dopame OS 安装 `.acde` 后打开即可：Node、PostgreSQL、ClickHouse、Redis、MinIO、Langfuse Web/Worker 全部在包内；默认管理员与 Demo 项目自动初始化，不需要终端、环境变量或手动补依赖。 |
| 数据不丢 | 数据库、对象存储、队列与密钥都在 `ACDE_APP_DATA`；E2E 中上报调用链后 `reload`（会重启后端）再登录，仍能在 Tracing 中搜索到同一条调用链；提示词 v1/v2、数据集与评分同样写在本机。 |
| 跑得稳 | 4 个 E2E（启动/登录、测试页上报、重载恢复、提示词 v2 + 数据集 + 评分）连续多轮通过；启动失败时启动页显示具体错误与日志，可点「重试启动」。 |
| README 说实话 | 第 10 节列出全部已知限制（顶层导航重启后端、首次启动时间、内存、上游版本、v4 OTel 写入模式等）；未验证项明确标注，不写成已通过。 |

## 9. 总管可操作与可调用

### 可操作（语义名称）

- 启动页：`重试启动`、状态文字、阶段列表、日志区域。
- Langfuse：完整上游界面，登录/注册、Projects、Tracing、Prompts、Datasets、Settings 均可按名称定位。
- 右下角工具条：`上报测试调用链`、`项目密钥`、`关闭`；上报结果以同源 `role=status` 文本显示。

### 可调用（9 个 actions）

| 动作 | 作用 | 关键参数 |
| --- | --- | --- |
| `get_status` | 返回是否就绪、阶段、项目 ID、启动耗时 | 无 |
| `get_project_keys` | 返回项目 public/secret key、项目与组织 ID | 无 |
| `ingest_test_trace` | 通过 OTel 上报一条测试调用链，并等待索引 | `name`、`question`、`answer` |
| `list_traces` | 列出最近调用链 | `limit` |
| `search_traces` | 按名称搜索调用链 | `query`、`limit` |
| `create_prompt_version` | 新建提示词或发布新版本 | `name`、`prompt`、`labels` |
| `create_dataset` | 创建/获取数据集 | `name`、`description` |
| `create_dataset_item` | 添加数据集条目 | `datasetName`、`input`、`expectedOutput` |
| `score_trace` | 给调用链打数值分 | `traceId`、`name`、`value`、`comment` |

实测（acdev 1.2.3，`acdev action langfuse …`，本机 session）：

- `get_status`：`{"ready":true,"phase":"ready","elapsedMs":17005,...}`（本机 session 返回 `approved:false`，表示没有系统总管审批）。
- `get_project_keys`：返回 `pk-lf-…`、`sk-lf-…`、`proj-langfuse-local`、`org-langfuse-local`。
- `ingest_test_trace`：`traceId=68c63631cb155954…`，`indexed=true`；`list_traces` / `search_traces` 随即能查到「动作验收调用链」。
- `create_prompt_version` 两次：`version: 1`、`version: 2`，`labels: ["production","latest"]`。
- `create_dataset` / `create_dataset_item` / `score_trace`：分别返回数据集 ID、条目 ID、评分 ID。
- 9/9 返回 `{"ok":true}`；动作声明在 `acde.config.jsonc`，处理器内联注册在 `bootstrap.html`，执行逻辑在本机 Bun 后端。

> VM 单应用会话中 `acdev action --session vm` 会返回 `no op action in a single-app session`（guest 会话能力限制，不是应用错误）。VM 验收通过窗口内的 `acdev eval` 调用同一 `/__lf/action` 接口完成提示词 v2、数据集、条目与评分，并在界面中确认结果。

## 10. 已知限制与未验证事项

- **顶层导航会重建窗口并重启后端**（Dopame 窗口引擎限制）。登录使用 NextAuth `redirect: false`，站内导航是 Next.js 客户端路由；手动刷新/`location.href` 会重启服务，页面回到启动页后自动恢复，数据保留，但会话可能需要重新登录。
- **首次启动较慢**：需要解包约 2.2 GB 运行时并执行 513 个 Prisma 迁移 + ClickHouse 迁移；冷启动约 40–90 秒。之后启动约 10–30 秒。
- **资源占用**：ClickHouse 服务器内存上限 4 GB、单查询 3 GB、`max_threads=4`；PostgreSQL 共享缓存 128 MB；建议评测机至少 6 GB 内存、2 核 CPU。低内存机器上首次 ClickHouse 迁移或大范围仪表盘查询可能触发 ClickHouse 限制（曾在一台与 8 GB VM 并行的机器上遇到，单独运行后通过；因此上调了上限）。
- **异常退出恢复**：PostgreSQL 数据目录若残留上次的 `postmaster.pid`，后端会在端口未监听且进程不存在时自动清理再启动；不会清空数据库。VM 重启后已验证可直接恢复。
- **单机单租户**：不含 SMTP、SSO、对象存储外部服务、AI Gateway 等云功能；这是本机迁移项目的范围。
- **Langfuse 4.92.0 的 v4 写入模式**：默认 `events_only`，追踪必须走 OTel；旧版 ingestion `trace-create` 不再接受。评分仍可通过 `/api/public/scores`。
- **版本固定**：为可复现，Langfuse / Node / PostgreSQL / ClickHouse / Redis / MinIO 都固定到上表版本，不跟随上游 `latest`。
- **未验证**：真实 GPU/低配机上的长期稳定性、超大追踪量（百万级）、浏览器打印/右键菜单等 Dopame 窗口边缘能力。
- `acdev check/build` 只是本地自检，不等于官方在干净 Dopame OS 上的验收。

## 11. 测试与实测数据

- `acdev test e2e/langfuse.e2e.ts`（acdev 1.2.3，headless），多轮 **4/4 通过**；最后一轮 243.88 秒：
  1. 启动、登录并打开 Demo 项目：51.8 秒；
  2. 测试页上报调用链，Tracing 列表出现：57.6 秒；
  3. 重载后服务恢复、数据仍在：76.5 秒；
  4. 提示词 v2、数据集、数据集条目与评分写入并在 UI 可见：58.9 秒。
- 实测 Startup：`get_status` 返回 `elapsedMs: 17005`（已解包、迁移完成的数据目录）。
- Actions：本机 1.2.3 会话 9/9 返回 `ok:true`（见第 9 节）。
- Dopame VM（`acdev vm start --headless --audio none`，guest 内 `acdes open --app langfuse /`）：
  - 启动页正常显示，PostgreSQL 陈旧 `postmaster.pid` 被自动清理，约 30 秒进入 Langfuse 登录页；
  - `acdev act` 填入 `admin@langfuse.local` / `Langfuse123!` 登录成功，Projects 中出现 **Demo**，`Go to project` 进入 Home；
  - 点击「上报测试调用链」出现“已上报…”提示，Tracing 列表出现「Dopame 测试调用链」；
  - 页面内调用 `/__lf/action`：提示词 `vm-prompt` 为 version 2；数据集 `vm-dataset` 出现在 Datasets 页；评分 `quality = 0.90` 出现在 Scores 页；「项目密钥」面板显示 Public/Secret；
  - 截图：`/root/projects/lf-vm-final.png`（本机 WSL 临时文件，不入库）。
- 运行时：rootfs 约 2.2 GB，`rootfs.tar.gz` 645 MB；`manifest.json` 记录版本、镜像层与 sha256。
- 安装包：`.acde` 约 645 MB；CI 构建后上传 artifact。

## 12. 实际使用的 AI 工具

- TRAE IDE 的编码智能体（模型：DeepSeek-V4.1-Flash）：代码、脚本、E2E、文档与调试。
- acdev 1.2.3 自带文档与 `acdev` 命令：运行时、actions、窗口与打包行为依据。
- Langfuse 4.92.0 上游源码与 Docker Compose：环境变量、迁移与 API 结构依据。
