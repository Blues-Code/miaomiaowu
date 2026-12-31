import { useState } from 'react';
import type { RemoteFileEntry } from '../../shared/types';

const symbols = {
  transfer: 'M8 8h14l-4-4m4 4-4 4M16 16H2l4-4m-4 4 4 4',
  close: 'M5 5l14 14M19 5 5 19',
  max: 'M4 4h16v16H4z',
  restore: 'M8 7V3h13v13h-4M3 8h13v13H3z',
  mac: 'M4 17V5h16v12M2 18h20l-2 2H4z',
  pc: 'M2 3.5h20v13H2zM12 17v4M8 21h8',
  home: 'M2 11 12 2l10 9M5 9v12h5v-7h4v7h5V9',
  disk: 'M2 14l4-8h12l4 8v5H2zM2 14h20M18 16.5h.2',
  up: 'M12 21V4M4.5 11.5 12 4l7.5 7.5',
  refresh: 'M21 10a9 9 0 1 0-.5 6M21 4v6h-6',
  upload: 'M2 12h20M14 4l8 8-8 8',
  download: 'M22 12H2m8 8-8-8 8-8',
  next: 'm9 6 6 6-6 6',
  check: 'm4 12 5 5L20 6',
  add: 'M12 4v16M4 12h16',
};

export function Glyph({ id, size = 16 }: { id: keyof typeof symbols; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={symbols[id]} />
    </svg>
  );
}

const kinds = {
  app: ['#307ef6', 'exe msi msix app dmg pkg apk'],
  link: ['#566be5', 'lnk url webloc desktop alias'],
  archive: ['#ed8512', 'zip rar gz tar 7z bz2 xz tgz zst'],
  pdf: ['#df4249', 'pdf'],
  image: ['#09a9a3', 'jpg jpeg png webp gif heic ico svg tiff bmp avif'],
  sheet: ['#159653', 'xls xlsx csv numbers ods'],
  word: ['#2465d3', 'doc docx rtf pages odt'],
  slides: ['#db582f', 'ppt pptx key odp'],
  settings: ['#7795b9', 'ini conf cfg plist reg toml yaml yml'],
  video: ['#8150de', 'mp4 avi mkv mov flv webm m4v'],
  music: ['#da4386', 'mp3 m4a wav flac ogg aac'],
  code: ['#455fb2', 'html css js ts jsx tsx json go swift py sh bat cmd java rs xml'],
  text: ['#607a99', 'txt log md'],
  file: ['#8497b1', ''],
};
type Kind = keyof typeof kinds;
const extensions = new Map<string, Kind>();
for (const kind of Object.keys(kinds) as Kind[]) {
  for (const ext of kinds[kind][1].split(' ')) extensions.set(ext, kind);
}

function mark(kind: Kind) {
  switch (kind) {
    case 'link':
      return (
        <>
          <path fill="#fff" d="M5 7h18v2H5zM6 4h2v2H6zm4 0h2v2h-2z" />
          <rect x="0" y="13" width="14" height="14" rx="3" fill="white" />
          <path d="M3 24l8-8m-7 0h7v7" stroke="#2457cd" strokeWidth="2.2" fill="none" />
        </>
      );
    case 'app':
      return <path d="M6 6h7v7H6zm9 0h7v7h-7zM6 15h7v7H6zm9 0h7v7h-7z" />;
    case 'image':
      return (
        <>
          <circle cx="9" cy="9" r="3" />
          <path d="m3 22 7-9 4 4 5-7 6 12z" opacity=".92" />
        </>
      );
    case 'video':
      return <path d="M10 7v14l11-7z" />;
    case 'music':
      return <path d="M11 7l10-2v13a3.5 3.5 0 1 1-2-3V10l-6 1v9a3.5 3.5 0 1 1-2-3z" />;
    case 'code':
      return <path d="m10 10-5 5 5 5m8-10 5 5-5 5m-3-12-2 14" stroke="#fff" strokeWidth="2" fill="none" />;
    case 'archive':
      return (
        <path
          fillRule="evenodd"
          d="M10 2h3v3h-3zm3 3h3v3h-3zm-3 3h3v3h-3zm3 3h3v3h-3zm-3 4h6v6a3 3 0 0 1-6 0zm2 4h2v2h-2z"
        />
      );
    case 'pdf':
    case 'sheet':
    case 'word':
    case 'slides':
      return (
        <text
          x="13.5"
          y="21"
          fontSize={kind === 'pdf' ? 9 : 15}
          textAnchor="middle"
          fontWeight="800"
          fontFamily="Arial, sans-serif"
        >
          {{ pdf: 'PDF', sheet: 'X', word: 'W', slides: 'P' }[kind]}
        </text>
      );
    default:
      return <path d="M8 11h11v1.7H8zm0 4h12v1.7H8zm0 4h8v1.7H8z" />;
  }
}

export function FileIcon({ entry, windows }: { entry: RemoteFileEntry; windows: boolean }) {
  const [broken, setBroken] = useState('');
  const src = entry.icon;
  if (src && src !== broken && src.length < 65536 && /^data:image\/png;base64,[a-zA-Z0-9+/]+=*$/.test(src)) {
    return <img className="tf-icon" draggable={false} src={src} alt="" onError={() => setBroken(src)} />;
  }
  const kind = extensions.get(entry.name.split('.').pop()!.toLowerCase()) || 'file';
  const appBundle = entry.isDir && /\.app$/i.test(entry.name);
  const square = ['app', 'link', 'image', 'video', 'music'].includes(kind);
  return (
    <svg className="tf-icon" viewBox="0 0 28 28" fill="white" aria-hidden="true">
      {entry.isDir && !appBundle ? (
        <>
          <path d="M1 7q0-3 3-3h7l3 3h10q3 0 3 3v12H1z" fill={windows ? '#e5a11a' : '#2374da'} />
          <path d="M3 9h22v7H3z" opacity=".85" />
          <rect x="1" y="10" width="26" height="15" rx="3" fill={windows ? '#ffbf30' : '#3599fb'} />
          <path d="M1 13q0-3 3-3h20q3 0 3 3v6L1 21z" opacity=".16" />
        </>
      ) : kind === 'settings' ? (
        <g fill={kinds.settings[0]}>
          {Array.from({ length: 8 }, (_, i) => (
            <rect key={i} transform={`rotate(${45 * i} 14 14)`} x="11.5" y="1" width="5" height="7" rx="1" />
          ))}
          <circle cx="14" cy="14" r="10.5" />
          <circle cx="14" cy="14" r="4.5" fill="#fff" />
        </g>
      ) : (
        <>
          {square ? (
            <rect x="2" y="2" width="24" height="24" rx="5" fill={kinds[kind][0]} />
          ) : (
            <>
              <path d="M3 5q0-3 3-3h11l8 8v13q0 3-3 3H6q-3 0-3-3z" fill={kinds[kind][0]} />
              <path opacity=".47" d="M17 2v6q0 2 2 2h6z" />
            </>
          )}
          <path opacity=".1" d="M4 5q0-2 2-2h10l8 8v1L4 16z" />
          {appBundle ? (
            <path d="M6 18h16M10 6l10 16M17 6 8 22" stroke="white" strokeWidth="2.5" strokeLinecap="round" />
          ) : (
            mark(kind)
          )}
        </>
      )}
    </svg>
  );
}
