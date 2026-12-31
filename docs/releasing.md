# 维护与发布

默认通过 GitHub 分发，无需注册 npm 账号或配置 `NPM_TOKEN`。工作流使用 npm 命令行运行测试和本地打包，这些操作无需登录。

## GitHub 安装与商店收录

保持仓库公开，在 GitHub 的 Topics 中添加 `magpie-plugin`。将 `package.json`、`index.mjs`、`page`、`ui` 和 `lib` 放在默认分支根目录。本项目可由 [Magpie 第三方插件索引](https://usemagpie.ai/docs/zh/plugins#publish) 直接读取，更新索引可能有延迟。

将验证通过的改动推送到 `main` 后，用户即可用以下命令安装默认分支的源码。GitHub Release 用于提供固定版本的离线包。

```sh
magpie plugin add github:BeanPaste233/magpie_pelican_eval
```

## 发布前检查

1. 更新 `package.json` 的版本和 README 中的安装包名。`magpie.summary` 提供中文、英文两行简介，每种语言限一行且不超过 300 个 UTF-8 字节。商店从 `magpie.icon` 的 HTTPS 地址读取图标，侧栏使用 `magpie.page.icon` 的本地文件。
2. 按 [开发与验证](../README.md#开发与验证) 跑回归、浏览器和 Docker 检查。界面变化时加 `--screenshots` 重新生成两张截图，确认只出现示例账号。发布前检查 `git diff --check`、`git status --short` 和所有待提交的文件。不要提交密钥、登录态、账号数据或个人的部署路径。
3. `npm run pack:release` 检查包名、版本、入口、双语简介和文件白名单，并输出压缩包和 SHA-256 文件。新增运行文件时同步更新 `package.json` 与 `scripts/pack.mjs` 中的清单。

## 发布 GitHub Release

仓库的 Actions 需要允许运行官方 Actions 和创建 Release。可用 Rulesets 限制 `v*` 标签的创建和修改。对 `main` 的普通推送、Pull Request 和手动运行工作流只做验证。

确认 `main` 上的检查通过后，在目标提交上创建与包版本匹配的标签。以下命令会触发公开发布。

```sh
git tag -a v0.13.1 -m "账号降级检测 v0.13.1"
git push origin refs/tags/v0.13.1
```

[发布工作流](../.github/workflows/release.yml) 完成测试、打包和 Docker 检查后，创建 GitHub Release 并附上压缩包与 SHA-256 校验文件。默认情况下 `npm` 任务显示为 `Skipped`，无需处理。

## 验证结果

- 在 Releases 下载压缩包和校验文件，在同一目录运行 `sha256sum -c magpie-pelican-eval-0.13.1.tgz.sha256`。
- 在 Magpie 的「插件 → 发现」搜索「账号降级检测」，核对版本、图标和简介。安装后核对侧栏、深浅主题和页面代理。
- Docker 回归使用隔离容器与模拟网关。实机验收请在独立测试环境按[验收清单](pelican-eval-scheduling-final-plan.md#9-poc-验收清单上线前必须跑)确认，使用可恢复的测试账号并核对额度。

## 可选的 npm 分发

如需额外发布到 npm，再执行以下步骤。

1. 确认 [npm 包名](https://www.npmjs.com/package/magpie-pelican-eval) 和账号权限。首次使用短期令牌时，在仓库 Settings → Secrets and variables → Actions → Secrets 中配置 `NPM_TOKEN`，按 npm 自动化发布要求设置最小权限和双重验证。不要把令牌写入代码或日志。
2. 在同一设置页的 **Variables** 中创建仓库变量 `PUBLISH_NPM`，值设为 `true`。从下一次推送匹配的版本标签开始，GitHub Release 与 npm 使用同一份已验证的压缩包，两个任务独立运行。
3. 包创建后，可按 [npm 可信发布](https://docs.npmjs.com/trusted-publishers/) 配置 GitHub Actions。仓库为 `BeanPaste233/magpie_pelican_eval`，工作流为 `release.yml`，不设置环境名，允许执行 `npm publish`。启用后撤销首次令牌并删除 `NPM_TOKEN`，保留 `PUBLISH_NPM=true`。
4. 通过 `npm view magpie-pelican-eval version repository.url --registry=https://registry.npmjs.org/` 核对版本和仓库地址。若一个渠道失败，只重跑失败的任务。删除 `PUBLISH_NPM` 或将它设为 `false` 即可停止后续 npm 发布。
