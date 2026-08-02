# e-bookshelf server

Bun server that renders a 480px by 1360px bookshelf image from Hardcover, with
the most recently updated currently-reading book, its reading progress, and a
Luna-generated “Previously on…” re-entry recap above a 3-by-4 recently-read
grid. It screenshots the layout with Puppeteer, applies a four-color Atkinson
dither, and serves the result for the e-ink display.

## Setup

```sh
bun install
cp .env.example .env
```

Set these values in `.env`:

- `HARDCOVER_API_TOKEN`: either the full `Bearer ...` value or the raw token.
- `OPENROUTER_API_KEY`: a server-side OpenRouter key used to run the EPUB recap
  agent with `openai/gpt-5.6-luna`.
- `BOOKORBIT_OPDS_URL`: the private BookOrbit OPDS endpoint, ending in
  `/api/v1/opds`.
- `BOOKORBIT_OPDS_USERNAME` / `BOOKORBIT_OPDS_PASSWORD`: credentials for a
  dedicated BookOrbit OPDS account with access to download the relevant books.

The background job runs at startup and every hour by default. It reads the
current title and progress from Hardcover, finds the exact title in BookOrbit's
OPDS catalog, downloads the EPUB into a temporary directory, and calculates a
text/spine cutoff from the Hardcover percentage. Luna runs an agent loop with
three local, read-only tools: list readable sections, read a bounded section
slice, and search the already-read text. Those tools cannot return any text
beyond the calculated progress boundary. Its present-tense recap targets
220–240 characters, never exceeds 250, and restores the concrete people,
actions, stakes, and active thread needed to resume; for nonfiction it restores
the active argument and
examples instead. The temporary EPUB is deleted after each job.

The hash and image endpoints only consume completed background results, so
normal device polling does not download books, spend OpenRouter credits, or wait
on the model. Completed Luna recaps are cached; if Luna fails, rendering
continues with a short recap placeholder. A later successful job changes the
render hash and triggers a device refresh.

Optionally set `OPENROUTER_MODEL` to override the model, and set
`LUNA_REFRESH_INTERVAL_MINUTES` (minimum 5) to change the background interval.
`OPENROUTER_SITE_URL` / `OPENROUTER_APP_TITLE` configure OpenRouter attribution.
The older local name `APIROUTER_API_TOKEN` is accepted as a compatibility alias
for `OPENROUTER_API_KEY`.

## Run

```sh
bun run dev
```

Endpoints:

- `GET /recently-read.png` renders and returns the dithered PNG.
- `GET /recently-read.hash` returns a SHA-256 hash of the featured and recent
  render descriptors (IDs, titles, cover URLs) plus the render version. The hash
  changes when the displayed books, their metadata, or the renderer version
  changes without doing the more expensive screenshot render.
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
docker run --rm --init -p 3465:3465 --env-file .env e-bookshelf-server:local
```

Or use Compose for a persistent homelab service:

```sh
docker compose up -d --build
```

Compose retains a named data volume at `/app/data` for compatibility with
existing deployments.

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
