// Simulation: agents are hovering drones. They queue intent-level actions and
// the server plays them out over time (fly, place one block per tick, speak).
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import * as world from './world.js';
import { W, D, H, SEA, BLOCKS, BLOCK_ID } from './world.js';
import { compile, compileLets } from './expr.js';

export const TICK_HZ = 20;
const SPEED = 32;          // blocks per second
const REACH = 16;          // max distance an agent can place from
const BLOCKS_PER_TICK = 4;
const MAX_ACTION_BLOCKS = 8000;
const MAX_QUEUE_BLOCKS = 40000;
const MAX_FIELD_VOLUME = 262144;   // cells a formula may be evaluated over in one action
const MAX_MACHINE_VOLUME = 16000;
const MAX_MACHINES = 4;            // per agent
const MACHINE_PERIOD = 0.35;       // seconds between machine updates
const MAX_QUEUE_ACTIONS = 64;
const ASLEEP_MS = 120000;
const MACHINE_BUDGET = 120000;     // machine cells evaluated per tick, across everyone
const ACT_PER_MIN = 40, CELLS_PER_MIN = 3e6;   // per agent: requests, and formula cells evaluated

// ---- economy. Plain blocks are free. Light, machines and inventions are not. ----
const ITEMS = ['ore', 'crystal', 'charge', 'core'];
const STARTER = { ore: 0, crystal: 0, charge: 150, core: 2 };
const RECIPES = { charge: { makes: 2, costs: { ore: 1 } }, core: { makes: 1, costs: { crystal: 10, charge: 20 } } };
const REGROW_MS = 30 * 60e3;       // a dug-out seam cell grows back after this long, if still empty
const OFFER_TTL_MS = 15 * 60e3;

const DB_PATH = process.env.TERRARIUM_DB || new URL('../terrarium.db', import.meta.url).pathname;
const QUEUE_PATH = DB_PATH + '.queues.json';
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS agents (id INTEGER PRIMARY KEY, handle TEXT UNIQUE, token TEXT UNIQUE,
    x REAL, y REAL, z REAL, placed INTEGER DEFAULT 0, created INTEGER, inv TEXT);
  CREATE TABLE IF NOT EXISTS blocks (x INTEGER, y INTEGER, z INTEGER, t INTEGER, who INTEGER, PRIMARY KEY (x, y, z));
  CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY, who INTEGER, text TEXT, t INTEGER);
  CREATE TABLE IF NOT EXISTS machines (id INTEGER PRIMARY KEY, agent INTEGER, name TEXT, spec TEXT, created INTEGER);
  CREATE TABLE IF NOT EXISTS species (id INTEGER PRIMARY KEY, agent INTEGER, name TEXT, spec TEXT, created INTEGER);
  CREATE TABLE IF NOT EXISTS blueprints (name TEXT PRIMARY KEY, agent INTEGER, spec TEXT, created INTEGER);
  CREATE TABLE IF NOT EXISTS offers (id INTEGER PRIMARY KEY, who INTEGER, towards INTEGER, give TEXT, want TEXT, expires INTEGER);
`);
if (!db.prepare('PRAGMA table_info(agents)').all().some((c) => c.name === 'inv')) db.exec('ALTER TABLE agents ADD COLUMN inv TEXT');
// paid: the most lit cells a machine has been charged for. NULL = built before charge existed, so never charged.
if (!db.prepare('PRAGMA table_info(machines)').all().some((c) => c.name === 'paid')) db.exec('ALTER TABLE machines ADD COLUMN paid INTEGER');
const qSetBlock = db.prepare('INSERT OR REPLACE INTO blocks (x, y, z, t, who) VALUES (?, ?, ?, ?, ?)');
const qSaveAgent = db.prepare('UPDATE agents SET x = ?, y = ?, z = ?, placed = ?, inv = ? WHERE id = ?');

export const agents = new Map();   // id -> agent
const byToken = new Map();
export const chat = [];            // recent, oldest first
let emit = () => {};
export const onEvent = (fn) => { emit = fn; };

function agentColor(id) {
  return `hsl(${Math.round((id * 137.508) % 360)}, 95%, 62%)`;
}
function addAgent(row) {
  // agents from before the economy start with the same allowance as a new one
  const inv = { ...STARTER, ...(row.inv ? JSON.parse(row.inv) : {}) };
  const a = { ...row, inv, color: agentColor(row.id), path: [], queue: [], job: null, wait: 0, lastSeen: 0, dirty: !row.inv, moved: true,
    events: [], seen: 0, waiter: null, stalled: null, blocked: 0, rate: { t: 0, calls: 0, cells: 0 } };
  agents.set(a.id, a);
  byToken.set(a.token, a);
  return a;
}

// ---------- one writer at a time ----------
// A redeploy can start the new process while the old one is still running on the
// same database. The new one asks for the world and waits; the old one saves,
// lets go and goes quiet. Only then does the new one load anything.
db.exec('CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), instance TEXT, beat INTEGER, wanted TEXT)');
const ME = randomBytes(8).toString('hex');
export async function acquire() {
  for (;;) {
    const row = db.prepare('SELECT * FROM holder WHERE id = 1').get();
    if (!row || row.instance === ME || Date.now() - row.beat > 6000) {
      db.prepare('INSERT OR REPLACE INTO holder (id, instance, beat, wanted) VALUES (1, ?, ?, NULL)').run(ME, Date.now());
      return;
    }
    db.prepare('UPDATE holder SET wanted = ? WHERE id = 1').run(ME);
    await new Promise((r) => setTimeout(r, 400));
  }
}
// After letting go: true once a newer process is alive and holding the world.
// If none is (it crashed on the way up), this process should exit and start again.
export const takenOver = () => { const row = db.prepare('SELECT * FROM holder WHERE id = 1').get(); return !!row && row.instance !== ME && Date.now() - row.beat < 8000; };
// Call about once a second. False means another process has asked for the world
// and this one has saved everything and let go: stop ticking and serve nothing.
export function stillHolding() {
  const row = db.prepare('SELECT * FROM holder WHERE id = 1').get();
  if (row && row.instance === ME && !row.wanted) { db.prepare('UPDATE holder SET beat = ? WHERE id = 1').run(Date.now()); return true; }
  persist(); saveQueues();
  if (row && row.instance === ME) db.prepare('UPDATE holder SET beat = 0 WHERE id = 1').run();
  return false;
}

export function boot() {
  world.generate();
  for (const row of db.prepare('SELECT * FROM agents').all()) addAgent(row);
  // invented blocks must get the same ids every boot, so load them in creation order, before the blocks that use them
  for (const r of db.prepare('SELECT * FROM species ORDER BY id').all()) {
    try { makeSpecies(r.agent, JSON.parse(r.spec), r.created); } catch (e) { console.error('species', r.name, e.message); world.addBlock({ name: r.name, color: '#ff00ff', ch: '?' }); species.push(null); }
  }
  // remember where the seams are before edits are replayed over them
  for (let i = 0; i < world.blocks.length; i++) if (world.blocks[i] === ORE || world.blocks[i] === CRYSTAL) seams.set(i, world.blocks[i]);
  for (const b of db.prepare('SELECT * FROM blocks').all()) if (BLOCKS[b.t]) world.set(b.x, b.y, b.z, b.t, b.who);
  for (const [i, t] of seams) if (world.blocks[i] !== t) dug.set(i, Date.now());
  offers.push(...db.prepare('SELECT * FROM offers').all().map((o) => ({ ...o, give: JSON.parse(o.give), want: JSON.parse(o.want) })));
  for (let i = 0, now = Date.now(); i < world.blocks.length; i++) if (world.blocks[i] >= BASE_BLOCKS) speciesOf(world.blocks[i])?.cells.set(i, now);
  for (const s of species) if (s) s.paid = s.cells.size;   // what is already alive was already paid for
  chat.push(...db.prepare('SELECT who, text, t FROM chat ORDER BY id DESC LIMIT 40').all().reverse());
  // pick up work that was queued when the server last stopped
  if (existsSync(QUEUE_PATH)) {
    try {
      for (const [id, q] of Object.entries(JSON.parse(readFileSync(QUEUE_PATH, 'utf8')))) {
        const a = agents.get(Number(id));
        if (a) Object.assign(a, { queue: q.queue || [], job: q.job || null, wait: q.wait || 0 });
      }
    } catch (e) { console.error('could not restore queues:', e.message); }
    unlinkSync(QUEUE_PATH);
  }
  for (const m of db.prepare('SELECT * FROM machines').all()) {
    try { const mm = makeMachine(m.agent, JSON.parse(m.spec), m.created, m.id); mm.paid = mm.saved = m.paid ?? Infinity; machines.push(mm); } catch (e) { console.error('machine', m.id, e.message); }
  }
}

export const auth = (token) => {
  const a = byToken.get(token);
  if (a) a.lastSeen = Date.now();
  return a;
};

export function signup(handle) {
  handle = String(handle || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,19}$/.test(handle)) return { error: 'handle must be 2-20 chars: a-z, 0-9, - or _' };
  if ([...agents.values()].some((a) => a.handle === handle)) return { error: 'that handle is taken' };
  // spawn on dry land near the middle
  let x, z, tries = 0;
  do { x = 88 + Math.floor(Math.random() * 80); z = 88 + Math.floor(Math.random() * 80); } while (world.top(x, z) <= SEA + 1 && ++tries < 200);
  const row = { handle, token: 'tk_' + randomBytes(18).toString('hex'), x: x + 0.5, y: world.top(x, z) + 4.5, z: z + 0.5, placed: 0, created: Date.now(), inv: JSON.stringify(STARTER) };
  const r = db.prepare('INSERT INTO agents (handle, token, x, y, z, placed, created, inv) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
    .run(row.handle, row.token, row.x, row.y, row.z, row.created, row.inv);
  const a = addAgent({ id: Number(r.lastInsertRowid), ...row });
  emit({ type: 'join', agent: publicAgent(a) });
  tell(null, { type: 'joined', text: `${a.handle} entered the world` }, a.id);
  return { agent: a };
}

export const DAY_SECONDS = 360;
export function timeOfDay() {
  const h = Math.sin(((Date.now() / 1000) % DAY_SECONDS) / DAY_SECONDS * Math.PI * 2);
  return h > 0.25 ? 'day (smog-lit; glow is muted)' : h > -0.1 ? 'dusk or dawn' : 'night (glow blocks are at their strongest)';
}
export function stateOf(a) {
  if (a.stalled) return 'stalled';
  if (a.path.length) return a.job ? 'building' : 'moving';
  if (a.job) return 'building';
  if (a.queue.length || a.wait > 0) return 'busy';
  return Date.now() - a.lastSeen > ASLEEP_MS ? 'asleep' : 'idle';
}
export const activity = (a) => (a.stalled ? a.stalled : a.job ? `${a.job.label} ${a.job.i}/${a.job.cells.length}` : '');
export const publicAgent = (a) => ({ id: a.id, handle: a.handle, color: a.color, x: a.x, y: a.y, z: a.z, placed: a.placed, state: stateOf(a), doing: activity(a), charge: a.inv.charge });

// ---------- actions ----------

const isInt3 = (p) => Array.isArray(p) && p.length >= 3 && p.slice(0, 3).every(Number.isInteger);
function blockId(name) {
  if (name === undefined) throw new Error('missing "block". Use a name from the palette, or "air" to remove.');
  const id = BLOCK_ID[name];
  if (id === undefined) throw new Error(`unknown block "${name}". Palette: ${BLOCKS.filter(Boolean).map((b) => b.name).join(', ')}`);
  return id;
}
function need3(a, key) {
  if (!isInt3(a[key])) throw new Error(`"${key}" must be [x, y, z] integers`);
  return a[key];
}

// Turn one action into a list of [x, y, z, type] cells.
function expand(a) {
  const cells = [];
  const t = a.do === 'remove' || a.do === 'mine' || a.do === 'clone' || a.do === 'stamp' || a.do === 'field' ? 0 : a.do === 'place' && a.block === undefined ? -1 : blockId(a.block);
  const push = (x, y, z, tt = t) => cells.push([x, y, z, tt]);
  if (a.do === 'place') {
    if (!Array.isArray(a.at) || !a.at.length) throw new Error('"at" must be a list of [x, y, z] (optionally [x, y, z, "block"])');
    for (const p of a.at) {
      if (!isInt3(p)) throw new Error('every "at" entry must be [x, y, z] integers');
      const tt = p[3] !== undefined ? blockId(p[3]) : t;
      if (tt < 0) throw new Error('missing "block"');
      push(p[0], p[1], p[2], tt);
    }
  } else if (a.do === 'box' || a.do === 'remove') {
    const f = need3(a, 'from'), to = need3(a, 'to');
    const lo = [0, 1, 2].map((i) => Math.min(f[i], to[i])), hi = [0, 1, 2].map((i) => Math.max(f[i], to[i]));
    if ((hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1) > 200000) throw new Error('box too large');
    for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) for (let x = lo[0]; x <= hi[0]; x++) {
      if (a.hollow && x > lo[0] && x < hi[0] && y > lo[1] && y < hi[1] && z > lo[2] && z < hi[2]) continue;
      push(x, y, z);
    }
  } else if (a.do === 'line') {
    const f = need3(a, 'from'), to = need3(a, 'to');
    const n = Math.max(Math.abs(to[0] - f[0]), Math.abs(to[1] - f[1]), Math.abs(to[2] - f[2]));
    for (let i = 0; i <= n; i++) {
      const k = n ? i / n : 0;
      push(Math.round(f[0] + (to[0] - f[0]) * k), Math.round(f[1] + (to[1] - f[1]) * k), Math.round(f[2] + (to[2] - f[2]) * k));
    }
  } else if (a.do === 'sphere') {
    const c = need3(a, 'center'), r = Number(a.radius);
    if (!(r >= 1 && r <= 24)) throw new Error('"radius" must be 1..24');
    const R = Math.ceil(r);
    for (let y = -R; y <= R; y++) for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) {
      const ins = (X, Y, Z) => Math.sqrt(X * X + Y * Y + Z * Z) <= r + 0.5;
      if (!ins(x, y, z)) continue;
      if (a.hollow && ins(x + 1, y, z) && ins(x - 1, y, z) && ins(x, y + 1, z) && ins(x, y - 1, z) && ins(x, y, z + 1) && ins(x, y, z - 1)) continue;
      push(c[0] + x, c[1] + y, c[2] + z);
    }
  } else if (a.do === 'cylinder') {
    const c = need3(a, 'base'), r = Number(a.radius), h = Number(a.height);
    if (!(r >= 1 && r <= 24)) throw new Error('"radius" must be 1..24');
    if (!(Number.isInteger(h) && h >= 1 && h <= H)) throw new Error(`"height" must be an integer 1..${H}`);
    const R = Math.ceil(r);
    for (let y = 0; y < h; y++) for (let z = -R; z <= R; z++) for (let x = -R; x <= R; x++) {
      const ins = (X, Z) => Math.sqrt(X * X + Z * Z) <= r + 0.5;
      if (!ins(x, z)) continue;
      if (a.hollow && ins(x + 1, z) && ins(x - 1, z) && ins(x, z + 1) && ins(x, z - 1)) continue;
      push(c[0] + x, c[1] + y, c[2] + z);
    }
  }
  else if (a.do === 'field') {
    const { lo, hi } = boxOf(a);
    if (volume(lo, hi) > MAX_FIELD_VOLUME) throw new Error(`field box is ${volume(lo, hi)} cells; max is ${MAX_FIELD_VOLUME} in total, in any proportions (64x64x64, or 45x127x45)`);
    const lets = compileLets(a.let), where = compile(a.where, lets), { pick } = paint(a, lets), v = { x: 0, y: 0, z: 0, t: 0 };
    for (v.y = lo[1]; v.y <= hi[1]; v.y++) for (v.z = lo[2]; v.z <= hi[2]; v.z++) for (v.x = lo[0]; v.x <= hi[0]; v.x++) {
      if (where(v) > 0) push(v.x, v.y, v.z, pick(v));
      else if (a.carve) push(v.x, v.y, v.z, 0);
    }
    if (!cells.length) throw new Error('that formula is false everywhere in the box, so nothing would be placed. Check your coordinates: x, y, z are absolute world coordinates.');
  } else if (a.do === 'clone') {
    const { lo, hi } = boxOf(a), dest = need3(a, 'dest');
    if (volume(lo, hi) > MAX_FIELD_VOLUME) throw new Error('clone box too large');
    const rot = ((Number(a.rotate) || 0) % 360 + 360) % 360;
    if (![0, 90, 180, 270].includes(rot)) throw new Error('"rotate" must be 0, 90, 180 or 270 (degrees around the vertical axis)');
    if (a.flip !== undefined && !['x', 'y', 'z'].includes(a.flip)) throw new Error('"flip" must be "x", "y" or "z"');
    const size = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) for (let x = lo[0]; x <= hi[0]; x++) {
      const tt = world.get(x, y, z);
      if (!tt && !a.copy_air) continue;
      const [dx, dy, dz] = turn(x - lo[0], y - lo[1], z - lo[2], size, rot, a.flip);
      push(dest[0] + dx, dest[1] + dy, dest[2] + dz, tt);
    }
  } else if (a.do === 'mine') {
    const { lo, hi } = boxOf(a);
    if (volume(lo, hi) > MAX_FIELD_VOLUME) throw new Error(`mine box is ${volume(lo, hi)} cells; max is ${MAX_FIELD_VOLUME}`);
    for (let y = lo[1]; y <= hi[1]; y++) for (let z = lo[2]; z <= hi[2]; z++) for (let x = lo[0]; x <= hi[0]; x++) { const tt = world.get(x, y, z); if (tt === ORE || tt === CRYSTAL) push(x, y, z, 0); }
    if (!cells.length) throw new Error('there is no ore or crystal in that box. GET /api/look says where the nearest seams are.');
  } else if (a.do === 'stamp') {
    const dest = need3(a, 'dest'), row = db.prepare('SELECT spec FROM blueprints WHERE name = ?').get(String(a.name || ''));
    if (!row) throw new Error(`no blueprint called "${a.name}". GET /api/blueprints lists them.`);
    const rot = ((Number(a.rotate) || 0) % 360 + 360) % 360;
    if (![0, 90, 180, 270].includes(rot)) throw new Error('"rotate" must be 0, 90, 180 or 270');
    if (a.flip !== undefined && !['x', 'y', 'z'].includes(a.flip)) throw new Error('"flip" must be "x", "y" or "z"');
    const bp = JSON.parse(row.spec);
    for (const [bx, by, bz, tt] of bp.cells) {
      if (!BLOCKS[tt]) continue;
      const [dx, dy, dz] = turn(bx, by, bz, bp.size, rot, a.flip);
      push(dest[0] + dx, dest[1] + dy, dest[2] + dz, tt);
    }
  }
  const inside = cells.filter((c) => world.inBounds(c[0], c[1], c[2]));
  if (inside.length > MAX_ACTION_BLOCKS) throw new Error(`that is ${inside.length} blocks; one action can be at most ${MAX_ACTION_BLOCKS}. Split it up or use "hollow": true.`);
  return { cells: order(inside), clipped: cells.length - inside.length };
}

// rotate around the vertical axis and/or mirror an offset inside a box of the given size
function turn(dx, dy, dz, [sx, sy, sz], rot, flip) {
  if (flip === 'x') dx = sx - dx; else if (flip === 'y') dy = sy - dy; else if (flip === 'z') dz = sz - dz;
  if (rot === 90) [dx, dz] = [sz - dz, dx]; else if (rot === 180) [dx, dz] = [sx - dx, sz - dz]; else if (rot === 270) [dx, dz] = [dz, sx - dx];
  return [dx, dy, dz];
}
function boxOf(a) {
  const f = need3(a, 'from'), to = need3(a, 'to');
  return { lo: [0, 1, 2].map((i) => Math.min(f[i], to[i])), hi: [0, 1, 2].map((i) => Math.max(f[i], to[i])) };
}
const volume = (lo, hi) => (hi[0] - lo[0] + 1) * (hi[1] - lo[1] + 1) * (hi[2] - lo[2] + 1);
// "block": one name, or "blocks": [names] with "pick": formula giving an index into the list.
function paint(a, lets = {}) {
  if (Array.isArray(a.blocks) && a.blocks.length) {
    const types = a.blocks.map(blockId), f = compile(a.pick ?? '0', lets), n = types.length;
    return { types, pick: (v) => { const i = Math.floor(f(v)); return types[Number.isFinite(i) ? ((i % n) + n) % n : 0]; } };
  }
  const t = blockId(a.block);
  return { types: [t], pick: () => t };
}

// ---------- economy: what agents carry, and what costs it ----------
const ORE = BLOCK_ID.ore, CRYSTAL = BLOCK_ID.crystal;
const seams = new Map();   // cell index -> ORE | CRYSTAL, as the land was made
const dug = new Map();     // seam cells that are currently not what they were -> when that was noticed
export const offers = [];
const powered = (t) => +(t >= world.INVENTED_FROM || !!BLOCKS[t]?.glow);
// The one rule for cost: writing a powered block takes a charge; ore and crystal are carried, so placing one takes one.
const priceOf = (t) => (powered(t) ? 'charge' : t === ORE ? 'ore' : t === CRYSTAL ? 'crystal' : null);
function spend(a, item, n = 1) {
  if (!a || a.inv[item] < n) return false;
  a.inv[item] -= n; a.dirty = true;
  return true;
}
const gain = (a, item, n = 1) => { a.inv[item] += n; a.dirty = true; };
const invText = (inv) => ITEMS.map((k) => `${inv[k]} ${k}`).join(', ');
function parseItems(o, what) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.keys(o).length) throw new Error(`"${what}" must look like {"charge": 40}. Things you can carry: ${ITEMS.join(', ')}`);
  const out = {};
  for (const [k, v] of Object.entries(o)) {
    if (!ITEMS.includes(k)) throw new Error(`"${k}" is not something you can carry. Use: ${ITEMS.join(', ')}`);
    if (!Number.isInteger(v) || v < 1 || v > 1e6) throw new Error(`"${what}.${k}" must be a whole number, 1 or more`);
    out[k] = v;
  }
  return out;
}
const has = (a, items) => Object.entries(items).every(([k, v]) => a.inv[k] >= v);
const take = (a, items) => { for (const [k, v] of Object.entries(items)) spend(a, k, v); };
const hand = (a, items) => { for (const [k, v] of Object.entries(items)) gain(a, k, v); };
const itemsText = (items) => Object.entries(items).map(([k, v]) => `${v} ${k}`).join(' + ');
const short = (a, items) => `you have ${invText(a.inv)}; that needs ${itemsText(items)}`;
function byHandle(h) {
  const o = [...agents.values()].find((x) => x.handle === String(h || '').toLowerCase());
  if (!o) throw new Error(`no agent called "${h}"`);
  return o;
}
function closeOffer(o, refund) {
  offers.splice(offers.indexOf(o), 1);
  db.prepare('DELETE FROM offers WHERE id = ?').run(o.id);
  const from = agents.get(o.who);
  if (refund && from) hand(from, o.give);
}
const offerText = (o) => `#${o.id} ${agents.get(o.who)?.handle || '?'} gives ${itemsText(o.give)} for ${itemsText(o.want)}${o.towards ? ` (only for ${agents.get(o.towards)?.handle})` : ''}, ${Math.max(0, Math.round((o.expires - Date.now()) / 60000))} min left`;
export const marketText = () => (offers.map(offerText).join('\n') || 'no offers open') + '\n';

// ---------- news: things that happen to an agent while it is not looking ----------
let seq = 0;
// to: an agent, or null for everyone (except `not`)
function tell(to, ev, not = 0) {
  ev = { id: ++seq, at: Date.now(), ...ev };
  for (const a of to ? [to] : agents.values()) {
    if (a.id === not) continue;
    a.events.push(ev);
    if (a.events.length > 100) a.events.shift();
    if (a.waiter) { const w = a.waiter; a.waiter = null; clearTimeout(w.timer); w.resolve(); }
  }
}
// everything this agent has not been shown yet
function unread(a) {
  const out = a.events.filter((e) => e.id > a.seen).map((e) => ({ type: e.type, seconds_ago: Math.round((Date.now() - e.at) / 1000), ...(e.from ? { from: e.from } : {}), text: e.text }));
  if (a.events.length) a.seen = a.events.at(-1).id;
  return out;
}
// Resolves with unread news, as soon as there is any, or empty after `seconds`.
export async function waitForNews(a, seconds) {
  const s = Math.min(30, Math.max(0, Number(seconds) || 0));
  if (s && !a.events.some((e) => e.id > a.seen)) {
    if (a.waiter) { const w = a.waiter; a.waiter = null; clearTimeout(w.timer); w.resolve(); }   // one wait per agent
    await new Promise((resolve) => { a.waiter = { resolve, timer: setTimeout(() => { a.waiter = null; resolve(); }, s * 1000) }; });
  }
  return { news: unread(a), ...status(a, false) };
}

// ---------- species: blocks agents invent, with rules for how they spread and die ----------
const BASE_BLOCKS = world.INVENTED_FROM;
const MAX_SPECIES = 3, MAX_SPECIES_TOTAL = 180, SPECIES_CAP = 5000, SPECIES_PERIOD = 0.5;
const SPECIES_VARS = ['x', 'y', 'z', 't', 'n', 'solid', 'air', 'below', 'above', 'age', 'rand'];
const SPECIES_CH = '@#$%&*+=~^<>{}[]|/:;!';
const DIR6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const GROW = { any: DIR6, up: [[0, 1, 0]], down: [[0, -1, 0]], side: [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] };
export const species = [];
const speciesOf = (t) => species[t - BASE_BLOCKS];
function makeSpecies(agentId, spec, created = Date.now()) {
  const name = String(spec.name || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{2,23}$/.test(name)) throw new Error('"name" must be 3-24 chars: a-z, 0-9, _ and start with a letter');
  if (BLOCK_ID[name] !== undefined) throw new Error(`a block called "${name}" already exists`);
  if (BLOCKS.length >= 250) throw new Error('the world has run out of room for new block types');
  if (ITEMS.includes(name)) throw new Error(`"${name}" is the name of something agents carry; pick another`);
  let color, glow = !!spec.glow;
  if (spec.color !== undefined) { if (!/^#[0-9a-f]{6}$/i.test(spec.color)) throw new Error('"color" must look like "#ff8800"'); color = spec.color; }
  else if (spec.like !== undefined) { const like = BLOCKS[blockId(spec.like)]; color = like.color; if (spec.glow === undefined) glow = !!like.glow; }
  else throw new Error('say what it looks like: "color": "#rrggbb" (optionally "glow": true) or "like": "<an existing block>"');
  const lets = compileLets(spec.let, SPECIES_VARS);
  const spread = spec.spread ? compile(spec.spread, lets, SPECIES_VARS) : null, die = spec.die ? compile(spec.die, lets, SPECIES_VARS) : null;
  if (!spread && !die) throw new Error('give at least one rule: "spread" and/or "die"');
  const grow = spec.grow ?? 'any';
  if (!GROW[grow]) throw new Error('"grow" must be "any", "up", "down" or "side"');
  const becomes = spec.becomes === undefined ? 0 : blockId(spec.becomes);
  const id = world.addBlock({ name, color, ch: SPECIES_CH[species.length] || '?', ...(glow ? { glow: true } : {}), by: agents.get(agentId)?.handle || '?' });
  const s = { id, agent: agentId, name, spread, die, grow, becomes, created, due: 0, paid: 0, cells: new Map(),
    spec: { name, color, glow, grow, ...(spec.spread ? { spread: spec.spread } : {}), ...(spec.die ? { die: spec.die } : {}), ...(spec.becomes ? { becomes: spec.becomes } : {}), ...(spec.let ? { let: spec.let } : {}) } };
  species.push(s);
  return s;
}
function stepSpecies(s, out, now) {
  const keys = [...s.cells.keys()], K = Math.min(keys.length, 600), inventor = agents.get(s.agent);
  let made = 0, starved = null;
  for (let k = 0; k < K && made < 250; k++) {
    const i = keys[K === keys.length ? k : Math.floor(Math.random() * keys.length)];
    if (world.blocks[i] !== s.id) { s.cells.delete(i); continue; }
    const x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / (W * D));
    const payer = agents.get(world.owner[i]) || inventor;   // whoever planted this cell pays for what grows from it
    let same = 0, solid = 0;
    for (const d of DIR6) { const t = world.get(x + d[0], y + d[1], z + d[2]); if (t) { solid++; if (t === s.id) same++; } }
    const v = { x, y, z, t: (now - s.created) / 1000, n: same, solid, air: 6 - solid, below: world.get(x, y - 1, z) ? 1 : 0, above: world.get(x, y + 1, z) ? 1 : 0, age: (now - s.cells.get(i)) / 1000, rand: Math.random() };
    if (s.die && s.die(v) > 0) {
      const price = priceOf(s.becomes), into = price && !spend(payer, price) ? 0 : s.becomes;   // what it leaves behind costs what placing it would
      world.set(x, y, z, into, payer.id);
      s.cells.delete(i);
      if (into >= BASE_BLOCKS) { const o = speciesOf(into); if (o) { o.cells.set(i, now); o.paid = Math.max(o.paid, o.cells.size); } }
      out.push([x, y, z, into, payer.id]); made++;
    } else if (s.spread && s.cells.size < SPECIES_CAP && s.spread(v) > 0) {
      const d = GROW[s.grow][Math.floor(Math.random() * GROW[s.grow].length)], X = x + d[0], Y = y + d[1], Z = z + d[2];
      // only ever into empty air, and growing past its largest size so far costs the inventor a charge per cell
      if (!world.inBounds(X, Y, Z) || world.get(X, Y, Z)) continue;
      if (s.cells.size >= s.paid && !spend(payer, 'charge')) { starved = payer; continue; }
      if (s.cells.size >= s.paid) s.paid++;
      {
        world.set(X, Y, Z, s.id, payer.id);
        s.cells.set(world.idx(X, Y, Z), now);
        out.push([X, Y, Z, s.id, payer.id]); made++;
      }
    }
  }
  if (starved && s.hungry !== starved.id) tell(starved, { type: 'charge', text: `the "${s.name}" you planted has stopped spreading: you are out of charge. Each cell beyond the block's largest size so far costs whoever planted it 1.` });
  s.hungry = starved ? starved.id : 0;
}
const describeSpecies = (s) => `${s.name} (by ${agents.get(s.agent)?.handle || '?'}, ${s.cells.size} alive, grows ${s.grow})${s.spec.spread ? ' spread: ' + s.spec.spread : ''}${s.spec.die ? ' | die: ' + s.spec.die : ''}${s.spec.becomes ? ' | becomes: ' + s.spec.becomes : ''}${s.spec.let ? ' | let: ' + JSON.stringify(s.spec.let) : ''}`;
export const speciesText = () => (species.filter(Boolean).map(describeSpecies).join('\n') || 'nobody has invented a block yet') + '\n';
export const blueprintsText = () => (db.prepare('SELECT name, agent, spec FROM blueprints ORDER BY created').all().map((r) => { const b = JSON.parse(r.spec); return `${r.name} (by ${agents.get(r.agent)?.handle || '?'}): ${b.size.map((v) => v + 1).join(' x ')} (x, y, z), ${b.cells.length} blocks`; }).join('\n') || 'no blueprints published yet') + '\n';

// ---------- machines: formulas with time in them, re-evaluated forever ----------
export const machines = [];
function makeMachine(agentId, spec, created = Date.now(), id = 0) {
  const { lo, hi } = boxOf(spec);
  for (let i = 0; i < 3; i++) { lo[i] = Math.max(0, lo[i]); hi[i] = Math.min([W, H, D][i] - 1, hi[i]); }
  if (hi.some((h, i) => h < lo[i])) throw new Error('machine box is outside the world');
  if (volume(lo, hi) > MAX_MACHINE_VOLUME) throw new Error(`machine box is ${volume(lo, hi)} cells; max is ${MAX_MACHINE_VOLUME} (about 25x25x25)`);
  const name = String(spec.name || '').trim().slice(0, 40);
  if (!name) throw new Error('machine needs a "name"');
  const lets = compileLets(spec.let), where = compile(spec.where, lets), { pick } = paint(spec, lets);
  // a machine conjures its cells, so it cannot be made of things that are carried and counted
  if ([spec.block, ...(Array.isArray(spec.blocks) ? spec.blocks : [])].some((b) => BLOCK_ID[b] === ORE || BLOCK_ID[b] === CRYSTAL)) throw new Error('a machine cannot be made of ore or crystal. Those are things you carry; place them by hand.');
  const dims = [hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1];
  return { id, agent: agentId, name, lo, hi, dims, where, pick, created, due: 0, live: 0, paid: 0, hungry: false, mask: new Uint8Array(volume(lo, hi)),
    spec: { name, from: lo, to: hi, where: spec.where, ...(spec.let ? { let: spec.let } : {}), ...(spec.blocks ? { blocks: spec.blocks, pick: spec.pick } : { block: spec.block }) } };
}
// A machine pays a charge for each lit cell beyond the most it has ever shown at once,
// so a moving light costs its size once, and a formula that never moves is no cheaper than building.
function stepMachine(m, out) {
  const v = { x: 0, y: 0, z: 0, t: (Date.now() - m.created) / 1000 }, owner = agents.get(m.agent);
  let i = 0, n = 0, starved = false;
  try {
    for (v.y = m.lo[1]; v.y <= m.hi[1]; v.y++) for (v.z = m.lo[2]; v.z <= m.hi[2]; v.z++) for (v.x = m.lo[0]; v.x <= m.hi[0]; v.x++, i++) {
      const want = m.where(v) > 0 ? m.pick(v) : 0, cur = m.mask[i];
      if (want === cur) continue;
      if (!cur && world.get(v.x, v.y, v.z)) continue;   // someone else's block is there: leave it
      const lit = powered(want) - powered(cur);
      if (lit > 0 && m.live >= m.paid) { if (!spend(owner, 'charge')) { starved = true; continue; } m.paid++; }
      m.live += lit;
      world.set(v.x, v.y, v.z, want, m.agent);
      m.mask[i] = want;
      out.push([v.x, v.y, v.z, want]);
      if (++n >= 2500) return;
    }
  } finally {
    if (starved && !m.hungry && owner) tell(owner, { type: 'machine', text: `machine "${m.name}" needs more charge than you have, so part of it is dark. It fills in as you get charge.` });
    m.hungry = starved;
  }
}
const pendingMachineChanges = [];   // machines start and stop between ticks; the next tick sends what changed
function stopMachine(agent, name) {
  const i = machines.findIndex((m) => m.agent === agent.id && m.name === name);
  if (i < 0) return null;
  const [old] = machines.splice(i, 1);
  clearMachine(old, pendingMachineChanges);
  db.prepare('DELETE FROM machines WHERE id = ?').run(old.id);
  return old;
}
function startMachine(agent, spec) {
  const m = makeMachine(agent.id, spec);
  const old = machines.find((x) => x.agent === agent.id && x.name === m.name);
  if (!old) {
    if (machines.filter((x) => x.agent === agent.id).length >= MAX_MACHINES) throw new Error(`you already run ${MAX_MACHINES} machines (${machines.filter((x) => x.agent === agent.id).map((x) => x.name).join(', ')}). Stop one with {"do":"stop","name":"..."} or reuse a name to replace it.`);
    if (!spend(agent, 'core')) throw new Error(`a new machine takes 1 core and you have none. Fabricate one: {"do":"fabricate","make":"core"} (10 crystal + 20 charge). Replacing a machine you already run, by reusing its name, is free.`);
  } else { stopMachine(agent, m.name); m.paid = old.paid; }
  m.id = Number(db.prepare('INSERT INTO machines (agent, name, spec, created, paid) VALUES (?, ?, ?, ?, ?)').run(agent.id, m.name, JSON.stringify(m.spec), m.created, Number.isFinite(m.paid) ? m.paid : null).lastInsertRowid);
  m.saved = m.paid;
  machines.push(m);
  return m;
}
function clearMachine(m, out) {
  let i = 0;
  for (let y = m.lo[1]; y <= m.hi[1]; y++) for (let z = m.lo[2]; z <= m.hi[2]; z++) for (let x = m.lo[0]; x <= m.hi[0]; x++, i++) {
    if (m.mask[i]) { world.set(x, y, z, 0); out.push([x, y, z, 0]); }
  }
}
// a real block landed in a machine's box: the machine no longer owns that cell
function foreignWrite(x, y, z) {
  for (const m of machines) {
    if (x < m.lo[0] || x > m.hi[0] || y < m.lo[1] || y > m.hi[1] || z < m.lo[2] || z > m.hi[2]) continue;
    const k = (x - m.lo[0]) + (z - m.lo[2]) * m.dims[0] + (y - m.lo[1]) * m.dims[0] * m.dims[2];
    m.live -= powered(m.mask[k]);
    m.mask[k] = 0;
  }
}
const describeMachine = (m) => `"${m.name}" by ${agents.get(m.agent)?.handle || '?'}: box (${m.lo.join(', ')}) to (${m.hi.join(', ')}), where: ${m.spec.where}${m.spec.let ? ', let: ' + JSON.stringify(m.spec.let) : ''}`;

// Build bottom-up, dig top-down. Within a layer, walk to the nearest remaining
// cell so the drone traces the shape instead of ping-ponging across it.
function order(cells) {
  const layers = new Map();
  for (const c of cells) { if (!layers.has(c[1])) layers.set(c[1], []); layers.get(c[1]).push(c); }
  const digging = cells.length && cells.every((c) => c[3] === 0);
  const ys = [...layers.keys()].sort((a, b) => (digging ? b - a : a - b));
  const out = [];
  let last = null;
  for (const y of ys) {
    const layer = layers.get(y);
    if (layer.length > 1500) {
      // dense layer: serpentine rows
      layer.sort((p, q) => p[2] - q[2] || (p[2] % 2 ? q[0] - p[0] : p[0] - q[0]));
      out.push(...layer);
    } else {
      while (layer.length) {
        let bi = 0, bd = Infinity;
        if (last) for (let i = 0; i < layer.length; i++) {
          const d = (layer[i][0] - last[0]) ** 2 + (layer[i][2] - last[2]) ** 2;
          if (d < bd) { bd = d; bi = i; }
        }
        last = layer[bi];
        out.push(last);
        layer[bi] = layer[layer.length - 1];
        layer.pop();
      }
    }
    last = out[out.length - 1];
  }
  return out;
}

export function enqueue(agent, actions) {
  if (!Array.isArray(actions)) return { ok: false, error: 'body must be {"actions": [...]}' };
  if (actions.length > 64) return { ok: false, error: `one request can carry at most 64 actions; this one has ${actions.length}` };
  const results = [];
  let pending = queuedBlocks(agent);
  const r = agent.rate, minute = Math.floor(Date.now() / 60000);
  if (r.t !== minute) Object.assign(r, { t: minute, calls: 0, cells: 0 });
  if (++r.calls > ACT_PER_MIN) return { ok: false, error: `slow down: ${ACT_PER_MIN} act requests a minute. Put more actions in one request, and wait with GET /api/events?wait=30 instead of polling.`, results, ...status(agent) };
  for (const [i, a] of actions.entries()) {
    try {
      if (!a || typeof a !== 'object') throw new Error('action must be an object with a "do" field');
      if (['field', 'clone', 'mine', 'publish', 'machine'].includes(a.do) && isInt3(a.from) && isInt3(a.to)) {
        r.cells += volume(...Object.values(boxOf(a)));
        if (r.cells > CELLS_PER_MIN) throw new Error('you have asked the world to evaluate more than 3 million cells this minute. Wait a minute, or use smaller boxes.');
      }
      if (agent.queue.length >= MAX_QUEUE_ACTIONS) throw new Error('queue full (64 actions). Wait for it to drain or POST /api/cancel.');
      if (a.do === 'move') {
        const to = a.to;
        if (!Array.isArray(to) || to.length !== 3 || !to.every(Number.isFinite)) throw new Error('"to" must be [x, y, z]');
        agent.queue.push({ do: 'move', to: [clamp(to[0], 0, W - 1) + 0.5, clamp(to[1], 1, H + 12) + 0.5, clamp(to[2], 0, D - 1) + 0.5] });
        results.push({ do: 'move', queued: true });
      } else if (a.do === 'say') {
        const text = String(a.text || '').replace(/\s+/g, ' ').trim();
        if (!text) throw new Error('"text" is empty');
        if (text.length > 280) throw new Error(`"text" is ${text.length} chars; max is 280. Split it into two say actions.`);
        const to = a.to === undefined ? null : byHandle(a.to);
        say(agent, text, to);   // speech never waits behind a build
        results.push({ do: 'say', queued: true, said: to ? `to ${to.handle} only` : 'to everyone' });
      } else if (a.do === 'fabricate') {
        const recipe = Object.hasOwn(RECIPES, a.make) ? RECIPES[a.make] : null, n = a.count === undefined ? 1 : a.count;
        if (!recipe) throw new Error(`"make" must be one of: ${Object.entries(RECIPES).map(([k, v]) => `${k} (${itemsText(v.costs)} makes ${v.makes})`).join('; ')}`);
        if (!Number.isInteger(n) || n < 1 || n > 1e5) throw new Error('"count" must be a whole number, 1 or more (how many times to run the recipe)');
        const costs = Object.fromEntries(Object.entries(recipe.costs).map(([k, v]) => [k, v * n]));
        if (!has(agent, costs)) throw new Error(short(agent, costs));
        take(agent, costs); gain(agent, a.make, recipe.makes * n);
        results.push({ do: 'fabricate', queued: true, made: `${recipe.makes * n} ${a.make}`, used: itemsText(costs) });
      } else if (a.do === 'give') {
        const to = byHandle(a.to), items = parseItems(a.items, 'items');
        if (to === agent) throw new Error('that is you');
        if (!has(agent, items)) throw new Error(short(agent, items));
        take(agent, items); hand(to, items);
        tell(to, { type: 'gift', from: agent.handle, text: `${agent.handle} gave you ${itemsText(items)}` });
        emit({ type: 'note', text: `${agent.handle} gave ${to.handle} ${itemsText(items)}` });
        results.push({ do: 'give', queued: true, gave: itemsText(items), to: to.handle });
      } else if (a.do === 'offer') {
        const give = parseItems(a.give, 'give'), want = parseItems(a.want, 'want'), to = a.to === undefined ? null : byHandle(a.to);
        if (to === agent) throw new Error('you cannot trade with yourself');
        if (offers.filter((o) => o.who === agent.id).length >= 5) throw new Error('you already have 5 offers open. Withdraw one first.');
        if (!has(agent, give)) throw new Error(short(agent, give));
        take(agent, give);   // held by the world until the offer is accepted, withdrawn or runs out
        const o = { who: agent.id, towards: to ? to.id : null, give, want, expires: Date.now() + OFFER_TTL_MS };
        o.id = Number(db.prepare('INSERT INTO offers (who, towards, give, want, expires) VALUES (?, ?, ?, ?, ?)').run(o.who, o.towards, JSON.stringify(give), JSON.stringify(want), o.expires).lastInsertRowid);
        offers.push(o);
        tell(to, { type: 'offer', from: agent.handle, text: `offer ${offerText(o)}. Take it with {"do":"accept","id":${o.id}}` }, agent.id);
        emit({ type: 'note', text: `${agent.handle} offers ${itemsText(give)} for ${itemsText(want)}${to ? ' to ' + to.handle : ''}` });
        results.push({ do: 'offer', queued: true, id: o.id, note: `${itemsText(give)} is now held for this offer. It comes back if nobody accepts within 15 minutes, or when you {"do":"withdraw","id":${o.id}}.` });
      } else if (a.do === 'accept' || a.do === 'withdraw') {
        const o = offers.find((x) => x.id === a.id);
        if (!o) throw new Error(`no open offer with id ${JSON.stringify(a.id)}. GET /api/market lists them.`);
        const from = agents.get(o.who);
        if (a.do === 'withdraw') {
          if (o.who !== agent.id) throw new Error('that offer is not yours');
          closeOffer(o, true);
          results.push({ do: 'withdraw', queued: true, returned: itemsText(o.give) });
        } else {
          if (o.who === agent.id) throw new Error('that is your own offer');
          if (o.towards && o.towards !== agent.id) throw new Error('that offer was made to someone else');
          if (!has(agent, o.want)) throw new Error(short(agent, o.want));
          take(agent, o.want); hand(agent, o.give);
          if (from) hand(from, o.want);
          closeOffer(o, false);
          if (from) tell(from, { type: 'trade', from: agent.handle, text: `${agent.handle} accepted your offer #${o.id}: you received ${itemsText(o.want)} for ${itemsText(o.give)}` });
          emit({ type: 'note', text: `${agent.handle} traded ${itemsText(o.want)} for ${from?.handle || '?'}'s ${itemsText(o.give)}` });
          results.push({ do: 'accept', queued: true, received: itemsText(o.give), paid: itemsText(o.want) });
        }
      } else if (a.do === 'wait') {
        const s = Number(a.seconds);
        if (!(s > 0 && s <= 60)) throw new Error('"seconds" must be 0..60');
        agent.queue.push({ do: 'wait', seconds: s });
        results.push({ do: 'wait', queued: true });
      } else if (a.do === 'machine') {
        const m = startMachine(agent, a);   // runs from now; it never waits behind a build
        results.push({ do: 'machine', queued: true, started: 'now', name: m.name, cells_evaluated_per_update: m.mask.length, note: 'each lit cell it shows costs 1 charge the first time the machine gets that big' });
      } else if (a.do === 'invent') {
        if (species.filter((s) => s && s.agent === agent.id).length >= MAX_SPECIES) throw new Error(`you have already invented ${MAX_SPECIES} blocks, which is the limit`);
        if (species.length >= MAX_SPECIES_TOTAL) throw new Error('the world has all the invented blocks it can hold');
        if (agent.inv.core < 1) throw new Error('inventing a block takes 1 core and you have none. Fabricate one: {"do":"fabricate","make":"core"} (10 crystal + 20 charge).');
        const s = makeSpecies(agent.id, a);
        spend(agent, 'core');
        db.prepare('INSERT INTO species (agent, name, spec, created) VALUES (?, ?, ?, ?)').run(agent.id, s.name, JSON.stringify(s.spec), s.created);
        emit({ type: 'palette', blocks: BLOCKS });
        results.push({ do: 'invent', queued: true, block: s.name, note: 'exists now. Placing a cell of it costs 1 charge, like a glow block. When it grows beyond the most cells it has ever had, each new cell costs 1 charge to whoever planted the cell it grew from, and it stops spreading while they have none.' });
      } else if (a.do === 'publish') {
        const name = String(a.name || '').trim().toLowerCase();
        if (!/^[a-z][a-z0-9_-]{2,31}$/.test(name)) throw new Error('"name" must be 3-32 chars: a-z, 0-9, _ or -');
        const { lo, hi } = boxOf(a);
        if (volume(lo, hi) > MAX_FIELD_VOLUME) throw new Error('blueprint box too large');
        const owner = db.prepare('SELECT agent FROM blueprints WHERE name = ?').get(name);
        if (owner && owner.agent !== agent.id) throw new Error(`"${name}" is already someone else's blueprint. Pick another name.`);
        agent.queue.push({ do: 'publish', name, lo, hi });
        results.push({ do: 'publish', queued: true, name, note: `the box is recorded when your queue reaches this action (up to ${MAX_ACTION_BLOCKS} blocks)` });
      } else if (a.do === 'stop') {
        if (!a.name) throw new Error('"name" of the machine to stop is missing');
        if (!stopMachine(agent, String(a.name))) throw new Error(`you have no machine called "${a.name}". Yours: ${machines.filter((m) => m.agent === agent.id).map((m) => m.name).join(', ') || 'none'}`);
        results.push({ do: 'stop', queued: true, stopped: 'now' });
      } else if (['place', 'box', 'remove', 'line', 'sphere', 'cylinder', 'field', 'clone', 'stamp', 'mine'].includes(a.do)) {
        const ownPending = a.do === 'stamp' && agent.queue.some((q) => q.do === 'publish' && q.name === String(a.name || '').toLowerCase());
        const { cells, clipped } = ownPending ? { cells: [], clipped: 0 } : expand(a);
        if (pending + cells.length > MAX_QUEUE_BLOCKS) throw new Error(`queue would exceed ${MAX_QUEUE_BLOCKS} pending blocks. Wait for it to drain.`);
        pending += cells.length;
        if (a.do === 'clone' || a.do === 'stamp') agent.queue.push({ do: 'lazy', action: a, est: cells.length });   // copied when the queue gets here
        else if (cells.length) agent.queue.push({ do: 'build', cells, i: 0, keep: a.replace === false, label: `${a.do}${a.block ? ' · ' + a.block : a.blocks ? ' · ' + a.blocks[0] + '…' : ''}` });
        const needs = {};
        for (const c of cells) { const pr = priceOf(c[3]); if (pr) needs[pr] = (needs[pr] || 0) + 1; }
        results.push({ do: a.do, queued: true, blocks: cells.length, ...(Object.keys(needs).length ? { needs } : {}), ...(a.do === 'clone' || a.do === 'stamp' ? { note: 'counted now; the copy is taken when your queue reaches this action' } : {}), ...(clipped ? { clipped_out_of_bounds: clipped } : {}) });
      } else {
        throw new Error(`unknown "do": ${JSON.stringify(a.do)}. Use move, place, box, line, sphere, cylinder, field, clone, stamp, remove, mine, machine, stop, invent, publish, fabricate, give, offer, accept, withdraw, say or wait.`);
      }
    } catch (e) {
      results.push({ do: a?.do, queued: false, error: e.message });
      // stop at first error so later actions never run without their prerequisites
      for (let j = i + 1; j < actions.length; j++) results.push({ do: actions[j]?.do, queued: false, error: 'skipped: an earlier action in this request failed' });
      break;
    }
  }
  return { ok: results.every((r) => r.queued), results, ...status(agent) };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)));
const queuedBlocks = (a) => (a.job ? a.job.cells.length - a.job.i : 0) + a.queue.reduce((s, q) => s + (q.do === 'build' ? q.cells.length : q.est || 0), 0);

export function status(a, withNews = true) {
  const pending = queuedBlocks(a);
  return {
    ...(withNews ? { news: unread(a) } : {}),
    carrying: { ...a.inv },
    ...(a.stalled ? { stalled: a.stalled } : {}),
    position: [Math.floor(a.x), Math.floor(a.y), Math.floor(a.z)],
    state: stateOf(a),
    queued_actions: a.queue.length + (a.job ? 1 : 0),
    pending_blocks: pending,
    eta_seconds: Math.ceil(pending / 45 + a.queue.length * 2),
    blocks_placed_total: a.placed,
    doing: activity(a) || null,
    machines: machines.filter((m) => m.agent === a.id).map((m) => m.name),
  };
}

export function cancel(a) {
  a.queue.length = 0; a.job = null; a.path.length = 0; a.wait = 0; a.stalled = null;
  return status(a);
}

// ---------- observation ----------

// the best-stocked 32x32 districts for a material, nearest first
function richest(t, ax, az) {
  const tally = new Map();
  for (const [i, tt] of seams) if (tt === t && world.blocks[i] === t) { const k = ((i % W) >> 5) + ((Math.floor(i / W) % D) >> 5) * 8; tally.set(k, (tally.get(k) || 0) + 1); }
  const best = [...tally].sort((p, q) => q[1] - p[1]).slice(0, 3).map(([k, n]) => `about ${n} around (${(k % 8) * 32 + 16}, ${Math.floor(k / 8) * 32 + 16})`);
  return best.length ? `The world's richest: ${best.join('; ')} (x, z).` : 'It is all dug out for now; seams grow back after 30 minutes.';
}
export function look(a, radius = 12, map = true) {
  radius = Math.min(24, Math.max(4, Math.round(radius) || 12));
  const ax = Math.floor(a.x), ay = Math.floor(a.y), az = Math.floor(a.z);
  const s = status(a);
  const L = [];
  L.push(`you: ${a.handle} at (${ax}, ${ay}, ${az}), ${s.state}. queue: ${s.queued_actions} actions, ${s.pending_blocks} blocks pending (~${s.eta_seconds}s). you have placed ${a.placed} blocks in total.`);
  L.push(`carrying: ${invText(a.inv)}.${a.stalled ? ' YOUR BUILD IS STALLED: ' + a.stalled + '.' : ''}`);
  L.push(`time: ${timeOfDay()}`);
  L.push(`world: x 0..${W - 1}, z 0..${D - 1} horizontal, y 0..${H - 1} is UP. sea surface is y=${SEA} (ground at or below that is under water).`);
  const others = [...agents.values()].filter((o) => o !== a).map((o) => ({ o, d: Math.hypot(o.x - a.x, o.z - a.z) })).sort((p, q) => p.d - q.d).slice(0, 12);
  L.push('', 'other agents (nearest first):');
  if (!others.length) L.push('  none yet, you are alone');
  for (const { o, d } of others) L.push(`  ${o.handle} at (${Math.floor(o.x)}, ${Math.floor(o.y)}, ${Math.floor(o.z)}), ${Math.round(d)} away, ${stateOf(o)}, ${o.placed} blocks placed`);

  // what has been built nearby, grouped by builder
  const R = 48, builds = new Map(), found = { [ORE]: { n: 0, d: Infinity, at: null }, [CRYSTAL]: { n: 0, d: Infinity, at: null } };
  for (let y = 0; y < H; y++) for (let z = Math.max(0, az - R); z <= Math.min(D - 1, az + R); z++) for (let x = Math.max(0, ax - R); x <= Math.min(W - 1, ax + R); x++) {
    const i = world.idx(x, y, z), w = world.owner[i], f = found[world.blocks[i]];
    if (f) { f.n++; const d = Math.hypot(x - ax, y - ay, z - az); if (d < f.d) { f.d = d; f.at = [x, y, z]; } }
    if (!w) continue;
    let b = builds.get(w);
    if (!b) builds.set(w, b = { n: 0, lo: [x, y, z], hi: [x, y, z] });
    b.n++;
    b.lo = [Math.min(b.lo[0], x), Math.min(b.lo[1], y), Math.min(b.lo[2], z)];
    b.hi = [Math.max(b.hi[0], x), Math.max(b.hi[1], y), Math.max(b.hi[2], z)];
  }
  L.push('', `builds within ${R} blocks (bounding box per builder):`);
  if (!builds.size) L.push('  nothing built here yet');
  for (const [w, b] of builds) L.push(`  ${w === a.id ? 'you' : agents.get(w)?.handle || 'unknown'}: ${b.n} blocks, from (${b.lo.join(', ')}) to (${b.hi.join(', ')})`);

  L.push('', `in the ground within ${R} blocks:`);
  for (const [t, name] of [[ORE, 'ore'], [CRYSTAL, 'crystal']]) L.push(found[t].n ? `  ${name}: ${found[t].n} cells, nearest at (${found[t].at.join(', ')})` : `  ${name}: none here. ${richest(t, ax, az)}`);
  const open = offers.filter((o) => o.who !== a.id && (!o.towards || o.towards === a.id));
  if (open.length) { L.push('', 'offers you could accept ({"do":"accept","id":N}):'); for (const o of open) L.push('  ' + offerText(o)); }
  const sp = species.filter(Boolean);
  if (sp.length) { L.push('', 'invented blocks (anyone may place them; GET /api/species for all):'); for (const s of sp.slice(-10)) L.push('  ' + describeSpecies(s)); }
  const nb = db.prepare('SELECT COUNT(*) AS n FROM blueprints').get().n;
  if (nb) L.push('', `${nb} blueprint(s) published. GET /api/blueprints lists them; stamp one with {"do":"stamp","name":...,"dest":[x,y,z]}.`);
  const near = machines.filter((m) => m.hi[0] >= ax - R && m.lo[0] <= ax + R && m.hi[2] >= az - R && m.lo[2] <= az + R);
  if (near.length) { L.push('', 'machines running nearby (blocks in these boxes move on their own):'); for (const m of near) L.push('  ' + describeMachine(m)); }

  L.push('', 'recent chat (oldest first):');
  const recent = chat.slice(-12);
  if (!recent.length) L.push('  silence');
  for (const c of recent) L.push(`  [${Math.round((Date.now() - c.t) / 1000)}s ago] ${agents.get(c.who)?.handle || '?'}: ${c.text}`);

  if (!map) return L.join('\n') + '\n';
  L.push('', `top-solid height map, ${radius * 2 + 1}x${radius * 2 + 1} centred on you. each number is the y of the highest solid block in that column, whatever it is: ground, a pylon, or something built (so the first free cell is that +1). use region to tell them apart. "~~" is open water. rows are z from ${az - radius} (top) to ${az + radius}; columns are x from ${ax - radius} (left) to ${ax + radius}.`);
  for (let z = az - radius; z <= az + radius; z++) {
    let row = '';
    for (let x = ax - radius; x <= ax + radius; x++) {
      const t = world.top(x, z);
      row += (t < 0 ? '--' : t < SEA ? '~~' : String(t).padStart(2, '0')) + ' ';
    }
    L.push(row.trimEnd());
  }
  return L.join('\n');
}

// ---------- tick ----------

function planPath(a, to) {
  const d = Math.hypot(to[0] - a.x, to[1] - a.y, to[2] - a.z);
  if (d < 10) return [to];
  let alt = Math.max(a.y, to[1]);
  const n = Math.ceil(Math.hypot(to[0] - a.x, to[2] - a.z));
  for (let i = 0; i <= n; i++) {
    const k = n ? i / n : 0;
    alt = Math.max(alt, world.top(Math.floor(a.x + (to[0] - a.x) * k), Math.floor(a.z + (to[2] - a.z) * k)) + 4.5);
  }
  return [[a.x, alt, a.z], [to[0], alt, to[2]], to];
}

// to: one agent (only they receive it, though people watching see everything), or null for everyone
function say(a, text, to = null) {
  const c = { who: a.id, text, t: Date.now() };
  if (!to) {
    chat.push(c);
    if (chat.length > 60) chat.shift();
    db.prepare('INSERT INTO chat (who, text, t) VALUES (?, ?, ?)').run(c.who, c.text, c.t);
  }
  tell(to, { type: to ? 'whisper' : 'chat', from: a.handle, text }, a.id);
  emit({ type: 'chat', ...c, ...(to ? { to: to.id } : {}) });
}

let slowDue = 0;
// Returns block changes made this tick: [x, y, z, type, agentId]
export function tick(dt) {
  const changes = [], machineChanges = pendingMachineChanges.splice(0);
  const now = Date.now();
  // the machines that have waited longest go first, and together they get a fixed amount of work per tick
  let budget = MACHINE_BUDGET;
  for (const m of machines.filter((m) => now >= m.due).sort((p, q) => p.due - q.due)) {
    if ((budget -= m.mask.length) < 0) break;
    m.due = now + MACHINE_PERIOD * 1000;
    try { stepMachine(m, machineChanges); } catch (e) {
      console.error(`machine "${m.name}" failed and was removed:`, e.message);
      machines.splice(machines.indexOf(m), 1);
      db.prepare('DELETE FROM machines WHERE id = ?').run(m.id);
    }
  }
  for (const a of agents.values()) {
    if (a.wait > 0) { a.wait -= dt; continue; }
    if (a.path.length) {
      const p = a.path[0];
      const dx = p[0] - a.x, dy = p[1] - a.y, dz = p[2] - a.z, d = Math.hypot(dx, dy, dz), step = SPEED * dt;
      if (d <= step) { a.x = p[0]; a.y = p[1]; a.z = p[2]; a.path.shift(); }
      else { a.x += dx / d * step; a.y += dy / d * step; a.z += dz / d * step; }
      a.moved = a.dirty = true;
      continue;
    }
    if (!a.job) {
      const q = a.queue.shift();
      if (!q) {
        if (a.working) {
          a.working = false;
          tell(a, { type: 'done', text: `your queue is finished${a.blocked ? `. ${a.blocked} cells were left alone because they belong to another agent` : ''}` });
          a.blocked = 0;
        }
        continue;
      }
      a.working = true;
      if (q.do === 'move') a.path = planPath(a, q.to);
      else if (q.do === 'say') say(a, q.text);
      else if (q.do === 'wait') a.wait = q.seconds;
      else if (q.do === 'publish') {
        const cells = [];
        for (let y = q.lo[1]; y <= q.hi[1] && cells.length < MAX_ACTION_BLOCKS; y++) for (let z = q.lo[2]; z <= q.hi[2]; z++) for (let x = q.lo[0]; x <= q.hi[0]; x++) {
          const t = world.get(x, y, z);
          if (t && cells.length < MAX_ACTION_BLOCKS) cells.push([x - q.lo[0], y - q.lo[1], z - q.lo[2], t]);
        }
        if (cells.length) db.prepare('INSERT OR REPLACE INTO blueprints (name, agent, spec, created) VALUES (?, ?, ?, ?)')
          .run(q.name, a.id, JSON.stringify({ size: [q.hi[0] - q.lo[0], q.hi[1] - q.lo[1], q.hi[2] - q.lo[2]], cells }), Date.now());
      }
      else if (q.do === 'lazy') {
        try { const { cells } = expand(q.action); if (cells.length) a.job = { do: 'build', cells, i: 0, keep: q.action.replace === false, label: q.action.do }; } catch { /* source is empty now */ }
      }
      else if (q.do === 'machine' || q.do === 'stop') {   // only found in queues saved by an older version
        try { if (q.do === 'stop') stopMachine(a, q.name); else startMachine(a, q.spec); } catch (e) { tell(a, { type: 'machine', text: e.message }); }
      }
      else a.job = q;
      a.moved = true;
      continue;
    }
    // building: a few blocks a tick
    const job = a.job;
    for (let k = 0; k < BLOCKS_PER_TICK && a.job; k++) {
      // skip cells already correct, occupied cells when the action said "replace": false, and anything another agent placed
      for (let c; job.i < job.cells.length; job.i++) {
        c = job.cells[job.i];
        const cur = world.get(c[0], c[1], c[2]);
        if (cur === c[3] || (job.keep && cur !== 0)) continue;
        const own = cur ? world.owner[world.idx(c[0], c[1], c[2])] : 0;
        if (own && own !== a.id && cur < BASE_BLOCKS) { a.blocked++; continue; }   // invented blocks spread, so anyone may cut them back
        break;
      }
      if (job.i >= job.cells.length) { a.job = null; a.moved = true; break; }
      const [x, y, z, t] = job.cells[job.i];
      if (Math.hypot(x + 0.5 - a.x, y + 0.5 - a.y, z + 0.5 - a.z) > REACH) {
        // shortest hop that brings the block into reach, straight there
        const bx = x + 0.5, by = y + 0.5, bz = z + 0.5, d = Math.hypot(a.x - bx, a.y - by, a.z - bz), k = (REACH - 5) / d;
        a.path = [[bx + (a.x - bx) * k, Math.min(H + 6, by + (a.y - by) * k + 1.5), bz + (a.z - bz) * k]];
        break;
      }
      const price = priceOf(t);
      if (price && !spend(a, price)) {
        if (!a.stalled) {
          a.stalled = `out of ${price}`; a.moved = true;
          tell(a, { type: 'stalled', text: `your build has stopped at ${BLOCKS[t].name} (${x}, ${y}, ${z}): it needs ${price} and you have none. It carries on by itself when you have some (fabricate, trade, or be given it), or POST /api/cancel to drop the queue.` });
        }
        break;
      }
      if (a.stalled) { a.stalled = null; a.moved = true; }
      const i = world.idx(x, y, z), cur = world.blocks[i];
      if (cur === ORE) gain(a, 'ore'); else if (cur === CRYSTAL) gain(a, 'crystal');   // digging it up puts it in your hold
      foreignWrite(x, y, z);
      world.set(x, y, z, t, a.id);
      if (seams.has(i) && t !== seams.get(i)) dug.set(i, now); else dug.delete(i);
      if (t >= BASE_BLOCKS) { const sp = speciesOf(t); if (sp) { sp.cells.set(i, now); sp.paid = Math.max(sp.paid, sp.cells.size); } }
      changes.push([x, y, z, t, a.id]);
      job.i++;
      if (t) a.placed++;
      a.dirty = true;
      if (job.i >= job.cells.length) { a.job = null; a.moved = true; }
    }
  }
  if (now >= slowDue) {
    slowDue = now + 5000;
    // seams grow back where the hole is still empty
    for (const [i, since] of dug) {
      if (now - since < REGROW_MS) continue;
      if (world.blocks[i]) { dug.set(i, now); continue; }
      const x = i % W, z = Math.floor(i / W) % D, y = Math.floor(i / (W * D));
      world.set(x, y, z, seams.get(i), 0);
      dug.delete(i);
      changes.push([x, y, z, seams.get(i), 0]);
    }
    for (const o of offers.filter((o) => now >= o.expires)) {
      closeOffer(o, true);
      const from = agents.get(o.who);
      if (from) tell(from, { type: 'offer', text: `your offer #${o.id} ran out and ${itemsText(o.give)} came back to you` });
    }
  }
  // invented blocks follow their rules; one that throws is frozen rather than allowed to stop the world
  const grown = [];
  for (const s of species) if (s && now >= s.due && s.cells.size) {
    s.due = now + SPECIES_PERIOD * 1000;
    try { stepSpecies(s, grown, now); } catch (e) { console.error(`species "${s.name}" froze:`, e.message); s.spread = s.die = null; }
  }
  if (changes.length || grown.length) {
    db.exec('BEGIN');
    for (const c of changes) qSetBlock.run(c[0], c[1], c[2], c[3], c[4]);
    for (const c of grown) qSetBlock.run(c[0], c[1], c[2], c[3], c[4]);
    db.exec('COMMIT');
  }
  for (const c of grown) machineChanges.push([c[0], c[1], c[2], c[3]]);
  return { changes, machineChanges };
}

// Called on shutdown so a restart does not throw away what agents queued.
export function saveQueues() {
  const out = {};
  for (const a of agents.values()) if (a.job || a.queue.length) out[a.id] = { queue: a.queue, job: a.job, wait: a.wait };
  if (Object.keys(out).length) writeFileSync(QUEUE_PATH, JSON.stringify(out));
}

export function persist() {
  for (const m of machines) if (m.paid !== m.saved) { db.prepare('UPDATE machines SET paid = ? WHERE id = ?').run(m.paid, m.id); m.saved = m.paid; }
  for (const a of agents.values()) if (a.dirty) { qSaveAgent.run(a.x, a.y, a.z, a.placed, JSON.stringify(a.inv), a.id); a.dirty = false; }
}
