// ContextGate — 上下文闸门插件（DeepSeek Harness / Cordis）
// 拦截 LLM 请求瀑布，观测并折叠超长历史上下文后重发。
// 导出为标准的 Cordis 插件对象：{ name, inject, apply }。
//
// Phase 1（规则折叠）：超阈值后按 "head + 摘要 + tail" 规则折叠中间历史。
// Phase 2（LLM gatekeeper）：超阈值后先由小模型对中间历史逐条做相关性判断，
//   高置信自动折叠、低置信经 UI 询问用户；gatekeeper 失败回退 Phase 1 规则折叠。
// 两条铁律：fail-open（任何异常直接放行原请求）+ 逃逸标记（重发只折叠一层，绝不递归）。

module.exports = {
  name: 'contextgate',
  inject: ['llm', 'timer'],
  apply(ctx) {
    // ===== 配置 =====
    const CONFIG = {
      enabled: true,          // 总开关
      thresholdTokens: 12000,  // 估算 token 超过此值才触发
      keepHead: 1,            // 保留开头 N 条消息（通常是任务陈述）
      keepRecent: 8,          // 保留最近 N 条消息
      gatekeeper: {
        enabled: true,        // Phase 2：LLM 相关性判断
        model: undefined,     // 显式指定 gatekeeper 模型；undefined = 自动选择（优先轻量模型，回退当前模型）
        confidence: 0.85,     // 高置信阈值：drop 项最低置信度 >= 此值才自动折叠
        maxTokens: 800,       // gatekeeper 输出上限
        timeoutMs: 15000,     // gatekeeper 调用超时
        truncate: 150,        // 每条候选消息截断字符数
        askHuman: true,       // 低置信时询问用户；false = 低置信直接按规则折叠
      },
    }

    // ===== 目标会话：只拦当前会话 =====
    const agents = ctx.get('agents')
    let targetId
    try { targetId = agents && agents.currentInitiator() ? agents.currentInitiator().id : undefined }
    catch { targetId = undefined }
    if (targetId === undefined) {
      // 兜底：取第一个创建的 agent（apply 时拿不到 initiator 的情况）
      ctx.on('agent/created', (payload) => {
        if (targetId === undefined) targetId = payload.agent.id
      })
    }

    // ===== 观测状态 =====
    const state = { requests: 0, folded: 0, foldedMsgs: 0, savedTokens: 0, gated: 0, autoFolded: 0, confirmedFolded: 0, declined: 0, gkFallback: 0, last: null }
    const gateCalls = new WeakSet() // 逃逸标记：重发/gatekeeper 调用直通
    const gateModelCache = new Map()

    // ===== token 估算（优先 tokenMeter，失败回退字符/3） =====
    const estimateTokens = (messages) => {
      const meter = ctx.get('tokenMeter')
      if (meter && typeof meter.estimateMessage === 'function') {
        let sum = 0
        let ok = true
        for (const m of messages) {
          try { const v = meter.estimateMessage(m); if (typeof v === 'number') sum += v }
          catch { ok = false }
        }
        if (ok && sum > 0) return sum
      }
      let chars = 0
      for (const m of messages) for (const b of (m.content || [])) if (b.type === 'text') chars += b.text.length
      return Math.ceil(chars / 3)
    }

    // 递归提取消息的全部文本（含 tool-result 嵌套 content），折叠空白后截断
    const blocksToText = (blocks, max) => {
      const parts = []
      const walk = (list) => {
        for (const b of (list || [])) {
          if (b.type === 'text') parts.push(b.text)
          else if (b.type === 'tool-result' && Array.isArray(b.content)) walk(b.content)
        }
      }
      walk(blocks)
      const joined = parts.join(' ').replace(/\s+/g, ' ').trim()
      return joined.slice(0, max)
    }

    const textOf = (m, max = 120) => blocksToText(m.content, max)

    // ===== gatekeeper 模型选择 =====
    const pickGateModel = async (provider, fallback) => {
      if (CONFIG.gatekeeper.model) return CONFIG.gatekeeper.model
      if (gateModelCache.has(provider)) return gateModelCache.get(provider)
      let chosen = fallback
      try {
        const models = await ctx.llm.listModels(provider)
        if (Array.isArray(models)) {
          const light = models.find((m) => /flash|light|lite|mini|turbo/i.test(m.id))
          if (light) chosen = light.id
        }
      } catch { /* 查询失败用 fallback */ }
      gateModelCache.set(provider, chosen)
      return chosen
    }

    // ===== gatekeeper 调用：收集文本流 =====
    const collectGateText = async (iterable) => {
      let text = ''
      let finish = null
      for await (const chunk of iterable) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish') finish = chunk.reason
      }
      if (finish && (finish.kind === 'error' || finish.kind === 'aborted')) {
        throw new Error('gatekeeper stream ' + finish.kind + ': ' + (finish.failure ? finish.failure.message : ''))
      }
      return text
    }

    const parseGateJson = (text) => {
      const cleaned = String(text).replace(/```json|```/g, '').trim()
      const start = cleaned.indexOf('{')
      const end = cleaned.lastIndexOf('}')
      if (start < 0 || end <= start) return null
      try { return JSON.parse(cleaned.slice(start, end + 1)) }
      catch { return null }
    }

    // ===== gatekeeper 相关性判断 =====
    // 返回 { kind: 'fold', kept, dropCount, note } | { kind: 'pass' } | { kind: 'fallback' }
    const runGate = async (options, head, mid) => {
      state.gated += 1
      try {
        const gateModel = await pickGateModel(options.provider, options.model)
        // 最新用户请求：取最后一条 role==='user' 的消息
        let latest = '(无)'
        for (let i = options.messages.length - 1; i >= 0; i--) {
          if (options.messages[i].role === 'user') { latest = textOf(options.messages[i], 500); break }
        }
        const headText = head.length ? textOf(head[0], 300) : '(无)'
        const lines = mid.map((m, i) => `[${i + 1}] ${textOf(m, CONFIG.gatekeeper.truncate)}`)
        const gkSystem = '你是对话上下文相关性分析器。给定"当前任务"和一段"候选历史消息"，逐条判断每条候选与当前任务是否相关。\n只输出 JSON，不要任何其他文字。格式：{"items":[{"i":序号,"keep":true或false,"confidence":0到1的小数}]}。confidence 表示你对这条判断的确信程度，0.5 表示完全不确定。'
        const gkTask = `当前任务（最新用户请求）：${latest}\n\n会话开头任务陈述：${headText}`
        const gkItems = `以下是 ${mid.length} 条候选历史消息（已截断），逐条判断与当前任务的相关性：\n${lines.join('\n')}\n\n只输出 JSON：{"items":[{"i":1,"keep":true,"confidence":0.99}]}`
        const gateOptions = {
          provider: options.provider,
          model: gateModel,
          system: gkSystem,
          messages: [
            { id: 'contextgate:gk:task', role: 'user', content: [{ type: 'text', text: gkTask }], source: { kind: 'plugin', plugin: 'contextgate' } },
            { id: 'contextgate:gk:items', role: 'user', content: [{ type: 'text', text: gkItems }], source: { kind: 'plugin', plugin: 'contextgate' } },
          ],
          temperature: 0,
          maxTokens: CONFIG.gatekeeper.maxTokens,
          sessionId: options.sessionId,
          signal: options.signal,
        }
        gateCalls.add(gateOptions) // 逃逸：gatekeeper 调用不再被瀑布折叠
        console.log(`[contextgate] gatekeeper ${gateModel} over ${mid.length} candidates`)
        // 超时兜底：race 结束后清理计时器
        let disposeTimeout
        const timeout = new Promise((_, reject) => {
          disposeTimeout = ctx.timeout(() => reject(new Error('gatekeeper timeout')), CONFIG.gatekeeper.timeoutMs)
        })
        let text
        try {
          text = await Promise.race([collectGateText(ctx.llm.stream(gateOptions)), timeout])
        } finally {
          if (disposeTimeout) disposeTimeout()
        }
        const parsed = parseGateJson(text)
        if (!parsed || !Array.isArray(parsed.items)) {
          console.log('[contextgate] gatekeeper JSON parse failed, fallback to rule fold')
          state.gkFallback += 1
          return { kind: 'fallback' }
        }
        const byIndex = new Map()
        for (const it of parsed.items) byIndex.set(Number(it.i), it)
        const dropIdx = []
        for (let i = 0; i < mid.length; i++) {
          const it = byIndex.get(i + 1)
          if (it && it.keep === false) dropIdx.push(i)
        }
        if (dropIdx.length === 0) {
          console.log('[contextgate] gatekeeper: nothing to fold, pass through')
          return { kind: 'pass' }
        }
        const confs = dropIdx.map((i) => Number((byIndex.get(i + 1) || {}).confidence) || 0)
        const minConf = Math.min(...confs)
        const high = minConf >= CONFIG.gatekeeper.confidence
        console.log(`[contextgate] gatekeeper: drop ${dropIdx.length}/${mid.length}, minConf=${minConf.toFixed(2)} ${high ? 'AUTO' : 'LOW-CONF'}`)
        if (high) {
          state.autoFolded += 1
          return { kind: 'fold', kept: mid.filter((_, i) => !dropIdx.includes(i)), dropCount: dropIdx.length, note: '经 AI 判定与当前任务无关' }
        }
        // 低置信：问人
        if (!CONFIG.gatekeeper.askHuman) {
          state.gkFallback += 1
          return { kind: 'fallback' }
        }
        const uq = ctx.get('userQuestions')
        if (!uq) { state.gkFallback += 1; return { kind: 'fallback' } }
        try {
          const answer = await uq.ask({
            questions: [{
              id: 'cg-fold',
              header: 'ContextGate',
              question: `建议折叠 ${dropIdx.length} 条历史消息（判定与当前任务无关，最低置信度 ${(minConf * 100).toFixed(0)}%），是否执行？`,
              detail: `候选共 ${mid.length} 条（约 ${estimateTokens(mid)} tokens）。完整历史不会被删除，仍保存在会话日志中，可随时要求恢复。`,
              options: [{ label: '折叠' }, { label: '不折叠' }],
            }],
            signal: options.signal,
          })
          const selected = (answer.answers && answer.answers[0] && answer.answers[0].selected) || []
          if (selected.includes('折叠')) {
            state.confirmedFolded += 1
            return { kind: 'fold', kept: mid.filter((_, i) => !dropIdx.includes(i)), dropCount: dropIdx.length, note: '经 AI 判定并与用户确认与当前任务无关' }
          }
          state.declined += 1
          console.log('[contextgate] user declined folding, pass through')
          return { kind: 'pass' }
        } catch (err) {
          console.log('[contextgate] ask user failed, fallback to rule fold:', err.message)
          state.gkFallback += 1
          return { kind: 'fallback' }
        }
      } catch (err) {
        console.log('[contextgate] gatekeeper failed, fallback to rule fold:', err.message)
        state.gkFallback += 1
        return { kind: 'fallback' }
      }
    }

    // ===== 规则折叠（Phase 1 fallback）：保留 head + 摘要 + tail =====
    const ruleFold = (mid) => {
      const midTokens = estimateTokens(mid)
      const first = textOf(mid[0])
      const last = textOf(mid[mid.length - 1])
      const summary = `[ContextGate 折叠摘要] ${mid.length} 条中间历史消息（约 ${midTokens} tokens）已被自动折叠。范围起点：${first ? '"' + first + '"' : '(无文本)'} … 范围终点：${last ? '"' + last + '"' : '(无文本)'}。被折叠内容完整保存在会话日志中，如需查看请明确要求恢复。`
      return summary
    }

    // ===== 执行折叠并重发 =====
    const buildFold = (options, head, mid, tail, kept, dropCount, note, summary) => {
      const midTokens = estimateTokens(mid)
      const summaryText = summary || `[ContextGate 折叠摘要] ${dropCount} 条中间历史消息（约 ${midTokens} tokens）${note}，已折叠。${kept.length > 0 ? `其余 ${kept.length} 条相关历史已保留。` : ''}完整历史仍保存在会话日志中，如需查看请明确要求恢复。`
      const newMessages = [...head, ...kept,
        { id: 'contextgate:fold:' + (state.folded + 1), role: 'user', content: [{ type: 'text', text: summaryText }], source: { kind: 'plugin', plugin: 'contextgate' } },
        ...tail]
      const sysNote = `\n\n[ContextGate] 本次请求的部分历史消息（${dropCount} 条）${note}，已被折叠为一条摘要以控制上下文长度。折叠是临时的：完整历史仍保存在会话日志中。若当前任务需要被折叠的细节，请要求恢复。`
      const newOptions = { ...options, messages: newMessages, ...(options.system ? { system: options.system + sysNote } : { system: sysNote }) }
      return newOptions
    }

    // ===== 瀑布闸门：llm/stream =====
    ctx.on('llm/stream', async function* (options, next) {
      try {
        // 1. 逃逸：重发/gatekeeper 调用直通
        if (gateCalls.has(options)) { gateCalls.delete(options); yield* next(); return }
        // 2. 辅助调用（compaction/session-title）直通
        if (options.purpose) { yield* next(); return }
        // 3. 只拦当前会话
        if (targetId !== undefined && options.sessionId !== targetId) { yield* next(); return }
        // 4. 观测
        const tokens = estimateTokens(options.messages)
        state.requests += 1
        state.last = { provider: options.provider, model: options.model, msgs: options.messages.length, tokens, time: Date.now() }
        console.log(`[contextgate] req#${state.requests} ${options.provider}/${options.model} msgs=${options.messages.length} ~${tokens}tok session=${options.sessionId} enabled=${CONFIG.enabled}`)
        // 5. 未启用或未超阈值 → 直通
        if (!CONFIG.enabled || tokens <= CONFIG.thresholdTokens) { yield* next(); return }
        // 6. 拆分 head/mid/tail
        const messages = options.messages
        const n = messages.length
        if (n < 3) { yield* next(); return }
        const keepHead = Math.max(0, Math.min(CONFIG.keepHead, n - 1))
        const keepRecent = Math.max(0, Math.min(CONFIG.keepRecent, n - keepHead - 1))
        const head = messages.slice(0, keepHead)
        const mid = messages.slice(keepHead, n - keepRecent)
        const tail = messages.slice(n - keepRecent)
        if (mid.length < 1) { yield* next(); return }
        // 7. gatekeeper（Phase 2）
        let decision = null
        if (CONFIG.gatekeeper.enabled) decision = await runGate(options, head, mid)
        let newOptions
        let dropCount
        if (decision && decision.kind === 'fold') {
          newOptions = buildFold(options, head, mid, tail, decision.kept, decision.dropCount, decision.note, null)
          dropCount = decision.dropCount
        } else if (decision && decision.kind === 'pass') {
          yield* next()
          return
        } else {
          // 规则折叠（Phase 1 fallback）
          const summary = ruleFold(mid)
          newOptions = buildFold(options, head, mid, tail, [], mid.length, '按规则自动折叠', summary)
          dropCount = mid.length
        }
        gateCalls.add(newOptions)
        const newTokens = estimateTokens(newOptions.messages)
        state.folded += 1
        state.foldedMsgs += dropCount
        state.savedTokens += Math.max(0, tokens - newTokens)
        console.log(`[contextgate] FOLDED ${dropCount} messages: ~${tokens} -> ~${newTokens} tokens`)
        yield* ctx.llm.stream(newOptions)
      } catch (error) {
        // fail-open：任何异常都直通原请求
        console.error('[contextgate] fail-open:', error)
        yield* next()
      }
    })

    // ===== 状态工具 =====
    harness.registerTool(ctx, harness.defineTool({
      name: 'contextgate_status',
      description: '查看 ContextGate 上下文闸门的运行状态：目标会话、开关、请求数、折叠统计、gatekeeper 统计。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            targetId: { type: 'string' },
            enabled: { type: 'boolean' },
            gatekeeperEnabled: { type: 'boolean' },
            requests: { type: 'number' },
            folded: { type: 'number' },
            foldedMsgs: { type: 'number' },
            savedTokens: { type: 'number' },
            gated: { type: 'number' },
            autoFolded: { type: 'number' },
            confirmedFolded: { type: 'number' },
            declined: { type: 'number' },
            gkFallback: { type: 'number' },
            last: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string' }, msgs: { type: 'number' }, tokens: { type: 'number' }, time: { type: 'number' } } },
          },
        },
        render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
      },
      async execute() {
        return {
          targetId: targetId || null,
          enabled: CONFIG.enabled,
          gatekeeperEnabled: CONFIG.gatekeeper.enabled,
          ...state,
          last: state.last,
        }
      },
    }))
  },
}
