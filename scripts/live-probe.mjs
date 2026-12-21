#!/usr/bin/env node
// 真机探测脚本（可选，不参与 magpie 运行）：
//   1) 粘贴登录令牌登录一次，取得 loomy_web_session + model session
//   2) 拉模型目录、读积分摘要（daily / permanent / total）
//   3) 可选：签到（无验证直接完成；需要 Geetest 时打开本地验证页并等结果）
//   4) 可选：发一条很小的 chat 请求，验证反代链路
//
// 用法（在插件目录下）：
//   node scripts/live-probe.mjs            # 只读：登录 + 目录 + 积分
//   node scripts/live-probe.mjs --checkin  # 追加签到测试
//   node scripts/live-probe.mjs --chat     # 追加 chat 请求测试（会消耗少量积分）
//   node scripts/live-probe.mjs --model qwen-3.8-max --chat
//
// 凭据只保存在进程内存里，不写盘、不打印完整 Cookie。
import readline from 'node:readline/promises'
import { stdin as input, stdout as output } from 'node:process'
import { WORKSPACE_BASE, MODEL_BASE, CLIENT_HEADER } from '../src/constants.mjs'
import { startPasteLogin } from '../src/login.mjs'
import { fetchModelCatalog } from '../src/models.mjs'
import { createPointsService } from '../src/points.mjs'
import { createModelFetch } from '../src/proxy.mjs'
import { EvidenceManager } from '../src/evidence.mjs'
import { SessionManager } from '../src/session.mjs'
import { WorkspaceClient } from '../src/workspace.mjs'

const args = process.argv.slice(2)
const hasFlag = (name) => args.includes(name)
const argValue = (name, fallback = '') => {
  const idx = args.indexOf(name)
  return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : fallback
}
const wantCheckin = hasFlag('--checkin')
const wantChat = hasFlag('--chat')
const wantAuto = hasFlag('--auto')
const chatModelArg = argValue('--model', '')

const log = (message) => console.log(message)
const mask = (value) => {
  const text = String(value ?? '')
  if (text.length <= 12) return text ? '***' : ''
  return `${text.slice(0, 8)}…${text.slice(-4)} (len ${text.length})`
}

async function main() {
  log('Loomy Agent 真机探测')
  log(`工作区：${WORKSPACE_BASE}    模型通道：${MODEL_BASE}`)

  let flow
  if (wantAuto) {
    const { startAutoLogin } = await import('../src/login.mjs')
    flow = await startAutoLogin({ workspaceBase: WORKSPACE_BASE, log })
    log(flow.instructions)
    log(`（状态页：${flow.url}；自动打开的浏览器窗口里完成登录即可）`)
  } else {
    flow = await startPasteLogin({ workspaceBase: WORKSPACE_BASE, log })
    log('\n1) 在浏览器打开下面的登录页，完成短信/微信登录：')
    log(`   ${flow.url}`)
    log('2) 登录成功后点页面上的「复制登录令牌」（loomy-desktop://auth/callback?...），或复制地址栏里的该链接。')
    const rl = readline.createInterface({ input, output })
    let pasted = ''
    try {
      pasted = await rl.question('\n把登录令牌粘贴到这里后回车：\n> ')
    } finally {
      rl.close()
    }
    const auth = await flow.callback(pasted.trim())
    return runWithAuth(auth)
  }
  // auto 流程
  const auth = await flow.callback()
  return runWithAuth(auth)
}

async function runWithAuth(result) {
  const auth = { ...result }
  log('\n== 登录态 ==')
  log(`userId: ${auth.userId}`)
  log(`手机号: ${auth.phone || '(隐藏)'}    昵称: ${auth.nickname || '-'}`)
  log(`Cookie: ${mask(auth.cookie)}`)
  log(`model session: ${mask(auth.access)}    expires: ${auth.expires ? new Date(auth.expires).toISOString() : '-'}`)
  log(`modelBaseUrl: ${auth.modelBaseUrl || MODEL_BASE}    deviceId: ${auth.deviceId || '(未下发)'}`)
  if (auth.sessionError) log(`⚠ model-session 获取失败：${auth.sessionError}`)

  const evidence = new EvidenceManager({ log })
  const sessions = new SessionManager({ fetchImpl: fetch, log })
  const clientFor = (a) => new WorkspaceClient({ baseUrl: a.workspaceBase || WORKSPACE_BASE, cookie: a.cookie || a.refresh })

  log('\n== 模型目录 ==')
  const catalog = await fetchModelCatalog({ auth, fetchImpl: fetch, log })
  const all = Object.values(catalog.models)
  log(`来源: ${catalog.source}    共 ${all.length} 个模型`)
  for (const m of all) {
    const out = Object.entries(m.capabilities?.output ?? {}).filter(([, v]) => v === true).map(([k]) => k).join('+') || 'text'
    log(`  - ${m.id}  ${m.name}  [out:${out}] ctx=${m.limit?.context ?? '?'} out=${m.limit?.output ?? '?'}${m.free ? '  FREE' : ''}${m.rate ? `  x${m.rate}` : ''}`)
  }
  if (catalog.source === 'fallback') log('  （线上目录不可用，以上为内置兜底清单）')

  log('\n== 积分摘要 ==')
  try {
    const summary = await clientFor(auth).pointsSummary()
    log(JSON.stringify(summary, null, 2))
  } catch (error) {
    log(`工作区 points-summary 失败：${error?.message ?? error}`)
    try {
      const fallback = await fetch(`${new URL(auth.modelBaseUrl || MODEL_BASE).origin}/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${auth.access}`, token: auth.access },
      }).then((r) => r.json())
      log('网关 /api/v2/points/records：')
      log(JSON.stringify(fallback, null, 2).slice(0, 1200))
    } catch (e2) {
      log(`网关余额也失败：${e2?.message ?? e2}`)
    }
  }

  if (wantCheckin) {
    log('\n== 签到 ==')
    const service = createPointsService({ clientFor, evidence, log })
    const { outcome, ...rest } = await service.autoCheckin(async () => auth)
    log(JSON.stringify({ outcome, ...rest }, null, 2))
    if (rest.url) {
      log('需要完成安全验证：请在浏览器完成页面上的极验验证，等待结果…')
      const id = rest.url.split('/').filter(Boolean).pop()
      const base = new URL(rest.url).origin
      const deadline = Date.now() + 15 * 60 * 1000
      while (Date.now() < deadline) {
        const status = await fetch(`${base}/v/${id}/status`).then((r) => r.json()).catch(() => null)
        if (status && ['claimed', 'failed', 'expired'].includes(status.status)) {
          log(`验证结果：${status.status} — ${status.message || ''}`)
          break
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
      await service.verifyServer.server?.close().catch(() => {})
    }
  }

  if (wantChat) {
    log('\n== Chat 测试 ==')
    const chatModel = chatModelArg || all.find((m) => m.capabilities?.output?.text)?.id
    if (!chatModel) {
      log('没有可用的 chat 模型')
    } else {
      log(`模型：${chatModel}`)
      const proxyFetch = createModelFetch({
        getAuth: async () => auth,
        sessions,
        evidence,
        log,
      })
      const started = Date.now()
      const res = await proxyFetch(`${auth.modelBaseUrl || MODEL_BASE}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: chatModel,
          stream: false,
          max_tokens: 64,
          messages: [{ role: 'user', content: '只回答两个字：你好' }],
        }),
      })
      const text = await res.text()
      log(`HTTP ${res.status} (${Date.now() - started}ms)`)
      log(text.slice(0, 1500))
    }
  }
}

main().catch((error) => {
  console.error(`探测失败：${error?.stack || error?.message || error}`)
  process.exitCode = 1
})
