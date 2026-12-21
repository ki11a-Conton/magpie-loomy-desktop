// 上游限流自适应控制器（每账号一个）。
// 设计目标：正常情况下不加任何人为限速；一旦上游返回 429 / 限流信封，就：
//   1) 全账号冷却（尊重 Retry-After，无则指数退避 + 抖动）
//   2) 并发上限减半、请求起步间隔加倍（AIMD）
//   3) 请求排队而不是直接失败（调用方 signal 取消时立即退出队列）
//   4) 连续成功后再逐步恢复并发、缩短间隔，直到回到无限制状态。
// 只在上游明确限流时起作用，平时 limit=maxConcurrency（默认 64）、minInterval=0。

export function abortErrorOf(signal) {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError')
}

export class AdaptiveLimiter {
  constructor({
    maxConcurrency = 64,
    initialConcurrency = maxConcurrency,
    minIntervalMs = 100,
    maxIntervalMs = 4000,
    cooldownBaseMs = 1000,
    cooldownMaxMs = 30_000,
    maxCooldownMs = 300_000,
    recoverEvery = 6,
    penaltyGapMs = 1000,
    now = Date.now,
    random = Math.random,
    log = () => {},
  } = {}) {
    this.maxConcurrency = Math.max(1, Math.floor(Number(maxConcurrency) || 64))
    this.limit = Math.max(1, Math.min(Math.floor(Number(initialConcurrency) || this.maxConcurrency), this.maxConcurrency))
    this.intervalFloorMs = Math.max(1, Math.floor(Number(minIntervalMs) || 100))
    this.maxIntervalMs = Math.max(this.intervalFloorMs, Math.floor(Number(maxIntervalMs) || 4000))
    this.cooldownBaseMs = Math.max(1, Math.floor(Number(cooldownBaseMs) || 1000))
    this.cooldownMaxMs = Math.max(this.cooldownBaseMs, Math.floor(Number(cooldownMaxMs) || 30_000))
    this.maxCooldownMs = Math.max(this.cooldownMaxMs, Math.floor(Number(maxCooldownMs) || 300_000))
    this.recoverEvery = Math.max(1, Math.floor(Number(recoverEvery) || 6))
    this.penaltyGapMs = Math.max(0, Math.floor(Number(penaltyGapMs) || 1000))
    this.now = now
    this.random = random
    this.log = log

    this.minIntervalMs = 0
    this.inFlight = 0
    this.queue = []
    this.timer = null
    this.nextStartAt = 0
    this.penalty = 0
    this.lastPenaltyAt = -Infinity
    this.successStreak = 0
    this.rateLimitedCount = 0
    this.lastRateLimitAt = 0
    this.lastCooldownMs = 0
    this.totalWaitedByRateLimitMs = 0
  }

  snapshot() {
    return {
      limit: this.limit,
      maxConcurrency: this.maxConcurrency,
      inFlight: this.inFlight,
      queued: this.queue.length,
      minIntervalMs: this.minIntervalMs,
      nextStartAt: this.nextStartAt,
      penalty: this.penalty,
      rateLimitedCount: this.rateLimitedCount,
    }
  }

  nextWaitMs(now = this.now()) {
    return Math.max(0, this.nextStartAt - now)
  }

  /** 等待一个并发槽位 + 全局限速闸门；resolve(release)。 */
  acquire(signal) {
    if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null }
      if (signal) {
        waiter.onAbort = () => {
          const idx = this.queue.indexOf(waiter)
          if (idx >= 0) this.queue.splice(idx, 1)
          reject(abortErrorOf(signal))
          this.pump()
        }
        signal.addEventListener('abort', waiter.onAbort, { once: true })
      }
      this.queue.push(waiter)
      this.pump()
    })
  }

  pump() {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    while (this.queue.length > 0) {
      if (this.inFlight >= this.limit) break
      const now = this.now()
      const wait = this.nextStartAt - now
      if (wait > 0) {
        const timer = setTimeout(() => {
          this.timer = null
          this.pump()
        }, wait)
        timer.unref?.()
        this.timer = timer
        break
      }
      const waiter = this.queue.shift()
      if (waiter.signal?.aborted) {
        try { waiter.signal.removeEventListener('abort', waiter.onAbort) } catch { /* ignore */ }
        waiter.reject(abortErrorOf(waiter.signal))
        continue
      }
      this.inFlight += 1
      this.nextStartAt = now + this.minIntervalMs
      let released = false
      const release = () => {
        if (released) return
        released = true
        this.inFlight = Math.max(0, this.inFlight - 1)
        this.pump()
      }
      try {
        if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort)
      } catch { /* ignore */ }
      waiter.resolve(release)
    }
  }

  /** 记录一次正常响应；连续成功后缓慢恢复并发/间隔。 */
  onSuccess() {
    this.successStreak += 1
    if (this.successStreak < this.recoverEvery) return
    this.successStreak = 0
    const prevLimit = this.limit
    const prevInterval = this.minIntervalMs
    if (this.limit < this.maxConcurrency) this.limit = Math.min(this.maxConcurrency, this.limit + 1)
    if (this.minIntervalMs > 0) {
      this.minIntervalMs = this.minIntervalMs <= this.intervalFloorMs
        ? 0
        : Math.max(this.intervalFloorMs, Math.floor(this.minIntervalMs * 0.6))
    }
    if (this.penalty > 0) this.penalty -= 1
    if (prevLimit !== this.limit || prevInterval !== this.minIntervalMs) {
      this.log(`[loomy-desktop] 限流恢复：并发 ${prevLimit}→${this.limit}，起步间隔 ${prevInterval}→${this.minIntervalMs}ms`)
    }
    this.pump()
  }

  /**
   * 记录一次 429 / 限流信封。
   * @param {{retryAfterMs?: number|null}} info
   * @returns {number} 本次施加的冷却毫秒数
   */
  onRateLimited({ retryAfterMs = null } = {}) {
    const now = this.now()
    this.rateLimitedCount += 1
    this.lastRateLimitAt = now
    this.successStreak = 0
    const firstInBurst = now - this.lastPenaltyAt >= this.penaltyGapMs
    this.lastPenaltyAt = now
    if (firstInBurst) this.penalty = Math.min(this.penalty + 1, 10)

    const told = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.round(retryAfterMs) : 0
    let cooldown
    if (told > 0) {
      // 明确告知的 Retry-After 完整尊重（上限 maxCooldownMs，默认 5 分钟）
      cooldown = Math.min(Math.max(told, this.cooldownBaseMs), this.maxCooldownMs)
    } else {
      const base = Math.min(this.cooldownBaseMs * 2 ** Math.max(0, this.penalty - 1), this.cooldownMaxMs)
      cooldown = Math.round(base * (0.85 + this.random() * 0.3))
    }
    this.nextStartAt = Math.max(this.nextStartAt, now + cooldown)
    this.lastCooldownMs = cooldown
    this.totalWaitedByRateLimitMs += cooldown

    if (firstInBurst) {
      const prevLimit = this.limit
      this.limit = Math.max(1, Math.floor(this.limit / 2))
      const prevInterval = this.minIntervalMs
      this.minIntervalMs = Math.min(this.maxIntervalMs, Math.max(this.intervalFloorMs, this.minIntervalMs * 2))
      this.log(`[loomy-desktop] 上游限流：冷却 ${cooldown}ms，并发 ${prevLimit}→${this.limit}，起步间隔 ${prevInterval}→${this.minIntervalMs}ms，排队 ${this.queue.length}`)
    }
    this.pump()
    return cooldown
  }

  /** 上游过载（5xx / 408 / 网络错误）：短暂全局降速，不改并发上限。 */
  pause(ms) {
    const wait = Math.max(0, Math.min(Math.floor(Number(ms) || 0), this.maxCooldownMs))
    if (wait === 0) return 0
    this.nextStartAt = Math.max(this.nextStartAt, this.now() + wait)
    this.pump()
    return wait
  }
}

// ── 账号级注册表（同一宿主进程内跨 loader 共享，让所有请求共用一个限流状态）──
const registry = new Map()

export function getAccountLimiter(key, options = {}) {
  if (!registry.has(key)) registry.set(key, new AdaptiveLimiter(options))
  return registry.get(key)
}

export function resetLimiterRegistry() {
  for (const limiter of registry.values()) {
    if (limiter.timer) clearTimeout(limiter.timer)
  }
  registry.clear()
}

export const _internal = { registry }
