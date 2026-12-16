import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveMemoryLocations } from "../src/paths.js"
import { buildMemoryInstruction, truncateIndex } from "../src/prompt.js"
import { MemoryStore } from "../src/store.js"

const tempDirs: string[] = []

function makeStore(): MemoryStore {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mnemfold-prompt-"))
  tempDirs.push(dir)
  return new MemoryStore(
    resolveMemoryLocations({
      directory: path.join(dir, "repo"),
      canonicalProjectRoot: path.join(dir, "repo"),
      rootDir: path.join(dir, "memory"),
    }),
  )
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("truncateIndex", () => {
  test("truncates cleanly at line limit and keeps trimmed stats consistent", () => {
    const nonTruncated = truncateIndex("line-1\nline-2\n\n\n", 10, 10_000)
    expect(nonTruncated.truncated).toBe(false)
    expect(nonTruncated.text).toBe("line-1\nline-2")
    expect(nonTruncated.keptLines).toBe(2)

    const lines = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join("\n")
    const result = truncateIndex(lines, 4, 10_000)
    expect(result.truncated).toBe(true)
    expect(result.originalLines).toBe(10)
    expect(result.keptLines).toBe(4)
    expect(result.text).toBe("line-1\nline-2\nline-3\nline-4")
  })

  test("truncates multi-byte UTF-8 Chinese text without corrupting characters", () => {
    const singleLongLine = "中文测试记忆内容".repeat(20)
    const result = truncateIndex(singleLongLine, 10, 20)

    expect(result.truncated).toBe(true)
    expect(Buffer.byteLength(result.text, "utf8")).toBeLessThanOrEqual(20)
    expect(result.text.includes("\uFFFD")).toBe(false)
  })
})

describe("buildMemoryInstruction", () => {
  test("renders deterministic prompt with XML delimiters, sensitive-data ban, and user-quote guidance", async () => {
    const store = makeStore()
    const instruction = await buildMemoryInstruction(store)

    expect(instruction).toContain("用户原话")
    expect(instruction).toContain("我的理解")
    expect(instruction).toContain("API Key")
    expect(instruction).toContain('<memory-index scope="global">')
    expect(instruction).toContain('<memory-index scope="project">')
    expect(instruction).toContain("静态快照")
    // Must not embed volatile daily date prefix that causes cross-day cache hash churn
    expect(instruction).not.toContain("当前日期参考：")
  })

  test("whitespace-only global MEMORY.md does not steal budget from project MEMORY.md", async () => {
    const store = makeStore()
    await store.writeFile("global", "MEMORY.md", "\n\n\n\n\n\n\n\n\n\n")
    const project10 = Array.from({ length: 10 }, (_, i) => `- proj-${i + 1}`).join("\n")
    await store.writeFile("project", "MEMORY.md", project10)

    const instruction = await buildMemoryInstruction(store, {
      maxTotalLines: 10,
      maxTotalBytes: 10_000,
    })

    expect(instruction).toContain("- proj-10")
    expect(instruction).not.toContain("[已截断]")
  })

  test("splits budget fairly when both scopes exceed limits and handles maxTotalLines = 1", async () => {
    const store = makeStore()
    const g20 = Array.from({ length: 20 }, (_, i) => `- g-${i + 1}`).join("\n")
    const p20 = Array.from({ length: 20 }, (_, i) => `- p-${i + 1}`).join("\n")
    await store.writeFile("global", "MEMORY.md", g20)
    await store.writeFile("project", "MEMORY.md", p20)

    const split = await buildMemoryInstruction(store, {
      maxTotalLines: 10,
      maxTotalBytes: 10_000,
    })
    expect(split).toContain("- g-4")
    expect(split).not.toContain("- g-5")
    expect(split).toContain("- p-6")
    expect(split).not.toContain("- p-7")

    // Degenerate maxTotalLines = 1 must still succeed cleanly
    const tiny = await buildMemoryInstruction(store, {
      maxTotalLines: 1,
      maxTotalBytes: 10_000,
    })
    expect(tiny).toContain("- p-1")
  })

  test("lists only unindexed topic files and caps hint list at 30 entries", async () => {
    const store = makeStore()
    await store.writeFile("project", "MEMORY.md", "- [indexed-note.md](./indexed-note.md) — already listed\n")
    await store.writeFile("project", "indexed-note.md", "details\n")

    for (let i = 1; i <= 35; i++) {
      await store.writeFile("project", `orphan-${String(i).padStart(2, "0")}.md`, "orphan\n")
    }

    const instruction = await buildMemoryInstruction(store)
    // Already-indexed file should NOT be duplicated in unindexed hint
    expect(instruction).not.toContain("未列入索引的主题文件（按需用 `memory_read` 或 `memory_search` 查看）：`indexed-note.md`")
    expect(instruction).toContain("`orphan-01.md`")
    expect(instruction).toContain("`orphan-30.md`")
    expect(instruction).not.toContain("`orphan-31.md`")
    expect(instruction).toContain("共 35 个未列入索引的文件")
  })
})

test("index budgets are never lent to both scopes at once", async () => {
  const store = makeStore()
  const check = async (g: string, p: string, bytes: number, lines: number) => {
    await store.writeFile("global", "MEMORY.md", g)
    await store.writeFile("project", "MEMORY.md", p)
    const instruction = await buildMemoryInstruction(store, { maxTotalBytes: bytes, maxTotalLines: lines })
    const bodies = [...instruction.matchAll(/<memory-index scope="\w+">\n([\s\S]*?)\n<\/memory-index>/g)].map(m => m[1]!)
    expect(bodies.length).toBe(2)
    expect(bodies.reduce((n, s) => n + Buffer.byteLength(s), 0)).toBeLessThanOrEqual(bytes)
    expect(bodies.reduce((n, s) => n + (s ? s.split("\n").length : 0), 0)).toBeLessThanOrEqual(lines)
    expect(instruction).not.toContain("�")
  }
  await check("a".repeat(5000) + "\n" + "b".repeat(4999), "c".repeat(10000) + "\n" + "d".repeat(4999), 20480, 200)
  let seed = 37
  const next = (n: number) => (seed = seed * 16807 % 2147483647) % n
  const sample = () => Array.from({ length: 1 + next(10) }, () => "中😀a".repeat(1 + next(50))).join(next(2) ? "\r\n" : "\n")
  for (let i = 0; i < 50; i++) await check(sample(), sample(), 1 + next(1024), 1 + next(12))
})
