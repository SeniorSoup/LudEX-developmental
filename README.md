# LudEx

A Rolimon's-style trading site with a Node backend, Mongoose and MongoDB (Atlas).

LudEx is an independent, fan-made project. It is not affiliated with, endorsed by or sponsored by Luduvo.

## Run

```
npm install
cp .env.example .env     # then put your MongoDB connection string in .env
node server.js            # needs Node 18+
# or with yarn:
yarn start                # production
yarn dev                  # auto-restart on file changes (Node 18.11+)
```

Open http://localhost:3000. It starts with demo items and stores data in MongoDB.

## Features

- Item table with value, RAP, demand, trend and supply, plus search and sort
- Item pages with price history chart
- Recent value changes feed
- Trade calculator (value and RAP, up to 4 items per side)
- Trade ads with accounts (scrypt-hashed passwords, HttpOnly session cookie), 24h expiry, 5 active ads per user
- Admin endpoint to set community values, demand and trend

## Real Luduvo data

`source.js` reads Luduvo's marketplace list (`api.luduvo.com/store`, paged with `limit`/`offset`) on startup and every `SYNC_MINUTES`. The first successful sync replaces the demo items. Limited items get RAP and lowest resale price; other items show the store price. Only `accessory` items are fetched by default; set `LUDUVO_ASSET_TYPES` or `LUDUVO_SLOTS` (comma lists) for others, or `LUDUVO_API_URL=off` to disable syncing. Options are listed at the top of `source.js`. Only use data Luduvo permits.

## Set community values

```
curl -X POST localhost:3000/api/admin/items \
  -H "Content-Type: application/json" -H "x-admin-key: $ADMIN_KEY" \
  -d '{"id":"demo-1","value":52000,"demand":4,"trend":"rising"}'
```

Start the server with `ADMIN_KEY` set, or the admin endpoint stays disabled. Demand is 0–4 (None to Amazing).

## Environment

| Variable | Default | Purpose |
|---|---|---|
| MONGODB_URI | required | MongoDB connection string (keep it in `.env`, never commit it) |
| PORT | 3000 | HTTP port |
| ADMIN_KEY | none | Enables admin endpoint |
| LUDUVO_API_URL | https://api.luduvo.com | Data source (`off` disables) |
| SYNC_MINUTES | 10 | Sync interval |

## Before going public

Put it behind HTTPS (the session cookie should get `Secure` then), and in Atlas add your host's IP under Network Access. Accounts are username-only and do not prove someone owns a Luduvo account.


## Log in with Luduvo, badges, inventory, 3D viewer

- **Login:** OAuth 2.0 + PKCE. Create an OAuth app on Luduvo with redirect URI `<PUBLIC_URL>/api/auth/luduvo/callback`, then set `LUDUVO_CLIENT_ID`, `LUDUVO_CLIENT_SECRET` and `PUBLIC_URL` in `.env`.
- **Badges:** everyone who verifies gets **Early Supporter** (set `EARLY_SUPPORTER_UNTIL` to limit it by date). Luduvo ID **17872** (seniorsoup) gets **B2B** + **administrator**; add more IDs with `LUDEX_ADMIN_IDS`. Badges come only from the verified Luduvo ID, never from a typed username.
- **Inventory / trades import:** runs at login using the user's token (never stored). Needs `LUDUVO_INVENTORY_PATH` / `LUDUVO_TRADES_PATH` (and maybe a wider `LUDUVO_SCOPE`); these endpoints are not publicly documented, so copy them from the Network tab.
- **Username search:** header search covers items, cached players and verified members; set `LUDUVO_USER_SEARCH_PATH` to also search all of Luduvo.
- **3D viewer:** item pages load a glTF/GLB if the API gives `model_url`, otherwise show the thumbnail as a rotatable 3D card.
