import type { Plugin } from "@opencode/plugin"
import { INDEX_FILENAME, type MemoryScope } from "./paths.js"
import { clip, pageText } from "./text.js"
import { memoryStatus } from "./status.js"
import { MAX_READ_BYTES, MAX_SEARCH_BYTES, MAX_INDEX_BYTES, MAX_INDEX_LINES, type MemoryStore } from "./store.js"

export type ToolEditor = Parameters<Parameters<Plugin.Context["tool"]["transform"]>[0]>[0]

export const READ_PERMISSION = "mnemfold:read"
export const WRITE_PERMISSION = "mnemfold:write"
export const WRITE_TOOL_NAMES = ["memory_write", "memory_edit", "memory_delete"] as const

export interface MemoryToolsOptions {
  readonly maxIndexLines?: number
  readonly maxIndexBytes?: number
  readonly isWriteAllowed?: (sessionID: string) => Promise<boolean> | boolean
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("工具参数必须是一个 JSON 对象。")
  }
  return value as Record<string, unknown>
}

function readScope(record: Record<string, unknown>, field = "scope"): MemoryScope {
  const value = record[field]
  if (value === "global" || value === "project") {
    return value
  }
  throw new Error(`参数 ${field} 必须是 "global" 或 "project"。`)
}

function readSearchScope(record: Record<string, unknown>): "all" | MemoryScope {
  const value = record.scope
  if (value === undefined) return "all"
  if (value === "all" || value === "global" || value === "project") {
    return value
  }
  throw new Error('参数 scope 必须是 "all"、"global" 或 "project"。')
}

function readString(record: Record<string, unknown>, field: string, allowEmpty = false): string {
  const value = record[field]
  if (typeof value !== "string") {
    throw new Error(`参数 ${field} 必须是字符串。`)
  }
  if (!allowEmpty && value.length === 0) {
    throw new Error(`参数 ${field} 不能为空。`)
  }
  return value
}

function readOptionalBoolean(record: Record<string, unknown>, field: string, fallback: boolean): boolean {
  const value = record[field]
  if (value === undefined) return fallback
  if (typeof value !== "boolean") {
    throw new Error(`参数 ${field} 必须是布尔值。`)
  }
  return value
}

const versionField = {
  type: "string",
  description: "可选。传入 memory_read 返回的 version，若内容已变更则取消本次操作。",
} as const

function expectedVersion(input: Record<string, unknown>) {
  return input.expected_version === undefined ? undefined : readString(input, "expected_version")
}

function integer(record: Record<string, unknown>, field: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) {
  const value = record[field]
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`参数 ${field} 必须是 ${min} 至 ${max} 的整数。`)
  }
  return value
}

async function formatCombinedIndexStatus(
  store: MemoryStore,
  scope: MemoryScope,
  fileLines: number,
  fileBytes: number,
  maxLines: number,
  maxBytes: number,
): Promise<string> {
  const combined = await store.getCombinedIndexStats().catch(() => undefined)
  if (!combined) return "已保存，暂时无法统计合计大小，请检查两份索引。"
  const base = `当前 ${scope}/${INDEX_FILENAME} 共 ${fileLines} 行（${fileBytes} 字节），global + project 合计 ${combined.total.lines} / ${maxLines} 行（${combined.total.bytes} / ${maxBytes} 字节）`

  if (combined.total.lines > maxLines || combined.total.bytes > maxBytes) {
    return `${base}。⚠️ 合计已超出注入上限，下次加载将截断尾部内容，请尽快合并精简并将细节拆到独立主题文件。`
  }
  if (
    combined.total.lines >= Math.floor(maxLines * 0.85)
    || combined.total.bytes >= Math.floor(maxBytes * 0.85)
  ) {
    return `${base}。提示：合计已接近注入上限，建议精简或拆分细节到独立主题文件。`
  }
  return `${base}。`
}

async function assertWriteAllowed(
  options: MemoryToolsOptions | undefined,
  sessionID: string | undefined,
): Promise<void> {
  if (!options?.isWriteAllowed) return
  if (!sessionID) throw new Error("缺少会话 ID，禁止修改长期记忆。")
  const allowed = await options.isWriteAllowed(sessionID)
  if (!allowed) {
    throw new Error("当前为子代理会话或无法确认主会话身份，不允许修改长期记忆；请将值得保存的结论返回给主对话决定。")
  }
}

export function registerMemoryTools(
  editor: ToolEditor,
  store: MemoryStore,
  options?: MemoryToolsOptions,
): void {
  const maxIndexLines = options?.maxIndexLines ?? MAX_INDEX_LINES
  const maxIndexBytes = options?.maxIndexBytes ?? MAX_INDEX_BYTES

  editor.add({
    name: "memory_read",
    description:
      "读取 Mnemfold 记忆目录中的一个 Markdown 文件（如 MEMORY.md 或主题小纸条 .md）。scope 可选 global（跨项目个人偏好）或 project（当前项目记忆）。",
    input: {
      type: "object",
      properties: {
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "记忆作用域：global（全局跨项目）或 project（当前项目）",
        },
        file: {
          type: "string",
          description: '记忆文件名（必须是 .md，例如 "MEMORY.md" 或 "auth-gotcha.md"）',
        },
        offset: { type: "integer", minimum: 0, description: "从 0 开始的 Unicode 字符偏移，续读时传入 next_offset。" },
        limit: { type: "integer", minimum: 1, description: "本次最多读取的字符数，单次返回上限 32 KiB。" },
      },
      required: ["scope", "file"],
      additionalProperties: false,
    },
    options: {
      permission: READ_PERMISSION,
      codemode: { idempotent: true },
    },
    async execute(rawInput) {
      const input = asRecord(rawInput)
      const scope = readScope(input)
      const file = readString(input, "file")
      const offset = integer(input, "offset", 0, 0)
      const limit = integer(input, "limit", Infinity, 1)
      const result = await store.readFile(scope, file)
      const header = `[${result.scope}/${result.file} | ${result.lines} 行 | ${result.bytes} 字节 | version=${result.version}]\n\n`
      const page = pageText(result.content, MAX_READ_BYTES - Buffer.byteLength(header) - 100, offset, limit)
      const hint = page.next === undefined ? "" : `\n\n[未读完，使用 offset=${page.next} 续读]`

      return {
        content: header + page.text + hint,
        metadata: {
          scope: result.scope,
          file: result.file,
          lines: result.lines,
          bytes: result.bytes,
          version: result.version,
          offset,
          ...(page.next === undefined ? {} : { next_offset: page.next }),
        },
      }
    },
  })

  editor.add({
    name: "memory_write",
    description:
      "新建或整篇覆写一个 Markdown 记忆文件（首次写入自动创建目录，严禁保存 API Key/Token/密码等敏感凭据）。新增详细记忆时，推荐写为独立主题 .md 文件（保留用户关键原话 + 你的理解 + 生效/失效边界），再同步到 MEMORY.md 索引。已知到期日时，可在主题文件开头用 --- 包围的元数据中单独写一行 expires: YYYY-MM-DD。",
    input: {
      type: "object",
      properties: {
        expected_version: versionField,
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "记忆作用域：global（全局跨项目）或 project（当前项目）",
        },
        file: {
          type: "string",
          description: '记忆文件名（必须是 .md，例如 "payment-webhook-signing.md" 或 "MEMORY.md"）',
        },
        content: {
          type: "string",
          description: "要写入的完整 Markdown 内容",
        },
      },
      required: ["scope", "file", "content"],
      additionalProperties: false,
    },
    options: {
      permission: WRITE_PERMISSION,
    },
    async execute(rawInput, toolContext) {
      await assertWriteAllowed(options, toolContext?.sessionID)
      const input = asRecord(rawInput)
      const scope = readScope(input)
      const file = readString(input, "file")
      const content = readString(input, "content", true)
      const result = await store.writeFile(scope, file, content, expectedVersion(input))

      const verb = result.created ? "已新建" : "已更新"
      let suffix: string
      if (result.isIndex) {
        suffix = await formatCombinedIndexStatus(
          store,
          result.scope,
          result.lines,
          result.bytes,
          maxIndexLines,
          maxIndexBytes,
        )
      } else {
        const indexExists = await store.hasIndex(result.scope)
        const syncHint = indexExists
          ? `如需在后续会话常驻可见，记得用 memory_edit 在 ${result.scope}/${INDEX_FILENAME} 中添加或更新对应索引行。`
          : `当前尚未建立 ${result.scope}/${INDEX_FILENAME}，如需在后续会话常驻可见，请用 memory_write 创建索引文件。`
        suffix = `共 ${result.lines} 行（${result.bytes} 字节）。${syncHint}`
      }

      return {
        content: `${verb} ${result.scope}/${result.file}。${suffix}`,
        metadata: {
          scope: result.scope,
          file: result.file,
          created: result.created,
          lines: result.lines,
          bytes: result.bytes,
        },
      }
    },
  })

  editor.add({
    name: "memory_edit",
    description:
      "精确替换记忆文件中的局部文本。修改已有 MEMORY.md 增删索引行、或微调主题记忆内容时优先使用此工具，避免整篇覆写。",
    input: {
      type: "object",
      properties: {
        expected_version: versionField,
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "记忆作用域：global（全局跨项目）或 project（当前项目）",
        },
        file: {
          type: "string",
          description: '要编辑的记忆文件名（例如 "MEMORY.md" 或主题 .md 文件）',
        },
        old_text: {
          type: "string",
          description: "文件中待替换的原始文本片段（需精确匹配）",
        },
        new_text: {
          type: "string",
          description: "替换后的新文本（传空字符串可删除对应片段）",
        },
        replace_all: {
          type: "boolean",
          description: "是否替换全部匹配项，默认 false（要求匹配唯一）",
        },
      },
      required: ["scope", "file", "old_text", "new_text"],
      additionalProperties: false,
    },
    options: {
      permission: WRITE_PERMISSION,
    },
    async execute(rawInput, toolContext) {
      await assertWriteAllowed(options, toolContext?.sessionID)
      const input = asRecord(rawInput)
      const scope = readScope(input)
      const file = readString(input, "file")
      const oldText = readString(input, "old_text")
      const newText = readString(input, "new_text", true)
      const replaceAll = readOptionalBoolean(input, "replace_all", false)

      const result = await store.editFile(scope, file, oldText, newText, replaceAll, expectedVersion(input))
      const suffix = result.isIndex
        ? await formatCombinedIndexStatus(
            store,
            result.scope,
            result.lines,
            result.bytes,
            maxIndexLines,
            maxIndexBytes,
          )
        : `共替换 ${result.replacements} 处，当前 ${result.lines} 行（${result.bytes} 字节）。`

      return {
        content: `已编辑 ${result.scope}/${result.file}。${suffix}`,
        metadata: {
          scope: result.scope,
          file: result.file,
          replacements: result.replacements,
          lines: result.lines,
          bytes: result.bytes,
        },
      }
    },
  })

  editor.add({
    name: "memory_delete",
    description:
      "删除已过时或无效的主题记忆 .md 文件（不允许直接删除 MEMORY.md）。删除后请顺手用 memory_edit 清理 MEMORY.md 中的对应索引行。",
    input: {
      type: "object",
      properties: {
        expected_version: versionField,
        scope: {
          type: "string",
          enum: ["global", "project"],
          description: "记忆作用域：global（全局跨项目）或 project（当前项目）",
        },
        file: {
          type: "string",
          description: '要删除的主题记忆文件名（不能是 "MEMORY.md"）',
        },
      },
      required: ["scope", "file"],
      additionalProperties: false,
    },
    options: {
      permission: WRITE_PERMISSION,
    },
    async execute(rawInput, toolContext) {
      await assertWriteAllowed(options, toolContext?.sessionID)
      const input = asRecord(rawInput)
      const scope = readScope(input)
      const file = readString(input, "file")
      const result = await store.deleteFile(scope, file, expectedVersion(input))

      return {
        content: `已删除 ${result.scope}/${result.file}。如果 ${result.scope}/${INDEX_FILENAME} 中还有指向它的索引行，请顺手用 memory_edit 清理。`,
        metadata: {
          scope: result.scope,
          file: result.file,
        },
      }
    },
  })

  editor.add({
    name: "memory_search",
    description:
      "在本地 Markdown 记忆文件中按关键词全文搜索（忽略大小写，支持空格分隔多个词）。写新记忆前可用来查重，干活时也可用来快速查找历史记录。",
    input: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "搜索关键词（多个词用空格隔开）",
        },
        scope: {
          type: "string",
          enum: ["all", "global", "project"],
          description: "搜索范围，默认 all（同时搜 project 和 global）",
        },
        max_results: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "最多返回条数，默认 10",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    options: {
      permission: READ_PERMISSION,
      codemode: { idempotent: true },
    },
    async execute(rawInput) {
      const input = asRecord(rawInput)
      const query = readString(input, "query")
      const scope = readSearchScope(input)
      const maxResults = integer(input, "max_results", 10, 1, 50)
      const result = await store.search(query, scope, maxResults)

      if (result.matches.length === 0) {
        const scopes: MemoryScope[] = scope === "all" ? ["project", "global"] : [scope]
        const files = scopes.map(name =>
          `- ${name} 目录现有文件：${clip(result.availableFiles[name].join(", ") || "（无）", 7000)}`)
        return {
          content: clip([`未找到包含 "${result.query}" 的记忆条目。`, ...files].join("\n"), MAX_SEARCH_BYTES),
          metadata: {
            query: result.query,
            totalMatches: 0,
          },
        }
      }

      const header = result.totalMatches > result.matches.length
        ? `共命中 ${result.totalMatches} 处，展示最相关的前 ${result.matches.length} 条（可用 memory_read 分页读取文件）：`
        : `共命中 ${result.matches.length} 处（可用 memory_read 分页读取文件）：`

      const body = result.matches
        .map((match) => `[${match.scope}/${match.file}:${match.lineNumber}]\n${match.snippet}`)
        .join("\n\n---\n\n")

      return {
        content: `${header}\n\n${body}`,
        metadata: {
          query: result.query,
          totalMatches: result.totalMatches,
          returned: result.matches.length,
        },
      }
    },
  })

  editor.add({
    name: "memory_status",
    description: "按需检查两份索引的用量、未索引主题、失效的本地 Markdown 链接和到期主题。只读，不会自动删除。",
    input: { type: "object", properties: {}, additionalProperties: false },
    options: { permission: READ_PERMISSION, codemode: { idempotent: true } },
    async execute() {
      return { content: await memoryStatus(store, maxIndexLines, maxIndexBytes) }
    },
  })
}
