import { createHash, randomBytes } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { clip } from "./text.js"
import { withFileLock } from "./lock.js"
import {
  INDEX_FILENAME,
  type MemoryLocations,
  type MemoryScope,
  resolveMemoryFilePath,
} from "./paths.js"

export const MAX_INDEX_LINES = 200
export const MAX_INDEX_BYTES = 20 * 1024
export const MAX_MEMORY_FILE_BYTES = 512 * 1024
const MAX_MATCHES_PER_FILE = 5
export const MAX_SEARCH_BYTES = 16 * 1024
export const MAX_READ_BYTES = 32 * 1024
const MAX_SNIPPET_BYTES = 1024
const MAX_SNIPPET_LINES = 7

function snippet(lines: string[], start: number, end: number, best: number, terms: string[]) {
  const parts = lines.slice(start, end + 1).map((line, i) => {
    const prefix = `${start + i + 1}: `
    if (start + i !== best) return clip(prefix + line, 100)
    const lower = line.toLowerCase()
    const first = Math.min(...terms.map(t => lower.indexOf(t)).filter(n => n >= 0))
    let pos = Number.isFinite(first) ? Math.max(0, first - 60) : 0
    if (pos && /[\uDC00-\uDFFF]/.test(line[pos]!)) pos--
    return clip(prefix + (pos ? "…" : "") + line.slice(pos), MAX_SNIPPET_BYTES - (end - start) * 101)
  })
  return parts.join("\n")
}

export interface FileStats {
  readonly lines: number
  readonly bytes: number
}

export interface ReadMemoryResult extends FileStats {
  readonly scope: MemoryScope
  readonly file: string
  readonly absolutePath: string
  readonly content: string
  readonly version: string
}

export interface WriteMemoryResult extends FileStats {
  readonly scope: MemoryScope
  readonly file: string
  readonly absolutePath: string
  readonly created: boolean
  readonly isIndex: boolean
}

export interface EditMemoryResult extends FileStats {
  readonly scope: MemoryScope
  readonly file: string
  readonly absolutePath: string
  readonly replacements: number
  readonly isIndex: boolean
}

export interface DeleteMemoryResult {
  readonly scope: MemoryScope
  readonly file: string
  readonly absolutePath: string
}

export interface SearchMatch {
  readonly scope: MemoryScope
  readonly file: string
  readonly lineNumber: number
  readonly snippet: string
  readonly score: number
}

export interface SearchMemoryResult {
  readonly query: string
  readonly matches: readonly SearchMatch[]
  readonly totalMatches: number
  readonly availableFiles: Readonly<Record<MemoryScope, readonly string[]>>
}

export function countLines(content: string): number {
  if (content.length === 0) return 0
  const normalized = content.endsWith("\n") ? content.slice(0, -1) : content
  if (normalized.length === 0) return 1
  return normalized.split(/\r?\n/).length
}

export function measureContent(content: string): FileStats {
  return {
    lines: countLines(content),
    bytes: Buffer.byteLength(content, "utf8"),
  }
}

function checkVersion(current: ReadMemoryResult, expected?: string) {
  if (expected !== undefined && current.version !== expected) {
    throw new Error("文件已变更，请先用 memory_read 重新读取最新内容。")
  }
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath)
    return true
  } catch {
    return false
  }
}

async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
  const dir = path.dirname(targetPath)
  // Check the final text too, since an edit may assemble a credential.
  if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\b(?:sk-(?:proj-|svcacct-)?[\w-]{32,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[\w]{60,})\b/.test(content)) {
    throw new Error("检测到疑似私钥或访问令牌，已取消写入。请先脱敏。")
  }
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`)
  try {
    await fs.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600, flag: "wx" })
    await fs.rename(tmpPath, targetPath)
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {})
    throw error
  }
}

export class MemoryStore {
  readonly locations: MemoryLocations

  constructor(locations: MemoryLocations) {
    this.locations = locations
  }

  getScopeDir(scope: MemoryScope): string {
    return scope === "global" ? this.locations.globalDir : this.locations.projectDir
  }

  async hasIndex(scope: MemoryScope): Promise<boolean> {
    const { absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), INDEX_FILENAME)
    return fileExists(absolutePath)
  }

  async listFiles(scope: MemoryScope): Promise<string[]> {
    const dir = this.getScopeDir(scope)
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error: any) {
      if (error?.code === "ENOENT") return []
      throw error
    }

    const validFiles = new Set<string>()
    for (const entry of entries) {
      if (!entry.isFile() && !entry.isSymbolicLink()) continue
      if (!entry.name.toLowerCase().endsWith(".md")) continue

      // On case-sensitive filesystems, skip lowercase `memory.md` if `MEMORY.md` is the canonical index
      if (entry.name.toLowerCase() === "memory.md" && entry.name !== INDEX_FILENAME) {
        continue
      }

      try {
        const { file, absolutePath } = resolveMemoryFilePath(dir, entry.name)
        const stat = await fs.stat(absolutePath)
        if (!stat.isFile()) continue
        validFiles.add(file)
      } catch {
        // Ignore broken symlinks, escaping symlinks, or invalid manually placed filenames
        continue
      }
    }

    return Array.from(validFiles).sort((a, b) => {
      if (a === INDEX_FILENAME) return -1
      if (b === INDEX_FILENAME) return 1
      return a.localeCompare(b)
    })
  }

  async readIndex(scope: MemoryScope): Promise<string | null> {
    const { absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), INDEX_FILENAME)
    try {
      const stat = await fs.stat(absolutePath)
      if (!stat.isFile() || stat.size > MAX_MEMORY_FILE_BYTES) {
        throw new Error(`${scope}/MEMORY.md 必须是小于等于 512 KiB 的普通文件。`)
      }
      return await fs.readFile(absolutePath, "utf8")
    } catch (error: any) {
      if (error?.code === "ENOENT") return null
      throw error
    }
  }

  async getCombinedIndexStats(): Promise<{
    readonly global: FileStats
    readonly project: FileStats
    readonly total: FileStats
  }> {
    const [globalRaw, projectRaw] = await Promise.all([
      this.readIndex("global"),
      this.readIndex("project"),
    ])
    const globalClean = globalRaw && globalRaw.trim().length > 0 ? globalRaw.trimEnd() : ""
    const projectClean = projectRaw && projectRaw.trim().length > 0 ? projectRaw.trimEnd() : ""
    const globalStats = measureContent(globalClean)
    const projectStats = measureContent(projectClean)
    return {
      global: globalStats,
      project: projectStats,
      total: {
        lines: globalStats.lines + projectStats.lines,
        bytes: globalStats.bytes + projectStats.bytes,
      },
    }
  }

  async readFile(scope: MemoryScope, rawFile: string): Promise<ReadMemoryResult> {
    const { file, absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), rawFile)
    try {
      const stat = await fs.stat(absolutePath)
      if (!stat.isFile()) {
        throw new Error(`${scope}/${file} 不是普通文件。`)
      }
      if (stat.size > MAX_MEMORY_FILE_BYTES) {
        throw new Error(
          `${scope}/${file} 体积过大（${stat.size} 字节，上限 ${MAX_MEMORY_FILE_BYTES} 字节），请先手工精简该文件。`,
        )
      }
      const content = await fs.readFile(absolutePath, "utf8")
      const stats = measureContent(content)
      return {
        scope,
        file,
        absolutePath,
        content,
        version: createHash("sha256").update(content).digest("hex").slice(0, 24),
        ...stats,
      }
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        const existing = await this.listFiles(scope)
        const hint = existing.length > 0
          ? `当前 ${scope} 目录下已有文件：${clip(existing.join(", "), 4096)}`
          : `当前 ${scope} 目录下还没有任何记忆文件。`
        throw new Error(`未找到记忆文件 ${scope}/${file}。${hint}`)
      }
      throw error
    }
  }

  async writeFile(scope: MemoryScope, rawFile: string, content: string, expectedVersion?: string): Promise<WriteMemoryResult> {
    const contentBytes = Buffer.byteLength(content, "utf8")
    if (contentBytes > MAX_MEMORY_FILE_BYTES) {
      throw new Error(
        `单条记忆文件过大（${contentBytes} 字节，上限 ${MAX_MEMORY_FILE_BYTES} 字节），请精简内容或拆分为多个主题文件。`,
      )
    }

    const { file, absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), rawFile)
    return withFileLock(absolutePath, true, async () => {
      if (expectedVersion !== undefined) checkVersion(await this.readFile(scope, rawFile), expectedVersion)
      const existed = await fileExists(absolutePath)
      await writeFileAtomic(absolutePath, content)
      const stats = measureContent(content)
      return {
        scope,
        file,
        absolutePath,
        created: !existed,
        isIndex: file === INDEX_FILENAME,
        ...stats,
      }
    })
  }

  async editFile(
    scope: MemoryScope,
    rawFile: string,
    oldText: string,
    newText: string,
    replaceAll = false,
    expectedVersion?: string,
  ): Promise<EditMemoryResult> {
    if (oldText.length === 0) {
      throw new Error("old_text 不能为空。若要新建或覆写文件，请使用 memory_write。")
    }
    if (oldText === newText) {
      throw new Error("old_text 与 new_text 完全相同，无需修改。")
    }

    const { absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), rawFile)
    return withFileLock(absolutePath, false, async () => {
      const current = await this.readFile(scope, rawFile)
      checkVersion(current, expectedVersion)
      const segments = current.content.split(oldText)
      const occurrences = segments.length - 1

      if (occurrences === 0) {
        throw new Error(
          `在 ${scope}/${current.file} 中未找到完全匹配的 old_text。请先用 memory_read 查看最新文件内容后再精确替换。`,
        )
      }

      if (occurrences > 1 && !replaceAll) {
        throw new Error(
          `在 ${scope}/${current.file} 中找到了 ${occurrences} 处匹配的 old_text。请补充更多上下文使其唯一，或设置 replace_all: true。`,
        )
      }

      const projected = current.bytes + occurrences * (Buffer.byteLength(newText) - Buffer.byteLength(oldText))
      if (projected > MAX_MEMORY_FILE_BYTES) throw new Error("编辑后的文件体积超过上限，请精简内容。")

      // Use split/join (not String.replace) so `$&` / `$1` sequences stay literal.
      const updated = segments.join(newText)

      const updatedBytes = Buffer.byteLength(updated, "utf8")
      if (updatedBytes > MAX_MEMORY_FILE_BYTES) {
        throw new Error(
          `编辑后的文件体积超过上限（${updatedBytes} > ${MAX_MEMORY_FILE_BYTES} 字节），请精简内容。`,
        )
      }

      const replacements = replaceAll ? occurrences : 1
      await writeFileAtomic(current.absolutePath, updated)
      const stats = measureContent(updated)

      return {
        scope,
        file: current.file,
        absolutePath: current.absolutePath,
        replacements,
        isIndex: current.file === INDEX_FILENAME,
        ...stats,
      }
    })
  }

  async deleteFile(scope: MemoryScope, rawFile: string, expectedVersion?: string): Promise<DeleteMemoryResult> {
    const { file, absolutePath } = resolveMemoryFilePath(this.getScopeDir(scope), rawFile)
    if (file === INDEX_FILENAME) {
      throw new Error("不允许直接删除总目录 MEMORY.md；如需清空或重写目录，请使用 memory_write 或 memory_edit。")
    }

    return withFileLock(absolutePath, false, async () => {
      if (expectedVersion !== undefined) checkVersion(await this.readFile(scope, rawFile), expectedVersion)
      try {
        await fs.unlink(absolutePath)
        return { scope, file, absolutePath }
      } catch (error: any) {
        if (error?.code === "ENOENT") {
          const existing = await this.listFiles(scope)
          const hint = existing.length > 0
            ? `当前 ${scope} 目录下已有文件：${clip(existing.join(", "), 4096)}`
            : `当前 ${scope} 目录下没有文件。`
          throw new Error(`无法删除不存在的文件 ${scope}/${file}。${hint}`)
        }
        throw error
      }
    })
  }

  async search(
    rawQuery: string,
    scope: "all" | MemoryScope = "all",
    maxResults = 10,
  ): Promise<SearchMemoryResult> {
    const query = rawQuery.trim()
    if (query.length === 0) {
      throw new Error("搜索关键词 query 不能为空。")
    }

    if (Buffer.byteLength(query) > 1024) throw new Error("搜索关键词不能超过 1024 字节。")
    const scopes: MemoryScope[] = scope === "all" ? ["project", "global"] : [scope]
    const availableFiles: Record<MemoryScope, string[]> = {
      global: scope === "project" ? [] : await this.listFiles("global"),
      project: scope === "global" ? [] : await this.listFiles("project"),
    }

    const queryLower = query.toLowerCase()
    const terms = Array.from(new Set(queryLower.split(/\s+/).filter((t) => t.length > 0)))
    const matches: SearchMatch[] = []

    for (const currentScope of scopes) {
      const files = availableFiles[currentScope]
      const scopeDir = this.getScopeDir(currentScope)

      for (const file of files) {
        let content: string
        try {
          const { absolutePath } = resolveMemoryFilePath(scopeDir, file)
          const stat = await fs.stat(absolutePath)
          if (!stat.isFile() || stat.size > MAX_MEMORY_FILE_BYTES) continue
          content = await fs.readFile(absolutePath, "utf8")
        } catch {
          // Never allow one unreadable or escaping entry to break searching all other memories
          continue
        }

        const lines = content.split(/\r?\n/)
        const fileLower = file.toLowerCase()
        const fileMatchedTerms = terms.filter((term) => fileLower.includes(term))

        // Collect matching line windows and merge adjacent/overlapping windows within the same file
        const rawHits: Array<{
          start: number
          end: number
          lineNumber: number
          score: number
        }> = []

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? ""
          const lineLower = line.toLowerCase()
          const matchedTerms = terms.filter((term) => lineLower.includes(term))
          if (matchedTerms.length === 0) continue

          const exactPhrase = lineLower.includes(queryLower)
          const allTermsOnLine = matchedTerms.length === terms.length
          const score =
            (exactPhrase ? 100 : 0)
            + (allTermsOnLine ? 50 : 0)
            + matchedTerms.length * 10
            + (file === INDEX_FILENAME ? 5 : 0)

          rawHits.push({
            start: Math.max(0, i - 1),
            end: Math.min(lines.length - 1, i + 1),
            lineNumber: i + 1,
            score,
          })
        }

        const mergedHits: typeof rawHits = []
        for (const hit of rawHits) {
          const prev = mergedHits[mergedHits.length - 1]
          if (prev && hit.start <= prev.end + 1 && hit.end - prev.start < MAX_SNIPPET_LINES) {
            prev.end = Math.max(prev.end, hit.end)
            if (hit.score > prev.score) {
              prev.score = hit.score
              prev.lineNumber = hit.lineNumber
            }
          } else {
            mergedHits.push({ ...hit })
          }
        }

        if (mergedHits.length > 0) {
          // Cap matches per file so one noisy file cannot crowd out other files
          mergedHits.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber)
          for (const hit of mergedHits.slice(0, MAX_MATCHES_PER_FILE)) {
            matches.push({
              scope: currentScope,
              file,
              lineNumber: hit.lineNumber,
              snippet: snippet(lines, hit.start, hit.end, hit.lineNumber - 1, terms),
              score: hit.score,
            })
          }
        } else if (fileMatchedTerms.length > 0) {
          const preview = lines.slice(0, 3).map((l, idx) => `${idx + 1}: ${l}`).join("\n")
          matches.push({
            scope: currentScope,
            file,
            lineNumber: 1,
            snippet: clip(preview || "(空文件)", MAX_SNIPPET_BYTES),
            score: (fileLower.includes(queryLower) ? 80 : 0) + fileMatchedTerms.length * 10,
          })
        }
      }
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      if (a.scope !== b.scope) return a.scope === "project" ? -1 : 1
      if (a.file !== b.file) return a.file.localeCompare(b.file)
      return a.lineNumber - b.lineNumber
    })

    const limit = Math.max(1, Math.min(maxResults, 50))
    const selected: SearchMatch[] = []
    let remaining = MAX_SEARCH_BYTES - 256 // summary and separators
    for (const match of matches.slice(0, limit)) {
      remaining -= Buffer.byteLength(match.snippet) + Buffer.byteLength(match.file) + 48
      if (remaining < 0) break
      selected.push(match)
    }
    return {
      query,
      matches: selected,
      totalMatches: matches.length,
      availableFiles,
    }
  }
}
