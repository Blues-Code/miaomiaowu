import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { fmtBytes } from '../../shared/format';
import type { Directory } from '../../shared/transfer';
import { FileIcon, Glyph } from './TransferIcons';
import type { Pane, Source } from './useTransfer';

export function fileSize(bytes: number) {
  if (bytes < 1024 || bytes >= 1024 ** 3) return fmtBytes(bytes);
  const mb = bytes >= 1024 ** 2;
  return Number((bytes / (mb ? 1024 ** 2 : 1024)).toFixed(1)) + (mb ? ' MB' : ' KB');
}

function modified(seconds: number) {
  if (!seconds) return '—';
  const d = new Date(seconds * 1000);
  const today = new Date();
  const time = d.toTimeString().slice(0, 5);
  if (d.toDateString() === today.toDateString()) return '今天 ' + time;
  const date = d.getMonth() + 1 + '/' + d.getDate();
  return d.getFullYear() === today.getFullYear() ? date + ' ' + time : d.getFullYear() + '/' + date;
}

function breadcrumbs(d: Directory) {
  const sep = d.dir.includes('\\') ? '\\' : '/';
  const root = [d.home, d.desktop, d.downloads].find((p) => p && (d.dir === p || d.dir.startsWith(p + sep)));
  const parts = root ? d.dir.slice(root.length).split(sep).filter(Boolean) : [];
  const out = [{ name: root === d.home ? '主目录' : root || d.dirLabel, path: root || d.dir }];
  for (const part of parts) {
    const path = out.at(-1)!.path + sep + part;
    out.push({ path, name: path === d.desktop ? '桌面' : path === d.downloads ? '下载' : part });
  }
  return out;
}

type Props = {
  pane: Pane;
  name: string;
  remote: boolean;
  ready: boolean;
  canCopy: boolean;
  copy: (entries: Source[]) => void;
  startDrag: (entries: Source[]) => void;
  drop: (e: DragEvent) => void;
  choose?: () => void;
};

const columns = { name: '名称', size: '大小', modTime: '修改时间' };
type Column = keyof typeof columns;
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

export function TransferPane({ pane, name, remote, ready, canCopy, copy, startDrag, drop, choose }: Props) {
  const { data, selected, select, navigate, dir, loading, error } = pane;
  const [sort, setSort] = useState<Column>('name');
  const [ascending, setAscending] = useState(true);
  const [over, setOver] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: Source[] }>();
  const [places, setPlaces] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const anchor = useRef(-1);
  const windows = /^[A-Za-z]:/.test(dir);
  const rows = useMemo(
    () =>
      [...(data?.entries || [])].sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        const diff = sort === 'name' ? collator.compare(a.name, b.name) : a[sort] - b[sort];
        return ascending ? diff : -diff;
      }),
    [data, sort, ascending],
  );

  useEffect(() => {
    anchor.current = -1;
    if (list.current) list.current.scrollTop = 0;
  }, [dir, sort, ascending]);
  useEffect(() => {
    if (!places && !menu) return;
    function dismiss() {
      setMenu(undefined);
      setPlaces(false);
    }
    function outside(e: Event) {
      if (!(e.target as Element).closest('.tf-menu')) dismiss();
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        dismiss();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [menu, places]);

  function pick(row: Source, index: number, toggle: boolean, range: boolean) {
    if (range && anchor.current !== -1) {
      const a = anchor.current;
      select(rows.slice(Math.min(a, index), Math.max(a, index) + 1).filter((r) => !r.isDir));
    } else {
      anchor.current = index;
      select(!toggle ? [row] : selected.includes(row) ? selected.filter((r) => r !== row) : [...selected, row]);
    }
  }
  const all = rows.filter((r) => !r.isDir);
  const allSelected = !!all.length && selected.length === all.length;
  return (
    <section
      className={'tf-pane' + (over ? ' tf-over' : '')}
      aria-label={remote ? '远端' : '本机'}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        drop(e);
      }}
    >
      <div className="tf-device">
        <Glyph id={remote ? 'pc' : 'mac'} size={23} />
        {remote && <i className={ready ? 'online' : ''} />}
        <strong title={name}>
          {remote ? '远端' : '本机'} · {name}
        </strong>
        {choose && (
          <button title="从本机选择其他文件上传" aria-label="选择其他文件上传" onClick={choose}>
            <Glyph id="add" />
          </button>
        )}
      </div>
      <div className="tf-tools">
        <div className="tf-crumbs" title={dir}>
          <button title="常用位置" aria-label="常用位置" aria-expanded={places} onClick={() => setPlaces(true)}>
            <Glyph id={windows ? 'disk' : 'home'} />
            <span className="tf-caret">▾</span>
          </button>
          {data &&
            breadcrumbs(data).map((item, i) => (
              <button key={item.path} title={item.path} onClick={() => navigate(item.path)}>
                {i > 0 && <Glyph id="next" size={13} />}
                <span>{item.name}</span>
              </button>
            ))}
        </div>
        {places && (
          <div className="tf-menu">
            {Object.entries({ desktop: '桌面', downloads: '下载', home: '主目录' }).map(([place, label]) => (
              <button
                key={place}
                onClick={() => {
                  setPlaces(false);
                  navigate(place);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <button
          title="上一级"
          aria-label="上一级"
          disabled={!data?.parent || loading}
          onClick={() => navigate(data!.parent)}
        >
          <Glyph id="up" />
        </button>
        <button title="刷新" aria-label="刷新" onClick={pane.refresh}>
          <Glyph id="refresh" />
        </button>
      </div>
      <div className="tf-grid tf-head">
        <input
          type="checkbox"
          aria-label="全选文件"
          checked={allSelected}
          disabled={!all.length || loading || !!error}
          onChange={() => select(allSelected ? [] : all)}
        />
        {(Object.keys(columns) as Column[]).map((key) => (
          <button
            key={key}
            onClick={() => {
              setAscending(key !== sort || !ascending);
              setSort(key);
            }}
          >
            {columns[key]}
            {sort === key && <span className="tf-caret">{ascending ? '▲' : '▼'}</span>}
          </button>
        ))}
      </div>
      <div
        className="tf-rows"
        ref={list}
        onClick={(e) => {
          if (e.target === e.currentTarget) select([]);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
            e.preventDefault();
            select(all);
          }
        }}
      >
        {error || loading || !rows.length ? (
          <div className={'tf-empty' + (error ? ' tf-danger' : '')}>
            {loading ? '正在读取…' : error || '此文件夹为空'}
          </div>
        ) : (
          rows.map((row, i) => {
            const checked = selected.includes(row);
            const group = checked ? selected : [row];
            return (
              <div
                key={row.path}
                className={'tf-grid tf-row' + (checked ? ' chosen' : '')}
                role="button"
                tabIndex={0}
                aria-pressed={checked}
                title={row.name}
                draggable={!row.isDir}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'copy';
                  e.dataTransfer.setData('application/x-sr-files', remote ? 'remote' : 'local');
                  select(group);
                  startDrag(group);
                }}
                onClick={(e) => {
                  if (!row.isDir) pick(row, i, e.ctrlKey || e.metaKey, e.shiftKey);
                }}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter') row.isDir ? navigate(row.path) : canCopy && copy(group);
                  if (e.key === ' ' && !row.isDir) {
                    e.preventDefault();
                    pick(row, i, true, e.shiftKey);
                  }
                }}
                onDoubleClick={() => {
                  if (row.isDir) navigate(row.path);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  if (!row.isDir) select(group);
                  const bounds = e.currentTarget.closest('dialog')!.getBoundingClientRect();
                  setMenu({
                    x: Math.min(e.clientX, bounds.right - 165) - bounds.left,
                    y: Math.min(e.clientY, bounds.bottom - 98) - bounds.top,
                    entries: group,
                  });
                }}
              >
                {row.isDir ? (
                  <span />
                ) : (
                  <input
                    type="checkbox"
                    aria-label={'选择 ' + row.name}
                    checked={checked}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => pick(row, i, true, false)}
                  />
                )}
                <div className="tf-filename">
                  <FileIcon entry={row} windows={windows} />
                  <span>{row.name}</span>
                </div>
                <span>{row.isDir ? '—' : fileSize(row.size)}</span>
                <span>{modified(row.modTime)}</span>
              </div>
            );
          })
        )}
        {data?.truncated && <div className="tf-empty">仅显示前 {rows.length} 项</div>}
      </div>
      {menu && (
        <div className="tf-menu" style={{ top: menu.y, left: menu.x }}>
          {menu.entries[0].isDir ? (
            <button
              onClick={() => {
                navigate(menu.entries[0].path);
                setMenu(undefined);
              }}
            >
              打开文件夹
            </button>
          ) : (
            <button
              disabled={!canCopy}
              onClick={() => {
                copy(menu.entries);
                setMenu(undefined);
              }}
            >
              {remote ? '下载到本机' : '上传到远端'} · {menu.entries.length} 项
            </button>
          )}
          <button
            onClick={() => {
              pane.refresh();
              setMenu(undefined);
            }}
          >
            刷新目录
          </button>
        </div>
      )}
    </section>
  );
}
