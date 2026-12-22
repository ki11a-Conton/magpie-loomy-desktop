// 模型目录：与桌面端一致，先 /desktop/models（Chromium session.fetch 风格头 + Bearer，不带 token 头）
// → 回退 /models（token + Bearer，兼容老会话）→ 内置兜底。
// 行类型 chat / image / video；chat 模型带 reasoning 档位与倍率。
import { FALLBACK_CHAT_MODELS, FREE_MODEL_ID, FREE_MODEL_NAME, FREE_QWEN_MODEL_ID, FREE_QWEN_MODEL_NAME, MODEL_BASE, REASONING_EFFORTS } from './constants.mjs'
import { chromiumHeaders } from './desktop-headers.mjs'
import { clipText, isPlainObject } from './util.mjs'

const isSafeId = (id) => typeof id === 'string' && id.trim() !== '' && id.length <= 256

function rateOfName(rawName) {
  const original = String(rawName ?? '').trim()
  if (original === '') return { name: '', rateText: '', rate: undefined }
  const match = original.match(/^(.*?)\s*(?:[（(]\s*(x\s*[\d.]+)\s*[)）]|·\s*(x\s*[\d.]+))\s*$/i)
  if (!match) return { name: original, rateText: '', rate: undefined }
  const display = String(match[1] ?? '').trim()
  const rateText = String(match[2] ?? match[3] ?? '').replace(/\s+/g, '').toLowerCase()
  const rate = Number(rateText.replace(/^x/, ''))
  return { name: display || original, rateText, rate: Number.isFinite(rate) ? rate : undefined }
}

function positiveOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

const OUTPUT_CAPABILITIES = (type) => ({
  text: type === 'chat',
  image: type === 'image',
  audio: false,
  video: type === 'video',
  pdf: false,
})
const OUTPUT_MODALITIES = (type) => (type === 'image' ? ['image'] : type === 'video' ? ['video'] : ['text'])

function baseMediaModel({ id, name, type, context, output, canImage, rate, free }) {
  return {
    id,
    name,
    limit: { context: positiveOr(context, 128_000), output: positiveOr(output, 8_192) },
    tool_call: false,
    reasoning: false,
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: canImage,
      input: { text: true, image: canImage, audio: false, video: false, pdf: false },
      output: OUTPUT_CAPABILITIES(type),
    },
    modalities: { input: canImage ? ['text', 'image'] : ['text'], output: OUTPUT_MODALITIES(type) },
    options: {},
    headers: {},
    variants: {},
    status: 'active',
    release_date: '',
    ...(free ? { free: true } : {}),
    ...(rate !== undefined && rate > 0 ? { rate } : {}),
  }
}

export function buildChatModel({ id, name, context, output, image = false, efforts, defaultEffort, rate, free, toolCall = true, reasoning = true }) {
  const effortList = Array.isArray(efforts) && efforts.length > 0 ? efforts.filter((e) => typeof e === 'string' && e !== '') : REASONING_EFFORTS
  return {
    id,
    name: name || id,
    limit: { context: positiveOr(context, 128_000), output: positiveOr(output, 8_192) },
    tool_call: toolCall,
    reasoning,
    capabilities: {
      temperature: true,
      reasoning,
      attachment: Boolean(image),
      input: { text: true, image: Boolean(image), audio: false, video: false, pdf: false },
      output: OUTPUT_CAPABILITIES('chat'),
    },
    modalities: { input: image ? ['text', 'image'] : ['text'], output: ['text'] },
    options: {},
    headers: {},
    variants: reasoning ? Object.fromEntries(effortList.map((effort) => [effort, { reasoning_effort: effort }])) : {},
    ...(reasoning && typeof defaultEffort === 'string' && defaultEffort !== '' ? { defaultEffort } : {}),
    status: 'active',
    release_date: '',
    ...(free ? { free: true } : {}),
    ...(rate !== undefined && rate > 0 ? { rate } : {}),
  }
}

/** 免费通道虚拟模型（purpose 0 积分全量 chat：assistant.completion → spark-x2.6）。 */
export function freeChatModel() {
  return buildChatModel({
    id: FREE_MODEL_ID,
    name: FREE_MODEL_NAME,
    context: 1_048_576,
    output: 131_072,
    toolCall: false,
    reasoning: false,
    free: true,
  })
}

/** 免费通道虚拟模型（purpose 0 积分全量 chat：assistant.asr-correct → qwen3.8-flash）。 */
export function freeQwenModel() {
  return buildChatModel({
    id: FREE_QWEN_MODEL_ID,
    name: FREE_QWEN_MODEL_NAME,
    context: 1_000_000,
    output: 131_072,
    toolCall: false,
    reasoning: false,
    free: true,
  })
}

/** 在模型表里挂上免费通道虚拟模型（不修改传入对象）。 */
export function withFreeModel(models) {
  const out = { ...(models && typeof models === 'object' ? models : {}) }
  out[FREE_MODEL_ID] = freeChatModel()
  out[FREE_QWEN_MODEL_ID] = freeQwenModel()
  return out
}

/** 内置兜底目录（未登录/线上目录不可用时的 config 默认值）。 */
export function fallbackModels() {
  const out = {}
  for (const [id, meta] of Object.entries(FALLBACK_CHAT_MODELS)) {
    const { rate } = rateOfName(meta.name)
    out[id] = buildChatModel({
      id,
      name: meta.name,
      context: meta.context,
      output: meta.output,
      image: Boolean(meta.image),
      rate,
      free: rate === 0,
    })
  }
  out[FREE_MODEL_ID] = freeChatModel()
  out[FREE_QWEN_MODEL_ID] = freeQwenModel()
  return out
}

function rowsOf(payload) {
  if (Array.isArray(payload)) return payload
  if (isPlainObject(payload?.data)) {
    if (Array.isArray(payload.data)) return payload.data
    if (Array.isArray(payload.data.data)) return payload.data.data
    if (Array.isArray(payload.data.list)) return payload.data.list
  }
  if (Array.isArray(payload?.data)) return payload.data
  return []
}

/** /api/v1/models（hub 与社区插件实测的 OpenAI 风格目录）。 */
export function normalizeGatewayModels(payload) {
  const rows = rowsOf(payload)
  const models = {}
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!isSafeId(id)) continue
    const caps = isPlainObject(row.capabilities) ? row.capabilities : {}
    const lowerList = (value) => (Array.isArray(value) ? value.map((x) => String(x).toLowerCase()) : [])
    const outputs = lowerList(caps.output_modalities ?? row.output_modalities ?? row.outputTypes ?? row.output_types)
    const inputs = lowerList(caps.input_modalities ?? row.input_modalities ?? row.inputTypes ?? row.input_types)
    // 线上 /models 的 type 把 Seedance 视频模型也标成 chat；以 capabilities.output_modalities 为准：
    // text → chat，image → image，video → video；都没有时才回退 row.type。
    const typeRaw = typeof row.type === 'string' && row.type.trim() !== '' ? row.type.trim().toLowerCase() : 'chat'
    const type = outputs.includes('text')
      ? 'chat'
      : outputs.includes('image')
        ? 'image'
        : outputs.includes('video')
          ? 'video'
          : (['chat', 'image', 'video'].includes(typeRaw) ? typeRaw : 'chat')
    const parsed = rateOfName(row.name ?? id)
    const name = parsed.rateText ? `${parsed.name} · ${parsed.rateText}` : parsed.name
    const canImage = inputs.includes('image') || caps.vision === true
    const context = Number(row.context_length ?? row.context_window ?? row.contextWindow ?? row.context)
    const outputTokens = Number(row.max_output_tokens ?? row.max_completion_tokens ?? row.outputTokenLimit)
    const contextLen = Number.isFinite(context) && context > 0 ? context : undefined
    const outputLen = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : undefined
    if (type === 'image' || type === 'video') {
      models[id] = baseMediaModel({
        id, name, type, context: contextLen, output: outputLen, canImage, rate: parsed.rate, free: row.is_free === true,
      })
      continue
    }
    const effortsRaw = Array.isArray(row.reasoning_efforts)
      ? row.reasoning_efforts
      : Array.isArray(caps.reasoning_efforts)
        ? caps.reasoning_efforts
        : Array.isArray(row.reasoningEfforts)
          ? row.reasoningEfforts
          : undefined
    const efforts = Array.isArray(effortsRaw) ? effortsRaw.filter((e) => typeof e === 'string' && e !== '') : undefined
    const defaultEffort = typeof row.default_reasoning_effort === 'string'
      ? row.default_reasoning_effort
      : (typeof row.defaultEffort === 'string' ? row.defaultEffort : undefined)
    // capabilities.reasoning === false 的模型（如 spark-x2.6）绝不能挂推理档位；
    // 只有明确 reasoning=true 或提供了 reasoning_efforts 才视为推理模型。
    const capReasoning = typeof caps.reasoning === 'boolean' ? caps.reasoning : (typeof row.reasoning === 'boolean' ? row.reasoning : undefined)
    const reasoning = capReasoning === true || (capReasoning === undefined && efforts !== undefined && efforts.length > 0)
    const toolCall = typeof caps.function_calling === 'boolean'
      ? caps.function_calling
      : (row.tool_call !== false)
    models[id] = buildChatModel({
      id,
      name,
      context: contextLen,
      output: outputLen,
      image: canImage,
      efforts: reasoning ? (efforts ?? REASONING_EFFORTS) : [],
      defaultEffort,
      rate: parsed.rate,
      free: row.is_free === true || parsed.rate === 0,
      reasoning,
      toolCall,
    })
  }
  return models
}

/** /api/v1/desktop/models（桌面端官方目录，协议字段更全）。 */
export function normalizeDesktopModels(payload) {
  const rows = rowsOf(payload)
  const models = {}
  for (const row of rows) {
    if (!isPlainObject(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!isSafeId(id)) continue
    const caps = isPlainObject(row.capabilities) ? row.capabilities : {}
    const lowerList = (value) => (Array.isArray(value) ? value.map((x) => String(x).toLowerCase()) : [])
    // 真实 2.0.2 /desktop/models 行没有 outputTypes/inputTypes，类型/模态在 capabilities.*_modalities；
    // 仍兼容旧的 output_types/input_types（测试与早期接口）。
    const outputs = lowerList(caps.output_modalities ?? row.output_modalities ?? row.outputTypes ?? row.output_types)
    const inputs = lowerList(caps.input_modalities ?? row.input_modalities ?? row.inputTypes ?? row.input_types)
    const typeRaw = typeof row.type === 'string' && row.type.trim() !== '' ? row.type.trim().toLowerCase() : 'chat'
    // 真实视频模型（Seedance）的 type 写成 chat、output_modalities=["video"]；以输出模态为准。
    const type = outputs.includes('text')
      ? 'chat'
      : outputs.includes('image')
        ? 'image'
        : outputs.includes('video')
          ? 'video'
          : (['chat', 'image', 'video'].includes(typeRaw) ? typeRaw : 'chat')
    const parsed = rateOfName(row.name ?? id)
    const name = parsed.rateText ? `${parsed.name} · ${parsed.rateText}` : parsed.name
    const displayMultiplier = Number(row.display_multiplier ?? row.displayMultiplier)
    const rate = parsed.rate ?? (Number.isFinite(displayMultiplier) && displayMultiplier > 0 ? displayMultiplier : undefined)
    const canImage = inputs.includes('image') || caps.vision === true
    const context = Number(row.contextWindow ?? row.context_length ?? row.context_window ?? row.contextWindow ?? row.context)
    const outputTokens = Number(row.outputTokenLimit ?? row.max_output_tokens ?? row.max_tokens ?? row.output_token_limit)
    const contextLen = Number.isFinite(context) && context > 0 ? context : undefined
    const outputLen = Number.isFinite(outputTokens) && outputTokens > 0 ? outputTokens : undefined
    const imagePricing = isPlainObject(row.image_pricing) ? row.image_pricing : null
    const tokenPricing = isPlainObject(row.token_pricing) ? row.token_pricing : null
    const free = row.is_free === true || parsed.rate === 0
    if (type === 'image' || type === 'video') {
      models[id] = baseMediaModel({ id, name, type, context: contextLen, output: outputLen, canImage, rate, free })
      if (imagePricing) models[id].imagePricing = imagePricing
      if (tokenPricing) models[id].tokenPricing = tokenPricing
      continue
    }
    const effortsRaw = Array.isArray(row.reasoning_efforts)
      ? row.reasoning_efforts
      : Array.isArray(caps.reasoning_efforts)
        ? caps.reasoning_efforts
        : Array.isArray(row.reasoningEfforts)
          ? row.reasoningEfforts
          : undefined
    const efforts = Array.isArray(effortsRaw) ? effortsRaw.filter((e) => typeof e === 'string' && e !== '') : undefined
    const defaultEffort = typeof row.default_reasoning_effort === 'string'
      ? row.default_reasoning_effort
      : (typeof row.defaultEffort === 'string' ? row.defaultEffort : undefined)
    const capReasoning = typeof caps.reasoning === 'boolean' ? caps.reasoning : (typeof row.reasoning === 'boolean' ? row.reasoning : undefined)
    const reasoning = capReasoning === true || (capReasoning === undefined && efforts !== undefined && efforts.length > 0)
    const toolCall = typeof caps.function_calling === 'boolean' ? caps.function_calling : (row.tool_call !== false)
    models[id] = buildChatModel({
      id,
      name,
      context: contextLen,
      output: outputLen,
      image: canImage,
      efforts: reasoning ? (efforts ?? REASONING_EFFORTS) : [],
      defaultEffort,
      rate,
      free,
      reasoning,
      toolCall,
    })
    if (tokenPricing) models[id].tokenPricing = tokenPricing
    if (imagePricing) models[id].imagePricing = imagePricing
  }
  return models
}
export function hasModels(models) {
  return isPlainObject(models) && Object.keys(models).length > 0
}

async function getJson(fetchImpl, url, headers, signal, timeoutMs = 30_000) {
  const signals = []
  if (signal) signals.push(signal)
  signals.push(AbortSignal.timeout(timeoutMs))
  const response = await fetchImpl(url, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals),
  })
  const text = await response.text().catch(() => '')
  let payload
  try { payload = JSON.parse(text) } catch { payload = undefined }
  return { response, text, payload }
}

/**
 * 拉取线上目录；全部失败返回 { models: fallback, source: 'fallback' }。
 * 如果拿不到模型会话（access 为空）直接返回 fallback。
 */
export async function fetchModelCatalog({ auth, fetchImpl = fetch, signal, log = () => {} } = {}) {
  const token = typeof auth?.access === 'string' ? auth.access.trim() : ''
  if (!token) return { models: fallbackModels(), source: 'fallback' }
  const base = String(auth?.modelBaseUrl || MODEL_BASE).replace(/\/+$/, '')
  const errors = []
  const spoofKey = auth?.userId || auth?.accountId || ''
  // 桌面端源码：GET <base>/desktop/models，headers 仅 Accept: application/json + Authorization: Bearer（session.fetch）。
  try {
    const { response, payload } = await getJson(fetchImpl, `${base}/desktop/models`, chromiumHeaders({
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    }, { spoofKey }), signal)
    if (response.ok) {
      const models = normalizeDesktopModels(payload)
      if (hasModels(models)) return { models, source: 'desktop/models' }
      errors.push('/desktop/models 返回空目录')
    } else {
      errors.push(`/desktop/models HTTP ${response.status}`)
    }
  } catch (error) {
    errors.push(`/desktop/models ${clipText(error?.message ?? error, 120)}`)
  }
  // 回退：OpenAI 风格 /models（部分会话只认 token 头；桌面端不用它，仅作兼容）。
  try {
    const { response, payload } = await getJson(fetchImpl, `${base}/models`, chromiumHeaders({
      Accept: 'application/json',
      token,
      Authorization: `Bearer ${token}`,
    }, { spoofKey }), signal)
    if (response.ok) {
      const models = normalizeGatewayModels(payload)
      if (hasModels(models)) return { models, source: 'models' }
      errors.push('/models 返回空目录')
    } else {
      errors.push(`/models HTTP ${response.status}`)
    }
  } catch (error) {
    errors.push(`/models ${clipText(error?.message ?? error, 120)}`)
  }
  log(`[loomy-desktop] 模型目录读取失败，使用兜底清单：${errors.join('；')}`)
  return { models: fallbackModels(), source: 'fallback', errors }
}

export const _internal = { rateOfName, rowsOf, isSafeId, OUTPUT_CAPABILITIES, OUTPUT_MODALITIES }
