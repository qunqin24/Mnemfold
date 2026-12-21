// Opt-in local smoke test. Queue prompts with resume=false to avoid model calls.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { MemoryStore, resolveMemoryLocations, MEMORY_INSTRUCTION_KEY } from "../dist/index.js"

const base = realpathSync(mkdtempSync(join(tmpdir(), "mnemfold-opencode-")))
const rootDir = join(base, "memory")
const config = join(base, "config", "opencode")
const from = join(base, "first")
const to = join(base, "second")

async function until(check, description) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await delay(50)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

let server
try {
  for (const directory of [from, to]) {
    mkdirSync(directory)
    const store = new MemoryStore(resolveMemoryLocations({ directory, rootDir }))
    await store.writeFile("project", "MEMORY.md", directory === from ? "fixture_one" : "fixture_two")
  }
  mkdirSync(config, { recursive: true })
  mkdirSync(join(base, "home"))
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    plugins: [{ package: fileURLToPath(new URL("../", import.meta.url)), options: { memoryDir: rootDir } }],
  }))
  server = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: from,
    env: {
      PATH: process.env.PATH, HOME: join(base, "home"), TMPDIR: base,
      XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "data"),
      XDG_STATE_HOME: join(base, "state"), XDG_CACHE_HOME: join(base, "cache"),
    },
  })
  let output = ""
  let failure
  server.once("error", error => { failure = error })
  for (const stream of [server.stdout, server.stderr]) stream.on("data", chunk => { output += chunk })
  await until(() => {
    if (failure) throw failure
    return /server password \S+\s/.test(output)
  }, "OpenCode startup")
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
  const password = output.match(/server password (\S+)/)[1]
  async function api(route, body) {
    const response = await fetch(url + "/api/" + route, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    assert.ok(response.ok, `${route} returned ${response.status}`)
    if (response.status !== 204) return (await response.json()).data
  }
  async function snapshot(id) {
    const entries = await api(`experimental/session/${id}/instructions/entries`)
    return entries.find(e => e.key === MEMORY_INSTRUCTION_KEY)?.value ?? ""
  }
  await until(async () => (await api("plugin")).some(p => p.id === "mnemfold" && p.state.status === "active"), "plugin")
  const main = await api("session", {})
  await until(async () => (await snapshot(main.id)).includes("fixture_one"), "first snapshot")
  const child = await api("session", { parentID: main.id })
  await api(`session/${child.id}/prompt`, { text: "check", resume: false })
  assert.equal(await snapshot(child.id), "")
  const grandchild = await api("session", { parentID: child.id })
  await api(`session/${grandchild.id}/prompt`, { text: "check", resume: false })
  assert.equal(await snapshot(grandchild.id), "")
  await api(`session/${main.id}/move`, { directory: to })
  await until(async () => !(await snapshot(main.id)).includes("fixture_one"), "old snapshot retirement")
  await api(`session/${main.id}/prompt`, { text: "check", resume: false })
  await until(async () => (await snapshot(main.id)).includes("fixture_two"), "second snapshot")
  assert.ok(!(await snapshot(main.id)).includes("fixture_one"))
  console.log("OpenCode smoke test passed")
} finally {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const stopped = new Promise(resolve => server.once("exit", resolve))
    const timer = setTimeout(() => server.kill("SIGKILL"), 3000)
    server.kill("SIGTERM")
    await stopped
    clearTimeout(timer)
  }
  rmSync(base, { recursive: true, force: true })
}
