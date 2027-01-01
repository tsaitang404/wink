import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf-8'));
const readerPath = createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm');

// receiver 部署到 GitHub Pages 项目页（/wink/ 子路径）——必须用相对 base
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [viteSingleFile()],
  server: {
    host: true, // 局域网可访问
  },
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('../shared/', import.meta.url)),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // 离线打开 HTML 时不能依赖 CDN 或相邻的 .wasm 文件。
    __ZXING_READER_BASE64__: JSON.stringify(readFileSync(readerPath).toString('base64')),
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
  },
});
