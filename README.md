# 鹈鹕测评 · magpie-pelican-eval

Magpie 页面插件：**鹈鹕测试 → 人工评分 → 可调度 / 降智 → 官方账号开关联动**。

首版只做 **ChatGPT 系订阅账号**：Magpie 的 `codex` 和 `chatgpt-api` 账号（`kind: "account"`）。纯 OpenAI API key 的 `openai` 供应商、Claude/Gemini 等其他供应商、`kind: "key"` 的 key 都不在首版范围。

![UI smoke run](docs/screenshots/ui-smoke.png)

> 截图来自模拟网关的浏览器冒烟测试，不是真实账号的输出。

## 已实现

- 账号列表通过本机 Magpie 网关 `GET /v1/magpie/accounts?models=full` 读取，只筛出 ChatGPT 系订阅账号。
- 发起测试前选择：**账号 → 模型 → 思考等级 → 次数（1–10）**。
  - 模型来自所选账号的 `models`（只把共同可用的模型放进下拉框）。
  - 思考等级来自模型的 `reasoning_levels`，另有「默认（不传）」；不传不支持的等级。
  - 请求是 `POST /v1/chat/completions`，带头 `X-Magpie-Account: <pin>`、独立 `X-Magpie-Session`，以及所选的 `reasoning_effort`。
- 固定的「原版」鹈鹕题面（`pelican-original-v1`，题面 SHA-256 随运行存档），不是糖果题。
- 流式接收回答、保存原文、从 `html`/`htm` 代码块提取预览；预览放在 `sandbox="allow-scripts"` 的 iframe 中，并加禁止联网的 CSP。
- **不自动判图**。人工查看预览 / 原始回答后打 0–100 分（可写备注、可覆盖最终状态）。
- 两种调度状态：`可调度`、`降智`；默认阈值 60。评分保存后：
  - 降智 → `POST /v1/magpie/admin/login/off`，`{ agent, user, hours: 0 }`，把该账号的官方 On 关掉；
  - 可调度且是插件当初关的（`ownedOff`）→ `POST /v1/magpie/admin/login/on`；
  - 每次操作后重读账号清单确认 `on` 真的变了，没变就显示失败。
- 用户自己关的账号、额度/休息中的账号不碰；自己关的账号，插件不会在你给高分时打开。
- 你手动重新开启一个「降智」账号时，插件不抢着关；页面给出「重新应用」按钮。
- 「恢复本插件关闭的账号」只恢复 `ownedOff` 的账号，并把它们设为可调度。
- 修改阈值会按新阈值重算所有「按评分换算」的账号并应用；手动覆盖 / 恢复的账号不变。
- 没有 admin key 时仍可测试、评分，但显示「未应用 / 失败」，不会宣称已经退出调度。

## 安装

需要最新版 Magpie（自带 Bun 和页面服务能力）。不需要 Go、不需要构建。

仓库：<https://github.com/BeanPaste233/magpie_pelican_eval>

```powershell
git clone https://github.com/BeanPaste233/magpie_pelican_eval.git
cd magpie_pelican_eval
npm test                    # Node >= 22，不需要安装任何依赖
npm run pack:release        # 生成 Docker 用的 dist/magpie-pelican-eval-0.1.0.tgz
```

在 Magpie 的插件页添加本目录的绝对路径，例如：

```powershell
magpie plugin add "E:\Projects\magpie_candy_eval"
```

或者在 Magpie 窗口的插件页加入同一个文件夹，然后打开侧栏的 **鹈鹕测评**。

使用本机管理 gateway key（只需一次）：

```powershell
magpie gateway-key add "Pelican Eval Admin"   # 只显示一次 secret
magpie gateway-key admin <id> local          # 只给本机管理权限，不要设 any
```

把 secret 粘贴到页面「调度联动」里保存；保存后不会回显。也可以用环境变量 `MAGPIE_PELICAN_ADMIN_KEY`（优先于本地文件）。key 只保存在插件数据目录的 `secrets.json` 中，不进浏览器状态、不进日志、不写 `magpie.options`。

### Docker / 1Panel（magpie web 管理面板）

本插件已按「Magpie 跑在 Docker，浏览器通过 magpie web 管理面板访问」的方式处理：

- 页面里不要用 `127.0.0.1:3491` 直连；web 管理面板会通过 `magpie.page.service` 把插件服务反向代理成同源相对地址。**不用把 3491 端口映射到宿主机**，更不要把它暴露到公网。
- 页面资源与 `api/…` 请求都用相对地址，所以通过反向代理的域名/子路径（`/magpie/…`）访问也能工作；页面会自动使用 `window.magpie.service`。
- 官方镜像里 `XDG_CONFIG_HOME=/config`，因此插件状态落在容器持久卷的 **`/config/magpie/pelican-eval/`**，重建/更新容器后仍在。插件源码放在 `/config` 下也可跨更新保留。
- `MAGPIE_ADDR=0.0.0.0:3425` 时插件会自行归一化到容器内 `127.0.0.1:3425`；不用改 Compose。
- 页面 token 在 Magpie web 的登录保护之后，由 Magpie 的页面服务代理拿到的；不要绕过 Magpie 面板直接把服务端口对外。

**把发布包放进容器**（先在宿主机仓库目录执行 `npm run pack:release`；`<container>` 换成 1Panel 里的容器名/ID）：

```powershell
docker cp .\dist\magpie-pelican-eval-0.1.0.tgz <container>:/config/
docker exec -it <container> sh -lc "mkdir -p /config/magpie/plugin-sources/pelican-eval && tar -xzf /config/magpie-pelican-eval-0.1.0.tgz -C /config/magpie/plugin-sources/pelican-eval --strip-components=1 && magpie plugin add /config/magpie/plugin-sources/pelican-eval"
```

如果不用 Docker CLI，也可以在 1Panel 的「容器 → 终端」里执行后两组命令，或把文件上传到容器卷里相同的目录。装好后刷新 Magpie web，侧栏打开 **鹈鹕测评**。（页面服务第一次使用时才启动。）

**在容器里创建管理 gateway key**（一次即可；输出里的 secret 只显示一次）：

```powershell
docker exec -it <container> magpie gateway-key add "Pelican Eval Admin"
docker exec -it <container> magpie gateway-key admin <id> local
```

把 secret 粘到「调度联动」里保存。若你的 1Panel 终端进入的就是容器内，可以直接运行后一行命令（不带 `docker exec` 前缀）。

验证地址：用你平时打开 Magpie web 的域名/反代地址（不是 `127.0.0.1`，也不是 3491）。如果页面首次打开显示「插件服务未能打开」，确认 Magpie 是最新版、容器里插件已添加且宿主进程正在运行，然后刷新或关一下再启用插件。Docker 日志/检查可在 1Panel 容器日志看；插件宿主报错由 Magpie 日志显示。

## 使用

1. 打开侧栏「鹈鹕测评」。
2. 在「调度联动」保存本机管理 key（状态显示「管理 key 已配置」）。
3. 在「发起鹈鹕测试」勾选一个或多个 ChatGPT 账号 → 选择模型 → 选择思考等级 → 设置次数 →「开始测试」。
4. 等记录变成「待评分」后点「查看 / 评分」，人工看预览和原始回答，填分数与备注并保存。
5. 「账号状态」会显示可调度/降智、评分、On/Off 和调度闸门是否已生效。失败可点「重试应用」或「重新应用」。
6. 要停用插件或卸载前，如看到「由本插件关闭」，先在页面点「恢复本插件关闭的账号」。插件停用/卸载**不会自动**把账号打开（安全优先）。

## 调度联动的边界

- 只约束经过 Magpie 网关的普通请求。用 `X-Magpie-Account: <pin>` 明确指定的请求仍能打到 Off 账号——复测降智账号正好需要它。
- 直接使用 Codex/Claude 自己登录态、不经过 Magpie 网关的调用不受此控制。
- 管理 API 拒绝操作、账号无法被关闭（如官方保护）或状态校验不一致时，插件只显示「未生效」，不绕过官方规则。
- 账号状态是**账号级**的，不按模型分别存状态。评分上下文（模型、思考等级、题面）存在 `scoreContext` 中。
- 官方若把某模型的所有账号都关掉，官方会返回无可用账号，这是预期结果；页面不会自动把最后一个打开。

## 首版边界 / 未做

- 只支持 ChatGPT 系订阅账号；未实现 API key 类型的 `keys/off|on`。
- 没有自动图片评分、AI 裁判或自动降智。
- 没有定时复测调度；测试是手动发起的。
- 没有自定义 routing `strategies` 或 `onAccount` 中间件；硬过滤完全由官方账号 On/Off 完成。
- 没有账号优先级、权重或路由组修改。
- 测试并发是 1（一个接一个），单次超时 10 分钟；取消是支持的。
- **还没有在真实 Magpie + 真实 ChatGPT 账号上跑过 POC**：本仓库只在 Node 24、Bun 1.5.0 和模拟网关上测试过，并用 Chrome 做了 UI 冒烟。第一次实机验证请按 docs/pelican-eval-scheduling-final-plan.md 第 9 节做。

## 数据与安全

- 数据目录：`$MAGPIE_CONFIG_DIR/pelican-eval`（否则 `$XDG_CONFIG_HOME/magpie/pelican-eval`，否则 `~/.config/magpie/pelican-eval`）。官方 Docker 镜像里就是持久卷的 `/config/magpie/pelican-eval`。
  - `state.json`：阈值、账号状态/所有权、运行元数据与原文（最新每账号 8 条，评分引用的原文保留；单条回答最多 256 KiB UTF-8；运行中/队列中的条目保留）。
  - `secrets.json`：本机管理 gateway key（0600 权限，若操作系统支持）。
- 本地服务只监听 `127.0.0.1`，校验 Host 与 Origin，API 需要每次启动随机生成的页面 token。页面不能直接 fetch 网关，也不读 `plugin-auth.json` 或 `logins.json`。
- 模型生成的 HTML 只在 sandbox iframe 里预览，带 `connect-src 'none'` CSP；从未在宿主页面上下文执行。
- 账号列表和 pin 不包含任何 token/key；`state.json` 同样不含管理 key。

## 开发 / 测试

```powershell
npm test                                   # Node >= 22；全部是模拟网关，不调用真实模型
node scripts/ui-smoke.mjs                 # 可选：Chrome + playwright-core，UI 冒烟
```

- 默认 `npm test` 不依赖任何第三方包。
- 可选 UI 冒烟需要 `npm install --no-save playwright-core` 和本机 Chrome；脚本只连接本地的模拟网关。
- 共 21 项测试（见 `test/`）：题面冻结、预览 CSP、SSE 解析、账号过滤、模型/思考等级、pin 请求、评分触发 Off/On、用户手动 Off 不被打开、手动重开冲突、缺 admin key、restore-owned、阈值重算、重启持久化、token/Origin/Host、取消运行、Magpie server 入口钩子。
- 主要文件：`index.mjs`（Magpie server 钩子）、`lib/service.mjs`（本地服务与 worker）、`lib/gateway.mjs`（网关/流式）、`lib/store.mjs`（持久化）、`lib/admin.mjs`（官方 login/off|on）、`lib/prompt.mjs`（冻结题面与预览提取）、`ui/`、`page/`。

## 依据

- [最终方案](docs/pelican-eval-scheduling-final-plan.md)
- 官方 [reference.md](https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L3310-L3342)（账号清单 / pin）、[管理 API](https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L1379-L1420)、[账号选择](https://github.com/yetone/magpie/blob/452d1c39b2577c1d126a9c7a29b4a9c712ce10aa/docs/reference.md#L2565-L2586)
- `login/off|on` 处理器：`internal/gui/providers.go` 当前发布版；`admin local` 权限：`magpie gateway-key admin <id> local`
- 题面来源：[cpa-plugin-codex-candy-eval](https://github.com/haowang02/cpa-plugin-codex-candy-eval/blob/33d580559423cb0f2a6cf35bc2f3e0b1b5863416/internal/plugin/pelican.go)（MIT）
