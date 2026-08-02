import { createHash } from "node:crypto";
import {
  fetchBookshelfBooks,
  selectBookshelfBooks,
  type BookshelfSelection,
} from "./bookshelf";
import {
  getResolvedLunaRecap,
  LUNA_ENABLED,
  LUNA_FALLBACK_RECAP,
  LUNA_PROMPT_VERSION,
  LUNA_RENDER_TOOLS,
  OPENROUTER_MODEL,
  startLunaRefreshJob,
  stopLunaRefreshJob,
} from "./luna-service";
import {
  EINK_ROTATION,
  renderBookshelfImage,
  renderBookshelfRawBitmap,
} from "./renderer";

const RENDER_VERSION = 15;
const BOOKSHELF_SNAPSHOT_TTL_MS = 2 * 60 * 1_000;

type BookshelfSnapshot = {
  selection: BookshelfSelection;
  selectionKey: string;
  recap?: string;
  hash: string;
  createdAt: number;
};

let latestBookshelfSnapshot: BookshelfSnapshot | undefined;

export async function generateRecentlyReadImage(): Promise<Buffer> {
  const snapshot = await getBookshelfSnapshotForRender();
  return renderBookshelfImage(snapshot.selection, snapshot.recap);
}

export async function generateRecentlyReadRawBitmap(): Promise<Uint8Array> {
  const snapshot = await getBookshelfSnapshotForRender();
  return renderBookshelfRawBitmap(snapshot.selection, snapshot.recap);
}

export async function generateRecentlyReadHash(): Promise<string> {
  const snapshot = await createBookshelfSnapshot();
  return snapshot.hash;
}

export function hashBookshelfSelection(
  selection: BookshelfSelection,
  recap = selection.currentlyReading ? LUNA_FALLBACK_RECAP : undefined,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: RENDER_VERSION,
        rotation: EINK_ROTATION,
        luna: {
          enabled: LUNA_ENABLED,
          funFact: recap ?? null,
          model: OPENROUTER_MODEL,
          promptVersion: LUNA_PROMPT_VERSION,
          tools: LUNA_RENDER_TOOLS,
        },
        currentlyReading: selection.currentlyReading ?? null,
        recentlyRead: selection.recentlyRead,
      }),
    )
    .digest("hex");
}

export function startRecentlyReadRefresh(): void {
  void startLunaRefreshJob((selection, recap) => {
    const selectionKey = hashSelection(selection);

    if (
      !latestBookshelfSnapshot ||
      latestBookshelfSnapshot.selectionKey === selectionKey
    ) {
      latestBookshelfSnapshot = buildBookshelfSnapshot(selection, recap);
    }
  });
}

export function stopRecentlyReadRefresh(): void {
  stopLunaRefreshJob();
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
  const recap = selection.currentlyReading
    ? getResolvedLunaRecap(selection.currentlyReading) ?? LUNA_FALLBACK_RECAP
    : undefined;
  const snapshot = buildBookshelfSnapshot(selection, recap);

  latestBookshelfSnapshot = snapshot;
  return snapshot;
}

function buildBookshelfSnapshot(
  selection: BookshelfSelection,
  recap: string | undefined,
): BookshelfSnapshot {
  return {
    selection,
    selectionKey: hashSelection(selection),
    recap,
    hash: hashBookshelfSelection(selection, recap),
    createdAt: Date.now(),
  };
}

function hashSelection(selection: BookshelfSelection): string {
  return createHash("sha256").update(JSON.stringify(selection)).digest("hex");
}
