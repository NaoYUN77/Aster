# Piko

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![Node.js](https://img.shields.io/badge/Node.js-24.19.0-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![SQLite](https://img.shields.io/badge/SQLite-node:sqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html) [![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)](https://docs.docker.com/) [![Release](https://img.shields.io/github/v/release/NaoYUN77/Piko)](https://github.com/NaoYUN77/Piko/releases/latest) [![License](https://img.shields.io/badge/License-AGPL--3.0--only-blue)](LICENSE)

[English](README.md) | **简体中文**

**Piko is a self-hosted, single-owner personal AI agent — native Web, Desktop & Android clients over a zero-config EasyTier private mesh.**

自托管、单所有者的个人 AI agent：Web、桌面端（Tauri）与原生 Android（Kotlin + Compose）三端经 EasyTier 私网点对点直连；消息在可恢复的 durable 运行时里执行 agent 与工具，回复先落盘再经 SSE 送回。

> 🎬 **One-shot Demo Video** — coming soon.

## 核心能力

- **事件驱动与 One-Shot 子代理**：双层收件箱（0-token 规则直派 + 主代理调度）、无状态 One-Shot Worker（审批即释放断点、打断即销毁重开、幂等与租约回收），支持网页 Diff、连接器轮询与 Webhook 触发器。
- **夜间 Dreaming 分层记忆**：隔离 staging 副本自动整理长期记忆，逐文件 CAS 应用，一键快照回滚。
- **宿主审批门与凭据盲注**：高危命令与越界写自动挂起等所有者确认；凭据经 `{{secret:...}}` 宿主盲注，明文永不进入模型上下文。
- **内置按需浏览器与实时真人接管**：Compose 默认自带 Headful Chromium sidecar（Xvfb 桌面渲染，空闲仅占 ~10 MiB、180 秒无操作自动停、登录态持久化）；支持将实时画面串流到 Web / 桌面 / 手机端，遇到扫码、短信或验证码一键真人接管，点完由 Agent 继续跑。
- **106 个内置工具 + 动态 MCP / 连接器**：11 个主流连接器（GitHub / Gmail / Outlook / Linear / Notion / Calendar / Drive / 飞书 / Slack / Discord / Spotify），支持 UI 热重载 MCP 与 Skills。
- **多模型角色路由**：支持按角色（主对话 / 子代理 / 夜间整理 / 上下文压缩）动态分配模型与多协议网关配置。
- **三端直连，零公网 API 暴露**：Web、桌面端（Tauri）与原生 Android（Kotlin + Compose）通过 EasyTier 私网点对点直连，仅暴露 `11010/tcp+udp`，轻量单机常驻（实测约 89 MiB RSS）。

## 一键部署

一条命令完成：环境检测 → 自动安装 Docker → 模型提供商向导 → 拉取预构建镜像（Piko + EasyTier + 按需 Chromium 浏览器）→ 打印 `aster://pair` 配对链接与二维码。防火墙只需放行 TCP+UDP `11010`；Web 端口仅绑定回环，不要公网暴露。

```sh
# 远程一键（无需先克隆）
curl -fsSL https://raw.githubusercontent.com/NaoYUN77/Piko/main/deploy.sh | bash

# 或克隆后部署
git clone https://github.com/NaoYUN77/Piko.git && cd Piko && ./deploy.sh

# 改过源码后本地构建 / 国内服务器加速构建
./deploy.sh --build    |    ./deploy.sh --cn-mirror
```

| 命令 | 作用 |
| --- | --- |
| `./deploy.sh update` | `git pull` 后重建并平滑重启（数据卷保留） |
| `./deploy.sh status` | 容器状态 + 健康检查 + 资源占用 |
| `./deploy.sh pair` | 重新打印配对链接与二维码 |
| `./deploy.sh logs` | 实时日志 |

非交互部署：`./deploy.sh --provider <id> --model <id> --api-key <key> --yes`；`--dry-run` 只预览不写文件。默认拉取 GHCR 预构建发布镜像（小内存 VPS 约 30 秒完成，拉取失败自动回退源码构建）；改过源码后用 `./deploy.sh --build` 本地构建，`--image <ref>` 指定其他镜像。

**客户端接入**：Web 打开 `http://127.0.0.1:8787`；Windows 桌面端与 Android 安装包见 [Releases 最新版](https://github.com/NaoYUN77/Piko/releases/latest)，粘贴或扫描 `aster://pair` 链接接入私网。

## 架构速览

```mermaid
flowchart TB
  clients["Web / Desktop (Tauri) / Android (Kotlin+Compose)"] --> http["Fastify HTTP/SSE<br/>EasyTier 私网 · 仅 11010 对外"]
  http --> inbox["双层收件箱<br/>0-token 规则直派 + 主代理调度"]
  inbox --> agent["主代理<br/>durable 会话 · 宿主审批门"]
  inbox --> worker["One-Shot Worker<br/>无状态 · 幂等 · 租约回收"]
  agent --> caps["分层记忆 + 106 内置工具<br/>MCP / 11 个连接器 / 技能"]
  worker --> caps
  worker --> browser["内置按需浏览器<br/>Headful Chromium · 实时接管"]
  caps --> model["多模型角色路由<br/>12 家内置提供商 + 自定义网关"]
  agent --> db[("SQLite<br/>agent / web / memory-fs")]
```

单所有者意味着请求串行、工具调用轮内并发；回复先落盘再投递，进程重启从 checkpoint 恢复不丢已完成轮次；观测走旁路，只记标识与耗时，不碰正文与凭据。

数据目录：`agent.sqlite`（durable 会话与恢复状态）、`web.sqlite`（请求队列与历史）、`memory-fs/`（分层记忆与回滚快照）。

## 本地开发

需要 Node.js 24.19.0+；`cp .env.example .env` 填入所选提供商的 API key。测试全部离线（faux 模型 + 本地 SQLite）。

```sh
npm ci          # 安装依赖
npm run check   # 类型检查
npm test        # 全量离线测试
npm run build   # 构建
```

开发运行用 `npm run dev`。

## 契约与代码不变量

- [OpenAPI 契约](api/three-client-v1.openapi.yaml)：Web / 桌面端 / Android 三端共用的 v1 HTTP/SSE 接口定义
- [仓库不变量测试](test/repo-invariants.test.ts)：可执行架构红线、依赖锁版本、Android 与评测用例校验
- [CI 门禁规则](scripts/ci/policy-rules.json)：自动化 PR 门禁、密钥扫描与受保护路径
- [一键部署脚本](scripts/deploy/quick-deploy.sh)：GHCR 镜像优先拉取与 Compose 编排入口

## 许可

Aster 的第一方源代码与文档按 **AGPL-3.0-only** 提供，完整文本见 [LICENSE](LICENSE)。许可证切换前已发布的历史版本（当时以 Apache-2.0 提供）仍按 Apache-2.0 可用，本次变更不撤销已授予的许可。第三方组件保留各自许可。
