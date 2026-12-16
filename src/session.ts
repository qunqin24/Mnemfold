import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { SetupLogger } from "./index.js"
import { safeRealpath } from "./paths.js"
import { buildMemoryInstruction } from "./prompt.js"
import type { MemoryStore } from "./store.js"

export const MEMORY_INSTRUCTION_KEY = "mnemfold-memory"
type SessionRole = "primary" | "subagent" | "unknown"

interface SessionState {
  role: SessionRole
  hash?: string
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

// Serialize writes across locations sharing this module. A new state object
// invalidates pending work when a session moves, is deleted or is unloaded.
const queues = new Map<string, Promise<void>>()

function enqueue(id: string, task: () => Promise<void>): Promise<void> {
  const next = (queues.get(id) ?? Promise.resolve()).then(task, task)
  queues.set(id, next)
  return next.finally(() => {
    if (queues.get(id) === next) queues.delete(id)
  })
}

export function createSessionManager(
  ctx: Plugin.Context, store: MemoryStore, logger: SetupLogger,
  maxTotalLines: number, maxTotalBytes: number,
) {
  const states = new Map<string, SessionState>()
  const directory = safeRealpath(ctx.location.directory)
  const { projectKey, rootDir } = store.locations
  const config = digest(JSON.stringify([rootDir, maxTotalLines, maxTotalBytes])).slice(0, 16)
  const marker = `<!-- mnemfold:v1 project=${projectKey} config=${config} -->\n`
  const key = MEMORY_INSTRUCTION_KEY
  let closed = false

  function stateFor(id: string) {
    let state = states.get(id)
    if (!state) {
      state = { role: "unknown" }
      if (!closed) states.set(id, state)
    }
    return state
  }

  async function primary(id: string, state = stateFor(id)): Promise<boolean> {
    if (!id || closed || states.get(id) !== state) return false
    if (state.role === "unknown") {
      try {
        const info = await ctx.session.get({ sessionID: id })
        if (states.get(id) !== state || info?.id !== id ||
            safeRealpath(info.location.directory) !== directory) return false
        state.role = info.parentID ? "subagent" : "primary"
      } catch {
        // Leave identity unresolved so the next hook can retry.
        logger.warn(`无法确认会话 ${id} 的身份，本次跳过注入并禁止写入。`)
        return false
      }
    }
    return state.role === "primary"
  }

  async function persisted(sessionID: string) {
    const entries = await ctx.session.instructions.entry.list({ sessionID })
    return entries.find(entry => entry.key === key)?.value
  }

  function inject(sessionID: string, force = false): Promise<void> {
    const state = stateFor(sessionID)
    if (closed || (!force && state.hash)) return Promise.resolve()
    return enqueue(sessionID, async () => {
      if (!force && state.hash) return
      if (!await primary(sessionID, state)) return
      let foreign = false
      try {
        if (!force) {
          const value = await persisted(sessionID).catch(() => undefined)
          if (typeof value === "string" && value.startsWith(marker)) {
            state.hash = digest(value)
            return
          }
          foreign = value !== undefined
        }
        let value = marker + await buildMemoryInstruction(store, { maxTotalLines, maxTotalBytes })
        if (Buffer.byteLength(JSON.stringify(value)) >= 256 * 1024) {
          logger.warn("记忆指令序列化后过大，已收紧索引预算。")
          value = marker + await buildMemoryInstruction(store, {
            maxTotalLines: Math.min(maxTotalLines, 100),
            maxTotalBytes: Math.min(maxTotalBytes, 8192),
          })
        }
        const hash = digest(value)
        if (states.get(sessionID) !== state || state.hash === hash) return
        await ctx.session.instructions.entry.put({ sessionID, key, value })
        state.hash = hash
      } catch {
        if (foreign && states.get(sessionID) === state) {
          // Avoid retaining another project's data if the new index is unreadable.
          try {
            await ctx.session.instructions.entry.remove({ sessionID, key })
          } catch {
            logger.warn(`无法清理会话 ${sessionID} 中不匹配的记忆快照。`)
          }
        }
        logger.error(`会话 ${sessionID} 的记忆注入失败，将在后续请求重试。`)
        state.hash = undefined
      }
    })
  }

  function moved(sessionID: string, incoming: boolean) {
    const previous = states.get(sessionID)
    states.delete(sessionID)
    if (incoming) return inject(sessionID, true)
    if (!previous || previous.role !== "primary") return
    // The destination may not be loaded yet. Retire only our own snapshot.
    return enqueue(sessionID, async () => {
      try {
        const value = await persisted(sessionID)
        if (!closed && !states.has(sessionID) && typeof value === "string" && value.startsWith(marker)) {
          await ctx.session.instructions.entry.remove({ sessionID, key })
        }
      } catch {
        logger.warn(`会话 ${sessionID} 移出时无法清理旧快照，目标项目将在首次提示时校验。`)
      }
    })
  }

  return {
    primary, inject, moved,
    created(id: string, child: boolean) {
      states.set(id, { role: child ? "subagent" : "primary" })
      if (!child) return inject(id)
    },
    tracked: (id: string) => states.has(id),
    deleted: (id: string) => states.delete(id),
    close() {
      closed = true
      states.clear()
    },
  }
}
