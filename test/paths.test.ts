import { afterEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  INDEX_FILENAME,
  deriveProjectKey,
  normalizeMemoryFileName,
  resolveCanonicalProjectRoot,
  resolveMemoryFilePath,
  resolveMemoryLocations,
  resolveMemoryRoot,
} from "../src/paths.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe("resolveMemoryRoot", () => {
  test("falls back to ~/.config/opencode/memory by default", () => {
    const root = resolveMemoryRoot({ env: {}, homeDir: "/fake/home" })
    expect(root).toBe(path.join("/fake/home", ".config", "opencode", "memory"))
  })

  test("respects MNEMFOLD_DIR env and expands leading ~", () => {
    const root = resolveMemoryRoot({
      env: { MNEMFOLD_DIR: "~/custom-mem" },
      homeDir: "/fake/home",
    })
    expect(root).toBe(path.resolve("/fake/home", "custom-mem"))
  })

  test("prefers explicit rootDir over MNEMFOLD_DIR", () => {
    const root = resolveMemoryRoot({
      rootDir: "~/explicit-mem",
      env: { MNEMFOLD_DIR: "~/env-mem" },
      homeDir: "/fake/home",
    })
    expect(root).toBe(path.resolve("/fake/home", "explicit-mem"))
  })

  test("resolves relative rootDir against baseDir instead of process.cwd()", () => {
    const root = resolveMemoryRoot({
      rootDir: ".local-memory",
      baseDir: "/projects/alpha",
      env: {},
      homeDir: "/fake/home",
    })
    expect(root).toBe(path.resolve("/projects/alpha", ".local-memory"))
  })
})

describe("resolveCanonicalProjectRoot & deriveProjectKey", () => {
  test("shares canonical root and project key across repo root, subdirectory, and git worktree", () => {
    const base = makeTempDir("mnemfold-git-")
    const mainRepo = path.join(base, "my-app")
    const subDir = path.join(mainRepo, "packages", "web")
    const worktreeDir = path.join(base, "my-app-feature")

    mkdirSync(subDir, { recursive: true })
    execFileSync("git", ["init", "-q"], { cwd: mainRepo })
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo })
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: mainRepo })
    writeFileSync(path.join(mainRepo, "README.md"), "# test\n", "utf8")
    execFileSync("git", ["add", "README.md"], { cwd: mainRepo })
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo })
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat/mem", worktreeDir], { cwd: mainRepo })

    const rootFromMain = resolveCanonicalProjectRoot(mainRepo)
    const rootFromSub = resolveCanonicalProjectRoot(subDir)
    const rootFromWorktree = resolveCanonicalProjectRoot(worktreeDir)

    expect(rootFromSub).toBe(rootFromMain)
    expect(rootFromWorktree).toBe(rootFromMain)
    expect(deriveProjectKey(rootFromWorktree)).toBe(deriveProjectKey(rootFromMain))
    expect(deriveProjectKey(rootFromMain)).toMatch(/^my-app-[0-9a-f]{8}$/)
  })

  test("isolates non-Git directories and ignores degenerate filesystem root canonical hints", () => {
    const base = makeTempDir("mnemfold-nongit-")
    const dirA = path.join(base, "folder-a")
    const dirB = path.join(base, "folder-b")
    mkdirSync(dirA, { recursive: true })
    mkdirSync(dirB, { recursive: true })

    const rootA = resolveCanonicalProjectRoot(dirA, "/")
    const rootB = resolveCanonicalProjectRoot(dirB, "/")
    expect(rootA).not.toBe(rootB)
    expect(deriveProjectKey(rootA)).not.toBe(deriveProjectKey(rootB))
  })

  test("uses valid canonicalProjectRoot hint when provided by OpenCode v2", () => {
    const base = makeTempDir("mnemfold-hint-")
    const locations = resolveMemoryLocations({
      directory: path.join(base, "sub"),
      canonicalProjectRoot: base,
      rootDir: path.join(base, "mem-root"),
    })

    expect(locations.globalDir).toBe(path.join(base, "mem-root", "global"))
    expect(locations.projectDir).toBe(path.join(base, "mem-root", "projects", locations.projectKey))
  })
})

describe("normalizeMemoryFileName & resolveMemoryFilePath", () => {
  test("accepts clean markdown names and normalizes ./ and memory.md", () => {
    expect(normalizeMemoryFileName("auth-gotcha.md")).toBe("auth-gotcha.md")
    expect(normalizeMemoryFileName("./auth-gotcha.md")).toBe("auth-gotcha.md")
    expect(normalizeMemoryFileName("memory.md")).toBe(INDEX_FILENAME)
  })

  test("rejects traversal, dotfiles, empty basename .md, control chars, backticks, and long names", () => {
    expect(() => normalizeMemoryFileName("../secret.md")).toThrow()
    expect(() => normalizeMemoryFileName("/etc/passwd.md")).toThrow()
    expect(() => normalizeMemoryFileName("~/MEMORY.md")).toThrow()
    expect(() => normalizeMemoryFileName("sub/topic.md")).toThrow()
    expect(() => normalizeMemoryFileName("notes.txt")).toThrow()
    expect(() => normalizeMemoryFileName(".md")).toThrow()
    expect(() => normalizeMemoryFileName(".hidden.md")).toThrow()
    expect(() => normalizeMemoryFileName("bad`name.md")).toThrow()
    expect(() => normalizeMemoryFileName("bad\nname.md")).toThrow()
    expect(() => normalizeMemoryFileName(`${"a".repeat(120)}.md`)).toThrow()
    expect(() => normalizeMemoryFileName("   ")).toThrow()
  })

  test("rejects symlink escaping outside the scope directory (direct and multi-hop dangling)", () => {
    const base = makeTempDir("mnemfold-symlink-")
    const scopeDir = path.join(base, "scope")
    const outsideDir = path.join(base, "outside")
    const outsideFile = path.join(outsideDir, "secret.md")
    mkdirSync(scopeDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(outsideFile, "secret", "utf8")

    symlinkSync(outsideFile, path.join(scopeDir, "escape.md"))
    expect(() => resolveMemoryFilePath(scopeDir, "escape.md")).toThrow(/符号链接越界/)

    // Multi-hop dangling symlink: hop.md -> dir_link/nonexistent.md where dir_link -> outsideDir
    symlinkSync(outsideDir, path.join(scopeDir, "dir_link"))
    symlinkSync(path.join("dir_link", "nonexistent.md"), path.join(scopeDir, "hop.md"))
    expect(() => resolveMemoryFilePath(scopeDir, "hop.md")).toThrow(/符号链接越界/)
  })
})
