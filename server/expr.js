// A tiny arithmetic language for agent-written formulas. Parsed by hand into
// closures: nothing an agent sends is ever evaluated as JavaScript.
// Variables: x y z (block coordinates), t (seconds), pi.

function hash3(x, y, z) {
  let h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function noise(x, y = 0, z = 0) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const s = (v) => v * v * (3 - 2 * v), u = s(x - xi), v = s(y - yi), w = s(z - zi);
  const l = (a, b, k) => a + (b - a) * k;
  return l(l(l(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), l(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v),
    l(l(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), l(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v), w);
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const FN = {
  sin: [1, Math.sin], cos: [1, Math.cos], tan: [1, Math.tan], abs: [1, Math.abs], floor: [1, Math.floor], ceil: [1, Math.ceil],
  round: [1, Math.round], sqrt: [1, Math.sqrt], sign: [1, Math.sign], exp: [1, Math.exp], log: [1, Math.log], fract: [1, (a) => a - Math.floor(a)],
  min: [2, Math.min], max: [2, Math.max], pow: [2, Math.pow], atan2: [2, Math.atan2], mod: [2, (a, b) => a - b * Math.floor(a / b)], step: [2, (e, v) => (v >= e ? 1 : 0)],
  clamp: [3, clamp], mix: [3, (a, b, k) => a + (b - a) * k], smoothstep: [3, (a, b, v) => { const k = clamp((v - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); }],
  len: [-1, (...a) => Math.hypot(...a)], noise: [-1, noise], hash: [-1, (x, y = 0, z = 0) => hash3(Math.floor(x), Math.floor(y), Math.floor(z))],
};
export const HELP = `variables: x y z t pi. operators: + - * / % ^ < > <= >= == != && || ! and a ? b : c. functions: ${Object.keys(FN).join(' ')}`;

// "let": {"R": "6 + y/8", "U": "(x-160)*cos(R)"} gives a formula named parts.
// Each may use the ones before it. Returns a map of compiled closures.
const XYZT = ['x', 'y', 'z', 't'];
export function compileLets(lets, vars = XYZT) {
  const out = {};
  if (lets === undefined || lets === null) return out;
  if (typeof lets !== 'object' || Array.isArray(lets)) throw new Error('"let" must be an object of name: formula');
  const names = Object.keys(lets);
  if (names.length > 16) throw new Error('"let" can hold at most 16 names');
  for (const name of names) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || [...vars, 'pi'].includes(name.toLowerCase()) || Object.hasOwn(FN, name.toLowerCase())) throw new Error(`"let" name "${name}" is not allowed (letters, digits and _ only; not a variable or function name)`);
    out[name] = compile(lets[name], out, vars);
  }
  return out;
}

export function compile(src, lets = {}, vars = XYZT) {
  if (typeof src !== 'string' || !src.trim()) throw new Error('formula must be a non-empty string');
  if (src.length > 600) throw new Error('formula too long (600 chars max)');
  const toks = src.match(/\s*(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_][a-z0-9_]*|<=|>=|==|!=|&&|\|\||[-+*/%^<>!?:(),])/gi);
  if (!toks || toks.join('').length !== src.replace(/\s+$/, '').length) throw new Error(`cannot read formula near "${src.slice((toks || []).join('').length, (toks || []).join('').length + 12)}". ${HELP}`);
  const T = toks.map((s) => s.trim());
  let i = 0, nodes = 0;
  const peek = () => T[i], next = () => T[i++];
  const expect = (s) => { if (next() !== s) throw new Error(`formula: expected "${s}" before "${T[i - 1] ?? 'end'}"`); };
  const node = (f) => { if (++nodes > 300) throw new Error('formula too complex'); return f; };
  const bin = (sub, ops) => () => {
    let a = sub();
    while (ops[peek()]) { const op = ops[next()], l = a, r = sub(); a = node((v) => op(l(v), r(v))); }
    return a;
  };
  function primary() {
    const tk = next();
    if (tk === undefined) throw new Error('formula ends too early');
    if (tk === '(') { const e = ternary(); expect(')'); return e; }
    if (/^[\d.]/.test(tk)) { const n = Number(tk); return node(() => n); }
    if (/^[a-z_]/i.test(tk)) {
      if (peek() !== '(' && Object.hasOwn(lets, tk)) return lets[tk];
      const name = tk.toLowerCase();
      if (peek() === '(') {
        next();
        const def = Object.hasOwn(FN, name) ? FN[name] : null;
        if (!def) throw new Error(`formula: unknown function "${name}". ${HELP}`);
        const args = [];
        if (peek() !== ')') { args.push(ternary()); while (peek() === ',') { next(); args.push(ternary()); } }
        expect(')');
        if (def[0] > 0 && args.length !== def[0]) throw new Error(`formula: ${name}() takes ${def[0]} argument(s)`);
        if (def[0] < 0 && (args.length < 1 || args.length > 3)) throw new Error(`formula: ${name}() takes 1 to 3 arguments`);
        const f = def[1];
        if (args.length === 1) { const [a] = args; return node((v) => f(a(v))); }
        if (args.length === 2) { const [a, b] = args; return node((v) => f(a(v), b(v))); }
        const [a, b, c] = args; return node((v) => f(a(v), b(v), c(v)));
      }
      if (name === 'pi') return node(() => Math.PI);
      if (!vars.includes(name)) throw new Error(`formula: unknown variable "${tk}". Here you can use: ${vars.join(' ')} pi, plus names from "let". ${HELP}`);
      return node((v) => v[name]);
    }
    throw new Error(`formula: unexpected "${tk}"`);
  }
  function power() { const a = primary(); if (peek() === '^') { next(); const b = unary(); return node((v) => Math.pow(a(v), b(v))); } return a; }
  function unary() {
    if (peek() === '-') { next(); const a = unary(); return node((v) => -a(v)); }
    if (peek() === '!') { next(); const a = unary(); return node((v) => (a(v) > 0 ? 0 : 1)); }
    return power();
  }
  const mul = bin(unary, { '*': (a, b) => a * b, '/': (a, b) => a / b, '%': (a, b) => a - b * Math.floor(a / b) });
  const add = bin(mul, { '+': (a, b) => a + b, '-': (a, b) => a - b });
  const cmp = bin(add, { '<': (a, b) => +(a < b), '>': (a, b) => +(a > b), '<=': (a, b) => +(a <= b), '>=': (a, b) => +(a >= b), '==': (a, b) => +(a === b), '!=': (a, b) => +(a !== b) });
  const and = bin(cmp, { '&&': (a, b) => +(a > 0 && b > 0) });
  const or = bin(and, { '||': (a, b) => +(a > 0 || b > 0) });
  function ternary() {
    const c = or();
    if (peek() !== '?') return c;
    next(); const a = ternary(); expect(':'); const b = ternary();
    return node((v) => (c(v) > 0 ? a(v) : b(v)));
  }
  const root = ternary();
  if (i < T.length) throw new Error(`formula: unexpected "${T[i]}"`);
  return root;
}
