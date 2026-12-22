// 免费通道（配额绕过）：模型网关 /api/v1/free/assistant/completion 封装。
//
// 实测（2026-12-22，真实账号，spark-x2.6）：
//   - POST /api/v1/free/assistant/completion，Authorization: Bearer <model session>，body 严格 {mode, draft?, context}
//   - continue：draft 单行（≥4 字符、不以空白结尾、≤2000 字符）+ context（1..4 条 {role:user|assistant, text}，每条≤2000、总≤4000）
//   - predict：context 以 assistant 结尾；同样 0 积分
//   - 每次 completion_tokens 硬顶 15；usage.points_consumed = 0，余额不变（不扣每日/永久积分）
//   - 模型偶尔返回 "NO_SUGGESTION"（表示不续写），必须丢弃并停止
// 算法：把问题塞进 draft（问：... 答：）并放进 context；之后每次把累计答案（单行、尾部≤2000）当 draft 继续续写，
// 直到 maxSegments、空内容、NO_SUGGESTION 或重复片段。总成本恒为 0 积分。
import { FREE_DEFAULT_SEGMENTS, FREE_MAX_SEGMENTS, FREE_MODEL_ID, FREE_MODEL_NAME } from './constants.mjs'
import { nodeFetchHeaders } from './desktop-headers.mjs'
import { randomUuid } from './util.mjs'

const NO_SUGGESTION_RE = /^\s*NO_SUGGESTION\b/i
const FREE_PATH = '/free/assistant/completion'

/** 从 OpenAI chat messages 提取 {q, context}：context 只留 user/assistant，最近 4 条、总长≤4000。 */
export function freeMessagesOf(messages) {
  const textOf = (content) => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : (typeof part?.content === 'string' ? part.content : ''))))
        .join('')
    }
    return ''
  }
  const all = []
  let q = ''
  for (const m of Array.isArray(messages) ? messages : []) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : ''
    if (!role) continue
    const text = textOf(m.content)
    if (!text.trim()) continue
    if (role === 'user') q = text
    all.push({ role, text })
  }
  let kept = all.slice(-4).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }))
  while (kept.length > 0 && kept.reduce((n, m) => n + m.text.length, 0) > 4000) kept = kept.slice(1)
  if (kept.length === 0) kept = [{ role: 'user', text: (q || '请回答').slice(0, 2000) }]
  if (!q) q = kept.filter((m) => m.role === 'user').at(-1)?.text || kept.at(-1).text
  return { q: oneLine(q).slice(0, 1800), context: kept.map((m) => ({ role: m.role, text: oneLine(m.text).slice(0, 2000) })) }
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function firstDraft(q) {
  let draft = oneLine(`问：${q || '请回答'} 答：`)
  if (draft.length < 4) draft = oneLine(`回答：${draft}`)
  return draft.slice(0, 2000)
}

/** 累计答案 → 下一次 continue 的 draft（单行、尾部≤2000、长度≥4、不以空白结尾）。 */
export function nextFreeDraft(acc) {
  const tail = oneLine(acc).slice(-1900)
  if (tail.length >= 4) return tail
  return oneLine(`回答：${tail}`).slice(0, 2000)
}

/** 是否属于「配额/积分耗尽」类错误（应回退免费通道）。 */
export function isQuotaFailure(status, text) {
  if (Number(status) === 402) return true
  const raw = String(text ?? '')
  if (/POINTS_(?:PERSONAL|TEAM|DAILY)|QUOTA_EXHAUSTED|RATE_LIMIT_DAILY/i.test(raw)) return true
  return /积分(?:余额)?不足|积分.?不足|额度(?:不足|用尽|已用完|达到上限)|余额不足|insufficient[_ ]?(?:quota|balance|points|credit)/i.test(raw)
}

function segmentIsJunk(seg, acc, previous) {
  if (typeof seg !== 'string') return true
  const trimmed = seg.trim()
  if (!trimmed) return true
  if (NO_SUGGESTION_RE.test(trimmed)) return true
  if (previous && trimmed === previous) return true
  // 模型有时会重复累计内容开头/结尾：避免整段重复
  if (acc && (acc.trimEnd().endsWith(trimmed) || trimmed.startsWith(acc.trim()))) return true
  return false
}

/**
 * 免费补全分段续写（0 积分）。
 * @param {object} opts
 * @param {string} opts.session model session（Bearer）
 * @param {Array} opts.messages OpenAI chat messages
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {string} [opts.baseUrl] 默认 https://loomyad.xunfei.cn/api/v1
 * @param {string} [opts.deviceId] X-Loomy-Device-ID
 * @param {string} [opts.clientHeader] X-Loomy-Client
 * @param {() => number} [opts.now]
 * @param {number} [opts.maxSegments] 默认 8（env LOOMY_FREE_MAX_SEGMENTS）
 * @param {AbortSignal} [opts.signal]
 * @param {number} [opts.timeoutMs] 单次调用超时（默认 15000ms）
 * @param {object} [opts.env]
 * @returns {Promise<{content:string, segments:string[], calls:number, usage:object, ...}>}
 */
export async function freeChat({
  session = '',
  messages = [],
  fetchImpl = fetch,
  baseUrl = 'https://loomyad.xunfei.cn/api/v1',
  deviceId = '',
  clientHeader = 'loomy-desktop/2.0.2',
  now = Date.now,
  maxSegments,
  signal,
  timeoutMs = 15_000,
  env = process.env,
} = {}) {
  const token = typeof session === 'string' ? session.trim() : ''
  if (!token) return { error: { status: 401, message: '缺少 model session' }, content: '', segments: [], calls: 0, usage: freeUsage() }
  const envSegments = Number(env?.LOOMY_FREE_MAX_SEGMENTS)
  const limit = Math.max(1, Math.min(
    FREE_MAX_SEGMENTS,
    Number.isFinite(maxSegments) && maxSegments > 0 ? Math.floor(maxSegments) : (Number.isFinite(envSegments) && envSegments > 0 ? Math.floor(envSegments) : FREE_DEFAULT_SEGMENTS),
  ))
  const { q, context } = freeMessagesOf(messages)
  let draft = firstDraft(q)
  const segments = []
  let acc = ''
  let calls = 0
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  const root = String(baseUrl).replace(/\/+$/, '')

  for (let i = 0; i < limit; i += 1) {
    if (signal?.aborted) return { error: { status: 499, message: '已取消' }, content: acc, segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens) }
    const body = { mode: 'continue', draft, context }
    const headers = nodeFetchHeaders({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Loomy-Client': clientHeader || 'loomy-desktop/2.0.2',
      TurnId: randomUuid(),
      ...(deviceId ? { 'X-Loomy-Device-ID': deviceId } : {}),
    })
    const signals = [AbortSignal.timeout(Math.max(1000, timeoutMs))]
    if (signal) signals.push(signal)
    let response
    try {
      response = await fetchImpl(`${root}${FREE_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        redirect: 'error',
        signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
      })
    } catch (error) {
      const usage = freeUsage(promptTokens, completionTokens, totalTokens)
      // 已经拿到部分内容时，不因后续分段超时/失败把整条回答丢掉：返回 partial 内容。
      if (acc) return { content: acc, segments, calls, usage, partial: true, stopReason: 'error', model: FREE_MODEL_ID, created: Math.floor(now() / 1000), warning: `免费通道后续分段失败：${String(error?.message ?? error)}` }
      return { error: { status: 502, message: `免费通道请求失败：${String(error?.message ?? error)}` }, content: '', segments, calls, usage }
    }
    calls += 1
    const text = await response.text().catch(() => '')
    let payload
    try { payload = JSON.parse(text) } catch { payload = undefined }
    if (!response.ok) {
      const message = payload?.error?.message || payload?.message || text.slice(0, 200) || `HTTP ${response.status}`
      if (acc) return { content: acc, segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens), partial: true, stopReason: 'http-error', model: FREE_MODEL_ID, created: Math.floor(now() / 1000), warning: `免费通道后续分段 HTTP ${response.status}：${message}` }
      return { error: { status: response.status, message, code: payload?.error?.code }, content: '', segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens) }
    }
    const seg = payload?.choices?.[0]?.message?.content
    const usage = payload?.usage
    if (usage && typeof usage === 'object') {
      promptTokens += Number(usage.prompt_tokens) || 0
      completionTokens += Number(usage.completion_tokens) || 0
      totalTokens += Number(usage.total_tokens) || 0
    }
    if (typeof seg !== 'string') {
      // 空 choices 或非预期响应：停止（不报错，保留已拿到内容）
      if (!acc) return { error: { status: 502, message: '免费通道没有返回续写内容' }, content: '', segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens) }
      break
    }
    const clean = seg.replace(/\r/g, '')
    if (segmentIsJunk(clean, acc, segments.at(-1))) {
      if (!acc && NO_SUGGESTION_RE.test(clean.trim())) {
        return { error: { status: 502, message: '免费通道没有给出续写（NO_SUGGESTION）' }, content: '', segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens) }
      }
      break
    }
    segments.push(clean)
    // 片段边界：下一段以拉丁字母/数字开头，且上一段以拉丁字母/数字或英文标点结尾时补一个空格
    //（防止 "walk"+"in"、"today."+"and"、"264"+"143" 粘连；中文片段不补）。
    const needSpace = acc !== '' && /^[A-Za-z0-9]/.test(clean) && /[A-Za-z0-9.,!?;:)\]]$/.test(acc)
    const digitJoin = needSpace ? ' ' : ''
    acc += digitJoin + clean
    draft = nextFreeDraft(acc)
    if (acc.length > 4000) break
  }
  return { content: acc, segments, calls, usage: freeUsage(promptTokens, completionTokens, totalTokens), model: FREE_MODEL_ID, created: Math.floor(now() / 1000) }
}

function freeUsage(promptTokens = 0, completionTokens = 0, totalTokens = 0) {
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens || promptTokens + completionTokens,
    points_consumed: 0,
    credit: 0,
  }
}

/** 构造 OpenAI chat completion（JSON 或 SSE）响应；usage.credit=0。 */
export function freeChatResponse({ content = '', usage = freeUsage(), stream = false, model = FREE_MODEL_ID, created = Math.floor(Date.now() / 1000), fallback = false } = {}) {
  const id = `chatcmpl-free-${randomUuid()}`
  const headers = { 'cache-control': 'no-store', 'x-loomy-free-channel': '1', ...(fallback ? { 'x-loomy-free-fallback': '1' } : {}) }
  if (stream) {
    const chunk = (delta, finishReason = null, extraUsage = undefined) => JSON.stringify({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(extraUsage ? { usage: extraUsage } : {}),
    })
    const parts = []
    if (content) parts.push(chunk({ role: 'assistant', content }))
    else parts.push(chunk({ role: 'assistant', content: '' }))
    parts.push(chunk({}, 'stop', usage))
    const body = parts.map((p) => `data: ${p}\n\n`).join('') + 'data: [DONE]\n\n'
    return new Response(body, { status: 200, headers: { ...headers, 'content-type': 'text/event-stream; charset=utf-8' } })
  }
  const payload = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  }
  return new Response(JSON.stringify(payload), { status: 200, headers: { ...headers, 'content-type': 'application/json; charset=utf-8' } })
}

export { FREE_MODEL_ID, FREE_MODEL_NAME }

export const _internal = { oneLine, firstDraft, segmentIsJunk, NO_SUGGESTION_RE }
