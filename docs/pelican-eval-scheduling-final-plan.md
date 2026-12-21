# 鹈鹕测试 × 人工账号评分 × Magpie 官方调度联动：最终方案

- 版本：final-2；日期：2026-12-21
- 本方案取代糖果题方案 `docs/feasibility-and-plan.md`。糖果判分不再实现。
- 使用前提：用户确认使用最新 Magpie，不设旧版本兼容/降级分支；按最新稳定版做 POC。调研基线：`yetone/magpie` main `452d1c39b2577c1d126a9c7a29b4a9c712ce10aa`（2026-12-21）、最新已见发布 v0.1.7013。
- 结论性质：官方能力来自公开文档、源码核对；尚需按第 9 节在安装 Magpie 的机器上做一次 POC。

> **实现状态（v0.1.0）**：已按本方案完成首版代码，详见 [README](../README.md)。已通过模拟网关的 21 项自动测试与 Chrome UI 冒烟；尚未在真实 Magpie 配置上做 live POC。实现按本方案落地：`codex`/`chatgpt-api` 订阅账号、模型 + `reasoning_effort`、人工评分、`login/off|on`、所有权与阈值重算。与计划的实现差别：运行原文和元数据一起放在 `state.json`（每账号保留 8 条），没有单独的 `runs/` 目录；没有实现可选的定时复测与自定义评分策略；并发固定为 1；UI 的阈值设置会直接重算评分来源的账号（需二次点击确认，不用浏览器 `confirm`）。

### 部署形态：1Panel + Docker + magpie web

- 官方镜像 `XDG_CONFIG_HOME=/config`、`HOME=/config/home`：插件数据目录落在持久卷 `/config/magpie/pelican-eval`，插件源放在 `/config` 下也随容器更新保留。
- 用 `magpie web` 的 `page.service` 反向代理访问插件：浏览器不需要直连 `127.0.0.1:3491`，也不用把 3491 端口映射出去。UI 的资源和 `api/...` 请求都走相对地址，兼容带路径前缀的反向代理。
- 官方 compose 的 `MAGPIE_ADDR=0.0.0.0:3425` 会被归一化为容器内的 `127.0.0.1:3425`。
- 管理 key 用 `docker exec <container> magpie gateway-key add ...` 在容器内创建，再 `magpie gateway-key admin <id> local`；具体安装命令见 [README](../README.md) 的 Docker / 1Panel 一节。
- 已用测试覆盖：`XDG_CONFIG_HOME` → `/config/magpie/pelican-eval` 路径、`0.0.0.0` 地址归一化、Chrome 模拟 sandbox+Origin null 和路径前缀反代；真实 1Panel 环境仍需 live POC。

## 0. 最终决定

做一个叫 `magpie-pelican-eval` 的纯 JS/Bun Magpie 插件：

1. **只做鹈鹕测试**：通过 Magpie 网关、带 `X-Magpie-Account: <pin>` 给某个账号出同一道「HTML/SVG 鹈鹕骑车」题，保存完整回答并给人看渲染预览。
2. **由人评分**：人工查看后给账号打 0–100 分。**插件不自动判图，不用 AI 当裁判，也不自动把一次坏结果写成降智。**
3. **对外只有两种调度状态**：`可调度`、`降智`。默认规则：最近一次人工评分 ≥ 60 → 可调度；< 60 → 降智（阈值可改，也可直接改状态）。从未评分的新账号仍按可调度处理，只额外标「未评分」。
4. **降智就退出官方调度**：把该账号在 Magpie 里的 **On 开关关掉**（`on:false`，直到手动恢复）。不写自定义路由、不改权重、不改路由组。Magpie 原有的「谁可以应答」过滤会让所有官方调度方式跳过这个账号。
5. **可调度时再放回**：只有当这个账号是**本插件当初关掉的**，才在恢复可调度时调用官方 On；用户自己关的账号、额度不足、失败休息中的账号都不碰。

一句话：**鹈鹕只是取证，人才是裁判；插件只决定可调度/降智，真正不调度由 Magpie 的官方账号开关执行。**

### 0.1 首版范围：ChatGPT

- 首版只做 Magpie 里的 ChatGPT 系订阅账号：`provider === "codex"`（Codex / ChatGPT 订阅）和 `provider === "chatgpt-api"`（Sign in with ChatGPT）。只列出 `kind === "account"` 的可用账号；`on:false` 的账号仍显示并可用 pin 复测。
- 其他供应商（Claude、Gemini、DeepSeek、插件供应商）以及纯 OpenAI API key 的 `openai` provider 不进入首版账号列表、模型下拉、评分或调度联动。首版不实现 `keys/off` / `keys/on`（`kind: "key"`）；API key 留到以后。
- 数据模型、接口和调度联动仍使用通用的 `provider + pin`，后续扩到其他供应商只需放开 provider 白名单，不改状态/调度核心。
- 用 `/v1/magpie/accounts?models=full` 里的账号 `models` 判断它支持哪个 ChatGPT 模型；不要假定所有 ChatGPT 账号都支持同一模型。

## 1. 为什么用「官方账号开关」而不是自己写调度

官方账号选择的顺序是：先过滤谁有资格应答（已启用的账号、未被额度/上限/休息拦住的账号），再让 Quota first、Least used first、In order、By weight、Turn、分组等调度安排次序。

- 只要账号被官方设为 Off，**所有官方调度方式都会跳过它**，不需要分别改 Quota first、分组、路由组或 provider fallback。
- On/Off 是 Magpie 持久化的状态，重启不会丢；不重写 `providers.json`，不重新排序账号，不改变用户的路由配置。
- **不能**用自定义 `strategies` 来排除：该钩子的返回值必须是所有座位的完整排列，只能排序，不能删人。
- 官方确有 `onAccount` 中间件可用 `{skip:true}` 跳过某账号；但它（a）只对订阅账号、不对 API key 调用，（b）失败/超时会 fail open 放行，（c）给中间件的是每个插件各不相同的匿名 `account.ref`，和可视化使用的 `pin` 没有公开稳定的对应关系。**不作为硬约束的开关**。

依据：官方 `docs/reference.md` 「How magpie picks an account」(L2565 起) 的「Who can answer」；`docs/subsystems/gateway-middleware.md` 的 `onAccount` 与 fail-open 段；`docs/subsystems/provider-plugins.md` 的账号清单与 pin 段。

### 1.1 调度联动的准确边界

- 只约束 **经过 Magpie 网关的普通调度请求**。
- 显式带了 `X-Magpie-Account: <pin>` 的请求仍可打到已 Off 的账号（官方就是这样设计，便于测试）。**我们的测试自身就需要这个能力**，所以把已降智账号设为 Off 后仍然能人工复测它。
- 不经网关、直接用某个 Codex/Claude 登录态的用法，不由网关调度控制；Magpie 自己的账号切换逻辑也只按官方自己的策略处理。
- 如果某个模型的账号全被降智并关闭，官方会返回无可用模型/账号的错误，而不是又把降智账号放回来。页面应提前提示「这是最后一个可用账号」而不要自动开回它。
- 不承诺覆盖官方可能拒绝暂停的情况（例如某些当前登录账号必须保留一个可用时）。官方管理 API 返回错误时，显示「未生效」，不绕过官方规则。

### 1.2 可以新增自己的调度策略吗？能，但它不能替代硬过滤

可以。官方的 JS 网关模块能导出 `strategies`（文件 `*.gateway.js`，或 package.json 的 `"magpie": {"gateway": "./gw.js"}`）：每个 `strategies[name]` 会成为 `<插件短名>/<name>` 这个路由，出现在供应商、号池和分组的路由选择里。返回的是要尝试的座位（seat）下标顺序，例如：

```js
export const strategies = {
  "score-first": (pool, seats, options) => seats.map((_, i) => i) // 这里换成自己的排序
}
```

但它是**另一套调度**，不是叠在 Quota first 等内置调度上：

- 选中 `<插件>/<name>` 后，内置的 Quota first、In turn、By weight 等不再替你排序；你要自己利用 `seats` 给的字段（`used`、`soon`、`pace`、`weight`、`tokens`、`resting` 等）写完整规则。
- 必须返回**全部座位的排列**（官方 `points.go` 会校验）；它只能重排，**不能把降智账号从顺序里删掉**。所有其它候选都不可用时，被排在最后的降智账号仍可能被尝试。
- 它把座位字段和插件 options 当输入，运行在 moejs（没有 `fetch`/文件 API）。要让「本周期的评分」进入策略，需要生成策略数据文件或把数据放进 options，并处理热更新。
- 它要用户手动在每个 provider/group 的 Routing 里选择。用户不选，就仍走原来的官方策略；不会自动全局接管。

所以可以新增一个「按评分排序优先」的策略作为增强，但**最终方案仍以官方账号 Off 作为「降智绝不调度」的硬门槛**。仅靠自定义 strategy 满足不了“检测到降智就不调度”。保持官方现有调度作为日常策略，第一版不需要自定义策略。

依据：`docs/subsystems/gateway-middleware.md` L40（`strategies[name]`、seats、返回座位顺序）；`docs/subsystems/plugin-runtime.md` L297（`<插件>/<name>` 的注册/卸载与路由选择）；`internal/middleware/points.go` 的排列校验（返回不是全部座位的排列就按原列顺序尝试）。

## 2. 人工评分与两种状态

### 2.1 数据模型

账号是评分和调度的最小单位，主键用 `/v1/magpie/accounts` 的 `provider` + `pin`：

```json
{
  "pin": "codex/acct-1",
  "provider": "codex",
  "accountId": "acct-1",
  "label": "主 Codex 账号",
  "user": "a@example.com",
  "kind": "account",
  "score": 72,
  "state": "schedulable",
  "scoreContext": {
    "runId": "run_01...",
    "model": "codex/gpt-5.5",
    "effort": "high",
    "promptId": "pelican-original-v1"
  },
  "note": "构图完整，右脚踏板略缺",
  "scoredAt": "2026-12-21T14:30:00+08:00",
  "gate": {
    "ownedOff": false,
    "lastAction": "none",
    "lastAppliedAt": null,
    "applyError": null
  }
}
```

- `score`：0–100 的人工整数评分；未评分为 `null`。
- `state`：只有 `schedulable`（可调度）、`degraded`（降智）两值。`未评分` 只是提示标记，不是第三种调度状态。
- `scoreContext` 记录这个分数对应哪次鹈鹕输出、模型/推理档/题面；不同模型档位的分数不能假装可横向比较。
- 评分历史、运行记录单独保留；推荐保留每账号最近 20 次、全局总量上限（例如 128 MiB），最新的评分证据不丢。

### 2.2 评分如何变成状态

1. 打开一条「待评分」鹈鹕结果，先看渲染预览，必要时看原始 HTML/文本、耗时、token、是否被截断。
2. 人工输入 0–100 分、写一句备注，点「保存评分」：
   - 默认阈值 `threshold = 60`：`score >= 60` → 可调度，否则 → 降智。
   - 用户可直接点「设为可调度 / 设为降智」覆盖分数换算结果；覆盖会记录操作人和时间，以最新人工决定为准。
   - 修改阈值不会偷偷批量关账号：页面先重新计算会变动的名单，需二次确认后才应用。
3. 首次评分前，账号默认仍按原样参与官方调度（可调度、标「未评分」）；不因为没测过就被停用。
4. **没有自动评分**：不执行模型生成的 HTML、不调用视觉模型判断图好不好；渲染和预览只是给人看。

评分是主观的，建议页面放一个小提示：分数只用于本机调度，不代表官方模型身份或绝对的「智商」。

### 2.3 重新测到可调度，会自动恢复吗？

**会，前提是你在插件里保存这次人工评分，而且账号是插件当初关掉的。** 不需要再去 Providers 页面手点开关：

1. 评分保存后，换算结果是 `可调度`（以及你没有手动覆盖成降智）。
2. 插件马上读当前账号状态；`ownedOff = true` 且 `on:false` 时，自动调官方 `login/on`（首版 ChatGPT 订阅账号；`kind:key` 以后才用 `keys/on`）。
3. 再读 `/v1/magpie/accounts` 确认 `on:true`，界面显示「可调度 / 已恢复」。官方下一次普通请求即可再次选中它。

以下情况**不会**自动打开账号，需要你处理或手工开启：

- 账号是用户自己关的（`ownedOff = false`）：插件从不替用户打开。
- 保存评分时 admin key 未配置/失效，或管理 API 报错：显示「待应用 / 失败」，修好后重试。
- 你曾在降智期间去 Magpie 手动把它打开：插件不跟你抢；改回可调度时，已打开的状态就是最终状态（若账号仍是 Off 再调 On）。
- 如果之前是用自定义策略而**没有**用官方 Off：没有「开账号」这一步；下次请求重新排序即可，但这不是硬过滤方案。

## 3. 鹈鹕测试的固定题面与执行方式

### 3.1 题面

使用 CPA candy_eval 的「原版鹈鹕」起点（MIT，保留归属）。本题不放任何「糖果答案」：

````text
不使用任何工具，也不要创建或修改文件，直接在回复中完成以下任务：

创建一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画，你不需要任何测试，不要使用外部资产。

在一个 ```html 代码块中给出完整的 HTML 文件。
````

- 题面 id 固定 `pelican-original-v1`，文案做 SHA-256 存进每条记录；后续改字必须改 id。
- 不把「多合一版」混进首版（它带糖果题文字）。以后要加变体，必须按 variant 分开保存、比较，不混计。
- 来源：`haowang02/cpa-plugin-codex-candy-eval` 的 `internal/plugin/pelican.go`（固定提交 `33d58055...`）。

### 3.2 发起测试前选模型与思考等级

- 页面「模型」下拉只列所选 ChatGPT 账号（`codex` / `chatgpt-api`）的 `accounts.models` 里可用的聊天模型：按模型 id 去重、显示 `display_name`（没有就用 id）。没有选择账号或模型时不能发起。
- 选定模型后，「思考等级」下拉由该模型的 `reasoning_levels` 生成（`/v1/magpie/accounts?models=full` 和 `/v1/models` 的同一字段；空数组就是该模型不支持思考等级）。另外给一个「默认（不传）」项；不要自行添加模型未声明的等级。
- 一个批次只用一个 `(模型, 思考等级)` 组合，账号只有 `models` 含该模型且 `reasoning_levels` 支持该等级（或选「默认」）才可勾选；不支持则灰掉并写明原因。选别的模型或等级就另起一批，结果作为新的 `scoreContext` 保存。
- 发送 `POST /v1/chat/completions` 时把所选项放在请求的 `reasoning_effort` 字段；只在 `reasoning_levels` 内发值，空数组/「默认」时不发。切换模型要重新计算可选等级，不保留不合法档位。ChatGPT API provider 上游使用的 Responses 字段由 Magpie 网关翻译。
- 每条运行和评分都保存 `provider`、完整模型 id、实际发送的 `reasoning_effort`（或 null）、可用等级列表、`X-Magpie-Model`（有则保存）。同一批结果只在同 `(model, reasoning_effort, promptId)` 下可比。

### 3.3 请求

- `POST http://${MAGPIE_ADDR}/v1/chat/completions`（`MAGPIE_ADDR` 来自插件宿主环境变量，不能写死 3425）。
- 请求头：`X-Magpie-Account: <pin>`（只钉一个账号，不吃 fallback）、每次新 `X-Magpie-Session: pelican-eval/<uuid>`。非 ASCII 的 pin 按官方要求 `encodeURIComponent`。
- 请求体：只含该 user 题面；`stream: true`、不带 `tools`；不追加系统提示来引导它「画得更好」或暗示评测。模型和思考等级按 3.2 选择/校验后填入；不让模型自己选，也不传不支持的档位。
- 独立会话：每次都新建；不复用用户对话，不携带历史，不把真实业务 prompt 混进来。
- 超时 10 分钟、可取消；同账号同时只跑 1 个，全局并发默认 1（可设 2）。不要在一次请求里自动重试画得差的答案；只有网络/超时/空响应这类基础设施失败时才允许自动重试 1 次，且保留失败记录。
- 结果：保存原始回答、耗时、token 用量、finish reason、实际响应的 `X-Magpie-Provider`/`X-Magpie-Model`（有则保存）。截断/超时的结果要标记，**不自动改成降智**，留给人评分。
- 从回答里提取第一个 `html`/`htm` 代码块（没有语言标签则取首个像 HTML 的代码块），用于隔离预览；提取不到预览时仍保留原始文本并允许人工给 0 分或标失败。不能执行任何模型输出。

### 3.4 预览与人工评分

- 页面用 sandbox iframe 展示提取出的 HTML；禁止网络请求、同源、表单、弹窗、顶层跳转；外部脚本/图片/字体加载会失败，这属于评审看到的真实结果。
- 没有 `<script>` 的 SVG/CSS 动画风险较小；涉及脚本的也要在无权限 sandbox 中运行，不能访问 Magpie 页面、cookie、服务接口或文件。
- 「盲评」开关：评分前隐藏账号名/邮箱，只显示模型、推理档、时长、原始回答/预览；避免「这是贵价号所以画得好」的偏见。评分保存后显示身份。
- 对这个插件的定位不是科学 IQ 测量；结果只影响本机调度。

## 4. 与 Magpie 官方调度联动的具体实现

### 4.1 前置：一个专用的本地管理 gateway key

管理 API 位于 `/v1/magpie/admin/`，要求一个带 admin 权限的 gateway key；匿名或普通 `MAGPIE_LOCAL_KEY` 不够。运行时用户先创建：

```sh
magpie gateway-key add "Pelican Eval Admin"   # 只显示一次 secret
magpie gateway-key admin <id> local          # 只允许本机，不给 any；可额外起直观名字
```

在插件页面/本地服务里填这个 admin key。插件用普通 `Authorization: Bearer <admin key>` 调本机网关；只留在服务端自己的 `secrets.json`（目录 0700、文件 0600，或环境变量 `MAGPIE_PELICAN_ADMIN_KEY`），不回传页面、不进日志、不写 `magpie.options`（`magpie.options` 是可被页面读的）。页面只显示「已配置 / 未配置」。

权限大：建议单独建、只授予 `admin local`，不要给远程 `any`；卸载插件时撤销。没有配置 admin key 时，仍可跑鹈鹕和记人工评分，但只能停在「待应用」，不能宣称已停止调度。

依据：`docs/reference.md` L799、L1379–L1420；管理 API 的鉴权说明；`internal/gui/admin.go` 的 `POST /login/{action}`、`POST /keys/{action}` 路由。

### 4.2 官方的 On/Off 操作

账号数据来自 `GET /v1/magpie/accounts?models=full`（`?models=1` 提供该账号完整 model id 列表；`full` 提供模型对象和 `reasoning_levels`）。返回只含标识、标签、`on` 状态，不含 token/key。

**首版：ChatGPT 订阅账号（`kind: "account"`）**：

```http
POST /v1/magpie/admin/login/off
Authorization: Bearer <admin key>
Content-Type: application/json

{"agent":"<accounts.provider>","user":"<accounts.user>","hours":0}
```

```http
POST /v1/magpie/admin/login/on
{"agent":"<accounts.provider>","user":"<accounts.user>"}
```

**二期，首版不实现：API key（`kind: "key"`）**：

```http
POST /v1/magpie/admin/keys/off
{"id":"<accounts.provider>","ref":"<accounts.id>","hours":0}
```

```http
POST /v1/magpie/admin/keys/on
{"id":"<accounts.provider>","ref":"<accounts.id>"}
```

`hours: 0` 表示「一直关到有人显式打开」，不设自动恢复时间；这正是本插件需要的——必须重新拿到人工高评分才恢复。字段依据当前源码 `internal/gui/providers.go` 的 login/off、keys/off 处理；`accounts.id` 对 key 是其指纹（不是密钥）、对 account 是登录 id，页面展示用 `label/user`。

**必须验证而不是假设**：调用后重新拉一次 `/v1/magpie/accounts`，确认该账号的 `on` 确实是 `false`/`true`，然后才显示「已生效」。API 非 2xx、没有变化、或是官方闭环不允许的（当前登录账号保护、只剩唯一账号等），一律显示「应用失败/待处理」，不能当作已断调度。

### 4.3 所有权：只在「自己关的」账号上恢复

插件不能因为用户自己关了账号、额度耗尽、供应商被关、休息中等原因，就把账号打开。规则：

| 情形 | 插件动作 |
|---|---|
| 降智；账号当前 `on:true` | 调 Off，成功后记 `ownedOff=true` |
| 降智；账号已经 `on:false` | 不动；不取得所有权（不是插件关的） |
| 可调度；`ownedOff=true` 且当前 `on:false` | 调 On；成功后清除 `ownedOff` |
| 可调度；`ownedOff=false`（用户自己关、或非插件原因） | 不动，保留用户的选择 |
| 插件关的账号被用户手动打开 | 视为用户显式覆盖：不跟用户抢，清除/冻结所有权，UI 标「降智，但已被手动启用」并给「重新应用」 |
| 手工一次性全部恢复 | 只恢复 `ownedOff=true` 的账号，逐个确认；不能碰其他 Off 账号 |

实现要求：每次操作前重新读账号列表；所有写动作串行（single-flight），有进行中的操作时页面按钮禁用。管理 API 没有 compare-and-set，极端并发（用户在操作中途点 Magpie 开关）只能 best effort；下次刷新页面时以观测到的 `on` 为准并显示冲突。

### 4.4 生命周期与安全兜底

- **插件停止/卸载不会自动把已关账号打开**：安全优先，避免降智账号被悄悄放回调度；`ownedOff` 账本写在本地状态里。请提供显眼的「恢复本插件关闭的账号」按钮和 README 提示；撤销 admin key 前先恢复。
- 插件重启：读 `state.json` 与 admin 状态；已匹配的不重复操作，不匹配的显示冲突，不盲写。
- 不带 admin key / admin key 失效：状态只保存人工决定，**显示「未应用」**，不要悄悄走「照常调度」却说已降智。
- 应允许管理员一键只看数据/只保存评分而不改动官方账号（可选的「仅观察模式」），但默认路径不存在这种模糊状态。

## 5. 页面、服务和文件

### 5.1 形态

`magpie-pelican-eval` 同时是：

- 一个 `magpie.page` 的原生页面（页面自身 sandbox，`connect-src 'none'`，不能直接 fetch）；
- 一个 Bun 宿主模块，在 `server` 钩子里启动只绑定 `127.0.0.1` 的本地服务，同时跑后台鹈鹕任务（页面关闭也继续）；
- 用 `magpie.page.service` 把这个服务经 Magpie 暴露给页面/`magpie web`（`window.magpie.service` 优先，桌面端没有时用 `127.0.0.1:<port>`）。`keepAlive: true` 可让页面离开后不回收；真正的工作在 Bun 宿主，不依赖 page 是否打开。

```text
Magpie 页面（sandbox，看不到 admin key）
    │ 经 page.service 或 127.0.0.1:<port>
    ▼
插件 Bun 本地服务（127.0.0.1，per-boot 页面凭据；校验 Host/Origin）
    ├─ GET  /v1/magpie/accounts?models=full            （只读，loopback；自动 local key）
    ├─ POST /v1/chat/completions + X-Magpie-Account     （鹈鹕，stream）
    ├─ GET  /v1/magpie/route?session=<id>               （可选：核对实际路由）
    └─ POST /v1/magpie/admin/login/{off,on}           （首版改动官方账号 On/Off；需 admin key；keys 二期）
```

### 5.2 页面信息架构

- **账号（首版只显示 ChatGPT 系）**：按 provider 分组（`codex`、`chatgpt-api`）；显示 label、user、plan、当前 `on`、人工评分、状态（可调度/降智）、是否「未评分」、是否「由本插件关闭」、应用失败/冲突标记。支持按 provider/状态筛选。
- **鹈鹕测试（ChatGPT）**：勾选账号 → 选模型 / 思考等级（按 3.2 由账号可用模型与 `reasoning_levels` 生成）/ 次数（默认 1，最多 10）→「开始」；按钮旁写明会消耗额度。进度显示排队/生成中/待评分/失败。
- **评审**：预览 + 原始回答并排/切换；显示模型、effort、耗时、tokens、finish reason；评分滑块/数字输入 + 备注；保存后立即触发状态换算并应用调度。盲评开关。
- **历史**：每个账号的评分历史、对应运行和备注；只读，可导出 JSON。
- **设置**：阈值（默认 60）、admin key 配置（不可读回）、「测试管理连接」、应用失败重试、恢复本插件关闭的账号、并发与超时。

### 5.3 持久化

路径按 Magpie 配置目录（`MAGPIE_CONFIG_DIR`，否则 `$XDG_CONFIG_HOME/magpie`，否则 `~/.config/magpie`）下独立目录 `pelican-eval/`：`state.json`（账号状态和所有权）、`runs/`（运行原文、预览 HTML、元数据；可压缩）、`secrets.json`（admin key）。目录 0700、文件 0600，原子写。页面/日志不写 admin key；原始回答可能很大，设单次 256 KiB 上限与总量配额，超过时保留元数据和最近评分所依赖的原件。

## 6. 关键接口（插件内部）

| 调用 | 作用 |
|---|---|
| `GET /api/accounts`（插件本地） | 重新拉官方 accounts + 合并本插件的评分/状态/所有权，给页面 |
| `POST /api/runs` | 为选中的账号×模型×effort×次数创建鹈鹕运行；返回 run id；用 SSE 或轮询告知进度 |
| `GET /api/runs/:id` | 取预览、原文、状态 |
| `POST /api/scores` | 写人工评分/状态；计算目标状态；必要时应用管理员 Off/On；返回 observedOn 与生效结果 |
| `POST /api/reconcile` | 手动重试待应用/冲突（不自动改用户开关） |
| `POST /api/restore-owned` | 仅恢复本插件 `ownedOff` 账号 |
| `POST /api/admin-key` | 只从本机服务接收并保存，响应不回显；变量/文件读取 |

可选核对：创建测试 run 时用独立 `X-Magpie-Session`；完成后可用官方 `GET /v1/magpie/route?session=<id>` 查看 `served`，保存为证据；不影响评分流程。

## 7. 失败、边界与非目标

- **没有自动视觉评分**：这是产品边界，不是缺口。评分低导致关账号是人的决定；测试失败不等于降智。
- 不是模型身份认证；同一账号不同模型/effort/协议、系统提示差异都可能改变画图结果，所以记录 `scoreContext`，只做同题面同模型档位的参考。
- 不改：账号优先级、权重、routing 算法、routing group、provider 开关、账户额度/限额、`providers.json`/`logins.json`。不用自定义 `strategies`，不依赖 `onAccount` 做硬阻断。
- 不读取 `plugin-auth.json`/`logins.json` 的 token；不手动请求供应商；不绕过插件宿主；不自动安装 CLI。
- 同一账号串行、限制并发和超时；用户可以在任何时候取消，取消不算降智；只有人工评分能改变状态。
- 未完成 OAuth/sign-in 或账号无该模型权限 → `models` 不包含该模型，或者测试返回错误，只标运行失败，不改人工状态。
- 一个模型全部账号被关：官方返回 unavailable；这符合「降智不放量」。页面需要预先提醒，不自动把最后一个打开。
- 首版范围外：其他 provider、`openai` API key 供应商、`chatgpt-api` 的 API key 形式（`kind:key`）不做自动调度；不在界面上显示或静默操作。

## 8. 实现顺序（按最新 Magpie）

用户已确认使用最新版 Magpie，不设旧版兼容分支。下表只列出所需官方能力的出处，实现按最新稳定版；若某个 API 字段与文档有差异，以 POC 结果为准，失败时显示未应用，不假设成功。

| 能力 | 出处/第一次出现 |
|---|---|
| `GET /v1/magpie/accounts` + `X-Magpie-Account` | v0.1.4621 起，当前最新版直接可用 |
| `accounts?models=full`（完整模型对象、`reasoning_levels`） | v0.1.4805 起 |
| Off 账号可被 pin 测试 | v0.1.4862 起 |
| 管理 API `/v1/magpie/admin/login/off|on` | 官方 reference L1379+；按最新稳定版 POC |
| `magpie.page.service` / `keepAlive` | 当前最新版 |

**实施顺序（只为交付可用的第一版做这些）**：

1. 搭好页面插件外壳与 localhost 服务；拉 `/v1/magpie/accounts?models=full`，**只筛出 ChatGPT 系订阅账号**；不发放 admin key 时只读。
2. 做模型下拉（按账号支持）、思考等级下拉（按 `reasoning_levels`）和校验。
3. 实现单个鹈鹕运行（pin、stream、超时、原文保存、sandbox 预览），记录模型/等级。
4. 渲染评审页 + 人工 0–100 评分、阈值换算、两态与备注。
5. 集成 admin key；实现真实 Off/On、验证 observedOn、所有权账本、冲突和恢复按钮。首版只调 `login/off|on`。
6. 再做可选的定时复测：默认关闭，频率 ≥6 小时，结果只进入「待评分」，绝不自动改分/自动关或开账号。

## 9. POC 验收清单（上线前必须跑）

1. 一台隔离的 Magpie 配置（非生产，最新版）：设置 2 个 ChatGPT 订阅账号（`codex`；有的话再加 `chatgpt-api`）；创建一个 `admin local` 的独立 gateway key。首版不测 `kind:key`。
2. 在界面选一个 ChatGPT 模型和该模型支持的思考等级；用账号 A 跑一次鹈鹕：请求带 pin，实际请求体能确认 `reasoning_effort` 是所选值（或无），网关正确路由到该模型/等级；确认只有 A 被调用，未 pin 的其它账号不产生用量；保存回显、图片/预览、tokens。
2a. 反向检查：模型列表不含某个模型时该账号不能选；模型没有 `reasoning_levels` 时等级框禁用；切模型后不残留旧等级。
3. 人工给 A <60：状态变降智；管理 API 成功关闭；重新读 accounts 是 `on:false`；官方普通请求（Quota first / In turn / group 等任一常用方式）不再选择 A。
4. 在 A 已关闭情况下再次 pin A 跑鹈鹕：应该还能工作（用于复测）；跑完不得因为一句网络报错自动改分。
5. 人工给 A ≥60：只在 `ownedOff=true` 时 On；重新读 `on:true`；官方调度恢复可选中 A。B 的开关从未被改。
6. 预先在 Magpie 手工关掉的账号 C：无论评高分低/可调度，不被插件 On；显示非插件关闭。
7. 插件关掉的 A 被用户在 Magpie 手动打开：下一次刷新显示冲突，不自动再次 Off；用户点「重新应用」才 Off。
8. 填错/撤销 admin key：保存评分后显示应用失败，不静默放行；恢复 key 后可重试，expected 状态落盘。
9. 重启 Magpie、停插件、再启用：已关账号保持；插件显示与官方状态一致/冲突；停止后不自动打开。
10. 浏览器/页面层面：页面不能 fetch 到网关；请求只到 localhost 服务；admin key 不在页面 HTML/JS/响应里；导出 JSON 不含 key。

POC 通过以前，不要宣称「检测到降智一定不调度」。上面的失败与边界都需要在实现和 UI 里显式标出。

## 10. 官方依据（主要链接）

- 官方插件文档（中文）：https://usemagpie.ai/docs/zh/plugins
- 官方账号清单、账号 pin、账号 Off 可 pin：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L3310-L3342
- 官方如何选账号（Who can answer / routings）：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L2565-L2586
- 管理 API 与 admin 权限：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L1379-L1420
- 创建 admin key 的 CLI：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L799
- 账号 Off/定时关闭、账号可被暂停的说明：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/providers-accounts.md#L1270-L1272
- login/off 与 keys/off 的处理器和请求字段：[providers.go L4831–4840](https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/internal/gui/providers.go#L4831-L4840)、[providers.go L4947–5026](https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/internal/gui/providers.go#L4947-L5026)
- 管理 API 路由：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/internal/gui/admin.go#L43-L44
- gateway 中间件 `onAccount`、fail open：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/gateway-middleware.md#L28
- `magpie.page.service` / page 本地服务：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/plugin-runtime.md#L301
- 鹈鹕题面来源（CPA candy_eval）：https://github.com/haowang02/cpa-plugin-codex-candy-eval/blob/33d580559423cb0f2a6cf35bc2f3e0b1b5863416/internal/plugin/pelican.go
- 页面插件参考实现：https://github.com/magpie-community/plugins/tree/main/packages/page-pelican-bench
- 已支持按账号 pin 的社区页面插件：https://github.com/magpie-community/plugins/tree/main/packages/fingerprint
- ChatGPT API（`chatgpt-api`）与 ChatGPT 系 provider：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/subsystems/providers-accounts.md#L163
- `reasoning_levels` 与请求的 `reasoning_effort` 字段：https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L3234-L3247 、 https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L3773-L3777
