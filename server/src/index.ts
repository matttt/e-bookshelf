export {
  calculateProgressPercent,
  extractContributorNames,
  hashBookIds,
  normalizeBookDescription,
  selectBookshelfBooks,
} from "./bookshelf";
export type {
  BookshelfBooks,
  BookshelfSelection,
  GridBook,
  HardcoverUserBook,
} from "./bookshelf";
export { hashBookshelfSelection } from "./recently-read";
export {
  DITHER_PALETTE,
  RECAP_TEXT_FIT_OPTIONS,
  ditherScreenshotData,
  fitRecapText,
  pack4ColorEinkBitmap,
  renderBookshelfHtml,
} from "./renderer";
export type { EinkRotation, RecapTextFitResult } from "./renderer";

import { startServer } from "./server";

if (import.meta.main) {
  startServer();
}
