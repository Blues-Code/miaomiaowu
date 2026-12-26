declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        srNative?: {
          postMessage(msg: unknown): void;
        };
      };
    };
    chrome?: {
      webview?: {
        postMessage(msg: unknown): void;
      };
    };
  }
}

export {};
