#!/usr/bin/env node
// Debug recordings made on a phone with the table app's debug page, fetched from the server (worker/index.ts).
//
//   npm run rec -- list                 the recordings on the server, newest first
//   npm run rec -- get [dir|latest]     download one into debug/<dir>/ (default: latest)
//   npm run rec -- rm <dir>             delete one from the server
//
// Where and how: REC_URL and REC_TOKEN in the environment, or .recordings.json in the project
// ({ "url": "https://…", "token": "…" }; kept out of git). Without a URL it asks the local dev server.
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve(import.meta.dirname, '..');
let cfg = {};
try {
  cfg = JSON.parse(readFileSync(join(root, '.recordings.json'), 'utf8'));
} catch { /* none */ }
const base = (process.env.REC_URL ?? cfg.url ?? 'http://localhost:5173').replace(/\/$/, '');
const token = process.env.REC_TOKEN ?? cfg.token ?? '';
const headers = token ? { authorization: `Bearer ${token}` } : {};

async function api(path, init = {}) {
  const r = await fetch(`${base}/api/rec${path}`, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
  if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
  return r;
}
const mb = (n) => (n / 1e6).toFixed(1) + ' MB';

const [cmd = 'list', arg] = process.argv.slice(2);
if (cmd === 'list') {
  const recs = await (await api('')).json();
  if (!recs.length) console.log(`no recordings on ${base}`);
  for (const r of recs) console.log(`${r.dir}  ${r.time}  ${r.files.map((f) => `${f.name} ${mb(f.size)}`).join(', ')}`);
} else if (cmd === 'get') {
  let dir = arg;
  if (!dir || dir === 'latest') {
    const recs = await (await api('')).json();
    if (!recs.length) throw new Error(`no recordings on ${base}`);
    dir = recs[0].dir;
  }
  const recs = await (await api('')).json();
  const rec = recs.find((r) => r.dir === dir);
  if (!rec) throw new Error(`no recording ${dir}`);
  const out = join(root, 'debug', dir);
  mkdirSync(out, { recursive: true });
  for (const f of rec.files) {
    const buf = Buffer.from(await (await api(`/${dir}/${f.name}`)).arrayBuffer());
    writeFileSync(join(out, f.name), buf);
    console.log(`debug/${dir}/${f.name}  ${mb(buf.length)}`);
  }
  const cam = rec.files.find((f) => f.name.startsWith('camera.'));
  if (cam) console.log(`replay: http://localhost:5173/table-debug.html?source=file&video=/debug/${dir}/${cam.name}`);
  if (!existsSync(join(out, 'log.ndjson'))) console.log('(no log)');
} else if (cmd === 'rm' && arg) {
  console.log(await (await api(`/${arg}`, { method: 'DELETE' })).text());
} else {
  console.log('usage: npm run rec -- list | get [dir|latest] | rm <dir>');
  process.exit(1);
}
