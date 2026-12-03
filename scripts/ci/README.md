# CI 运行入口

镜像与拓扑验收的正文见 [部署与运维手册](../deploy/README.md) 第 10 节（CI）。

## 流水线覆盖

`ci.yml` 按生态系统分 job，全部并行、互不共享状态——哪个 job 红就是哪个子系统坏：

| job | 覆盖 |
| --- | --- |
| `changes` | 纯 git 路径变更分流：PR 仅运行受影响的子系统，`push` 到 `main` / `merge_group` / 手动触发跑全量 |
| `node` | 3 分片并行执行后端类型检查、离线测试全量（`test/*.test.ts`）与构建 |
| `web` | 前端 vitest 全量（msw 拦截、离线）、`tsc --noEmit` + vite 构建 |
| `broker` | connector broker（Cloudflare Worker）双 tsconfig 类型检查、单测，以及 `wrangler dev --local` 起真实 workerd + Durable Object 的集成测试（凭据全部伪造成生，不触达外部 provider） |
| `android` | `web/android` 的 Gradle 单元测试：`npm ci` + `cap sync android` 生成工程引用文件后跑 `./gradlew test`；SDK 组件按需安装 |
| `android-jni` | EasyTier Android `arm64-v8a` JNI 共享库单测与交叉编译（仅在 `crates/` 或构建脚本变更及 `main` 推送时运行） |
| `containers` | Compose 组合渲染校验（`compose-validate.sh`，见下）、BuildKit 镜像构建、离线卷预检、只读 WAL、备份演练、单服务拓扑 |

`compose-validate.sh` 用 `docker compose config` 渲染文档里要求运维执行的每一种组合（base、+browser、+mitm、+mitm+browser、build、deploy/web 开发栈、openbao-mitm 栈）。校验在临时目录里进行，env 来自仓库内的 `.env.example` 占位符，不读真实凭据，输出只有固定标签。本地跑：

```sh
bash scripts/ci/compose-validate.sh
```

不覆盖：真实模型／渠道链路、Tauri 桌面端编译（Rust 全量构建超出 CI 成本预算）、Android 仪器测试（需要模拟器）。这些缺口与主 README「尚未覆盖」一节一致。

## 合并门禁

`gate-policy.mjs` 是"改动进 main 之前"的策略检查器,规则表是同目录的 `policy-rules.json`
(唯一事实源,受 [.github/CODEOWNERS](../../.github/CODEOWNERS) 保护)。它扫 diff,挡住
coding agent 的典型翻车:给 CI 加 `continue-on-error`、删/跳过测试、放宽 `cap_drop` 或端口、
依赖不钉版本、往提交里塞密钥、改文档掩盖坏掉的代码。

在本地跑(等价于 CI 里那一步):

```sh
node scripts/ci/gate-policy.mjs --base origin/main --allow-protected   # 本地自查
node scripts/ci/gate-policy.mjs --base origin/main                     # 算上 protected 检查
node scripts/ci/gate-policy.mjs --staged --allow-protected             # 只看已暂存的改动
```

失败时只输出固定错误码、文件与位置,不回显值 —— 门禁本身不能变成外泄通道。

它由 `.github/workflows/gate-policy.yml` 在 `pull_request` / `merge_group` 下运行（因 GitHub 公开仓已默认禁用 `pull_request_target`），配合 `.github/CODEOWNERS` 保护门禁与关键配置。改动 `.github/**`、`scripts/ci/**`、`package.json`、compose 等路径需要 PR 带 `gate-change-approved` 标签(见 `policy-rules.json` 的 `protectedPaths`)。

注意两条落地前提:

- `gate-policy.yml` **必须先在 main 上存在**才会被触发,所以它是"先合并、后生效";引入它的
  那个 PR 自己需要带 `gate-change-approved` 标签。
- `.github/CODEOWNERS` 只有在分支保护里开了 **Require review from Code Owners** 才有强制力,
  否则它只是一份声明。
