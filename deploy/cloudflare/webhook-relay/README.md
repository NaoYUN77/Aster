# aster-webhook-relay

Aster 跑在 EasyTier 私网里（零公网 HTTP 端口），第三方 Webhook 无法直接送达。本 Worker 是一个
轻量「公网事件信箱」：外部生产者把签名后的 Webhook POST 进来，事件落进 SQLite-backed
Durable Object 持久化队列；Aster 侧通过 `src/runtime/triggers/webhook-pull.ts` 出站长轮询拉取，
持久化成功后回执 `ack` 删除——严格 at-least-once，VPS 停机不丢事件。

零第三方运行时依赖：TypeScript 源码 + `wrangler.toml`，无 npm 运行时包。

## 端点

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/health` | 无 | 存活探针 |
| `POST` | `/in/:hookId` | `X-Hub-Signature-256` 或 `X-Aster-Signature`（`sha256=<hex>`，HMAC-SHA256 over 原始 body） | 校验签名 → 写入 Durable Object → `200 {ok,id}`；体上限 256 KiB |
| `GET` | `/v1/inbox/pull?waitMs=&limit=` | `Authorization: Bearer <RELAY_PULL_TOKEN>` | 长轮询（≤55s），返回 `{events:[{id,hook_id,event,delivery_id,received_at,payload}]}` |
| `POST` | `/v1/inbox/ack` | 同上 | body `{ids:[...]}` → `{acked:n}`，删除已确认行 |
| — | `scheduled()` | — | 可选 Cron Trigger：清理过期行 + 投递 `time.cron` 心跳（`CRON_HEARTBEAT=1`） |

`hookId` 规则：`^[a-z0-9][a-z0-9_-]{0,63}$`；未配置密钥的 hook 直接 404。

## 部署（约 1 分钟）

```bash
cd deploy/cloudflare/webhook-relay
npm install                       # 装 wrangler + workers-types（dev only）
export CLOUDFLARE_ACCOUNT_ID=<你的账号 id>
npx wrangler login                # 或 CLOUDFLARE_API_TOKEN
```

配置密钥（值不提交）：

```bash
# 每个 hook 一个 HMAC 密钥的 JSON map
npx wrangler secret put HOOK_SECRETS
# 粘贴形如: {"github":"<随机 32+ 字符>","feishu":"<另一随机值>"}

npx wrangler secret put RELAY_PULL_TOKEN   # Aster 拉取用的 Bearer token
npx wrangler deploy
```

可选心跳：把 `wrangler.toml` 里的 `[triggers] crons` 取消注释并将 `CRON_HEARTBEAT` 改为 `"1"`。

## 第三方侧配置

- **GitHub**：仓库/组织 Webhook → Payload URL `https://<worker>.workers.dev/in/github`，
  Content type `application/json`，Secret 填 `HOOK_SECRETS` 里 `github` 对应值。Worker 自动读
  `X-Hub-Signature-256`、`X-GitHub-Event`、`X-GitHub-Delivery`。
- **飞书 / Slack / Linear / Notion / 通用**：建一个 hookId（如 `feishu`），对请求体计算
  `HMAC-SHA256(secret, rawBody)` 后以 `X-Aster-Signature: sha256=<hex>` 发送；事件名经
  `X-Aster-Event`（缺省 `generic`）、上游幂等 id 经 `X-Aster-Delivery` 传入。

## Aster 侧对接

`webhook-pull.ts` 的 `WebhookInboxClient` 指向本 Worker：

```text
GET  <relay>/v1/inbox/pull?waitMs=25000   Authorization: Bearer <RELAY_PULL_TOKEN>
→ 每个 delivery 先 onEvent()（写 SQLite trigger_events，dedupe_key 去重）
→ 成功后 POST <relay>/v1/inbox/ack {ids:[...]}
```

崩溃发生在 persist 与 ack 之间时，relay 会重投；`dedupe_key` UNIQUE 让重投静默去重——
不丢事件，也不重复投递。

## 与 broker 的关系

`deploy/cloudflare/broker/` 是连接器密钥托管 Worker（Cloudflare Access + JWT + AES-GCM vault），
与本目录完全独立：不共享代码、绑定或部署。本 relay 不持有 OAuth token，只暂存已签名的事件体。
