import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { PNG } from "pngjs";
import {
  DITHER_PALETTE,
  calculateProgressPercent,
  ditherScreenshotData,
  extractContributorNames,
  hashBookIds,
  hashBookshelfSelection,
  normalizeBookDescription,
  pack4ColorEinkBitmap,
  renderBookshelfHtml,
  selectBookshelfBooks,
  type EinkRotation,
  type HardcoverUserBook,
} from "./index";

const SOURCE_WIDTH = 480;
const SOURCE_HEIGHT = 1360;
const EINK_WIDTH = 1360;
const EINK_HEIGHT = 480;
const COLORS = [
  [0, 0, 0],
  [255, 255, 255],
  [245, 195, 55],
  [117, 33, 20],
] as const;

describe("recently-read e-ink data", () => {
  test("hashes the ordered list of grid book IDs", () => {
    const bookIds = [42, 7, 101];
    const expected = createHash("sha256")
      .update(JSON.stringify(bookIds))
      .digest("hex");

    expect(hashBookIds(bookIds)).toBe(expected);
    expect(hashBookIds([...bookIds].reverse())).not.toBe(expected);
  });

  test("hashes the render version and every selected render descriptor", () => {
    const selection = {
      currentlyReading: {
        bookId: 42,
        title: "Featured",
        contributorNames: [],
        imageUrls: ["https://example.com/featured.jpg"],
      },
      recentlyRead: [
        {
          bookId: 7,
          title: "Recent",
          contributorNames: [],
          imageUrls: ["https://example.com/recent.jpg"],
        },
      ],
    };
    const expected = createHash("sha256")
      .update(
        JSON.stringify({
          version: 15,
          rotation: Bun.env.EINK_ROTATION || "clockwise",
          luna: {
            enabled: Boolean(
              (Bun.env.OPENROUTER_API_KEY?.trim() ||
                Bun.env.APIROUTER_API_TOKEN?.trim()) &&
                Bun.env.BOOKORBIT_OPDS_URL?.trim() &&
                Bun.env.BOOKORBIT_OPDS_USERNAME?.trim() &&
                Bun.env.BOOKORBIT_OPDS_PASSWORD?.trim(),
            ),
            funFact: "Luna couldn’t prepare the story-so-far recap yet.",
            model:
              Bun.env.OPENROUTER_MODEL?.trim() || "openai/gpt-5.6-luna",
            promptVersion: 7,
            tools: ["bookorbit:epub:progress-gated-agent:v1"],
          },
          currentlyReading: selection.currentlyReading,
          recentlyRead: selection.recentlyRead,
        }),
      )
      .digest("hex");

    expect(hashBookshelfSelection(selection)).toBe(expected);
    expect(
      hashBookshelfSelection({
        ...selection,
        currentlyReading: { ...selection.currentlyReading, title: "Changed" },
      }),
    ).not.toBe(expected);
    expect(
      hashBookshelfSelection({
        ...selection,
        currentlyReading: undefined,
      }),
    ).not.toBe(expected);
  });

  test("selects the newest current read even without art and twelve recent reads", () => {
    const currentlyReading: HardcoverUserBook[] = [
      makeBook(1, {
        updatedAt: "2026-07-30T12:00:00Z",
        editionCover: "https://example.com/old.jpg",
      }),
      makeBook(2, {
        updatedAt: "2026-08-01T12:00:00Z",
        bookCover: "https://example.com/fallback.jpg",
      }),
      makeBook(3, {
        updatedAt: "2026-08-02T12:00:00Z",
      }),
    ];
    const recentlyRead = Array.from({ length: 14 }, (_, index) =>
      makeBook(100 + index, {
        lastReadDate: `2026-07-${String(index + 1).padStart(2, "0")}`,
        editionCover: `https://example.com/${index}.jpg`,
      }),
    );
    const selection = selectBookshelfBooks({ currentlyReading, recentlyRead });

    expect(selection.currentlyReading).toEqual({
      bookId: 3,
      title: "Edition 3",
      description: undefined,
      contributorNames: [],
      pageCount: undefined,
      progressPages: undefined,
      progressPercent: undefined,
      releaseYear: undefined,
      imageUrls: [],
    });
    expect(selection.recentlyRead).toHaveLength(12);
    expect(selection.recentlyRead.map((book) => book.bookId)).toEqual([
      113, 112, 111, 110, 109, 108, 107, 106, 105, 104, 103, 102,
    ]);
  });

  test("falls back from an empty edition image URL to the book cover", () => {
    const selection = selectBookshelfBooks({
      currentlyReading: [
        makeBook(2, {
          updatedAt: "2026-08-01T12:00:00Z",
          editionCover: "   ",
          bookCover: "https://example.com/fallback.jpg",
        }),
      ],
      recentlyRead: [],
    });

    expect(selection.currentlyReading?.imageUrls).toEqual([
      "https://example.com/fallback.jpg",
    ]);
  });

  test("uses a finished-read date when it is newer than last_read_date", () => {
    const selection = selectBookshelfBooks({
      currentlyReading: [],
      recentlyRead: [
        makeBook(1, {
          lastReadDate: "2026-07-01",
          finishedAt: "2026-08-01",
          editionCover: "https://example.com/one.jpg",
        }),
        makeBook(2, {
          lastReadDate: "2026-07-31",
          editionCover: "https://example.com/two.jpg",
        }),
      ],
    });

    expect(selection.recentlyRead.map((book) => book.bookId)).toEqual([1, 2]);
  });

  test("selects Hardcover description, contributors, and reading progress", () => {
    const selection = selectBookshelfBooks({
      currentlyReading: [
        makeBook(4, {
          updatedAt: "2026-08-01T12:00:00Z",
          description: "<p>A strange &amp; wonderful <em>story</em>.</p>",
          contributorNames: ["Octavia Butler", "Octavia Butler"],
          editionPages: 500,
          progressPages: 200,
          releaseYear: 1993,
        }),
      ],
      recentlyRead: [],
    });

    expect(selection.currentlyReading).toMatchObject({
      description: "A strange & wonderful story.",
      contributorNames: ["Octavia Butler"],
      pageCount: 500,
      progressPages: 200,
      progressPercent: 40,
      releaseYear: 1993,
    });
  });

  test("normalizes Hardcover metadata", () => {
    expect(normalizeBookDescription("<p>One&nbsp;line<br>and &#x2014; more</p>")).toBe(
      "One line and — more",
    );
    expect(
      extractContributorNames([
        { author: { name: "Ursula K. Le Guin" } },
        { author: { name: "Ursula K. Le Guin" } },
      ]),
    ).toEqual(["Ursula K. Le Guin"]);
    expect(calculateProgressPercent(0.42, undefined, 300)).toBe(0.42);
    expect(calculateProgressPercent(undefined, 126, 300)).toBe(42);
  });

  test("renders the featured section before a four-row recent grid", () => {
    const recentCovers = Array.from({ length: 12 }, (_, index) => ({
      title: `Recent ${index}`,
      dataUrl: "data:image/png;base64,AA==",
    }));
    const html = renderBookshelfHtml({
      currentlyReading: {
        title: "Featured",
        description: "A Hardcover description & context.",
        releaseYear: 1958,
        progressPages: 10,
        progressPercent: 40,
        funFact: "Luna prepared this recap.",
        dataUrl: "data:image/png;base64,AA==",
      },
      recentlyRead: recentCovers,
    });

    expect(html).toContain("Currently Reading");
    expect(html).toContain("Recently Finished");
    expect(html).toContain("Recent Recap");
    expect(html).not.toContain(">Summary<");
    expect(html).not.toContain("Fun Fact");
    expect(html).not.toContain("A Hardcover description &amp; context.");
    expect(html).not.toContain('class="description"');
    expect(html).toContain("Luna prepared this recap.");
    expect(html).toContain("1958");
    expect(html).toContain("40%");
    expect(html).toContain('grid-template-columns: 228px minmax(0, 1fr)');
    expect(html).toContain("background: linear-gradient(");
    expect(html).toContain("border-radius: 16px");
    expect(html).toContain("border: 3px solid #000000");
    expect(html).toContain("border: 2px solid #ffffff");
    expect(html).toContain("flex: 0 0 auto");
    expect(html).toContain("overflow-wrap: anywhere");
    expect(html).toContain("font-size: 19px");
    expect(html).toContain("left: -9px");
    expect(html).toContain("grid-template-rows: repeat(4, 1fr)");
    expect(html.match(/class="recent-cell"/g)).toHaveLength(12);
    expect(html.indexOf("Featured")).toBeLessThan(html.indexOf("Recent 0"));
  });

  test("quantizes to the calibrated four colors without polluting blank background", () => {
    const source = new PNG({ width: 180, height: 360 });

    for (let y = 0; y < source.height; y++) {
      for (let x = 0; x < source.width; x++) {
        const rgbaIndex = (y * source.width + x) * 4;
        const isCover = y < 220 && x >= 20 && x < 160;
        source.data[rgbaIndex] = isCover ? (x * 3 + y) % 256 : 255;
        source.data[rgbaIndex + 1] = isCover ? (x + y * 2) % 256 : 255;
        source.data[rgbaIndex + 2] = isCover ? (x * 2 + y * 3) % 256 : 255;
        source.data[rgbaIndex + 3] = 255;
      }
    }

    const dithered = ditherScreenshotData(PNG.sync.write(source));
    const allowedColors = new Set(DITHER_PALETTE.map((color) => color.join(",")));
    let pollutedBackgroundPixels = 0;

    for (let y = 0; y < dithered.height; y++) {
      for (let x = 0; x < dithered.width; x++) {
        const rgbaIndex = (y * dithered.width + x) * 4;
        const color = [
          dithered.data[rgbaIndex],
          dithered.data[rgbaIndex + 1],
          dithered.data[rgbaIndex + 2],
        ];
        expect(allowedColors.has(color.join(","))).toBe(true);

        if (y >= 300 && color.some((channel) => channel !== 255)) {
          pollutedBackgroundPixels++;
        }
      }
    }

    expect(pollutedBackgroundPixels).toBe(0);
  });

  test.each(["clockwise", "counterclockwise"] as EinkRotation[])(
    "packs panel colors in the controller's %s scan order",
    (rotation) => {
      const source = new PNG({ width: SOURCE_WIDTH, height: SOURCE_HEIGHT });

      for (let y = 0; y < SOURCE_HEIGHT; y++) {
        for (let x = 0; x < SOURCE_WIDTH; x++) {
          const colorCode = (Math.floor(x / 120) + Math.floor(y / 340)) % COLORS.length;
          const [r, g, b] = COLORS[colorCode];
          const rgbaIndex = (y * SOURCE_WIDTH + x) * 4;
          source.data[rgbaIndex] = r;
          source.data[rgbaIndex + 1] = g;
          source.data[rgbaIndex + 2] = b;
          source.data[rgbaIndex + 3] = 255;
        }
      }

      const raw = pack4ColorEinkBitmap(source, rotation);
      expect(raw.byteLength).toBe((EINK_WIDTH * EINK_HEIGHT) / 4);

      for (let einkY = 0; einkY < EINK_HEIGHT; einkY++) {
        for (let einkX = 0; einkX < EINK_WIDTH; einkX++) {
          const sourceX =
            rotation === "clockwise" ? einkY : SOURCE_WIDTH - 1 - einkY;
          const sourceY =
            rotation === "clockwise" ? SOURCE_HEIGHT - 1 - einkX : einkX;
          const sourceRgbaIndex = (sourceY * SOURCE_WIDTH + sourceX) * 4;
          const expectedCode = COLORS.findIndex(
            ([r, g, b]) =>
              source.data[sourceRgbaIndex] === r &&
              source.data[sourceRgbaIndex + 1] === g &&
              source.data[sourceRgbaIndex + 2] === b,
          );
          const pixelIndex = einkY * EINK_WIDTH + einkX;
          const actualCode =
            (raw[Math.floor(pixelIndex / 4)] >> (6 - (pixelIndex % 4) * 2)) & 0x03;

          expect(actualCode).toBe(expectedCode);
        }
      }
    },
  );
});

function makeBook(
  id: number,
  options: {
    updatedAt?: string;
    lastReadDate?: string;
    finishedAt?: string;
    editionCover?: string;
    bookCover?: string;
    description?: string;
    contributorNames?: string[];
    editionPages?: number;
    progress?: number;
    progressPages?: number;
    releaseYear?: number;
  },
): HardcoverUserBook {
  return {
    id: id + 1_000,
    updated_at: options.updatedAt,
    last_read_date: options.lastReadDate,
    user_book_reads:
      options.finishedAt || options.progress !== undefined || options.progressPages !== undefined
        ? [
            {
              id: id + 2_000,
              finished_at: options.finishedAt,
              progress: options.progress,
              progress_pages: options.progressPages,
            },
          ]
        : [],
    book: {
      id,
      title: `Book ${id}`,
      description: options.description,
      release_year: options.releaseYear,
      cached_contributors: options.contributorNames?.map((name) => ({
        author: { name },
      })),
      image: options.bookCover ? { url: options.bookCover } : undefined,
    },
    edition: {
      id: id + 3_000,
      title: `Edition ${id}`,
      pages: options.editionPages,
      image: options.editionCover ? { url: options.editionCover } : undefined,
    },
  };
}
