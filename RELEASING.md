# Mnemfold 发版指南

## 推送版本标签

在 [CHANGELOG.md](./CHANGELOG.md) 的 `## [Unreleased]` 下写面向用户的更新说明，并与代码一起提交。保留标题。说明为空时自动采用上个版本以来的提交标题。发布包以标签为准，无需手动改 `package.json`。

在 main 上完成提交后，首次正式发布执行以下命令。最后一条命令会公开发布。

```bash
git tag -a v0.1.0 -m "Mnemfold v0.1.0"
git push --atomic origin main v0.1.0
```

如果提交已经推送到 main，只需推送新建的标签，例如 `git push origin v0.1.0`。轻量标签也可用。一次推送一个版本，等待完成后执行 `git pull --ff-only`。普通提交只运行 CI。线上发布仅由新增版本标签触发。

| 变更 | 示例标签 | npm 渠道 |
| --- | --- | --- |
| 兼容修复 | `v0.1.1` | latest |
| 兼容新功能 | `v0.2.0` | latest |
| 重大或不兼容变更 | `v1.0.0` | latest |
| 候选版 | `v0.2.0-rc.0`、`v0.2.0-rc.1` | next |
| 候选版转正 | `v0.2.0` | latest |

标签必须指向 main 历史中的提交，并高于已有版本。支持 `vX.Y.Z` 和 `vX.Y.Z-rc.N`。工作流不会移动标签。发布说明中的日期取提交日期（UTC）。

## 可选预演

在仓库根目录运行以下命令。远端预演使用已推送的 main，不会创建标签或发布。

```bash
git fetch --tags
bun run release:prepare v0.1.0
bun run release:pack
gh workflow run release.yml --ref main -f tag=v0.1.0
```

本地 `release:prepare` 默认只打印拟发布版本，也支持 `initial`、`initial-rc`、`patch`、`minor`、`major`、`prepatch`、`preminor`、`premajor`、`prerelease`、`stable`。本地 `release:pack` 打包当前磁盘版本。

在 [Release 工作流](https://github.com/qunqin24/Mnemfold/actions/workflows/release.yml) 查看远端预演或正式发布。两者都执行类型检查、测试、构建、OpenCode 验证、包清单校验和 npm 模拟发布。每次运行保留 14 天构建产物。

正式发布将校验过的 `.tgz` 和 `SHA256SUMS` 附到 GitHub Release。若 main 仍指向标签提交，机器人会追加一次版本和更新日志同步提交。实际版本以发布包和标签为准。若 main 已前进或受分支保护，请对照运行产物合并元数据，保留新提交的改动。

## npm 首次授权

GitHub Actions 使用独立的 `npm` 环境，部署规则仅允许 `v*` 标签。电脑上的 `npm login` 不会登录远端运行器。首次发布可选择以下一种方式。

1. **本地首发**。尚未在 npm 建立包且未提供首发令牌时，工作流会保留 GitHub Release 并提示跳过 npm。在维护者终端运行以下命令，直接使用 GitHub 已验证的压缩包。请替换为实际版本号，候选版使用 `--tag next`。
2. **自动首发**。推送首个标签前，在仓库 Settings → Environments → npm 中添加环境密钥 `NPM_TOKEN`，使用有权新建该包的短期细粒度发布令牌。仅在注册表返回 404 时使用。成功后删除该密钥。

```bash
npm login --registry=https://registry.npmjs.org/
npm whoami
dest=$(mktemp -d)
gh release download v0.1.0 --dir "$dest" --pattern '*.tgz' --pattern SHA256SUMS &&
  (cd "$dest" && shasum -a 256 -c SHA256SUMS &&
    npm publish ./mnemfold-0.1.0.tgz --ignore-scripts --access public --tag latest)
```

后续发版前，在 npm 包设置中按 [Trusted Publishers](https://docs.npmjs.com/trusted-publishers/) 配置 GitHub Actions。所有者填 `qunqin24`，仓库填 `Mnemfold`，工作流文件填 `release.yml`，环境填 `npm`，允许 `npm publish`。留意 npm 首次验证期限。之后推送标签会自动通过 OIDC 发布，附带来源证明。

## 失败恢复

- 测试失败时修复后推送新版本标签。仅临时网络问题可以重跑原任务。
- 上传失败时在原运行选择 **Re-run failed jobs**，继续处理草稿。已公开的包和校验文件不会被覆盖。
- npm 失败时，先用 `npm view mnemfold@版本号 version` 确认是否已经发布。若未发布，修复授权后只重跑失败任务。需要修复已发布的代码时使用新版本号。
