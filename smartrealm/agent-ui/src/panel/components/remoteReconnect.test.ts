import { describe, expect, it } from 'vitest';
import { RECONNECT_GIVE_UP_MS, isFinalReconnectError, reconnectDelay } from './remoteReconnect';

describe('远程桌面自动重连', () => {
  it('间隔逐渐变长，三分钟内不会放弃', () => {
    let waited = 0;
    let tries = 0;
    let last = 0;
    for (let d = reconnectDelay(0, 0); d !== null; d = reconnectDelay(tries, waited)) {
      expect(d).toBeGreaterThanOrEqual(last);
      last = d;
      waited += d;
      tries++;
    }
    expect(waited).toBeGreaterThanOrEqual(RECONNECT_GIVE_UP_MS);
    expect(tries).toBeLessThan(12);
  });

  it('对方还没启动好就继续试，要验证码就停下来让用户输入', () => {
    expect(isFinalReconnectError('无法连接到目标设备（连接超时）')).toBe(false);
    expect(isFinalReconnectError('验证码校验未通过')).toBe(true);
  });
});
