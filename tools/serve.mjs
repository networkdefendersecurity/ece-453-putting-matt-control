// Local preview of public/, with the same headers Cloudflare applies from
// public/_headers. Web Bluetooth and the camera work on http://localhost.
//   node tools/serve.mjs [port]
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../public', import.meta.url)));
const port = Number(process.argv[2] || process.env.PORT || 8788);
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

/** Parses Cloudflare's _headers format: a path pattern, then indented "Name: value" lines. */
async function loadHeaders() {
  const rules = [];
  let text = '';
  try { text = await readFile(join(root, '_headers'), 'utf8'); } catch { return rules; }
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rules.push({ pattern: line.trim(), headers: [] }); continue; }
    const i = line.indexOf(':');
    rules.at(-1)?.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
  }
  return rules.map((r) => ({ ...r, re: new RegExp(`^${r.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`) }));
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let path = normalize(decodeURIComponent(url.pathname));
  if (path.endsWith('/')) path += 'index.html';
  const file = join(root, path);
  if (!file.startsWith(root) || path.includes('_headers')) { res.writeHead(404).end('Not found'); return; }
  try {
    if ((await stat(file)).isDirectory()) { res.writeHead(301, { Location: `${url.pathname}/` }).end(); return; }
    const body = await readFile(file);
    for (const rule of await loadHeaders()) if (rule.re.test(url.pathname)) for (const [k, v] of rule.headers) res.setHeader(k, v);
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
    res.end(body);
  } catch {
    res.writeHead(404).end('Not found');
  }
}).listen(port, () => console.log(`Green Control: http://localhost:${port}/`));
