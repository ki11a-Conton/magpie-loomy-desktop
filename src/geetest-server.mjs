import { pageShell, readJsonBody, sendHtml, sendJson, startLocalServer } from './local-server.mjs'
import { randomSessionId } from './local-server.mjs'
import { clipText } from './util.mjs'
import { GEETEST_SCRIPT_URL } from './constants.mjs'

const SESSION_TTL_MS = 15 * 60 * 1000
const SERVER_IDLE_CLOSE_MS = 20 * 60 * 1000

function verifyPage(sessionId) {
  const idJson = JSON.stringify(sessionId)
  return pageShell({
    title: 'Loomy 安全验证',
    head: `<script async src="${GEETEST_SCRIPT_URL}" onerror="window.loomyGeetestLoadFailed=true"></script>`,
    body: `
      <h1>Loomy 安全验证</h1>
      <p id="msg">正在加载安全验证…</p>
      <div id="captcha"></div>
      <p class="muted">完成验证后会自动提交并继续今日签到；完成后可关闭本页。</p>`,
    script: `
      (async () => {
        const id = ${idJson};
        const msg = document.getElementById('msg');
        const setMsg = (t, cls) => { msg.textContent = t; msg.className = cls || ''; };
        const waitGt = () => new Promise((resolve, reject) => {
          const started = Date.now();
          (function loop() {
            if (typeof window.initGeetest4 === 'function') return resolve();
            if (window.loomyGeetestLoadFailed) return reject(new Error('Geetest 脚本加载失败，请检查网络或浏览器拦截后刷新页面'));
            if (Date.now() - started > 15000) return reject(new Error('Geetest 脚本加载超时'));
            setTimeout(loop, 200);
          })();
        });
        try {
          const cfg = await (await fetch('/v/' + id + '/config', { cache: 'no-store' })).json();
          if (!cfg || !cfg.captchaId) throw new Error('验证配置无效');
          await waitGt();
          window.initGeetest4({ captchaId: cfg.captchaId, product: 'bind', language: 'zho', https: true }, (captcha) => {
            captcha.onReady(() => { setMsg('请完成安全验证'); captcha.showCaptcha(); });
            captcha.onSuccess(async () => {
              setMsg('验证通过，正在完成签到…');
              try {
                const v = captcha.getValidate() || {};
                const materials = {
                  lot_number: v.lot_number,
                  captcha_output: v.captcha_output,
                  pass_token: v.pass_token,
                  gen_time: typeof v.gen_time === 'number' ? String(v.gen_time) : String(v.gen_time ?? ''),
                };
                const r = await fetch('/v/' + id + '/materials', {
                  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(materials),
                });
                const j = await r.json();
                if (j && j.ok) { setMsg(j.message || '签到成功', 'ok'); }
                else { setMsg((j && j.message) || '签到失败，请回到 magpie 重试', 'bad'); }
              } catch (e) { setMsg('提交验证结果失败：' + (e && e.message || e), 'bad'); }
            });
            captcha.onError(() => setMsg('安全验证服务暂不可用，请稍后重试', 'bad'));
            captcha.onClose(() => setMsg('已关闭安全验证；可重新点「立即签到」', 'bad'));
            captcha.appendTo('#captcha');
          });
        } catch (e) {
          setMsg('加载安全验证失败：' + (e && e.message || e), 'bad');
        }
      })();`,
  })
}

export class GeetestServer {
  constructor({ log = () => {}, now = Date.now } = {}) {
    this.log = log
    this.now = now
    this.server = null
    this.sessions = new Map()
    this.idleTimer = null
  }

  async ensureStarted() {
    if (this.server) return this.server
    this.server = await startLocalServer({
      handler: (req, res) => this.handle(req, res),
    })
    return this.server
  }

  async createSession({ captchaId, verificationId, expiresAt, businessDate, complete }) {
    const server = await this.ensureStarted()
    const id = randomSessionId()
    const session = {
      id,
      captchaId,
      verificationId,
      expiresAt: Number.isFinite(Number(expiresAt)) ? Number(expiresAt) : this.now() + 10 * 60 * 1000,
      businessDate,
      complete,
      status: 'pending',
      message: '等待完成安全验证…',
      createdAt: this.now(),
      done: false,
    }
    this.sessions.set(id, session)
    this.armCleanup()
    return { id, url: `${server.base}/v/${id}` }
  }

  armCleanup() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.cleanup()
    }, 60_000)
    this.idleTimer.unref?.()
  }

  cleanup() {
    const now = this.now()
    for (const [id, session] of this.sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) this.sessions.delete(id)
    }
    if (this.sessions.size === 0 && this.server) {
      const server = this.server
      this.server = null
      server.close().catch(() => {})
      return
    }
    if (this.sessions.size > 0) this.armCleanup()
  }

  async handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/v\/([A-Za-z0-9_-]{16,64})(?:\/(config|materials|status))?$/.exec(url.pathname)
    if (!match) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    const session = this.sessions.get(match[1])
    if (!session) {
      sendHtml(res, 404, pageShell({ title: '验证已过期', body: '<h1>验证已过期</h1><p>请回到 magpie 重新点击「立即签到」。</p>' }))
      return
    }
    const action = match[2] ?? ''
    if (action === '' && req.method === 'GET') {
      if (session.expiresAt <= this.now()) {
        session.status = 'expired'
        session.message = '安全验证已过期，请重新点「立即签到」'
      }
      sendHtml(res, 200, verifyPage(session.id))
      return
    }
    if (action === 'config' && req.method === 'GET') {
      sendJson(res, 200, {
        captchaId: session.captchaId,
        verificationId: session.verificationId,
        expiresAt: session.expiresAt,
      })
      return
    }
    if (action === 'status' && req.method === 'GET') {
      sendJson(res, 200, { status: session.status, message: session.message, outcome: session.outcome })
      return
    }
    if (action === 'materials' && req.method === 'POST') {
      if (session.done || session.busy) {
        sendJson(res, 200, { ok: session.status === 'claimed', message: session.message })
        return
      }
      if (session.expiresAt <= this.now()) {
        session.status = 'expired'
        session.message = '安全验证已过期，请重新点「立即签到」'
        sendJson(res, 200, { ok: false, message: session.message })
        return
      }
      session.busy = true
      try {
        const body = await readJsonBody(req, 16 * 1024)
        const materials = {
          lot_number: String(body?.lot_number ?? ''),
          captcha_output: String(body?.captcha_output ?? ''),
          pass_token: String(body?.pass_token ?? ''),
          gen_time: String(body?.gen_time ?? ''),
        }
        if (!materials.lot_number || !materials.captcha_output || !materials.pass_token || !materials.gen_time) {
          sendJson(res, 200, { ok: false, message: '验证结果不完整，请重试' })
          return
        }
        const result = await session.complete(materials)
        session.done = true
        session.outcome = result.outcome
        session.status = result.ok ? 'claimed' : 'failed'
        session.message = result.message || (result.ok ? '签到成功' : '签到失败')
        this.log(`[loomy-desktop] 安全验证结果：${session.message}`)
        sendJson(res, 200, { ok: Boolean(result.ok), message: session.message, outcome: result.outcome })
      } catch (error) {
        session.status = 'failed'
        session.message = `签到失败：${clipText(error?.message ?? error, 200)}`
        sendJson(res, 200, { ok: false, message: session.message })
      } finally {
        session.busy = false
        this.armCleanup()
      }
      return
    }
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('method not allowed')
  }
}

export const _internal = { verifyPage, SERVER_IDLE_CLOSE_MS }
