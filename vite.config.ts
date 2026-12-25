import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

function fontPreloadPlugin(): Plugin {
  let base = '/';

  return {
    name: 'font-preload',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        if (!ctx.bundle) return [];
        return Object.values(ctx.bundle)
          .filter((item) => item.type === 'asset' && item.fileName.endsWith('.woff2'))
          .sort((a, b) => a.fileName.localeCompare(b.fileName))
          .map((asset) => {
            const normalizedFileName = asset.fileName.replace(/^\/+/, '');
            return {
              tag: 'link',
              attrs: {
                rel: 'preload',
                href: `${base}${normalizedFileName}`,
                as: 'font',
                type: 'font/woff2',
                crossorigin: '',
              },
              injectTo: 'head' as const,
            };
          });
      },
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), fontPreloadPlugin()],
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 30,
            },
            {
              name: 'vendor-icons',
              test: /node_modules[\\/]lucide-react[\\/]/,
              priority: 10,
            },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
