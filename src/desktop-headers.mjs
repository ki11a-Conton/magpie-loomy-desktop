// 线上请求头“像桌面端”所需的默认头。
//
// 2026-12-22 实测（真实客户端 + 本地回显服务器）：
//  - 模型请求走 Electron 主进程的 Node fetch(undici)，wire 头 = 显式头 + Node 默认：
//      accept: */*   accept-language: *   sec-fetch-mode: cors   user-agent: node   accept-encoding: gzip, deflate
//  - 工作区/登录/模型目录/设备证据请求走 Electron session.fetch(Chromium)，wire 头 = 显式头 + Chromium 默认：
//      Sec-Fetch-Site: none / Sec-Fetch-Mode: no-cors / Sec-Fetch-Dest: empty
//      User-Agent: Mozilla/5.0 (...) Loomy/<appVersion> Chrome/<chromium> Electron/<electron> Safari/537.36
//      Accept-Encoding: gzip, deflate, br, zstd   Accept-Language: zh-CN
//  - 插件跑在 Bun 里，默认会发 `User-Agent: Bun/1.5.0`、`Accept-Encoding: gzip, deflate, br, zstd`、无 Accept-Language/Sec-Fetch-*，
//    且我们此前把模型请求的 Accept 写成了 text/event-stream / application/json。这里显式补齐/覆盖成桌面端的线上头。
import {
  CLIENT_VERSION,
  DESKTOP_CHROMIUM_VERSION,
  DESKTOP_ELECTRON_VERSION,
} from './constants.mjs'
import { isSpoofEnabled, spoofChromiumHeaders } from './spoof.mjs'

/** 与 Loomy 桌面端一致的 Chromium UA（按当前平台生成平台段）。 */
export function desktopUserAgent(platform = process.platform) {
  if (isSpoofEnabled()) {
    const h = spoofChromiumHeaders('login', {})
    if (h['User-Agent']) return h['User-Agent']
  }
  const osPart = platform === 'darwin'
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : platform === 'linux'
      ? 'X11; Linux x86_64'
      : 'Windows NT 10.0; Win64; x64'
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Loomy/${CLIENT_VERSION} Chrome/${DESKTOP_CHROMIUM_VERSION} Electron/${DESKTOP_ELECTRON_VERSION} Safari/537.36`
}

/** Chromium session.fetch 的默认头（工作区 / 登录 / 目录 / 设备证据）。 */
export function chromiumHeaders(extra = {}, { platform = process.platform, spoofKey = '' } = {}) {
  // LOOMY_SPOOF=1：按身份 profile 生成一致 UA / Accept-Language（默认 login 身份，账号请求传 spoofKey）。
  if (isSpoofEnabled()) {
    return spoofChromiumHeaders(spoofKey || 'login', extra && typeof extra === 'object' ? extra : {})
  }
  return {
    'User-Agent': desktopUserAgent(platform),
    'Accept-Encoding': 'gzip, deflate, br, zstd',
    'Accept-Language': 'zh-CN',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-Mode': 'no-cors',
    'Sec-Fetch-Dest': 'empty',
    ...extra,
  }
}

/** Node/undici fetch 的默认头（模型推理请求）。 */
export function nodeFetchHeaders(extra = {}) {
  return {
    'User-Agent': 'node',
    Accept: '*/*',
    'Accept-Language': '*',
    'Sec-Fetch-Mode': 'cors',
    'Accept-Encoding': 'gzip, deflate',
    ...extra,
  }
}

export const _internal = { desktopUserAgent, chromiumHeaders, nodeFetchHeaders }
