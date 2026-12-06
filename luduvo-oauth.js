'use strict';
// "Log in with Luduvo": OAuth 2.0 authorization-code flow with PKCE (S256).
// Create an OAuth app on Luduvo (POST /oauth/apps) with redirect URI  <PUBLIC_URL>/api/auth/luduvo/callback
const crypto = require('crypto');
const BASE = (process.env.LUDUVO_API_URL || 'https://api.luduvo.com').replace(/\/$/, '');
const CLIENT_ID = process.env.LUDUVO_CLIENT_ID || '';
const CLIENT_SECRET = process.env.LUDUVO_CLIENT_SECRET || '';
const SCOPE = process.env.LUDUVO_SCOPE || 'identify';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const REDIRECT_URI = PUBLIC_URL + '/api/auth/luduvo/callback';
const AUTHORIZE_URL = process.env.LUDUVO_AUTHORIZE_URL || BASE + '/oauth/authorize';

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};
const authorizeUrl = (state, challenge) => AUTHORIZE_URL + '?' + new URLSearchParams({
  response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, scope: SCOPE,
  code_challenge: challenge, code_challenge_method: 'S256', state,
});
async function call(path, init) {
  const res = await fetch(BASE + path, { ...init, signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json', ...init.headers } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Luduvo ${path} -> HTTP ${res.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j;
}
const exchange = (code, verifier) => call('/oauth/token', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ grant_type: 'authorization_code', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT_URI, code, code_verifier: verifier }),
});
const userinfo = token => call('/oauth/userinfo', { headers: { Authorization: 'Bearer ' + token } });

module.exports = { enabled: Boolean(CLIENT_ID && CLIENT_SECRET), secure: PUBLIC_URL.startsWith('https:'), REDIRECT_URI, pkce, authorizeUrl, exchange, userinfo };
