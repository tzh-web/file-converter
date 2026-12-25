import { defineConfig, loadEnv } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  const cfToken = (
    env.VITE_CF_WEB_ANALYTICS_TOKEN ||
    process.env.VITE_CF_WEB_ANALYTICS_TOKEN ||
    '6866512ea6134816ae59e2ac1a1dc991'
  ).trim();

  return {
    base: command === 'build' ? './' : '/',
    worker: {
      format: 'es',
    },
    optimizeDeps: {
      exclude: [
        '@jsquash/avif',
        '@jsquash/jpeg',
        '@jsquash/jxl',
        '@jsquash/oxipng',
        '@jsquash/webp',
        'libheif-js',
        'pdfjs-dist',
      ],
    },
    assetsInclude: ['**/*.wasm'],
    build: {
      target: 'es2022',
      sourcemap: false,
      chunkSizeWarningLimit: 2500,
    },
    plugins: [
      {
        name: 'cloudflare-web-analytics',
        transformIndexHtml() {
          if (command !== 'build' || !cfToken) return [];
          return [
            {
              tag: 'script',
              attrs: {
                type: 'module',
                src: 'https://static.cloudflareinsights.com/beacon.min.js',
                'data-cf-beacon': JSON.stringify({ token: cfToken }),
              },
              injectTo: 'body',
            },
          ];
        },
      },
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['favicon.svg', 'icons/icon-192.svg', 'icons/icon-512.svg'],
        manifest: {
          name: 'PixelForge — Local Big-File Image Converter',
          short_name: 'PixelForge',
          description:
            'Fast, 100% client-side image & PDF converter supporting big files, batch ZIP export, and offline WASM codecs with zero server uploads.',
          theme_color: '#f6f5f2',
          background_color: '#f6f5f2',
          display: 'standalone',
          scope: './',
          start_url: './',
          icons: [
            {
              src: 'icons/icon-192.svg',
              sizes: '192x192',
              type: 'image/svg+xml',
              purpose: 'any',
            },
            {
              src: 'icons/icon-512.svg',
              sizes: '512x512',
              type: 'image/svg+xml',
              purpose: 'any maskable',
            },
          ],
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
          globPatterns: ['**/*.{js,mjs,css,html,svg,png,ico,woff2}'],
          runtimeCaching: [
            {
              urlPattern: /\.wasm$/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'pixelforge-wasm-codecs',
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 90,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/.*/i,
              handler: 'StaleWhileRevalidate',
              options: {
                cacheName: 'pixelforge-fonts',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
      }),
    ],
  };
});
