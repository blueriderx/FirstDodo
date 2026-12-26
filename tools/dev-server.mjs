// 개발용: 앱을 빌드하지 않고 브라우저에서 화면을 확인할 때만 쓴다. 이 컴퓨터에서만 접속된다.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.PIANO_DATA ?? path.join(ROOT, 'data');
const SONGS = path.join(DATA, 'songs');
const PORT = Number(process.env.PORT ?? 5178);
const URL_ = `http://localhost:${PORT}/`;
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.flac': 'audio/flac' };
const MAX_BODY = 30 * 1024 * 1024;

await fs.mkdir(SONGS, { recursive: true });

const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));
let queue = Promise.resolve();
// 쓰는 도중 꺼져도 기존 파일이 깨지지 않게 임시 파일에 쓰고 바꿔치기한다
function writeJson(file, value) {
  const job = queue.then(async () => {
    await fs.writeFile(`${file}.tmp`, JSON.stringify(value));
    await fs.rename(`${file}.tmp`, file);
  });
  queue = job.catch(() => {});
  return job;
}
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
}

async function api(req, url) {
  const progress = path.join(DATA, 'progress.json');
  if (url.pathname === '/api/progress') {
    if (req.method === 'GET') {
      try { return await readJson(progress); }
      catch (e) {
        if (e.code !== 'ENOENT') await fs.rename(progress, path.join(DATA, `progress.broken-${Date.now()}.json`));
        return null;
      }
    }
    if (req.method === 'PUT') { await writeJson(progress, await body(req)); return { ok: true }; }
  }
  if (url.pathname === '/api/songs' && req.method === 'GET') {
    const files = (await fs.readdir(SONGS)).filter((f) => f.endsWith('.json'));
    const list = await Promise.all(files.map((f) => readJson(path.join(SONGS, f)).catch(() => null)));
    return list.filter(Boolean);
  }
  const m = /^\/api\/songs\/(song-[a-z0-9]{1,24})$/.exec(url.pathname);
  if (m) {
    const file = path.join(SONGS, `${m[1]}.json`);
    if (req.method === 'PUT') { await writeJson(file, await body(req)); return { ok: true }; }
    if (req.method === 'DELETE') { await fs.rm(file, { force: true }); return { ok: true }; }
  }
  throw Object.assign(new Error('not found'), { status: 404 });
}

const server = http.createServer(async (req, res) => {
  const send = (status, type, data) => {
    res.writeHead(status, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  };
  try {
    // 다른 웹사이트가 이 서버를 몰래 부르지 못하게 막는다
    if (!HOSTS.has(req.headers.host)) return send(403, 'text/plain', 'forbidden');
    const origin = req.headers.origin;
    if (origin && !HOSTS.has(origin.replace(/^http:\/\//, ''))) return send(403, 'text/plain', 'forbidden');
    const url = new URL(req.url, URL_);
    if (url.pathname.startsWith('/api/')) return send(200, 'application/json', JSON.stringify(await api(req, url)));
    const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname)));
    if (!file.startsWith(PUBLIC + path.sep)) return send(403, 'text/plain', 'forbidden');
    send(200, TYPES[path.extname(file)] ?? 'application/octet-stream', await fs.readFile(file));
  } catch (e) {
    const status = e.status ?? (e.code === 'ENOENT' || e.code === 'EISDIR' ? 404 : 500);
    if (status === 500) console.error(e);
    send(status, 'application/json', JSON.stringify({ error: e.message }));
  }
});

const openBrowser = () => {
  if (!process.argv.includes('--open')) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', URL_]] : process.platform === 'darwin' ? ['open', [URL_]] : ['xdg-open', [URL_]];
  spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
};
server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') throw e;
  console.log(`이미 실행 중입니다: ${URL_}`);
  openBrowser();
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`도도: ${URL_}\n이 창을 닫으면 프로그램이 종료됩니다.`);
  openBrowser();
});
