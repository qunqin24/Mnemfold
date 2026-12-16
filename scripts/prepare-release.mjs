import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import semver from "semver"

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8" }).trim()
}

const [bump, flag] = process.argv.slice(2)
const allowed = ["initial", "initial-rc", "patch", "minor", "major", "prepatch", "preminor", "premajor", "prerelease", "stable"]
if (!allowed.includes(bump) || (flag && flag !== "--apply")) {
  throw new Error(`Usage: bun run release:prepare <${allowed.join("|")}> [--apply]`)
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"))
const current = manifest.version
if (semver.valid(current) !== current || current.includes("+")) throw new Error("Invalid package version")
const versions = git("tag", "--list", "v*").split("\n")
  .map(tag => tag.slice(1)).filter(v => v && semver.valid(v) === v).sort(semver.rcompare)
const last = versions[0]
if (last && (last !== current || git("rev-parse", `v${last}^{commit}`) !== git("merge-base", "HEAD", `v${last}`))) {
  throw new Error("package.json must match the latest release tag on this branch. Fetch main and tags.")
}
if (bump.startsWith("initial") !== !last) throw new Error("Use initial or initial-rc only for the first release")
const rc = semver.prerelease(current)
if (rc && !["stable", "prerelease"].includes(bump)) throw new Error("Choose stable or prerelease for an active RC")
if (!rc && ["stable", "prerelease"].includes(bump)) throw new Error("No active RC")

let version
if (bump === "initial") version = current
else if (bump === "initial-rc") version = `${current}-rc.0`
else if (bump === "stable") version = current.split("-")[0]
else version = semver.inc(current, bump, "rc")
if (!version || (last && !semver.gt(version, last))) throw new Error("Version must increase")

const changelog = readFileSync("CHANGELOG.md", "utf8")
const marker = "## [Unreleased]\n"
const start = changelog.indexOf(marker)
if (start < 0) throw new Error("Missing Unreleased heading")
const section = changelog.slice(start + marker.length)
const boundary = section.search(/^## /m)
const pending = (boundary < 0 ? section : section.slice(0, boundary)).trim()
const history = boundary < 0 ? "" : section.slice(boundary)
const commits = git("log", "--no-merges", "--format=- %s (%h)", last ? `v${last}..HEAD` : "HEAD")
const notes = pending || commits || (bump === "stable" ? `Promote v${last} to stable.` : "")
if (!notes) throw new Error("No changes since the last release")
const date = new Date().toISOString().slice(0, 10)
const entry = `## [${version}] - ${date}\n\n${notes}\n`
const updated = changelog.slice(0, start) + marker + "\n" + entry + (history ? "\n" + history : "")

console.log(entry)
if (flag === "--apply") {
  if (git("status", "--porcelain", "--", "package.json", "CHANGELOG.md")) {
    throw new Error("Commit package.json and CHANGELOG.md before preparing a version")
  }
  mkdirSync("release", { recursive: true })
  writeFileSync("release/notes.md", notes + "\n")
  writeFileSync("package.json", JSON.stringify({ ...manifest, version }, null, 2) + "\n")
  writeFileSync("CHANGELOG.md", updated)
}
