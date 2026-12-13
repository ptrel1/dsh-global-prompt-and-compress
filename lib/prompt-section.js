/**
 * 会话级用户提示词注入（20261213 新增）
 *
 * DSH 的 systemPrompt 支持「按会话作用域注册 section」：
 * 每个 agent 有自己的 ctx，在其中 `ctx.inject(['systemPrompt'], scope => ...)`
 * 注册的 section 只对该 agent 生效，互不干扰、可并行。
 *
 * 本模块把提示词拆成两个 order 相邻的 section：
 *
 *   order USER_PROMPT_ORDER - 1   共享基线 _global.md
 *   order USER_PROMPT_ORDER       该账号 <username>.md
 *
 * 为什么合并成一个 section 而不是两个：
 *   - 两段之间不能插入官方内容（如工具说明），否则读起来断裂；
 *   - 单 section 也少一次框架调度开销。
 *   故内部按层拼好，对外仍是一个 section。
 *
 * ⚠️ text 传函数 ⇒ 每次模型调用都重新读盘 ⇒ 改提示词**立即生效**，
 *    无需重启、无需重开会话。这是刻意设计（见 commit message）。
 */
import { GLOBAL_PROMPT_FILE } from './user-prompts.js'

/**
 * 插入位置：紧跟在官方身份/人设之后（DEPLOYMENT_PERSONA_PREFIX = 0），
 * 早于所有工具说明（TOOL_BASH = 1000）。
 * 用 1 而非 0，确保不会替换掉 persona-prefix 那个具名槽位。
 */
export const USER_PROMPT_ORDER = 1

/**
 * 为一组 agent 安装提示词注入。
 *
 * @param {object} options
 * @param {object} options.ctx       插件 ctx
 * @param {() => string|null} options.resolveUsername  由 sessionId 解析账号
 * @param {(sessionId?: string) => string} options.loadPromptText  读取提示词；传 sessionId 时按会话取
 * @param {() => boolean} options.isEnabled            总开关
 * @returns {() => void} dispose
 */
export function installUserPromptSection({ ctx, resolveUsername, loadPromptText, isEnabled }) {
  const fibers = new Map()
  const disposals = new Set()
  const agentsService = () => (ctx.get ? ctx.get('agents') : undefined)

  /** 给单个 agent 注册 section。 */
  const installPrompt = (agent) => {
    if (!agent || fibers.has(agent)) return
    // ⚠️ 20261213 修复「所有会话不可用」：
    //   setup 阶段（agents.create/resume 的 preset setup 回调）agent 尚未完成初始化，
    //   agent.ctx 可能还是 undefined。此处直接 .inject() 会抛
    //   TypeError: Cannot read properties of undefined (reading 'inject')，
    //   并沿 setup → create/resume 冒泡，导致**整个会话创建失败**。
    //   宿主没有吞掉该异常的路径，所以必须在这里兜住：
    //   拿不到 ctx 就跳过，交给 scanExisting() 的 5s 轮询在 agent 就绪后补挂。
    const agentCtx = agent.ctx
    if (agentCtx === undefined || typeof agentCtx.inject !== 'function') return
    const fiber = agentCtx.inject(['systemPrompt'], (scope) => {
      scope.systemPrompt.section({
        name: 'context:user-global-prompt',
        order: USER_PROMPT_ORDER,
        text: (context) => {
          try {
            if (isEnabled && !isEnabled()) return ''
            // 优先按会话取（多账号互不干扰），拿不到会话则退回全局值
            const sid = context?.sessionId ?? context?.session?.id ?? null
            const scoped = sid !== null && typeof loadPromptText === 'function'
              ? loadPromptText(sid)
              : undefined
            return (typeof scoped === 'string' ? scoped : loadPromptText()) || ''
          } catch (e) {
            // 任何异常都降级为空，不能让提示词故障阻断模型调用
            ctx.logger?.warn?.('desktop-global-prompt: user prompt render failed: %o', e)
            return ''
          }
        },
      })
    })
    fibers.set(agent, fiber)
    disposals.add(fiber)
  }

  /** 扫描当前已存在的 agent（插件可能在会话已存在后加载）。 */
  const scanExisting = () => {
    const svc = agentsService()
    if (!svc) return
    try {
      const list = typeof svc.list === 'function' ? svc.list() : []
      for (const agent of list) installPrompt(agent)
    } catch (e) {
      ctx.logger?.warn?.('desktop-global-prompt: scan agents failed: %o', e)
    }
  }

  /** 监听新会话创建。 */
  // 20261213：ctx.on 的返回值必须保存并用于清理。
  //   原写法 offCreated = () => {} 是空函数 —— 监听器永远不会被移除，
  //   插件热重载/反复加载时会累积重复监听，每次会话创建触发 N 次 installPrompt。
  //   Cordis 的 ctx.on 返回 disposer；虽挂在插件 fiber 上会被自动回收，
  //   但显式清理更安全（也便于排查「监听器泄漏」）。
  let offCreated = null
  try {
    if (typeof ctx.on === 'function') {
      // payload 是 { agent, source, signal }，不是裸 agent
      //   （runtime-types.d.ts:227；官方范例 dsh-experimental-agent-team：
      //    ctx.on("agent/created", ({ agent }) => ...)）。
      //
      //   传错 → agent.ctx 为 undefined → .inject() 抛 TypeError →
      //   沿 ctx.serial 冒泡 → announce() 抛 → agents.create() 整体失败，
      //   前端表现为「所有会话不可用」（20261213 实测）。
      //
      //   必须 try/catch：宿主用 await ctx.serial(...) 串行派发，
      //   任一监听器抛错都会让 announce() 拒绝（注释原文：
      //   "Rejects if a serial agent/created listener fails"）。
      const handler = (payload) => {
        try { installPrompt(payload?.agent) } catch (e) {
          ctx.logger?.warn?.('desktop-global-prompt: agent/created install failed: %o', e)
        }
      }
      const returned = ctx.on('agent/created', handler)
      offCreated = typeof returned === 'function' ? returned : () => {}
    }
  } catch { /* 无事件能力时静默降级 */ }

  scanExisting()
  const timer = setInterval(scanExisting, 5000)

  return () => {
    clearInterval(timer)
    if (offCreated) offCreated()
    for (const d of disposals) {
      try { d() } catch { /* ignore */ }
    }
    disposals.clear()
    fibers.clear()
  }
}
