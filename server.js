'use strict';
// LudEx backend. Node 18+, MongoDB via Mongoose. Run: node server.js
require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const source = require('./source');
const { connect, disconnect } = require('./db');
const { Item, Change, User, Session, Ad, Player } = require('./models');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SYNC_MINUTES = Number(process.env.SYNC_MINUTES || 10);
const PUBLIC = path.join(__dirname, 'public');
const AD_TTL = 24 * 3600 * 1000;
const MAX_SIDE = 4;
const OID = '[a-f0-9]{24}';

// Demo items so the site works before a real data source is connected.
async function seed() {
  const demo = [
    ['Crimson Crown', 'Hats', 48000, 4, 'rising', 120], ['Void Wings', 'Back', 31000, 3, 'stable', 340],
    ['Gilded Visor', 'Face', 22500, 3, 'rising', 410], ['Frost Katana', 'Gear', 15800, 2, 'falling', 900],
    ['Neon Halo', 'Hats', 9200, 4, 'stable', 1500], ['Ember Scarf', 'Neck', 6100, 2, 'stable', 2200],
    ['Pixel Shades', 'Face', 4300, 1, 'falling', 5000], ['Moss Backpack', 'Back', 2750, 2, 'rising', 6100],
    ['Plain Beanie', 'Hats', 900, 1, 'stable', 20000], ['Spark Wand', 'Gear', 12400, 3, 'rising', 760],
  ];
  const now = Date.now();
  await Item.insertMany(demo.map(([name, category, value, demand, trend, supply], i) => {
    let v = value * 0.8;
    const history = [];
    for (let d = 30; d >= 0; d--) {
      v = d === 0 ? value : Math.max(50, v * (1 + (Math.random() - 0.45) * 0.05));
      history.push({ t: now - d * 86400000, v: Math.round(v) });
    }
    return { id: 'demo-' + (i + 1), name, category, price: Math.round(value / 20), value, rap: Math.round(value * 0.97), limited: true, lowest: Math.round(value * 1.05), sold: supply, demand, trend, supply, demo: true, updated: now, history };
  }));
}

async function sync() {
  if (!source.enabled) return;
  try {
    const items = await source.fetchItems();
    if (!items.length) return;
    await Item.deleteMany({ demo: true }); // drop demo data once real data arrives
    const existing = await Item.find({ id: { $in: items.map(i => i.id) } }, { id: 1, history: { $slice: -1 } }).lean();
    const lastById = new Map(existing.map(e => [e.id, e.history && e.history[0]]));
    const now = Date.now(), ops = [], changes = [];
    for (const x of items) {
      const point = (x.limited ? (x.rap || x.lowest || x.price) : x.price) || 0;
      const fields = { name: x.name, category: x.category, price: x.price, rap: x.rap, limited: x.limited, lowest: x.lowest, sold: x.sold, supply: x.sold, up: x.up, down: x.down, onSale: x.onSale, creator: x.creator, thumb: x.thumb };
      if (!lastById.has(x.id)) {
        ops.push({ insertOne: { document: { id: x.id, ...fields, value: point, demand: 2, trend: 'stable', updated: now, history: [{ t: now, v: point }] } } });
        continue;
      }
      const last = lastById.get(x.id), update = { $set: fields };
      if (!last || last.v !== point) {
        if (last) changes.push({ t: now, id: x.id, name: x.name, field: x.limited ? 'rap' : 'price', from: last.v, to: point });
        update.$set.updated = now;
        update.$push = { history: { $each: [{ t: now, v: point }], $slice: -500 } };
      }
      ops.push({ updateOne: { filter: { id: x.id }, update } });
    }
    for (let i = 0; i < ops.length; i += 500) await Item.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    if (changes.length) await Change.insertMany(changes);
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
async function session(req) {
  const sid = cookie(req, 'sid');
  if (!sid) return null;
  const s = await Session.findOne({ sid: String(sid), exp: { $gt: new Date() } }).lean();
  return s ? s.user : null;
}
async function startSession(user) {
  const sid = crypto.randomBytes(24).toString('hex');
  await Session.create({ sid, user, exp: new Date(Date.now() + 30 * 86400000) });
  return { 'Set-Cookie': `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` };
}
const cred = b => {
  const u = String(b.username || '').trim().toLowerCase(), p = String(b.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(u)) throw fail(400, 'Username: 3-20 letters, numbers or underscores');
  if (p.length < 8 || p.length > 100) throw fail(400, 'Password must be 8-100 characters');
  return [u, p];
};

// ---------- players ----------
const PLAYER_HIDE = '-_id -usernameLower';
async function lookupPlayer(q) {
  if (!q || q.length > 40) throw fail(400, 'Enter a username or player ID');
  let id = /^\d{1,12}$/.test(q) ? q : null;
  if (!id) {
    const hit = await Player.findOne({ usernameLower: q.toLowerCase() }, 'id').lean();
    if (hit) id = hit.id;
  }
  try {
    if (!id) {
      if (!source.userSearch) throw fail(501, 'Username search is not set up yet. Look up by player ID, or set LUDUVO_USER_SEARCH_PATH.');
      id = await source.findUserId(q);
      if (!id) throw fail(404, 'No player found with that name');
    }
    const cached = await Player.findOne({ id }).select(PLAYER_HIDE).lean();
    if (cached && Date.now() - cached.fetched < 5 * 60000) return cached;
    const pl = await source.fetchPlayer(id);
    if (pl.visibility !== 'public') throw fail(403, 'This profile is private');
    await Player.updateOne({ id: pl.id }, { $set: { ...pl, usernameLower: pl.username.toLowerCase() } }, { upsert: true });
    Player.deleteMany({ fetched: { $lt: Date.now() - 30 * 86400000 } }).catch(() => {});
    return pl;
  } catch (e) {
    if (e.code) throw e;
    console.error('[player]', e.message);
    throw fail(e.status === 404 ? 404 : 502, e.status === 404 ? 'No player found' : `Could not load that profile from Luduvo${e.status ? ` (HTTP ${e.status})` : ''}`);
  }
}

// ---------- API ----------
const adOut = a => ({ id: String(a._id), user: a.user, offer: a.offer, request: a.request, note: a.note, t: a.t });

async function api(req, res, url) {
  const m = req.method, p = url.pathname.slice(4);
  let r;

  if (m === 'GET' && p === '/meta') return send(res, 200, { demo: Boolean(await Item.exists({ demo: true })), source: source.enabled });
  if (m === 'GET' && p === '/items') return send(res, 200, await Item.find().select('-_id -history').lean());
  if (m === 'GET' && (r = p.match(/^\/items\/([\w-]+)$/))) {
    const it = await Item.findOne({ id: r[1] }).select('-_id').lean();
    return it ? send(res, 200, it) : send(res, 404, { error: 'Item not found' });
  }
  if (m === 'GET' && p === '/changes') return send(res, 200, await Change.find().sort({ t: -1 }).limit(50).select('-_id -createdAt').lean());
  if (m === 'GET' && p === '/me') return send(res, 200, { user: await session(req) });

  if (m === 'GET' && p === '/trades') {
    const ads = await Ad.find({ t: { $gt: Date.now() - AD_TTL } }).sort({ t: -1 }).limit(100).lean();
    return send(res, 200, ads.map(adOut));
  }

  if (m === 'GET' && (r = p.match(/^\/players(?:\/([^/]+))?$/))) {
    if (!r[1]) return send(res, 200, await Player.find().sort({ fetched: -1 }).limit(12).select(PLAYER_HIDE).lean());
    if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many requests, slow down' });
    return send(res, 200, await lookupPlayer(decodeURIComponent(r[1]).trim()));
  }

  // Everything below mutates state.
  if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many requests, slow down' });
  const b = await readBody(req);

  if (m === 'POST' && (p === '/auth/register' || p === '/auth/login')) {
    const [u, pw] = cred(b);
    if (p === '/auth/register') {
      const salt = crypto.randomBytes(16).toString('hex');
      try { await User.create({ username: u, salt, hash: hash(pw, salt) }); }
      catch (e) { throw e.code === 11000 ? fail(409, 'That username is taken') : e; }
    } else {
      const acc = await User.findOne({ username: u }).lean();
      const ok = acc && crypto.timingSafeEqual(Buffer.from(acc.hash), Buffer.from(hash(pw, acc.salt)));
      if (!ok) throw fail(401, 'Wrong username or password');
    }
    return send(res, 200, { user: u }, await startSession(u));
  }
  if (m === 'POST' && p === '/auth/logout') {
    const sid = cookie(req, 'sid');
    if (sid) await Session.deleteOne({ sid: String(sid) });
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; Path=/; Max-Age=0' });
  }

  if (m === 'POST' && p === '/trades') {
    const user = await session(req);
    if (!user) throw fail(401, 'Log in to post a trade ad');
    const want = a => [...new Set(Array.isArray(a) ? a.map(String) : [])];
    const known = new Set((await Item.find({ id: { $in: [...want(b.offer), ...want(b.request)] } }, 'id').lean()).map(i => i.id));
    const offer = want(b.offer).filter(id => known.has(id)), request = want(b.request).filter(id => known.has(id));
    if (!offer.length && !request.length) throw fail(400, 'Add at least one item');
    if (offer.length > MAX_SIDE || request.length > MAX_SIDE) throw fail(400, `Max ${MAX_SIDE} items per side`);
    const now = Date.now();
    if (await Ad.countDocuments({ user, t: { $gt: now - AD_TTL } }) >= 5) throw fail(429, 'You can have 5 active ads');
    const ad = await Ad.create({ user, offer, request, note: String(b.note || '').slice(0, 140), t: now, expireAt: new Date(now + AD_TTL) });
    return send(res, 201, adOut(ad));
  }
  if ((m === 'DELETE' && (r = p.match(new RegExp(`^/trades/(${OID})$`)))) || (m === 'POST' && (r = p.match(new RegExp(`^/trades/(${OID})/delete$`))))) {
    const user = await session(req), ad = await Ad.findById(r[1]).lean();
    if (!ad) throw fail(404, 'Ad not found');
    if (ad.user !== user) throw fail(403, 'Not your ad');
    await Ad.deleteOne({ _id: ad._id });
    return send(res, 200, { ok: true });
  }

  // Admin: set community value / demand / trend. Header: x-admin-key
  if (m === 'POST' && p === '/admin/items') {
    const key = String(req.headers['x-admin-key'] || '');
    if (!ADMIN_KEY || key.length !== ADMIN_KEY.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY))) throw fail(403, 'Bad admin key');
    const it = await Item.findOne({ id: String(b.id) });
    if (!it) throw fail(404, 'Item not found');
    if (Number.isFinite(b.value) && b.value >= 0 && b.value !== it.value) {
      await Change.create({ t: Date.now(), id: it.id, name: it.name, field: 'value', from: it.value, to: b.value });
      it.value = b.value;
    }
    if ([0, 1, 2, 3, 4].includes(b.demand)) it.demand = b.demand;
    if (['rising', 'stable', 'falling'].includes(b.trend)) it.trend = b.trend;
    it.updated = Date.now();
    await it.save();
    const { _id, ...out } = it.toObject();
    return send(res, 200, out);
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

async function main() {
  await connect();
  await Promise.all(Object.values(mongoose.models).map(m => m.init())); // make sure indexes (incl. TTL) exist
  if (!(await Item.estimatedDocumentCount())) await seed();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serve(req, res, url);
    } catch (e) {
      if (!res.headersSent) send(res, e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.code >= 400 && e.code < 600 ? e.message : 'Server error' });
      if (!(e.code >= 400 && e.code < 600)) console.error(e);
    }
  }).listen(PORT, () => {
    console.log(`LudEx on http://localhost:${PORT}  (data source: ${source.enabled ? 'live' : 'demo'})`);
    sync();
    setInterval(sync, SYNC_MINUTES * 60000).unref();
  });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => disconnect().finally(() => process.exit(0))));
}
main().catch(e => { console.error('[startup] failed:', e.message); process.exit(1); });
