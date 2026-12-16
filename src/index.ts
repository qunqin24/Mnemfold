import { Plugin } from "@opencode/plugin"
import { resolveMemoryLocations, safeRealpath } from "./paths.js"
import { createSessionManager } from "./session.js"
import { MAX_INDEX_BYTES, MAX_INDEX_LINES, MemoryStore } from "./store.js"
import { WRITE_TOOL_NAMES, registerMemoryTools } from "./tools.js"

export const PLUGIN_ID = "mnemfold"
export { MEMORY_INSTRUCTION_KEY } from "./session.js"

const SAFE_MAX_INDEX_BYTES = 128 * 1024
const KNOWN_OPTION_KEYS = new Set(["memoryDir", "maxIndexLines", "maxIndexBytes"])
const INITIAL_RECONNECT_DELAY_MS = 500
const MAX_RECONNECT_DELAY_MS = 15_000

export interface MnemfoldPluginOptions {
  readonly memoryDir?: string
  readonly maxIndexLines?: number
  readonly maxIndexBytes?: number
}

export interface SetupLogger {
  readonly warn: (message: string, detail?: unknown) => void
  readonly error: (message: string, detail?: unknown) => void
}

const defaultLogger: SetupLogger = {
  warn: (message, detail) => {
    if (detail !== undefined) console.warn(`[${PLUGIN_ID}] ${message}`, detail)
    else console.warn(`[${PLUGIN_ID}] ${message}`)
  },
  error: (message, detail) => {
    if (detail !== undefined) console.error(`[${PLUGIN_ID}] ${message}`, detail)
    else console.error(`[${PLUGIN_ID}] ${message}`)
  },
}

export function parsePluginOptions(
  raw: Readonly<Record<string, unknown>> | undefined,
  logger: SetupLogger = defaultLogger,
): MnemfoldPluginOptions {
  if (!raw || typeof raw !== "object") return {}

  for (const key of Object.keys(raw)) {
    if (!KNOWN_OPTION_KEYS.has(key)) {
      logger.warn(`忽略未知配置项 "${key}"（支持的配置项：memoryDir, maxIndexLines, maxIndexBytes）。`)
    }
  }

  let memoryDir: string | undefined
  if (raw.memoryDir !== undefined) {
    if (typeof raw.memoryDir === "string" && raw.memoryDir.trim().length > 0) {
      memoryDir = raw.memoryDir.trim()
    } else {
      logger.warn("配置项 memoryDir 必须是非空字符串，已回退为默认值。")
    }
  }

  let maxIndexLines: number | undefined
  if (raw.maxIndexLines !== undefined) {
    if (typeof raw.maxIndexLines === "number" && Number.isInteger(raw.maxIndexLines) && raw.maxIndexLines >= 1) {
      maxIndexLines = raw.maxIndexLines
    } else {
      logger.warn("配置项 maxIndexLines 必须是大于等于 1 的整数，已回退为默认值。")
    }
  }

  let maxIndexBytes: number | undefined
  if (raw.maxIndexBytes !== undefined) {
    if (typeof raw.maxIndexBytes === "number" && Number.isInteger(raw.maxIndexBytes) && raw.maxIndexBytes >= 256) {
      if (raw.maxIndexBytes > SAFE_MAX_INDEX_BYTES) {
        logger.warn(`配置项 maxIndexBytes 超过安全上限 ${SAFE_MAX_INDEX_BYTES} 字节，已自动钳制。`)
        maxIndexBytes = SAFE_MAX_INDEX_BYTES
      } else {
        maxIndexBytes = raw.maxIndexBytes
      }
    } else {
      logger.warn("配置项 maxIndexBytes 必须是大于等于 256 的整数，已回退为默认值。")
    }
  }

  return { memoryDir, maxIndexLines, maxIndexBytes }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

export interface SetupInternalOptions {
  readonly logger?: SetupLogger
  readonly reconnectDelayMs?: number
}

export async function setupMnemfold(
  ctx: Plugin.Context,
  internalOptions?: SetupInternalOptions,
): Promise<Plugin.Cleanup> {
  const logger = internalOptions?.logger ?? defaultLogger
  const baseReconnectDelayMs = internalOptions?.reconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS
  const options = parsePluginOptions(ctx.options, logger)
  const maxIndexLines = options.maxIndexLines ?? MAX_INDEX_LINES
  const maxIndexBytes = options.maxIndexBytes ?? MAX_INDEX_BYTES

  const pluginRealDir = safeRealpath(ctx.location.directory)
  // For non-Git directories OpenCode sets project.id = "global"; use directory itself so non-Git dirs never collide.
  const canonicalHint = ctx.location.project.id === "global"
    ? undefined
    : ctx.location.project.canonical

  const locations = resolveMemoryLocations({
    directory: ctx.location.directory,
    canonicalProjectRoot: canonicalHint,
    rootDir: options.memoryDir,
  })
  const store = new MemoryStore(locations)

  const sessions = createSessionManager(ctx, store, logger, maxIndexLines, maxIndexBytes)

  const isSameLocation = (eventDirectory: string | undefined): boolean => {
    if (!eventDirectory) return false
    return safeRealpath(eventDirectory) === pluginRealDir
  }

  const toolRegistration = await ctx.tool.transform((editor) => {
    registerMemoryTools(editor, store, {
      maxIndexLines,
      maxIndexBytes,
      isWriteAllowed: sessions.primary,
    })
  })

  // Ensures resumed/existing primary sessions receive MEMORY.md if not already persisted,
  // while subsequent turns remain a cache-preserving O(1) no-op.
  const promptHookRegistration = await ctx.session.hook("prompt", async (input) => {
    await sessions.inject(input.sessionID, false)
  })

  // Strip mutating memory tools from subagent sessions so subagents cannot pollute long-term memory.
  const contextHookRegistration = await ctx.session.hook("context", async (input) => {
    if (!await sessions.primary(input.sessionID)) {
      for (const toolName of WRITE_TOOL_NAMES) {
        delete input.tools[toolName]
      }
    }
  })

  // Synchronous refresh right before compaction finishes so the first post-compaction step
  // immediately sees any newly written MEMORY.md without an async event race.
  const compactionHookRegistration = await ctx.session.hook("compaction", async (input) => {
    await sessions.inject(input.sessionID, true)
  })

  const abortController = new AbortController()
  const eventLoop = (async () => {
    let reconnectDelayMs = baseReconnectDelayMs

    while (!abortController.signal.aborted) {
      try {
        const stream = ctx.event.subscribe({
          types: [
            "session.created",
            "session.compaction.ended",
            "session.moved",
            "session.deleted",
          ],
          signal: abortController.signal,
        })

        for await (const event of stream) {
          if (abortController.signal.aborted) break
          reconnectDelayMs = baseReconnectDelayMs

          switch (event.type) {
            case "session.created": {
              const eventDir = event.data.location?.directory ?? event.location?.directory
              if (!isSameLocation(eventDir)) break

              void sessions.created(event.data.sessionID, !!event.data.parentID)
              break
            }
            case "session.compaction.ended": {
              const sessionID = event.data.sessionID
              const eventDir = event.location?.directory
              const owned = eventDir
                ? isSameLocation(eventDir)
                : sessions.tracked(sessionID)
              if (!owned) break

              // Hash-deduped backup refresh in case compaction bypassed the compaction hook
              void sessions.inject(sessionID, true)
              break
            }
            case "session.moved": {
              const sessionID = event.data.sessionID
              const targetDir = event.data.location?.directory
              void sessions.moved(sessionID, isSameLocation(targetDir))
              break
            }
            case "session.deleted": {
              sessions.deleted(event.data.sessionID)
              break
            }
            default:
              break
          }
        }

        // Stream ended cleanly without abort — wait briefly before reconnecting
        if (!abortController.signal.aborted) {
          await sleepAbortable(reconnectDelayMs, abortController.signal)
          reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS)
        }
      } catch (error) {
        if (abortController.signal.aborted) break
        logger.error("事件订阅流异常中断，准备自动重连：", error)
        await sleepAbortable(reconnectDelayMs, abortController.signal)
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS)
      }
    }
  })()

  return async () => {
    sessions.close()
    abortController.abort()
    await Promise.allSettled([
      eventLoop,
      toolRegistration.dispose(),
      promptHookRegistration.dispose(),
      contextHookRegistration.dispose(),
      compactionHookRegistration.dispose(),
    ])
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  setup: setupMnemfold,
})

export * from "./paths.js"
export * from "./prompt.js"
export * from "./store.js"
export * from "./tools.js"
