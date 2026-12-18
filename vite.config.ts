import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_'],
  build: {
    target: 'es2022',
    // 桌宠窗口的 three + three-vrm 本身约 0.9MB，从本地磁盘加载，不需要再拆；
    // 聊天、办公、截屏窗口已经各自按需拆包。阈值只用来发现意外变大的包。
    chunkSizeWarningLimit: 1100,
  },
});
