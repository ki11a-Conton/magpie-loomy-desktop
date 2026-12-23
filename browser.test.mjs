import { test, expect, describe } from 'bun:test'
import { browserLaunchArgs } from './src/browser.mjs'

describe('chromium launch', () => {
  test('CDP 浏览器：保留 remote-debugging，同时关闭 AutomationControlled 指纹', () => {
    const args = browserLaunchArgs({ profileDir: '/tmp/loomy-profile', url: 'https://loomy.xunfei.cn/auth/desktop/authorize?request_id=x' })
    expect(args).toContain('--remote-debugging-port=0')
    expect(args).toContain('--disable-blink-features=AutomationControlled')
    expect(args).toContain('--user-data-dir=/tmp/loomy-profile')
  })
})
