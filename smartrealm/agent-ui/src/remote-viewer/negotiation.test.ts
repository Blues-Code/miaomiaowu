import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function openViewer() {
  // 走查看器实际的控制中心和 WebSocket 入口，只替换浏览器接口。
  const element = {
    style: {}, classList: { add() {} }, addEventListener() {}, appendChild() {},
    getContext: () => ({}), querySelector: () => element,
  };
  let control: (event: object) => void;
  const viewer = {
    setInterval() {}, setTimeout() {}, clearTimeout() {},
    addEventListener(name: string, cb: typeof control) {
      if (name === 'message') control = cb;
    },
  };
  const origin = 'http://127.0.0.1';
  const parent = { postMessage: vi.fn() };
  vi.stubGlobal('window', Object.assign(viewer, { parent }));
  vi.stubGlobal('location', new URL(origin));
  vi.stubGlobal('document', { addEventListener() {}, getElementById: () => element, createElement: () => element });
  vi.stubGlobal('MediaStream', class {});

  const sent: { type: string; codec?: string }[] = [];
  let socket: Socket;
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    onmessage!: (e: { data: string }) => Promise<void>;
    constructor() { socket = this; }
    send(data: string) { sent.push(JSON.parse(data)); }
  }
  const peers: Peer[] = [];
  class Peer {
    constructor() { peers.push(this); }
    addTransceiver() { return {}; }
    createDataChannel() { return { close() {} }; }
    async createOffer() { return { sdp: 'offer' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close = vi.fn();
  }
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('RTCPeerConnection', Peer);
  await import('./main');
  const receive = (msg: object) => socket.onmessage({ data: JSON.stringify(msg) });
  return { receive, control: control!, parent, origin, sent, peers };
}

it('每次审批心跳都通知外层继续等首帧，hello 解除等待', async () => {
  const { receive, parent } = await openViewer();
  await receive({ type: 'approval_pending' });
  await receive({ type: 'approval_pending' });
  await receive({ type: 'hello' });
  const approvals = parent.postMessage.mock.calls.map(([message]) => message)
    .filter(message => message.type === 'sr-approval');
  expect(approvals.map(message => message.pending)).toEqual([true, true, false]);
});

it('切换编码时旧连接的关闭和降级通知不打断新协商，应答后仍处理真正的断线', async () => {
  const { receive, control, parent, origin, sent, peers } = await openViewer();
  await receive({ type: 'hello', webrtc: true, h265: true });
  await receive({ type: 'rtc_answer', codec: 'h265', sdp: 'answer' });

  control({ source: parent, origin, data: { type: 'sr-set-codec', codec: 'H264' } });
  expect(peers[0].close).toHaveBeenCalledOnce();
  await receive({ type: 'rtc_state', state: 'closed' });
  await receive({ type: 'rtc_renegotiate', codec: 'h264' });
  expect(peers).toHaveLength(2);
  expect(peers[1].close).not.toHaveBeenCalled();
  expect(sent.filter(m => m.type === 'rtc_offer').map(m => m.codec)).toEqual(['auto', 'h264']);

  await receive({ type: 'rtc_answer', codec: 'h264', sdp: 'answer' });
  await receive({ type: 'rtc_state', state: 'failed' });
  expect(peers[1].close).toHaveBeenCalledOnce();
});
