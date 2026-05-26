# e-bookshelf server

Bun server that renders a 480px by 1360px recently-read bookshelf image from Hardcover, screenshots it with Puppeteer, dithers it with `RgbQuant.js`, and serves it as PNG.

## Setup

```sh
bun install
cp .env.example .env
```

Set `HARDCOVER_API_TOKEN` in `.env`. Either the full `Bearer ...` value or the raw token is accepted.

## Run

```sh
bun run dev
```

Endpoints:

- `GET /recently-read.png` renders and returns the dithered PNG.
- `GET /healthz` returns `ok`.
