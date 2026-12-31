/// <reference types="vite/client" />
import { useRef, useState } from 'react';
import selfhost from '../../../../selfhost/README.md?raw';
import relay from '../../../../relay/README.md?raw';

const topics = { local: '直接使用', remote: '远程中转', mesh: '独立组网', server: '完整服务端', build: '构建客户端' };
type Topic = keyof typeof topics;

// 随客户端打包仓库里的说明。只渲染标题、段落和代码，不加载外部网页或执行 HTML。
const sections = selfhost.split(/(?=^## )/m);
function section(title: string) {
  return sections.find((part) => part.startsWith(`## ${title}`)) || selfhost;
}
const guides: Record<Topic, string> = {
  local: sections[0] + section('直接使用'),
  remote: relay,
  mesh: section('独立组网'),
  server: section('完整服务端'),
  build: section('从 Fork'),
};

export function DeploymentGuide({ initial = 'local' }: { initial?: Topic }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [topic, setTopic] = useState<Topic>(initial);
  const [open, setOpen] = useState(false);

  function inline(line: string) {
    return line.split(/(`[^`]+`|\[[^\]]+\]\(\.\.\/relay\/README\.md\))/).map((part, i) => {
      if (part.startsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
      if (part.endsWith('](../relay/README.md)')) {
        return <button className="link-btn" type="button" key={i} onClick={() => setTopic('remote')}>{topics.remote}</button>;
      }
      return part;
    });
  }

  return (
    <>
      <button type="button" className="link-btn" onClick={() => {
        setTopic(initial);
        setOpen(true);
        dialog.current?.showModal();
      }}>查看部署文档</button>
      <dialog className="deployment-guide" ref={dialog} aria-label="部署文档" onClose={() => setOpen(false)}>
        <header>
          {Object.entries(topics).map(([id, title]) => (
            <button type="button" className={topic === id ? 'btn btn-sm btn-primary' : 'btn btn-sm'}
              key={id} aria-pressed={topic === id} onClick={() => setTopic(id as Topic)}>{title}</button>
          ))}
          <button type="button" className="link-btn" onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        {open ? (
          <article key={topic}>
            {guides[topic].split(/^```.*\r?$/m).map((part, i) => i % 2
              ? <pre key={i}>{part.replace(/^\r?\n|\r?\n$/g, '')}</pre>
              : part.trim().split(/\r?\n/).map((line, j) => {
                  const key = `${i}-${j}`;
                  if (/^#{1,3} /.test(line)) return <h3 key={key}>{line.replace(/^#+ /, '')}</h3>;
                  return line && <p key={key}>{inline(line.replace(/^- /, '• '))}</p>;
                }))}
          </article>
        ) : null}
      </dialog>
    </>
  );
}
