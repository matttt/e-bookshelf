import { createHash } from "node:crypto";

const GRID_COLUMNS = 3;
const RECENT_GRID_ROWS = 4;
const RECENT_GRID_SIZE = GRID_COLUMNS * RECENT_GRID_ROWS;
const HARDCOVER_REQUEST_TIMEOUT_MS = 25_000;
const HARDCOVER_GRAPHQL_ENDPOINT =
  Bun.env.HARDCOVER_GRAPHQL_ENDPOINT ?? "https://api.hardcover.app/v1/graphql";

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

export function hashBookIds(bookIds: number[]): string {
  return createHash("sha256").update(JSON.stringify(bookIds)).digest("hex");
}

export async function fetchBookshelfBooks(): Promise<BookshelfBooks> {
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

function formatBearerToken(token: string): string {
  const trimmed = token.trim();
  return trimmed.toLowerCase().startsWith("bearer ") ? trimmed : `Bearer ${trimmed}`;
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
