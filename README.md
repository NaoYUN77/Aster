# Aster

[![TypeScript](https://img.shields.io/badge/TypeScript-7.0.2-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/) [![Node.js](https://img.shields.io/badge/Node.js-24.19.0-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/) [![SQLite](https://img.shields.io/badge/SQLite-node:sqlite-003B57?logo=sqlite&logoColor=white)](https://nodejs.org/api/sqlite.html) [![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)](https://docs.docker.com/) ![MCP](https://img.shields.io/badge/MCP-pi--mcp_1.7.0-111111) [![pi-durable](https://img.shields.io/badge/pi--durable-1.7.0-5c4ee5)](https://www.npmjs.com/package/@earendil-works/pi-durable) [![License](https://img.shields.io/badge/License-AGPL--3.0--only-blue)](LICENSE)

> **Self-hosted, single-owner personal AI agent that dreams.** Every night, Aster consolidates your conversation history into layered long-term memory — inside an isolated staging copy, applied file-by-file with compare-and-swap, and reversible with a single command.

个人 AI agent，单所有者，**web 端**使用（Fastify REST/SSE，EasyTier 私网直连、无密码）。消息在可恢复的 durable 执行环境里运行 agent 与工具，回复先落盘再经 SSE 送回。基于 [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)（1.7.0）构建，面向一台小规格云服务器长期运行。web/http 是唯一入口；Telegram 与 Slack 适配层已删除（决策见 [ADR 0002](docs/adr/0002-web-is-the-only-entry.md)）。

## 亮点

- 🌙 **Dreaming 记忆整理**：夜间后台把对话证据整理进分层记忆。全程在私有 staging 副本里进行，逐文件 compare-and-swap 应用，宿主快照保留 50 份，`npm run memory -- restore <id>` 一键回滚——整理错了也不伤 live。
- 🔐 **敏感操作审批门**：危险 shell（`rm -rf`、`sudo`…）、工作区越界写、sub-agent 越权统一挂起等所有者批准；评估器内置于宿主，不靠提示词自觉。
- ♻️ **Durable 运行时**：checkpoint + replay 恢复；回复先落盘再经 SSE 送回，进程重启不丢已完成的轮次。
- 🧠 **三区上下文**：稳定规则 / 周期快照 / 实时尾巴分层组装，稳定区保持不变以吃到提供商前缀缓存。
- 🤖 **常驻任务**：聊天里一句话创建定时任务（`agent` 全跑 / `notify` 零模型成本），独立会话、独立工作目录、独立记忆。
- 🔌 **MCP 与 connectors**：MCP server 接入 + OAuth 凭据保管，内置 `web_search` / `web_fetch` / `exa_search`。
- 🛟 **模型自动切换链**：`MODEL_FALLBACKS` 按 429/超时/5xx 自动降级，粘性选择跨重启生效。
- 📦 **小机器友好**：单容器部署，三块 SQLite，实测峰值 RSS 约 136 MiB。

## 🚀 一键部署

一条命令在 Linux 服务器上完成：环境检测 →（Ubuntu 可选）自动安装 Docker → 模型提供商向导 → 生成 `0600` 权限的 `.env` → 构建镜像（含 Web UI）→ 健康检查 → 打印 `aster://pair` 配对链接与二维码。

远程一键（无需先克隆）：

```sh
curl -fsSL https://raw.githubusercontent.com/NaoYUN77/Aster/main/deploy.sh | bash
```

克隆后部署：

```sh
git clone https://github.com/NaoYUN77/Aster.git && cd Aster && ./deploy.sh
```

国内服务器加速构建（构建期注入 npm 镜像）：

```sh
./deploy.sh --cn-mirror
```

向导依次询问：模型提供商（12 选 1，默认 DeepSeek）、`MODEL_ID`、API key（隐藏输入、不回显）、可选联网搜索凭据（`DEEPSEEK_WEB_API_KEY` / `EXA_API_KEY`）、EasyTier 中继地址（自动探测公网 IP）。防火墙/安全组**只需放行 TCP+UDP 11010**；`8787` 仅绑定回环，**绝不要暴露到公网**。

日常运维：

| 命令 | 作用 |
| --- | --- |
| `./deploy.sh update` | `git pull --ff-only` 后重建并平滑重启（数据卷全部保留） |
| `./deploy.sh status` | 容器状态 + `/api/v1/health` + 资源占用 |
| `./deploy.sh pair` | 重新打印配对链接与二维码 |
| `./deploy.sh logs` | 实时日志 |
| `./deploy.sh doctor` | 离线检查 `.env` 必填项与 `docker compose config` |
| `./deploy.sh stop` / `restart` | 停止 / 重启 |

非交互与自动化：`./deploy.sh --provider deepseek --model deepseek-flash --api-key <你的key> --yes`；`--dry-run` 预览将生成的 `.env`（凭据一律打码为 `***`）与将执行的命令，不写文件、不调用 Docker。

### 客户端接入

- **内置 Web UI**：镜像自带 `web/dist`，同机浏览器打开 `http://127.0.0.1:8787`（可用 `ASTER_WEB_PORT` 换端口）。
- **桌面端**（`web/` Tauri）与 **Android**（`android-native/` 原生 Kotlin+Compose，或 `web/android/` Capacitor 壳）：粘贴 `aster://pair` 链接或扫码进入 EasyTier 私网，客户端本地回环直连服务端，不占系统 VPN 槽位。

## 目录

[一键部署](#-一键部署) · [架构](#架构) · [记忆系统](#记忆系统) · [Dreaming](#dreaming) · [快速开始](#快速开始) · [模型自动切换](#模型自动切换model_fallbacks) · [内置工具与能力一览](#内置工具与能力一览) · [常驻任务](#常驻任务) · [部署与运维](#部署与运维) · [已验证与尚未验证](#已验证与尚未验证) · [许可](#许可)

## 架构

设计原则，读架构图前先记住这三条：

1. **单所有者意味着请求串行**：web 入口只有一个所有者会话，请求排队逐个执行；单轮内部的工具调用支持并发（`toolExecution: "parallel"`），危险调用仍各自过审批门。放弃了多会话吞吐，换来小机器上的确定性与低资源占用。
2. **持久先于投递**：任何回复先写进 SQLite 再经 SSE 送出；进程随时可以被杀，已完成轮次的历史不丢，重启后从 checkpoint replay。
3. **观测走旁路**：Langfuse trace 只记标识、长度、耗时与结果码，不碰正文与凭据——观测能力不以扩大敏感面为代价。

一条消息的路径：web 客户端请求（`/api/v1/messages`）→ `web.sqlite` 落盘 → 唯一所有者会话（常驻任务各有自己的会话）→ 记忆层组装上下文（core memory 来自 `$MEMORY_FS_DIR` 的记忆目录，只注入 `MEMORY.md`）→ 模型层调用提供商 → 工具层执行 → 回复落盘并经 SSE 送回；提醒、事件与定时任务作为 host message 写入同一份历史。

```mermaid
flowchart TB
  client["Web 客户端 / WebView"] --> http["Fastify HTTP + SSE<br/>EasyTier 私网 / CSRF Origin 防护 / 速率限制"]
  http --> store["web.sqlite<br/>请求队列 · 会话 · 历史"]
  store --> runtime["pi-durable Session（agent.sqlite）<br/>唯一所有者会话 + 每个常驻任务自己的会话"]
  runtime --> memory["记忆：working state + core memory<br/>MEMORY_FS_DIR 的 MEMORY.md"]
  runtime --> tools["常驻工具 / Web / MCP / 浏览器"]
  memory --> model["模型提供商"]
  tools --> runtime
  model --> runtime
  runtime --> saved["回复先落盘"]
  saved --> sse["SSE 事件 + 历史重读"]
  routines["提醒 / 事件 / 定时任务"] --> saved
```

观测是旁路：每个请求一条 Langfuse trace（`agent.request` → `llm.generation` / `tool.execution` / `registry.decision` / `loop_guard.*`），只记标识、长度、耗时与结果码，不记正文与凭据。

| 层 | 职责 | 主要文件 |
| --- | --- | --- |
| 入口与部署 | 组合接线、部署渲染、环境预检、发布清单 | `src/main.ts`、`src/deployment-*.ts`、`src/release-*.ts` |
| 入口 | web/http 是唯一入口：Fastify REST/SSE、EasyTier 私网直连无密码、请求队列与历史；主动投递（提醒、事件、定时任务）走共享的 `DeliveryChannel` | `src/http/`、`src/channel.ts`、`src/main.ts` |
| 运行时 | 基于 pi-durable 的 Session：durable 执行、checkpoint、replay 恢复；唯一的所有者会话，常驻任务各有自己的会话 | `src/agent.ts` |
| 记忆 | 归档、工作状态、压缩、上下文规划与快照、生命周期接入与记忆工具；core memory 是 `MEMORY_FS_DIR` 的普通目录，只注入 `MEMORY.md`；后台 dreaming 在私有 staging 副本里整理它，宿主目录快照是回滚路径 | `src/memory/`、`src/memory/fs/` |
| 工具 | 工具注册表（常驻 + deferred）、MCP 接入与 OAuth 凭据保管、connector 运行时 | `src/tools.ts`、`src/mcp*.ts`、`src/connectors/` |
| 模型 | 提供商注册表、声明文件解析、模型目录拉取与解析、启动前目录校验 | `src/providers.ts`、`src/provider-config.ts`、`src/provider-catalog.ts` |
| 配置 | `.env` 解析与严格校验（缺项/错项启动前失败） | `src/config.ts` |
| 存储 | 会话/checkpoint/记忆与投递状态，位于数据目录 | `agent.sqlite`、`web.sqlite`、`memory-fs/` |

数据目录：

| 路径 | 内容 |
| --- | --- |
| `agent.sqlite`（及 WAL） | 底座会话与执行恢复状态；记忆系统的 working 状态、周期快照投影与轮数计数 |
| `web.sqlite`（及 WAL） | web 请求队列、登录会话与历史（web 入口的唯一请求存储） |
| `memory-fs/` | core memory 目录：根目录 `MEMORY.md` 注入提示词，其它文件按需读取；`.aster/versions/` 保存宿主快照（回滚单元，保留最新 50 份） |
| `workspace/` | agent 的任务文件 |
| `mcp.json`（可选） | MCP server 配置 |
| `mcp-oauth/<server>.json`（可选） | 远程 MCP server 的 OAuth token，仅属主可读 |
| `providers.json`（可选） | 自定义模型提供商声明（地址与凭据变量名）；随数据目录一起备份 |

约束：同一数据目录只允许一个应用进程（镜像入口以 `flock` 互斥）。web 入口只有一个所有者会话，请求仍串行排队（工具调用在轮内并发执行），单个请求等待上限 5 分钟，超时向底座请求取消（外部副作用不保证可撤销）。

## 已验证与尚未验证

生产状态以所有者确认为准。下面的测试和 CI 数字以仓库里的记录为准。

**已有记录**

- 类型检查、离线测试和构建。2026-10-29 的 main 运行 [40826470475](https://github.com/NaoYUN77/Aster/actions/runs/40826470475)（提交 `07876f8`）中，Node job 为 235 项、227 过、0 失败、8 跳过。这 8 项是卷预检里需要 root 或单独 Docker 开关的用例；同一运行的镜像 job 另跑了对应检查（8 过 1 跳过，以及只读 WAL 1/1）。
- 最终镜像与单服务拓扑 6 项：Compose 边界、缺 provider key 时不回显凭据、同卷 `flock`、离线卷预检与整卷备份还原、容器日志不含合成凭据。脚本写明不覆盖真实渠道／模型链路，见 [CI 门禁](scripts/ci/README.md)。
- 记忆机制的离线验收，以及一次 DeepSeek 真实模型补测（28 次调用里 27 次前缀缓存命中，约 87%）。腾讯云 4 核、7680 MB 的机器在同一份记录里跑过验收测试和资源测量（峰值 RSS 约 136 MiB）。那是测试补测，不是部署验收。
- 启动配置在联网前拒绝未知提供商和未知模型 id；进程日志只打印本应用的配置／状态错误或错误码（`src/config.ts`、`src/main.ts`）。这是代码和测试里的行为，不是一份生产日志审计。
- 生产环境已部署在腾讯云服务器上并持续运行：早期为 Slack DM 入口，2026-11 起切换为 web-only 入口（EasyTier sidecar 双容器、无密码私网直连），包括真实往返、记忆落盘和容器重启恢复。生产日期与镜像 digest 的脱敏记录待补进仓库。

**仓库记录尚未覆盖**

- CI 里的真实渠道 → 模型 → 投递业务链。当前拓扑日志写的是 NOT COVERED。
- 镜像发布、签名和手动生产更新。没有 `release.yml` / `deploy.yml`；离线发布预检成功时仍标注 `productionAdmission: "not-evaluated"`。
- DeepSeek 以外的提供商的真实摘要与归档质量。

**已知限制**

- 回复已持久化但请求收尾未执行时进程被杀，该轮的轮数计数会永久滞后一轮（回复与状态一致，压缩评估点后移）。见 issue #26。
- 请求串行：一个进程一次只跑一条请求。长期繁忙时消息留在 web 请求队列中。
- `bash` 等工具不是沙箱。

## 快速开始

需要 Node.js 24.19.0+，以及可访问所选模型服务与 Web 工具的网络。传输边界是 EasyTier 私网（`network_name` + `network_secret`），首次启动自动生成并在日志输出配对链接与二维码。

```sh
npm ci
cp .env.example .env
# 填写 .env（见下）
npm run check
npm test
npm run build
npm start
```

开发运行用 `npm run dev`。测试全部离线（faux 模型 + 本地 SQLite），不调用收费模型或任何外部渠道。

`.env` 必填项：

- `MODEL_PROVIDER` / `MODEL_ID`：内置注册表内的提供商 id，或 `DATA_DIR/providers.json` 里声明的自定义 provider id，以及该提供商目录中的模型 id。写错时启动前报错并列出示例，不自动替换。
- 所选提供商对应的 API key（见下表；只要求当前所选的那个，其余留空不算缺项）。

| `MODEL_PROVIDER` | API key 变量 |
| --- | --- |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |
| `google` | `GEMINI_API_KEY` |
| `xai` | `XAI_API_KEY` |
| `mistral` | `MISTRAL_API_KEY` |
| `groq` | `GROQ_API_KEY` |
| `moonshotai`、`moonshotai-cn` | `MOONSHOT_API_KEY` |
| `minimax` | `MINIMAX_API_KEY` |
| `zai` | `ZAI_API_KEY` |
| `openrouter` | `OPENROUTER_API_KEY` |

注册表定义在 `src/providers.ts`。本应用只支持显式 API key 的提供商：不含 OAuth／订阅登录、云厂商环境凭据（Bedrock、Vertex）。自建的 OpenAI 兼容网关（包括按模型选择 `openai-completions`／`openai-responses`／`anthropic-messages`／`google-generative-ai` 四种协议）用 `DATA_DIR/providers.json` 声明，不需要改代码：`PROVIDERS_CONFIG` 可换路径，`MODEL_ID` 从声明或该网关的 `/models` 目录解析，凭据变量名由声明里的 `apiKeyEnv` 给出并与其他提供商走同一套必填与占位符校验。声明 provider 的启动预检会真的请求它的目录端点，因此该路径不再离线。

### 模型自动切换（MODEL_FALLBACKS）

`MODEL_FALLBACKS` 是逗号分隔的 `provider:model` 列表，按顺序排在 `MODEL_PROVIDER`/`MODEL_ID` 之后。留空表示关闭，请求路径与之前完全一致。可以跨 provider，也可以在同一网关内换模型；provider 可以是内置的，也可以是 `providers.json` 声明的。

- 启动时逐个校验：provider 必须存在，模型必须出现在该 provider 的目录里，fallback 的 context window 不得小于主模型，列表不得重复主模型、不得出现重复项；任何一项不合法都会让启动检查失败并报出变量名，不会静默跳过。
- 429、额度/账单耗尽、401/403/404（模型不可访问或缺席）、网络错误、超时、5xx：立刻换下一个模型，不再把 429 当普通限流重试。
- context overflow、内容审核、请求参数错误、调用方主动取消：不切换，原始错误照旧交给上层（overflow 仍由 compaction 处理）。
- `MODEL_REQUEST_TIMEOUT_MS` 默认 90000：单次模型请求超过 90 秒就换下一个。超时切换和错误切换一样会变成粘性选择。
- **切换成功后会话保持粘性**：后续请求直接从该 fallback 开始，主模型不再被重试；即使下一次请求时主模型已经恢复，也不会自动切回。选择写入 `DATA_DIR/model-selection.json`，进程重启后继续生效；启动日志会打印当前粘在哪个 fallback 上。
- 只有手动切回才会回到主模型：发 `$model primary`（或整句「切回主模型」「切回默认模型」），或删除 `DATA_DIR/model-selection.json`。选择在每次请求时重新读取，因此从另一个实例清除会立刻生效，不需要重启进程。粘性模型如果不在当前链里（例如 fallback 被删掉），启动时会告警并回到主模型。
- **对话框手动切换（`$model`，仅 owner）**：`$model` 查看当前模型与默认链；`$model list [opencode|commandcode]` 列出当前目录里可切的模型；`$model <model id>` 指定模型；`$model primary` 切回主模型。别名 `opencode`/`commandcode` 指向该供应商默认的 DeepSeek Flash。可切范围只有 OpenCode（`opencode-go/`）与 Command Code（`commandcode/`）目录中、应用能映射成聊天模型的 DeepSeek、GLM、Gemini Flash；速度变体（Fast / Ultra Fast / HighSpeed / UltraSpeed）不开放；id 每次按实时目录校验，不硬编码。命令由宿主机直接答复，不调用模型、不写 durable turn，因此当前模型不可用时也能切走；非 owner 发同样文字会被静默忽略。
- 手动指定同样是粘性的：写同一个 `model-selection.json`（`kind: "manual"`），跨请求、跨重启生效，直到再次 `$model primary` 或指定别的模型。选中模型 429/超时/不可访问时仍按默认链降级，并在该次回复末尾提示「（<选中的模型> 不可用，本次由 <实际模型> 回答）」；降级成功的实际模型记为自动粘性。用户未手动指定时的自动切换仍然完全静默。手动选中的纯文本模型收到图片请求时直接拒绝并说明，不会静默换模型。
- 切换只写进程日志（模型、原因、截断后的错误文本），自动切换不在聊天里提示；`$model` 主动切换回一行确认。整条链都失败时，聊天只显示「模型暂时不可用」，细节留在日志；全链失败不会清除已有的粘性选择。
- 跨模型重放历史时，会去掉上一家 provider/model 私有的 thinking 签名；图片请求不会切到只接受文本的 fallback；`maxTokens` 与 reasoning 参数按目标模型收窄。
- 关闭开关（`MODEL_FALLBACKS` 为空）时不会设置 90 秒请求超时，也不包装模型调用。

常用可选项（均有默认值，注释里的数字与 `src/memory/contracts.ts`、`src/config.ts` 一致，完整清单见 `.env.example`）：

- `DATA_DIR`：持久化数据目录，默认 `./data`（Docker 部署固定为 `/data`）。
- `WEB_OWNER_ID` / `WEB_PORT` / `WEB_HOST` / `WEB_ALLOWED_ORIGINS` / `WEB_SESSION_TTL_DAYS` / `WEB_STATIC_DIR` / `WEB_TRUST_PROXY`：web 入口的可选项，默认值见 `.env.example`。`WEB_OWNER_ID` 只是 agent 看到的内部 sender id，不是登录名。
- 旧版本的 `CHANNEL`、`TELEGRAM_*`、`SLACK_*`、`STYLE_LEARNING`、`DREAMING_REVIEW`、`DREAMING_TURNS` 不再读取；启动时只打印一次变量名提示，值不会出现在日志里。
- 记忆系统（working state、压缩、dreaming）始终启用，没有环境总开关；`MEMORY_*` 只配置预算与时区。旧版本遗留的 `MEMORY_ENABLED` 会被忽略，并在启动时按变量名提示一次。
- `MEMORY_FS_ENABLED` / `MEMORY_FS_DIR` / `MEMORY_FS_CORE_TOKENS`：core memory 的总开关（默认开）、记忆目录绝对路径（默认 `DATA_DIR/memory-fs`）与注入 `MEMORY.md` 的 token 预算（默认 4096，范围 256..65536）。
- `DREAMING_*`：后台记忆整理。`DREAMING_ENABLED`（默认 1，`MEMORY_FS_ENABLED=0` 时无可写目录，自动不跑）、`DREAMING_AT`（夜间触发时刻，`HH:MM` 24 小时制，按 `MEMORY_TIMEZONE` 解释，默认 `04:00`；每个本地日期最多一次，进程在该时刻之后启动会补触发当天一次）、`DREAMING_ON_COMPACTION`（压缩完成后也触发，默认 1）、`DREAMING_BEHAVIOR`（`auto-launch` 后台写 / `reminder` 只在下一次请求提示一行）、`DREAMING_DRY_RUN`（全流程但不应用，默认 0）、`DREAMING_TIMEOUT_MS`（整轮硬超时，覆盖模型调用与 apply，默认 120000）。旧版本的 `DREAMING_REVIEW` 与 `DREAMING_TURNS` 不再读取。
- `MCP_CONFIG`：MCP 配置文件路径，默认 `DATA_DIR/mcp.json`。
- `PROVIDERS_CONFIG`：自定义提供商声明文件路径，默认 `DATA_DIR/providers.json`；默认文件缺失表示没有自定义提供商。
- `DEEPSEEK_WEB_API_KEY`：可选；设置后启用内置 `web_search` 与 `web_fetch`，与模型 key 分开配置。
- `EXA_API_KEY`：可选；设置后启用内置 `exa_search`（Exa Search API），与模型 key 和其他 Web 凭据分开配置。免费账户每月 $10 credits，另有一次 $10 开户奖励；具体单价与边界见下方「内置 Web 工具」。

**三步开箱**（spec 02 EasyTier 组网）：

1. `docker compose up -d`——`easytier` sidecar 拥有网络命名空间兼作自建中继（11010 tcp/udp 是唯一公网端口，走加密组网协议，不承载业务 API），`personal-agent` 加入其命名空间、对宿主零暴露。首次启动自动生成高熵 network name/secret 持久化到数据卷，并把 `aster://pair` 配对链接与终端二维码打进日志（`docker compose logs personal-agent`）。部署在 NAT 后或多线主机时设 `ASTER_NET_PEER_URL=tcp://<公网IP>:11010` 让链接携带中继地址。
2. 客户端粘贴配对链接或扫码：桌面端/安卓端内嵌 EasyTier 无 TUN 节点（不占用系统 VPN 槽位），本地回环端口转发到服务端虚拟 IP。
3. 浏览器打开客户端提示的 `http://127.0.0.1:<本地端口>` 直接使用——无密码，私网成员资格即边界。泄露时删除数据卷里的 `pairing.json` 重启即可轮换（所有客户端需重新配对）。

旧版 `web-auth.json` 与 `npm run web:set-password` 已废弃：存在时启动打印一行提示后忽略。无鉴权不等于无防护——跨站 Origin 的写请求一律 403，非回环绑定必须显式 `ASTER_ALLOW_UNSAFE_BIND=1`。

## 记忆系统

每次请求的上下文分三区：A 区为稳定规则（系统提示与工具声明，保持不变以利用提供商前缀缓存）；B 区为周期快照（连续性摘要与 working 基线，只在压缩或重置正式生效时切换）；C 区为实时尾巴（近期原文与工具结果）。

| 工具 | 用途 |
| --- | --- |
| `working_read` / `working_update` | 读取 / 按预期版本更新当前任务状态 |

dreaming 的证据来自原始会话本身，不再落一份单独的每日归档：宿主从 durable 条目里生成 activity digest，覆盖所有 owner 会话自上次应用以来的用户/助手文本、工具调用名与参数摘要、工具结果和错误，按天分组；凭据形状的值（key/token/password/secret 等）在截断前先脱敏，绝不进入 digest；整体上限 8000 token，从最新一行往前整行裁剪。游标是条目 id 水位（`evidenceThrough`），不是日期字符串。

core memory 是 `$MEMORY_FS_DIR` 下的普通目录（不是 git 仓库；旧部署遗留的 `.git/` 不被读写）。只有根目录的 `MEMORY.md` 注入提示词，它只保留 `## Core`（少数必须每轮知道的事实）与 `## Index`（指向每个 note 的一行链接）；note 由 dreaming 自行决定数量与结构，用普通 `read` / `bash` 按需读取。agent 用现有的 `read`、`write`、`edit`、`bash` 直接编辑目录，宿主在每轮边界对脏树做一次目录快照并注明 actor（`owner` / `agent`），`.aster/versions/` 保留最新 50 份；`npm run memory -- history` 列出快照（只含元数据），`npm run memory -- restore <id>` 回滚到某一份，回滚本身也会把被替换的树留成快照。早期的 `workspace/MEMORY.md` 已退役。

### Dreaming

dreaming 是后台的记忆整理，不阻塞聊天：每个本地日期到了 `DREAMING_AT`（默认 04:00，按 `MEMORY_TIMEZONE` 解释）触发一次，压缩完成时按 `DREAMING_ON_COMPACTION` 也触发；进程在当天该时刻之后启动会补触发一次，同一本地日期不会跑第二次。触发只把任务入队，绝不等在回复路径上。进程内同一时刻最多一个 run，期间的再次触发合并成一个 pending，不排队。

```mermaid
flowchart LR
  ev["证据（已脱敏 · 有水位）<br/>durable 历史 + activity digest"] --> dream["后台子代理整理<br/>私有 staging 副本<br/>只许 read/write/edit/bash"]
  dream --> check["布局检查<br/>MEMORY.md 只含 Core + Index<br/>索引与文件互证"]
  check --> apply["逐文件 compare-and-swap<br/>live 与基线有冲突则整轮丢弃"]
  apply --> snap["宿主快照 .aster/versions<br/>保留 50 份 · restore 一键回滚"]
  style dream fill:#5c4ee5,color:#fff
  style apply fill:#2d7d46,color:#fff
```

一次 run 的流程：

1. 先对 live 树拍一份 pre-run 快照，再把 live 复制成私有 staging 副本，路径在 `$DATA_DIR/dreaming/staging/<runId>`（不在记忆目录里，也永远不会被注入或渲染）。证据里出现的 live 绝对路径在进入提示词前全部改写为指向该副本，从根上断掉「模型拿着 live 路径直写」的原缺陷路径。
2. 后台子代理只用 `read` / `write` / `edit` / `bash` 在 staging 副本里整理文件，可改 `MEMORY.md` 和副本内任意文件；指令明确禁止读写副本之外的任何路径、禁止运行 git。输入是最近若干轮 owner 对话，加上上次应用以来的 activity digest（按天分组、已脱敏、整行裁剪）。复用主模型链。
3. 布局检查在 staging 副本上进行：`MEMORY.md` 必须只含 `## Core`（必须进入每轮提示的少数事实）与 `## Index`（每个 note 一行链接）；每个 note 都必须被索引，每个索引链接都必须指向存在的文件，越界链接直接拒绝。不满足时整轮丢弃，原因 `layout-invalid`。
4. 应用是逐文件的 compare-and-swap：宿主扫描 live 与 staging、与 pre-run 基线做 diff；dream 改过的文件若 live 已被别人改过，整轮丢弃（原因 `conflict`），live 一个字节都不动，永远不做合并。若 live 的漂移落在 dream 改动之外的文件上、且期间没有任何宿主快照（owner 轮边界），说明 run 越过副本直接写了 live：立即从 pre-run 快照恢复 live（被替换的树留成 `pre-restore` 快照，泄露的字节有据可查），整轮丢弃，原因 `live-modified`。
5. 超时是**整轮**的：`DREAMING_TIMEOUT_MS` 从 run 开始计时，模型调用、staging 建立与清理、apply 共用同一个 signal，到点统一按丢弃处理并清掉计时器。
6. `DREAMING_DRY_RUN=1` 跑完整流程（含布局检查）但不应用；当晚同样只算一次，第二天或下一次压缩才会再触发。

状态在记忆目录 `.aster/dreaming.json`：`lastNightlyDate`（已触发过的本地日期，用于同日去重）、`reminderTurns`、`lastRun`、`lastAppliedSnapshot`（应用时的 pre-apply 快照 id，即撤销点）、`failure`、`evidenceThrough`（条目 id 水位）。旧状态文件里的 `turnsSinceApply`、`archiveThrough` 会被忽略；git 时代的 `commit` / `lastAppliedCommit` 会被读作快照 id，升级不丢撤销点。下一次 run 从 durable 历史开头重新读一遍（受 20000 条扫描上限与 8000 token 裁剪约束），之后写入 `evidenceThrough`。`DREAMING_BEHAVIOR=reminder` 时不下发任何后台任务，只在到了 `DREAMING_AT`（或压缩完成）后于下一次 owner 请求里附一行「memory review due」，同一本地日期只提示一次。模型瞬时失败重试一次，再失败记录并按失败次数退避，不无限重试；夜间触发、压缩触发与 reminder 共用同一个单例 runner、同一个 pending 合并与同一套退避。启动时 runner 会清理崩溃残留：删除 `$DATA_DIR/dreaming/staging/` 下的所有残留副本。

查看状态：`npm run dreaming -- status`（只读，不打印消息正文或凭据）。日志事件为 `dreaming.trigger` / `dreaming.run.start` / `dreaming.run.layout` / `dreaming.run.live`（run 越过副本写了 live，已恢复）/ `dreaming.run.applied` / `dreaming.run.discarded` / `dreaming.run.failed`，只含 runId、动作、状态、计数与耗时。回滚记忆：`npm run memory -- history` 列出快照，`npm run memory -- restore <id>` 恢复某一份。

## 内置工具与能力一览

完整手册（每个工具的权限、`replay` 语义、启用条件与安全边界）见 [docs/tools.md](docs/tools.md)。治理模型：常驻工具直接向模型声明；连接器与 MCP 工具默认 deferred，经 `tool_search` 按 BM25 发现后调用；`read`/`write` 权限分级；危险 shell、越界写、越权调用统一挂起等所有者批准。内置工具用底座 `defineTool` 注册，名称冲突在注册时直接拒绝；`bash` 不是文件系统沙箱，生产环境应跑低权限容器（compose 默认 `cap_drop: ["ALL"]` + `no-new-privileges`）。

| 分类 | 工具 | 启用条件 / 边界 |
| --- | --- | --- |
| 文件与 Shell | `bash` `read` `write` `edit` `current_time` | 始终启用；危险命令与越出工作区的写入需 owner 审批 |
| 工作记忆 | `working_read` `working_update` | 始终启用 |
| Web 搜索与抓取 | `web_search` `web_fetch` `exa_search` | 分别需 `DEEPSEEK_WEB_API_KEY` / `EXA_API_KEY`；共享并发门，SSRF 防护 |
| 浏览器（10 个 `browser_*`） | `browser_navigate` `browser_snapshot` `browser_click` `browser_type` `browser_press_key` `browser_scroll` `browser_wait` `browser_tabs` `browser_screenshot` `browser_request_human_help` | 只授予子代理；compose 内置按需 Chromium sidecar，平时 ~10MB、180s 空闲自动停，登录态持久化；验证码/扫码可真人接管 |
| 常驻任务 | `routine_create` `routine_list` `routine_pause` `routine_resume` `routine_delete` `routine_run_now` | `ROUTINES_ENABLED`（默认开） |
| 提醒 | `reminder_create` `reminder_list` `reminder_cancel` | `REMINDERS_ENABLED`（默认开） |
| 事件追踪 | `watch_create` `watch_list` `watch_stop` `watch_digest` | `WATCHERS_ENABLED`（默认开）；feed/X/GitHub watcher |
| 技能 | `skill_list` `skill_load` | `SKILLS_ENABLED`（默认开） |
| 子代理 | `spawn_subagent` `spawn_subagents` `wait_subagent` `cancel_subagent` | 始终启用；只读并发池 + 写锁串行，默认 15min 超时 |
| 凭据与 HTTP | `request_secret_injection` `list_available_secrets` `http_request` `tool_search` | 始终启用；`{{secret:...}}` 盲注句柄，明文永不进模型上下文，按允许域注入 |
| 连接器（63 个） | `connector_list` + GitHub/Gmail/Outlook/Linear/Notion/Google Calendar/Google Drive/飞书/Slack/Discord/Spotify 读写工具 | `CONNECTORS_ENABLED`（默认开）；UI 内 OAuth 授权，凭据服务端注入 |
| MCP | `mcp__<server>__<tool>`（动态注册） | `DATA_DIR/mcp.json`；远程 server 的 OAuth 走 `npm run mcp:auth` |

内置工具合计 **106 个**（34 常驻 + 72 deferred/按需），外加按 `mcp.json` 动态注册的 MCP 工具。

## 常驻任务

常驻任务（standing task）是宿主按计划发起的一次 agent 运行，不需要你先说话。用聊天创建即可："以后每天 8 点帮我做早报" → `routine_create`。两种模式：

| 模式 | 行为 | 成本 |
| --- | --- | --- |
| `agent` | 在任务自己的会话里跑一次完整 agent，把结果发给你 | 每次一次模型调用 |
| `notify` | 直接发送模板文本，支持 `{{date}}`、`{{time}}`、`{{title}}` | 零模型调用 |

调度支持 `daily`（`at`）、`weekly`（`days` + `at`）、`every`（`every_minutes`，可带 `from`/`to` 窗口），时间按任务时区（默认 `Asia/Shanghai`）的墙上时间解释。日程在领取时先推进再执行，同一时间槽只会运行一次；停机错过超过 6 小时的槽位记为 `skipped` 而不是补跑。失败只对超时、未作答、截断和空回复重试一次，间隔 120 秒；进程中断的运行标记为失败，不会自动重放。

每个任务有独立会话、独立工作目录和独立长期记忆（`memory/routines/<id>`），不会污染主人的上下文。`delivery=report` 时，模型回复 `NO_REPORT` 表示无事可报，宿主动不发消息。

管理工具：`routine_list`、`routine_pause`（`all=true` 即聊天里的总开关）、`routine_resume`、`routine_delete`、`routine_run_now`。环境层还有一个急停：`ROUTINES_PAUSED=1`，调度器不领取任何任务。每日 21:00（`ROUTINES_SUMMARY_TIME`）发一条用量摘要，agent 运行数超过近 7 天日均 3 倍且不少于 5 次时额外告警；`ROUTINES_MAX_RUNS_PER_DAY` 默认 0（不设硬上限），设为正数才启用硬停止。

事件触发（GitHub、RSS → 任务）属于第二批，本批只交付定时类。

## 部署与运维

生产形态是单个 Docker 服务。镜像构建、Compose、卷备份与还原、维护命令、上线判定见 [部署与运维手册](scripts/deploy/README.md)。结果未知的投递如何核查和补发见该手册。

凭据只经部署环境提供。应用只做存在性与形状校验，不把秘密写入工具参数或 durable 状态。


### 内置 Web 工具

`web_search`、`web_fetch` 与 `exa_search` 直接通过 Aster 的工具注册表执行，不需要 `mcp.json` 或额外进程。设置独立的 `DEEPSEEK_WEB_API_KEY` 并重启后 `web_search` 与 `web_fetch` 同时注册；设置 `EXA_API_KEY` 后注册 `exa_search`。两组凭据互不影响，未配置的那一组工具不向模型声明。Search 返回来源与摘要，Fetch 返回规范化标题和 Markdown 正文，`exa_search` 返回来源、snippet、发布时间，以及供应商关于结果如何生成的 notice。

三项工具按只读权限治理，但远端调用可能计费，因此不可自动重放。它们共享最多 4 个正在执行的请求（主会话与子代理共用），排队上限 16 条、单次等待上限 30 秒；两个 Search 的上游响应限 256 KiB、Fetch 限 512 KiB，模型可见结果限 24 KiB；搜索最多 10 条结果。Exa 免费账户每月 $10 credits、另有一次 $10 开户奖励（不绑卡），`exa_search` 固定 `type:"auto"` 且结果上限 10 条，以匹配其基础价。Fetch 会拒绝凭据 URL、IP literal、localhost／常见内部域名和自定义端口；这些本地检查不构成对供应商远端 DNS、重定向或 SSRF 行为的保证。供应商契约、价格与详细边界以本节为准；三项工具的真实 key 端到端验证尚未完成。

## 开发

```sh
npm run check   # 类型检查
npm run build   # 构建
npm test        # 全量离线测试
```

## 文档

- [内置工具与能力手册](docs/tools.md)：全部 79 个内置工具 + MCP 的启用条件、权限与安全边界
- [部署与运维手册](scripts/deploy/README.md)：镜像交付、Compose、卷备份与还原、维护命令、上线判定
- [CI 门禁](scripts/ci/README.md)
- [技术栈与版本基线](CLAUDE.md)

## 许可

从替换本仓库 `LICENSE` 的这次变更起，Aster 的第一方源代码与文档按 **GNU Affero General Public License v3.0 only** 提供（SPDX：`AGPL-3.0-only`）。完整、未经修改的许可文本见 [LICENSE](LICENSE)。不授予“或任何后续版本”的权利。

在这次变更之前已经发布的历史（包括当时以 Apache License 2.0 提供的提交，以及预览版本 `v0.1.0-frontend-preview`、`android-preview-20261117-454d073`、`android-preview-20261118-f7924ce`）仍按 Apache-2.0 可用。这次变更不撤销那些已经给出的许可。

第三方组件保留各自的许可。Gradle Wrapper（`web/android/gradlew`、`web/android/gradlew.bat` 与 `gradle-wrapper.jar`）仍是 Apache-2.0；依赖锁文件里记录的是依赖自己的许可，不改写成 AGPL。
