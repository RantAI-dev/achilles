import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'react-vendor';
          }
          if (id.includes('/node_modules/@base-ui/react/')) {
            return 'base-ui';
          }
          if (
            id.includes('/node_modules/motion/') ||
            id.includes('/node_modules/framer-motion/')
          ) {
            return 'motion';
          }
          if (
            id.includes('/node_modules/react-day-picker/') ||
            id.includes('/node_modules/date-fns/')
          ) {
            return 'day-picker';
          }
          if (id.includes('/node_modules/mermaid/')) {
            return 'mermaid';
          }
          if (
            id.includes('/node_modules/react-markdown/') ||
            id.includes('/node_modules/remark-gfm/')
          ) {
            return 'markdown';
          }
          if (id.includes('/node_modules/lucide-react/')) {
            return 'icons';
          }
        },
      },
    },
  },
});
