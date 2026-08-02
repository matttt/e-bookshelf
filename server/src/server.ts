import {
  generateRecentlyReadHash,
  generateRecentlyReadImage,
  generateRecentlyReadRawBitmap,
  startRecentlyReadRefresh,
  stopRecentlyReadRefresh,
} from "./recently-read";
import {
  closeRenderer,
  EINK_HEIGHT,
  EINK_ROTATION,
  EINK_WIDTH,
  RAW_PIXELS_PER_BYTE,
  VIEWPORT_HEIGHT,
  VIEWPORT_WIDTH,
} from "./renderer";

const DEFAULT_PORT = 3465;

export function startServer(): void {
  const port = Number(Bun.env.PORT ?? DEFAULT_PORT);

  Bun.serve({
    port,
    fetch: handleRequest,
  });

  startRecentlyReadRefresh();
  registerShutdownHandlers();
  console.log(`e-bookshelf server listening on http://localhost:${port}`);
}

export async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405 });
  }

  if (url.pathname === "/" || url.pathname === "/healthz") {
    return new Response(url.pathname === "/healthz" ? "ok" : "e-bookshelf server\n", {
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  if (url.pathname === "/recently-read.png") {
    try {
      const png = await generateRecentlyReadImage();

      return new Response(new Uint8Array(png), {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      return internalServerError(error);
    }
  }

  if (url.pathname === "/recently-read.hash") {
    try {
      const hash = await generateRecentlyReadHash();

      return new Response(`${hash}\n`, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    } catch (error) {
      return internalServerError(error);
    }
  }

  if (url.pathname === "/recently-read.raw") {
    try {
      console.log(`Fetch on recently-read.raw on ${new Date().toISOString()}`);
      const rawBitmap = await generateRecentlyReadRawBitmap();
      const rawBitmapBody = new ArrayBuffer(rawBitmap.byteLength);
      new Uint8Array(rawBitmapBody).set(rawBitmap);

      return new Response(rawBitmapBody, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          "Content-Length": String(rawBitmap.byteLength),
          "X-Image-Width": String(EINK_WIDTH),
          "X-Image-Height": String(EINK_HEIGHT),
          "X-Source-Image-Width": String(VIEWPORT_WIDTH),
          "X-Source-Image-Height": String(VIEWPORT_HEIGHT),
          "X-Image-Rotation": EINK_ROTATION,
          "X-Bits-Per-Pixel": "2",
          "X-Pixels-Per-Byte": String(RAW_PIXELS_PER_BYTE),
        },
      });
    } catch (error) {
      return internalServerError(error);
    }
  }

  return new Response("Not found", { status: 404 });
}

function internalServerError(error: unknown): Response {
  console.error(error);
  return new Response(toErrorMessage(error), {
    status: 500,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

function registerShutdownHandlers(): void {
  const shutdown = (): void => {
    stopRecentlyReadRefresh();
    closeRenderer().finally(() => process.exit(0));
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
