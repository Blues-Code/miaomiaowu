import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileRequest, serveCopy, viewerCopy } from './transfer';

// Use real MessagePorts so cancellation and cross-request isolation are exercised.
describe('文件传输桥', () => {
  beforeEach(() => vi.stubGlobal('window', globalThis));
  afterEach(() => vi.unstubAllGlobals());

  it('同时返回的进度和文件只交给各自的请求', async () => {
    const origin = 'http://127.0.0.1:4444';
    const ports: MessagePort[] = [];
    const postMessage = vi.fn((_data: unknown, _origin: string, [port]: MessagePort[]) => ports.push(port));
    const viewer = { postMessage } as unknown as Window;
    const signal = new AbortController().signal;
    const progress = vi.fn();
    const a = viewerCopy(viewer, origin, { op: 'download', path: 'a' }, signal, progress);
    const b = viewerCopy(viewer, origin, { op: 'download', path: 'b' }, signal, () => {});
    expect(postMessage.mock.calls[0].slice(0, 2)).toEqual([
      { type: 'sr-transfer', req: { op: 'download', path: 'a' } },
      origin,
    ]);
    ports[1].postMessage({ result: new Blob(['b']) });
    ports[0].postMessage({ bytes: 5 });
    ports[0].postMessage({ result: new Blob(['first']) });
    expect(await (await a).text()).toBe('first');
    expect(await (await b).text()).toBe('b');
    expect(progress).toHaveBeenCalledWith(5);
    ports.forEach((port) => port.close());
  });

  it('取消通知远端，并拒绝迟到的成功结果', async () => {
    const ctrl = new AbortController();
    let port!: MessagePort;
    const viewer = {
      postMessage: (_: unknown, __: string, ports: MessagePort[]) => {
        port = ports[0];
      },
    } as unknown as Window;
    const job = viewerCopy(viewer, 'http://localhost', { op: 'download', path: 'a' }, ctrl.signal, () => {});
    const canceled = new Promise((resolve) => {
      port.onmessage = (e) => resolve(e.data);
    });
    ctrl.abort();
    port.postMessage({ result: new Blob(['late']) });
    await expect(job).rejects.toThrow('已取消');
    await expect(canceled).resolves.toBe('cancel');
    port.close();
  });

  it('本机凭据仅用于本机请求，远端保存错误能传回控制端', async () => {
    const requests: FakeXHR[] = [];
    class FakeXHR {
      upload = {};
      headers: Record<string, string> = {};
      url = '';
      status = 403;
      response = { ok: false, error: '目标目录不可写' };
      onload = () => {};
      onloadend = () => {};
      open(_method: string, url: string) {
        this.url = url;
      }
      setRequestHeader(key: string, value: string) {
        this.headers[key] = value;
      }
      send() {
        requests.push(this);
        this.onload();
        this.onloadend();
      }
    }
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
    const signal = new AbortController().signal;
    await expect(
      fileRequest({ op: 'list', dir: 'downloads' }, signal, () => {}, { token: 'panel', sid: 'session' }),
    ).rejects.toThrow();
    expect(requests[0].url).toBe('/api/local-files/list?dir=downloads&t=panel');
    expect(requests[0].headers['X-SR-Transfer-Session']).toBe('session');
    const viewer = {
      postMessage: (d: { req: Parameters<typeof serveCopy>[1] }, _: string, [port]: MessagePort[]) =>
        serveCopy(port, d.req),
    } as unknown as Window;
    const job = viewerCopy(
      viewer,
      'http://localhost',
      { op: 'upload', dir: 'desktop', name: 'A&B', file: new Blob(['test']) },
      signal,
      () => {},
    );
    await expect(job).rejects.toThrow('目标目录不可写');
    expect(requests[1].url).toBe('/api/files/upload?dir=desktop&name=A%26B');
    expect(requests[1].headers).not.toHaveProperty('X-SR-Transfer-Session');
  });
});
