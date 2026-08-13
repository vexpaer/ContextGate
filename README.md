# ContextGate

> 上下文闸门 · A context-folding gate plugin for [DeepSeek Harness](https://github.com/deepseek-ai/dsh) (DSH) / [Cordis](https://github.com/cordiverse/cordis)

ContextGate 是一个部署在 LLM 请求瀑布（waterfall）中的闸门插件：它观测每一次 LLM 请求的上下文规模，当历史消息超出阈值时自动把中间冗长的历史**折叠为一条摘要**并重发请求，从而把上下文长度控制在窗口内、显著节省 token。

```
请求 → [ContextGate 闸门] ──超阈值?── 否──→ 直通
                          │
                          是
                          ↓
                    折叠 head + 摘要 + tail → 重发请求（仅一次，带逃逸标记）
```

## 特性

- **瀑布闸门**：监听 `llm/stream` 事件，在请求进入模型路由前拦截，天然与 DSH 的 agent/compaction 流程兼容。
- **规则折叠**：保留头部任务陈述（`keepHead`）+ 折叠摘要 + 最近消息（`keepRecent`），中间消息替换为一条结构化的中文摘要消息。
- **fail-open**：闸门内部任何异常都不会阻塞请求——直接放行原请求，绝不卡死 harness。
- **防递归**：重发请求带逃逸标记（`WeakSet`），不会再次被折叠；辅助调用（如 compaction / session-title，带 `purpose` 的请求）直接直通。
- **token 估算**：优先使用 DSH 的 `tokenMeter` 服务精确估算，不可用时回退到字符数 / 3 的启发式估算。
- **运行观测**：注册 `contextgate_status` 工具，模型可随时查看请求数、折叠次数、折叠消息数、节省的 token 等统计。

## 工作原理

1. 每次 LLM 请求（`llm/stream`）到达时，闸门检查它是否属于目标会话（默认仅当前会话）。
2. 估算请求消息总 token 数；未超阈值（默认 12000）则原样直通。
3. 超过阈值后执行规则折叠：`head`（保留前 N 条）+ 摘要消息 + `tail`（保留最近 M 条）。
4. 折叠后的消息列表追加一条系统提示说明，告知模型历史已被临时折叠、完整内容仍在会话日志中。
5. 重发折叠后的请求（带逃逸标记，只折叠一层），并记录统计。

折叠摘要示例：

```
[ContextGate 折叠摘要] 104 条中间历史消息（约 80356 tokens）已被自动折叠。
范围起点："你好" … 范围终点：(无文本)。
被折叠内容完整保存在会话记录中，如需查看请明确要求恢复。
```

## 安装

ContextGate 是一个标准的 Cordis 插件对象（`{ name, inject, apply }`），DSH 中以动态插件运行：

**方式一：动态插件（推荐，DSH Web 会话内）**

将 `src/index.js` 中的 `module.exports = { ... }` 内容作为插件代码，通过 DSH 的动态插件工具（`cordis_define` + `cordis_run`）定义并激活，插件 ID 前缀建议使用 `ctxg`。

**方式二：作为本地插件文件加载**

```bash
npm install contextgate
# 或将本仓库 clone 后放入 DSH 的 plugins 目录
```

在 DSH 的 `cordis.yml` 中声明：

```yaml
plugins:
  contextgate:
    path: ./node_modules/contextgate
```

> 注意：`apply(ctx)` 中使用 `harness` 全局对象注册模型工具，请确保 DSH 运行时版本支持 `harness.registerTool` / `harness.defineTool`；若运行时未提供，可删除工具注册段（`harness.registerTool(...)` 块），闸门本身不受影响。

## 配置

在 `apply(ctx)` 开头的 `CONFIG` 对象中调整：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 是否启用折叠（Phase 1 规则压缩） |
| `thresholdTokens` | `12000` | 估算 token 超过此值才触发折叠 |
| `keepHead` | `1` | 保留开头 N 条消息（通常是任务陈述） |
| `keepRecent` | `8` | 保留最近 N 条消息 |

## 状态查询

插件注册了 `contextgate_status` 工具，模型可调用以查看运行状态：

```json
{
  "targetId": "session-xxx",
  "enabled": true,
  "requests": 42,
  "folded": 3,
  "foldedMsgs": 152,
  "savedTokens": 96720,
  "last": { "provider": "deepseek", "model": "deepseek-v4", "msgs": 210, "tokens": 84210, "time": 1730000000000 }
}
```

## 开发路线

- **Phase 0 · 观测** ✅ 请求级观测与统计工具
- **Phase 1 · 规则折叠** ✅ 阈值触发的规则压缩（当前版本）
- **Phase 2 · 智能摘要** ⏳ 用 LLM 生成语义摘要、自适应阈值、多会话支持、UI 面板

## License

[MIT](./LICENSE)
