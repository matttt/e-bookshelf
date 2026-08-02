import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  fetchBookshelfBooks,
  selectBookshelfBooks,
  type BookshelfSelection,
  type GridBook,
} from "./bookshelf";
import { generateLunaRecap } from "./luna-recap";

const DEFAULT_OPENROUTER_MODEL = "openai/gpt-5.6-luna";
export const OPENROUTER_MODEL =
  Bun.env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
const OPENROUTER_API_KEY =
  Bun.env.OPENROUTER_API_KEY?.trim() || Bun.env.APIROUTER_API_TOKEN?.trim();
const BOOKORBIT_OPDS_URL = Bun.env.BOOKORBIT_OPDS_URL?.trim();
const BOOKORBIT_OPDS_USERNAME = Bun.env.BOOKORBIT_OPDS_USERNAME?.trim();
const BOOKORBIT_OPDS_PASSWORD = Bun.env.BOOKORBIT_OPDS_PASSWORD?.trim();

export const LUNA_ENABLED = Boolean(
  OPENROUTER_API_KEY &&
    BOOKORBIT_OPDS_URL &&
    BOOKORBIT_OPDS_USERNAME &&
    BOOKORBIT_OPDS_PASSWORD,
);
export const LUNA_PROMPT_VERSION = 7;
export const LUNA_FALLBACK_RECAP =
  "Luna couldn’t prepare the story-so-far recap yet.";
export const LUNA_RENDER_TOOLS = [
  "bookorbit:epub:progress-gated-agent:v1",
] as const;

const OPENROUTER_CHAT_COMPLETIONS_ENDPOINT =
  "https://openrouter.ai/api/v1/chat/completions";
const LUNA_FAILURE_CACHE_MS = 10 * 60 * 1_000;
const LUNA_CACHE_PATH =
  Bun.env.LUNA_CACHE_PATH?.trim() ||
  join(tmpdir(), "e-bookshelf-luna-recaps-v7.json");
const OPENROUTER_REQUEST_TIMEOUT_MS = 45_000;
const BOOKORBIT_REQUEST_TIMEOUT_MS = 30_000;
const configuredLunaRefreshMinutes = Number(
  Bun.env.LUNA_REFRESH_INTERVAL_MINUTES ?? 60,
);
const LUNA_REFRESH_INTERVAL_MS =
  (Number.isFinite(configuredLunaRefreshMinutes) &&
  configuredLunaRefreshMinutes >= 5
    ? configuredLunaRefreshMinutes
    : 60) * 60_000;

const lunaRecapCache = new Map<string, Promise<string | undefined>>();
const resolvedLunaRecaps = new Map<string, string>();
let lunaRefreshTimer: ReturnType<typeof setInterval> | undefined;
let scheduledLunaRefresh: Promise<void> | undefined;
let lunaCacheLoaded = false;

export type LunaRefreshListener = (
  selection: BookshelfSelection,
  recap: string,
) => void;

export function getResolvedLunaRecap(book: GridBook): string | undefined {
  return resolvedLunaRecaps.get(getLunaRecapCacheKey(book));
}

export async function startLunaRefreshJob(
  onRefreshed: LunaRefreshListener,
): Promise<void> {
  if (!LUNA_ENABLED) {
    console.warn(
      "Luna recaps are disabled; configure OpenRouter and BookOrbit credentials",
    );
    return;
  }

  await loadLunaRecapCache();
  void runScheduledLunaRefresh(onRefreshed);
  lunaRefreshTimer = setInterval(() => {
    void runScheduledLunaRefresh(onRefreshed);
  }, LUNA_REFRESH_INTERVAL_MS);
}

export function stopLunaRefreshJob(): void {
  if (lunaRefreshTimer) {
    clearInterval(lunaRefreshTimer);
    lunaRefreshTimer = undefined;
  }
}

async function runScheduledLunaRefresh(
  onRefreshed: LunaRefreshListener,
): Promise<void> {
  if (!LUNA_ENABLED) {
    return;
  }

  if (scheduledLunaRefresh) {
    return scheduledLunaRefresh;
  }

  scheduledLunaRefresh = (async () => {
    try {
      const books = await fetchBookshelfBooks();
      await refreshLunaForSelection(selectBookshelfBooks(books), onRefreshed);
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
  onRefreshed: LunaRefreshListener,
): Promise<void> {
  const book = selection.currentlyReading;

  if (!book) {
    return;
  }

  const recap = await getLunaRecap(book);

  if (!recap) {
    return;
  }

  console.log("Luna story-so-far recap refresh completed");
  onRefreshed(selection, recap);
}

function getLunaRecapCacheKey(book: GridBook): string {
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

async function getLunaRecap(book: GridBook): Promise<string | undefined> {
  if (
    !OPENROUTER_API_KEY ||
    !BOOKORBIT_OPDS_URL ||
    !BOOKORBIT_OPDS_USERNAME ||
    !BOOKORBIT_OPDS_PASSWORD
  ) {
    return undefined;
  }

  const cacheKey = getLunaRecapCacheKey(book);
  const cached = lunaRecapCache.get(cacheKey);

  if (cached) {
    return cached;
  }

  let request: Promise<string | undefined>;
  request = requestLunaRecap(book, OPENROUTER_API_KEY, cacheKey)
    .then(async (recap) => {
      resolvedLunaRecaps.set(cacheKey, recap);
      await persistLunaRecapCache().catch((error) => {
        console.warn(
          `Could not persist Luna recap cache: ${toErrorMessage(error)}`,
        );
      });
      return recap;
    })
    .catch((error) => {
      console.warn(`Could not generate Luna recap: ${toErrorMessage(error)}`);
      setTimeout(() => {
        if (lunaRecapCache.get(cacheKey) === request) {
          lunaRecapCache.delete(cacheKey);
        }
      }, LUNA_FAILURE_CACHE_MS);
      return undefined;
    });

  if (lunaRecapCache.size >= 32) {
    const oldestKey = lunaRecapCache.keys().next().value as string | undefined;
    if (oldestKey) {
      lunaRecapCache.delete(oldestKey);
      resolvedLunaRecaps.delete(oldestKey);
    }
  }
  lunaRecapCache.set(cacheKey, request);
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
        entry[1].length <= 250
      ) {
        resolvedLunaRecaps.set(entry[0], entry[1]);
        lunaRecapCache.set(entry[0], Promise.resolve(entry[1]));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Could not load Luna recap cache: ${toErrorMessage(error)}`);
    }
  }
}

async function persistLunaRecapCache(): Promise<void> {
  const entries = [...resolvedLunaRecaps.entries()].slice(-32);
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

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
