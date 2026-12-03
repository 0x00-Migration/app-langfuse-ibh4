# 第三方组件与许可证

本应用随安装包分发以下第三方组件。完整许可证原文可在对应上游仓库或应用内 `/app` 目录查看。

| 组件 | 版本 | 许可证 | 上游 |
| --- | --- | --- | --- |
| Langfuse | 4.92.0 | MIT | https://github.com/langfuse/langfuse |
| Node.js | 22.21.1 | MIT | https://nodejs.org |
| PostgreSQL | 17.12 | PostgreSQL License | https://www.postgresql.org |
| ClickHouse | 26.3.77.6 LTS | Apache-2.0 | https://github.com/ClickHouse/ClickHouse |
| Redis | 7.4.12 | RSALv2 / SSPLv1 | https://redis.io |
| MinIO | RELEASE.2026-11-23T00-10-37Z | AGPL-3.0 | https://github.com/minio/minio |
| Prisma | 6.19.3 | Apache-2.0 | https://github.com/prisma/prisma |

说明：

- Langfuse 以 MIT 许可证分发；应用只增加 Dopame 适配层，未修改上游源码。
- Redis 7.4 使用 RSALv2 / SSPLv1 双许可证；本项目将其作为本机应用内部组件随包运行，不对外提供 Redis 托管服务。
- MinIO 以 AGPL-3.0 分发，作为独立进程随包运行；对应源码可从上游仓库获取。
- ClickHouse 使用 Apache-2.0；PostgreSQL 使用 PostgreSQL License；Node 与 Prisma 分别使用 MIT / Apache-2.0。
