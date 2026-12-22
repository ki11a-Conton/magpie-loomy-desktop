// Node sidecar 客户端：在 Bun 插件里提供 drop-in fetch，把请求经本机 Node 24 发出。
// 仅原型；不属于插件代码。
//
// 设计要点：
//  - 懒启动、常驻、空闲退出；Node 不可用/启动失败 → 直接回退 Bun fetch（不改变现有行为）。
//  - 桥只在 127.0.0.1 随机端口监听，请求需带随机 token。
//  - 不自动重放“可能已发往上游”的请求（避免重复扣积分）；仅在桥未建立连接时重启一次。
//  - 保留 AbortSignal、流式响应（SSE）、429 头、二进制的透传。
//  - 若宿主环境有 HTTP(S)_PROXY/ALL_PROXY，给 Node 子进程加 NODE_USE_ENV_PROXY=1，保持 Bun fetch 现有的 env 代理行为。
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const SERVER_PATH = fileURLToPath(new URL('./sidecar-server.mjs', import.meta.url))
const DEFAULT_IDLE_MS = 5 * 60 * 1000
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

function envGet(env, name) {
  if (!env) return undefined
  if (env[name] !== undefined) return env[name]
  const lower = name.toLowerCase()
  for (const k of Object.keys(env)) if (k.toLowerCase() === lower) return env[k]
  return undefined
}

function probeNode(exe, env) {
  try {
    const r = spawnSync(exe, ['-p', 'JSON.stringify(process.versions)'], {
      timeout: 4000, encoding: 'utf8', env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (r.status !== 0 || !r.stdout) return null
    const v = JSON.parse(r.stdout.trim())
    const major = Number(String(v.node || '').split('.')[0])
    if (!Number.isFinite(major) || major < 18) return null
    return {
      path: exe,
      node: v.node,
      openssl: v.openssl,
      undici: v.undici,
      tier: major === 24 ? 'node24' : `node${major}`,
      exactDesktopRange: major === 24 && v.undici === '7.21.0',
    }
  } catch { return null }
}

/**
 * 查找可用的系统 Node。
 * 优先级：LOOMY_DESKTOP_NODE 显式指定（'0'/'off' 禁用）→ PATH → 常见安装目录。
 */
export function findNodeRuntime({ env = process.env, platform = process.platform } = {}) {
  const override = envGet(env, 'LOOMY_DESKTOP_NODE')
  if (override !== undefined && override !== '') {
    const v = String(override).trim()
    if (['0', 'off', 'none', 'false'].includes(v.toLowerCase())) return { disabled: true, source: 'env-disabled' }
    const info = probeNode(v, env)
    return info ? { ...info, source: 'env' } : { unavailable: true, source: 'env-invalid', tried: [v] }
  }
  const tried = []
  const candidates = []
  const pathVar = envGet(env, 'PATH') || ''
  const names = platform === 'win32' ? ['node.exe', 'node'] : ['node']
  for (const dir of String(pathVar).split(path.delimiter)) {
    if (!dir) continue
    for (const name of names) candidates.push(path.join(dir.replace(/^"|"$/g, ''), name))
  }
  if (platform === 'win32') {
    const pf = envGet(env, 'ProgramFiles') || 'C:\\Program Files'
    const lad = envGet(env, 'LOCALAPPDATA') || ''
    candidates.push(path.join(pf, 'nodejs', 'node.exe'))
    if (lad) candidates.push(path.join(lad, 'Programs', 'nodejs', 'node.exe'))
  } else {
    candidates.push('/usr/local/bin/node', '/opt/homebrew/bin/node', '/usr/bin/node')
  }
  const seen = new Set()
  for (const c of candidates) {
    const key = c.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tried.push(c)
    if (!fs.existsSync(c)) continue
    const info = probeNode(c, env)
    if (info) return { ...info, source: 'path' }
  }
  return { unavailable: true, source: 'not-found', tried: tried.slice(0, 12) }
}

function headerPairs(headers) {
  if (!headers) return []
  if (Array.isArray(headers)) return headers.map(([k, v]) => [String(k), String(v)])
  if (typeof headers.entries === 'function') return [...headers].map(([k, v]) => [String(k), String(v)])
  return Object.entries(headers).map(([k, v]) => [String(k), String(v)])
}

function encodeBody(body) {
  if (body === undefined || body === null) return { body: null, bodyEncoding: 'utf8' }
  if (typeof body === 'string') return { body, bodyEncoding: 'utf8' }
  if (body instanceof Uint8Array) return { body: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('base64'), bodyEncoding: 'base64' }
  if (body instanceof ArrayBuffer) return { body: Buffer.from(body).toString('base64'), bodyEncoding: 'base64' }
  return { unsupported: true }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * @param {object} [opts]
 * @param {object} [opts.env]
 * @param {(line:string)=>void} [opts.log]
 * @param {number} [opts.idleMs]
 * @param {typeof fetch} [opts.fallback]   Node 不可用/桥启动失败时的兜底 fetch（默认全局 fetch）
 * @param {boolean} [opts.fallbackOnStartFailure]
 */
export function createNodeSidecarFetch({ env = process.env, log = () => {}, idleMs = DEFAULT_IDLE_MS, fallback = globalThis.fetch, nodeInfo } = {}) {
  const info = nodeInfo === undefined ? findNodeRuntime({ env }) : nodeInfo
  const available = Boolean(info && info.path)
  const stats = { requests: 0, fallbacks: 0, restarts: 0, bridgeErrors: 0, readyMs: null, totalBridgeMs: 0 }
  let child = null
  let ready = null       // { port, token, tokenHeader, startedAt }
  let starting = null
  let stderrTail = ''
  let closed = false
  let tokenHeader = null

  function resetChild() {
    try { if (child && child.exitCode === null) child.kill() } catch {}
    child = null
    ready = null
    starting = null
    stderrTail = ''
  }

  async function ensureStarted() {
    if (ready) return ready
    if (!available || closed) throw Object.assign(new Error('node sidecar unavailable'), { code: 'BRIDGE_UNAVAILABLE' })
    if (starting) return starting
    starting = (async () => {
      const t0 = performance.now()
      const childEnv = { ...env }
      const hasProxy = envGet(env, 'HTTPS_PROXY') || envGet(env, 'https_proxy') || envGet(env, 'HTTP_PROXY') || envGet(env, 'http_proxy') || envGet(env, 'ALL_PROXY') || envGet(env, 'all_proxy')
      if (hasProxy && envGet(env, 'NODE_USE_ENV_PROXY') === undefined) childEnv.NODE_USE_ENV_PROXY = '1'
      const proc = spawn(info.path, [SERVER_PATH, String(idleMs)], {
        env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      })
      child = proc
      stderrTail = ''
      const lineReady = await new Promise((resolve, reject) => {
        let buffer = ''
        let settled = false
        const timer = setTimeout(() => { if (!settled) { settled = true; reject(new Error('sidecar start timeout')) } }, 6000)
        const finish = (fn, arg) => { if (settled) return; settled = true; clearTimeout(timer); fn(arg) }
        proc.stdout.setEncoding('utf8')
        proc.stdout.on('data', (chunk) => {
          buffer += chunk
          for (;;) {
            const i = buffer.indexOf('\n')
            if (i < 0) break
            const line = buffer.slice(0, i).trim()
            buffer = buffer.slice(i + 1)
            if (!line) continue
            try {
              const msg = JSON.parse(line)
              if (msg.ready && msg.port && msg.token) { finish(resolve, msg); return }
            } catch { /* 忽略非 JSON 输出 */ }
          }
          if (buffer.length > 65536) buffer = buffer.slice(-4096)
        })
        proc.stderr.setEncoding('utf8')
        proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4096) })
        proc.once('error', (err) => finish(reject, err))
        proc.once('exit', (code, signal) => finish(reject, new Error(`sidecar exited before ready (code=${code} signal=${signal}) ${stderrTail.slice(-300)}`)))
      }).catch((error) => {
        try { proc.kill() } catch {}
        if (child === proc) { child = null; ready = null }
        throw error
      })
      tokenHeader = `x-loomy-bridge-token`
      ready = { port: lineReady.port, token: lineReady.token, startedAt: Date.now(), versions: lineReady.versions }
      stats.readyMs = Math.round(performance.now() - t0)
      log(`[loomy-desktop] node sidecar ready (${info.node}, openssl ${info.openssl}, undici ${info.undici}) in ${stats.readyMs}ms on 127.0.0.1:${ready.port}`)
      // 子进程退出清理；stderr 保留尾部供排错（不打印请求内容）。
      proc.once('exit', (code, signal) => {
        if (child === proc) { child = null; ready = null; starting = null }
        if (code && code !== 0 && !closed) log(`[loomy-desktop] node sidecar exited (code=${code} signal=${signal}) ${stderrTail.slice(-300)}`)
      })
      proc.stderr.on('data', (chunk) => { if (String(chunk).trim()) log(`[loomy-desktop] node sidecar: ${String(chunk).trim().slice(0, 300)}`) })
      return ready
    })()
    try { return await starting } finally { starting = null }
  }

  async function localFetch(payload, outerSignal, attempt = 0) {
    const r = await ensureStarted()
    if (outerSignal?.aborted) throw outerSignal.reason ?? new DOMException('Aborted', 'AbortError')
    const ac = new AbortController()
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      outerSignal?.removeEventListener('abort', onAbort)
    }
    // 关键：headers 到达后监听器仍保留；流中 abort 时 ac.abort() 会关闭到侧车的连接，侧车据此中止上游 fetch。
    const onAbort = () => {
      cleanup()
      ac.abort(outerSignal.reason)
    }
    outerSignal?.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await fetch(`http://127.0.0.1:${r.port}/fetch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [tokenHeader]: r.token },
        body: JSON.stringify(payload),
        signal: ac.signal,
      })
      if (res.status === 502 && res.headers.get('x-loomy-bridge-error') === '1') {
        let detail = { error: {} }
        try { detail = await res.json() } catch {}
        cleanup()
        const e = new Error(detail?.error?.message || 'node sidecar bridge error')
        e.name = detail?.error?.name || 'BridgeError'
        e.code = detail?.error?.code || 'BRIDGE_ERROR'
        e.bridge = true
        stats.bridgeErrors += 1
        throw e
      }
      const headers = new Headers()
      for (const [name, value] of res.headers) {
        const lower = name.toLowerCase()
        if (HOP_BY_HOP.has(lower) || lower.startsWith('x-loomy-bridge-')) continue
        headers.append(name, value)
      }
      const status = res.status
      if (status === 204 || status === 304 || !res.body) {
        cleanup()
        return new Response(null, { status, statusText: res.statusText, headers })
      }
      // 透传响应流，并在流结束/取消时移除 abort 监听器。
      const pass = new TransformStream({ flush() { cleanup() }, cancel() { cleanup() } })
      return new Response(res.body.pipeThrough(pass), { status, statusText: res.statusText, headers })
    } catch (error) {
      cleanup()
      if (outerSignal?.aborted) throw outerSignal.reason ?? error
      // 仅当桥连接本身失败（请求没可能到达上游）时重启重试一次。
      const msg = String(error?.cause?.code || error?.code || error?.message || error)
      const connFailed = /ECONNREFUSED|ECONNRESET|Unable to connect|FailedToOpenSocket|ConnectionRefused|socket connection was closed/i.test(msg) && !error?.bridge && !(error?.code || '').startsWith('BRIDGE_')
      if (connFailed && attempt === 0 && !closed) {
        stats.restarts += 1
        log(`[loomy-desktop] node sidecar connection issue (${msg.slice(0, 80)}), restarting once`)
        resetChild()
        return localFetch(payload, outerSignal, attempt + 1)
      }
      throw error
    }
  }

  async function nodeFetch(input, init = {}) {
    if (!available || closed) {
      if (!fallback) throw Object.assign(new Error('node sidecar unavailable and no fallback'), { code: 'BRIDGE_UNAVAILABLE' })
      stats.fallbacks += 1
      return fallback(input, init)
    }
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url
    const method = String(init.method || 'GET').toUpperCase()
    const encoded = encodeBody(init.body)
    if (encoded.unsupported) {
      if (!fallback) throw new Error('unsupported body type for sidecar')
      stats.fallbacks += 1
      return fallback(input, init)
    }
    let pairs = headerPairs(init.headers)
    // 不把 hop-by-hop 头交给 Node fetch；其余按原顺序。
    pairs = pairs.filter(([k]) => !HOP_BY_HOP.has(k.toLowerCase()) && !k.toLowerCase().startsWith('x-loomy-bridge-'))
    const payload = {
      url: String(url),
      method,
      headers: pairs,
      body: encoded.body,
      bodyEncoding: encoded.bodyEncoding,
      redirect: ['manual', 'follow', 'error'].includes(init.redirect) ? init.redirect : 'manual',
    }
    const t0 = performance.now()
    stats.requests += 1
    try {
      const res = await localFetch(payload, init.signal)
      if (url) { try { Object.defineProperty(res, 'url', { value: String(url) }) } catch {} }
      return res
    } catch (error) {
      // 桥启动失败（Node 不可执行、启动超时等）且尚未发出任何请求：安全回退到 Bun fetch。
      if (!error?.bridge && attemptSafeStartFailure()) {
        if (fallback) {
          stats.fallbacks += 1
          log(`[loomy-desktop] node sidecar start failed (${String(error?.message || error).slice(0, 120)}), falling back to Bun fetch`)
          return fallback(input, init)
        }
      }
      throw error
    } finally {
      stats.totalBridgeMs += performance.now() - t0
    }
  }

  function attemptSafeStartFailure() { return ready === null || child === null }

  return {
    fetch: nodeFetch,
    info,
    available,
    stats,
    ensureStarted,
    close: async () => {
      closed = true
      const proc = child
      resetChild()
      if (proc && proc.exitCode === null) {
        try { proc.stdin.end() } catch {}
        proc.kill()
        await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(1500)])
      }
    },
    _killChildForTest: () => { try { child?.kill() } catch {} },
    _debug: () => ({ ready: ready ? { port: ready.port, startedAt: ready.startedAt } : null }),
  }
}
