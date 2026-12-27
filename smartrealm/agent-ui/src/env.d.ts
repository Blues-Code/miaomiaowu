/// <reference types="vite/client" />

declare global {
  interface Window {
    __srSetVisible?: (vis: boolean) => void;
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
