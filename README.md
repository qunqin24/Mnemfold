# Mnemfold

[![CI](https://github.com/qunqin24/Mnemfold/actions/workflows/ci.yml/badge.svg)](https://github.com/qunqin24/Mnemfold/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

专为 **OpenCode v2**（`@opencode/plugin`）打造的极简本地 Markdown 记忆插件。

- **零黑盒**：纯本地 Markdown 文件，零数据库、零额外 API Key、零后台常驻进程。
- **主对话自治**：仅确认身份的主会话可写入长期记忆。子代理可按权限读取、搜索和检查状态，不自动注入索引。
- **原话 + 理解**：主题记忆推荐同时保留用户关键原话、模型理解与失效边界，严禁保存 API Key/Token/密码等敏感凭据。
- **缓存友好**：基于 OpenCode v2 `ctx.session.instructions.entry.put` 注入，重启/热重载/Fork 时通过 `entry.list` 复用与当前项目、配置和格式版本匹配的快照，会话中途写记忆不强刷前缀，压缩时通过 `compaction` 钩子同步刷新。

详细架构设计与 Claude Code 对比见 [DESIGN.md](./DESIGN.md)。

---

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

---

## 安装与配置（OpenCode v2）

可从 [GitHub Releases](https://github.com/qunqin24/Mnemfold/releases) 下载已发布版本的 `.tgz` 与 `SHA256SUMS`。校验后解压，将下方配置的 `package` 设为解压得到的 `package/` 目录的绝对路径。首次发版前或参与开发时，请从源码构建。

先构建产物（同时兼容 Bun 与 Node.js >= 22 运行时）：

```bash
bun install
bun run build
```

### 方式一：软链接到全局本地插件目录（在插件项目根目录运行）

```bash
mkdir -p ~/.config/opencode/plugins
ln -sfn "$PWD" ~/.config/opencode/plugins/mnemfold
```

### 方式二：在 `opencode.json` / `opencode.jsonc` 中声明并自定义选项

```jsonc
{
  "plugins": [
    {
      "package": "<path-to-mnemfold>",
      "options": {
        "memoryDir": "~/.config/opencode/memory",
        "maxIndexLines": 200,
        "maxIndexBytes": 20480
      }
    }
  ]
}
```

*(也可通过环境变量 `MNEMFOLD_DIR` 指定记忆根目录。)*

---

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

## 开发与验证

```bash
bun install
bun run build
bun run typecheck
bun test
```

已安装 OpenCode v2 时可额外运行 `bun run test:opencode`。脚本会构建插件，在临时目录中启动仅监听本机的测试服务，验证主会话、子会话和首次跨项目切换。测试消息仅入队，不启动模型。

## 版本与发布

见 [更新日志](./CHANGELOG.md) 和 [维护者发版指南](https://github.com/qunqin24/Mnemfold/blob/main/RELEASING.md)。main 和拉取请求会自动运行 CI。推送指向 main 历史的版本标签后自动发布，正式版使用 `vX.Y.Z`，候选版使用 `vX.Y.Z-rc.N`。手动运行 Release 仅执行预演。

## 开源协议

Mnemfold 采用 [MIT 许可证](./LICENSE) 开源。
