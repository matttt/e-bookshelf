import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { PNG } from "pngjs";
import puppeteer, { type Browser } from "puppeteer";

const VIEWPORT_WIDTH = 480;
const VIEWPORT_HEIGHT = 1360;
const EINK_WIDTH = 1360;
const EINK_HEIGHT = 480;
const GRID_COLUMNS = 3;
const GRID_ROWS = 6;
const GRID_SIZE = GRID_COLUMNS * GRID_ROWS;
const RAW_PIXELS_PER_BYTE = 4;
const DEFAULT_PORT = 3000;
const EINK_ROTATION = parseEinkRotation(Bun.env.EINK_ROTATION);
const HARDCOVER_GRAPHQL_ENDPOINT =
  Bun.env.HARDCOVER_GRAPHQL_ENDPOINT ?? "https://api.hardcover.app/v1/graphql";
const require = createRequire(import.meta.url);
const RgbQuant = require("rgbquant") as RgbQuantConstructor;
const DITHER_PALETTE = [
  [255, 255, 255], // white
  [0, 0, 0], // black
  [117, 33, 20], // red
  [238, 183, 65], // yellow
];
// Palette indexes above mapped to the Waveshare controller's 2-bit color codes.
const EINK_COLOR_BY_PALETTE_INDEX = [1, 0, 3, 2];

const READ_BOOKS_QUERY = /* GraphQL */ `
  query ReadBooksByDate {
    me {
      user_books(
        where: {
          status_id: { _eq: 3 }
        }
        order_by: {
          last_read_date: desc
        }
        limit: 25
      ) {
        id
        rating
        read_count
        first_read_date
        last_read_date

        book {
          id
          title
          slug
          cached_contributors
        }

        edition {
          id
          title
          image {
            url
          }
        }

        user_book_reads(
          order_by: {
            finished_at: desc
          }
        ) {
          id
          started_at
          finished_at
        }
      }
    }
  }
`;

let browserPromise: Promise<Browser> | undefined;

type HardcoverImage = {
  url?: string | null;
};

type HardcoverBook = {
  id: number;
  title?: string | null;
  slug?: string | null;
};

type HardcoverEdition = {
  id: number;
  title?: string | null;
  image?: HardcoverImage | null;
};

type HardcoverUserBookRead = {
  id: number;
  started_at?: string | null;
  finished_at?: string | null;
};

type HardcoverUserBook = {
  id: number;
  last_read_date?: string | null;
  user_book_reads?: HardcoverUserBookRead[];
  book?: HardcoverBook | null;
  edition?: HardcoverEdition | null;
};

type HardcoverResponse = {
  data?: {
    me?: Array<{
      user_books?: HardcoverUserBook[];
    }>;
  };
  errors?: Array<{
    message: string;
  }>;
};

type Cover = {
  title: string;
  imageUrl: string;
  dataUrl?: string;
};

type GridBook = {
  bookId: number;
  title: string;
  imageUrl: string;
};

export type EinkRotation = "clockwise" | "counterclockwise";

type RgbQuantOptions = {
  colors?: number;
  dithKern?: string | null;
  dithSerp?: boolean;
  palette?: number[][];
  reIndex?: boolean;
  useCache?: boolean;
};

type RgbQuantInstance = {
  reduce(
    image: ImageDataLike | Uint8Array,
    retType?: 1 | 2,
    dithKern?: string,
    dithSerp?: boolean,
  ): Uint8Array | number[];
};

type RgbQuantConstructor = new (options?: RgbQuantOptions) => RgbQuantInstance;

type ImageDataLike = {
  data: Uint8Array;
  width: number;
  height: number;
  [Symbol.toStringTag]: "ImageData";
};

if (import.meta.main) {
  Bun.serve({
    port: Number(Bun.env.PORT ?? DEFAULT_PORT),
    async fetch(request) {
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
        console.error(error);
        return new Response(toErrorMessage(error), {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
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
        console.error(error);
        return new Response(toErrorMessage(error), {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }

    if (url.pathname === "/recently-read.raw") {
      try {
        console.log('Fetch on recently-read.raw on ' + new Date().toISOString());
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
        console.error(error);
        return new Response(toErrorMessage(error), {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    }

    return new Response("Not found", { status: 404 });
    },
  });

  console.log(
    `e-bookshelf server listening on http://localhost:${Bun.env.PORT ?? DEFAULT_PORT}`,
  );
}

async function generateRecentlyReadImage(): Promise<Buffer> {
  const books = await fetchRecentlyReadBooks();
  const covers = await fetchCoverImages(selectGridBooks(books));
  const screenshot = await screenshotBookshelf(covers);

  return ditherScreenshot(screenshot);
}

async function generateRecentlyReadRawBitmap(): Promise<Uint8Array> {
  const books = await fetchRecentlyReadBooks();
  const covers = await fetchCoverImages(selectGridBooks(books));
  const screenshot = await screenshotBookshelf(covers);
  const dithered = ditherScreenshotData(screenshot);

  return pack4ColorEinkBitmap(dithered, EINK_ROTATION);
}

async function generateRecentlyReadHash(): Promise<string> {
  const books = await fetchRecentlyReadBooks();
  const bookIds = selectGridBooks(books).map((book) => book.bookId);

  return hashBookIds(bookIds);
}

export function hashBookIds(bookIds: number[]): string {
  return createHash("sha256").update(JSON.stringify(bookIds)).digest("hex");
}

async function fetchRecentlyReadBooks(): Promise<HardcoverUserBook[]> {
  const token = Bun.env.HARDCOVER_API_TOKEN;

  if (!token) {
    throw new Error("Missing HARDCOVER_API_TOKEN");
  }

  const response = await fetch(HARDCOVER_GRAPHQL_ENDPOINT, {
    method: "POST",
    headers: {
      authorization: formatBearerToken(token),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: READ_BOOKS_QUERY,
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    throw new Error(`Hardcover API returned ${response.status} ${response.statusText}`);
  }

  const result = (await response.json()) as HardcoverResponse;

  if (result.errors?.length) {
    throw new Error(
      `Hardcover API error: ${result.errors.map((error) => error.message).join("; ")}`,
    );
  }

  const books = result.data?.me?.flatMap((me) => me.user_books ?? []) ?? [];

  return sortByMostRecentRead(books);
}

function sortByMostRecentRead(books: HardcoverUserBook[]): HardcoverUserBook[] {
  return books
    .map((book, index) => ({
      book,
      index,
      mostRecentReadAt: mostRecentReadAt(book),
    }))
    .sort((left, right) => {
      const readOrder = right.mostRecentReadAt - left.mostRecentReadAt;
      return readOrder || left.index - right.index;
    })
    .map(({ book }) => book);
}

function mostRecentReadAt(book: HardcoverUserBook): number {
  const readDates = [
    book.last_read_date,
    ...(book.user_book_reads ?? []).map((read) => read.finished_at),
  ];
  const timestamps = readDates.flatMap((date) => {
    const timestamp = date ? Date.parse(date) : Number.NaN;
    return Number.isNaN(timestamp) ? [] : [timestamp];
  });

  return timestamps.length ? Math.max(...timestamps) : Number.NEGATIVE_INFINITY;
}

function selectGridBooks(books: HardcoverUserBook[]): GridBook[] {
  return books
    .flatMap((book): GridBook[] => {
      const bookId = book.book?.id;
      const imageUrl = book.edition?.image?.url;

      if (bookId === undefined || !imageUrl) {
        return [];
      }

      return [
        {
          bookId,
          title: book.edition?.title ?? book.book?.title ?? "Untitled",
          imageUrl,
        },
      ];
    })
    .slice(0, GRID_SIZE);
}

async function fetchCoverImages(books: GridBook[]): Promise<Cover[]> {
  return Promise.all(
    books.map(async (book) => {
      try {
        const dataUrl = await fetchImageAsDataUrl(book.imageUrl);
        return {
          title: book.title,
          imageUrl: book.imageUrl,
          dataUrl,
        };
      } catch (error) {
        console.warn(`Skipping cover image ${book.imageUrl}: ${toErrorMessage(error)}`);
        // Preserve the cell so the grid and its ID hash describe the same books.
        return {
          title: book.title,
          imageUrl: book.imageUrl,
        };
      }
    }),
  );
}

async function fetchImageAsDataUrl(imageUrl: string): Promise<string> {
  const response = await fetch(imageUrl, {
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`Cover image returned ${response.status} ${response.statusText}`);
  }

  const contentType =
    response.headers.get("Content-Type") ?? inferImageContentType(imageUrl);
  const imageBuffer = Buffer.from(await response.arrayBuffer());

  return `data:${contentType};base64,${imageBuffer.toString("base64")}`;
}

async function screenshotBookshelf(covers: Cover[]): Promise<Buffer> {
  const browser = await getBrowser();
  const page = await browser.newPage();

  try {
    await page.setViewport({
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
    });

    await page.setContent(renderBookshelfHtml(covers), {
      waitUntil: "load",
    });

    await page.evaluate(async () => {
      await Promise.all(
        Array.from(document.images, (image) =>
          image.decode().catch(() => undefined),
        ),
      );
    });

    const screenshot = await page.screenshot({
      type: "png",
      clip: {
        x: 0,
        y: 0,
        width: VIEWPORT_WIDTH,
        height: VIEWPORT_HEIGHT,
      },
    });

    return Buffer.from(screenshot);
  } finally {
    await page.close();
  }
}

function ditherScreenshot(screenshot: Buffer): Buffer {
  return PNG.sync.write(ditherScreenshotData(screenshot));
}

function ditherScreenshotData(screenshot: Buffer): PNG {
  const png = PNG.sync.read(screenshot);
  const quantizer = new RgbQuant({
    colors: DITHER_PALETTE.length,
    dithKern: "FloydSteinberg",
    dithSerp: false,
    palette: DITHER_PALETTE,
    reIndex: false,
    useCache: false,
  });
  const imageData = toImageDataLike(png);
  const reduced = quantizer.reduce(imageData, 1, "FloydSteinberg", false);

  png.data = Buffer.from(reduced);
  return png;
}

export function pack4ColorEinkBitmap(
  png: PNG,
  rotation: EinkRotation,
): Uint8Array {
  if (png.width !== VIEWPORT_WIDTH || png.height !== VIEWPORT_HEIGHT) {
    throw new Error(
      `Expected a ${VIEWPORT_WIDTH}x${VIEWPORT_HEIGHT} image, got ${png.width}x${png.height}`,
    );
  }

  const bytesPerRow = Math.ceil(EINK_WIDTH / RAW_PIXELS_PER_BYTE);
  const outputBytes = new Uint8Array(bytesPerRow * EINK_HEIGHT);

  for (let einkY = 0; einkY < EINK_HEIGHT; einkY++) {
    for (let byteX = 0; byteX < bytesPerRow; byteX++) {
      let packedByte = 0;

      for (let pixelOffset = 0; pixelOffset < RAW_PIXELS_PER_BYTE; pixelOffset++) {
        const einkX = byteX * RAW_PIXELS_PER_BYTE + pixelOffset;
        const sourceX =
          rotation === "clockwise" ? einkY : VIEWPORT_WIDTH - 1 - einkY;
        const sourceY =
          rotation === "clockwise" ? VIEWPORT_HEIGHT - 1 - einkX : einkX;
        const rgbaIndex = (sourceY * png.width + sourceX) * 4;
        const colorValue = rgbaToEinkColor(png.data, rgbaIndex);

        packedByte |= colorValue << (6 - pixelOffset * 2);
      }

      outputBytes[einkY * bytesPerRow + byteX] = packedByte;
    }
  }

  return outputBytes;
}

function rgbaToEinkColor(rgba: Uint8Array | Buffer, rgbaIndex: number): number {
  const alpha = rgba[rgbaIndex + 3] / 255;
  const r = rgba[rgbaIndex] * alpha + 255 * (1 - alpha);
  const g = rgba[rgbaIndex + 1] * alpha + 255 * (1 - alpha);
  const b = rgba[rgbaIndex + 2] * alpha + 255 * (1 - alpha);
  let nearestPaletteIndex = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (let paletteIndex = 0; paletteIndex < DITHER_PALETTE.length; paletteIndex++) {
    const [paletteR, paletteG, paletteB] = DITHER_PALETTE[paletteIndex];
    const distance =
      (r - paletteR) ** 2 + (g - paletteG) ** 2 + (b - paletteB) ** 2;

    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestPaletteIndex = paletteIndex;
    }
  }

  return EINK_COLOR_BY_PALETTE_INDEX[nearestPaletteIndex];
}

function toImageDataLike(png: PNG): ImageDataLike {
  return {
    data: new Uint8Array(png.data),
    width: png.width,
    height: png.height,
    [Symbol.toStringTag]: "ImageData",
  };
}

function renderBookshelfHtml(covers: Cover[]): string {
  const cells = Array.from({ length: GRID_SIZE }, (_, index) => {
    const cover = covers[index];

    if (!cover?.dataUrl) {
      return '<div class="cell" aria-hidden="true"></div>';
    }

    return `
      <div class="cell">
        <img src="${cover.dataUrl}" alt="${escapeHtml(cover.title)}" />
      </div>
    `;
  }).join("");

  return `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=${VIEWPORT_WIDTH}, initial-scale=1" />
        <style>
          * {
            box-sizing: border-box;
          }

          html,
          body {
            width: ${VIEWPORT_WIDTH}px;
            height: ${VIEWPORT_HEIGHT}px;
            margin: 0;
            overflow: hidden;
            background: #ffffff;
          }

          body {
            display: grid;
            grid-template-columns: repeat(${GRID_COLUMNS}, 1fr);
            grid-template-rows: repeat(${GRID_ROWS}, 1fr);
            padding: 24px 18px;
          }

          .cell {
            min-width: 0;
            min-height: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 12px 10px;
          }

          img {
            display: block;
            width: 100%;
            height: 100%;
            object-fit: contain;
            image-rendering: auto;
          }
        </style>
      </head>
      <body>${cells}</body>
    </html>
  `;
}

async function getBrowser(): Promise<Browser> {
  browserPromise ??= puppeteer.launch({
    executablePath: Bun.env.PUPPETEER_EXECUTABLE_PATH,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  return browserPromise;
}

function formatBearerToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.toLowerCase().startsWith("bearer ") ? trimmed : `Bearer ${trimmed}`;
}

function parseEinkRotation(value: string | undefined): EinkRotation {
  if (!value || value === "clockwise") {
    return "clockwise";
  }

  if (value === "counterclockwise") {
    return value;
  }

  throw new Error(
    `Invalid EINK_ROTATION ${JSON.stringify(value)}; expected clockwise or counterclockwise`,
  );
}

function inferImageContentType(imageUrl: string): string {
  const pathname = new URL(imageUrl).pathname.toLowerCase();

  if (pathname.endsWith(".png")) {
    return "image/png";
  }

  if (pathname.endsWith(".webp")) {
    return "image/webp";
  }

  return "image/jpeg";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function closeBrowser(): Promise<void> {
  const browser = await browserPromise?.catch(() => undefined);
  await browser?.close();
}

process.on("SIGINT", () => {
  closeBrowser().finally(() => process.exit(0));
});

process.on("SIGTERM", () => {
  closeBrowser().finally(() => process.exit(0));
});
