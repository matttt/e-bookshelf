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
- `GET /recently-read.hash` returns a SHA-256 hash of the ordered Hardcover book
  IDs in the 18-cell grid. The hash changes when a book is added, removed, or
  reordered, without doing the more expensive screenshot render.
- `GET /recently-read.raw` renders and returns the dithered image as a packed
  2-bit-per-pixel bitmap for the e-ink display. The portrait `480x1360` source is
  rotated clockwise into the controller's `1360x480` scan order by default. The
  output is `163200` bytes. Each byte contains four pixels, from most significant
  bits to least significant bits: `p0 << 6 | p1 << 4 | p2 << 2 | p3`. The panel
  color codes are `0` black, `1` white, `2` yellow, and `3` red.
- `GET /healthz` returns `ok`.

Set `EINK_ROTATION=counterclockwise` if the display is mounted in the opposite
portrait orientation.

## Docker

Build and run locally from the `server` directory:

```sh
docker build -t e-bookshelf-server:local .
docker run --rm --init -p 3000:3000 --env-file .env e-bookshelf-server:local
```

Or use Compose for a persistent homelab service:

```sh
docker compose up -d --build
```

The image runs as a non-root user, uses Debian's system Chromium headless shell,
and exposes a health check at `/healthz`. The `.env` file is excluded from the
image build.

### Publish to a registry

Authenticate to your registry, substitute your real image name, and build and
push both common homelab architectures:

```sh
docker login registry.example.com
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --tag registry.example.com/your-user/e-bookshelf:latest \
  --push .
```

On the homelab host, set the published image and start Compose without building:

```sh
E_BOOKSHELF_IMAGE=registry.example.com/your-user/e-bookshelf:latest \
  docker compose up -d --no-build
```
