'use strict';
const mongoose = require('mongoose');
const { Schema } = mongoose;
const opts = { versionKey: false };

// Catalogue item. `id` is the Luduvo item id (string); history is capped at 500 points by the sync.
const Item = mongoose.model('Item', new Schema({
  id: { type: String, required: true, unique: true },
  name: String, category: String,
  price: Number, value: Number, rap: Number, lowest: Number,
  limited: Boolean, sold: Number, supply: Number,
  up: Number, down: Number, onSale: Boolean,
  creator: String, thumb: String, model: String,
  demand: { type: Number, default: 2 },
  trend: { type: String, default: 'stable' },
  demo: Boolean,
  updated: Number,
  history: [{ _id: false, t: Number, v: Number }],       // RAP (limited) or store price over time
  valueHistory: [{ _id: false, t: Number, v: Number }],  // community value over time (changes only)
}, opts));

// Recent value/RAP changes feed. Auto-deleted after 30 days.
const Change = mongoose.model('Change', new Schema({
  t: Number, id: String, name: String, field: String, from: Number, to: Number,
  createdAt: { type: Date, default: Date.now, expires: '30d' },
}, opts));

const User = mongoose.model('User', new Schema({
  username: { type: String, required: true, unique: true },
  salt: String, hash: String,
  created: { type: Number, default: Date.now },
  // Set only for accounts verified through "Log in with Luduvo" (OAuth).
  luduvoId: { type: Number, index: { unique: true, sparse: true } },
  display: String, avatar: String,
  badges: [String],                         // 'early' | 'b2b'
  role: { type: String, default: 'user' },  // 'user' | 'administrator'
  lastLogin: Number,
}, opts));

// Short-lived OAuth state + PKCE verifier (10 minutes).
const OAuthState = mongoose.model('OAuthState', new Schema({
  state: { type: String, required: true, unique: true },
  verifier: String, nonce: String,
  createdAt: { type: Date, default: Date.now, expires: '10m' },
}, opts));

// Inventory / trades imported from Luduvo at login (keyed by Luduvo user id).
const Inventory = mongoose.model('Inventory', new Schema({
  luduvoId: { type: Number, required: true, unique: true },
  status: String, fetched: Number,
  items: [{ _id: false, id: String, serial: Number }],
  trades: [Schema.Types.Mixed],
}, opts));

// Sessions are removed by MongoDB automatically once `exp` passes (TTL index).
const Session = mongoose.model('Session', new Schema({
  sid: { type: String, required: true, unique: true },
  user: String,
  exp: { type: Date, required: true, index: { expires: 0 } },
}, opts));

// Trade ads. `t` is the creation time in ms (what the frontend uses); `expireAt` drives the TTL cleanup.
const Ad = mongoose.model('Ad', new Schema({
  user: { type: String, index: true },
  offer: [String], request: [String], note: String,
  t: { type: Number, index: true },
  expireAt: { type: Date, required: true, index: { expires: 0 } },
}, opts));

// Cached Luduvo player profiles (shape comes from source.mapPlayer, so strict is off).
const Player = mongoose.model('Player', new Schema({
  id: { type: String, required: true, unique: true },
  usernameLower: { type: String, index: true },
  fetched: { type: Number, index: true },
}, { ...opts, strict: false }));

module.exports = { Item, Change, User, Session, Ad, Player, OAuthState, Inventory };
