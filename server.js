'use strict';
// LudEx backend. Zero dependencies, Node 18+. Run: node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const source = require('./source');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SYNC_MINUTES = Number(process.env.SYNC_MINUTES || 10);
const DB_FILE = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'db.json');
const PUBLIC = path.join(__dirname, 'public');
const AD_TTL = 24 * 3600 * 1000;
const MAX_SIDE = 4;

// ---------- storage (JSON file, atomic writes) ----------
let db = { items: [], changes: [], users: {}, sessions: {}, ads: [], nextAd: 1, players: {} };
function load() {
  try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { seed(); }
}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DB_FILE);
  }, 200);
}

// Demo items so the site works before a real data source is connected.
function seed() {
  const demo = [
    ['Crimson Crown', 'Hats', 48000, 4, 'rising', 120], ['Void Wings', 'Back', 31000, 3, 'stable', 340],
    ['Gilded Visor', 'Face', 22500, 3, 'rising', 410], ['Frost Katana', 'Gear', 15800, 2, 'falling', 900],
    ['Neon Halo', 'Hats', 9200, 4, 'stable', 1500], ['Ember Scarf', 'Neck', 6100, 2, 'stable', 2200],
    ['Pixel Shades', 'Face', 4300, 1, 'falling', 5000], ['Moss Backpack', 'Back', 2750, 2, 'rising', 6100],
    ['Plain Beanie', 'Hats', 900, 1, 'stable', 20000], ['Spark Wand', 'Gear', 12400, 3, 'rising', 760],
  ];
  const now = Date.now();
  db.items = demo.map(([name, category, value, demand, trend, supply], i) => {
    let v = value * 0.8;
    const history = [];
    for (let d = 30; d >= 0; d--) {
      v = d === 0 ? value : Math.max(50, v * (1 + (Math.random() - 0.45) * 0.05));
      history.push({ t: now - d * 86400000, v: Math.round(v) });
    }
    return { id: 'demo-' + (i + 1), name, category, price: Math.round(value / 20), value, rap: Math.round(value * 0.97), limited: true, lowest: Math.round(value * 1.05), sold: supply, demand, trend, supply, demo: true, updated: now, history };
  });
  save();
}

function upsertItem(x) {
  const now = Date.now();
  const point = x.limited ? (x.rap || x.lowest || x.price) : x.price;
  const fields = { name: x.name, category: x.category, price: x.price, rap: x.rap, limited: x.limited, lowest: x.lowest, sold: x.sold, supply: x.sold, up: x.up, down: x.down, onSale: x.onSale, creator: x.creator, thumb: x.thumb };
  let it = db.items.find(i => i.id === x.id);
  if (!it) {
    db.items.push({ id: x.id, ...fields, value: point || 0, demand: 2, trend: 'stable', updated: now, history: [{ t: now, v: point || 0 }] });
    return;
  }
  Object.assign(it, fields);
  const last = it.history[it.history.length - 1];
  if (!last || last.v !== point) {
    if (last) logChange(it, x.limited ? 'rap' : 'price', last.v, point);
    it.updated = now;
    it.history.push({ t: now, v: point });
    if (it.history.length > 500) it.history.shift();
  }
}
function logChange(it, field, from, to) {
  db.changes.unshift({ t: Date.now(), id: it.id, name: it.name, field, from, to });
  db.changes.length = Math.min(db.changes.length, 200);
}
async function sync() {
  if (!source.enabled) return;
  try {
    const items = await source.fetchItems();
    if (!items.length) return;
    db.items = db.items.filter(i => !i.demo); // drop demo data once real data arrives
    items.forEach(upsertItem);
    save();
    console.log(`[sync] ${items.length} items`);
  } catch (e) { console.error('[sync] failed:', e.message); }
}

// ---------- helpers ----------
const send = (res, code, obj, headers = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
};
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const readBody = req => new Promise((ok, no) => {
  if (!/application\/json/.test(req.headers['content-type'] || '')) return no(fail(415, 'Send JSON'));
  let d = '';
  req.on('data', c => { d += c; if (d.length > 20000) { no(fail(413, 'Body too large')); req.destroy(); } });
  req.on('end', () => { try { ok(d ? JSON.parse(d) : {}); } catch { no(fail(400, 'Invalid JSON')); } });
});
const cookie = (req, k) => (req.headers.cookie || '').split(/;\s*/).map(c => c.split('=')).find(([n]) => n === k)?.[1];
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const hits = new Map();
function limited(ip) {
  const now = Date.now(), h = (hits.get(ip) || []).filter(t => now - t < 60000);
  h.push(now); hits.set(ip, h);
  return h.length > 40;
}
function session(req) {
  const s = db.sessions[cookie(req, 'sid')];
  return s && s.exp > Date.now() ? s.user : null;
}
function startSession(res, user) {
  const sid = crypto.randomBytes(24).toString('hex');
  db.sessions[sid] = { user, exp: Date.now() + 30 * 86400000 };
  save();
  return { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` };
}
const cred = b => {
  const u = String(b.username || '').trim().toLowerCase(), p = String(b.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(u)) throw fail(400, 'Username: 3-20 letters, numbers or underscores');
  if (p.length < 8 || p.length > 100) throw fail(400, 'Password must be 8-100 characters');
  return [u, p];
};

// ---------- players ----------
async function lookupPlayer(q) {
  if (!q || q.length > 40) throw fail(400, 'Enter a username or player ID');
  let id = /^\d{1,12}$/.test(q) ? q : null;
  if (!id) {
    const hit = Object.values(db.players).find(p => p.username.toLowerCase() === q.toLowerCase());
    if (hit) id = hit.id;
  }
  try {
    if (!id) {
      if (!source.userSearch) throw fail(501, 'Username search is not set up yet. Look up by player ID, or set LUDUVO_USER_SEARCH_PATH.');
      id = await source.findUserId(q);
      if (!id) throw fail(404, 'No player found with that name');
    }
    const cached = db.players[id];
    if (cached && Date.now() - cached.fetched < 5 * 60000) return cached;
    const pl = await source.fetchPlayer(id);
    if (pl.visibility !== 'public') throw fail(403, 'This profile is private');
    db.players[id] = pl;
    const all = Object.entries(db.players).sort((a, b) => b[1].fetched - a[1].fetched);
    db.players = Object.fromEntries(all.slice(0, 500));
    save();
    return pl;
  } catch (e) {
    if (e.code) throw e;
    console.error('[player]', e.message);
    throw fail(e.status === 404 ? 404 : 502, e.status === 404 ? 'No player found' : `Could not load that profile from Luduvo${e.status ? ` (HTTP ${e.status})` : ''}`);
  }
}

// ---------- API ----------
async function api(req, res, url) {
  const m = req.method, p = url.pathname.slice(4);
  const strip = ({ history, ...rest }) => rest;
  let r;

  if (m === 'GET' && p === '/meta') return send(res, 200, { demo: db.items.some(i => i.demo), source: source.enabled });
  if (m === 'GET' && p === '/items') return send(res, 200, db.items.map(strip));
  if (m === 'GET' && (r = p.match(/^\/items\/([\w-]+)$/))) {
    const it = db.items.find(i => i.id === r[1]);
    return it ? send(res, 200, it) : send(res, 404, { error: 'Item not found' });
  }
  if (m === 'GET' && p === '/changes') return send(res, 200, db.changes.slice(0, 50));
  if (m === 'GET' && p === '/me') return send(res, 200, { user: session(req) });

  if (m === 'GET' && p === '/trades') {
    const now = Date.now();
    return send(res, 200, db.ads.filter(a => now - a.t < AD_TTL).sort((a, b) => b.t - a.t).slice(0, 100));
  }

  if (m === 'GET' && (r = p.match(/^\/players(?:\/([^/]+))?$/))) {
    if (!r[1]) return send(res, 200, Object.values(db.players).sort((a, b) => b.fetched - a.fetched).slice(0, 12));
    if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many requests, slow down' });
    return send(res, 200, await lookupPlayer(decodeURIComponent(r[1]).trim()));
  }

  // Everything below mutates state.
  if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many requests, slow down' });
  const b = await readBody(req);

  if (m === 'POST' && (p === '/auth/register' || p === '/auth/login')) {
    const [u, pw] = cred(b);
    if (p === '/auth/register') {
      if (db.users[u]) throw fail(409, 'That username is taken');
      const salt = crypto.randomBytes(16).toString('hex');
      db.users[u] = { salt, hash: hash(pw, salt), created: Date.now() };
    } else {
      const acc = db.users[u];
      const ok = acc && crypto.timingSafeEqual(Buffer.from(acc.hash), Buffer.from(hash(pw, acc.salt)));
      if (!ok) throw fail(401, 'Wrong username or password');
    }
    return send(res, 200, { user: u }, startSession(res, u));
  }
  if (m === 'POST' && p === '/auth/logout') {
    delete db.sessions[cookie(req, 'sid')]; save();
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' });
  }

  if (m === 'POST' && p === '/trades') {
    const user = session(req);
    if (!user) throw fail(401, 'Log in to post a trade ad');
    const ids = a => [...new Set(Array.isArray(a) ? a.map(String) : [])].filter(id => db.items.some(i => i.id === id));
    const offer = ids(b.offer), request = ids(b.request);
    if (!offer.length && !request.length) throw fail(400, 'Add at least one item');
    if (offer.length > MAX_SIDE || request.length > MAX_SIDE) throw fail(400, `Max ${MAX_SIDE} items per side`);
    const now = Date.now();
    if (db.ads.filter(a => a.user === user && now - a.t < AD_TTL).length >= 5) throw fail(429, 'You can have 5 active ads');
    const ad = { id: db.nextAd++, user, offer, request, note: String(b.note || '').slice(0, 140), t: now };
    db.ads.push(ad); save();
    return send(res, 201, ad);
  }
  if (m === 'DELETE' || (m === 'POST' && (r = p.match(/^\/trades\/(\d+)\/delete$/)))) {
    r = r || p.match(/^\/trades\/(\d+)$/);
    const user = session(req), ad = r && db.ads.find(a => a.id === Number(r[1]));
    if (!ad) throw fail(404, 'Ad not found');
    if (ad.user !== user) throw fail(403, 'Not your ad');
    db.ads = db.ads.filter(a => a !== ad); save();
    return send(res, 200, { ok: true });
  }

  // Admin: set community value / demand / trend. Header: x-admin-key
  if (m === 'POST' && p === '/admin/items') {
    const key = String(req.headers['x-admin-key'] || '');
    if (!ADMIN_KEY || key.length !== ADMIN_KEY.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY))) throw fail(403, 'Bad admin key');
    const it = db.items.find(i => i.id === String(b.id));
    if (!it) throw fail(404, 'Item not found');
    if (Number.isFinite(b.value) && b.value >= 0 && b.value !== it.value) { logChange(it, 'value', it.value, b.value); it.value = b.value; }
    if ([0, 1, 2, 3, 4].includes(b.demand)) it.demand = b.demand;
    if (['rising', 'stable', 'falling'].includes(b.trend)) it.trend = b.trend;
    it.updated = Date.now(); save();
    return send(res, 200, it);
  }
  throw fail(404, 'Unknown endpoint');
}

// ---------- static files ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serve(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
  fs.createReadStream(file).pipe(res);
}

load();
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else serve(req, res, url);
  } catch (e) {
    if (!res.headersSent) send(res, e.code || 500, { error: e.code ? e.message : 'Server error' });
    if (!e.code) console.error(e);
  }
}).listen(PORT, () => {
  console.log(`LudEx on http://localhost:${PORT}  (data source: ${source.enabled ? 'live' : 'demo'})`);
  sync();
  setInterval(sync, SYNC_MINUTES * 60000).unref();
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { clearTimeout(saveTimer); fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db)); process.exit(0); });
