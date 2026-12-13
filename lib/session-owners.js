/**
 * DSH 会话 → 账号 归属映射（20261213 新增）
 *
 * 为什么需要独立文件：
 *   - `server-auth/sessions.json` 是 **登录票据**（cookie sessionId → username），
 *     与 DSH 的**对话会话**（agent sessionId）是两套 ID，不能直接复用。
 *   - 宿主 `agents.create()` 的 meta 不保证跨进程持久化，重启后丢失。
 *
 * 因此由 dsh-postapi-bridge 在**创建会话时写入**本映射，
 * global-prompt 在**注入提示词时读取**，两侧通过本文件解耦。
 *
 * 文件位置：`$DSH_HOME/server-auth/session-owners.json`
 * 结构：   { "<dshSessionId>": { "username": "...", "at": "<ISO>" } }
 *
 * ⚠️ 无归属的会话（Web UI 直接创建）不在表中，视为匿名，只用共享基线提示词。
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const MAX_ENTRIES = 5000

export function ownersPath(dshHome) {
  return join(dshHome, 'server-auth', 'session-owners.json')
}

async function readAll(path) {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (e) {
    if (e?.code === 'ENOENT') return {}
    // 文件损坏不能让提示词注入整体失败，降级为「无归属」
    return {}
  }
}

async function writeAll(path, map) {
  // 超限时按时间淘汰最老的条目，防止无限增长
  const keys = Object.keys(map)
  if (keys.length > MAX_ENTRIES) {
    const sorted = keys
      .map((k) => [k, map[k]?.at ? Date.parse(map[k].at) : 0])
      .sort((a, b) => a[1] - b[1])
    for (const [k] of sorted.slice(0, keys.length - MAX_ENTRIES)) delete map[k]
  }
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, JSON.stringify(map, null, 2), 'utf8')
  await rename(tmp, path)
}

/** 记录某 DSH 会话属于哪个账号。 */
export async function setOwner(dshHome, sessionId, username) {
  if (!sessionId || !username) return false
  const path = ownersPath(dshHome)
  const map = await readAll(path)
  map[String(sessionId)] = { username: String(username), at: new Date().toISOString() }
  await writeAll(path, map)
  return true
}

/** 查某 DSH 会话的归属账号；查不到返回 null。 */
export async function getOwner(dshHome, sessionId) {
  if (!sessionId) return null
  const map = await readAll(ownersPath(dshHome))
  const row = map[String(sessionId)]
  return row && typeof row.username === 'string' ? row.username : null
}

/** 删除归属记录（会话删除时可选调用）。 */
export async function clearOwner(dshHome, sessionId) {
  const path = ownersPath(dshHome)
  const map = await readAll(path)
  if (!(String(sessionId) in map)) return false
  delete map[String(sessionId)]
  await writeAll(path, map)
  return true
}

/** 列出所有已知账号（供 UI 展示）。 */
export async function listOwners(dshHome) {
  const map = await readAll(ownersPath(dshHome))
  return [...new Set(Object.values(map).map((r) => r?.username).filter(Boolean))].sort()
}
