/**
 * 用户级全局提示词（20261213 新增）
 *
 * 背景：DSH 的 systemPrompt 支持按会话作用域注册 section（`agent.ctx.inject`）。
 * 利用这一点把提示词拆成两层，组装后一起注入：
 *
 *   order 700  _global.md        所有用户共享的基线（工具用法/行为准则）
 *   order 701  <username>.md     该账号的个人习惯与偏好
 *
 * 与宿主 AGENTS.md 的关系：
 *   `$DSH_HOME/AGENTS.md` 由 dsh-agent-instructions 按 **cwd 项目根** 加载，
 *   是「项目级」维度。本模块是「**用户级**」维度，两者正交、同时生效。
 *
 * ⚠️ 文件变更后实时生效：section 的 text 传的是函数，每次组装都会重读磁盘。
 *    因此改完提示词无需重启、无需重开会话。
 */
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

/** 共享基线文件名（下划线开头，不会与用户名冲突）。 */
export const GLOBAL_PROMPT_FILE = '_global.md'

/** 用户名文件名的白名单：只允许字母数字下划线连字符点，防路径穿越。 */
const USERNAME_RE = /^[A-Za-z0-9_.-]{1,64}$/

/** 单个提示词文件上限，防止误粘贴超大内容撑爆 system prompt。 */
const MAX_PROMPT_BYTES = 64 * 1024

/**
 * 解析提示词目录。
 * 独立于 AGENTS.md，避免与 dsh-agent-instructions 抢同一个文件。
 */
export function promptsDir(dshHome) {
  return join(dshHome, 'global-prompt', 'users')
}

/**
 * 校验用户名是否可以安全用作文件名。
 * 拒绝 `..`、`/`、空串等。
 */
export function isSafeUsername(name) {
  return typeof name === 'string' && USERNAME_RE.test(name) && name !== '.' && name !== '..'
}

/**
 * 原子写入（tmp + rename），避免读到半截内容。
 */
async function atomicWrite(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, text, 'utf8')
  await rename(tmp, path)
}

/**
 * 读一个提示词文件。不存在或超限返回 ''。
 *
 * @param {string} dir  promptsDir() 的结果
 * @param {string} name 文件名（含扩展名）
 */
export async function readPromptFile(dir, name) {
  const path = join(dir, name)
  try {
    const text = await readFile(path, 'utf8')
    return text.length > MAX_PROMPT_BYTES ? text.slice(0, MAX_PROMPT_BYTES) : text
  } catch (e) {
    if (e?.code === 'ENOENT') return ''
    throw e
  }
}

/** 写共享基线。空内容会删除文件（返回 true 表示已删）。 */
export async function writeGlobalPrompt(dir, text) {
  const path = join(dir, GLOBAL_PROMPT_FILE)
  // 20261213：空内容改为删除文件，避免目录里堆一堆空 .md（原实现写空串留着）
  if (text.trim() === '') {
    try {
      await unlink(path)
    } catch (e) { if (e?.code !== 'ENOENT') throw e }
    return { ok: true, empty: true }
  }
  await atomicWrite(path, text)
  return { ok: true, empty: false }
}

/** 写某用户的提示词。用户名不合法直接拒绝。 */
export async function writeUserPrompt(dir, username, text) {
  if (!isSafeUsername(username)) {
    return { ok: false, error: 'invalid username' }
  }
  const path = join(dir, `${username}.md`)
  if (text.trim() === '') {
    try {
      await unlink(path)
    } catch (e) { if (e?.code !== 'ENOENT') throw e }
    return { ok: true, empty: true }
  }
  await atomicWrite(path, text)
  return { ok: true, empty: false }
}

/**
 * 列出所有已配置提示词的用户。
 * 首次调用会自动建目录并写入空模板，方便用户直接编辑。
 */
export async function listUsers(dir, knownUsernames = []) {
  await mkdir(dir, { recursive: true })
  let names = []
  try {
    names = (await readdir(dir))
      .filter((f) => f.endsWith('.md') && f !== GLOBAL_PROMPT_FILE)
      .map((f) => f.slice(0, -3))
      .filter(isSafeUsername)
  } catch { /* 目录刚建好可能为空 */ }
  // 把账号体系里有、但还没建文件的用户也带上（前端可提示「尚未配置」）
  const set = new Set(names)
  for (const u of knownUsernames) if (isSafeUsername(u)) set.add(u)
  return [...set].sort()
}

/**
 * ⭐ 核心：组装某会话最终生效的提示词。
 *
 * 层级（后者追加在前者之后）：
 *   1. 共享基线 _global.md
 *   2. 该用户 <username>.md
 *
 * @param {string} dir
 * @param {string|null} username 会话归属账号；null 表示匿名/未登录
 * @returns {Promise<{ text: string, layers: string[] }>}
 */
export async function composePrompt(dir, username) {
  const parts = []
  const layers = []

  const base = await readPromptFile(dir, GLOBAL_PROMPT_FILE)
  if (base.trim() !== '') {
    parts.push(base.trim())
    layers.push('global')
  }

  if (username && isSafeUsername(username)) {
    const own = await readPromptFile(dir, `${username}.md`)
    if (own.trim() !== '') {
      parts.push(own.trim())
      layers.push('user:' + username)
    }
  }

  return { text: parts.join('\n\n'), layers }
}
