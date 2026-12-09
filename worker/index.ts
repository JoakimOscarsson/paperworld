/**
 * The Cloudflare Worker in front of the static site. Its only job is the debug recordings API. Everything
 * else is static files, served by Cloudflare before this code runs.
 *
 * Recordings from the table app's debug page (src/table/recorder.ts) go into the R2 bucket bound as `REC`,
 * uploaded in parts while recording, so nothing is lost when a phone's tab dies, and no request is large:
 *
 *   PUT    /api/rec/<dir>/<file>?part=<n>   store part n of a file (sent in order from 0)
 *   GET    /api/rec                        list the recordings: [{ dir, files: [{ name, parts, size }], time }]
 *   GET    /api/rec/<dir>/<file>           the file, its parts joined back together
 *   DELETE /api/rec/<dir>                  delete a recording
 *
 * Every call needs `Authorization: Bearer <REC_TOKEN>` (a Worker secret: `npx wrangler secret put REC_TOKEN`).
 * Without the secret set, the API is off. The same API runs on the dev server (vite.config.ts), writing into debug/.
 */

interface R2Object {
  key: string;
  size: number;
  uploaded: Date;
}
interface R2ObjectBody extends R2Object {
  body: ReadableStream;
}
interface R2Bucket {
  put(key: string, value: ReadableStream | ArrayBuffer | null, opts?: { httpMetadata?: { contentType?: string } }): Promise<R2Object>;
  get(key: string): Promise<R2ObjectBody | null>;
  delete(keys: string | string[]): Promise<void>;
  list(opts: { prefix?: string; cursor?: string; limit?: number }): Promise<{ objects: R2Object[]; truncated: boolean; cursor?: string }>;
}
interface Env {
  REC?: R2Bucket;
  REC_TOKEN?: string;
  ASSETS: { fetch(req: Request): Promise<Response> };
}
/** Workers' stream that knows its length up front, so the joined file is sent with a Content-Length. */
declare const FixedLengthStream: { new (length: number): TransformStream };
interface Ctx {
  waitUntil(p: Promise<unknown>): void;
}

const NAME = /^[\w.-]{1,80}$/;
const ok = (s: string | undefined) => !!s && NAME.test(s) && !s.startsWith('.');
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (status: number, msg: string) => new Response(msg, { status, headers: { 'cache-control': 'no-store' } });
const pad = (n: number) => String(n).padStart(6, '0');

/** Compares the token without giving away how much of it matched. */
function sameToken(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function listAll(bucket: R2Bucket, prefix: string): Promise<R2Object[]> {
  const out: R2Object[] = [];
  let cursor: string | undefined;
  do {
    const r = await bucket.list({ prefix, cursor, limit: 1000 });
    out.push(...r.objects);
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return out;
}

const TYPES: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', json: 'application/json', ndjson: 'application/x-ndjson' };

export default {
  async fetch(req: Request, env: Env, ctx: Ctx): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/rec')) return env.ASSETS.fetch(req);
    if (!env.REC || !env.REC_TOKEN) return fail(503, 'recordings are not set up on this server (R2 bucket REC and secret REC_TOKEN)');
    const auth = req.headers.get('authorization') ?? '';
    if (!sameToken(auth, `Bearer ${env.REC_TOKEN}`)) return fail(401, 'wrong or missing token');
    const bucket = env.REC;
    const [dir, name, ...rest] = url.pathname.slice('/api/rec'.length).split('/').filter(Boolean);
    if (rest.length || (dir && !ok(dir)) || (name && !ok(name))) return fail(400, 'bad path');

    if (req.method === 'GET' && !dir) {
      const recs = new Map<string, { dir: string; time: string; files: Map<string, { name: string; parts: number; size: number }> }>();
      for (const o of await listAll(bucket, 'rec/')) {
        const [, d, f] = o.key.split('/');
        let r = recs.get(d);
        if (!r) recs.set(d, (r = { dir: d, time: o.uploaded.toISOString(), files: new Map() }));
        if (o.uploaded.toISOString() > r.time) r.time = o.uploaded.toISOString();
        let file = r.files.get(f);
        if (!file) r.files.set(f, (file = { name: f, parts: 0, size: 0 }));
        file.parts++;
        file.size += o.size;
      }
      return json([...recs.values()].map((r) => ({ ...r, files: [...r.files.values()] })).sort((a, b) => b.time.localeCompare(a.time)));
    }
    if (req.method === 'PUT' && dir && name) {
      const part = Number(url.searchParams.get('part') ?? '0');
      if (!Number.isInteger(part) || part < 0 || part > 99999) return fail(400, 'bad part');
      await bucket.put(`rec/${dir}/${name}/${pad(part)}`, req.body, { httpMetadata: { contentType: req.headers.get('content-type') ?? undefined } });
      return json({ ok: true });
    }
    if (req.method === 'GET' && dir && name) {
      const parts = (await listAll(bucket, `rec/${dir}/${name}/`)).sort((a, b) => a.key.localeCompare(b.key));
      if (!parts.length) return fail(404, 'no such file');
      const total = parts.reduce((s, p) => s + p.size, 0);
      const { readable, writable } = new FixedLengthStream(total);
      ctx.waitUntil(
        (async () => {
          for (const p of parts) {
            const o = await bucket.get(p.key);
            if (o) await o.body.pipeTo(writable, { preventClose: true });
          }
          await writable.getWriter().close();
        })(),
      );
      const ext = name.split('.').pop() ?? '';
      return new Response(readable, {
        headers: { 'content-type': TYPES[ext] ?? 'application/octet-stream', 'cache-control': 'no-store' },
      });
    }
    if (req.method === 'DELETE' && dir && !name) {
      const keys = (await listAll(bucket, `rec/${dir}/`)).map((o) => o.key);
      for (let i = 0; i < keys.length; i += 1000) await bucket.delete(keys.slice(i, i + 1000));
      return json({ deleted: keys.length });
    }
    return fail(405, 'method not allowed');
  },
};
