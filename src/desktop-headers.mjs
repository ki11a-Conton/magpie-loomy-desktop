import {
  CLIENT_VERSION,
  DESKTOP_CHROMIUM_VERSION,
  DESKTOP_ELECTRON_VERSION,
} from './constants.mjs'
import { isSpoofEnabled, spoofChromiumHeaders } from './spoof.mjs'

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

export function chromiumHeaders(extra = {}, { platform = process.platform, spoofKey = '' } = {}) {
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
