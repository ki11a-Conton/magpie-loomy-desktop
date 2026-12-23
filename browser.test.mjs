import { test, expect, describe } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { browserLaunchArgs, loginBrowserLaunchArgs, cookieDbHasName } from './src/browser.mjs'

describe('login browser launch', () => {
  test('CDP 浏览器：保留 remote-debugging，同时关闭 AutomationControlled 指纹', () => {
    const args = browserLaunchArgs({ profileDir: '/tmp/loomy-profile', url: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=x' })
    expect(args).toContain('--remote-debugging-port=0')
    expect(args).toContain('--disable-blink-features=AutomationControlled')
    expect(args).toContain('--user-data-dir=/tmp/loomy-profile')
  })

  test('登录普通窗口：不带任何 remote-debugging/自动化参数，不禁扩展', () => {
    const args = loginBrowserLaunchArgs({ profileDir: '/tmp/loomy-profile', url: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=x' })
    expect(args.some((a) => a.startsWith('--remote-debugging-port'))).toBe(false)
    expect(args.some((a) => a.startsWith('--remote-allow-origins'))).toBe(false)
    expect(args.some((a) => a.startsWith('--disable-blink-features'))).toBe(false)
    expect(args).not.toContain('--disable-extensions')
    expect(args).toContain('--user-data-dir=/tmp/loomy-profile')
    expect(args).toContain('https://loomy.xunfei.cn/auth/desktop/authorize?request_id=x')
  })

  test('cookieDbHasName 只按真实 Cookie 行匹配（name + host）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-cookie-test-'))
    try {
      const net = path.join(dir, 'Default', 'Network')
      fs.mkdirSync(net, { recursive: true })
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(path.join(net, 'Cookies'))
      db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER)')
      const future = ((BigInt(Date.now()) + 11644473600000n) * 1000n + 3600n * 1000000n).toString()
      db.prepare('INSERT INTO cookies(host_key,name,value,expires_utc) VALUES (?,?,?,?)').run('loomy.xunfei.cn', 'loomy_web_session', 'x', future)
      db.prepare('INSERT INTO cookies(host_key,name,value,expires_utc) VALUES (?,?,?,?)').run('loomy.xunfei.cn', 'theme', 'dark', future)
      db.prepare('INSERT INTO cookies(host_key,name,value,expires_utc) VALUES (?,?,?,?)').run('loomy.xunfei.cn', 'expired_cookie', 'x', '1')
      db.close()
      expect(await cookieDbHasName(dir, 'loomy_web_session', { host: 'loomy.xunfei.cn' })).toBe(true)
      expect(await cookieDbHasName(dir, 'loomy_web_session', { host: 'evil.example.com' })).toBe(false)
      expect(await cookieDbHasName(dir, 'expired_cookie', { host: 'loomy.xunfei.cn' })).toBe(false)
      expect(await cookieDbHasName(dir, 'nope', { host: 'loomy.xunfei.cn' })).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
