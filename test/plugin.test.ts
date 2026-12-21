import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import {
  MEMORY_INSTRUCTION_KEY,
  parsePluginOptions,
  setupMnemfold,
} from "../src/index.js"
import type { ToolEditor } from "../src/tools.js"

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

type RegisteredTool = Parameters<ToolEditor["add"]>[0]

interface MockOptions {
  readonly workspaceDir: string
  readonly memoryDir: string
  readonly projectId?: string
  readonly canonicalDir?: string
  readonly pluginOptions?: Record<string, unknown>
  readonly durableEntries?: Record<string, Array<{ key: string; value: unknown }>>
  readonly sessionParents?: Record<string, string | undefined>
  readonly failFirstSubscribe?: boolean
}

interface MockHarness {
  readonly ctx: Plugin.Context
  readonly tools: Map<string, RegisteredTool>
  readonly putCalls: Array<{ sessionID: string; key: string; value: unknown }>
  readonly logs: { warn: string[]; error: string[] }
  readonly triggerPrompt: (sessionID: string) => Promise<void>
  readonly triggerContext: (sessionID: string, toolNames: string[]) => Promise<Record<string, unknown>>
  readonly triggerCompaction: (sessionID: string) => Promise<void>
  readonly emitEvent: (event: Record<string, unknown>) => Promise<void>
  readonly subscribeCount: () => number
  readonly disposed: { tools: boolean; promptHook: boolean; contextHook: boolean; compactionHook: boolean }
}

function createMockContext(opts: MockOptions): MockHarness {
  const tools = new Map<string, RegisteredTool>()
  const putCalls: Array<{ sessionID: string; key: string; value: unknown }> = []
  const durableEntries = opts.durableEntries ?? {}
  const sessionParents = opts.sessionParents ?? {}
  const promptHooks: Array<(input: any) => Promise<void> | void> = []
  const contextHooks: Array<(input: any) => Promise<void> | void> = []
  const compactionHooks: Array<(input: any) => Promise<void> | void> = []
  const logs = { warn: [] as string[], error: [] as string[] }
  const disposed = {
    tools: false,
    promptHook: false,
    contextHook: false,
    compactionHook: false,
  }

  const eventQueue: Array<Record<string, unknown>> = []
  let waitingResolve: (() => void) | null = null
  let streamClosed = false
  let subscriptions = 0

  const notifyWaiter = () => {
    if (waitingResolve) {
      const resolve = waitingResolve
      waitingResolve = null
      resolve()
    }
  }

  const editor: ToolEditor = {
    list: () => Array.from(tools.entries()).map(([id, t]) => ({ ...t, id })),
    get: (id) => {
      const t = tools.get(id)
      return t ? { ...t, id } : undefined
    },
    namespace: () => {},
    add: (tool) => {
      tools.set(tool.name, tool)
    },
    update: () => {},
    remove: (id) => {
      tools.delete(id)
    },
  }

  const ctx = {
    app: { name: "opencode", version: "2.5.1", channel: "stable" },
    location: {
      directory: opts.workspaceDir,
      project: {
        id: opts.projectId ?? "proj_test",
        directory: opts.workspaceDir,
        canonical: opts.canonicalDir ?? opts.workspaceDir,
      },
    },
    options: opts.pluginOptions ?? { memoryDir: opts.memoryDir },
    tool: {
      transform: async (cb: (e: ToolEditor) => void) => {
        cb(editor)
        return {
          dispose: async () => {
            disposed.tools = true
            tools.clear()
          },
        }
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: opts.workspaceDir },
        parentID: sessionParents[sessionID],
      }),
      instructions: {
        entry: {
          put: async (input: { sessionID: string; key: string; value: unknown }) => {
            putCalls.push(input)
            const list = durableEntries[input.sessionID] ?? []
            const filtered = list.filter((e) => e.key !== input.key)
            filtered.push({ key: input.key, value: input.value })
            durableEntries[input.sessionID] = filtered
          },
          list: async ({ sessionID }: { sessionID: string }) => {
            return durableEntries[sessionID] ?? []
          },
          remove: async ({ sessionID, key }: { sessionID: string; key: string }) => {
            durableEntries[sessionID] = (durableEntries[sessionID] ?? []).filter(e => e.key !== key)
          },
        },
      },
      hook: async (name: string, cb: (input: any) => Promise<void> | void) => {
        if (name === "prompt") promptHooks.push(cb)
        if (name === "context") contextHooks.push(cb)
        if (name === "compaction") compactionHooks.push(cb)
        return {
          dispose: async () => {
            if (name === "prompt") disposed.promptHook = true
            if (name === "context") disposed.contextHook = true
            if (name === "compaction") disposed.compactionHook = true
          },
        }
      },
    },
    event: {
      subscribe: (options?: { signal?: AbortSignal }) => {
        subscriptions += 1
        const attempt = subscriptions
        options?.signal?.addEventListener("abort", () => {
          streamClosed = true
          notifyWaiter()
        }, { once: true })

        return {
          async *[Symbol.asyncIterator]() {
            if (opts.failFirstSubscribe && attempt === 1) {
              throw new Error("simulated transient disconnect")
            }
            while (!streamClosed) {
              if (eventQueue.length === 0) {
                await new Promise<void>((resolve) => {
                  waitingResolve = resolve
                })
                continue
              }
              const next = eventQueue.shift()
              if (next) yield next
            }
          },
        }
      },
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    tools,
    putCalls,
    logs,
    disposed,
    subscribeCount: () => subscriptions,
    triggerPrompt: async (sessionID: string) => {
      for (const hook of promptHooks) {
        await hook({ sessionID })
      }
    },
    triggerContext: async (sessionID: string, toolNames: string[]) => {
      const toolMap: Record<string, unknown> = {}
      for (const name of toolNames) {
        toolMap[name] = { description: name, input: { type: "object" } }
      }
      for (const hook of contextHooks) {
        await hook({ sessionID, tools: toolMap })
      }
      return toolMap
    },
    triggerCompaction: async (sessionID: string) => {
      for (const hook of compactionHooks) {
        await hook({ sessionID })
      }
    },
    emitEvent: async (event: Record<string, unknown>) => {
      eventQueue.push(event)
      notifyWaiter()
      await new Promise((r) => setTimeout(r, 30))
    },
  }
}

describe("parsePluginOptions", () => {
  test("warns on unknown keys and invalid values and clamps huge maxIndexBytes", () => {
    const warnings: string[] = []
    const parsed = parsePluginOptions(
      {
        memoryDir: "   ",
        memory_dir: "/typo",
        maxIndexLines: -5,
        maxIndexBytes: 999_999,
      },
      { warn: (m) => warnings.push(m), error: () => {} },
    )

    expect(parsed.memoryDir).toBeUndefined()
    expect(parsed.maxIndexLines).toBeUndefined()
    expect(parsed.maxIndexBytes).toBe(128 * 1024)
    expect(warnings.length).toBeGreaterThanOrEqual(4)
  })
})

describe("Mnemfold OpenCode v2 plugin integration", () => {
  test("registers all 6 tools, executes full workflow with combined index reporting, preserves cache mid-session, and refreshes synchronously on compaction", async () => {
    const base = makeTempDir("mnemfold-plugin-")
    const workspaceDir = path.join(base, "repo")
    const memoryDir = path.join(base, "memory")
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createMockContext({ workspaceDir, memoryDir })
    const cleanup = await setupMnemfold(harness.ctx, {
      logger: {
        warn: (m) => harness.logs.warn.push(m),
        error: (m) => harness.logs.error.push(m),
      },
    })

    // 1. All 6 tools registered with read/write permission split
    expect(Array.from(harness.tools.keys()).sort()).toEqual([
      "memory_delete",
      "memory_edit",
      "memory_read",
      "memory_search",
      "memory_status",
      "memory_write",
    ])
    expect(harness.tools.get("memory_read")?.options?.permission).toBe("mnemfold:read")
    expect(harness.tools.get("memory_write")?.options?.permission).toBe("mnemfold:write")

    // 2. session.created injects initial instruction once
    await harness.emitEvent({
      type: "session.created",
      data: {
        sessionID: "ses_1",
        location: { directory: workspaceDir },
      },
    })
    expect(harness.putCalls.length).toBe(1)
    expect(harness.putCalls[0]?.key).toBe(MEMORY_INSTRUCTION_KEY)

    // 3. Subsequent prompt turns do NOT mutate instructions (preserves Prompt Cache)
    await harness.triggerPrompt("ses_1")
    await harness.triggerPrompt("ses_1")
    expect(harness.putCalls.length).toBe(1)

    // 4. First topic write before MEMORY.md exists advises memory_write (not memory_edit)
    const writeTool = harness.tools.get("memory_write")!
    const editTool = harness.tools.get("memory_edit")!
    const readTool = harness.tools.get("memory_read")!
    const searchTool = harness.tools.get("memory_search")!
    const deleteTool = harness.tools.get("memory_delete")!
    const primaryToolCtx = { sessionID: "ses_1" } as any

    const firstTopic = await writeTool.execute(
      {
        scope: "project",
        file: "auth-freeze.md",
        content: '**用户原话**："发版前先别动老接口"（2026-12-16）\n**我的理解**：保持 legacy.ts 不动。\n',
      },
      primaryToolCtx,
    )
    expect(String(firstTopic.content)).toContain("用 memory_write 创建索引文件")

    // Write both global and project MEMORY.md and confirm combined line reporting
    await writeTool.execute(
      { scope: "global", file: "MEMORY.md", content: "- g1\n- g2\n" },
      primaryToolCtx,
    )
    const writeIndexRes = await writeTool.execute(
      {
        scope: "project",
        file: "MEMORY.md",
        content: "# 项目记忆\n- [auth-freeze.md](./auth-freeze.md) — 发版前暂不改动老登录接口\n",
      },
      primaryToolCtx,
    )
    expect(String(writeIndexRes.content)).toContain("global + project 合计 4 / 200 行")

    // Writing a second topic file now that MEMORY.md exists advises memory_edit
    const secondTopic = await writeTool.execute(
      { scope: "project", file: "db-tip.md", content: "use read replica\n" },
      primaryToolCtx,
    )
    expect(String(secondTopic.content)).toContain("用 memory_edit")

    await editTool.execute(
      {
        scope: "project",
        file: "MEMORY.md",
        old_text: "发版前暂不改动老登录接口",
        new_text: "2026-12-23 发版前暂不改动老登录接口",
      },
      primaryToolCtx,
    )

    const searchRes = await searchTool.execute({ query: "老接口" }, primaryToolCtx)
    expect(String(searchRes.content)).toContain("auth-freeze.md")

    const readRes = await readTool.execute({ scope: "project", file: "auth-freeze.md" }, primaryToolCtx)
    expect(String(readRes.content)).toContain("用户原话")

    // Mid-session memory writes must NOT mutate instructions before compaction
    await harness.triggerPrompt("ses_1")
    expect(harness.putCalls.length).toBe(1)

    // 5. Synchronous compaction hook refreshes immediately, and subsequent session.compaction.ended dedups via hash!
    await harness.triggerCompaction("ses_1")
    expect(harness.putCalls.length).toBe(2)
    expect(String(harness.putCalls[1]?.value)).toContain("2026-12-23 发版前暂不改动老登录接口")

    await harness.emitEvent({
      type: "session.compaction.ended",
      location: { directory: workspaceDir },
      data: { sessionID: "ses_1", reason: "auto", text: "summary" },
    })
    // Same content hash -> zero redundant put!
    expect(harness.putCalls.length).toBe(2)

    // 6. Invalid tool arguments fail cleanly with helpful errors
    await expect(readTool.execute({ scope: "invalid", file: "MEMORY.md" }, primaryToolCtx)).rejects.toThrow(/global/)
    await expect(searchTool.execute({ query: "x", max_results: 1.5 }, primaryToolCtx)).rejects.toThrow(/整数/)

    // 7. Delete topic file works
    const delRes = await deleteTool.execute({ scope: "project", file: "db-tip.md" }, primaryToolCtx)
    expect(String(delRes.content)).toContain("已删除 project/db-tip.md")

    // 8. Cleanup disposes all registrations cleanly
    await cleanup()
    expect(harness.disposed.tools).toBe(true)
    expect(harness.disposed.promptHook).toBe(true)
    expect(harness.disposed.contextHook).toBe(true)
    expect(harness.disposed.compactionHook).toBe(true)
  })

  test("reuses persisted mnemfold-memory entry across restarts and forks instead of re-putting", async () => {
    const base = makeTempDir("mnemfold-resume-")
    const workspaceDir = path.join(base, "repo")
    const memoryDir = path.join(base, "memory")
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createMockContext({
      workspaceDir,
      memoryDir,
      durableEntries: {
        ses_restarted: [{ key: MEMORY_INSTRUCTION_KEY, value: "persisted-from-yesterday" }],
      },
    })
    const cleanup = await setupMnemfold(harness.ctx)

    // Unversioned snapshots are migrated once. Reopening a matching snapshot reuses it.
    await harness.triggerPrompt("ses_restarted")
    expect(harness.putCalls.length).toBe(1)
    harness.putCalls.length = 0
    await harness.emitEvent({ type: "session.deleted", data: { sessionID: "ses_restarted" } })
    await harness.triggerPrompt("ses_restarted")
    expect(harness.putCalls.length).toBe(0)

    // Brand-new resumed session without persisted entry DOES get injected once
    await harness.triggerPrompt("ses_never_injected")
    expect(harness.putCalls.length).toBe(1)
    await harness.triggerPrompt("ses_never_injected")
    expect(harness.putCalls.length).toBe(1)

    await cleanup()
  })

  test("skips injection and strips write tools for subagent sessions (parentID)", async () => {
    const base = makeTempDir("mnemfold-subagent-")
    const workspaceDir = path.join(base, "repo")
    const memoryDir = path.join(base, "memory")
    mkdirSync(workspaceDir, { recursive: true })

    const harness = createMockContext({
      workspaceDir,
      memoryDir,
      sessionParents: {
        ses_child_via_get: "ses_parent",
      },
    })
    const cleanup = await setupMnemfold(harness.ctx)

    // Subagent discovered via session.created parentID
    await harness.emitEvent({
      type: "session.created",
      data: {
        sessionID: "ses_child_event",
        parentID: "ses_parent",
        location: { directory: workspaceDir },
      },
    })
    await harness.triggerPrompt("ses_child_event")

    // Subagent discovered via ctx.session.get fallback
    await harness.triggerPrompt("ses_child_via_get")
    expect(harness.putCalls.length).toBe(0)

    // Context hook strips mutating memory tools from subagent while preserving read/search
    const remainingTools = await harness.triggerContext("ses_child_event", [
      "memory_read",
      "memory_search",
      "memory_write",
      "memory_edit",
      "memory_delete",
    ])
    expect(Object.keys(remainingTools).sort()).toEqual(["memory_read", "memory_search"])

    // Direct write tool invocation from subagent session is blocked as defense-in-depth
    const writeTool = harness.tools.get("memory_write")!
    await expect(
      writeTool.execute(
        { scope: "project", file: "x.md", content: "nope" },
        { sessionID: "ses_child_event" } as any,
      ),
    ).rejects.toThrow(/子代理/)

    await cleanup()
  })

  test("isolates 2-level nested subagent sessions discovered via session.created or session.get", async () => {
    for (const discovery of ["event", "get"] as const) {
      const base = makeTempDir(`mnemfold-nested-${discovery}-`)
      const workspaceDir = path.join(base, "repo")
      const memoryDir = path.join(base, "memory")
      mkdirSync(workspaceDir, { recursive: true })

      const harness = createMockContext({
        workspaceDir,
        memoryDir,
        sessionParents: discovery === "get"
          ? { ses_child: "ses_main", ses_grandchild: "ses_child" }
          : undefined,
      })
      const cleanup = await setupMnemfold(harness.ctx)

      if (discovery === "event") {
        await harness.emitEvent({
          type: "session.created",
          data: {
            sessionID: "ses_main",
            location: { directory: workspaceDir },
          },
        })
        await harness.emitEvent({
          type: "session.created",
          data: {
            sessionID: "ses_child",
            parentID: "ses_main",
            location: { directory: workspaceDir },
          },
        })
        await harness.emitEvent({
          type: "session.created",
          data: {
            sessionID: "ses_grandchild",
            parentID: "ses_child",
            location: { directory: workspaceDir },
          },
        })
      }

      // Primary session receives mnemfold-memory; 1-level and 2-level subagents do not
      await harness.triggerPrompt("ses_main")
      await harness.triggerPrompt("ses_child")
      await harness.triggerPrompt("ses_grandchild")

      expect(harness.putCalls).toHaveLength(1)
      expect(harness.putCalls[0]?.sessionID).toBe("ses_main")
      expect(harness.putCalls[0]?.key).toBe(MEMORY_INSTRUCTION_KEY)
      expect(harness.putCalls.map((c) => c.sessionID)).not.toContain("ses_child")
      expect(harness.putCalls.map((c) => c.sessionID)).not.toContain("ses_grandchild")

      // Context hook strips mutating tools from 2-level subagent while preserving read/search tools
      const remainingTools = await harness.triggerContext("ses_grandchild", [
        "memory_read",
        "memory_search",
        "memory_status",
        "memory_write",
        "memory_edit",
        "memory_delete",
      ])
      expect(Object.keys(remainingTools).sort()).toEqual([
        "memory_read",
        "memory_search",
        "memory_status",
      ])

      // Direct write tool calls from 2-level subagent are rejected and no memory file is written
      const grandchildCtx = { sessionID: "ses_grandchild" } as any
      await expect(
        harness.tools.get("memory_write")!.execute(
          { scope: "project", file: "nested.md", content: "should not be written" },
          grandchildCtx,
        ),
      ).rejects.toThrow(/子代理/)
      await expect(
        harness.tools.get("memory_edit")!.execute(
          { scope: "project", file: "nested.md", old_text: "a", new_text: "b" },
          grandchildCtx,
        ),
      ).rejects.toThrow(/子代理/)
      await expect(
        harness.tools.get("memory_delete")!.execute(
          { scope: "project", file: "nested.md" },
          grandchildCtx,
        ),
      ).rejects.toThrow(/子代理/)
      expect(existsSync(memoryDir)).toBe(false)

      // Compaction hook and compaction.ended event for 2-level subagent do not inject
      await harness.triggerCompaction("ses_grandchild")
      await harness.emitEvent({
        type: "session.compaction.ended",
        location: { directory: workspaceDir },
        data: { sessionID: "ses_grandchild", reason: "auto", text: "summary" },
      })
      expect(harness.putCalls).toHaveLength(1)
      expect(harness.putCalls.map((c) => c.sessionID)).toEqual(["ses_main"])

      await cleanup()
    }
  })

  test("reconnects event loop after transient error, handles session.moved, ignores missing-location foreign sessions, and isolates global non-Git projects", async () => {
    const base = makeTempDir("mnemfold-resilience-")
    const workspaceDir = path.join(base, "non-git-dir")
    const otherDir = path.join(base, "other-dir")
    const memoryDir = path.join(base, "memory")
    mkdirSync(workspaceDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })

    const harness = createMockContext({
      workspaceDir,
      memoryDir,
      projectId: "global",
      canonicalDir: "/",
      failFirstSubscribe: true,
    })

    const cleanup = await setupMnemfold(harness.ctx, {
      reconnectDelayMs: 20,
      logger: {
        warn: (m) => harness.logs.warn.push(m),
        error: (m) => harness.logs.error.push(m),
      },
    })

    // Wait for reconnect after first subscribe failure
    await new Promise((r) => setTimeout(r, 80))
    expect(harness.subscribeCount()).toBeGreaterThanOrEqual(2)
    expect(harness.logs.error.length).toBeGreaterThanOrEqual(1)

    // Unknown session compaction event without location is ignored (no cross-project bleed!)
    await harness.emitEvent({
      type: "session.compaction.ended",
      data: { sessionID: "ses_foreign", reason: "auto", text: "summary" },
    })
    expect(harness.putCalls.length).toBe(0)

    // session.moved INTO our location injects memory for this specific non-Git directory (not "/")
    await harness.emitEvent({
      type: "session.moved",
      data: {
        sessionID: "ses_moved",
        location: { directory: workspaceDir },
      },
    })
    expect(harness.putCalls.length).toBe(1)
    expect(String(harness.putCalls[0]?.value)).toContain("non-git-dir-")

    // session.moved AWAY from our location clears tracking so subsequent locationless events are ignored
    await harness.emitEvent({
      type: "session.moved",
      data: {
        sessionID: "ses_moved",
        location: { directory: otherDir },
      },
    })
    await harness.emitEvent({
      type: "session.compaction.ended",
      data: { sessionID: "ses_moved", reason: "auto", text: "summary" },
    })
    expect(harness.putCalls.length).toBe(1)

    await cleanup()
  })
})

describe("memory reliability", () => {
  function fixture() {
    const base = makeTempDir("mnemfold-regression-")
    const workspaceDir = path.join(base, "project-a")
    const memoryDir = path.join(base, "memory")
    mkdirSync(workspaceDir)
    return { workspaceDir, memoryDir }
  }

  test("a cold project replaces a foreign entry but reuses its own entry across restarts", async () => {
    const a = fixture()
    const durableEntries: NonNullable<MockOptions["durableEntries"]> = {}
    const first = createMockContext({ ...a, durableEntries })
    const close = await setupMnemfold(first.ctx)
    await first.triggerPrompt("ses_move")
    expect(String(first.putCalls[0]?.value)).toContain("project-a-")
    await close()

    const workspaceDir = path.join(a.workspaceDir, "../project-b")
    mkdirSync(workspaceDir)
    const options = { workspaceDir, memoryDir: a.memoryDir, durableEntries }
    const second = createMockContext(options)
    const stop = await setupMnemfold(second.ctx)
    await Promise.all([second.triggerPrompt("ses_move"), second.triggerPrompt("ses_move")])
    expect(second.putCalls).toHaveLength(1)
    expect(String(second.putCalls[0]?.value)).toContain("project-b-")
    await stop()

    const resumed = createMockContext(options)
    const finish = await setupMnemfold(resumed.ctx)
    await resumed.triggerPrompt("ses_move")
    await resumed.triggerCompaction("ses_move")
    expect(resumed.putCalls).toHaveLength(0)
    await resumed.emitEvent({ type: "session.moved", data: { sessionID: "ses_move", location: { directory: a.workspaceDir } } })
    expect(durableEntries.ses_move).toEqual([])
    await finish()
  })

  test("unconfirmed sessions cannot inject or mutate and identity lookup is retried", async () => {
    const h = createMockContext({ ...fixture(), sessionParents: { ses_child: "ses_main" } })
    const get = h.ctx.session.get
    let offline = true
    Object.assign(h.ctx.session, { get: (input: Parameters<typeof get>[0]) => {
      if (offline) throw new Error("temporary failure")
      return get(input)
    } })
    const close = await setupMnemfold(h.ctx, { logger: { warn() {}, error() {} } })
    await h.triggerPrompt("ses_child")
    await h.triggerPrompt("ses_main")
    expect(h.putCalls).toHaveLength(0)
    const write = h.tools.get("memory_write")!
    const payload = { scope: "global", file: "note.md", content: "ok" }
    expect(await h.triggerContext("ses_child", ["memory_write", "memory_edit", "memory_delete"])).toEqual({})
    await expect(write.execute(payload, {} as any)).rejects.toThrow(/会话/)
    await expect(write.execute(payload, { sessionID: "ses_main" } as any)).rejects.toThrow(/会话/)
    offline = false
    await expect(write.execute(payload, { sessionID: "ses_child" } as any)).rejects.toThrow(/子代理/)
    await h.triggerPrompt("ses_main")
    expect(h.putCalls).toHaveLength(1)
    await close()
  })

  test("deletion invalidates an injection waiting for the server", async () => {
    const h = createMockContext(fixture())
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    Object.assign(h.ctx.session.instructions.entry, { list: async () => {
      started.resolve()
      await resume.promise
      return []
    } })
    const close = await setupMnemfold(h.ctx)
    const pending = h.triggerPrompt("ses_deleted")
    await started.promise
    await h.emitEvent({ type: "session.deleted", data: { sessionID: "ses_deleted" } })
    resume.resolve()
    await pending
    expect(h.putCalls).toHaveLength(0)
    await close()
  })

  test("tools paginate Unicode, bound search output and report stale topics without deleting", async () => {
    const h = createMockContext(fixture())
    const close = await setupMnemfold(h.ctx)
    const context = { sessionID: "ses_tools" } as any
    const run = (name: string, input: Record<string, unknown>) => h.tools.get(name)!.execute(input, context)
    const note = { scope: "project", file: "note.md" }
    const content = "a😀中" + "term界".repeat(9000)
    await run("memory_write", { ...note, content })
    const page = await run("memory_read", { ...note, limit: 2 })
    expect(page.content).toContain("a😀\n")
    expect(page.metadata?.next_offset).toBe(2)
    const next = await run("memory_read", { ...note, offset: 2 })
    expect(next.content).toContain("中term")
    expect(Buffer.byteLength(String(next.content))).toBeLessThanOrEqual(32 * 1024)
    await expect(run("memory_read", { ...note, offset: -1 })).rejects.toThrow(/offset/)
    for (let i = 0; i < 20; i++) {
      await run("memory_write", { ...note, file: `t${i}.md`, content: "term" + "中".repeat(1000) })
    }
    const search = await run("memory_search", { query: "term", max_results: 50 })
    expect(Buffer.byteLength(String(search.content))).toBeLessThanOrEqual(16 * 1024)
    expect(Number(search.metadata?.returned)).toBeLessThan(21)
    await run("memory_write", { ...note, file: "MEMORY.md", content: "[note](./note.md) [gone](./gone.md)" })
    await run("memory_write", { ...note, file: "old.md", content: "---\nexpires: 2000-01-01\n---\nhello" })
    const status = await run("memory_status", {})
    expect(status.content).toContain("失效链接 1（gone.md）")
    expect(status.content).toContain("到期待核实 1（old.md")
    expect((await run("memory_read", { ...note, file: "old.md" })).content).toContain("hello")
    await close()
  })
})
