import { useRef, useState } from 'react';
import { apiPost } from '../../shared/api';

interface ImportResult {
  profiles: number;
  nodes: number;
  rules: number;
  notes?: string[];
}

interface Note {
  text: string;
  bad?: boolean;
  more?: string[];
}

const MAX_FILE = 16 * 1024 * 1024;

/** 把规则和设置带到另一台电脑。文件由客户端写进“下载”文件夹，默认不含订阅、节点和密钥。 */
export function SettingsBundleRows() {
  const fileRef = useRef<HTMLInputElement>(null);
  const [withPrivate, setWithPrivate] = useState(false);
  const [busy, setBusy] = useState<'' | 'export' | 'import'>('');
  const [note, setNote] = useState<Note | null>(null);

  const run = async (kind: 'export' | 'import', work: () => Promise<Note>) => {
    setBusy(kind);
    setNote(null);
    try {
      setNote(await work());
    } catch (e) {
      setNote({ text: e instanceof Error ? e.message : '没有成功，请重试', bad: true });
    } finally {
      setBusy('');
    }
  };

  const exportNow = () =>
    run('export', async () => {
      const res = await apiPost<{ path?: string }>('/api/settings-bundle', { export: true, private: withPrivate });
      return { text: `已保存到 ${res.path}${withPrivate ? '。里面有密码，请不要发给别人' : ''}` };
    });

  const importFile = (file: File | undefined) => {
    if (!file) return;
    void run('import', async () => {
      if (file.size > MAX_FILE) throw new Error('文件太大，不是灵域导出的设置');
      const res = await apiPost<{ result: ImportResult }>('/api/settings-bundle', { content: await file.text() });
      const r = res.result;
      const parts = [`${r.rules} 条规则`, r.profiles && `${r.profiles} 份订阅`, r.nodes && `${r.nodes} 个节点`].filter(Boolean);
      return { text: `已导入 ${parts.join('、')}`, more: r.notes };
    });
  };

  return (
    <div className="set-card">
      <div className="set-row">
        <div>
          <div className="set-row-title">导出设置</div>
          <div className="set-row-sub">包括分流规则、应用名单、家宽出口和偏好。不包含登录信息和远程密码。</div>
          <label className="sb-private">
            <input type="checkbox" checked={withPrivate} onChange={(e) => setWithPrivate(e.target.checked)} disabled={!!busy} />
            <span>同时导出订阅、节点和自建服务器（含密码）</span>
          </label>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => void exportNow()} disabled={!!busy}>
          {busy === 'export' ? '正在导出…' : '导出'}
        </button>
      </div>
      <div className="set-row">
        <div>
          <div className="set-row-title">导入设置</div>
          <div className="set-row-sub">规则会换成文件里的内容；订阅和节点只会增加，不会删除现有的。</div>
        </div>
        <button type="button" className="btn btn-sm" onClick={() => fileRef.current?.click()} disabled={!!busy}>
          {busy === 'import' ? '正在导入…' : '选择文件'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".json"
          aria-label="选择设置文件"
          style={{ display: 'none' }}
          onChange={(e) => {
            importFile(e.target.files?.[0]);
            e.target.value = ''; // 改过同一个文件后可以再选一次
          }}
        />
      </div>
      {note ? (
        <div className={`sb-note${note.bad ? ' bad' : ''}`} role={note.bad ? 'alert' : 'status'}>
          {note.text}
          {note.more?.map((x) => <div key={x}>{x}</div>)}
        </div>
      ) : null}
    </div>
  );
}
