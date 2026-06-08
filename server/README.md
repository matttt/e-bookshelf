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
- `GET /recently-read.raw` renders and returns the dithered image as a packed
  2-bit-per-pixel bitmap for the e-ink display. The current `480x1360` output is
  `163200` bytes. Each byte contains four pixels, from most significant bits to
  least significant bits: `p0 << 6 | p1 << 4 | p2 << 2 | p3`. Pixel values are
  `0` black, `1` dark gray, `2` light gray, and `3` white.
- `GET /healthz` returns `ok`.
