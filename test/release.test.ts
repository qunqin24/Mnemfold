import { afterEach, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "mnemfold-version-"))
  dirs.push(cwd)
  const run = (cmd: string, ...args: string[]) =>
    execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()
  const git = (...args: string[]) => run("git", ...args)
  const prepare = (...args: string[]) =>
    run("node", join(import.meta.dir, "../scripts/prepare-release.mjs"), ...args)
  const read = (file: string) => readFileSync(join(cwd, file), "utf8")
  const commit = (subject: string) => {
    git("add", "package.json", "CHANGELOG.md")
    git("commit", "-qm", subject)
  }
  const release = (bump: string, version: string) => {
    prepare(bump, "--apply")
    expect(JSON.parse(read("package.json")).version).toBe(version)
    expect(read("CHANGELOG.md")).toContain("## [" + version + "]")
    commit("Release v" + version)
    git("tag", "v" + version)
  }
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.com")
  git("config", "user.name", "Test")
  writeFileSync(join(cwd, "package.json"), '{"version":"0.1.0"}\n')
  writeFileSync(join(cwd, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- Initial feature\n")
  commit("Initial commit")
  return { git, read, prepare, release }
}

test("preview leaves the checkout unchanged and initial releases keep the package version", () => {
  const { git, prepare, release, read } = fixture()
  expect(prepare("initial")).toContain("## [0.1.0]")
  expect(git("status", "--porcelain")).toBe("")
  expect(() => prepare("patch")).toThrow(/initial/)
  release("initial", "0.1.0")
  expect(read("release/notes.md")).toBe("- Initial feature\n")
  expect(() => prepare("initial")).toThrow(/first release/)
  expect(() => prepare("patch")).toThrow(/No changes/)
  git("commit", "--allow-empty", "-qm", "Fix stale snapshot")
  expect(prepare("major")).toContain("[1.0.0]")
  expect(prepare("minor")).toContain("[0.2.0]")
  release("patch", "0.1.1")
  expect(read("release/notes.md")).toContain("Fix stale snapshot")
  expect(read("CHANGELOG.md")).toContain("## [0.1.0]")
})

test("RCs increment independently and promote to the same stable version", () => {
  const { git, prepare, release } = fixture()
  release("initial-rc", "0.1.0-rc.0")
  expect(() => prepare("minor")).toThrow(/active RC/)
  git("commit", "--allow-empty", "-qm", "Fix candidate")
  release("prerelease", "0.1.0-rc.1")
  release("stable", "0.1.0")
  git("commit", "--allow-empty", "-qm", "Add feature")
  release("preminor", "0.2.0-rc.0")
  git("tag", "v1.0.0")
  expect(() => prepare("v0.9.9")).toThrow(/latest release tag/)
})

test("a pushed tag controls the package, changelog and notes even when the manifest is stale", () => {
  const { git, read, prepare } = fixture()
  git("tag", "-a", "v0.2.0-rc.1", "-m", "Candidate")
  prepare("v0.2.0-rc.1", "--apply")
  expect(JSON.parse(read("package.json")).version).toBe("0.2.0-rc.1")
  expect(read("CHANGELOG.md")).toContain("## [0.2.0-rc.1]")
  expect(read("release/notes.md")).toContain("Initial feature")
  git("commit", "--allow-empty", "-qm", "New head")
  expect(() => prepare("v0.2.0-rc.1")).toThrow(/another commit/)
})

test("tag parsing rejects invalid versions and downgrade attempts", () => {
  const { prepare, git } = fixture()
  for (const tag of ["v1.2", "v01.2.3", "v1.0.0-rc.01", "v2.0.1+build", "v1.2.3/other"]) {
    expect(() => prepare(tag)).toThrow(/Usage/)
  }
  git("tag", "v0.3.0")
  expect(() => prepare("v0.2.0")).toThrow(/latest release tag/)
  expect(prepare("v0.3.1")).toContain("[0.3.1]")
})
