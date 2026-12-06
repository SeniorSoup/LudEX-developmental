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
  creator: String, thumb: String,
  demand: { type: Number, default: 2 },
  trend: { type: String, default: 'stable' },
  demo: Boolean,
  updated: Number,
  history: [{ _id: false, t: Number, v: Number }],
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

module.exports = { Item, Change, User, Session, Ad, Player };
