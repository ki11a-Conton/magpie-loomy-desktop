// 提示词清洗（防封号工程化）：
//  1. 系统消息里的第三方编码代理身份句 → 中性身份句（Claude Code / Codex / OpenAI / Anthropic /
//     Gemini / Copilot / Cursor / Windsurf / Marvis / Magpie / OpenCode / Lingxi / Trae / Qoder …）
//  2. 去掉零宽字符与控制字符（不影响换行/制表符）
//  3. chat body 字段白名单 + 消息结构清洗（空 tools 删除；不认识的顶层字段不外发）
//  4. 用户正文不改写、工具调用结构不改写。
import { isPlainObject } from './util.mjs'

const BRAND_MARK = /claude|codex|anthropic|openai|chatgpt|gpt-\d|gemini|copilot|cursor|windsurf|deepseek\s+harness|ai\s+coding\s+assistant|opencode|magpie|marvis|\blingxi\b|qoder|\btrae\b|\baider\b|\bcline\b|roocode|\bkiro\b|warp\s*terminal/i

// 英文身份句（参考已验证的 39 次真机形态；不含句末标点，后续约束原样保留）
const IDENTITY_SENTENCE_EN = /(?:You\s+are|You['’]re|I\s+am|I['’]m|This\s+is)\s+(?!Claude\s+Code['’]s)([^,.;!?。！？；\n]{1,120})(?!['’]s)(?=\s*(?:,|[.:;!?。！？；]|$))/gi
// 中文身份句：「你是 Claude Code」「我是 Cursor 的编程助手」等
const IDENTITY_SENTENCE_CN = /(?:你是|我是|这是)\s*([^，。！？；\n]{1,60})(?=\s*(?:[，。！？；]|$))/g

const NEUTRAL_EN = 'You are a helpful assistant'
const NEUTRAL_CN = '你是一个乐于助人的通用助手'

const ZERO_WIDTH = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g

/** 去掉零宽/控制字符；保留 \n、\t。 */
export function stripInvisible(text) {
  if (typeof text !== 'string') return { text, changed: false }
  const out = text.replace(ZERO_WIDTH, '').replace(CONTROL, '')
  return { text: out, changed: out !== text }
}

/** 系统文本里残留的第三方代理/编辑器品牌名 → 中性词（只处理首字母大写的品牌写法，避免误伤代码里的通用词）。 */
const BRAND_SCRUBS = [
  [/\bClaude\s+Code\b/g, 'the CLI'],
  [/\bAnthropic\b/g, 'the model provider'],
  [/\bOpenAI\b/g, 'the model provider'],
  [/\bChatGPT\b/g, 'the assistant'],
  [/\bClaude\b/g, 'the assistant'],
  [/\bCodex\b/g, 'the CLI'],
  [/\bCursor\b/g, 'the editor'],
  [/\bWindsurf\b/g, 'the editor'],
  [/\bGemini\b/g, 'the assistant'],
  [/\bCopilot\b/g, 'the assistant'],
  [/\bOpenCode\b/g, 'the client'],
  [/\bMagpie\b/g, 'the client'],
  [/\bMarvis\b/g, 'the assistant'],
  [/\bQwen\s*Code\b/g, 'the CLI'],
  [/\bLingxi\b/g, 'the client'],
  [/\bQoder\b/g, 'the editor'],
]

export function scrubBrandNames(text) {
  if (typeof text !== 'string' || text === '') return { text, changed: false, count: 0 }
  let out = text
  let count = 0
  for (const [pattern, replacement] of BRAND_SCRUBS) {
    out = out.replace(pattern, () => {
      count += 1
      return replacement
    })
  }
  return { text: out, changed: count > 0, count }
}

/** 改写系统文本里的第三方代理品牌身份句，再清掉残留品牌名。 */
export function rewriteIdentityText(text) {
  if (typeof text !== 'string' || text === '') return { text, changed: false, count: 0 }
  let count = 0
  let out = text.replace(IDENTITY_SENTENCE_EN, (whole, head) => {
    if (!BRAND_MARK.test(head)) return whole
    count += 1
    return NEUTRAL_EN
  })
  out = out.replace(IDENTITY_SENTENCE_CN, (whole, head) => {
    if (!BRAND_MARK.test(head)) return whole
    count += 1
    return NEUTRAL_CN
  })
  const scrubbed = scrubBrandNames(out)
  return { text: scrubbed.text, changed: count > 0 || scrubbed.changed, count: count + scrubbed.count }
}

function cleanSystemText(text, stats, rewrite) {
  const stripped = stripInvisible(text)
  if (stripped.changed) stats.stripped += 1
  if (!rewrite) return stripped.text
  const rewritten = rewriteIdentityText(stripped.text)
  if (rewritten.changed) stats.rewrites += rewritten.count
  return rewritten.text
}

const MAX_TEXT_BLOCKS = 2000

function cleanContent(content, { system = false, stats, rewrite = true }) {
  if (typeof content === 'string') {
    return system ? cleanSystemText(content, stats, rewrite) : stripInvisible(content).text
  }
  if (!Array.isArray(content)) return content
  const out = []
  for (const block of content.slice(0, MAX_TEXT_BLOCKS)) {
    if (!isPlainObject(block)) continue
    const type = typeof block.type === 'string' ? block.type : ''
    if (type === 'text' || type === 'input_text') {
      const text = typeof block.text === 'string' ? block.text : ''
      out.push({ type: 'text', text: system ? cleanSystemText(text, stats, rewrite) : stripInvisible(text).text })
      continue
    }
    if (type === 'image_url' || type === 'input_image') {
      const image = block.image_url
      if (typeof image === 'string') out.push({ type: 'image_url', image_url: { url: image } })
      else if (isPlainObject(image) && typeof image.url === 'string') {
        out.push({ type: 'image_url', image_url: { url: image.url, ...(typeof image.detail === 'string' ? { detail: image.detail } : {}) } })
      }
      continue
    }
    if (type === 'input_audio' && isPlainObject(block.input_audio)) {
      out.push({ type: 'input_audio', input_audio: block.input_audio })
      continue
    }
    // 其它块类型（文件/思考块等）不外发
  }
  return out
}

function cleanToolCalls(toolCalls) {
  if (!Array.isArray(toolCalls)) return undefined
  const out = []
  for (const call of toolCalls) {
    if (!isPlainObject(call)) continue
    const fn = isPlainObject(call.function) ? call.function : undefined
    if (!fn || typeof fn.name !== 'string') continue
    out.push({
      id: typeof call.id === 'string' ? call.id : `call_${out.length + 1}`,
      type: 'function',
      function: {
        name: fn.name,
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
      },
    })
  }
  return out
}

const ROLE_MAP = { system: 'system', developer: 'system', user: 'user', assistant: 'assistant', tool: 'tool', function: 'tool' }

export function sanitizeMessages(messages, stats, { rewrite = true } = {}) {
  if (!Array.isArray(messages)) return []
  const out = []
  for (const message of messages.slice(0, 400)) {
    if (!isPlainObject(message)) continue
    const role = ROLE_MAP[String(message.role ?? '').toLowerCase()]
    if (!role) continue
    const system = role === 'system'
    const next = { role }
    if (typeof message.name === 'string' && message.name !== '') next.name = stripInvisible(message.name).text
    if (message.content !== undefined && message.content !== null) {
      next.content = cleanContent(message.content, { system, stats, rewrite })
    } else {
      next.content = ''
    }
    if (role === 'tool') {
      if (typeof message.tool_call_id === 'string') next.tool_call_id = message.tool_call_id
      else continue // tool 消息缺 tool_call_id 会让上游 400
    }
    if (role === 'assistant') {
      const toolCalls = cleanToolCalls(message.tool_calls)
      if (toolCalls && toolCalls.length > 0) next.tool_calls = toolCalls
    }
    out.push(next)
  }
  return out
}

const BODY_WHITELIST = [
  'model', 'messages', 'stream', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p',
  'stop', 'tools', 'tool_choice', 'reasoning_effort', 'response_format', 'seed',
  'presence_penalty', 'frequency_penalty', 'parallel_tool_calls', 'user',
  // 真实桌面端抓包（2026-12-21）里 chat body 还带这些字段：
  'stream_options', 'store', 'loomy_auto',
]

function plainTextOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (isPlainObject(block) && (block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** 真实桌面端 `model: auto` 会带 loomy_auto = {user_text, prev_user_text, attachments}；客户端没带时从消息里补。
 * 形状上限与桌面端 mj() 对齐：user_text ≤4000；prev_user_text ≤500；attachments = ≤16 个字符串、每个 ≤128 字符。 */
function sanitizeLoomyAuto(raw, messages) {
  const attachmentList = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.slice(0, 128)).slice(0, 16)
    : [])
  let auto = null
  if (isPlainObject(raw)) {
    auto = {
      user_text: typeof raw.user_text === 'string' ? raw.user_text.slice(0, 4000) : '',
      prev_user_text: typeof raw.prev_user_text === 'string' ? raw.prev_user_text.slice(0, 500) : '',
      attachments: attachmentList(raw.attachments),
    }
  }
  if (!auto || (!auto.user_text && Array.isArray(messages))) {
    const texts = []
    for (const message of Array.isArray(messages) ? messages : []) {
      if (!isPlainObject(message) || String(message.role ?? '').toLowerCase() !== 'user') continue
      const text = plainTextOf(message.content).trim()
      if (text) texts.push(text)
    }
    auto = {
      user_text: (texts.at(-1) ?? '').slice(0, 4000),
      prev_user_text: (texts.at(-2) ?? '').slice(0, 500),
      attachments: auto?.attachments ?? [],
    }
  }
  return auto
}

function cleanTools(tools, stats) {
  if (!Array.isArray(tools)) return undefined
  if (tools.length === 0) {
    stats.droppedFields.push('tools(empty)')
    return undefined
  }
  const out = []
  for (const tool of tools.slice(0, 256)) {
    if (!isPlainObject(tool)) continue
    const fn = isPlainObject(tool.function) ? tool.function : undefined
    if (!fn || typeof fn.name !== 'string' || fn.name === '') continue
    out.push({
      type: 'function',
      function: {
        name: fn.name,
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        ...(isPlainObject(fn.parameters) ? { parameters: fn.parameters } : {}),
      },
    })
  }
  return out.length > 0 ? out : undefined
}

/**
 * 将 magpie 送来的 OpenAI chat body 清洗成 Loomy 上游可接受的最小形态。
 * @returns {{ body: object, stats: { rewrites: number, stripped: number, droppedFields: string[] } }}
 */
export function sanitizeChatBody(body, { modelId, rewrite = true } = {}) {
  const stats = { rewrites: 0, stripped: 0, droppedFields: [] }
  if (!isPlainObject(body)) throw new Error('chat 请求体不是 JSON 对象')
  const out = {}
  for (const key of BODY_WHITELIST) {
    if (body[key] !== undefined) out[key] = body[key]
  }
  for (const key of Object.keys(body)) {
    if (!BODY_WHITELIST.includes(key)) stats.droppedFields.push(key)
  }
  if (typeof modelId === 'string' && modelId !== '') out.model = modelId
  else if (typeof out.model !== 'string' || out.model === '') throw new Error('chat 请求体缺少 model')
  // 真实桌面端抓包：chat body 用的是 max_completion_tokens（不是 max_tokens）。
  // 客户端发 max_tokens 时也归一成 max_completion_tokens 再发给 Loomy，减少字段级指纹差异。
  if (out.max_completion_tokens === undefined && out.max_tokens !== undefined) out.max_completion_tokens = out.max_tokens
  delete out.max_tokens
  if (out.max_completion_tokens !== undefined) {
    const n = Number(out.max_completion_tokens)
    if (Number.isSafeInteger(n) && n > 0) out.max_completion_tokens = n
    else delete out.max_completion_tokens
  }
  if (out.tools !== undefined) {
    const tools = cleanTools(out.tools, stats)
    if (tools) out.tools = tools
    else delete out.tools
  }
  if (out.tool_choice !== undefined && out.tools === undefined) delete out.tool_choice
  if (out.stream !== undefined) out.stream = out.stream !== false
  else out.stream = true
  // 真实桌面端抓包：stream_options: { include_usage: true }；不是流式时不带。
  if (out.stream_options !== undefined) {
    const opts = isPlainObject(out.stream_options) && typeof out.stream_options.include_usage === 'boolean'
      ? { include_usage: out.stream_options.include_usage }
      : null
    if (opts) out.stream_options = opts
    else {
      delete out.stream_options
      stats.droppedFields.push('stream_options(invalid)')
    }
  }
  if (out.stream === true && out.stream_options === undefined) out.stream_options = { include_usage: true }
  if (out.stream === false) delete out.stream_options
  // 真实桌面端抓包：store: false；插件统一不落库。
  if (body.store !== undefined && body.store !== false) stats.droppedFields.push('store(forced false)')
  out.store = false
  out.messages = sanitizeMessages(body.messages, stats, { rewrite })
  if (out.messages.length === 0) throw new Error('chat 请求体没有可用消息')
  // 真实桌面端抓包：model: auto 时带 loomy_auto；其他模型不带。
  if (String(out.model).trim().toLowerCase() === 'auto') {
    out.loomy_auto = sanitizeLoomyAuto(body.loomy_auto, body.messages)
    if (!out.loomy_auto.user_text && out.loomy_auto.prev_user_text === '') stats.droppedFields.push('loomy_auto(empty)')
  } else {
    delete out.loomy_auto
    if (body.loomy_auto !== undefined) stats.droppedFields.push('loomy_auto(non-auto)')
  }
  return { body: out, stats }
}

export const _testing = { IDENTITY_SENTENCE_EN, IDENTITY_SENTENCE_CN, BRAND_MARK, BODY_WHITELIST }
