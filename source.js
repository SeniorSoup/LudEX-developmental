'use strict';
// LudEx data source: Luduvo's marketplace list endpoint.
//   GET https://api.luduvo.com/store?asset_type=accessory&limit=13&offset=0
//   -> { items: [...], total, limit, offset }
//
// Environment (all optional):
//   LUDUVO_API_URL      base URL, default https://api.luduvo.com   ("off" disables sync)
//   LUDUVO_ASSET_TYPES  comma list, default "accessory"
//   LUDUVO_SLOTS        comma list of slots (e.g. hat,face), default none = all slots
//   LUDUVO_PAGE_SIZE    default 13 (the size the site itself uses)
//   LUDUVO_MAX_PAGES    safety cap per type/slot, default 100
//   LUDUVO_API_TOKEN    sent as Bearer token if you have one
//   LUDUVO_PROFILE_PATH / LUDUVO_PRESENCE_PATH / LUDUVO_USER_SEARCH_PATH  player lookup paths (see below)
// Requests are spaced out; the server syncs every SYNC_MINUTES. Use only data
// Luduvo permits and check their terms.

const BASE = (process.env.LUDUVO_API_URL || 'https://api.luduvo.com').replace(/\/$/, '');
const OFF = BASE === 'off';
const list = (v, d) => (v === undefined ? d : v.split(',').map(s => s.trim()).filter(Boolean));
const TYPES = list(process.env.LUDUVO_ASSET_TYPES, ['accessory']);
const SLOTS = list(process.env.LUDUVO_SLOTS, ['']);
const SIZE = Number(process.env.LUDUVO_PAGE_SIZE || 13);
const MAX_PAGES = Number(process.env.LUDUVO_MAX_PAGES || 100);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = v => { const n = Number(v); return v != null && Number.isFinite(n) ? n : null; };

function mapItem(x) {
  const thumb = typeof x.thumbnail_url === 'string' && x.thumbnail_url.startsWith('https://assets.luduvo.com/') ? x.thumbnail_url : null;
  return {
    id: x.id == null ? '' : String(x.id),
    name: String(x.name ?? 'Unnamed').slice(0, 80),
    category: String(x.slot ?? x.asset_type ?? 'Other'),
    price: num(x.price) ?? 0,
    rap: num(x.rap) ?? 0,
    limited: Boolean(x.is_limited),
    lowest: num(x.lowest_resell_price),
    sold: num(x.sales_count),
    up: num(x.thumbs_up),
    down: num(x.thumbs_down),
    onSale: Boolean(x.is_on_sale),
    creator: x.creator_username ? String(x.creator_username) : null,
    thumb,
  };
}

async function get(url) {
  const headers = { Accept: 'application/json', 'User-Agent': 'LudEx fan site (not affiliated with Luduvo)' };
  if (process.env.LUDUVO_API_TOKEN) headers.Authorization = 'Bearer ' + process.env.LUDUVO_API_TOKEN;
  const res = await fetch(url, { headers });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { status: res.status });
  return res.json();
}

async function fetchItems() {
  const out = new Map();
  for (const type of TYPES) for (const slot of SLOTS) {
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ asset_type: type, sort: 'relevance', limit: SIZE, offset: page * SIZE });
      if (slot) q.set('slot', slot);
      const json = await get(`${BASE}/store?${q}`);
      const rows = Array.isArray(json.items) ? json.items : [];
      let fresh = 0;
      for (const r of rows) {
        const it = mapItem(r);
        if (it.id && !out.has(it.id)) { out.set(it.id, it); fresh++; }
      }
      const total = num(json.total);
      if (!rows.length || !fresh || (total != null && (page + 1) * SIZE >= total)) break;
      await sleep(400);
    }
  }
  return [...out.values()];
}

// ---- players ----
// Path templates; {id} and {name} are filled in. CONFIRM THESE in your browser's Network tab
// (click the request, copy its full URL) and override with env vars if they differ.
const PROFILE = process.env.LUDUVO_PROFILE_PATH || '/users/{id}/profile';
const PRESENCE = process.env.LUDUVO_PRESENCE_PATH || '/users/{id}/presence';
const SEARCH = process.env.LUDUVO_USER_SEARCH_PATH || ''; // e.g. /users/search?q={name}  (username -> id)
const fill = (t, v) => t.replace('{id}', encodeURIComponent(v)).replace('{name}', encodeURIComponent(v));
const asset = u => (typeof u === 'string' && u.startsWith('https://assets.luduvo.com/') ? u : null);
const ms = t => (num(t) ? num(t) * 1000 : null);

function mapPlayer(x, pres) {
  return {
    id: String(x.user_id ?? x.id),
    username: String(x.username ?? ''),
    display: String(x.display_name || x.username || ''),
    headshot: asset(x.headshot_url),
    tier: String(x.tier || 'free'),
    status: x.status ? String(x.status).slice(0, 200) : null,
    bio: x.bio ? String(x.bio).slice(0, 1000) : null,
    since: ms(x.member_since),
    lastActive: ms(x.last_active),
    networth: num(x.networth),
    itemCount: num(x.item_count),
    friendCount: num(x.friend_count),
    placeCount: num(x.place_count),
    inventoryHidden: Boolean(x.inventory_hidden),
    visibility: String(x.visibility || 'public'),
    online: pres && typeof pres.online === 'boolean' ? pres.online : null,
    equipped: (Array.isArray(x.equipped_items) ? x.equipped_items : []).slice(0, 30).map(e => ({ id: String(e.item_id), name: String(e.name || ''), type: String(e.asset_type || ''), thumb: asset(e.thumbnail_url) })),
    badges: (Array.isArray(x.badges) ? x.badges : []).slice(0, 30).map(b => String(typeof b === 'string' ? b : b.name || b.title || 'Badge')),
    fetched: Date.now(),
  };
}

async function fetchPlayer(id) {
  if (OFF) throw new Error('Luduvo sync is off');
  const prof = await get(BASE + fill(PROFILE, id));
  let pres = null;
  try { pres = await get(BASE + fill(PRESENCE, id)); } catch { /* presence is optional */ }
  return mapPlayer(prof, pres);
}

async function findUserId(name) {
  const j = await get(BASE + fill(SEARCH, name));
  const c = Array.isArray(j) ? j[0] : Array.isArray(j.items) ? j.items[0] : Array.isArray(j.users) ? j.users[0] : j;
  const id = c && (c.user_id ?? c.id);
  return id == null ? null : String(id);
}

module.exports = { enabled: !OFF, fetchItems, mapItem, fetchPlayer, findUserId, mapPlayer, userSearch: Boolean(SEARCH) };
