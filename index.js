import z from '@deepseek-ai/schemastery';
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import { watch } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { effectiveAgentsText, registeredWorkspacePath, validatePromptConfig, validateProjectText } from './lib/core.js';
import { composePrompt, promptsDir, writeGlobalPrompt, writeUserPrompt, listUsers, GLOBAL_PROMPT_FILE } from './lib/user-prompts.js';
import { getOwner } from './lib/session-owners.js';
import { installUserPromptSection } from './lib/prompt-section.js';

// 20260923：NS 移至 apply 内（0.1.7 起该 id 既是设置命名空间也是插件行 id）
// 20261027：可热改字段必须标 volatile —— 宿主 0.2.x 的 dsh-settings write() 只放行
// Config 上 meta.volatile 的字段，否则抛「Plugin entry "<id>" has no volatile fields」。
// 副作用：标了 volatile 的字段在 apply 第二参里会变成 cosmokit 引用对象（{ get() }），
// 所以下游一律经 snapshot() 折回普通对象再读（见下）。migrated 是内部迁移标记，不写入。
export const Config = z.object({
  enabled: z.boolean().default(true).volatile(), globalPrompt: z.string().default('').volatile(),
  includeHarnessIdentity: z.boolean().default(false).volatile(), personaEnabled: z.boolean().default(false).volatile(),
  persona: z.string().default('').volatile(), includeRuntimeContext: z.boolean().default(false).volatile(),
  notifyResult: z.boolean().default(true).volatile(), migrated: z.boolean().default(false),
  // 附带小工具:会话压缩按钮(默认开,发送键一侧);side 仅支持 left/right 两个插槽
  compactButton: z.boolean().default(true).volatile(), compactButtonSide: z.string().default('right').volatile(),
  /** 用户级提示词：_global.md（共享基线）+ <username>.md（个人）两层组装。默认开。 */
  userPrompts: z.boolean().default(true).volatile(),
});
/** 解引用：volatile 字段是 cosmokit 引用对象（{ get() }），普通字段原样返回。 */
const unref = (value) => (value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value);
/** 把 apply 收到的（可能含引用对象的）config 折成普通对象，供下游沿用旧的普通对象读法。 */
const snapshot = (config) => Object.fromEntries(Object.entries(config ?? {}).map(([key, value]) => [key, unref(value)]));
const json = (res, status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.end(JSON.stringify(value)); };
const body = async (req) => { const chunks=[]; let size=0; for await (const c of req) { size+=c.length; if (size>2*1024*1024) throw new Error('payload too large'); chunks.push(c); } return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); };
const atomicWrite = async (path, text) => { await mkdir(dirname(path), { recursive: true }); const tmp=`${path}.${process.pid}.${Date.now()}.tmp`; await writeFile(tmp, text, 'utf8'); await rename(tmp, path); };

// Config 白名单:PUT 只挑这些键,防止客户端把 GET 响应里附带的 agentsPath 等
// 服务端字段透传持久化(schemastery object 非 strict,未知键原样保留)。
const PROMPT_KEYS = ['enabled', 'globalPrompt', 'includeHarnessIdentity', 'personaEnabled', 'persona', 'includeRuntimeContext', 'notifyResult', 'compactButton', 'compactButtonSide'];
const pickPromptKeys = (input) => {
  const picked = {};
  for (const k of PROMPT_KEYS) if (k in input) picked[k] = input[k];
  return picked;
};

export function apply(ctx, pluginConfig) {
  ctx.inject(['settings', 'webServer', 'workspaceRegistry', 'systemPrompt', 'configEditor'], (sctx) => {
    // 20260923 适配上游 0.1.7：settings.register/scope 已移除。
    // 配置改由 Cordis 的 Config 声明 + apply 第二参注入；写回走 settings.update(行id, patch)。
    const NS = 'desktop-global-prompt';
    let current = snapshot(pluginConfig);
    const scope = {
      get: () => current,
      update: async (patch) => {
        current = { ...current, ...patch };
        await sctx.settings.update(NS, patch);
        // 宿主写盘后会把新值推回 volatile 引用，重新折一次拿权威值
        current = snapshot(pluginConfig);
      },
    };
    const agentsPath = join(resolveDshHome(), 'AGENTS.md');
    // 内容守卫:与磁盘当前文本相同时跳过写入。既省一次 rename/fs 事件,
    // 也让「外部改文件 → 回写 settings → watch 回调」方向不再写盘,防死循环。
    // enabled=false 时跳过写盘:禁用语义由 system-prompt/assemble 过滤承担,
    // 不覆盖用户手动维护的磁盘内容(否则取消启用会静默清空用户文件)。
    const syncAgents = async (config) => {
      if (config.enabled === false) return;
      const next = effectiveAgentsText(config);
      try { if (await readFile(agentsPath, 'utf8') === next) return; }
      catch (e) { if (e?.code !== 'ENOENT') throw e; /* ENOENT 视为空,继续写 */ }
      await atomicWrite(agentsPath, next);
      lastSyncedText = next;
    };
    // 启动 reconcile:磁盘优先,防止默认空配置覆盖用户手动维护的 AGENTS.md。
    // 磁盘有内容且与 settings 不同 → 回填 settings(磁盘是用户事实源),不写盘。
    const reconcileOnStart = async () => {
      const config = scope.get();
      if (config.enabled === false) return;
      let disk = null;
      try { disk = await readFile(agentsPath, 'utf8'); }
      catch (e) { if (e?.code !== 'ENOENT') throw e; }
      if (disk === null) return syncAgents(config);
      if (disk !== config.globalPrompt) {
        if (validatePromptConfig({ globalPrompt: disk })) { ctx.logger.warn('desktop-global-prompt: existing AGENTS.md exceeds limit, left untouched'); return; }
        await scope.update({ globalPrompt: disk });
      }
    };
    // 文件 → settings 方向:监听 $DSH_HOME 目录(AGENTS.md 是 tmp+rename 原子替换,
    // 必须监听目录并按文件名过滤,直接监听文件会漏事件)。事件防抖 150ms,
    // 对齐官方 dsh-settings-file 的 debounce 思想;回调只回写 globalPrompt。
    // 边界:enabled=false 时文件本就被插件清空,外部编辑无注入意义,忽略不回写;
    // 超限文本(>1MiB)也不回写,与 PUT 路径的 validatePromptConfig 校验保持一致。
    // 自写守卫:lastSyncedText 记录插件上次写入的文本,回写时跳过「自己写的」,
    // 避免 UI 保存 → 写盘 → watch 事件 → 回写 的环。
    let lastSyncedText = null;
    const watchAgentsFile = (scope) => {
      let timer = null;
      let closed = false;
      let watcher;
      const dispose = () => { closed = true; if (timer) { clearTimeout(timer); timer = null; } if (watcher) watcher.close(); };
      try {
        watcher = watch(dirname(agentsPath), async (_event, filename) => {
          if (closed) return;
          // Windows 上事件 filename 可能是小写或 Buffer;统一小写比较避免漏事件
          if (filename !== null && basename(String(filename)).toLowerCase() !== basename(agentsPath).toLowerCase()) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(async () => {
            timer = null;
            if (closed) return;
            try {
              const config = scope.get();
              if (config.enabled === false) return;
              const text = await readFile(agentsPath, 'utf8');
              if (text === config.globalPrompt) return;
              if (lastSyncedText === text) return;
              if (validatePromptConfig({ globalPrompt: text })) { ctx.logger.warn('desktop-global-prompt: AGENTS.md exceeds limit, skipped'); return; }
              await scope.update({ globalPrompt: text });
            } catch (e) { ctx.logger.warn('desktop-global-prompt: sync from AGENTS.md failed: %o', e); }
          }, 150);
        });
        watcher.on('error', (e) => ctx.logger.warn('desktop-global-prompt: AGENTS.md watch error: %o', e));
      } catch (e) {
        // $DSH_HOME 首次创建前目录可能不存在;watch 失败不阻断插件其余功能
        ctx.logger.warn('desktop-global-prompt: cannot watch AGENTS.md: %o', e);
      }
      return dispose;
    };
    // includeRuntimeContext=false → 抑制 DSH 官方运行时上下文快照(旧壳基线行为)。
    // suppressor 是全局层 effect:随配置变化先 dispose 再按需重建,并在插件卸载/重载时
    // 一并清理,避免 suppressor 泄漏影响所有 agent。
    let suppressDisposer = null;
    const applySuppression = (config) => {
      try {
        if (suppressDisposer) { suppressDisposer(); suppressDisposer = null; }
        // enabled=false → 不抑制,回退 DSH 原生行为(与 UI 总开关语义一致)
        if (config.enabled !== false && !config.includeRuntimeContext) suppressDisposer = sctx.systemPrompt.suppressRuntimeContext();
      } catch (e) { ctx.logger.warn('desktop-global-prompt: suppression failed: %o', e); }
    };
    reconcileOnStart().catch((e) => ctx.logger.warn(e));
    const disposeWatch = watchAgentsFile(scope);
    sctx.effect(() => {
      applySuppression(scope.get());
      // 0.1.7 用 settings/document-updated(行id, revision) 事件替代 scope.watch；
      // 事件只给 revision，故从 configEditor 重读当前行配置。
      const onDocUpdated = async (ns) => {
        if (ns !== NS) return;
        try {
          const entry = sctx.configEditor?.entries?.().find((row) => row.options.id === NS);
          // entry.fiber.config 是含引用对象的原始配置，scope.get() 已是普通对象，两者都过一遍 snapshot
          const next = snapshot(entry?.fiber?.config ?? scope.get());
          current = next;
          applySuppression(next);
          await syncAgents(next);
        } catch (e) { ctx.logger.warn('desktop-global-prompt: config reload failed: %o', e); }
      };
      sctx.on('settings/document-updated', onDocUpdated);
      return () => {
        sctx.off?.('settings/document-updated', onDocUpdated);
        if (suppressDisposer) { suppressDisposer(); suppressDisposer = null; }
        disposeWatch();
      };
    }, 'desktop-global-prompt: sync AGENTS.md');
    sctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const out = await next(); const c = scope.get(); if (!c.enabled) return out;
      out.sections = out.sections.filter((x) => x.name !== 'harness:identity');
      if (c.includeHarnessIdentity) out.sections.unshift({ name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' });
      if (c.personaEnabled) {
        const found = out.sections.find((x) => x.name === 'deployment:persona');
        if (found) found.text = c.persona; else out.sections.push({ name: 'deployment:persona', text: c.persona });
      }
      return out;
    });
    sctx.effect(() => sctx.webServer.register({ kind:'exact', path:'/api/desktop-global-prompt', handler: async (req,res) => {
      try {
        if (req.method === 'GET') return json(res,200,{ ...scope.get(), agentsPath });
        if (req.method === 'PUT') {
          const input = pickPromptKeys(await body(req));
          const error = validatePromptConfig(input);
          if (error) return json(res,400,{ error });
          await scope.update(input);
          return json(res,200,scope.get());
        }
        return json(res,405,{ error:'method-not-allowed' });
      } catch (e) { return json(res,400,{ error: e?.message ?? 'bad-request' }); }
    }}), 'desktop-global-prompt: api');
    sctx.effect(() => sctx.webServer.register({ kind:'exact', path:'/api/desktop-project-instructions', handler: async (req,res) => {
      try {
        const input=await body(req); const workspacePath=registeredWorkspacePath(sctx.workspaceRegistry,String(input.workspaceId??''));
        if (!workspacePath) return json(res,404,{error:'workspace-not-found'});
        const file=join(resolve(workspacePath), 'AGENTS.md');
        if (req.method === 'POST') { let text=''; try { text=await readFile(file,'utf8'); } catch (e) { if (e?.code!=='ENOENT') throw e; } return json(res,200,{path:file,text}); }
        if (req.method === 'PUT') {
          const error = validateProjectText(input.text);
          if (error) return json(res,400,{error});
          await atomicWrite(file,String(input.text ?? ''));
          return json(res,200,{path:file});
        }
        return json(res,405,{error:'method-not-allowed'});
      } catch(e) { return json(res,400,{error: e instanceof Error ? e.message : 'bad-request'}); }
    }}), 'desktop-global-prompt: project api');

    // ═══ 用户级提示词注入（20261213）═══════════════════════════════
    // 每个 agent 有自己的 ctx，在其中注册 systemPrompt.section 即「按会话生效」。
    // text 传函数 ⇒ 每次模型调用重读磁盘 ⇒ 改提示词立即生效，无需重启或重开会话。
    //
    // 归属来源：$DSH_HOME/server-auth/session-owners.json（由 dsh-postapi-bridge 写入）。
    // 未装 postapi 或 Web UI 直接开的会话查不到归属 ⇒ 只注入共享基线。
    const dshHome = resolveDshHome();
    const userPromptDir = promptsDir(dshHome);
    const promptCache = new Map();   // sessionId -> { at, text }
    const PROMPT_CACHE_MS = 0;   // 0 = 每次组装都重算，兑现「改完立即生效」；磁盘读已由预热循环承担
    let latestPromptText = '';


    let disposeUserPrompts = null;
    try {
      disposeUserPrompts = installUserPromptSection({
        ctx: sctx,
        isEnabled: () => scope.get().userPrompts !== false,
        // 同步查缓存：传 sessionId 按会话取，不传则退回最近值。
        // 真正的异步磁盘读取在 warmUserPrompts() 里预热。
        // 20261213 修复：缓存未命中时降级到 latestPromptText。
        //   原实现 return '' —— 新会话在 warmUserPrompts 跑完前拿不到任何
        //   用户提示词（首轮就丢），是真实功能缺失而非理论问题。
        //   降级到 latest 有极小概率串号（极短时间内多会话），但比丢提示词好；
        //   预热间隔 2s 也保证了窗口很短。
        loadPromptText: (sessionId) => {
          if (typeof sessionId === 'string') {
            const hit = promptCache.get(sessionId);
            if (hit) return hit.text;
            return latestPromptText;
          }
          return latestPromptText;
        },
      });
    } catch (e) {
      ctx.logger?.warn?.('desktop-global-prompt: user prompt install failed: %o', e);
    }

    // 缓存：同一会话短时间内多次组装只读一次盘（避免每个 token step 都 io）
    /**
     * 按 agent 解析并组装提示词。
     * 注意：section 的 text() 在组装期调用，此时能拿到 agent 上下文；
     * 为简化实现，这里用「最近一次 renderFor 的结果」，由 scan 循环预热。
     */
    const renderUserPromptText = async (agent) => {
      const sessionId = agent?.session?.id ?? agent?.id ?? null;
      if (!sessionId) return '';
      const hit = promptCache.get(sessionId);
      const now = Date.now();
      if (hit && now - hit.at < PROMPT_CACHE_MS) return hit.text;
      let username = null;
      try { username = await getOwner(dshHome, sessionId); } catch { username = null; }
      const { text } = await composePrompt(userPromptDir, username);
      promptCache.set(sessionId, { at: now, text });
      latestPromptText = text;
      return text;
    };

    /**
     * 预热：遍历现存 agent，把各自提示词算好放进缓存。
     * section.text() 是同步的，真正的异步读取在这里完成。
     */
    const warmUserPrompts = async () => {
      if (scope.get().userPrompts === false) return;
      const svc = sctx.get?.('agents');
      if (!svc || typeof svc.list !== 'function') return;
      let list = [];
      try { list = svc.list() } catch { return }
      for (const agent of list) {
        try { await renderUserPromptText(agent) } catch { /* 单个失败不影响其它 */ }
      }
    };

    sctx.effect(() => {
      const timer = setInterval(() => { void warmUserPrompts() }, 2000);
      void warmUserPrompts();
      return () => {
        clearInterval(timer);
        promptCache.clear();
        if (disposeUserPrompts) { try { disposeUserPrompts() } catch { /* ignore */ } }
      };
    }, 'desktop-global-prompt: user prompt warmer');

    // ═══ 用户级提示词 API ═════════════════════════════════════════
    sctx.effect(() => sctx.webServer.register({ kind:'exact', path:'/api/desktop-user-prompts', handler: async (req,res) => {
      try {
        if (req.method === 'GET') {
          // 探测 postapi 是否在线：它注册了 /admin/server-auth/users
          let postapiOnline = false;
          let postapiUsernames = [];
          try {
            // 20261213：端口不写死。优先 DSH 注入的端口，其次环境变量，最后 3080。
            // 20261213：不能依赖 sctx.server?.port —— 实测它取到的是 debug/内部端口（9230），
            //   不是 Web 监听端口（3080），导致探活永远失败、UI 误报「未检测到 postapi」。
            //   改为环境变量优先，默认 3080（与本机 dsh web 默认一致）。
            const port = process.env.DSH_PORT ?? process.env.PORT ?? 3080;
            // 20261213 修复：必须用 GET。
            //   postapi 的 /admin/server-auth/users 只注册了 GET，HEAD 会落到兜底 404，
            //   而下面判据是「status !== 404」⇒ 已装也被判成未装（UI 误报）。
            //   实测：HEAD=404 / GET=200（dsh-postapi-bridge/lib/index.js:6036 只处理 GET）。
            const probe = await fetch('http://127.0.0.1:' + port + '/admin/server-auth/users');
            postapiOnline = probe.ok;
            // 顺带取账号列表，让 UI 能列出「有账号但还没配置提示词」的用户
            if (probe.ok) {
              try {
                const list = await probe.json();
                const arr = Array.isArray(list) ? list : (Array.isArray(list?.users) ? list.users : []);
                postapiUsernames = arr
                  .map((u) => (typeof u === "string" ? u : u?.username))
                  .filter((n) => typeof n === "string" && n.length > 0);
              } catch { /* 非 JSON 就当没有 */ }
            }
          } catch { postapiOnline = false }
          const globalText = await readFile(join(userPromptDir, GLOBAL_PROMPT_FILE), 'utf8').catch(() => '');
          const users = await listUsers(userPromptDir, postapiUsernames);
          const rows = [];
          for (const u of users) {
            const t = await readFile(join(userPromptDir, u + '.md'), 'utf8').catch(() => '');
            rows.push({ username: u, text: t });
          }
          return json(res, 200, { dir: userPromptDir, globalText, users: rows, postapiOnline });
        }
        const input = await body(req);
        if (req.method === 'PUT') {
          const target = String(input.username ?? '');
          if (target === '') {
            await writeGlobalPrompt(userPromptDir, String(input.text ?? ''));
          } else {
            const r = await writeUserPrompt(userPromptDir, target, String(input.text ?? ''));
            if (!r.ok) return json(res, 400, { error: r.error });
          }
          return json(res, 200, { ok: true });
        }
        return json(res, 405, { error: 'method-not-allowed' });
      } catch (e) { return json(res, 400, { error: e instanceof Error ? e.message : 'bad-request' }) }
    }}), 'desktop-global-prompt: user prompt api');
  });
}
