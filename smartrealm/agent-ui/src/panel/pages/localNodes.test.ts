import { describe, expect, it } from 'vitest';
import { buildNodeText } from './localNodes';

describe('手动填写节点', () => {
  it('生成节点配置，没写名称时用地址和端口', () => {
    const { text } = buildNodeText('socks5', { server: ' h.example ', port: '1080', username: 'u', password: ' p ' });
    expect(JSON.parse(text)).toEqual({ name: 'h.example:1080', type: 'socks5', server: 'h.example', port: 1080, udp: true, username: 'u', password: ' p ' });
  });

  it('缺必填项或端口不对时说明', () => {
    expect(buildNodeText('ss', { server: 'h', port: '1', password: 'x' }).error).toBe('请填写加密方式');
    expect(buildNodeText('http', { port: '1' }).error).toBe('请填写服务器地址');
    expect(buildNodeText('http', { server: 'h', port: '99999' }).error).toContain('65535');
  });
});
