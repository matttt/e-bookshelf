import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import { PNG } from "pngjs";
import puppeteer, { type Browser } from "puppeteer";
import type { BookshelfSelection, GridBook } from "./bookshelf";

export const VIEWPORT_WIDTH = 480;
export const VIEWPORT_HEIGHT = 1360;
export const EINK_WIDTH = 1360;
export const EINK_HEIGHT = 480;
const GRID_COLUMNS = 3;
const RECENT_GRID_ROWS = 4;
const RECENT_GRID_SIZE = GRID_COLUMNS * RECENT_GRID_ROWS;
export const RAW_PIXELS_PER_BYTE = 4;
export const RECAP_TEXT_FIT_OPTIONS = {
  maximumFontSizePx: 19,
  minimumFontSizePx: 10,
  fontSizeStepPx: 0.25,
  layoutTolerancePx: 1,
} as const;
const COVER_REQUEST_TIMEOUT_MS = 15_000;
const LUNA_FALLBACK_FACT = "Luna couldn’t prepare the story-so-far recap yet.";
export const EINK_ROTATION = parseEinkRotation(Bun.env.EINK_ROTATION);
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

let browserPromise: Promise<Browser> | undefined;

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

export type BookshelfCovers = {
  currentlyReading?: Cover;
  recentlyRead: Cover[];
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

export async function renderBookshelfImage(
  selection: BookshelfSelection,
  funFact: string | undefined,
): Promise<Buffer> {
  const covers = await fetchBookshelfCovers(selection, funFact);
  const screenshot = await screenshotBookshelf(covers);

  return ditherScreenshot(screenshot);
}

export async function renderBookshelfRawBitmap(
  selection: BookshelfSelection,
  funFact: string | undefined,
): Promise<Uint8Array> {
  const covers = await fetchBookshelfCovers(selection, funFact);
  const screenshot = await screenshotBookshelf(covers);
  const dithered = ditherScreenshotData(screenshot);

  return pack4ColorEinkBitmap(dithered, EINK_ROTATION);
}

export async function closeRenderer(): Promise<void> {
  const browser = await browserPromise?.catch(() => undefined);
  await browser?.close();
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
          <h2 class="section-title">Recently Finished</h2>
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
