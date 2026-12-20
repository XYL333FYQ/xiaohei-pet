import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

// 界面预览：真实的聊天/设置/办公界面 + 假后台，打包成一个静态网页，在普通浏览器里就能看。
// 正式程序用的是 vite.config.ts，不受影响。
const fake = fileURLToPath(new URL('./src/preview/fakeTauri.ts', import.meta.url));

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: './',
  // 预览只要界面，不带模型和动作文件
  publicDir: false,
  resolve: {
    alias: [
      { find: /^@tauri-apps\/api\/(core|event)$/, replacement: fake },
    ],
  },
  build: {
    outDir: 'dist-preview',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: { input: fileURLToPath(new URL('./preview.html', import.meta.url)) },
  },
});
