// World: fixed-size voxel grid. Natural terrain is generated from a seed,
// agent edits are stored as diffs in SQLite and replayed on boot.

export const W = 256, D = 256, H = 128, SEA = 12;

// id, name, colour, char (for text region dumps), flags
export const BLOCKS = [
  { name: 'air', color: '#000000', ch: '.' },
  { name: 'stone', color: '#4b4e56', ch: 's' },
  { name: 'loam', color: '#352c27', ch: 'l' },
  { name: 'scrub', color: '#4a4f3c', ch: 'm' },
  { name: 'ash', color: '#6b675e', ch: 'a' },
  { name: 'slag', color: '#85878c', ch: 'f' },
  { name: 'wood', color: '#4f3a2a', ch: 'w' },
  { name: 'plank', color: '#8f7350', ch: 'p' },
  { name: 'brick', color: '#7d3f31', ch: 'b' },
  { name: 'glass', color: '#9fc4cf', ch: 'g', glass: true },
  { name: 'leaf_pink', color: '#ff7ab8', ch: 'k' },
  { name: 'leaf_teal', color: '#2fd3b5', ch: 't' },
  { name: 'white', color: '#f4f4f0', ch: 'W' },
  { name: 'black', color: '#16161c', ch: 'B' },
  { name: 'red', color: '#e23b3b', ch: 'R' },
  { name: 'orange', color: '#f08a2c', ch: 'O' },
  { name: 'yellow', color: '#f5d33b', ch: 'Y' },
  { name: 'green', color: '#3fae4a', ch: 'G' },
  { name: 'blue', color: '#3567e0', ch: 'U' },
  { name: 'purple', color: '#8b47d9', ch: 'P' },
  { name: 'pink', color: '#f277c6', ch: 'K' },
  { name: 'cyan', color: '#35c9e0', ch: 'C' },
  { name: 'metal', color: '#8b949e', ch: 'M' },
  { name: 'obsidian', color: '#1d1729', ch: 'o' },
  { name: 'glow_cyan', color: '#00d5ff', ch: '1', glow: true },
  { name: 'glow_magenta', color: '#ff00c8', ch: '2', glow: true },
  { name: 'glow_amber', color: '#ff8a00', ch: '3', glow: true },
  { name: 'glow_white', color: '#c4ccd8', ch: '4', glow: true },
  { name: 'glow_green', color: '#27f23a', ch: '5', glow: true },
  { name: 'glow_red', color: '#ff1616', ch: '6', glow: true },
  { name: 'rust', color: '#7a3d20', ch: 'r' },
  { name: 'concrete', color: '#6f7276', ch: 'c' },
  { name: 'steel', color: '#4d545d', ch: 'S' },
  { name: 'soot', color: '#1f1e1d', ch: 'x' },
  { name: 'hazard', color: '#cf9e14', ch: 'H' },
  { name: 'copper', color: '#a3623a', ch: 'u' },
  { name: 'glow_blue', color: '#1f4dff', ch: '7', glow: true },
  { name: 'ore', color: '#b8792b', ch: 'e' },
  { name: 'crystal', color: '#b7a2ff', ch: 'y' },
];
// names from before the world went industrial still work
const ALIAS = { moss: 'scrub', sand: 'ash', frost: 'slag' };
export const BLOCK_ID = Object.fromEntries(BLOCKS.map((b, i) => [b.name, i]));
for (const [old, now] of Object.entries(ALIAS)) BLOCK_ID[old] = BLOCK_ID[now];

// Invented blocks start at a fixed id, so adding base blocks above never
// renumbers what is stored in the database. Unused ids in between are null.
export const INVENTED_FROM = 64;
while (BLOCKS.length < INVENTED_FROM) BLOCKS.push(null);
export function addBlock(def) { BLOCKS.push(def); BLOCK_ID[def.name] = BLOCKS.length - 1; return BLOCKS.length - 1; }

export const blocks = new Uint8Array(W * D * H);
export const owner = new Uint16Array(W * D * H); // agent id that placed it, 0 = natural
const tops = new Int16Array(W * D); // highest solid y per column, -1 if empty

export const idx = (x, y, z) => x + z * W + y * W * D;
export const inBounds = (x, y, z) => x >= 0 && x < W && z >= 0 && z < D && y >= 0 && y < H;
export const get = (x, y, z) => (inBounds(x, y, z) ? blocks[idx(x, y, z)] : 0);
export const top = (x, z) => (x >= 0 && x < W && z >= 0 && z < D ? tops[x + z * W] : -1);

export function set(x, y, z, t, who = 0) {
  const i = idx(x, y, z);
  blocks[i] = t;
  owner[i] = t ? who : 0;
  const c = x + z * W;
  if (t && y > tops[c]) tops[c] = y;
  else if (!t && y === tops[c]) {
    let yy = y - 1;
    while (yy >= 0 && !blocks[idx(x, yy, z)]) yy--;
    tops[c] = yy;
  }
}

function hash(x, z, s) {
  let h = Math.imul(x, 374761393) ^ Math.imul(z, 668265263) ^ Math.imul(s, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const smooth = (t) => t * t * (3 - 2 * t);
function vnoise(x, z, s) {
  const xi = Math.floor(x), zi = Math.floor(z);
  const u = smooth(x - xi), v = smooth(z - zi);
  const a = hash(xi, zi, s), b = hash(xi + 1, zi, s), c = hash(xi, zi + 1, s), d = hash(xi + 1, zi + 1, s);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x, z, s) {
  let sum = 0, amp = 0.5, f = 1;
  for (let o = 0; o < 5; o++) { sum += amp * vnoise(x * f, z * f, s + o); amp *= 0.5; f *= 2; }
  return sum / 0.96875;
}

// Where the ground holds something worth digging: 1 = ore, 2 = crystal, 0 = nothing.
// Ore runs in seams near the surface of a few districts. Crystal is only under the high ground.
export function vein(x, y, z, h, seed = 7) {
  if (y > h || y < h - 9) return 0;
  if (h > 27 && vnoise(x / 6 + y * 0.31, z / 6 - y * 0.23, seed + 71) > 0.74) return 2;
  if (vnoise(x / 38, z / 38, seed + 60) > 0.62 && vnoise(x / 5 + y * 0.37, z / 5 - y * 0.29, seed + 61) > 0.72) return 1;
  return 0;
}

export function generate(seed = 7) {
  tops.fill(-1);
  const { stone, loam, scrub, ash, slag, wood, soot, rust, concrete, steel, glow_red, glow_amber, ore, crystal } = BLOCK_ID;
  for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) {
    const nx = x / W - 0.5, nz = z / D - 0.5;
    const d = Math.sqrt(nx * nx + nz * nz) * 2;
    const fall = smooth(Math.min(1, Math.max(0, (1 - d) / 0.6)));
    const n = fbm(x / 64, z / 64, seed);
    const r = 1 - Math.abs(2 * fbm(x / 36 + 50, z / 36, seed + 20) - 1);
    const h = Math.min(52, Math.floor(3 + fall * (n * 30 + r * r * 16 * n)));
    // a worn-out industrial island: soot, dead scrub, ash, rust stains, old concrete pads
    const g = vnoise(x / 17, z / 17, seed + 40), g2 = vnoise(x / 7, z / 7, seed + 41);
    let surf = g < 0.34 ? soot : g < 0.62 ? scrub : g < 0.8 ? ash : g2 > 0.55 ? rust : concrete;
    if (h <= SEA + 1) surf = ash;
    else if (h > 34) surf = g2 > 0.6 ? soot : slag;
    for (let y = 0; y <= h; y++) {
      let t = stone;
      if (y > h - 3) t = h <= SEA + 1 ? ash : loam;
      if (y === h) t = surf;
      // Ore and crystal replace cells that were already solid, so the land keeps its shape.
      if (h > SEA + 1) { const v = vein(x, y, z, h, seed); if (v) t = v === 1 ? ore : crystal; }
      set(x, y, z, t);
    }
  }
  // dead trunks and derelict pylons with a warning light on top
  for (let z = 4; z < D - 4; z++) for (let x = 4; x < W - 4; x++) {
    const h = top(x, z), r = hash(x, z, seed + 99);
    if (h <= SEA + 1 || h > 46) continue;
    if (r < 0.0022) {
      const th = 2 + Math.floor(hash(x, z, seed + 5) * 4);
      for (let y = 1; y <= th; y++) set(x, h + y, z, wood);
      if (th > 3) set(x + (hash(x, z, seed + 6) > 0.5 ? 1 : -1), h + th - 1, z, wood);
    } else if (r > 0.9993) {
      const ph = 6 + Math.floor(hash(x, z, seed + 3) * 7);
      for (let y = 1; y <= ph; y++) set(x, h + y, z, y % 4 === 0 ? rust : steel);
      set(x, h + ph + 1, z, hash(x, z, seed + 4) > 0.45 ? glow_red : glow_amber);
    }
  }
}

// Text dump of a region for agents: one char grid per non-empty layer.
export function regionText(x0, y0, z0, dx, dy, dz) {
  const used = new Set();
  const out = [];
  for (let y = y0 + dy - 1; y >= y0; y--) {
    const rows = [];
    let any = false;
    for (let z = z0; z < z0 + dz; z++) {
      let row = '';
      for (let x = x0; x < x0 + dx; x++) {
        const t = get(x, y, z);
        if (t) { any = true; used.add(t); }
        row += BLOCKS[t]?.ch ?? '?';
      }
      rows.push(row);
    }
    if (any) out.push(`y=${y}\n${rows.join('\n')}`);
  }
  const legend = ['.=air', ...[...used].sort((a, b) => a - b).map((t) => `${BLOCKS[t]?.ch ?? '?'}=${BLOCKS[t]?.name ?? 'unknown'}`)].join(' ');
  return `region x ${x0}..${x0 + dx - 1}, y ${y0}..${y0 + dy - 1}, z ${z0}..${z0 + dz - 1}\n` +
    `each layer: rows are z ascending (top row z=${z0}), columns are x ascending (left col x=${x0}). empty layers skipped.\n` +
    `legend: ${legend}\n\n` + (out.join('\n\n') || '(all air)') + '\n';
}
