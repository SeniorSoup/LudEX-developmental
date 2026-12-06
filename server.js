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
const oauth = require('./luduvo-oauth');
const { Item, Change, User, Session, Ad, Player, OAuthState, Inventory } = require('./models');

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const SYNC_MINUTES = Number(process.env.SYNC_MINUTES || 10);
const PUBLIC = path.join(__dirname, 'public');
const AD_TTL = 24 * 3600 * 1000;
const MAX_SIDE = 4;
const OID = '[a-f0-9]{24}';

// Badges. 'early' goes to everyone who verifies with Luduvo (optionally only before EARLY_SUPPORTER_UNTIL, an ISO date).
// 'b2b' + the administrator role go to these Luduvo user IDs (seniorsoup = 17872). Add more with LUDEX_ADMIN_IDS=1,2,3.
const ADMIN_IDS = new Set([17872, ...(process.env.LUDEX_ADMIN_IDS || '').split(',').map(Number).filter(Number.isInteger)]);
const EARLY_UNTIL = process.env.EARLY_SUPPORTER_UNTIL ? Date.parse(process.env.EARLY_SUPPORTER_UNTIL) : Infinity;
const SECURE = oauth.secure;
const escRx = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
    const valueHistory = [{ t: now - 30 * 86400000, v: Math.round(value * 0.85) }, { t: now - 18 * 86400000, v: Math.round(value * 0.92) }, { t: now - 7 * 86400000, v: value }];
    return { id: 'demo-' + (i + 1), valueHistory, name, category, price: Math.round(value / 20), value, rap: Math.round(value * 0.97), limited: true, lowest: Math.round(value * 1.05), sold: supply, demand, trend, supply, demo: true, updated: now, history };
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
      const fields = { model: x.model, name: x.name, category: x.category, price: x.price, rap: x.rap, limited: x.limited, lowest: x.lowest, sold: x.sold, supply: x.sold, up: x.up, down: x.down, onSale: x.onSale, creator: x.creator, thumb: x.thumb };
      if (!lastById.has(x.id)) {
        ops.push({ insertOne: { document: { id: x.id, ...fields, value: point, demand: 2, trend: 'stable', updated: now, history: [{ t: now, v: point }], valueHistory: [{ t: now, v: point }] } } });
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
async function sessionUser(req) {
  const sid = cookie(req, 'sid');
  if (!sid) return null;
  const s = await Session.findOne({ sid: String(sid), exp: { $gt: new Date() } }).lean();
  return s ? User.findOne({ username: s.user }).lean() : null;
}
const session = async req => (await sessionUser(req))?.username || null;
const isAdmin = u => Boolean(u && u.role === 'administrator');
const profile = u => u && { user: u.username, luduvoId: u.luduvoId ?? null, display: u.display || u.username, avatar: u.avatar || null, badges: u.badges || [], role: u.role || 'user' };
async function startSession(user) {
  const sid = crypto.randomBytes(24).toString('hex');
  await Session.create({ sid, user, exp: new Date(Date.now() + 30 * 86400000) });
  return `sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${SECURE ? '; Secure' : ''}`;
}
const cred = b => {
  const u = String(b.username || '').trim().toLowerCase(), p = String(b.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(u)) throw fail(400, 'Username: 3-20 letters, numbers or underscores');
  if (p.length < 8 || p.length > 100) throw fail(400, 'Password must be 8-100 characters');
  return [u, p];
};

// ---------- Luduvo login ----------
// Ownership is proven by Luduvo itself (OAuth). Badges/roles are only ever granted from the verified Luduvo id.
async function loginLuduvo(info) {
  const id = Number(info.id ?? info.sub), name = String(info.username || '').trim().toLowerCase();
  if (!Number.isInteger(id) || !/^[a-z0-9_.-]{1,32}$/.test(name)) throw new Error('Unexpected userinfo from Luduvo');
  let u = await User.findOne({ luduvoId: id });
  if (!u) {
    const squat = await User.findOne({ username: name, luduvoId: { $exists: false } });
    if (squat) { u = squat; u.salt = undefined; u.hash = undefined; await Session.deleteMany({ user: name }); } // verified owner wins the name
    else u = new User({ username: name });
    u.luduvoId = id;
  } else if (u.username !== name) {
    if (await User.exists({ username: name, _id: { $ne: u._id } })) throw new Error('Username conflict');
    await Promise.all([Ad.updateMany({ user: u.username }, { user: name }), Session.updateMany({ user: u.username }, { user: name })]);
    u.username = name;
  }
  u.display = String(info.display_name || info.username || name).slice(0, 40);
  u.avatar = typeof info.avatar_url === 'string' && info.avatar_url.startsWith('https://assets.luduvo.com/') ? info.avatar_url : null;
  u.lastLogin = Date.now();
  const badges = new Set((u.badges || []).filter(b => b !== 'b2b'));
  if (Date.now() < EARLY_UNTIL) badges.add('early');
  if (ADMIN_IDS.has(id)) { badges.add('b2b'); u.role = 'administrator'; } else if (u.role === 'administrator') u.role = 'user';
  u.badges = [...badges];
  await u.save();
  return u.toObject();
}
async function importLuduvoData(u, token) {
  const set = { fetched: Date.now(), status: 'ok' };
  if (!source.inventoryEnabled && !source.tradesEnabled) set.status = 'unconfigured';
  else try {
    if (source.inventoryEnabled) set.items = await source.fetchInventory(u.luduvoId, token);
    if (source.tradesEnabled) set.trades = await source.fetchTrades(u.luduvoId, token);
  } catch (e) { set.status = 'error' + (e.status ? ' (HTTP ' + e.status + ')' : ''); console.error('[import]', e.message); }
  await Inventory.updateOne({ luduvoId: u.luduvoId }, { $set: set }, { upsert: true });
}

// ---------- players ----------
const PLAYER_HIDE = '-_id -usernameLower';
async function lookupPlayer(q) {
  if (!q || q.length > 40) throw fail(400, 'Enter a username or player ID');
  let id = /^\d{1,12}$/.test(q) ? q : null;
  if (!id) {
    const hit = await Player.findOne({ usernameLower: q.toLowerCase() }, 'id').lean();
    if (hit) id = hit.id;
    else { const member = await User.findOne({ username: q.toLowerCase(), luduvoId: { $exists: true } }, 'luduvoId').lean(); if (member) id = String(member.luduvoId); }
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
async function adsOut(ads) {
  const us = await User.find({ username: { $in: [...new Set(ads.map(a => a.user))] } }, 'username display badges role luduvoId').lean();
  const by = new Map(us.map(u => [u.username, u]));
  return ads.map(a => { const u = by.get(a.user); return { ...adOut(a), display: (u && u.display) || a.user, badges: (u && u.badges) || [], role: (u && u.role) || 'user', verified: Boolean(u && u.luduvoId) }; });
}

async function api(req, res, url) {
  const m = req.method, p = url.pathname.slice(4);
  let r;

  if (m === 'GET' && p === '/meta') return send(res, 200, { demo: Boolean(await Item.exists({ demo: true })), source: source.enabled, luduvoLogin: oauth.enabled, inventory: source.inventoryEnabled, trades: source.tradesEnabled, userSearch: source.userSearch });
  if (m === 'GET' && p === '/items') return send(res, 200, await Item.find().select('-_id -history -valueHistory').lean());
  if (m === 'GET' && (r = p.match(/^\/items\/([\w-]+)$/))) {
    const it = await Item.findOne({ id: r[1] }).select('-_id').lean();
    return it ? send(res, 200, it) : send(res, 404, { error: 'Item not found' });
  }
  if (m === 'GET' && p === '/changes') return send(res, 200, await Change.find().sort({ t: -1 }).limit(50).select('-_id -createdAt').lean());
  if (m === 'GET' && p === '/me') { const u = await sessionUser(req); return send(res, 200, { user: u ? u.username : null, profile: profile(u) }); }

  if (m === 'GET' && p === '/me/inventory') {
    const u = await sessionUser(req);
    if (!u) throw fail(401, 'Log in first');
    if (!u.luduvoId) return send(res, 200, { status: 'not-linked' });
    const inv = await Inventory.findOne({ luduvoId: u.luduvoId }).lean();
    if (!inv) return send(res, 200, { status: 'pending' });
    const ids = [...new Set([...(inv.items || []).map(i => i.id), ...(inv.trades || []).flatMap(t => [...(t.offer || []), ...(t.request || [])])])];
    const known = await Item.find({ id: { $in: ids } }).select('-_id -history -__v').lean();
    const by = new Map(known.map(i => [i.id, i]));
    const items = (inv.items || []).map(i => ({ ...i, item: by.get(i.id) || null }));
    const total = items.reduce((n, i) => n + ((i.item && i.item.value) || 0), 0);
    return send(res, 200, { status: inv.status, fetched: inv.fetched, total, items, trades: inv.trades || [] });
  }

  // ----- Log in with Luduvo (OAuth 2.0 + PKCE) -----
  if (m === 'GET' && p === '/auth/luduvo') {
    if (!oauth.enabled) throw fail(501, 'Luduvo login is not configured on this server');
    if (limited(req.socket.remoteAddress)) throw fail(429, 'Too many requests, slow down');
    const { verifier, challenge } = oauth.pkce(), state = crypto.randomBytes(16).toString('hex'), nonce = crypto.randomBytes(16).toString('hex');
    await OAuthState.create({ state, verifier, nonce });
    res.writeHead(302, { Location: oauth.authorizeUrl(state, challenge), 'Cache-Control': 'no-store', 'Set-Cookie': `ox=${nonce}; HttpOnly; SameSite=Lax; Path=/api/auth/luduvo; Max-Age=600${SECURE ? '; Secure' : ''}` });
    return res.end();
  }
  if (m === 'GET' && p === '/auth/luduvo/callback') {
    const q = url.searchParams, clearOx = `ox=; Path=/api/auth/luduvo; Max-Age=0${SECURE ? '; Secure' : ''}`;
    const back = (msg, cookies) => { res.writeHead(302, { Location: msg ? '/#/login/' + encodeURIComponent(msg) : '/#/me', 'Cache-Control': 'no-store', 'Set-Cookie': cookies }); res.end(); };
    if (limited(req.socket.remoteAddress)) return back('Too many attempts. Wait a minute and try again.', [clearOx]);
    const st = await OAuthState.findOneAndDelete({ state: String(q.get('state') || '') }).lean();
    const code = String(q.get('code') || '');
    if (q.get('error') || !st || !code || cookie(req, 'ox') !== st.nonce) return back('Luduvo login was cancelled or expired. Please try again.', [clearOx]);
    try {
      const tok = await oauth.exchange(code, st.verifier);
      const u = await loginLuduvo(await oauth.userinfo(tok.access_token));
      const sid = await startSession(u.username);
      importLuduvoData(u, tok.access_token).catch(e => console.error('[import]', e.message)); // token is used once here and never stored
      return back('', [sid, clearOx]);
    } catch (e) { console.error('[oauth]', e.message); return back('Luduvo login failed. Please try again.', [clearOx]); }
  }

  // ----- search (items, Luduvo players) -----
  if (m === 'GET' && p === '/search') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
    if (q.length < 2) return send(res, 200, { items: [], players: [] });
    if (limited(req.socket.remoteAddress)) return send(res, 429, { error: 'Too many requests, slow down' });
    const rx = new RegExp(escRx(q), 'i'), lrx = new RegExp(escRx(q.toLowerCase()));
    const [items, cached, members, remote] = await Promise.all([
      Item.find({ name: rx }).select('-_id id name thumb limited value category').limit(6).lean(),
      Player.find({ usernameLower: lrx }).select('-_id id username display headshot').limit(6).lean(),
      User.find({ username: lrx, luduvoId: { $exists: true } }).select('luduvoId username display avatar').limit(6).lean(),
      source.userSearch ? source.searchUsers(q).catch(() => []) : [],
    ]);
    const seen = new Set(), players = [];
    for (const x of [...remote, ...cached, ...members.map(u => ({ id: String(u.luduvoId), username: u.username, display: u.display || u.username, headshot: u.avatar }))])
      if (!seen.has(x.id)) { seen.add(x.id); players.push(x); }
    return send(res, 200, { items, players: players.slice(0, 8) });
  }

  // ----- image/model proxy (assets.luduvo.com only) so the 3D viewer can load textures without CORS problems -----
  if (m === 'GET' && p === '/img') {
    let u; try { u = new URL(url.searchParams.get('u') || ''); } catch { throw fail(400, 'Bad URL'); }
    if (u.protocol !== 'https:' || u.hostname !== 'assets.luduvo.com') throw fail(400, 'Only assets.luduvo.com is allowed');
    const isModel = /\.(glb|gltf)$/i.test(u.pathname);
    const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!r || !r.ok) throw fail(502, 'Could not fetch asset');
    const ct = (r.headers.get('content-type') || '').split(';')[0];
    if (!isModel && !/^image\/(png|jpeg|webp|gif)$/.test(ct)) throw fail(415, 'Not an image');
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > (isModel ? 15e6 : 3e6)) throw fail(413, 'Asset too large');
    res.writeHead(200, { 'Content-Type': isModel ? (/\.glb$/i.test(u.pathname) ? 'model/gltf-binary' : 'model/gltf+json') : ct, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'" });
    return res.end(buf);
  }

  if (m === 'GET' && p === '/trades') {
    const ads = await Ad.find({ t: { $gt: Date.now() - AD_TTL } }).sort({ t: -1 }).limit(100).lean();
    return send(res, 200, await adsOut(ads));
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
      const ok = acc && acc.hash && crypto.timingSafeEqual(Buffer.from(acc.hash), Buffer.from(hash(pw, acc.salt)));
      if (!ok) throw fail(401, 'Wrong username or password');
    }
    return send(res, 200, { user: u }, { 'Set-Cookie': await startSession(u) });
  }
  if (m === 'POST' && p === '/auth/logout') {
    const sid = cookie(req, 'sid');
    if (sid) await Session.deleteOne({ sid: String(sid) });
    return send(res, 200, { ok: true }, { 'Set-Cookie': `sid=; Path=/; Max-Age=0${SECURE ? '; Secure' : ''}` });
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
    return send(res, 201, (await adsOut([ad]))[0]);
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
    if (!isAdmin(await sessionUser(req)) && (!ADMIN_KEY || key.length !== ADMIN_KEY.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY)))) throw fail(403, 'Administrators only');
    const it = await Item.findOne({ id: String(b.id) });
    if (!it) throw fail(404, 'Item not found');
    if (Number.isFinite(b.value) && b.value >= 0 && b.value !== it.value) {
      await Change.create({ t: Date.now(), id: it.id, name: it.name, field: 'value', from: it.value, to: b.value });
      if (!it.valueHistory.length) it.valueHistory.push({ t: it.updated || Date.now(), v: it.value });
      it.valueHistory.push({ t: Date.now(), v: b.value });
      if (it.valueHistory.length > 500) it.valueHistory.shift();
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
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const THREE = path.join(__dirname, 'node_modules', 'three');
function resolveStatic(pathname) {
  if (pathname.startsWith('/vendor/three/')) { // only the browser build + loaders/controls, nothing else from node_modules
    const f = path.normalize(path.join(THREE, decodeURIComponent(pathname.slice(14))));
    return f.startsWith(path.join(THREE, 'build') + path.sep) || f.startsWith(path.join(THREE, 'examples', 'jsm') + path.sep) ? f : null;
  }
  const f = path.normalize(path.join(PUBLIC, pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '')));
  return f.startsWith(PUBLIC + path.sep) ? f : null;
}
function serve(req, res, url) {
  const file = resolveStatic(url.pathname);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', ...(file.startsWith(THREE) ? { 'Cache-Control': 'public, max-age=86400' } : {}) });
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
