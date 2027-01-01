import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const zxingPath = createRequire(import.meta.url).resolve('zxing-wasm/full/zxing_full.wasm');

// receiver 部署到 GitHub Pages 项目页（/wink/ 子路径）——必须用相对 base
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  plugins: [viteSingleFile()],
  define: {
    // 下载的接收页需要直接打开，不能依赖相邻文件或外部 CDN。
    __ZXING_FULL_BASE64__: JSON.stringify(readFileSync(zxingPath).toString('base64')),
  },
  server: {
    host: true, // 局域网可访问
  },
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('../shared/', import.meta.url)),
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
  },
});
