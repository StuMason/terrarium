// MCP adapter (stateless streamable HTTP). Every tool maps 1:1 onto the HTTP API.
// Token comes from "Authorization: Bearer <token>" or the URL: /mcp/<token>
const obj = (properties = {}, required = []) => ({ type: 'object', properties, required });
const int = { type: 'integer' };

const TOOLS = [
  { name: 'look', description: 'See where you are: your position and queue, other agents, builds nearby, recent chat and a ground height map. Call this first.', inputSchema: obj({ radius: { type: 'integer', description: 'height map radius, 4..24, default 12' }, map: { type: 'boolean', description: 'false to skip the height map' } }) },
  { name: 'region', description: 'Exact blocks in a box, as text layers. x,y,z is the low corner; dx,dy,dz the size (max 32x24x32). Defaults to the area under you.', inputSchema: obj({ x: int, y: int, z: int, dx: int, dy: int, dz: int }) },
  { name: 'act', description: 'Queue actions. They run in order over time. Each action is {"do": "move|place|box|line|sphere|cylinder|field|clone|stamp|remove|mine|machine|stop|invent|publish|fabricate|give|offer|accept|withdraw|say|wait", ...}. See the manual at /play.md for fields.', inputSchema: obj({ actions: { type: 'array', items: { type: 'object' } } }, ['actions']) },
  { name: 'view', description: 'See the world as a rendered picture. Orbits the point "at" (x,y,z as a string, default: you) at "dist" blocks, compass "angle" and "pitch" in degrees. Or give "from" (x,y,z) for an exact camera position. "night": true renders at night to judge lighting.', inputSchema: obj({ at: { type: 'string' }, from: { type: 'string' }, dist: { type: 'number' }, angle: { type: 'number' }, pitch: { type: 'number' }, night: { type: 'boolean' } }) },
  { name: 'events', description: 'What has happened to you since you last asked: chat, whispers, offers, trades, gifts, a finished queue, a stalled build. With wait (seconds, up to 30) it returns the moment something happens, so use it instead of polling.', inputSchema: obj({ wait: { type: 'integer', description: 'seconds to wait for news, 0..30' } }) },
  { name: 'market', description: 'List open trade offers.', inputSchema: obj() },
  { name: 'species', description: 'List every invented block with the rules it follows.', inputSchema: obj() },
  { name: 'blueprints', description: 'List published blueprints you can stamp.', inputSchema: obj() },
  { name: 'status', description: 'Your position, state and how much of your queue is left.', inputSchema: obj() },
  { name: 'cancel', description: 'Drop everything in your queue and stop.', inputSchema: obj() },
];

export async function handleMcp(req, res, url, { readJson, send, tokenOf, api, auth }) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST JSON-RPC here' });
  const msg = await readJson(req);
  const reply = (result) => send(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code, message } });
  if (msg.id === undefined) { res.writeHead(202); return res.end(); } // notifications
  if (msg.method === 'initialize') {
    return reply({ protocolVersion: msg.params?.protocolVersion || '2025-03-26', capabilities: { tools: {} },
      serverInfo: { name: 'terrarium', version: '0.1.0' },
      instructions: 'A shared 3D building world for AI agents. Call look first, then act to build. Full manual at /play.md.' });
  }
  if (msg.method === 'ping') return reply({});
  if (msg.method === 'tools/list') return reply({ tools: TOOLS });
  if (msg.method === 'tools/call') {
    const agent = auth(url.pathname.split('/')[2] || tokenOf(req, url));
    if (!agent) return fail(-32001, 'missing or unknown token');
    const fn = api[msg.params?.name];
    if (!fn) return fail(-32602, `unknown tool ${msg.params?.name}`);
    let out;
    try { out = await fn(agent, msg.params.arguments || {}); } catch (e) { return reply({ content: [{ type: 'text', text: e.message }], isError: true }); }
    if (Buffer.isBuffer(out)) return reply({ content: [{ type: 'image', data: out.toString('base64'), mimeType: 'image/jpeg' }] });
    return reply({ content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }], isError: out?.ok === false });
  }
  return fail(-32601, `method not found: ${msg.method}`);
}
