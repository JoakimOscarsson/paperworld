// Keeps src/world independent: it may import only `three` (and its addons) and files inside src/world.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const root = resolve('src/world');
const bad = [];
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(ts|js)$/.test(name)) {
      for (const m of readFileSync(p, 'utf8').matchAll(/(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        const spec = m[1] ?? m[2];
        const ok = spec.startsWith('.') ? !relative(root, resolve(dir, spec)).startsWith('..') : spec === 'three' || spec.startsWith('three/');
        if (!ok) bad.push(`${relative('.', p)}: ${spec}`);
      }
    }
  }
};
walk(root);
if (bad.length) {
  console.error('src/world must only import three and files inside src/world:\n  ' + bad.join('\n  '));
  process.exit(1);
}
