import { INDEX_FILENAME, type MemoryScope } from "./paths.js"
import { measureContent, type MemoryStore } from "./store.js"
import { clip } from "./text.js"

function localDate() {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-")
}

// Deliberately support just a top-level ISO date, without parsing arbitrary YAML.
function expiry(content: string) {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1]
  return header?.match(/^expires:[ \t]*["']?(\d{4}-\d{2}-\d{2})["']?[ \t]*\r?$/m)?.[1]
}

function describe(label: string, files: string[]) {
  return `${label} ${files.length}` + (files.length ? `（${clip(files.join("、"), 1500)}）` : "")
}

async function inspectScope(store: MemoryStore, scope: MemoryScope, today: string) {
  const files = await store.listFiles(scope)
  const topics = files.filter(f => f !== INDEX_FILENAME)
  const raw = await store.readIndex(scope).catch(() => undefined)
  const index = (raw ?? "").trimEnd()
  const stats = measureContent(index)
  const links = new Set(Array.from(index.matchAll(/\]\((?:\.\/)?([^/()\r\n]+?\.md)(?:#[^)]*)?\)/gi), m => m[1]!))
  const missing = [...links].filter(f => !files.includes(f))
  const unindexed = topics.filter(f => !index.includes(f))
  const expired: string[] = []
  const invalid: string[] = []
  const unreadable: string[] = raw === undefined ? [INDEX_FILENAME] : []
  for (const file of topics) {
    try {
      const date = expiry((await store.readFile(scope, file)).content)
      if (!date) continue
      const parsed = new Date(date)
      if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) invalid.push(file)
      else if (date <= today) expired.push(`${file} (${date})`)
    } catch {
      unreadable.push(file)
    }
  }
  const report = [
    `${scope} 主题 ${topics.length}，索引 ${stats.lines} 行 / ${stats.bytes} 字节`,
    ...(raw === undefined ? [] : [describe("未索引", unindexed), describe("失效链接", missing)]),
    describe("到期待核实", expired), describe("无效日期", invalid), describe("无法读取", unreadable),
  ].join("\n")
  return { report, stats, complete: raw !== undefined }
}

export async function memoryStatus(store: MemoryStore, lines: number, bytes: number) {
  const today = localDate()
  const [global, project] = await Promise.all([
    inspectScope(store, "global", today), inspectScope(store, "project", today),
  ])
  const total = global.complete && project.complete
    ? `索引合计 ${global.stats.lines + project.stats.lines} / ${lines} 行，${global.stats.bytes + project.stats.bytes} / ${bytes} 字节。`
    : "部分索引无法读取，合计用量未知。"
  return [
    `${total}本地日期 ${today}，到期仅供核实。`,
    global.report, project.report,
  ].join("\n\n")
}
