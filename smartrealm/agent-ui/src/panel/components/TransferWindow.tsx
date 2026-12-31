import { useEffect, useRef, useState, type DragEvent } from 'react';
import { isWindowsOS } from '../../shared/api';
import { maxTransferBytes } from '../../shared/transfer';
import { FileIcon, Glyph } from './TransferIcons';
import { TransferPane, fileSize } from './TransferPane';
import { useDirectory, useQueue, type Connection, type Job, type Source } from './useTransfer';
import '../styles/transfer.css';

function summary(entries: Source[]) {
  return entries.length
    ? '已选 ' + entries.length + ' 项 · ' + fileSize(entries.reduce((n, e) => n + e.size, 0))
    : '';
}
function eta(seconds: number) {
  const s = Math.ceil(seconds);
  return s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
}

function QueueRow({
  job,
  cancel,
  retry,
  ready,
}: {
  job: Job;
  cancel: () => void;
  retry: () => void;
  ready: boolean;
}) {
  const { entry, upload, bytes, speed, state } = job;
  const pct = Math.min(99, Math.floor((bytes / Math.max(entry.size, 1)) * 100));
  const active = state === 'running' || state === 'queued';
  return (
    <div className="tf-job" title={(job.message || entry.name) + ' · ' + job.dir}>
      <FileIcon entry={entry} windows={false} />
      <div className="tf-job-name">
        <strong>{entry.name}</strong>
        <small>
          {upload ? '本机 → 远端' : '远端 → 本机'} · {fileSize(entry.size)}
        </small>
      </div>
      {state === 'running' ? (
        <>
          <div className="tf-meter">
            <progress value={pct} max={100} />
            <span>{pct}%</span>
          </div>
          <div className="tf-rate">
            {bytes === entry.size ? (
              '正在保存…'
            ) : speed ? (
              <>
                {fileSize(speed)}/s<small>剩余 {eta((entry.size - bytes) / speed)}</small>
              </>
            ) : (
              '正在读取…'
            )}
          </div>
        </>
      ) : (
        <span className={state === 'failed' ? 'tf-danger' : 'tf-status'}>
          {state === 'done' ? '已保存至 ' + job.dir : state === 'queued' ? '等待中' : job.message}
        </span>
      )}
      {active ? (
        <button aria-label="取消传输" title="取消传输" onClick={cancel}>
          <Glyph id="close" />
        </button>
      ) : (
        state !== 'done' &&
        entry.size <= maxTransferBytes && (
          <button disabled={!ready} onClick={retry}>
            重试
          </button>
        )
      )}
    </div>
  );
}

export function TransferWindow(props: Connection & { name: string; onClose: () => void }) {
  const { frame, origin, ready, onClose, name } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const drag = useRef<{ remote: boolean; entries: Source[] } | undefined>(undefined);
  const [full, setFull] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const [legacyProgress, setLegacyProgress] = useState('');
  const [history, setHistory] = useState(false);
  const local = useDirectory(false, props);
  const remote = useDirectory(true, props);
  const { jobs, enqueue, current, cancel, retry } = useQueue(props);
  const pending = jobs.filter((j) => j.state === 'running' || j.state === 'queued');
  const done = jobs.filter((j) => j.state === 'done');
  const interrupted = jobs.filter((j) => j.state === 'failed' || j.state === 'canceled');
  const legacy = !!remote.data && !remote.data.transferRPC;
  const canUpload = ready && !!remote.data && !remote.loading && !remote.error;
  const systemDownload = legacy || remote.selected.some((e) => e.size > maxTransferBytes);
  const canDownload = canUpload && (systemDownload || (!!local.data && !local.loading && !local.error));
  const visible = history ? done : [...pending, ...interrupted];
  const lastDone = done.at(-1);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  // Collapse bursts of small files into one refresh per destination pane.
  const uploaded = done.filter((job) => job.upload).at(-1);
  const downloaded = done.filter((job) => !job.upload).at(-1);
  useEffect(() => {
    if (!uploaded || uploaded.dir !== remote.dir) return;
    const timer = window.setTimeout(remote.refresh, 140);
    return () => window.clearTimeout(timer);
  }, [uploaded, remote.refresh]);
  useEffect(() => {
    if (!downloaded || downloaded.dir !== local.dir) return;
    const timer = window.setTimeout(local.refresh, 140);
    return () => window.clearTimeout(timer);
  }, [downloaded, local.refresh]);
  useEffect(() => {
    if (!legacy) return;
    function legacyResult(e: MessageEvent) {
      if (e.source !== frame || e.origin !== origin) return;
      const d = e.data;
      if (d?.type === 'sr-file-upload-progress') setLegacyProgress(String(d.name) + ' · ' + Number(d.pct) + '%');
      if (d?.type === 'sr-file-uploaded') {
        setLegacyProgress('');
        setNotice(d.ok ? String(d.msg || '上传完成') : String(d.error || '上传失败'));
        if (d.ok) remote.refresh();
      }
    }
    window.addEventListener('message', legacyResult);
    return () => window.removeEventListener('message', legacyResult);
  }, [legacy, frame, origin, remote.refresh]);

  function copy(upload: boolean, entries: Source[]) {
    if (!entries.length || !frame) return;
    setNotice('');
    if (upload ? !canUpload : !canDownload) {
      setNotice('请先打开可用的目标目录');
      return;
    }
    if (!upload && (legacy || entries.some((e) => e.size > maxTransferBytes))) {
      if (entries.length !== 1) {
        setNotice('系统下载请一次选择一个文件');
        return;
      }
      frame.postMessage({ type: 'sr-file-download', path: entries[0].path, name: entries[0].name }, origin);
      setNotice('已请求系统下载，请在系统下载目录查看');
    } else if (legacy) {
      const files = entries.map((e) => e.file).filter((f): f is File => !!f);
      if (files.length !== entries.length) {
        picker.current?.click();
        return;
      }
      frame.postMessage({ type: 'sr-file-upload-files', dir: remote.dir, files }, origin);
      setNotice('已请求旧版远端接收文件');
    } else {
      enqueue(upload, entries, upload ? remote.dir : local.dir);
      setHistory(false);
    }
    (upload ? local : remote).select([]);
  }
  function external(files: FileList) {
    copy(
      true,
      Array.from(files, (file) => ({
        name: file.name,
        size: file.size,
        path: '',
        isDir: false,
        modTime: file.lastModified / 1000,
        file,
      })),
    );
  }
  function drop(toRemote: boolean, e: DragEvent) {
    e.stopPropagation();
    const source = drag.current;
    drag.current = undefined;
    if (source && source.remote !== toRemote) copy(toRemote, source.entries);
    else if (!source && e.dataTransfer.files.length) {
      if (Array.from(e.dataTransfer.items).some((item) => item.webkitGetAsEntry?.()?.isDirectory)) {
        setNotice('暂不支持整夹传输，请打开文件夹后多选文件');
      } else if (toRemote) external(e.dataTransfer.files);
      else setNotice('请将本机文件拖到右侧远端目录');
    }
  }
  function close() {
    if (current || legacyProgress) setConfirm(true);
    else onClose();
  }
  return (
    <dialog
      ref={dialog}
      className={'tf-window' + (full ? ' tf-full' : '')}
      aria-label="文件传输"
      onCancel={(e) => {
        e.preventDefault();
        if (confirm) setConfirm(false);
        else close();
      }}
      onDragEnd={() => {
        drag.current = undefined;
      }}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!drag.current && e.dataTransfer.files.length) external(e.dataTransfer.files);
      }}
    >
      <header onDoubleClick={() => setFull(!full)}>
        <Glyph id="transfer" size={25} />
        <h2>文件传输</h2>
        <button aria-label={full ? '还原' : '最大化'} onClick={() => setFull(!full)}>
          <Glyph id={full ? 'restore' : 'max'} />
        </button>
        <button aria-label="关闭" onClick={close}>
          <Glyph id="close" size={19} />
        </button>
      </header>
      <input
        ref={picker}
        hidden
        type="file"
        multiple
        onChange={(e) => {
          if (e.target.files) external(e.target.files);
          e.target.value = '';
        }}
      />
      <div className="tf-panes">
        <TransferPane
          pane={local}
          name={isWindowsOS ? 'Windows' : 'Mac'}
          remote={false}
          ready
          choose={() => picker.current?.click()}
          canCopy={canUpload}
          copy={(rows) => copy(true, rows)}
          startDrag={(entries) => {
            drag.current = { remote: false, entries };
          }}
          drop={(e) => drop(false, e)}
        />
        <TransferPane
          pane={remote}
          name={name}
          remote
          ready={ready}
          canCopy={canDownload}
          copy={(rows) => copy(false, rows)}
          startDrag={(entries) => {
            drag.current = { remote: true, entries };
          }}
          drop={(e) => drop(true, e)}
        />
      </div>
      <div className="tf-actions">
        <span>{summary(local.selected)}</span>
        <button
          disabled={!canUpload || (!legacy && !local.selected.length)}
          onClick={() => (legacy ? picker.current?.click() : copy(true, local.selected))}
        >
          {legacy ? '选择上传' : '上传'} <Glyph id="upload" />
        </button>
        <button disabled={!canDownload || !remote.selected.length} onClick={() => copy(false, remote.selected)}>
          <Glyph id="download" /> {systemDownload ? '系统下载' : '下载'}
        </button>
        <span>{summary(remote.selected)}</span>
      </div>
      {legacyProgress ? (
        <div className="tf-note">
          {legacyProgress}
          <button onClick={() => frame?.postMessage({ type: 'sr-file-upload-cancel' }, origin)}>取消</button>
        </div>
      ) : (
        (notice || legacy) && (
          <div className="tf-note" role="status">
            {notice || '旧版远端使用系统文件选择和下载，升级对方客户端后可跨栏传输。'}
            {notice && (
              <button onClick={() => setNotice('')}>
                <Glyph id="close" />
              </button>
            )}
          </div>
        )
      )}
      <div className="tf-queue">
        <div className="tf-tabs">
          <strong>传输队列</strong>
          <button aria-pressed={!history} onClick={() => setHistory(false)}>
            进行中 {pending.length}
            {interrupted.length > 0 && ' · 未完成 ' + interrupted.length}
          </button>
          <button aria-pressed={history} onClick={() => setHistory(true)}>
            已完成 {done.length}
          </button>
        </div>
        <div className="tf-jobs">
          {visible.map((job) => (
            <QueueRow
              key={job.id}
              job={job}
              cancel={() => cancel(job.id)}
              ready={ready}
              retry={() => {
                retry(job);
                setHistory(false);
              }}
            />
          ))}
          {!visible.length && (
            <div className="tf-empty">
              {history
                ? '暂无已完成的传输'
                : done.length
                  ? '传输完成 · ' + lastDone?.entry.name
                  : legacy
                    ? '暂无传输任务'
                    : '选择文件后点击上传或下载，也可以直接拖到另一栏'}
            </div>
          )}
        </div>
      </div>
      {confirm && (
        <div className="tf-confirm">
          <div>
            <strong>关闭会中止未完成的传输</strong>
            <button autoFocus onClick={() => setConfirm(false)}>
              继续传输
            </button>
            <button
              className="tf-danger"
              onClick={() => {
                if (legacyProgress) frame?.postMessage({ type: 'sr-file-upload-cancel' }, origin);
                onClose();
              }}
            >
              中止并关闭
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
