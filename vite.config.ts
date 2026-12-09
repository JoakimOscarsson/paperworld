import { defineConfig, type Plugin } from 'vite';
import { resolve, join } from 'node:path';
import { mkdirSync, createWriteStream, createReadStream, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import basicSsl from '@vitejs/plugin-basic-ssl';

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

/**
 * Dev only: the debug recordings API of the Cloudflare Worker (worker/index.ts), on files in debug/, so the
 * table app's recorder (src/table/recorder.ts) works the same locally. Parts arrive in order: part 0 starts
 * the file, later parts are appended, so debug/<dir>/<file> is always the whole file so far. With REC_TOKEN
 * set in the environment, the token is checked as on Cloudflare.
 */
function recordingsApi(): Plugin {
  const ok = (s: string | undefined) => !!s && /^[\w.-]{1,80}$/.test(s) && !s.startsWith('.');
  const root = resolve(__dirname, 'debug');
  return {
    name: 'recordings-api',
    configureServer(server) {
      server.middlewares.use('/api/rec', (req, res) => {
        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader('content-type', typeof body === 'string' ? 'text/plain' : 'application/json');
          res.end(typeof body === 'string' ? body : JSON.stringify(body));
        };
        const token = process.env.REC_TOKEN;
        if (token && req.headers.authorization !== `Bearer ${token}`) return send(401, 'wrong or missing token');
        const url = new URL(req.url ?? '', 'http://x');
        const [dir, name, ...rest] = url.pathname.split('/').filter(Boolean);
        if (rest.length || (dir && !ok(dir)) || (name && !ok(name))) return send(400, 'bad path');
        if (req.method === 'GET' && !dir) {
          const recs = existsSync(root)
            ? readdirSync(root)
                .filter((d) => ok(d) && d.startsWith('rec-') && statSync(join(root, d)).isDirectory())
                .map((d) => {
                  const files = readdirSync(join(root, d)).filter(ok).map((f) => ({ name: f, parts: 1, size: statSync(join(root, d, f)).size }));
                  return { dir: d, time: statSync(join(root, d)).mtime.toISOString(), files };
                })
                .sort((a, b) => b.time.localeCompare(a.time))
            : [];
          return send(200, recs);
        }
        if (req.method === 'PUT' && dir && name) {
          const part = Number(url.searchParams.get('part') ?? '0');
          if (!Number.isInteger(part) || part < 0) return send(400, 'bad part');
          mkdirSync(join(root, dir), { recursive: true });
          const out = createWriteStream(join(root, dir, name), { flags: part === 0 ? 'w' : 'a' });
          req.pipe(out);
          out.on('finish', () => send(200, { ok: true }));
          out.on('error', (e) => send(500, String(e)));
          return;
        }
        if (req.method === 'GET' && dir && name) {
          const f = join(root, dir, name);
          if (!existsSync(f)) return send(404, 'no such file');
          res.setHeader('content-length', String(statSync(f).size));
          createReadStream(f).pipe(res);
          return;
        }
        if (req.method === 'DELETE' && dir && !name) {
          rmSync(join(root, dir), { recursive: true, force: true });
          return send(200, { deleted: true });
        }
        send(405, 'method not allowed');
      });
    },
  };
}

export default defineConfig({
  // `npm run phone`: served over https on the local network (a self-signed certificate), so a phone's
  // browser lets the page use its camera
  plugins: [debugSave(), recordingsApi(), ...(process.env.PHONE ? [basicSsl()] : [])],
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
        // the table app for phones (src/table): markers on a table, the camera walked round it
        table: resolve(__dirname, 'table.html'),
        // how to draw the table app's markers
        markers: resolve(__dirname, 'markers.html'),
        // the table app's debug page: every setting, overlays, profiler, recorder, video replay, benchmark
        tableDebug: resolve(__dirname, 'table-debug.html'),
      },
    },
  },
});
