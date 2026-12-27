import React from 'react';
import { isWindowsOS } from '../../shared/api';

export function BrandLogoSvg({ size = 20 }: { size?: number }) {
  return (
    <svg viewBox="0 0 48 48" width={size} height={size} fill="none">
      <path
        d="M33.5 31.5H17.2a7.2 7.2 0 0 1-1.1-14.3A9.6 9.6 0 0 1 34.4 17.5"
        stroke="#ffffff"
        strokeWidth="4.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="34.2" cy="24.5" r="4.0" fill="#40E2BC" />
    </svg>
  );
}

export function OsIcon({ os }: { os?: string }) {
  const low = (os || '').toLowerCase();
  if (low.includes('win')) {
    return (
      <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="1.9">
        <rect x="3" y="3" width="8" height="8" rx="1" />
        <rect x="13" y="3" width="8" height="8" rx="1" />
        <rect x="3" y="13" width="8" height="8" rx="1" />
        <rect x="13" y="13" width="8" height="8" rx="1" />
      </svg>
    );
  }
  if (low.includes('linux')) {
    return (
      <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="4" width="20" height="16" rx="2" />
        <polyline points="7 10 10 13 7 16" />
        <line x1="13" y1="16" x2="17" y2="16" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width={20} height={20} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <line x1="8" y1="21" x2="16" y2="21" />
      <line x1="12" y1="17" x2="12" y2="21" />
    </svg>
  );
}

export function EyeIcon({ visible }: { visible: boolean }) {
  if (visible) {
    return (
      <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
        <line x1="1" y1="1" x2="23" y2="23" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width={16} height={16} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

const FLAG_REGEX = /([\uD83C][\uDDE6-\uDDFF][\uD83C][\uDDE6-\uDDFF])/g;

export function NodeName({ name }: { name?: string }) {
  const text = name || '';
  if (!isWindowsOS) return <>{text}</>;
  const parts = text.split(FLAG_REGEX);
  return (
    <>
      {parts.map((part, idx) => {
        if (part.length === 4 && FLAG_REGEX.test(part)) {
          FLAG_REGEX.lastIndex = 0;
          const c1 = (part.codePointAt(0) ?? 0x1f1e6) - 0x1f1e6 + 65;
          const c2 = (part.codePointAt(2) ?? 0x1f1e6) - 0x1f1e6 + 65;
          return (
            <span className="region-tag" key={idx}>
              {String.fromCharCode(c1, c2)}
            </span>
          );
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      })}
    </>
  );
}
