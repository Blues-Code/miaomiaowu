/// <reference types="vite/client" />

declare global {
  interface Window {
    __srSetVisible?: (vis: boolean) => void;
    __srNativeDownloadEvent?: (ev: { ok?: boolean; msg?: string }) => void;
    webkit?: {
      messageHandlers?: {
        srNative?: {
          postMessage: (msg: Record<string, unknown>) => void;
        };
      };
    };
  }
}

export {};
