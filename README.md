# Mnemfold

[![CI](https://github.com/qunqin24/Mnemfold/actions/workflows/ci.yml/badge.svg)](https://github.com/qunqin24/Mnemfold/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/mnemfold)](https://www.npmjs.com/package/mnemfold)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

Mnemfold 是 **OpenCode v2** 的本地 Markdown 记忆插件。它把个人偏好和项目经验分开保存，新会话只加载索引，详细内容按需读取。无需额外的 API Key、数据库或后台进程。

## 快速安装

在终端执行一次，即可为所有项目安装并自动跟随最新正式版。

```bash
opencode plugin add mnemfold@latest
```

重新启动 OpenCode，在主对话中试试「请用 `memory_status` 检查当前项目和全局记忆」。首次使用时目录可能为空，写入第一条记忆时会自动创建。

已有旧版配置时，直接将原条目中的 `mnemfold` 或本地路径改为 `mnemfold@latest`，保留已有的 `options`。如果之前用软链接安装，请先移除该链接，避免重复加载。

## 自定义配置

在全局 `opencode.json` 或 `opencode.jsonc` 的 `plugins` 数组中，将安装命令添加的字符串替换为下面的对象。保留其他插件和配置。示例使用默认值。

```jsonc
{
  "plugins": [
    {
      "package": "mnemfold@latest",
      "options": {
        "memoryDir": "~/.config/opencode/memory",
        "maxIndexLines": 200,
        "maxIndexBytes": 20480
      }
    }
  ]
}
```

两份索引正文合计最多加载 200 行或 20 KiB，先达到的限制生效。如果使用环境变量 `MNEMFOLD_DIR` 指定记忆根目录，请省略优先级更高的 `memoryDir`。

## 更新与锁定版本

[OpenCode 的插件管理器](https://opencode.ai/docs/plugins/) 在启动时和之后每隔 24 小时检查自动更新，安装并重新加载符合条件的新版本。修改配置中已有的包名即可切换更新策略。

| 配置中的包名 | 更新策略 |
| --- | --- |
| `mnemfold@latest` | 自动跟随最新正式版（推荐） |
| `mnemfold@^0.1.0` | 自动更新到兼容的 0.1.x 正式版 |
| `mnemfold` | 保留已安装版本，手动更新 |
| `mnemfold@0.1.0` | 固定版本，升级时需修改配置 |

如需立即检查或更新，请使用配置中的完整包名。例如，使用推荐配置时执行以下命令。

```bash
opencode plugin check mnemfold@latest
opencode plugin update mnemfold@latest
```

如果安装时只写了 `mnemfold`，两条命令也只写 `mnemfold`。遇到 `Plugin is not configured` 时，先核对配置中的版本后缀。

## 卸载

使用推荐命令安装的用户可以在终端执行以下命令。

```bash
opencode plugin remove mnemfold@latest
```

其他版本请换成配置中的完整包名。手动配置的用户也可以删除 `plugins` 数组中对应的条目。更新和卸载插件都会保留独立存放的记忆文件。若需彻底清除记忆，请先确认实际的记忆目录并备份。

## 目录结构

默认保存在用户主目录（不污染项目仓库 Git，可通过 `MNEMFOLD_DIR` 或插件选项 `memoryDir` 自定义）：

```text
~/.config/opencode/memory/
├── global/                    # 跨项目个人偏好与习惯
│   ├── MEMORY.md              # 总目录索引
│   └── <topic>.md
└── projects/
    └── <project-key>/         # 按 Git 主仓库根路径归组（worktree 自动共享；非 Git 目录按目录路径隔离）
        ├── MEMORY.md          # 项目目录索引
        └── <topic>.md
```

只有确认身份的主会话可以写入。子代理可按权限读取、搜索和检查状态。会话中途写入不会立即替换索引快照，压缩时会刷新。设计细节见 [DESIGN.md](./DESIGN.md)。

## 提供给主对话的工具

| 工具名 | 权限标识 | 说明 |
| :--- | :--- | :--- |
| `memory_read` | `mnemfold:read` | 按页读取文件，返回完整文件的版本号和大小 |
| `memory_search` | `mnemfold:read` | 按关键词搜索，默认展示 10 条，输出最多 16 KiB |
| `memory_status` | `mnemfold:read` | 检查索引用量、未索引主题、失效链接与到期提醒 |
| `memory_write` | `mnemfold:write` | 新建或整篇覆写记忆文件（按路径加锁串行） |
| `memory_edit` | `mnemfold:write` | 局部查找替换（修改 `MEMORY.md` 主力工具） |
| `memory_delete` | `mnemfold:write` | 删除过时主题文件（保护 `MEMORY.md` 不可误删） |

> 注：本插件使用了 OpenCode v2 的 `ctx.session.instructions`（当前归属实验性会话指令 API）。

---

## 使用与维护

- **读取长文件**。单文件上限 512 KiB。每次 `memory_read` 最多返回 32 KiB，`offset` 从 0 开始，`limit` 为正整数，两者按 Unicode 码点计数，换行也计入。可直接使用返回的 `next_offset` 续读。
- **避免覆盖新内容**。先用 `memory_read` 读取文件，将返回的 `version` 传给 `memory_write`、`memory_edit` 或 `memory_delete` 的可选参数 `expected_version`。内容已变化时工具会拒绝操作。省略时兼容旧行为，整篇覆写仍会替换已有内容。
- **检查过期记忆**。需要整理时请主对话调用 `memory_status`。该工具按需检查两个作用域的主题文件，识别下方格式的顶层日期和普通的本地 Markdown 链接，例如 `[接口](./api.md)`。按本地日期从到期日当天开始提示，核实后再处理。没有定时扫描或自动删除。
- **迁移旧快照**。旧版无标记的会话指令首次使用时重建一次，磁盘 Markdown 无需迁移。切换目录时源项目尝试移除自己的快照，目标插件尚未加载时会在收到首条提示时补上索引。

主题文件可选的开头示例为

```markdown
---
name: api-freeze
type: project
expires: 2027-01-15
---

发版前保留现有接口，发版后重新确认限制。
```

## 数据边界

记忆文件是本地明文。被注入或读取的内容可能随上下文发送给当前配置的模型服务，也可能保留在 OpenCode 会话记录中。写入和编辑会拦截部分常见私钥、API Key 和访问令牌格式，仍需自行脱敏。手工放入的文件不会自动清理。

新建目录和写入的文件在支持 POSIX 权限的环境中分别使用 `0700` 和 `0600`。同一台机器上的插件实例通过文件锁协调操作。请使用本地文件系统，其他编辑器和其他主机不会遵守这套锁。

## 本地安装与开发

### 使用发布包

从 [GitHub Releases](https://github.com/qunqin24/Mnemfold/releases) 下载同一版本的 `.tgz` 和 `SHA256SUMS`，校验后解压。将配置示例中的 `package` 改为解压得到的 `package/` 目录的绝对路径。更新时解压新版本，修改路径并重启 OpenCode。记忆目录应放在插件目录之外。

### 从源码开发

准备 Bun 和 Node.js 22 或更高版本，在仓库根目录运行以下命令。若已通过 npm 安装，请先移除对应的插件配置。

```bash
bun install --frozen-lockfile
bun run build
mkdir -p ~/.config/opencode/plugins
ln -s "$PWD" ~/.config/opencode/plugins/mnemfold
```

本地插件由开发者自行更新。拉取最新代码后重新安装依赖、构建并重启 OpenCode。卸载时只需移除上面创建的软链接。

```bash
git pull --ff-only
bun install --frozen-lockfile
bun run build
bun run typecheck
bun test
```

已安装 OpenCode v2 时可额外运行 `bun run test:opencode`。脚本会构建插件，在临时目录中启动仅监听本机的测试服务，验证主会话、子会话和首次跨项目切换。测试消息仅入队，不启动模型。

## 版本与发布

见 [更新日志](./CHANGELOG.md) 和 [维护者发版指南](https://github.com/qunqin24/Mnemfold/blob/main/RELEASING.md)。main 和拉取请求会自动运行 CI。推送指向 main 历史的版本标签后自动发布，正式版使用 `vX.Y.Z`，候选版使用 `vX.Y.Z-rc.N`。手动运行 Release 仅执行预演。

## 开源协议

Mnemfold 采用 [MIT 许可证](./LICENSE) 开源。
