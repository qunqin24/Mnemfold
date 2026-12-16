# Mnemfold 发版指南

日常开发只需在 [CHANGELOG.md](./CHANGELOG.md) 的 `## [Unreleased]` 下补充用户可见的变化。保留标题，发布时工作流会归档条目、更新 `package.json` 并创建同版本的 Git 标签。没有手写说明时取上个标签以来的非合并提交标题。日期按 UTC 计算。

## 选择版本

在 [Release](https://github.com/qunqin24/Mnemfold/actions/workflows/release.yml) 选择 **Run workflow**，分支选择 `main`。先用 `preview` 检查版本、说明和构建包，确认无误后对同一提交选择 `publish`。若 main 已改变，请重新预览。

| bump | 何时选用 | 示例 |
| --- | --- | --- |
| `initial` | 首次正式发布，沿用现有版本 | 0.1.0 |
| `initial-rc` | 首次先发候选版 | 0.1.0-rc.0 |
| `patch` | 兼容性修复 | 0.1.0 → 0.1.1 |
| `minor` | 向后兼容的新功能 | 0.1.0 → 0.2.0 |
| `major` | 不兼容变更或进入 1.0 | 0.1.0 → 1.0.0 |
| `prepatch`、`preminor`、`premajor` | 开始相应版本的候选周期 | 0.1.0 → 0.2.0-rc.0 |
| `prerelease` | 追加候选版 | 0.2.0-rc.0 → 0.2.0-rc.1 |
| `stable` | 将候选版转正 | 0.2.0-rc.1 → 0.2.0 |

候选期只允许 `prerelease` 或 `stable`。转正时建议在未发布区补充整轮变更摘要。普通发版要求上个版本后有新提交或说明。

## 预演与发布

在仓库根目录运行以下命令。首次发布后，将 `initial` 换成表中的选项。

```bash
git pull --ff-only
git fetch --tags
bun install --frozen-lockfile
bun run release:prepare initial
bun run release:pack
gh workflow run release.yml --ref main -f bump=initial -f mode=preview
```

本地 `release:prepare` 默认只打印预览，`release:pack` 打包当前磁盘版本。远端预演在临时工作区实际更新版本，运行类型检查、测试、构建、OpenCode 验证和 npm 模拟发布。下载该次运行的 Artifact 可检查拟发布的包，保留 14 天。

正式发布使用 `mode=publish`。通过全部检查后，工作流原子推送版本提交和 `vX.Y.Z` 标签，上传已验证的 tarball 和校验文件，再公开 GitHub Release。候选版标为 Pre-release。发版后本地执行 `git pull --ff-only && git fetch --tags`。

## 可选的 npm 发布

[Publish to npm](https://github.com/qunqin24/Mnemfold/actions/workflows/npm.yml) 从公开的 GitHub Release 下载同一份包，核对 SHA-256 和标签中的包元数据。仅接受 main 分支触发的任务。正式版使用 `latest`，且须为 GitHub 最新正式版。候选版使用 `next`。

首次建立 npm 包归属时，在已授权的维护者终端使用已发布的包。以下最后一条命令会公开发布，不可复用相同版本号。

```bash
npm login --registry=https://registry.npmjs.org/
npm whoami
dest=$(mktemp -d)
gh release download v0.1.0 --dir "$dest" --pattern '*.tgz' --pattern SHA256SUMS &&
  (cd "$dest" && shasum -a 256 -c SHA256SUMS &&
    npm publish ./mnemfold-0.1.0.tgz --ignore-scripts --access public --tag latest)
```

如首次发候选版，替换版本号并使用 `--tag next`。后续版本按 [npm Trusted Publishers](https://docs.npmjs.com/trusted-publishers/) 配置 GitHub Actions，所有者填 `qunqin24`，仓库填 `Mnemfold`，工作流填 `npm.yml`，环境填 `npm`，允许 `npm publish`。在准备好下一次发布时再绑定，留意 npm 提示的首次验证期限。工作流使用 OIDC，无需保存 npm 令牌。

在 **Publish to npm** 选择 main，输入完整标签，先运行 `preview`，再运行 `publish`。已手动发布的版本无需重复发布。

## 失败恢复

- 检查失败或 main 已前进时，修正后从最新 main 重新预演。不要强推版本提交或移动已发布标签。
- 标签推送成功但上传失败时，在原运行中选择 **Re-run failed jobs**。工作流核对原始提交和版本文件后继续处理草稿。若运行产物已过期，从原标签重新构建并核实校验值后手动补齐草稿。
- npm 失败时先用 `npm view mnemfold@版本号 version` 确认是否已发布。仅重试缺失的分发步骤。若已发布的代码有误，修复后发新版本。
