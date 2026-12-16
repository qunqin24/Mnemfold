import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readlinkSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export type MemoryScope = "global" | "project"

export const INDEX_FILENAME = "MEMORY.md"
export const MEMORY_ROOT_ENV = "MNEMFOLD_DIR"
export const MAX_FILENAME_LENGTH = 120

const GIT_TIMEOUT_MS = 2000

export interface ResolveRootOptions {
  readonly rootDir?: string
  readonly baseDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
}

export interface MemoryLocations {
  readonly rootDir: string
  readonly globalDir: string
  readonly projectDir: string
  readonly projectKey: string
  readonly canonicalProjectRoot: string
}

function expandHome(inputPath: string, homeDir: string): string {
  if (inputPath === "~") return homeDir
  if (inputPath.startsWith("~/") || inputPath.startsWith(`~${path.sep}`)) {
    return path.join(homeDir, inputPath.slice(2))
  }
  return inputPath
}

export function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return path.resolve(targetPath)
  }
}

/**
 * Resolves the real path of a target even if its leaf (or multiple trailing
 * segments) does not exist yet, so symlinked intermediate directories are still expanded.
 */
function resolveRealpathWithMissingLeaf(targetPath: string, depth = 0): string {
  if (depth > 32) {
    throw new Error("检测到过深或循环符号链接。")
  }

  const resolved = path.resolve(targetPath)
  try {
    return realpathSync(resolved)
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      throw error
    }
  }

  // If `resolved` itself is a dangling symlink, expand its link target and continue resolving.
  try {
    if (lstatSync(resolved).isSymbolicLink()) {
      const linkTarget = readlinkSync(resolved)
      const parentReal = resolveRealpathWithMissingLeaf(path.dirname(resolved), depth + 1)
      const nextTarget = path.resolve(parentReal, linkTarget)
      return resolveRealpathWithMissingLeaf(nextTarget, depth + 1)
    }
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      throw error
    }
  }

  const parent = path.dirname(resolved)
  if (parent === resolved) {
    return resolved
  }
  return path.join(resolveRealpathWithMissingLeaf(parent, depth + 1), path.basename(resolved))
}

export function resolveMemoryRoot(options?: ResolveRootOptions): string {
  const homeDir = options?.homeDir ?? os.homedir()
  const env = options?.env ?? process.env
  const configured = options?.rootDir?.trim() || env[MEMORY_ROOT_ENV]?.trim()

  if (configured) {
    const expanded = expandHome(configured, homeDir)
    if (path.isAbsolute(expanded)) {
      return path.resolve(expanded)
    }
    const base = options?.baseDir ? path.resolve(options.baseDir) : homeDir
    return path.resolve(base, expanded)
  }

  return path.join(homeDir, ".config", "opencode", "memory")
}

/**
 * Resolves the canonical root of a project so subdirectories and linked
 * `git worktree` checkouts all map to the same project memory directory.
 */
export function resolveCanonicalProjectRoot(directory: string, canonicalHint?: string): string {
  if (canonicalHint && canonicalHint.trim().length > 0) {
    const trimmed = canonicalHint.trim()
    // Ignore degenerate global/filesystem root hints so non-Git folders stay isolated by directory.
    if (trimmed !== "/" && trimmed !== path.parse(trimmed).root) {
      return safeRealpath(trimmed)
    }
  }

  const resolvedDir = safeRealpath(directory)

  try {
    const rawCommonDir = execFileSync(
      "git",
      ["rev-parse", "--git-common-dir"],
      {
        cwd: resolvedDir,
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim()

    if (rawCommonDir.length > 0) {
      const commonDir = path.isAbsolute(rawCommonDir)
        ? safeRealpath(rawCommonDir)
        : safeRealpath(path.resolve(resolvedDir, rawCommonDir))

      // Standard repo & linked worktree: commonDir ends with `/.git`
      if (path.basename(commonDir) === ".git") {
        return safeRealpath(path.dirname(commonDir))
      }

      // Bare repository fallback
      return commonDir
    }
  } catch {
    // Not a Git repository, git unavailable, or timed out — fall back to normalized directory
  }

  return resolvedDir
}

/**
 * Produces a readable and collision-resistant project key: `<slug>-<8-char-sha256>`.
 */
export function deriveProjectKey(canonicalProjectRoot: string): string {
  const normalized = path.resolve(canonicalProjectRoot)
  const baseName = path.basename(normalized)
  const slug = baseName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "project"

  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 8)
  return `${slug}-${hash}`
}

export function resolveMemoryLocations(input: {
  readonly directory: string
  readonly canonicalProjectRoot?: string
  readonly rootDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
}): MemoryLocations {
  const rootDir = resolveMemoryRoot({
    rootDir: input.rootDir,
    baseDir: input.directory,
    env: input.env,
    homeDir: input.homeDir,
  })
  const canonicalProjectRoot = resolveCanonicalProjectRoot(
    input.directory,
    input.canonicalProjectRoot,
  )
  const projectKey = deriveProjectKey(canonicalProjectRoot)

  return {
    rootDir,
    globalDir: path.join(rootDir, "global"),
    projectDir: path.join(rootDir, "projects", projectKey),
    projectKey,
    canonicalProjectRoot,
  }
}

/**
 * Normalizes and strictly validates a memory filename inside a single scope directory.
 * Only flat non-hidden `.md` files (with optional leading `./`) are allowed.
 */
export function normalizeMemoryFileName(rawFile: string): string {
  if (typeof rawFile !== "string") {
    throw new Error("文件名必须是字符串。")
  }

  let file = rawFile.trim()
  if (file.length === 0) {
    throw new Error("文件名不能为空。")
  }

  if (/[\x00-\x1f\x7f`]/.test(file)) {
    throw new Error(`文件名包含非法控制字符、换行或反引号："${rawFile}"。`)
  }

  // Allow forgiving leading `./` from markdown links like `./auth-gotcha.md`
  while (file.startsWith("./")) {
    file = file.slice(2)
  }

  if (file.length === 0) {
    throw new Error("文件名不能为空。")
  }

  if (file.length > MAX_FILENAME_LENGTH) {
    throw new Error(`文件名过长（最多 ${MAX_FILENAME_LENGTH} 个字符）："${rawFile}"。`)
  }

  if (path.isAbsolute(file) || file.startsWith("~")) {
    throw new Error(`不允许使用绝对路径或主目录路径："${rawFile}"，请只传记忆文件名（如 "MEMORY.md" 或 "auth-gotcha.md"）。`)
  }

  if (file.includes("/") || file.includes("\\")) {
    throw new Error(`记忆文件请直接放在当前记忆目录下，不支持子目录或路径分隔符："${rawFile}"。`)
  }

  if (file === "." || file === ".." || file.includes("..")) {
    throw new Error(`文件名包含非法路径片段："${rawFile}"。`)
  }

  if (file.startsWith(".")) {
    throw new Error(`不允许以点号开头的隐藏文件名或空主文件名："${rawFile}"。`)
  }

  if (!file.toLowerCase().endsWith(".md")) {
    throw new Error(`只允许操作 Markdown (.md) 记忆文件："${rawFile}"。`)
  }

  if (file.length <= 3) {
    throw new Error(`记忆文件名缺少有效主文件名："${rawFile}"。`)
  }

  if (file.toLowerCase() === "memory.md") {
    return INDEX_FILENAME
  }

  return file
}

/**
 * Resolves a validated absolute path guaranteed to stay strictly within `scopeDir`,
 * including full multi-hop and dangling symlink escape checks.
 */
export function resolveMemoryFilePath(scopeDir: string, rawFile: string): {
  readonly file: string
  readonly absolutePath: string
} {
  const file = normalizeMemoryFileName(rawFile)
  const resolvedScopeDir = path.resolve(scopeDir)
  const absolutePath = path.resolve(resolvedScopeDir, file)
  const relative = path.relative(resolvedScopeDir, absolutePath)

  if (relative.startsWith("..") || path.isAbsolute(relative) || relative !== file) {
    throw new Error(`路径越界：无法访问记忆目录之外的文件 "${rawFile}"。`)
  }

  const realScopeDir = resolveRealpathWithMissingLeaf(resolvedScopeDir)
  const realTarget = resolveRealpathWithMissingLeaf(absolutePath)
  const realRelative = path.relative(realScopeDir, realTarget)

  if (realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new Error(`检测到符号链接越界：拒绝访问 "${rawFile}"。`)
  }

  return { file, absolutePath }
}
