# The Learned Painter

Site for [thelearnedpainter.com](https://thelearnedpainter.com): a Cloudflare Worker that serves the pages in `public/` and a small API in `src/index.js`.

- **Admin:** https://thelearnedpainter.com/admin (password = the `ADMIN_PASSWORD` Worker secret)
- **Projects:** records in D1 (`thelearnedpainter-db`), photo files in Workers KV (`PHOTOS`)
- **Project pages:** `/p/<slug>`

## Deploy

```
npx wrangler deploy
```

## Change the admin password

```
npx wrangler secret put ADMIN_PASSWORD
```

Changing it logs out every admin session.

## Run locally

Put `ADMIN_PASSWORD="something"` in `.dev.vars` (ignored by git), then:

```
npx wrangler d1 migrations apply thelearnedpainter-db --local
npx wrangler dev
```
