import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

const entry = process.env.VITE_ENTRY || 'panel';
const entryFile =
  entry === 'popover'
    ? 'popover.html'
    : entry === 'remote_viewer'
      ? 'remote_viewer.html'
      : 'panel.html';

export default defineConfig({
  root: __dirname,
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, '../agent/ui_dist'),
    emptyOutDir: false,
    target: 'es2020',
    assetsInlineLimit: 100000000,
    cssCodeSplit: false,
    minify: 'esbuild',
    rollupOptions: {
      input: path.resolve(__dirname, entryFile),
    },
  },
});
