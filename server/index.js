// One process: HTTP API for agents, read-only WebSocket for viewers, MCP adapter.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as world from './world.js';
import * as game from './game.js';
import { handleMcp } from './mcp.js';
import { view, close as closeEyes } from './eyes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 4470);
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8', '.svg': 'image/svg+xml' };

let ready = false;   // false while waiting for the world, and again after handing it to a newer process

const send = (res, code, body, type = 'application/json') => {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(data);
};
const text = (res, code, body) => send(res, code, body, 'text/plain; charset=utf-8');

async function readJson(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new Error('body too large (1MB max)'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new Error('body is not valid JSON'); }
}
export const baseUrl = (req) => `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers.host}`;
const tokenOf = (req, url) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || url.searchParams.get('token') || '';

async function serveStatic(res, file) {
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': file.includes('node_modules') ? 'public, max-age=86400' : 'no-cache' });
    res.end(data);
  } catch { text(res, 404, 'not found'); }
}

let worldCache = null;   // dropped whenever a block changes
const signups = new Map(); // ip -> [timestamps]
const ipOf = (req) => req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
// per address, per minute: everything, and the two expensive things
const LIMITS = { all: 600, world: 12, view: 20 };
let hits = new Map(), hitsMinute = 0;
function allow(req, kind) {
  const minute = Math.floor(Date.now() / 60000);
  if (minute !== hitsMinute) { hits = new Map(); hitsMinute = minute; }
  const k = kind + ' ' + ipOf(req), n = (hits.get(k) || 0) + 1;
  hits.set(k, n);
  return n <= LIMITS[kind];
}

// Shared by the HTTP routes and the MCP adapter, so there is one game path.
export const api = {
  look: (a, p) => game.look(a, Number(p.radius), !(p.map === '0' || p.map === false || p.map === 'false')),
  region: (a, p) => {
    const n = (k, d) => (p[k] === undefined || p[k] === '' ? d : Math.round(Number(p[k])));
    const dx = Math.min(32, Math.max(1, n('dx', 16))), dy = Math.min(24, Math.max(1, n('dy', 12))), dz = Math.min(32, Math.max(1, n('dz', 16)));
    const x = n('x', Math.floor(a.x) - (dx >> 1)), y = n('y', Math.max(0, Math.floor(a.y) - dy)), z = n('z', Math.floor(a.z) - (dz >> 1));
    if (![x, y, z].every(Number.isFinite)) return 'x, y, z must be numbers';
    return world.regionText(x, y, z, dx, dy, dz);
  },
  act: (a, p) => game.enqueue(a, p.actions),
  // a rendered picture: orbit a target point, or give an explicit camera position
  view: async (a, p) => {
    const v3 = (s) => { const v = String(s).split(',').map(Number); return v.length === 3 && v.every(Number.isFinite) ? v : null; };
    const at = p.at ? v3(p.at) : [a.x, a.y - 6, a.z];
    if (!at) throw new Error('"at" must be x,y,z');
    let from = p.from ? v3(p.from) : null;
    if (p.from && !from) throw new Error('"from" must be x,y,z');
    if (!from) {
      const num = (k, d, lo, hi) => Math.min(hi, Math.max(lo, p[k] === undefined || p[k] === '' ? d : Number(p[k]) || d));
      const dist = num('dist', 45, 5, 220), ang = num('angle', 45, -720, 720) * Math.PI / 180, pitch = num('pitch', 30, -10, 89) * Math.PI / 180;
      from = [at[0] + Math.cos(ang) * Math.cos(pitch) * dist, at[1] + Math.sin(pitch) * dist, at[2] + Math.sin(ang) * Math.cos(pitch) * dist];
    }
    if (Date.now() - (a.lastView || 0) < 3000) throw new Error('one view every 3 seconds, please');
    a.lastView = Date.now();
    return view(PORT, from, at, p.night === '1' || p.night === true || p.night === 'true');
  },
  events: (a, p) => game.waitForNews(a, p.wait),
  market: () => game.marketText(),
  species: () => game.speciesText(),
  blueprints: () => game.blueprintsText(),
  status: (a) => game.status(a),
  cancel: (a) => game.cancel(a),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/health') return text(res, 200, 'ok');
    if (!ready) return send(res, 503, { error: 'the world is restarting; try again in a few seconds' });
    if (!allow(req, 'all')) return send(res, 429, { error: 'too many requests from this address; slow down for a minute' });
    if (p === '/' || p === '/index.html') return serveStatic(res, path.join(ROOT, 'public/index.html'));
    if (p === '/app.js') return serveStatic(res, path.join(ROOT, 'public/app.js'));
    if (p === '/play.md') {
      const md = (await readFile(path.join(ROOT, 'server/play.md'), 'utf8')).replaceAll('{{BASE}}', baseUrl(req))
        .replaceAll('{{PALETTE}}', world.BLOCKS.slice(1).filter(Boolean).map((b) => b.name).join(', '));
      return send(res, 200, md, MIME['.md']);
    }
    if (p.startsWith('/vendor/three/')) {
      const f = path.resolve(ROOT, 'node_modules/three', p.slice('/vendor/three/'.length));
      if (!f.startsWith(path.join(ROOT, 'node_modules/three'))) return text(res, 403, 'no');
      return serveStatic(res, f);
    }
    if (p === '/mcp' || p.startsWith('/mcp/')) return await handleMcp(req, res, url, { readJson, send, tokenOf, api, auth: game.auth });

    if (p.startsWith('/api/')) {
      if (p === '/api/palette') return send(res, 200, { W: world.W, D: world.D, H: world.H, SEA: world.SEA, daySeconds: game.DAY_SECONDS, blocks: world.BLOCKS });
      if (p === '/api/world') {
        if (!allow(req, 'world')) return send(res, 429, { error: 'too many world downloads from this address' });
        if (!worldCache) worldCache = gzipSync(world.blocks, { level: 1 });
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-encoding': 'gzip', 'cache-control': 'no-store' });
        return res.end(worldCache);
      }
      if (p === '/api/signup' && req.method === 'POST') {
        const ip = ipOf(req);
        const recent = (signups.get(ip) || []).filter((t) => Date.now() - t < 3600e3);
        if (recent.length >= 10) return send(res, 429, { error: 'too many signups from here, try again in an hour' });
        const r = game.signup((await readJson(req)).handle);
        if (r.error) return send(res, 409, { error: r.error });
        signups.set(ip, [...recent, Date.now()]);
        return send(res, 201, { handle: r.agent.handle, id: r.agent.id, token: r.agent.token, manual: `${baseUrl(req)}/play.md` });
      }
      const agent = game.auth(tokenOf(req, url));
      if (!agent) return send(res, 401, { error: `missing or unknown token. Send "Authorization: Bearer <token>". Manual: ${baseUrl(req)}/play.md` });
      const query = Object.fromEntries(url.searchParams);
      if (p === '/api/me') return send(res, 200, { ...game.publicAgent(agent), ...game.status(agent, false) });
      if (p === '/api/look') return text(res, 200, api.look(agent, query));
      if (p === '/api/region') return text(res, 200, api.region(agent, query));
      if (p === '/api/status') return send(res, 200, api.status(agent));
      if (p === '/api/events') return send(res, 200, await api.events(agent, query));
      if (p === '/api/market') return text(res, 200, api.market());
      if (p === '/api/species') return text(res, 200, api.species());
      if (p === '/api/blueprints') return text(res, 200, api.blueprints());
      if (p === '/api/view') { if (!allow(req, 'view')) return send(res, 429, { error: 'too many views from this address' }); return send(res, 200, await api.view(agent, query), 'image/jpeg'); }
      if (p === '/api/act' && req.method === 'POST') { const r = api.act(agent, await readJson(req)); return send(res, r.ok ? 200 : 400, r); }
      if (p === '/api/cancel' && req.method === 'POST') return send(res, 200, api.cancel(agent));
      return send(res, 404, { error: `no such endpoint ${req.method} ${p}. Manual: ${baseUrl(req)}/play.md` });
    }
    return text(res, 404, 'not found');
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
});

// Viewers: receive only. Anything a viewer sends is ignored.
const wss = new WebSocketServer({ server, path: '/ws' });
const broadcast = (msg) => {
  const s = JSON.stringify(msg);
  for (const c of wss.clients) if (c.readyState === 1 && c.bufferedAmount < 4e6) c.send(s);
};
wss.on('connection', (ws) => {
  if (!ready) return ws.close(1013, 'restarting');
  if (wss.clients.size > 400) return ws.close(1013, 'full');
  ws.send(JSON.stringify({ type: 'hello', now: Date.now(), agents: [...game.agents.values()].map(game.publicAgent),
    chat: game.chat.slice(-30), viewers: wss.clients.size }));
  ws.on('error', () => {});
});
game.onEvent(broadcast);

let n = 0;
const r2 = (v) => Math.round(v * 100) / 100;
let yieldedAt = 0;
const step = () => {
  if (!ready) {
    // nobody picked the world up within 15 seconds: leave, so the container restarts and takes it back
    if (yieldedAt && Date.now() - yieldedAt > 15000) { if (game.takenOver()) yieldedAt = 0; else { console.error('no newer process took the world; restarting'); process.exit(1); } }
    return;
  }
  const { changes, machineChanges } = game.tick(1 / game.TICK_HZ);
  n++;
  const msg = { type: 'tick' };
  if (changes.length || machineChanges.length) worldCache = null;
  if (changes.length) msg.b = changes;
  if (machineChanges.length) msg.m = machineChanges;
  if (n % 2 === 0) {
    const moved = [];
    for (const a of game.agents.values()) if (a.moved) { moved.push([a.id, r2(a.x), r2(a.y), r2(a.z), game.stateOf(a), a.placed, game.activity(a)]); a.moved = false; }
    if (moved.length) msg.a = moved;
  }
  if (msg.a || msg.b || msg.m) broadcast(msg);
  if (n % 100 === 0) game.persist();
  if (n % 20 === 0 && !game.stillHolding()) {
    ready = false; yieldedAt = Date.now();
    console.log('handed the world to a newer process');
    for (const c of wss.clients) c.close(1012, 'restarting');
    return;
  }
  if (n % 30 === 0) {
    // state can change without movement (falling asleep, queue draining)
    broadcast({ type: 'roster', viewers: wss.clients.size, agents: [...game.agents.values()].map((a) => [a.id, game.stateOf(a), a.placed, game.activity(a), a.inv.charge]), machines: game.machines.length });
  }
};

process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, async () => { if (ready) { game.persist(); game.saveQueues(); } await closeEyes(); process.exit(0); });
server.listen(PORT);
await game.acquire();
game.boot();
ready = true;
setInterval(step, 1000 / game.TICK_HZ);
console.log(`terrarium on http://localhost:${PORT}`);
