import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PNG } from "pngjs";
import puppeteer, { type Browser } from "puppeteer";
import { generateLunaRecap } from "./luna-recap";

const VIEWPORT_WIDTH = 480;
const VIEWPORT_HEIGHT = 1360;
const EINK_WIDTH = 1360;
const EINK_HEIGHT = 480;
const GRID_COLUMNS = 3;
const RECENT_GRID_ROWS = 4;
const RECENT_GRID_SIZE = GRID_COLUMNS * RECENT_GRID_ROWS;
const RAW_PIXELS_PER_BYTE = 4;
const DEFAULT_PORT = 3465;
const RENDER_VERSION = 14;
const LUNA_PROMPT_VERSION = 6;
export const RECAP_TEXT_FIT_OPTIONS = {
  maximumFontSizePx: 15,
  minimumFontSizePx: 10,
  fontSizeStepPx: 0.25,
  layoutTolerancePx: 1,
} as const;
const DEFAULT_OPENROUTER_MODEL = "openai/gpt-5.6-luna";
const OPENROUTER_MODEL =
  Bun.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
const OPENROUTER_API_KEY =
  Bun.env.OPENROUTER_API_KEY?.trim() || Bun.env.APIROUTER_API_TOKEN?.trim();
const BOOKORBIT_OPDS_URL = Bun.env.BOOKORBIT_OPDS_URL?.trim();
const BOOKORBIT_OPDS_USERNAME = Bun.env.BOOKORBIT_OPDS_USERNAME?.trim();
const BOOKORBIT_OPDS_PASSWORD = Bun.env.BOOKORBIT_OPDS_PASSWORD?.trim();
const LUNA_ENABLED = Boolean(
  OPENROUTER_API_KEY &&
  BOOKORBIT_OPDS_URL &&
  BOOKORBIT_OPDS_USERNAME &&
  BOOKORBIT_OPDS_PASSWORD,
);
const OPENROUTER_CHAT_COMPLETIONS_ENDPOINT =
  "https://openrouter.ai/api/v1/chat/completions";
const LUNA_FALLBACK_FACT = "Luna couldn’t prepare the story-so-far recap yet.";
const LUNA_FAILURE_CACHE_MS = 10 * 60 * 1_000;
const LUNA_CACHE_PATH =
  Bun.env.LUNA_CACHE_PATH?.trim() || join(tmpdir(), "e-bookshelf-luna-recaps-v6.json");
const BOOKSHELF_SNAPSHOT_TTL_MS = 2 * 60 * 1_000;
const HARDCOVER_REQUEST_TIMEOUT_MS = 25_000;
const OPENROUTER_REQUEST_TIMEOUT_MS = 45_000;
const BOOKORBIT_REQUEST_TIMEOUT_MS = 30_000;
const COVER_REQUEST_TIMEOUT_MS = 15_000;
const configuredLunaRefreshMinutes = Number(
  Bun.env.LUNA_REFRESH_INTERVAL_MINUTES ?? 60,
);
const LUNA_REFRESH_INTERVAL_MS =
  (Number.isFinite(configuredLunaRefreshMinutes) &&
  configuredLunaRefreshMinutes >= 5
    ? configuredLunaRefreshMinutes
    : 60) * 60_000;
const EINK_ROTATION = parseEinkRotation(Bun.env.EINK_ROTATION);
const HARDCOVER_GRAPHQL_ENDPOINT =
  Bun.env.HARDCOVER_GRAPHQL_ENDPOINT ?? "https://api.hardcover.app/v1/graphql";
const require = createRequire(import.meta.url);
const RgbQuant = require("rgbquant") as RgbQuantConstructor;
export const DITHER_PALETTE = [
  // The panel's physically gray-looking neutral pigment is controller "white".
  [255, 255, 255], // neutral / controller white
  [0, 0, 0], // black
  [117, 33, 20], // red
  [245, 195, 55], // brighter golden yellow
];
// Palette indexes above mapped to the Waveshare controller's 2-bit color codes.
const EINK_COLOR_BY_PALETTE_INDEX = [1, 0, 3, 2];

const BOOKSHELF_QUERY = /* GraphQL */ `
  query BookshelfBooks {
    me {
      currently_reading: user_books(
        where: {
          status_id: { _eq: 2 }
        }
        order_by: {
          updated_at: desc
        }
        limit: 25
      ) {
        id
        updated_at

        book {
          id
          title
          slug
          description
          pages
          release_year
          cached_contributors
          image {
            url
          }
        }

        edition {
          id
          title
          pages
          release_year
          image {
            url
          }
        }

        user_book_reads(
          order_by: {
            id: desc
          }
          limit: 1
        ) {
          id
          started_at
          finished_at
          progress
          progress_pages
          progress_seconds
        }
      }

      recently_read: user_books(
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
          image {
            url
          }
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
          limit: 1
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
const lunaFunFactCache = new Map<string, Promise<string | undefined>>();
const resolvedLunaFunFacts = new Map<string, string>();
let latestBookshelfSnapshot: BookshelfSnapshot | undefined;
let lunaRefreshTimer: ReturnType<typeof setInterval> | undefined;
let scheduledLunaRefresh: Promise<void> | undefined;
let lunaCacheLoaded = false;

type HardcoverImage = {
  url?: string | null;
};

type HardcoverBook = {
  id: number;
  title?: string | null;
  slug?: string | null;
  description?: string | null;
  pages?: number | null;
  release_year?: number | null;
  cached_contributors?: unknown;
  image?: HardcoverImage | null;
};

type HardcoverEdition = {
  id: number;
  title?: string | null;
  pages?: number | null;
  release_year?: number | null;
  image?: HardcoverImage | null;
};

type HardcoverUserBookRead = {
  id: number;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: number | null;
  progress_pages?: number | null;
  progress_seconds?: number | null;
};

export type HardcoverUserBook = {
  id: number;
  last_read_date?: string | null;
  updated_at?: string | null;
  user_book_reads?: HardcoverUserBookRead[];
  book?: HardcoverBook | null;
  edition?: HardcoverEdition | null;
};

type HardcoverResponse = {
  data?: {
    me?: Array<{
      currently_reading?: HardcoverUserBook[];
      recently_read?: HardcoverUserBook[];
    }>;
  };
  errors?: Array<{
    message: string;
  }>;
};

type Cover = {
  bookId?: number;
  title: string;
  description?: string;
  contributorNames?: string[];
  pageCount?: number;
  progressPages?: number;
  progressPercent?: number;
  releaseYear?: number;
  imageUrl?: string;
  dataUrl?: string;
  funFact?: string;
};

export type GridBook = {
  bookId: number;
  title: string;
  description?: string;
  contributorNames: string[];
  pageCount?: number;
  progressPages?: number;
  progressPercent?: number;
  releaseYear?: number;
  imageUrls: string[];
};

export type BookshelfBooks = {
  currentlyReading: HardcoverUserBook[];
  recentlyRead: HardcoverUserBook[];
};

export type BookshelfSelection = {
  currentlyReading?: GridBook;
  recentlyRead: GridBook[];
};

type BookshelfCovers = {
  currentlyReading?: Cover;
  recentlyRead: Cover[];
};

type BookshelfSnapshot = {
  selection: BookshelfSelection;
  selectionKey: string;
  funFact?: string;
  hash: string;
  createdAt: number;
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
        // console.log('Fetch on recently-read.hash on ' + new Date().toISOString());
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

  void startAiRefreshJob();
  console.log(
    `e-bookshelf server listening on http://localhost:${Bun.env.PORT ?? DEFAULT_PORT}`,
  );
}

async function generateRecentlyReadImage(): Promise<Buffer> {
  const snapshot = await getBookshelfSnapshotForRender();
  const covers = await fetchBookshelfCovers(snapshot.selection, snapshot.funFact);
  const screenshot = await screenshotBookshelf(covers);

  return ditherScreenshot(screenshot);
}

async function generateRecentlyReadRawBitmap(): Promise<Uint8Array> {
  const snapshot = await getBookshelfSnapshotForRender();
  const covers = await fetchBookshelfCovers(snapshot.selection, snapshot.funFact);
  const screenshot = await screenshotBookshelf(covers);
  const dithered = ditherScreenshotData(screenshot);

  return pack4ColorEinkBitmap(dithered, EINK_ROTATION);
}

async function generateRecentlyReadHash(): Promise<string> {
  const snapshot = await createBookshelfSnapshot();

  return snapshot.hash;
}

async function getBookshelfSnapshotForRender(): Promise<BookshelfSnapshot> {
  if (
    latestBookshelfSnapshot &&
    Date.now() - latestBookshelfSnapshot.createdAt <= BOOKSHELF_SNAPSHOT_TTL_MS
  ) {
    return latestBookshelfSnapshot;
  }

  return createBookshelfSnapshot();
}

async function createBookshelfSnapshot(): Promise<BookshelfSnapshot> {
  const books = await fetchBookshelfBooks();
  const selection = selectBookshelfBooks(books);
  const funFact = selection.currentlyReading
    ? resolvedLunaFunFacts.get(
        getLunaFunFactCacheKey(selection.currentlyReading),
      ) ?? LUNA_FALLBACK_FACT
    : undefined;
  const snapshot = buildBookshelfSnapshot(selection, funFact);

  latestBookshelfSnapshot = snapshot;
  return snapshot;
}

function buildBookshelfSnapshot(
  selection: BookshelfSelection,
  funFact: string | undefined,
): BookshelfSnapshot {
  return {
    selection,
    selectionKey: hashSelection(selection),
    funFact,
    hash: hashBookshelfSelection(selection, funFact),
    createdAt: Date.now(),
  };
}

function hashSelection(selection: BookshelfSelection): string {
  return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
}

export function hashBookIds(bookIds: number[]): string {
  return createHash("sha256").update(JSON.stringify(bookIds)).digest("hex");
}

export function hashBookshelfSelection(
  selection: BookshelfSelection,
  funFact = selection.currentlyReading ? LUNA_FALLBACK_FACT : undefined,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: RENDER_VERSION,
        rotation: EINK_ROTATION,
        luna: {
          enabled: LUNA_ENABLED,
          funFact: funFact ?? null,
          model: OPENROUTER_MODEL,
          promptVersion: LUNA_PROMPT_VERSION,
          tools: ["bookorbit:epub:progress-gated-agent:v1"],
        },
        currentlyReading: selection.currentlyReading ?? null,
        recentlyRead: selection.recentlyRead,
      }),
    )
    .digest("hex");
}

async function fetchBookshelfBooks(): Promise<BookshelfBooks> {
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
      query: BOOKSHELF_QUERY,
    }),
    signal: AbortSignal.timeout(HARDCOVER_REQUEST_TIMEOUT_MS),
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

  return {
    currentlyReading:
      result.data?.me?.flatMap((me) => me.currently_reading ?? []) ?? [],
    recentlyRead: result.data?.me?.flatMap((me) => me.recently_read ?? []) ?? [],
  };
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

function sortByMostRecentUpdate(books: HardcoverUserBook[]): HardcoverUserBook[] {
  return books
    .map((book, index) => ({
      book,
      index,
      updatedAt: parseTimestamp(book.updated_at),
    }))
    .sort((left, right) => right.updatedAt - left.updatedAt || left.index - right.index)
    .map(({ book }) => book);
}

function parseTimestamp(value: string | null | undefined): number {
  const timestamp = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp;
}

function toGridBook(
  book: HardcoverUserBook,
  requireImage: boolean,
): GridBook | undefined {
  const bookId = book.book?.id;
  const pageCount = firstPositiveInteger(book.edition?.pages, book.book?.pages);
  const latestRead = book.user_book_reads?.[0];
  const progressPages = toNonNegativeInteger(latestRead?.progress_pages);
  const progressPercent = calculateProgressPercent(
    latestRead?.progress,
    progressPages,
    pageCount,
  );
  const imageUrls = [book.edition?.image?.url, book.book?.image?.url]
    .flatMap((url) => {
      const trimmed = url?.trim();
      return trimmed ? [trimmed] : [];
    })
    .filter((url, index, urls) => urls.indexOf(url) === index);

  if (bookId === undefined || (requireImage && imageUrls.length === 0)) {
    return undefined;
  }

  return {
    bookId,
    title: book.edition?.title ?? book.book?.title ?? "Untitled",
    description: normalizeBookDescription(book.book?.description),
    contributorNames: extractContributorNames(book.book?.cached_contributors),
    pageCount,
    progressPages,
    progressPercent,
    releaseYear: firstPositiveInteger(
      book.edition?.release_year,
      book.book?.release_year,
    ),
    imageUrls,
  };
}

function firstPositiveInteger(
  ...values: Array<number | null | undefined>
): number | undefined {
  return values.find(
    (value): value is number =>
      typeof value === "number" && Number.isInteger(value) && value > 0,
  );
}

function toNonNegativeInteger(value: number | null | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return Math.round(value);
}

export function calculateProgressPercent(
  progress: number | null | undefined,
  progressPages: number | undefined,
  pageCount: number | undefined,
): number | undefined {
  let percent: number | undefined;

  if (typeof progress === "number" && Number.isFinite(progress) && progress >= 0) {
    percent = progress;
  } else if (progressPages !== undefined && pageCount !== undefined) {
    percent = (progressPages / pageCount) * 100;
  }

  if (percent === undefined) {
    return undefined;
  }

  const clamped = Math.min(100, Math.max(0, percent));
  return Math.round(clamped * 100) / 100;
}

export function normalizeBookDescription(
  description: string | null | undefined,
): string | undefined {
  if (!description?.trim()) {
    return undefined;
  }

  const withoutMarkup = description
    .replace(/<\s*br\s*\/?>/giu, " ")
    .replace(/<\s*\/p\s*>/giu, " ")
    .replace(/<[^>]*>/gu, " ");
  const decoded = decodeHtmlEntities(withoutMarkup)
    .replace(/\s+/gu, " ")
    .replace(/\s+([,.;:!?])/gu, "$1")
    .trim();

  return decoded || undefined;
}

export function extractContributorNames(value: unknown): string[] {
  const names: string[] = [];

  collectContributorNames(value, names);
  return names.filter(
    (name, index) => name.length > 0 && names.indexOf(name) === index,
  );
}

function collectContributorNames(value: unknown, names: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectContributorNames(item, names);
    }
    return;
  }

  if (!value || typeof value !== "object") {
    return;
  }

  const record = value as Record<string, unknown>;
  const author = record.author;

  if (author && typeof author === "object") {
    const authorName = (author as Record<string, unknown>).name;
    if (typeof authorName === "string" && authorName.trim()) {
      names.push(authorName.trim());
    }
  } else if (typeof record.name === "string" && record.name.trim()) {
    names.push(record.name.trim());
  }
}

export function selectBookshelfBooks(books: BookshelfBooks): BookshelfSelection {
  const currentlyReading = sortByMostRecentUpdate(books.currentlyReading)
    .map((book) => toGridBook(book, false))
    .find((book) => book !== undefined);
  const recentlyRead = sortByMostRecentRead(books.recentlyRead)
    .flatMap((book) => {
      const gridBook = toGridBook(book, true);
      return gridBook ? [gridBook] : [];
    })
    .slice(0, RECENT_GRID_SIZE);

  return {
    currentlyReading,
    recentlyRead,
  };
}

async function fetchCoverImages(books: GridBook[]): Promise<Cover[]> {
  return Promise.all(
    books.map(async (book) => {
      for (const imageUrl of book.imageUrls) {
        try {
          const dataUrl = await fetchImageAsDataUrl(imageUrl);
          return {
            ...book,
            imageUrl,
            dataUrl,
          };
        } catch (error) {
          console.warn(`Could not fetch cover image ${imageUrl}: ${toErrorMessage(error)}`);
        }
      }

      // Preserve the featured book/cell when no cover is available. The
      // featured renderer will show its title as a fallback.
      return {
        ...book,
        imageUrl: book.imageUrls[0],
      };
    }),
  );
}

async function fetchBookshelfCovers(
  selection: BookshelfSelection,
  funFact: string | undefined,
): Promise<BookshelfCovers> {
  const books = [
    ...(selection.currentlyReading ? [selection.currentlyReading] : []),
    ...selection.recentlyRead,
  ];
  const covers = await fetchCoverImages(books);

  return {
    currentlyReading: selection.currentlyReading
      ? {
          ...covers[0],
          funFact: funFact ?? LUNA_FALLBACK_FACT,
        }
      : undefined,
    recentlyRead: selection.currentlyReading ? covers.slice(1) : covers,
  };
}

async function startAiRefreshJob(): Promise<void> {
  if (!LUNA_ENABLED) {
    console.warn(
      "Luna recaps are disabled; configure OpenRouter and BookOrbit credentials",
    );
    return;
  }

  await loadLunaRecapCache();
  void runScheduledAiRefresh();
  lunaRefreshTimer = setInterval(() => {
    void runScheduledAiRefresh();
  }, LUNA_REFRESH_INTERVAL_MS);
}

async function runScheduledAiRefresh(): Promise<void> {
  if (!LUNA_ENABLED) {
    return;
  }

  if (scheduledLunaRefresh) {
    return scheduledLunaRefresh;
  }

  scheduledLunaRefresh = (async () => {
    try {
      const books = await fetchBookshelfBooks();
      await refreshLunaForSelection(selectBookshelfBooks(books));
    } catch (error) {
      console.warn(`Could not refresh Luna recap: ${toErrorMessage(error)}`);
    } finally {
      scheduledLunaRefresh = undefined;
    }
  })();

  return scheduledLunaRefresh;
}

async function refreshLunaForSelection(
  selection: BookshelfSelection,
): Promise<void> {
  const book = selection.currentlyReading;

  if (!book) {
    return;
  }

  const fact = await getLunaFunFact(book);

  if (!fact) {
    return;
  }

  console.log("Luna story-so-far recap refresh completed");

  const selectionKey = hashSelection(selection);

  if (
    !latestBookshelfSnapshot ||
    latestBookshelfSnapshot.selectionKey === selectionKey
  ) {
    latestBookshelfSnapshot = buildBookshelfSnapshot(selection, fact);
  }
}

function getLunaFunFactCacheKey(book: GridBook): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        model: OPENROUTER_MODEL,
        promptVersion: LUNA_PROMPT_VERSION,
        bookId: book.bookId,
        title: book.title,
        contributorNames: book.contributorNames,
        description: book.description ?? null,
        pageCount: book.pageCount ?? null,
        progressPercent: book.progressPercent ?? null,
      }),
    )
    .digest("hex");
}

async function getLunaFunFact(book: GridBook): Promise<string | undefined> {
  if (
    !OPENROUTER_API_KEY ||
    !BOOKORBIT_OPDS_URL ||
    !BOOKORBIT_OPDS_USERNAME ||
    !BOOKORBIT_OPDS_PASSWORD
  ) {
    return undefined;
  }

  const cacheKey = getLunaFunFactCacheKey(book);
  const cached = lunaFunFactCache.get(cacheKey);

  if (cached) {
    return cached;
  }

  let request: Promise<string | undefined>;
  request = requestLunaRecap(book, OPENROUTER_API_KEY, cacheKey)
    .then(async (fact) => {
      resolvedLunaFunFacts.set(cacheKey, fact);
      await persistLunaRecapCache().catch((error) => {
        console.warn(`Could not persist Luna recap cache: ${toErrorMessage(error)}`);
      });
      return fact;
    })
    .catch((error) => {
      console.warn(`Could not generate Luna recap: ${toErrorMessage(error)}`);
      setTimeout(() => {
        if (lunaFunFactCache.get(cacheKey) === request) {
          lunaFunFactCache.delete(cacheKey);
        }
      }, LUNA_FAILURE_CACHE_MS);
      return undefined;
    });

  if (lunaFunFactCache.size >= 32) {
    const oldestKey = lunaFunFactCache.keys().next().value as string | undefined;
    if (oldestKey) {
      lunaFunFactCache.delete(oldestKey);
      resolvedLunaFunFacts.delete(oldestKey);
    }
  }
  lunaFunFactCache.set(cacheKey, request);
  return request;
}

async function loadLunaRecapCache(): Promise<void> {
  if (lunaCacheLoaded) {
    return;
  }
  lunaCacheLoaded = true;

  try {
    const parsed = JSON.parse(await readFile(LUNA_CACHE_PATH, "utf8")) as {
      version?: number;
      entries?: Array<[string, string]>;
    };
    if (parsed.version !== LUNA_PROMPT_VERSION || !Array.isArray(parsed.entries)) {
      return;
    }

    for (const entry of parsed.entries.slice(-32)) {
      if (
        Array.isArray(entry) &&
        typeof entry[0] === "string" &&
        /^[a-f\d]{64}$/u.test(entry[0]) &&
        typeof entry[1] === "string" &&
        entry[1].length <= 480
      ) {
        resolvedLunaFunFacts.set(entry[0], entry[1]);
        lunaFunFactCache.set(entry[0], Promise.resolve(entry[1]));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Could not load Luna recap cache: ${toErrorMessage(error)}`);
    }
  }
}

async function persistLunaRecapCache(): Promise<void> {
  const entries = [...resolvedLunaFunFacts.entries()].slice(-32);
  const temporaryPath = `${LUNA_CACHE_PATH}.${process.pid}.tmp`;
  await mkdir(dirname(LUNA_CACHE_PATH), { recursive: true });
  await writeFile(
    temporaryPath,
    `${JSON.stringify({ version: LUNA_PROMPT_VERSION, entries })}\n`,
    { mode: 0o600 },
  );
  await rename(temporaryPath, LUNA_CACHE_PATH);
}

async function requestLunaRecap(
  book: GridBook,
  apiKey: string,
  cacheKey: string,
): Promise<string> {
  return generateLunaRecap(book, {
    openRouterApiKey: apiKey,
    openRouterModel: OPENROUTER_MODEL,
    openRouterEndpoint: OPENROUTER_CHAT_COMPLETIONS_ENDPOINT,
    openRouterAppTitle: Bun.env.OPENROUTER_APP_TITLE?.trim() || "e-bookshelf",
    openRouterSiteUrl: Bun.env.OPENROUTER_SITE_URL?.trim(),
    bookOrbitOpdsUrl: BOOKORBIT_OPDS_URL!,
    bookOrbitUsername: BOOKORBIT_OPDS_USERNAME!,
    bookOrbitPassword: BOOKORBIT_OPDS_PASSWORD!,
    requestTimeoutMs: Math.max(
      OPENROUTER_REQUEST_TIMEOUT_MS,
      BOOKORBIT_REQUEST_TIMEOUT_MS,
    ),
    seed: Number.parseInt(cacheKey.slice(0, 8), 16) % 2_147_483_647,
  });
}

async function fetchImageAsDataUrl(imageUrl: string): Promise<string> {
  const response = await fetch(imageUrl, {
    signal: AbortSignal.timeout(COVER_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Cover image returned ${response.status} ${response.statusText}`);
  }

  const contentType = safeImageContentType(
    response.headers.get("Content-Type"),
    imageUrl,
  );
  const imageBuffer = Buffer.from(await response.arrayBuffer());

  return `data:${contentType};base64,${imageBuffer.toString("base64")}`;
}

async function screenshotBookshelf(covers: BookshelfCovers): Promise<Buffer> {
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
      await Promise.all([
        document.fonts.ready,
        ...Array.from(document.images, (image) =>
          image.decode().catch(() => undefined),
        ),
      ]);
    });

    await page.evaluate(fitRecapText, RECAP_TEXT_FIT_OPTIONS);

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

type RecapTextFitOptions = {
  maximumFontSizePx: number;
  minimumFontSizePx: number;
  fontSizeStepPx: number;
  layoutTolerancePx: number;
};

export type RecapTextFitResult = {
  fontSizePx: number;
  truncated: boolean;
};

export async function fitRecapText(
  options: RecapTextFitOptions,
): Promise<RecapTextFitResult | undefined> {
  await document.fonts.ready;

  const recap = document.querySelector<HTMLElement>(".story-recap");
  const details = recap?.closest<HTMLElement>(".featured-details");
  const metadata = details?.querySelector<HTMLElement>(".book-meta");

  if (!recap || !details || !metadata) {
    return undefined;
  }

  const originalText = recap.textContent ?? "";
  const applyRecap = (text: string, fontSizePx: number): void => {
    recap.textContent = text;
    recap.style.fontSize = `${fontSizePx}px`;
    recap.style.display = "block";
    recap.style.flex = "0 0 auto";
    recap.style.overflow = "visible";
    recap.style.setProperty("-webkit-line-clamp", "unset");
  };

  const layoutFits = (): boolean => {
    const detailsStyle = getComputedStyle(details);
    const detailsBounds = details.getBoundingClientRect();
    const contentBottom =
      detailsBounds.bottom -
      Number.parseFloat(detailsStyle.borderBottomWidth) -
      Number.parseFloat(detailsStyle.paddingBottom);
    const metadataFits =
      metadata.getBoundingClientRect().bottom <=
      contentBottom + options.layoutTolerancePx;
    const recapFitsHorizontally =
      recap.scrollWidth <= recap.clientWidth + options.layoutTolerancePx;

    return metadataFits && recapFitsHorizontally;
  };

  const candidateCount = Math.floor(
    (options.maximumFontSizePx - options.minimumFontSizePx) /
      options.fontSizeStepPx,
  );

  for (let index = 0; index <= candidateCount; index++) {
    const fontSizePx =
      options.maximumFontSizePx - index * options.fontSizeStepPx;
    applyRecap(originalText, fontSizePx);

    if (layoutFits()) {
      recap.dataset.fittedFontSize = String(fontSizePx);
      recap.dataset.truncated = "false";
      recap.removeAttribute("aria-label");
      return { fontSizePx, truncated: false };
    }
  }

  const codePoints = Array.from(originalText);
  let longestFittingLength = 0;
  let lowerBound = 0;
  let upperBound = codePoints.length;

  while (lowerBound <= upperBound) {
    const candidateLength = Math.floor((lowerBound + upperBound) / 2);
    const candidateText =
      candidateLength === codePoints.length
        ? originalText
        : `${codePoints.slice(0, candidateLength).join("").trimEnd()}…`;
    applyRecap(candidateText, options.minimumFontSizePx);

    if (layoutFits()) {
      longestFittingLength = candidateLength;
      lowerBound = candidateLength + 1;
    } else {
      upperBound = candidateLength - 1;
    }
  }

  const fittedPrefix = codePoints
    .slice(0, longestFittingLength)
    .join("")
    .trimEnd();
  const finalWhitespace = fittedPrefix.lastIndexOf(" ");
  const wordSafePrefix =
    finalWhitespace >= Math.floor(fittedPrefix.length * 0.7)
      ? fittedPrefix.slice(0, finalWhitespace).trimEnd()
      : fittedPrefix;
  const truncated = longestFittingLength < codePoints.length;
  const fittedText = truncated ? `${wordSafePrefix}…` : originalText;
  applyRecap(fittedText, options.minimumFontSizePx);
  recap.dataset.fittedFontSize = String(options.minimumFontSizePx);
  recap.dataset.truncated = String(truncated);
  if (truncated) {
    recap.setAttribute("aria-label", originalText);
  } else {
    recap.removeAttribute("aria-label");
  }

  return { fontSizePx: options.minimumFontSizePx, truncated };
}

function ditherScreenshot(screenshot: Buffer): Buffer {
  return PNG.sync.write(ditherScreenshotData(screenshot));
}

export function ditherScreenshotData(screenshot: Buffer): PNG {
  const png = PNG.sync.read(screenshot);
  const quantizer = new RgbQuant({
    colors: DITHER_PALETTE.length,
    dithKern: "Atkinson",
    dithSerp: false,
    palette: DITHER_PALETTE,
    reIndex: false,
    useCache: false,
  });
  const imageData = toImageDataLike(png);
  const reduced = quantizer.reduce(imageData, 1, "Atkinson", false);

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

export function renderBookshelfHtml(covers: BookshelfCovers): string {
  const cells = Array.from({ length: RECENT_GRID_SIZE }, (_, index) => {
    const cover = covers.recentlyRead[index];

    if (!cover?.dataUrl) {
      return '<div class="recent-cell" aria-hidden="true"></div>';
    }

    return `
      <div class="recent-cell">
        <img src="${escapeHtml(cover.dataUrl)}" alt="${escapeHtml(cover.title)}" />
      </div>
    `;
  }).join("");
  const featuredCover = covers.currentlyReading;
  const featuredImage = featuredCover?.dataUrl
    ? `<img src="${escapeHtml(featuredCover.dataUrl)}" alt="${escapeHtml(featuredCover.title)}" />`
    : featuredCover
      ? `<div class="cover-placeholder" role="img" aria-label="${escapeHtml(featuredCover.title)}"><span>${escapeHtml(featuredCover.title)}</span></div>`
      : '<div aria-hidden="true"></div>';
  const primaryMetric =
    featuredCover?.releaseYear ??
    featuredCover?.pageCount ??
    featuredCover?.progressPages;
  const primaryMetricLabel = featuredCover?.releaseYear !== undefined
    ? "Release year"
    : featuredCover?.pageCount !== undefined
      ? "Page count"
      : "Current page";
  const progress =
    featuredCover?.progressPercent === undefined
      ? "—"
      : `${Math.round(featuredCover.progressPercent)}%`;
  const featured = featuredCover
    ? `
      <div class="featured-cover">${featuredImage}</div>
      <div class="featured-details">
        <h3 class="copy-title">Recent Recap</h3>
        <p class="story-recap">${escapeHtml(featuredCover.funFact ?? LUNA_FALLBACK_FACT)}</p>
        <div class="book-meta">
          <span aria-label="${primaryMetricLabel}">${primaryMetric ?? "—"}</span>
          <svg class="meta-mark" viewBox="0 0 16 18" aria-hidden="true">
            <path d="M8 1.25C6.4 4.1 3.1 7.4 3.1 10.75a4.9 4.9 0 0 0 9.8 0C12.9 7.4 9.6 4.1 8 1.25Z" fill="currentColor" />
          </svg>
          <span aria-label="Reading progress">${progress}</span>
        </div>
      </div>
    `
    : '<div class="featured-empty" aria-hidden="true"></div>';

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
            position: relative;
          }

          .bookshelf {
            position: relative;
            left: -9px;
            width: ${VIEWPORT_WIDTH}px;
            height: ${VIEWPORT_HEIGHT}px;
            display: grid;
            grid-template-rows: 42px 390px 42px minmax(0, 1fr);
            padding: 10px 18px 16px;
          }

          .section-title {
            min-width: 0;
            display: grid;
            grid-template-columns: minmax(12px, 1fr) auto minmax(12px, 1fr);
            align-items: center;
            gap: 12px;
            margin: 0;
            color: #000000;
            font-family: Georgia, "Liberation Serif", serif;
            font-size: 23px;
            font-style: italic;
            font-weight: 700;
            letter-spacing: 1.2px;
            line-height: 1;
            white-space: nowrap;
          }

          .section-title::before,
          .section-title::after {
            content: "";
            border-top: 2px solid #000000;
          }

          .featured {
            min-width: 0;
            min-height: 0;
            display: grid;
            grid-template-columns: 228px minmax(0, 1fr);
            align-items: stretch;
            gap: 16px;
            overflow: hidden;
            padding: 8px 10px 12px;
            border-radius: 18px;
            background: linear-gradient(
              to bottom,
              #000000 0%,
              #000000 12%,
              #ffffff 100%
            );
          }

          .featured-cover {
            min-width: 0;
            min-height: 0;
            display: flex;
            align-items: center;
            justify-content: center;
          }

          .featured-cover img {
            width: 228px;
            height: 100%;
            border: 2px solid #ffffff;
          }

          .featured-details {
            min-width: 0;
            min-height: 0;
            display: flex;
            flex-direction: column;
            margin: 4px -4px 4px -6px;
            padding: 9px 6px 6px;
            border: 3px solid #000000;
            border-radius: 16px;
            background: #ffffff;
            color: #000000;
            font-family: Arial, "Liberation Sans", sans-serif;
          }

          .story-recap {
            display: block;
            flex: 0 0 auto;
            margin: 0;
            overflow: visible;
            overflow-wrap: anywhere;
            font-size: ${RECAP_TEXT_FIT_OPTIONS.maximumFontSizePx}px;
            line-height: 1.18;
          }

          .copy-title {
            flex: 0 0 auto;
            margin: 4px 0 10px;
            font-size: 16px;
            font-weight: 700;
            line-height: 1;
          }

          .book-meta {
            flex: 0 0 auto;
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-top: auto;
            font-size: 18px;
            line-height: 1;
          }

          .meta-mark {
            display: block;
            width: 13px;
            height: 15px;
            color: #000000;
          }

          .featured-empty {
            grid-column: 1 / -1;
          }

          .recent-grid {
            min-width: 0;
            min-height: 0;
            display: grid;
            grid-template-columns: repeat(${GRID_COLUMNS}, 1fr);
            grid-template-rows: repeat(${RECENT_GRID_ROWS}, 1fr);
          }

          .recent-cell {
            min-width: 0;
            min-height: 0;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 8px 10px;
          }

          img {
            display: block;
            width: 100%;
            height: 100%;
            object-fit: contain;
            image-rendering: auto;
          }

          .cover-placeholder {
            width: 210px;
            height: 344px;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
            border: 4px solid #000000;
            color: #000000;
            font-family: Georgia, "Liberation Serif", serif;
            font-size: 24px;
            font-style: italic;
            font-weight: 700;
            line-height: 1.15;
            text-align: center;
            overflow: hidden;
          }

          .cover-placeholder span {
            display: -webkit-box;
            overflow: hidden;
            -webkit-box-orient: vertical;
            -webkit-line-clamp: 10;
          }
        </style>
      </head>
      <body>
        <main class="bookshelf">
          <h1 class="section-title">Currently Reading</h1>
          <div class="featured">${featured}</div>
          <h2 class="section-title">Recently Read</h2>
          <div class="recent-grid">${cells}</div>
        </main>
      </body>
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

  if (pathname.endsWith(".gif")) {
    return "image/gif";
  }

  if (pathname.endsWith(".avif")) {
    return "image/avif";
  }

  return "image/jpeg";
}

function safeImageContentType(headerValue: string | null, imageUrl: string): string {
  const contentType = headerValue?.split(";", 1)[0]?.trim().toLowerCase();

  if (
    contentType === "image/jpeg" ||
    contentType === "image/png" ||
    contentType === "image/webp" ||
    contentType === "image/gif" ||
    contentType === "image/avif"
  ) {
    return contentType;
  }

  return inferImageContentType(imageUrl);
}

function decodeHtmlEntities(value: string): string {
  const namedEntities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    hellip: "…",
    ldquo: "“",
    lsquo: "‘",
    lt: "<",
    mdash: "—",
    ndash: "–",
    nbsp: " ",
    quot: '"',
    rdquo: "”",
    rsquo: "’",
  };

  return value.replace(
    /&(#x[\da-f]+|#\d+|[a-z][\da-z]+);/giu,
    (entity, encoded: string) => {
      if (encoded.startsWith("#")) {
        const hexadecimal = encoded[1]?.toLowerCase() === "x";
        const digits = encoded.slice(hexadecimal ? 2 : 1);
        const codePoint = Number.parseInt(digits, hexadecimal ? 16 : 10);

        if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
          return String.fromCodePoint(codePoint);
        }
        return entity;
      }

      return namedEntities[encoded.toLowerCase()] ?? entity;
    },
  );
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
  if (lunaRefreshTimer) {
    clearInterval(lunaRefreshTimer);
    lunaRefreshTimer = undefined;
  }
  const browser = await browserPromise?.catch(() => undefined);
  await browser?.close();
}

process.on("SIGINT", () => {
  closeBrowser().finally(() => process.exit(0));
});

process.on("SIGTERM", () => {
  closeBrowser().finally(() => process.exit(0));
});
