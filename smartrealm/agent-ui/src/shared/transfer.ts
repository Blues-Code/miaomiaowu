import type { RemoteFileEntry } from './types';

export const maxTransferBytes = 512 * 1024 * 1024;
export type Directory = {
  dir: string;
  dirLabel: string;
  parent: string;
  home: string;
  desktop: string;
  downloads: string;
  entries: RemoteFileEntry[];
  truncated?: boolean;
  transferRPC?: boolean;
};
type Read = { op: 'download'; path: string };
type Write = { op: 'upload'; dir: string; name: string; file: Blob };
export type CopyRequest = Read | Write;
type Request = CopyRequest | { op: 'list'; dir: string };
export type Saved = { name: string; size: number };
type Result<T> = T extends Read ? Blob : T extends Write ? Saved : Directory;
type Local = { token: string; sid: string };
type Progress = (bytes: number) => void;

export function fileRequest<T extends Request>(
  req: T,
  signal: AbortSignal,
  progress: Progress,
  local?: Local,
): Promise<Result<T>> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    const params = new URLSearchParams();
    if (req.op === 'download') params.set('path', req.path);
    else params.set('dir', req.dir);
    if (req.op === 'upload') params.set('name', req.name);
    if (local) params.set('t', local.token);
    const base = local ? '/api/local-files' : '/api/files';
    xhr.open(req.op === 'upload' ? 'POST' : 'GET', base + '/' + req.op + '?' + params);
    if (local) xhr.setRequestHeader('X-SR-Transfer-Session', local.sid);
    xhr.responseType = req.op === 'download' ? 'blob' : 'json';
    const abort = () => xhr.abort();
    const tooLarge = () => {
      reject(new Error('单个文件不能超过 512 MB'));
      abort();
    };
    if (req.op === 'upload') {
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => progress(e.loaded);
    } else if (req.op === 'download') {
      xhr.onreadystatechange = () => {
        if (xhr.readyState === 2 && Number(xhr.getResponseHeader('Content-Length')) > maxTransferBytes) tooLarge();
      };
      xhr.onprogress = (e) => (e.loaded > maxTransferBytes ? tooLarge() : progress(e.loaded));
    } else xhr.timeout = 20000;
    xhr.onload = () => {
      const body = xhr.response;
      if (
        xhr.status !== 200 ||
        (req.op === 'download'
          ? !(body instanceof Blob) || body.type !== 'application/octet-stream' || body.size > maxTransferBytes
          : !body?.ok)
      ) {
        reject(
          new Error(
            body?.error ||
              (xhr.status === 404 ? '文件不存在，请刷新目录' : '文件请求失败 (HTTP ' + xhr.status + ')'),
          ),
        );
      } else resolve(body);
    };
    xhr.ontimeout = () => reject(new Error('读取目录超时'));
    xhr.onerror = () => reject(new Error('连接中断，请重试'));
    xhr.onabort = () => reject(new DOMException('已取消', 'AbortError'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    xhr.send(req.op === 'upload' ? req.file : null);
  });
}

// Only called after the viewer verifies the embedding window and its origin.
// One port belongs to exactly one request. No panel URL, token or local path crosses it.
export async function serveCopy(port: MessagePort, req: CopyRequest) {
  const controller = new AbortController();
  port.onmessage = (e) => {
    if (e.data === 'cancel') controller.abort();
  };
  try {
    if (req?.op !== 'download' && req?.op !== 'upload') throw new Error('不支持的传输操作');
    const result = await fileRequest(req, controller.signal, (bytes) => port.postMessage({ bytes }));
    port.postMessage({ result });
  } catch (err) {
    port.postMessage({ error: err instanceof Error ? err.message : '传输失败' });
  } finally {
    port.close();
  }
}

export function viewerCopy<T extends CopyRequest>(
  target: Window,
  origin: string,
  req: T,
  signal: AbortSignal,
  progress: Progress,
): Promise<Result<T>> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const { port1, port2 } = new MessageChannel();
    let timer: number;
    function finish(error?: string) {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (error) {
        port1.postMessage('cancel');
        reject(new Error(error));
      }
      port1.close();
    }
    const cancel = () => finish('已取消');
    const arm = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => finish('远端传输超时，请检查连接后重试'), 60000);
    };
    signal.addEventListener('abort', cancel, { once: true });
    port1.onmessageerror = () => finish('无法读取远端数据');
    port1.onmessage = ({ data }) => {
      if (typeof data?.bytes === 'number') {
        progress(data.bytes);
        arm();
      } else if (data?.result) {
        finish();
        resolve(data.result);
      } else finish(data?.error || '远端传输失败');
    };
    arm();
    try {
      target.postMessage({ type: 'sr-transfer', req }, origin, [port2]);
    } catch {
      finish('无法连接远端文件通道');
    }
  });
}
