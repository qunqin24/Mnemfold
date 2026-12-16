# Mnemfold — OpenCode v2 极简本地记忆插件设计方案

> **目标定位**：专为 **OpenCode v2**（`@opencode/plugin`）打造的极简、透明、缓存友好的本地记忆插件。
>
> **核心理念**：零数据库、零后台常驻进程、零额外 API Key；所有记忆以人类可读的纯 Markdown 文件存在本地，**100% 由主对话自己决定记什么、改什么、删什么**。

---

## 一、核心设计原则

1. **极简克制**：不做后台自动提取、不做后台定时 Dreaming、不做向量数据库。避免脏记忆膨胀、Token 浪费与并发写冲突。
2. **两层透明结构（参考 Claude Code）**：一张限长总目录 `MEMORY.md`（开机常驻）+ 一堆按主题拆分的 `.md` 小纸条（按需读取/搜索）。人类随时可用编辑器直接查看、修改或删除。
3. **保留「用户原话 + 模型理解 + 失效边界」**：因为不做后台回查原始聊天日志，在主题记忆里直接保留关键原话与模型理解，防止记忆越总结越偏，并让后续对话自带过期判断能力。
4. **缓存优先（Cache-First）**：依托 OpenCode v2 原生 `ctx.session.instructions.entry.put` 注入目录索引，不改写系统提示词前缀，会话中途写记忆不强刷指令，保住 KV Cache 命中率；在首次注入、快照失配、切换项目与会话压缩时从磁盘刷新。
5. **只做动态经验记忆，不重复造轮子**：项目静态硬规范继续交给 OpenCode v2 内置的 `AGENTS.md` 与规则系统；Mnemfold 只管跨会话的个人偏好、纠偏记录、隐蔽暗坑与外部入口指针。

---

## 二、存储目录与文件规范

参考 Claude Code 的本地集中存储策略，不污染任何项目仓库的 Git：

```text
~/.config/opencode/memory/                 # 默认根目录（可通过 MNEMFOLD_DIR 环境变量覆盖）
├── global/                                # 全局记忆：跨项目的个人习惯、沟通风格、通用纠偏
│   ├── MEMORY.md                          # 全局目录索引
│   └── <topic>.md                         # 主题记忆文件
└── projects/
    └── <project-key>/                     # 单项目记忆：按 Git 主仓库根路径归一化计算
        ├── MEMORY.md                      # 项目目录索引
        └── <topic>.md                     # 主题记忆文件
```

### 1. 项目标识（`<project-key>`）计算规则
- **Git 仓库**：通过 `git rev-parse --git-common-dir` 解析出主仓库的 **Canonical Git Root**，使得同一仓库的**子目录**和多个 **`git worktree`** 自动共享同一份项目记忆。
- **非 Git 目录**：按工作目录的规范化绝对路径生成。
- **命名格式**：`<可读目录名>-<短哈希>`（如 `mnemfold-a1b2c3d4`），兼顾人类肉眼可辨认与全局唯一不撞名。

### 2. 总目录 `MEMORY.md` 规范
- **由 AI 直接通过工具编辑维护**，灵活决定分组与精简策略。
- **注入上限**：全局与项目索引正文合计默认上限 **200 行 / 20 KB（先到为准）**；超限时尾部截断并附加截断提示，提醒模型抽空合并精简。全局初始预留 40%，项目可用剩余额度，最后按项目实际用量回收余量。固定说明、标题和提示不计入正文预算。

### 3. 主题小纸条 `<topic>.md` 推荐格式
```markdown
---
name: auth-legacy-api-freeze
description: 发版前暂不改动老登录接口，待下周发版后再重构
type: project
expires: 2026-12-23
---

**用户原话**："这次修这个登录 bug 先别动老接口，等下周发版再重构"（2026-12-16）

**我的理解**：当前修登录问题时，保持 `src/auth/legacy.ts` 原样不动，只在外层做兼容处理。

**怎么用 / 何时失效**：仅在本次发版前生效；过了 2026-12-23 发版日或开始登录重构时，这条就过时了，可以直接删掉。
```
- 涉及用户偏好/纠偏/临时约束时，记录关键原话（一两句核心话，而非粘整段聊天记录）+ 模型理解 + 生效/失效边界；
- 纯技术踩坑排查结论，按「踩坑现象 + 原因 + 处理方式」记录，不强行套模板；
- 所有涉及时间点一律写**绝对日期**（如 `2026-12-16`），不写“昨天/下周”。

### 4. 四记四不记边界
- **该记的 4 类**：
  - `user`：用户角色、技术偏好、沟通风格（进 `global/`）。
  - `feedback`：用户纠正过的习惯、踩雷做法、明确认可的工作方式（按范围进 `global/` 或 `projects/`）。
  - `project`：看代码看不出来的项目背景、临时冻结、架构决策、隐蔽暗坑（进 `projects/`）。
  - `reference`：外部文档、看板、监控、测试环境入口链接（进 `projects/`）。
- **明确不记的**：
  - 目录结构、依赖版本、函数实现、一次性临时报错堆栈——直接读源码或查 `git log` 最准，记下来只会随代码演进而过时误导。

---

## 三、给主对话的 6 个记忆工具

通过 OpenCode v2 的 `ctx.tool.transform` 注册，所有路径严格锁死在各自 `scope` 记忆目录下（仅允许 `.md` 文件，拒绝 `..` 与绝对路径越界）：

| 工具名 | 作用 | 参数 | 工具返回值兜底提醒 |
| :--- | :--- | :--- | :--- |
| `memory_read` | 分页读取 | `scope`, `file`, `offset?`, `limit?` | 每次最多 32 KiB，按 Unicode 码点续读，附文件版本 |
| `memory_write` | 新建或覆写 | `scope`, `file`, `content` | 提醒同步主题索引或报告合计预算 |
| `memory_edit` | 精确替换 | `scope`, `file`, `old_text`, `new_text`, `replace_all?` | 默认要求匹配唯一 |
| `memory_delete` | 删除主题 | `scope`, `file` | 保护 MEMORY.md，提醒清理链接 |
| `memory_search` | 多词搜索 | `query`, `scope?`, `max_results?` | 默认 10 条，每段最多 7 行、1 KiB，总输出最多 16 KiB |
| `memory_status` | 按需检查索引和主题 | 无 | 报告用量、未索引文件、失效本地链接、到期日期与读取异常 |

三个修改工具均接受可选的 `expected_version`。在持有文件锁期间比较完整内容的 SHA-256 摘要前 24 位，冲突时要求重读。主题开头元数据中的 `expires: YYYY-MM-DD` 只用于检查时提醒，按本地日期判断，不自动删除。

---

## 四、OpenCode v2 生命周期与缓存保护机制

> 注：`ctx.session.instructions` 目前属于 OpenCode v2 的实验性会话指令 API，插件对其调用做了容错与 256KB 体积保护。

1. **插件注册（`Plugin.define`）**：
   - 注册上述 6 个工具（`ctx.tool.transform`），划分 `mnemfold:read` / `mnemfold:write` 权限标识；
   - 挂载 `prompt`、`context`、`compaction` 三个会话钩子，并订阅 `session.created` / `session.compaction.ended` / `session.moved` / `session.deleted` 事件（带自动退避重连）。
2. **新会话注入与重启/Fork 复用**：
   - 新会话创建（`session.created`）或已有会话首次 `prompt` 时，先通过 `ctx.session.instructions.entry.list` 检查是否已存在 `mnemfold-memory` 持久条目。仅复用格式版本、项目键和配置摘要匹配的快照，缺少标记时重建一次；
   - 否则从硬盘读取 `global/MEMORY.md` 与 `projects/<key>/MEMORY.md`（执行合计 200 行 / 20KB 截断保护，并以 `<memory-index>` 标签包裹隔离），通过 **`ctx.session.instructions.entry.put`** 一次性写入会话指令。
3. **子代理隔离（`parentID`）**：
   - 识别带 `parentID` 的子代理会话：不注入长期记忆目录，在 `context` 钩子中剔除写工具并在写工具执行入口二次拦截，身份查询失败时同样禁止注入和写入，后续再重试。
4. **对话中途写记忆——按路径串行 + 不强刷前缀**：
   - 同一文件的写、改、删在模块内排队，跨进程使用同目录的临时锁目录。只回收已确认持有进程退出的锁，等待超时后返回错误。适用于单机本地存储；
   - 写完后**故意不立刻覆盖会话指令**，减少插件自身引起的缓存失效，实际命中率取决于宿主和模型服务。
5. **压缩同步刷新与切目录处理**：
   - 在 `ctx.session.hook("compaction")` 中同步从磁盘重读最新 `MEMORY.md` 并按内容哈希去重后更新 `mnemfold-memory`（消除压缩后首步异步竞态），并以 `session.compaction.ended` 兜底；
   - 监听 `session.moved` 使旧状态失效。源实例尝试移除自己的快照，目标实例在收到事件或首次提示时校验并加载自己的索引。磁盘文件保持原位。

---

## 五、与 Claude Code 记忆机制对比

| 对比维度 | Claude Code 记忆机制 | Mnemfold（OpenCode v2） | 取舍理由 |
| :--- | :--- | :--- | :--- |
| **静态硬规则** | `CLAUDE.md`（5 层作用域）+ `.claude/rules/` | 交给 OpenCode v2 内置 `AGENTS.md` 与规则系统 | 不重复造轮子，专注动态经验记忆 |
| **存储与隔离** | `~/.claude/projects/<git-root>/memory/`（缺独立全局自动记忆） | `~/.config/opencode/memory/global/` + `projects/<git-root>/` | 继承 Git 根目录跨 worktree 共享，并补齐跨项目全局记忆 |
| **文件结构与上限** | `MEMORY.md`（200 行 / 25KB）+ 主题 `.md`（AI 直接编辑） | `MEMORY.md`（200 行 / 20KB）+ 主题 `.md`（AI 直接编辑） | 沿用最透明可控的格式，工具返回附带行数与同步提醒 |
| **记忆内容写法** | 结论 + `Why` + `How to apply` | **用户关键原话 + 模型理解 + 生效/失效边界** | 不做后台回查日志，用原话补齐语境防理解跑偏、自带过期判断 |
| **谁负责增删改** | 主对话 + 后台 `extractMemories` 异步提取 | **100% 主对话自主增删改** | 省去后台提取请求，减少并发冲突 |
| **检索旧记忆** | 无全文搜工具；后台 `findRelevantMemories` 调轻量 LLM 挑 Top-5 | **开机读目录 + `memory_search` 本地关键词搜 + `memory_read`** | 省去额外路由模型费用，补齐全文检索能力 |
| **过期记忆整理** | 后台 `AutoDream`（24h + 5 会话 + 锁自动跑 4 阶段整理） | **无后台定时任务**；读到过时顺手改/删，随时可口头让 AI 整理 | 极简零后台维护成本 |
| **缓存与压缩处理** | 手搓 `<system-reminder>` 避开前缀 + 三阶自研压缩 | **OpenCode v2 原生 `instructions.entry.put`** + 压缩后重读刷新 | 保持会话中途的记忆前缀稳定 |

---

## 六、代码工程结构规划

```text
Mnemfold/
├── DESIGN.md                  # 本设计方案文档
├── README.md                  # 安装、配置与使用说明
├── package.json               # OpenCode v2 插件包配置（@opencode/plugin）
├── tsconfig.json              # TypeScript 严格类型配置
├── src/
│   ├── index.ts               # OpenCode v2 插件主入口（Plugin.define）
│   ├── session.ts             # 身份识别、快照校验、会话生命周期
│   ├── lock.ts                # 进程内排队与跨进程文件锁
│   ├── status.ts              # 索引与到期检查
│   ├── text.ts                # Unicode 分页与字节限制
│   ├── paths.ts               # 记忆目录解析、Canonical Git Root 识别、路径安全校验
│   ├── store.ts               # 文件读写、局部编辑、删除、行数统计与搜索核心引擎
│   ├── prompt.ts              # MEMORY.md 加载截断与给主对话的精简提示词拼装
│   └── tools.ts               # 6 个记忆工具定义与执行逻辑（含防翻车提醒）
└── test/
    ├── paths.test.ts          # 路径隔离、防越界、Git Root / worktree 测试
    ├── store.test.ts          # 读写、局部替换、删除保护、全文搜索测试
    ├── prompt.test.ts         # 200 行 / 20KB 截断、空目录渲染测试
    ├── opencode.mjs           # 本地 OpenCode 宿主验证
    └── plugin.test.ts         # OpenCode v2 插件模拟测试（工具注册、注入、缓存保护、压缩刷新）
```
