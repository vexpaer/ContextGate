// ContextGate — 上下文闸门插件（DeepSeek Harness / Cordis）
// 拦截 LLM 请求瀑布，观测并折叠超长历史上下文后重发。
// 导出为标准的 Cordis 插件对象：{ name, inject, apply }。

module.exports = {
  name: 'contextgate',
  inject: ['llm'],
  apply(ctx) {
    // ===== 配置 =====
    const CONFIG = {
      enabled: true,         // true = 规则压缩（Phase 1）
      thresholdTokens: 12000, // 估算 token 超过此值才触发折叠
      keepHead: 1,           // 保留开头 N 条消息（通常是任务陈述）
      keepRecent: 8,         // 保留最近 N 条消息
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
    const state = { requests: 0, folded: 0, foldedMsgs: 0, savedTokens: 0, last: null }
    const gateCalls = new WeakSet() // 逃逸标记：gatekeeper/重发调用直通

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

    const textOf = (m) => {
      const parts = []
      for (const b of (m.content || [])) if (b.type === 'text') parts.push(b.text)
      return parts.join(' ').slice(0, 120)
    }

    // ===== 规则折叠：保留 head + 摘要 + tail =====
    const fold = (options, tokens) => {
      const messages = options.messages
      const n = messages.length
      if (n < 3) return null
      const keepHead = Math.max(0, Math.min(CONFIG.keepHead, n - 1))
      const keepRecent = Math.max(0, Math.min(CONFIG.keepRecent, n - keepHead - 1))
      const head = messages.slice(0, keepHead)
      const mid = messages.slice(keepHead, n - keepRecent)
      if (mid.length < 1) return null
      const tail = messages.slice(n - keepRecent)
      const midTokens = estimateTokens(mid)
      const first = textOf(mid[0])
      const last = textOf(mid[mid.length - 1])
      const summary = `[ContextGate 折叠摘要] ${mid.length} 条中间历史消息（约 ${midTokens} tokens）已被自动折叠。范围起点：${first ? '"' + first + '"' : '(无文本)'} … 范围终点：${last ? '"' + last + '"' : '(无文本)'}。被折叠内容完整保存在会话记录中，如需查看请明确要求恢复。`
      const note = `\n\n[ContextGate] 本次请求的中间 ${mid.length} 条历史消息（约 ${midTokens} tokens）已被自动折叠为一条摘要以控制上下文长度。折叠是临时的：完整历史仍保存在会话日志中。若当前任务需要被折叠的细节，请要求恢复。`
      const newMessages = [...head,
        { id: 'contextgate:fold:' + (state.folded + 1), role: 'user', content: [{ type: 'text', text: summary }], source: { kind: 'plugin', plugin: 'contextgate' } },
        ...tail]
      const newOptions = { ...options, messages: newMessages, ...(options.system ? { system: options.system + note } : { system: note }) }
      return { newOptions, mid }
    }

    // ===== 瀑布闸门：llm/stream =====
    ctx.on('llm/stream', async function* (options, next) {
      try {
        // 1. 逃逸：自己的重发/未来 gatekeeper 调用直通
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
        // 6. 折叠并重发（逃逸标记）
        const result = fold(options, tokens)
        if (!result) { yield* next(); return }
        const { newOptions, mid } = result
        gateCalls.add(newOptions)
        const newTokens = estimateTokens(newOptions.messages)
        state.folded += 1
        state.foldedMsgs += mid.length
        state.savedTokens += Math.max(0, tokens - newTokens)
        console.log(`[contextgate] FOLDED ${mid.length} messages: ~${tokens} -> ~${newTokens} tokens`)
        yield* ctx.llm.stream(newOptions)
      } catch (error) {
        // fail-open：任何异常都直通原请求，绝不让闸门卡死 harness
        console.error('[contextgate] fail-open:', error)
        yield* next()
      }
    })

    // ===== 状态工具：模型可查看观测统计 =====
    harness.registerTool(ctx, harness.defineTool({
      name: 'contextgate_status',
      description: '查看 ContextGate 上下文闸门的运行状态：目标会话、是否启用、请求数、折叠统计。',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            targetId: { type: 'string' },
            enabled: { type: 'boolean' },
            requests: { type: 'number' },
            folded: { type: 'number' },
            foldedMsgs: { type: 'number' },
            savedTokens: { type: 'number' },
            last: { type: 'object', additionalProperties: false, properties: { provider: { type: 'string' }, model: { type: 'string' }, msgs: { type: 'number' }, tokens: { type: 'number' }, time: { type: 'number' } } },
          },
        },
        render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
      },
      async execute() {
        return { targetId: targetId || null, enabled: CONFIG.enabled, ...state, last: state.last }
      },
    }))
  },
}
