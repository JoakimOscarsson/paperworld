import { defineConfig, type Plugin } from 'vite';
import { resolve, join } from 'node:path';
import { mkdirSync, createWriteStream } from 'node:fs';

/**
 * Dev only: POST /__debug/save?dir=<rec>&name=<file> writes the request body to debug/<rec>/<file>, so the
 * debug recorder (src/debugRecorder.ts) can drop recordings straight into the project.
 */
function debugSave(): Plugin {
  const safe = (s: string | null) => (s && /^[\w.-]{1,80}$/.test(s) && !s.startsWith('.') ? s : null);
  return {
    name: 'debug-save',
    configureServer(server) {
      server.middlewares.use('/__debug/save', (req, res) => {
        const url = new URL(req.url ?? '', 'http://x');
        const dir = safe(url.searchParams.get('dir')), name = safe(url.searchParams.get('name'));
        if (req.method !== 'POST' || !dir || !name) {
          res.statusCode = 400;
          res.end('bad request');
          return;
        }
        const folder = resolve(__dirname, 'debug', dir);
        mkdirSync(folder, { recursive: true });
        const out = createWriteStream(join(folder, name));
        req.pipe(out);
        out.on('finish', () => res.end('ok'));
        out.on('error', (e) => {
          res.statusCode = 500;
          res.end(String(e));
        });
      });
    },
  };
}

export default defineConfig({
  plugins: [debugSave()],
  server: { port: 5173, host: 'localhost', watch: { ignored: ['**/debug/**'] } },
  build: {
    chunkSizeWarningLimit: 700, // three.js, loaded lazily
    rollupOptions: {
      input: {
        // the app: the camera, the world, a help and a settings overlay
        main: resolve(__dirname, 'index.html'),
        // the tracker's and the world's debug page: every setting, overlays, profiler, recorder
        debug: resolve(__dirname, 'debug.html'),
        // standalone sandbox for the 3D world (src/world), no camera or tracker
        world: resolve(__dirname, 'world.html'),
      },
    },
  },
});
