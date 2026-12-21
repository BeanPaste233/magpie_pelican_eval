# Magpie「账号智商测试」插件：可行性与落地方案

> **已废弃（历史调研）**：本方案按糖果题判分，仅保留作能力核对背景。用户已决定改为鹈鹕测试、人工评分、可调度/降智两态并联动官方调度；最终方案见 [pelican-eval-scheduling-final-plan.md](pelican-eval-scheduling-final-plan.md)。

- 调研日期：2026-12-21
- 调研基线：`yetone/magpie` main `452d1c39b2577c1d126a9c7a29b4a9c712ce10aa`（2026-12-21 13:58 +0800）
- 相关参考：`haowang02/cpa-plugin-codex-candy-eval`、`mu-zi-lee/magpie-intelligence-check`、`magpie-community/plugins`（`page-pelican-bench`、`fingerprint`）
- 说明：本机没有安装/运行中的 Magpie，因此这是基于官方公开文档、源码与已有社区插件的**能力核对与方案**，尚未做实机请求验证。

## 0. 结论

**能做，而且不需要像 CPA 那样拿账号凭据。** 官方已经为「插件按账号做测试」准备了接口：

1. `GET /v1/magpie/accounts?models=1`（或 `?models=full`）枚举所有供应商的账号和 API key，只给出身份元数据，不返回 token 或 key。
2. `X-Magpie-Account: <pin>` 把一次普通网关请求钉到某一个账号或 key 上；被钉住后不会故障切换到别的账号。
3. 插件宿主是 Bun，能 `fetch`、定时、读写文件、起 HTTP 服务；再配合官方 `magpie.page` / `magpie.page.service`，就能做出原生测试页面。

因此推荐路线是：**「Magpie 原生页面 + 本地 page service + 本机网关」纯 JS/Bun 插件**。把 candy 题通过网关发到指定账号，再用原版的 `21` 规则判分；不需要 Go 后台，不需要读 `plugin-auth.json`，也不碰上游 token。

边界也要先说清楚：官方没有现成的「一键测智商」「定时巡检」「自动调 priority」功能，这些要插件自己实现；官方提供的是实现它们所需的账号枚举、账号钉选、网关调用与页面宿主能力。另外，答题结果只是行为信号，不等于身份认证或「降智」的科学判定，需要复测和阈值校准。

## 1. 官方能力逐条核对

### 1.1 枚举账号与每个账号可用的模型

接口：`GET /v1/magpie/accounts?models=1`（`?models=full` 返回完整模型行，见下）

返回 `{"object":"list","data":[...]}`，单项大致是：

```json
{
  "provider": "codex",
  "providerName": "Codex",
  "id": "acct-1",
  "pin": "codex/acct-1",
  "kind": "account",
  "label": "…",
  "user": "a@example.com",
  "plan": "plus",
  "on": true,
  "models": ["gpt-5.5", "…"]
}
```

- `id`：登录账号的 login id 或 key 的指纹（哈希，不是 key 本身）。
- `pin`：`<provider>/<id>`，就是传给 `X-Magpie-Account` 的值。
- `kind`：`account` 或 `key`；API key 也会列出来。
- `on`：当前路由是否启用该账号。
- `?models=1`：该账号真正可被调用的模型 id 完整列表（不是仅前 24 个）。
- `?models=full`：与 `/v1/models` 同形的模型对象，含 `reasoning_levels`、窗口、价格等。
- 可加 `?provider=<id>` 只看一个供应商。
- 额度可以另外用 `GET /v1/magpie/quotas?kept=1` 看（可选）。

官方仓库文档 `docs/reference.md` L3320-L3342 与 `internal/gateway/accounts_list.go` 的 `listedAccount` 结构是依据。官方 `docs/subsystems/provider-plugins.md` 里还直接用「A plugin that tests whether an account works」举例说明这套接口：

> A plugin that tests whether an account works (@tmr11235 on X) lists every account and key with `GET /v1/magpie/accounts` on `MAGPIE_ADDR`, and sends a request with `X-Magpie-Account: <pin>`.

### 1.2 把一次请求钉到一个账号

例：

```http
POST /v1/chat/completions
Content-Type: application/json
X-Magpie-Account: codex/acct-1
X-Magpie-Session: candy-eval/<uuid>
```

- `X-Magpie-Account` 接受 `/v1/magpie/accounts` 返回的 `pin`（或 id 本身）。
- 被钉住后只有这一个账号/ key 会被尝试；它不服务这个模型、未知或出错，都会直接报错，**不会换别的账号**——这正好保证测试结果只属于这个账号。
- 从 v0.1.4862 起，`on:false` 的账号也能被 pin（可以先测再启用）。被限制 accounts/models 的 gateway key 对 off 账号会得到 403；插件宿主本机 loopback 调用不属于这种情况。
- `pin` 值含非 ASCII 时按官方说明做 `encodeURIComponent`（header 值只能是 ASCII）。
- 测试要用清单里的 `provider/model` 直接 id，不要传 `group/...`、`auto/...` 或别名（它们会被路由成多个候选，账号就不唯一了）。
- 可选验证：响应头会带 `X-Magpie-Provider` / `X-Magpie-Model`；设了 `X-Magpie-Session` 后，还可查 `GET /v1/magpie/route?session=<id>` 复核这次走了谁。

依据：`docs/reference.md` L3310-L3333；`internal/gateway/accounts_list.go` 的 `pinTargets` / `pinnedBy`。

### 1.3 插件如何拿到网关地址和本地 key

- Magpie 给插件宿主注入环境变量 `MAGPIE_ADDR`（`host:port`，不含 `http://`）。拼成 `http://${MAGPIE_ADDR}` 即可，不要写死 3425。
- 如果开启了「Require a key on this computer」，官方 preload `internal/plugin/opens.js` 会在宿主进程里包一层 `fetch`，自动给发往本机 loopback、网关端口的请求加上 `MAGPIE_LOCAL_KEY`。所以插件不需要读网关 key，也不需要读 `caller-keys.json`。
- 官方文档 `docs/subsystems/provider-plugins.md` 的「A plugin's calls to the gateway, with a key asked here」以及 `internal/plugin/opens.js` L185-L267 是依据。
- 插件只用网关的公共路由：`/v1/magpie/accounts`、`/v1/chat/completions`（或 `/v1/responses`）等；不读 `plugin-auth.json`，不直接访问上游。

### 1.4 页面 UI 的正规做法：`magpie.page` + `page.service`

`magpie.page` 页面运行在 `sandbox="allow-scripts"` 的 iframe 中，CSP 是 `connect-src 'none'`，页面 JS 不能自己 `fetch`。页面通过 bridge 能读的也只有主题、自己的 options、`usage:summary`、`providers:list`、`usage:day` 等，**没有账号列表**。

官方允许页面声明一个本地服务：

```json
"magpie": {
  "page": {
    "title": "Candy Eval",
    "file": "page/index.html",
    "icon": "page/icon.svg",
    "keepAlive": true,
    "service": { "port": 3491, "option": "port" }
  },
  "options": { "port": 3491 }
}
```

用法（社区 `page-pelican-bench` 就是这样做的）：

- 页面不能 `fetch` 时，用 `location.replace()` 把自己的 frame 导航到 `http://127.0.0.1:<port>/`；
- 若是 `magpie web` 远程访问，bridge 会给出 `window.magpie.service`（宿主提供的同源反代地址），优先用它；否则才用 `127.0.0.1:<port>`；
- 本地服务只绑 `127.0.0.1`，校验 Host 和 Origin；页面是从 sandbox 发出的，Origin 可能是 `null`，要放行。
- `keepAlive: true` 让页面离开后不被 10 分钟回收；纯后台任务其实在 Bun 宿主里跑，不依赖页面是否打开。
- 包需要 `main` 导出一个插件函数（OpenCode v1 形式），Magpie 才会为这个 page 启动 Bun 宿主；在 `server` 钩子里启动 HTTP 服务即可。只写 page 而不带 `main` 的插件不会启动宿主。

注意：`magpie.page.service` / `keepAlive` 在官网的《插件开发》页没有细写（页面被截断之前只有 `magpie.page` 基础形态），但在**官方仓库** `docs/subsystems/plugin-runtime.md` 的「A page in the window」那一行、`internal/plugin` 的 `ServiceSpec` 实现，以及社区已经上架的页面插件（`page-pelican-bench`、`page-account-map`、`fingerprint`）里有明确用法。这是官方能力，不只是社区野路子。

### 1.5 运行、调度、存储

- 插件宿主是 Bun（TypeScript/JS），有 `fetch`、定时器、文件系统，能起 HTTP server。
- 没有现成的「定时任务」钩子；在 `server` 钩子里用 `setInterval` 即可，但宿主在插件更新/开关/选项改动时会重启，所以配置和上次运行时间要落盘恢复。
- 首版建议**只做手动测试**；定时巡检是第二期，且应由用户显式确认并限制频率（例如 ≥ 1 小时）。
- 持久化路径可照社区页面插件：`MAGPIE_CONFIG_DIR`，否则 `$XDG_CONFIG_HOME/magpie`，否则 `~/.config/magpie`，然后加自己的子目录（例如 `candy-eval/`）。

## 2. 推荐插件方案

### 2.1 形态

建议做 `magpie-candy-eval`（名字可换）：一个 **Magpie page 插件 + Bun host 模块**，纯 JS、无 Go 二进制、无外部依赖。

```
magpie-candy-eval/
  package.json         # magpie.page / page.service / options / engines
  index.mjs            # export default { id, server: async (input, options) => { startServer(); return {} } }
  lib/gateway.mjs      # MAGPIE_ADDR、账号列表、pin 请求、错误归一化
  lib/probes.mjs       # 题目、prompt hash、判分（先：candy）
  lib/store.mjs        # 历史 JSON / JSONL 落盘，原子写
  lib/server.mjs       # 127.0.0.1 API + 静态 UI
  page/index.html      # 桥接后的 launcher，读完主题/端口后跳转本地服务
  page/boot.js
  ui/                  # 测试控制台（账号表、错误率、原始回答）
```

### 2.2 数据流

```
Magpie page (sandbox，connect-src 'none')
   └─ location.replace ──> 本机 page service（Bun，127.0.0.1:3491）
                               ├─ GET  /v1/magpie/accounts?models=full ──> Magpie 网关
                               └─ POST /v1/chat/completions + X-Magpie-Account: pin ──> Magpie 网关 ──> 指定账号
```

### 2.3 测试流程

1. 页面打开后，本地服务调 `GET /v1/magpie/accounts?models=full`，按 provider 分组显示：label / user / plan / on / 可用模型 / reasoning levels。
2. 用户选：账号（可多选）× 模型 × reasoning effort × 次数（1–10，默认 3 或更保守的 1）。
3. 开始前明确提示：这会发出真实请求并消耗该账号的额度。
4. 调度：同账号串行（默认并发 1），账号之间默认并发 1–2；每个请求带独立 `X-Magpie-Session: candy-eval/<uuid>`；每个请求 AbortController 超时（如 180–600 秒）。
5. 请求：`POST /v1/chat/completions`，`stream:false`，`messages: [{ role:"user", content: CANDY_PROMPT }]`，可带 `reasoning_effort`（Chat 的字段名），不带 tools。`max_tokens` 取模型输出上限内的合理值。
6. 判分：只取 `choices[0].message.content`（**不看 reasoning_content**）。`21` 作为独立数字出现 → `correct`；有最终回答但没有 21 → `wrong`；超时/HTTP 错/无效 JSON/截断 → `failed`；用户取消 → `skipped`。错误**不并入** wrong。
7. 展示：每个 账号 × 模型 × effort 的 `correct/(correct+wrong)`、次数、耗时、tokens、finish_reason、原始回答（可展开）、历史。每条记录带 prompt id/hash、时间、插件版本。
8. 不自动改路由/不自动降权：先把「测量」做准，自动处置留到以后，且要单独设计。

### 2.4 首版判分直接复用 candy_eval

- 题目和判分来自 `haowang02/cpa-plugin-codex-candy-eval` 的 `internal/plugin/candy.go`（MIT）：答案是 **21**，用同样的 `hasStandalone21`（独立数字 21，不与相邻数字连在一起）判分。
- 复制题目文本时保留 MIT 归属与 LICENSE。
- 分数解释的建议：一次 answer 错不能直接下「降智」结论；默认显示「正确率」和「样本数」。比如 3 次全错标「可疑，需复测」，而不是自动禁用账号。
- 先在你自己的已知正常 / 可疑账号上做 A/B 校准。CPA 的请求带 Codex CLI 的完整上下文，而 Magpie 直接发 Chat 请求的系统提示/上下文不同，**敏感度可能会不同**；首版可以把 `reasoning_effort` 暴露出来，并允许切到 Responses 模式对比。

### 2.5 后续可加的探针

- **Fingerprint / ModelTrace**：数字挑战，比对参考库。社区 `@magpie-community/page-fingerprint`（包 `fingerprint`）已经支持「可选 pin 账号」；可以直接复用或把它链接过来，不需要重写。
- **鹈鹕画图**：社区 `@magpie-community/page-pelican-bench` 已做按模型画鹈鹕/HTML 预览，但它默认不按账号；若要按账号，照它的 page service 架构加 `X-Magpie-Account` 即可。
- **更多固定答案题**：水杯、牛奶等；每题要有自己的 prompt + grader。
- **CPA 的 SIWC 检测**：靠凭据内部状态（OAuth 等），Magpie 的公开接口不提供，也不能由插件直接访问 token。**不建议做、也不应该绕过。**

### 2.6 版本门槛

| 能力 | 最低版本 | 依据 |
|---|---|---|
| `GET /v1/magpie/accounts` + `X-Magpie-Account` | **v0.1.4621**（2026-11-21） | 该 tag 正好是 `9b79886685` 这个提交 |
| `?models=1`（每账号完整模型列表） | **v0.1.4794** | `f7cb8aa0` 对应 tag |
| `?models=full` | **v0.1.4805** | `da4e32bd` 对应 tag |
| `on:false` 账号也可 pin | **v0.1.4862** | `cfc0a740` 对应 tag |
| 页面服务 `magpie.page.service` / `keepAlive` | 较新版本；`page-pelican-bench` 自己声明 `engines.magpie >= 0.1.6059` | 官方仓库文档 + 社区插件 |

**建议最低 v0.1.4862（含账号 pin），并直接使用当前最新版**（还包含 `page.service`）。发布链接：

- https://github.com/yetone/magpie/releases/tag/v0.1.4621
- https://github.com/yetone/magpie/releases/tag/v0.1.4794
- https://github.com/yetone/magpie/releases/tag/v0.1.4805
- https://github.com/yetone/magpie/releases/tag/v0.1.4862

### 2.7 与已有项目的关系

- `mu-zi-lee/magpie-intelligence-check`：已有的 Magpie 质量探针插件（牛奶题、ModelTrace 等），但是按完整模型 ID 的门禁，**不按账号**；带 Go 后台 + SQLite + 控制台 + Cloudflare tunnel。它证明 Magpie 里可以做质量探针；但它不是账号维度的测试，也不使用 `/v1/magpie/accounts` + pin。
- `@magpie-community/page-fingerprint`：社区指纹插件，已经实际支持可选 pin 账号，可作为「按账号探针」能走通的证据和代码参考。
- `@magpie-community/page-pelican-bench`：本地方案最像的页面插件模板：`magpie.page.service` + `keepAlive` + Bun host + 本地 HTTP 服务 + 安全校验。
- `haowang02/cpa-plugin-codex-candy-eval`：题目与判分的来源；它的批量/定时巡检/优先级调整是在 CPA 凭证模型上做的，Magpie 版按上面的 gateway+pin 模型重写。

### 2.8 验收清单（POC 建议顺序）

1. 在隔离的 Magpie 配置里安装最小插件，从宿主读 `MAGPIE_ADDR`，调通 `GET /v1/magpie/accounts?models=1`。
2. 对同一 `provider/model` 的两个账号各发 1 次 candy（带各自 pin），确认请求只落到目标账号，且没有串号。
3. 再测：`on:false` 账号可 pin；账号不支持该模型时直接报错而不 fallback；无效 pin；取消；超时。
4. 落盘历史并重启宿主后还在；确认文件权限 0600 / 目录 0700；确认日志中不含 key/token。
5. 用你的已知正常账号、已知「降智」账号做 A/B，记录准确率、耗时、token，再决定阈值/是否自动提示。

## 3. 关键风险与注意事项

- **不是身份认证**：答题是行为线索，有随机性、时效性；不要只凭一次答错自动降权或封禁。
- **要花额度**：每个请求都会经用户自己的上游账号计费；测试前确认，默认低次数，账号内串行。
- **自动化本身可能触发风控**：定时批量像 CPA 插件文档提醒的那样可能被供应商视为异常；默认手动、限制频率、加随机抖动。
- **协议差异**：同一个模型经 Chat 和 Responses 的系统提示可能不同；`reasoning_effort` 只在模型声明了 levels 时才有意义。用 `models=full` 的 `reasoning_levels` 生成下拉选项，不要随意传不存在的档位。
- **pin 的错误要区分为「不可用/失败」**，不能当成「答错」，否则会误伤账号。
- **不要**读 `plugin-auth.json` / `caller-keys.json` 拿 token，不要直接请求供应商，不要把网关 key 写进前端；只走本机网关公开路由。
- **不要**用受限制的 gateway key 做账号枚举（可能 403 或只能看到部分账号）；用插件宿主默认的 loopback 调用。

## 4. 主要参考（均为公开来源）

- Magpie 插件开发（官网中文）：https://usemagpie.ai/docs/zh/plugins
- Magpie 官方文档 `docs/reference.md`（账号清单和 pin，约 L3310-L3342）：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L3310-L3342
- `docs/subsystems/provider-plugins.md`「Accounts a plugin can name and pin」(L162 起)：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/provider-plugins.md#L162-L173
- `docs/subsystems/plugin-runtime.md`「A page in the window」段：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/plugin-runtime.md#L301
- 账号清单实现：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/internal/gateway/accounts_list.go#L27-L58
- 本机 key 的 preload：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/internal/plugin/opens.js#L185-L267
- 社区页面插件模板：https://github.com/magpie-community/plugins/tree/main/packages/page-pelican-bench
- 社区指纹插件（已支持 pin 账号）：https://github.com/magpie-community/plugins/tree/main/packages/fingerprint
- 已有 Magpie 质量探针：https://github.com/mu-zi-lee/magpie-intelligence-check
- CPA candy_eval：https://github.com/haowang02/cpa-plugin-codex-candy-eval （题目/判分：`internal/plugin/candy.go`）

## 5. 还需要确认的需求

1. 首批要覆盖哪些供应商/模型和账号范围？
2. 是先做「手动按账号测试 + 历史」的 MVP，还是第一期就要定时巡检？
3. 得分只展示，还是希望按阈值触发「提示/禁用/调 priority」？建议前者，自动处置另行设计。
