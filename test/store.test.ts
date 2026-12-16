import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveMemoryLocations } from "../src/paths.js"
import { MAX_MEMORY_FILE_BYTES, MemoryStore } from "../src/store.js"

const tempDirs: string[] = []

function makeStore(): { store: MemoryStore; baseDir: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mnemfold-store-"))
  tempDirs.push(dir)
  const locations = resolveMemoryLocations({
    directory: path.join(dir, "workspace"),
    canonicalProjectRoot: path.join(dir, "workspace"),
    rootDir: path.join(dir, "memory"),
  })
  return { store: new MemoryStore(locations), baseDir: dir }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("MemoryStore", () => {
  test("lazily creates directories on write and reads content with stats", async () => {
    const { store } = makeStore()
    expect(await store.listFiles("project")).toEqual([])
    expect(await store.readIndex("project")).toBeNull()
    expect(await store.hasIndex("project")).toBe(false)

    const first = await store.writeFile("project", "MEMORY.md", "# Project Memory\n- item 1\n")
    expect(first.created).toBe(true)
    expect(first.isIndex).toBe(true)
    expect(first.lines).toBe(2)
    expect(await store.hasIndex("project")).toBe(true)

    const second = await store.writeFile("project", "MEMORY.md", "# Project Memory\n- item 1\n- item 2\n")
    expect(second.created).toBe(false)
    expect(second.lines).toBe(3)

    const read = await store.readFile("project", "MEMORY.md")
    expect(read.content).toContain("- item 2")
    expect(read.lines).toBe(3)
  })

  test("serializes concurrent editFile calls on the same file with zero lost updates", async () => {
    const { store } = makeStore()
    await store.writeFile("project", "MEMORY.md", "# Index\n- itemA\n- itemB\n- itemC\n")

    await Promise.all([
      store.editFile("project", "MEMORY.md", "- itemA", "- itemA_UPDATED"),
      store.editFile("project", "MEMORY.md", "- itemB", "- itemB_UPDATED"),
      store.editFile("project", "MEMORY.md", "- itemC", "- itemC_UPDATED"),
    ])

    const final = await store.readFile("project", "MEMORY.md")
    expect(final.content).toContain("- itemA_UPDATED")
    expect(final.content).toContain("- itemB_UPDATED")
    expect(final.content).toContain("- itemC_UPDATED")
  })

  test("edits exact unique snippets and preserves literal $ replacement tokens", async () => {
    const { store } = makeStore()
    await store.writeFile("project", "MEMORY.md", "# Index\n- old line\n")

    const edited = await store.editFile(
      "project",
      "MEMORY.md",
      "- old line",
      "- price is $100 and $& stays literal",
    )
    expect(edited.replacements).toBe(1)

    const read = await store.readFile("project", "MEMORY.md")
    expect(read.content).toContain("- price is $100 and $& stays literal")
  })

  test("rejects ambiguous, missing, empty, or no-op edits", async () => {
    const { store } = makeStore()
    await store.writeFile("global", "prefs.md", "foo\nbar\nfoo\n")

    await expect(store.editFile("global", "prefs.md", "", "x")).rejects.toThrow(/不能为空/)
    await expect(store.editFile("global", "prefs.md", "bar", "bar")).rejects.toThrow(/完全相同/)
    await expect(store.editFile("global", "prefs.md", "missing", "x")).rejects.toThrow(/未找到/)
    await expect(store.editFile("global", "prefs.md", "foo", "baz")).rejects.toThrow(/2 处/)

    const res = await store.editFile("global", "prefs.md", "foo", "baz", true)
    expect(res.replacements).toBe(2)

    const read = await store.readFile("global", "prefs.md")
    expect(read.content).toBe("baz\nbar\nbaz\n")
  })

  test("forbids deleting MEMORY.md while allowing deleting topic files", async () => {
    const { store } = makeStore()
    await store.writeFile("project", "MEMORY.md", "# Index\n")
    await store.writeFile("project", "old-note.md", "obsolete\n")

    await expect(store.deleteFile("project", "MEMORY.md")).rejects.toThrow(/不允许直接删除/)
    await expect(store.deleteFile("project", "missing.md")).rejects.toThrow(/无法删除不存在/)
    await store.deleteFile("project", "old-note.md")
    expect(await store.listFiles("project")).toEqual(["MEMORY.md"])
  })

  test("rejects oversized memory writes beyond MAX_MEMORY_FILE_BYTES", async () => {
    const { store } = makeStore()
    const oversized = "a".repeat(MAX_MEMORY_FILE_BYTES + 1)
    await expect(store.writeFile("project", "huge.md", oversized)).rejects.toThrow(/过大/)
  })

  test("searches across scopes safely even when escaping, broken, or directory symlinks exist", async () => {
    const { store, baseDir } = makeStore()
    await store.writeFile("project", "good.md", "hello world payment token\n")

    const outsideFile = path.join(baseDir, "outside.md")
    const outsideDir = path.join(baseDir, "outside-dir")
    writeFileSync(outsideFile, "hello secret\n", "utf8")
    mkdirSync(outsideDir, { recursive: true })

    // Place malicious/broken entries directly on disk inside projectDir
    symlinkSync(outsideFile, path.join(store.locations.projectDir, "escape.md"))
    symlinkSync(path.join(baseDir, "nonexistent.md"), path.join(store.locations.projectDir, "broken.md"))
    symlinkSync(outsideDir, path.join(store.locations.projectDir, "dir-link.md"))
    writeFileSync(path.join(store.locations.projectDir, "v1..v2.md"), "hello invalid\n", "utf8")

    const files = await store.listFiles("project")
    expect(files).toEqual(["good.md"])

    const result = await store.search("hello", "project")
    expect(result.matches.length).toBe(1)
    expect(result.matches[0]?.file).toBe("good.md")
  })

  test("merges adjacent hits and caps per-file matches so one noisy file cannot crowd out others", async () => {
    const { store } = makeStore()
    // Noisy file with 20 separate spaced matches
    const noisyLines = Array.from({ length: 60 }, (_, i) => (i % 3 === 0 ? `auth hit ${i}` : "filler"))
    await store.writeFile("project", "noisy.md", noisyLines.join("\n"))
    await store.writeFile("project", "clean.md", "auth exact phrase\n")

    const result = await store.search("auth", "project", 20)
    const noisyCount = result.matches.filter((m) => m.file === "noisy.md").length
    const cleanCount = result.matches.filter((m) => m.file === "clean.md").length

    expect(noisyCount).toBeLessThanOrEqual(5)
    expect(cleanCount).toBe(1)
  })

  test("searches across global and project scopes with multi-term ranking", async () => {
    const { store } = makeStore()
    await store.writeFile("global", "style.md", "Always prefer pnpm over npm.\n")
    await store.writeFile(
      "project",
      "payment-webhook.md",
      '用户原话："本地调试支付回调必须带 X-Dev-Sign 头"\n我的理解：不要改 verifySignature。\n',
    )

    const hit = await store.search("支付 X-Dev-Sign", "all")
    expect(hit.matches.length).toBeGreaterThan(0)
    expect(hit.matches[0]?.scope).toBe("project")
    expect(hit.matches[0]?.file).toBe("payment-webhook.md")

    const globalOnly = await store.search("pnpm", "global")
    expect(globalOnly.matches.length).toBe(1)
    expect(globalOnly.matches[0]?.file).toBe("style.md")

    const miss = await store.search("nonexistent-xyz", "all")
    expect(miss.matches).toEqual([])
    expect(miss.availableFiles.project).toContain("payment-webhook.md")
    expect(miss.availableFiles.global).toContain("style.md")
  })

  test("computes combined index stats ignoring whitespace-only index files", async () => {
    const { store } = makeStore()
    await store.writeFile("global", "MEMORY.md", "\n\n   \n\n")
    await store.writeFile("project", "MEMORY.md", "- line 1\n- line 2\n")

    const stats = await store.getCombinedIndexStats()
    expect(stats.global.lines).toBe(0)
    expect(stats.project.lines).toBe(2)
    expect(stats.total.lines).toBe(2)
  })
})

describe("shared storage", () => {
  test("independent stores can edit different parts of the global index concurrently", async () => {
    const { store } = makeStore()
    const other = new MemoryStore(store.locations)
    for (let i = 0; i < 20; i++) {
      await store.writeFile("global", "MEMORY.md", "hello world")
      await Promise.all([
        store.editFile("global", "MEMORY.md", "hello", "Hello"),
        other.editFile("global", "MEMORY.md", "world", "World"),
      ])
      expect(await store.readIndex("global")).toBe("Hello World")
    }
  })

  test("independent Bun processes preserve every edit to shared memory", async () => {
    const { store } = makeStore()
    const words = Array.from({ length: 5 }, (_, i) => `word${i}`)
    await store.writeFile("global", "MEMORY.md", words.join(" "))
    const workers = words.map(word => Bun.spawn([process.execPath, "-e", `
      import { MemoryStore } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/store.ts"))}
      const store = new MemoryStore(${JSON.stringify(store.locations)})
      for (let i = 0; i < 10; i++) await store.editFile("global", "MEMORY.md", "${word}", "${word}!")
    `], { stderr: "inherit" }))
    expect(await Promise.all(workers.map(w => w.exited))).toEqual(words.map(() => 0))
    expect(await store.readIndex("global")).toBe(words.map(w => w + "!".repeat(10)).join(" "))
  }, 15000)

  test("restricts file permissions, rejects credential-like writes and releases locks on errors", async () => {
    const { store } = makeStore()
    const { statSync, readdirSync } = await import("node:fs")
    const token = "ghp_" + "a".repeat(36)
    await expect(store.writeFile("project", "private.md", token)).rejects.toThrow(/脱敏/)
    const result = await store.writeFile("project", "private.md", "safe")
    await expect(store.editFile("project", "private.md", "safe", token)).rejects.toThrow(/脱敏/)
    expect((await store.readFile("project", "private.md")).content).toBe("safe")
    expect(readdirSync(store.locations.projectDir)).toEqual(["private.md"])
    if (process.platform !== "win32") {
      expect(statSync(result.absolutePath).mode & 0o077).toBe(0)
      expect(statSync(store.locations.projectDir).mode & 0o077).toBe(0)
    }
  })

  test("dense hits, long lines and filename previews respect the snippet budget", async () => {
    const { store } = makeStore()
    await store.writeFile("project", "dense.md", "term\n".repeat(20000))
    await store.writeFile("project", "long.md", "中".repeat(5000) + "term" + "😀".repeat(5000))
    await store.writeFile("project", "term.md", "文".repeat(5000))
    const result = await store.search("term")
    expect(result.matches.some(m => m.file === "long.md" && m.snippet.includes("term"))).toBe(true)
    for (const m of result.matches) {
      expect(m.snippet.split("\n").length).toBeLessThanOrEqual(7)
      expect(Buffer.byteLength(m.snippet)).toBeLessThanOrEqual(1024)
      expect(m.snippet).not.toContain("�")
    }
  })
})

test("version checks run inside the lock and reject stale replacements, edits and deletes", async () => {
  const { store } = makeStore()
  await store.writeFile("project", "file.md", "one")
  const { version } = await store.readFile("project", "file.md")
  const [first, stale] = await Promise.allSettled([
    store.writeFile("project", "file.md", "two", version),
    store.writeFile("project", "file.md", "three", version),
  ])
  expect(first.status).toBe("fulfilled")
  expect(stale.status).toBe("rejected")
  await expect(store.editFile("project", "file.md", "two", "three", false, version)).rejects.toThrow(/已变更/)
  await expect(store.deleteFile("project", "file.md", version)).rejects.toThrow(/已变更/)
  expect((await store.readFile("project", "file.md")).content).toBe("two")
})

test("a killed writer leaves a recoverable local lock", async () => {
  const { store } = makeStore()
  const { absolutePath } = await store.writeFile("global", "shared.md", "before")
  const worker = Bun.spawn([process.execPath, "-e", `
    import { withFileLock } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lock.ts"))}
    await withFileLock(${JSON.stringify(absolutePath)}, false, async () => {
      console.log("locked")
      await Bun.sleep(10000)
    })
  `], { stdout: "pipe", stderr: "inherit" })
  try {
    const ready = await worker.stdout.getReader().read()
    expect(new TextDecoder().decode(ready.value)).toContain("locked")
  } finally {
    worker.kill("SIGKILL")
    await worker.exited
  }
  await store.editFile("global", "shared.md", "before", "after")
  expect((await store.readFile("global", "shared.md")).content).toBe("after")
}, 10000)
