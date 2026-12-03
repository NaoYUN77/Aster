# Aster 内置工具与能力手册

本文档逐个列出源码中**真实注册**的全部内置工具，来源为 `src/` 下各 `defineTool` / `defineExtension` 调用点（`src/tools.ts`、`src/web-tools.ts`、`src/skills.ts`、`src/reminders.ts`、`src/routines/tools.ts`、`src/watchers/tools.ts`、`src/memory/working-tools.ts`、`src/subagents/tools.ts`、`src/secrets/tools.ts`、`src/connectors/tools.ts`、`src/browser/tools.ts`、`src/mcp.ts`）。只写代码里存在的东西；启用条件以 `src/config.ts` 为准。

## 治理模型（读懂下表的前置）

| 概念 | 含义 |
| --- | --- |
| Tier-1 常驻 | 每轮请求都向模型声明的工具 |
| Tier-2 deferred | 声明不进常规上下文，模型先用 `tool_search` 搜索再调用（连接器全部 provider 工具与所有 MCP 工具默认如此） |
| `authz` | `read` 只读（受限子代理可用）/ `write` 写操作（需要 owner 权限） |
| `replay` | `safe` 可安全重放 / `unsafe` 崩溃恢复后不自动重放（副作用可能计费或不可撤销） |
| 审批门 | 危险 shell 模式（`rm -rf`、`sudo` 等）、越出工作区的写入、受限越权调用会挂起等待所有者批准（ADR 0006）；无人值守的 routine/dreaming 运行里一律直接拒绝 |
| 并发执行 | 主会话 `toolExecution: "parallel"`，同一轮的多条工具调用并发执行；敏感调用由 durable 审批门各自排队挂起 |

## 1. 核心文件与 Shell 工具（底座 `CodingTools`，始终启用）

| 工具 | 说明 | 权限与安全边界 |
| --- | --- | --- |
| `bash` | 在工作目录执行 shell 命令 | `write`；危险模式（rm -rf、sudo、dd、chmod 系统路径等）触发 owner 审批；非沙箱，生产请跑低权限容器 |
| `read` | 读文件（文本/图片） | `read`；`replay: safe` |
| `write` | 写文件 | `write`；越出当前会话工作目录需审批 |
| `edit` | 精确字符串替换编辑 | `write`；同 write 边界 |
| `current_time` | 返回 ISO 8601 UTC 当前时间 | `read`；`replay: safe` |

宿主侧钩子（非模型工具，但对所有工具生效）：`approvals-gate`（ADR 0006 审批挂起）、`loop-guard`（重复调用警告/熔断）、`fit-images`（图片压缩注入）。

## 2. 记忆与上下文管理

| 工具 | 说明 | 启用条件 |
| --- | --- | --- |
| `working_read` | 读取当前 working state（活动任务、进度、阻塞、偏好 + 可引用的 evidence entry id） | 始终启用（记忆系统无总开关） |
| `working_update` | 按 expectedRevision + evidence 更新 working state；幂等，重复调用不重复生效 | 始终启用 |

相关机制（非工具）：
- **MemFS 核心记忆**：`MEMORY_FS_DIR`（默认 `DATA_DIR/memory-fs`）是普通目录，只注入根 `MEMORY.md` 到提示词尾部；其它文件 agent 用普通 `read`/`bash` 按需读。宿主每轮边界做目录快照（`.aster/versions/` 保留 50 份，`npm run memory -- restore <id>` 回滚）。
- **Dreaming 夜间整理**：默认 `DREAMING_AT=04:00`（`MEMORY_TIMEZONE`）在隔离 staging 副本整理记忆、逐文件 compare-and-swap 应用；`DREAMING_ENABLED` / `DREAMING_ON_COMPACTION` / `DREAMING_BEHAVIOR` / `DREAMING_DRY_RUN` / `DREAMING_TIMEOUT_MS` 可调。
- **64K 软上下文上限**：`MEMORY_SOFT_CONTEXT_CAP_TOKENS`（默认 65536，范围 1024..1048576）限制活跃上下文，超限将成批折叠旧工具输出。
- **压缩**：memory-compaction 钩子按预算（`MEMORY_BACKGROUND_TARGET_TOKENS` 等）压缩历史。

## 3. 内置联网搜索与网页抓取（`src/web-tools.ts`）

| 工具 | 说明 | 启用条件 | 边界 |
| --- | --- | --- | --- |
| `web_search` | DeepSeek 网页搜索，返回来源 URL + 摘要 | `DEEPSEEK_WEB_API_KEY` 已设置 | `read` + `replay: unsafe`；共享并发门：主+子代理最多 4 并发、排队上限 30s/16 条；查询 ≤128 字符、结果 ≤10 条、上游响应 ≤256 KiB |
| `web_fetch` | 抓取单个公开网页，返回标题 + Markdown 正文 | `DEEPSEEK_WEB_API_KEY` | 同上并发门；拒绝凭据 URL、IP literal、localhost/内部域名与自定义端口；上游 ≤512 KiB、输出 ≤24 KiB |
| `exa_search` | Exa 搜索：排名 URL + snippet + 发布日期 + notice | `EXA_API_KEY` | 同上并发门；固定 `type:"auto"`、结果 ≤10 条 |

三组凭据相互独立，未配置的那组工具完全不向模型声明。按 `read` 治理但远端计费，故 `replay: unsafe`。

## 4. 内置按需浏览器子代理工具（`src/browser/tools.ts`）

浏览器通过 CDP 驱动 sidecar Chromium（compose 内置 `browser` 服务，Xvfb headful 1280×800）。**平时零 Chromium 内存**：sidecar 只有 ~10MB Node 控制器常驻，`AGENT_BROWSER_CONTROL_URL` POST /start 才拉起；`BROWSER_IDLE_STOP_MS`（默认 180000）空闲自动停。登录态/Cookie 持久化在 `personal-agent-browser` 卷。

这 10 个工具**不在主会话声明**：由 `spawn_subagent` 的 `tools`/`extraTools` 显式授予子代理，经会话管理器独占 lease 排队。

| 工具 | 说明 | 权限 |
| --- | --- | --- |
| `browser_navigate` | 导航到 http(s) URL（SSRF 防护：拒绝回环/私网/非 web scheme） | `write` |
| `browser_snapshot` | 紧凑元素视图 @e1..@eN（role/name/坐标），每次导航或 DOM 变化后重拍 | `read` |
| `browser_click` | 按 @eN ref 或坐标点击（拟人轨迹） | `write` |
| `browser_type` | 聚焦输入；支持 `{{secret:<id>:<field>}}` 盲注句柄——仅在页面 host 匹配凭据允许域时服务端解析，输出全部掩码 | `write` |
| `browser_press_key` | 按键/组合键（Enter、Tab、Control+A…） | `write` |
| `browser_scroll` | 滚动（拟人惯性） | `write` |
| `browser_wait` | 等页面稳定（≤30s） | `read` |
| `browser_tabs` | list/switch/new/close 标签页 | `write` |
| `browser_screenshot` | 视口或整页 JPEG 截图 | `read` |
| `browser_request_human_help` | 扫码登录/短信验证码/CAPTCHA/人工登录真人接管；挂起超时并返回 `{action, code?}` | `write` |

凭据永不进模型上下文：一律走 `request_secret_injection`/`list_available_secrets` 拿 `{{secret:...}}` 句柄，由 `browser_type`/`http_request` 在宿主侧按域校验后注入；页面回显的凭据在返回前被擦除为 `[REDACTED_SECRET]`。

## 5. 常驻任务、提醒与事件追踪

| 工具 | 说明 | 启用条件 |
| --- | --- | --- |
| `routine_create` | 创建常驻任务：`daily`/`weekly`/`every` 调度，`agent`（跑一次完整 agent）或 `notify`（零成本模板文本）模式 | `ROUTINES_ENABLED=1`（默认开） |
| `routine_list` | 列出本会话常驻任务（状态/调度/上次运行/错误） | 同上 |
| `routine_pause` | 按 id 暂停，或 `all=true` 暂停全部 | 同上 |
| `routine_resume` | 恢复暂停的任务 | 同上 |
| `routine_delete` | 删除任务及其历史 | 同上 |
| `routine_run_now` | 立即排队一次运行 | 同上；`ROUTINES_PAUSED=1` 时拒绝 |
| `reminder_create` | 一次性提醒（ISO 8601 `trigger_at` + IANA `timezone`） | `REMINDERS_ENABLED=1`（默认开）；上限 `REMINDERS_MAX_PENDING=100`、`REMINDERS_MAX_PER_HOUR=20`、`REMINDERS_MAX_HORIZON_DAYS=366` |
| `reminder_list` | 列出活动提醒（`include_finished` 含历史） | 同上 |
| `reminder_cancel` | 取消 pending 提醒 | 同上 |
| `watch_create` | 建 watcher：`feed`/`x`（RSS/Atom URL）、`github_run`、`github_pr`、`github_events`；`deliveryMode=triage`（默认，只读子代理判定 notify/digest/suppress）或 `direct` | `WATCHERS_ENABLED=1`（默认开）；`WATCHERS_MAX_ACTIVE=20`、feed 轮询 `WATCHERS_FEED_INTERVAL_SEC=600`、X `WATCHERS_X_INTERVAL_SEC=900` |
| `watch_list` | 列出 watcher 与下次检查时间 | 同上 |
| `watch_stop` | 停止 watcher | 同上 |
| `watch_digest` | 查看（`list`）或立即推送（`flush`）每日 digest 队列 | 同上 |

目标地址由宿主解析：feed/X 必须是公开 http(s) URL（拒绝凭据、IP literal、localhost/内部域名、自定义端口）；GitHub watcher 需要 `WATCHERS_GITHUB_TOKEN`（可选）与 relay 配置（`WATCHERS_RELAY_URL` + `WATCHERS_RELAY_TOKEN` 必须同设）。

## 6. 技能、子代理、MCP、连接器与凭据隔离

| 工具 | 说明 | 启用条件/边界 |
| --- | --- | --- |
| `skill_list` | 列出已安装技能（名称+一行描述） | `SKILLS_ENABLED=1`（默认开）；技能目录 `SKILLS_DIR`（默认 `DATA_DIR/skills`） |
| `skill_load` | 按名加载技能正文进上下文（唯一让正文进 context 的途径） | 同上；`replay: unsafe` |
| `spawn_subagent` | 派生有界子代理（一次性 SQLite 会话）：`mode=wait`/`background`，`kind=readonly`（并发池、只读、无审批）或 `write`（单写锁串行、保留审批门）；省略 `tools` 时给核心常驻工具 + `tool_search`；`extraTools` 提权特定工具 | 始终启用（web 入口）；并发上限 6、队列上限 20、默认超时 15min |
| `spawn_subagents` | 一次调用批量派生 ≤12 个只读分支，聚合返回 | 同上 |
| `wait_subagent` | 等待后台子代理收结果（超时不丢结果、不取消仍在跑的） | 同上 |
| `cancel_subagent` | 取消运行中的子代理并回收存储 | 同上 |
| `tool_search` | BM25 搜索 deferred 工具元数据并临时暴露下一轮调用 | 存在 deferred 工具时自动注册（有连接器或 MCP 即存在） |
| `request_secret_injection` | 请所有者经安全注入对话框提供凭据；只返回 `{{secret:<id>:<field>}}` 句柄，永不返回明文 | `write`；始终启用；可声明 `usage`（browser/http/both）与允许域 |
| `list_available_secrets` | 列出 vault 里已有凭据的元数据（id/用途/允许域/字段键，无 plaintext） | `read`；始终启用 |
| `http_request` | 治理化 HTTP 客户端：URL/headers/body 可嵌入 `{{secret:...}}` 句柄，宿主侧按目标 hostname 校验允许域后才注入；SSRF 防护；响应中的凭据回显擦除为 `[REDACTED_SECRET]` | `write`；始终启用 |
| `connector_list` | 列出连接器定义与本 owner 的授权状态（永不返回凭据） | `read`；`CONNECTORS_ENABLED=1`（默认开）；Tier-1 常驻 |
| `mcp__<server>__<tool>` | 每个已连接 MCP server 的工具，按 `mcp.json` 注册，重名自动 hash 后缀 | `untrusted`、`write`（可用 `tools.<name>.authz` 声明 `read`）；deferred；server 掉线时调用返回 `TOOL_UNAVAILABLE`；`mcp.json` 的 `tools.<name>.pin=true` 可钉成常驻（预算 `residentToolBudgetTokens`，默认 8192） |

### 连接器 provider 工具（全部 deferred，经 `tool_search` 发现）

`CONNECTORS_ENABLED=1` 时注册。OAuth 连接在客户端 UI 里授权（github / gmail / outlook / linear / notion / google_calendar / google_drive / feishu / slack / discord / spotify），另支持 `mcp_stdio` 本地连接器（命令须经 `CONNECTOR_STDIO_ALLOWLIST` 白名单）。调用时凭据由服务端注入上游，工具参数/结果/错误里不出现凭据。

| Provider | 读工具（`read`） | 写工具（`write`，触发审批门评估） |
| --- | --- | --- |
| GitHub | `connector_github_list_repositories`、`connector_github_list_issues`、`connector_github_get_issue` | `connector_github_create_issue`、`connector_github_comment_issue`、`connector_github_update_issue` |
| Gmail | `connector_gmail_search_messages`、`connector_gmail_get_message` | `connector_gmail_send_message`、`connector_gmail_create_draft`、`connector_gmail_modify_labels` |
| Outlook | `connector_outlook_list_messages`、`connector_outlook_search_messages`、`connector_outlook_get_message` | `connector_outlook_send_message`、`connector_outlook_reply_message`、`connector_outlook_update_message` |
| Linear | `connector_linear_list_issues`、`connector_linear_search_issues`、`connector_linear_get_issue` | `connector_linear_create_issue`、`connector_linear_update_issue`、`connector_linear_comment_issue` |
| Notion | `connector_notion_search`、`connector_notion_get_page` | `connector_notion_create_page`、`connector_notion_append_blocks` |
| Google Calendar | `connector_google_calendar_list_events`、`connector_google_calendar_get_event` | `connector_google_calendar_create_event`、`connector_google_calendar_update_event` |
| Google Drive | `connector_google_drive_search_files`、`connector_google_drive_get_file` | `connector_google_drive_create_file`、`connector_google_drive_update_file` |
| 飞书 | `connector_feishu_list_chats`、`connector_feishu_get_messages`、`connector_feishu_read_doc`、`connector_feishu_list_events` | `connector_feishu_send_message`、`connector_feishu_update_message`、`connector_feishu_create_doc`、`connector_feishu_update_doc`、`connector_feishu_create_event`、`connector_feishu_update_event` |
| Slack | `connector_slack_list_channels`、`connector_slack_get_messages` | `connector_slack_send_message`、`connector_slack_update_message`、`connector_slack_delete_message` |
| Discord | `connector_discord_list_guilds`、`connector_discord_list_channels`、`connector_discord_get_messages` | `connector_discord_send_message`、`connector_discord_update_message`、`connector_discord_delete_message` |
| Spotify | `connector_spotify_search`、`connector_spotify_get_playback`、`connector_spotify_list_playlists` | `connector_spotify_control_playback`、`connector_spotify_create_playlist`、`connector_spotify_update_playlist` |

### MCP 接入

- 配置文件 `DATA_DIR/mcp.json`（`MCP_CONFIG` 可换路径）：stdio 与 HTTP 两种 transport。
- 运行时经 `GET/POST/PATCH/DELETE /api/v1/mcp/servers`、`/api/v1/mcp/servers/import`、`/api/v1/mcp/servers/test` 增删改查并原子写盘热重载，广播 `mcp.changed`，无需重启。
- 远程 HTTP server 的 OAuth 走 `npm run mcp:auth`（或 web UI），token 存 `mcp-oauth/<server>.json`（属主 0600）。
- 连接失败不阻塞启动：server 标记 unavailable，其工具调用返回固定错误码；恢复后自动重连并刷新声明。
- 子代理可继承 MCP 工具（经 `extraTools` 提权）；`mcp_stdio` 本地连接器的命令白名单由 `CONNECTOR_STDIO_ALLOWLIST` 限定。

### Skills 管理

- `GET /api/v1/skills`、`GET /api/v1/skills/:name`、`POST /api/v1/skills/reload`、`DELETE /api/v1/skills/:name`：技能索引的查看、热重载与安全移除（realpath 限定在 skills 根目录内），广播 `skills.changed`。

### 连接器 OAuth 应用配置

- `GET/PUT /api/v1/connectors/:provider/oauth-config`：查看（脱敏）与保存各 provider 的 OAuth 应用凭据；存入数据目录加密文件（0600），优先于环境变量/secret 文件。
- `POST /api/v1/connectors/:provider/oauth/complete`：粘贴浏览器回调 URL（或 `{code,state}`）手动完成授权，与系统回调同一换票路径。

## 统计

| 分类 | 常驻 | deferred/按需 | 合计 |
| --- | --- | --- | --- |
| 核心文件与 Shell | 5 | — | 5 |
| 工作记忆 | 2 | — | 2 |
| Web 搜索/抓取 | 最多 3 | — | 3 |
| 浏览器（子代理授予） | — | 10 | 10 |
| 常驻任务/提醒/事件 | 13 | — | 13 |
| 技能/子代理/凭据/tool_search | 10 | — | 10 |
| 连接器 | 1 | 62 | 63 |
| MCP | 按 pin | 按配置 | 动态 |
| **内置合计** | **34**（tool_search/connector_list 按条件注册） | **72 + MCP** | **106 + MCP** |
