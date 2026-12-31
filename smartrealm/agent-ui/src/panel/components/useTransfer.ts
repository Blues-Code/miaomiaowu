import { useCallback, useEffect, useRef, useState } from 'react';
import { authToken } from '../../shared/api';
import { fileRequest, maxTransferBytes, viewerCopy, type Directory } from '../../shared/transfer';
import type { RemoteFileEntry } from '../../shared/types';

export type Connection = { sid: string; origin: string; frame: Window | null; ready: boolean };
export type Source = RemoteFileEntry & { file?: File };
export type Job = {
  id: number;
  upload: boolean;
  entry: Source;
  dir: string;
  state: 'queued' | 'running' | 'done' | 'failed' | 'canceled';
  bytes: number;
  speed: number;
  message?: string;
};

function readViewerDir(frame: Window, origin: string, dir: string, signal: AbortSignal) {
  // Keep list compatible with viewers predating MessagePort support.
  return new Promise<Directory>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      cleanup();
      reject(new Error('读取远端目录超时，请刷新重试'));
    }, 20000);
    function cleanup() {
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      signal.removeEventListener('abort', cleanup);
    }
    function receive(e: MessageEvent) {
      const d = e.data;
      if (e.source !== frame || e.origin !== origin || d?.type !== 'sr-file-list-result') return;
      if (d.requestId !== undefined && d.requestId !== requestId) return;
      cleanup();
      if (
        !d.ok ||
        typeof d.dir !== 'string' ||
        !d.dir ||
        !Array.isArray(d.entries) ||
        !d.entries.every(
          (item: RemoteFileEntry) =>
            item &&
            typeof item.path === 'string' &&
            typeof item.name === 'string' &&
            typeof item.isDir === 'boolean' &&
            Number.isSafeInteger(item.size) &&
            item.size >= 0,
        )
      ) {
        reject(new Error(d.error || '读取远端目录失败'));
      } else resolve(d);
    }
    window.addEventListener('message', receive);
    signal.addEventListener('abort', cleanup, { once: true });
    frame.postMessage({ type: 'sr-file-list', dir, requestId }, origin);
  });
}

export function useDirectory(remote: boolean, { sid, origin, frame, ready }: Connection) {
  const [data, setData] = useState<Directory>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, select] = useState<Source[]>([]);
  const [request, load] = useState({ dir: remote ? 'desktop' : 'downloads' });
  // Reload the latest request, never navigate back to a job's old destination.
  const refresh = useCallback(() => load((previous) => ({ ...previous })), []);
  const navigate = useCallback((dir: string) => {
    setLoading(true);
    select([]);
    load({ dir });
  }, []);
  useEffect(() => {
    if (remote && (!ready || !frame)) {
      setLoading(false);
      setError('远端连接已断开，等待重连');
      return;
    }
    const ctrl = new AbortController();
    const { signal } = ctrl;
    setLoading(true);
    setError('');
    const { dir } = request;
    const listing = remote
      ? readViewerDir(frame!, origin, dir, signal)
      : fileRequest({ op: 'list', dir }, signal, () => {}, { sid, token: authToken });
    listing
      .then((value) => {
        if (signal.aborted) return;
        setData(value);
        select([]);
      })
      .catch((err) => {
        if (!signal.aborted) setError(err.message);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [request, remote, sid, frame, origin, ready]);
  return { data, selected, select, loading, error, navigate, refresh, dir: data?.dir || request.dir };
}
export type Pane = ReturnType<typeof useDirectory>;

export function useQueue({ sid, frame, origin, ready }: Connection) {
  const [jobs, setJobs] = useState<Job[]>([]);
  const sequence = useRef(0);
  const active = useRef<AbortController | null>(null);
  const current = jobs.find((j) => j.state === 'queued' || j.state === 'running');
  function enqueue(upload: boolean, entries: Source[], dir: string) {
    const additions: Job[] = entries.map((entry) => ({
      id: ++sequence.current,
      entry,
      upload,
      dir,
      state: 'queued',
      bytes: 0,
      speed: 0,
    }));
    setJobs((rows) => [...rows, ...additions]);
  }
  function update(id: number, changes: Partial<Job>) {
    setJobs((rows) => rows.map((row) => (row.id === id ? { ...row, ...changes } : row)));
  }
  function cancel(id: number) {
    if (current?.id === id) active.current?.abort();
    update(id, { state: 'canceled', message: '已取消' });
  }
  function retry(job: Job) {
    // Retry goes to the tail, so it never interrupts a running copy.
    setJobs((rows) => rows.filter((j) => j.id !== job.id));
    enqueue(job.upload, [job.entry], job.dir);
  }

  useEffect(() => {
    if (!current) return;
    const { entry, id, upload, dir } = current;
    if (!frame || !ready) {
      setJobs((rows) =>
        rows.map((j) =>
          j.state === 'running' || j.state === 'queued'
            ? { ...j, state: 'failed', message: '连接已断开，请重连后重试' }
            : j,
        ),
      );
      return;
    }
    const ctrl = new AbortController();
    active.current = ctrl;
    const { signal } = ctrl;
    const local = { sid, token: authToken };
    let started = performance.now();
    const progress = (bytes: number) => {
      if (signal.aborted) return;
      const seconds = (performance.now() - started) / 1000;
      update(id, { bytes, speed: seconds > 0.1 ? bytes / seconds : 0 });
    };
    update(id, { state: 'running' });
    async function copy(target: Window) {
      if (entry.size > maxTransferBytes) throw new Error('单个文件不能超过 512 MB');
      const read = { op: 'download', path: entry.path } as const;
      const file = upload
        ? entry.file?.slice() || (await fileRequest(read, signal, () => {}, local))
        : await viewerCopy(target, origin, read, signal, progress);
      signal.throwIfAborted();
      if (!(file instanceof Blob) || file.size !== entry.size) throw new Error('文件大小已变化，请刷新后重新选择');
      const write = { op: 'upload', name: entry.name, dir, file } as const;
      started = performance.now();
      const saved = upload
        ? await viewerCopy(target, origin, write, signal, progress)
        : await fileRequest(write, signal, () => {}, local);
      signal.throwIfAborted();
      if (saved.size !== file.size || typeof saved.name !== 'string') throw new Error('无法确认保存结果');
      update(id, { state: 'done', bytes: file.size, entry: { ...entry, name: saved.name, file: undefined } });
    }
    void copy(frame).catch((err) => {
      if (!signal.aborted) update(id, { state: 'failed', message: err.message });
    });
    return () => {
      ctrl.abort();
      active.current = null;
    };
    // An enqueued job has immutable source/destination; progress must not restart it.
  }, [current?.id, sid, frame, origin, ready]);
  return { jobs, current, enqueue, retry, cancel };
}
