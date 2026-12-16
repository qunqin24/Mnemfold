import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const pkg = JSON.parse(readFileSync("package.json", "utf8"))
const directory = "release"
mkdirSync(directory, { recursive: true })
const [archive] = JSON.parse(execFileSync("npm", [
  "pack", "--ignore-scripts", "--json", "--pack-destination", directory,
], { encoding: "utf8" }))
assert.equal(archive.filename, `mnemfold-${pkg.version}.tgz`)

// Fail on stale modules, missing declarations, or accidental additions to the package.
const expected = ["package.json", "LICENSE", "README.md", "DESIGN.md", "CHANGELOG.md"]
for (const name of readdirSync("src").filter(name => name.endsWith(".ts"))) {
  for (const suffix of [".js", ".js.map", ".d.ts", ".d.ts.map"]) {
    expected.push("dist/" + name.slice(0, -3) + suffix)
  }
}
assert.deepEqual(archive.files.map(file => file.path).sort(), expected.sort())
const path = join(directory, archive.filename)
const temp = mkdtempSync(join(directory, "check-"))
try {
  execFileSync("tar", ["-xzf", path, "-C", temp])
  const cwd = join(temp, "package")
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")), pkg)
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import plugin from "mnemfold"; if (plugin.id !== "mnemfold") throw Error("Invalid plugin entry")',
  ], { cwd, stdio: "inherit" })
} finally {
  rmSync(temp, { recursive: true, force: true })
}

const hash = createHash("sha256").update(readFileSync(path)).digest("hex")
writeFileSync(join(directory, "SHA256SUMS"), `${hash}  ${archive.filename}\n`)
console.log(`Verified ${path} (${archive.files.length} files, SHA-256 ${hash})`)
