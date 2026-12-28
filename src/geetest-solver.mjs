import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { clipText } from './util.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/geetest_v4_solve.py', import.meta.url))
const SOLVE_TIMEOUT_MS = 90_000

export const DEFAULT_PYTHON_CANDIDATES = Object.freeze([
  Object.freeze({ command: 'python', args: Object.freeze([]) }),
  Object.freeze({ command: 'python3', args: Object.freeze([]) }),
  Object.freeze({ command: 'py', args: Object.freeze(['-3']) }),
])

function parseResult(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i])
      if (value && typeof value === 'object') return value
    } catch { }
  }
  return null
}

function runCandidate({ candidate, scriptPath, captchaId, timeoutMs, signal, spawnImpl }) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawnImpl(candidate.command, [...candidate.args, '-B', scriptPath, captchaId, 'zho'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ kind: 'spawn-failed', error: clipText(error?.message ?? error, 200) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve(outcome)
    }
    const kill = () => { try { child.kill() } catch { } }
    const onAbort = () => { kill(); finish({ kind: 'aborted', error: '已取消' }) }
    const timer = setTimeout(() => {
      kill()
      finish({ kind: 'timeout', error: `Python 求解超时（${Math.round(timeoutMs / 1000)}s）` })
    }, timeoutMs)
    timer.unref?.()
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    child.once('error', (error) => {
      finish({ kind: 'spawn-failed', error: clipText(error?.message ?? error, 200) })
    })
    child.once('close', (code) => {
      const parsed = parseResult(stdout)
      if (parsed?.ok === true && parsed.lot_number && parsed.captcha_output && parsed.pass_token && parsed.gen_time != null) {
        finish({
          kind: 'ok',
          materials: {
            lot_number: String(parsed.lot_number),
            captcha_output: String(parsed.captcha_output),
            pass_token: String(parsed.pass_token),
            gen_time: String(parsed.gen_time),
          },
        })
        return
      }
      const detail = parsed?.error || stderr.trim() || stdout.trim() || `exit code ${code}`
      finish({ kind: 'solver-failed', error: clipText(detail, 300) })
    })
  })
}

export function createGeetestSolver({
  log = () => {},
  scriptPath = SCRIPT_PATH,
  candidates = DEFAULT_PYTHON_CANDIDATES,
  timeoutMs = SOLVE_TIMEOUT_MS,
  spawnImpl = spawn,
} = {}) {
  let preferred = null

  function order() {
    const indexes = candidates.map((_, index) => index)
    if (preferred === null) return indexes
    return [preferred, ...indexes.filter((index) => index !== preferred)]
  }

  async function solve(captchaId, { signal } = {}) {
    const id = String(captchaId ?? '').trim()
    if (!id) throw new Error('Geetest 自动求解缺少 captchaId')
    let lastError = '没有可用的 Python 解释器'
    for (const index of order()) {
      const outcome = await runCandidate({
        candidate: candidates[index],
        scriptPath,
        captchaId: id,
        timeoutMs,
        signal,
        spawnImpl,
      })
      if (outcome.kind === 'ok') {
        preferred = index
        log(`[loomy-desktop] Geetest 自动求解成功（${candidates[index].command}）`)
        return outcome.materials
      }
      lastError = outcome.error || lastError
      if (outcome.kind === 'aborted') throw new Error(lastError)
      if (outcome.kind === 'solver-failed') break
    }
    throw new Error(`Geetest 自动求解失败：${lastError}`)
  }

  return { solve }
}

export const _internal = { parseResult, SOLVE_TIMEOUT_MS }
