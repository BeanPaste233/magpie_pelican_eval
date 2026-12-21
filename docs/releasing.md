# 维护与发布

## 发布前检查

1. 确认仓库公开、默认分支为 `main`，GitHub 的 Topics 包含 `magpie-plugin`。根目录必须保留 `package.json`、`index.mjs`、`page`、`ui` 和 `lib`。插件使用独立的 GitHub 仓库，可在 [Magpie 的第三方插件区](https://usemagpie.ai/docs/zh/plugins#publish) 被发现。索引更新有延迟。
2. 更新 `package.json` 的版本和 README 中的安装包名。`magpie.summary` 提供中文、英文两行简介，每种语言限一行且不超过 300 个 UTF-8 字节。商店从 `magpie.icon` 的 HTTPS 地址读取图标，侧栏使用 `magpie.page.icon` 的本地文件。
3. 按 [开发与验证](../README.md#开发与验证) 跑回归、浏览器和 Docker 检查。界面变化时加 `--screenshots` 重新生成两张截图，确认只出现示例账号。发布前检查 `git diff --check`、`git status --short` 和所有待提交的文件。不要提交密钥、登录态、账号数据或个人的部署路径。
4. `npm run pack:release` 检查包名、版本、入口、双语简介和文件白名单，并输出压缩包和 SHA-256 文件。新增运行文件时同步更新 `package.json` 与 `scripts/pack.mjs` 中的清单。可在离线环境再次检查归档。

```sh
npm publish ./dist/magpie-pelican-eval-0.2.0.tgz --dry-run --ignore-scripts --access public --registry=https://registry.npmjs.org/
```

## 一次性授权

- GitHub 仓库的 Actions 需要允许运行官方 Actions 和创建 Release。发布任务只接受本仓库推送的 `v` 前缀标签，建议用仓库 Rulesets 限制 `v*` 标签的创建和修改。
- 首次发布前确认 [npm 包名](https://www.npmjs.com/package/magpie-pelican-eval) 可用，发布账号有创建该包的权限。使用 npm 支持的首发授权方式。若首次使用令牌，在 GitHub 的仓库 Settings → Secrets and variables → Actions 新建 `NPM_TOKEN`，仅授予完成首发所需权限，设置短有效期，并按 npm 的自动化发布要求处理双重验证。不要将令牌写进源码、日志或聊天。
- 包创建后，在 npm 的 Trusted Publisher 中设置 GitHub Actions，仓库所有者 `BeanPaste233`，仓库 `magpie_pelican_eval`，工作流 `release.yml`，不设置环境名，并允许直接执行 `npm publish`。配置完成后撤销首次令牌并删除仓库中的 `NPM_TOKEN`。后续通过 [npm 可信发布](https://docs.npmjs.com/trusted-publishers/) 使用短期 OIDC 身份。

## 版本发布

普通推送到 `main`、Pull Request 和手动运行工作流只做验证。确认默认分支已包含全部改动，检查通过后，在目标提交上创建与包版本完全相同的标签。推送这个标签会触发对外发布。

```sh
git tag -a v0.2.0 -m "鹈鹕测评 v0.2.0"
git push origin refs/tags/v0.2.0
```

[发布工作流](../.github/workflows/release.yml) 只打一次包，将验证过的同一份压缩包交给两个独立任务。GitHub Release 提供压缩包和校验文件。npm 发布使用公开访问和来源证明。两个任务都检查 SHA-256，不向测试任务传入发布凭据。

如果只有一个发布渠道失败，在 Actions 中只重跑失败的任务。npm 版本已存在时，工作流核对远端完整性摘要，内容不同即停止。遇到已发布的错误版本，使用新版本号修正，不移动既有标签。

## 验证结果

- 在 Releases 下载压缩包和校验文件，在同一目录运行 `sha256sum -c magpie-pelican-eval-0.2.0.tgz.sha256`。
- 运行 `npm view magpie-pelican-eval version repository.url --registry=https://registry.npmjs.org/`，确认版本和仓库地址。
- 在 Magpie 的「插件 → 发现」搜索「鹈鹕测评」，核对版本、图标和简介。安装后核对侧栏、深浅主题和页面代理。
- Docker 回归使用隔离容器与模拟网关。实机验收请在独立测试环境按[验收清单](pelican-eval-scheduling-final-plan.md#9-poc-验收清单上线前必须跑)确认，使用可恢复的测试账号并核对额度。
