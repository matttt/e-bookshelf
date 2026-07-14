import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { PNG } from "pngjs";
import { hashBookIds, pack4ColorEinkBitmap, type EinkRotation } from "./index";

const SOURCE_WIDTH = 480;
const SOURCE_HEIGHT = 1360;
const EINK_WIDTH = 1360;
const EINK_HEIGHT = 480;
const COLORS = [
  [0, 0, 0],
  [255, 255, 255],
  [238, 183, 65],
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
