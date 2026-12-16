import { createHash, randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

const pending = new Map<string, Promise<void>>()

async function release(dir: string, owner: string) {
  // Never recursively remove a lock. A new owner may already be waiting.
  await fs.unlink(path.join(dir, owner)).catch(() => {})
  await fs.rmdir(dir).catch(() => {})
}

async function checkOwner(lock: string) {
  try {
    if (!(await fs.lstat(lock)).isDirectory()) throw new Error("记忆文件锁路径异常。")
    const [owner] = await fs.readdir(lock)
    if (!owner) {
      await fs.rmdir(lock).catch(() => {})
      return
    }
    const pid = /^(\d+)-[0-9a-f-]{36}$/.exec(owner)?.[1]
    if (!pid || Number(pid) === process.pid) return
    try {
      process.kill(Number(pid), 0)
    } catch (error: any) {
      // Only recover locks from demonstrably dead local processes.
      if (error.code === "ESRCH") await release(lock, owner)
    }
  } catch (error: any) {
    if (error.code !== "ENOENT") throw error
  }
}

async function exclusive<T>(lock: string, operation: () => Promise<T>): Promise<T> {
  const owner = `${process.pid}-${randomUUID()}`
  const staging = `${lock}.${owner}`
  await fs.mkdir(staging, { mode: 0o700 })
  let acquired = false
  try {
    // Publishing a non-empty directory atomically avoids a gap between
    // creating the lock and recording which process can release it.
    await fs.writeFile(path.join(staging, owner), "", { mode: 0o600, flag: "wx" })
    const deadline = performance.now() + 5000
    while (!acquired) {
      try {
        await fs.rename(staging, lock)
        acquired = true
      } catch (error: any) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(error.code)) throw error
        if (performance.now() >= deadline) throw new Error("等待记忆文件锁超时，请稍后重试。")
        await checkOwner(lock)
        await delay(10 + Math.random() * 20)
      }
    }
    return await operation()
  } finally {
    await release(acquired ? lock : staging, owner)
  }
}

export async function withFileLock<T>(file: string, createDir: boolean, operation: () => Promise<T>): Promise<T> {
  const name = path.basename(file).normalize("NFC").toLowerCase()
  const key = createHash("sha256").update(name).digest("hex").slice(0, 32)
  const lock = path.join(path.dirname(file), `.mnemfold-${key}.lock`)
  const previous = pending.get(lock) ?? Promise.resolve()
  const result = previous.then(async () => {
    if (createDir) await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    return exclusive(lock, operation)
  })
  const tail = result.then(() => {}, () => {})
  pending.set(lock, tail)
  try {
    return await result
  } catch (error: any) {
    if (error?.code === "ENOENT") throw new Error(`未找到记忆文件 ${path.basename(file)}。`)
    throw error
  } finally {
    if (pending.get(lock) === tail) pending.delete(lock)
  }
}
