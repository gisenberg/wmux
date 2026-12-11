import assert from "node:assert/strict";
import test from "node:test";
import { CellFlags, type GhosttyCell } from "ghostty-web";
import { canUseAtlasGlyph, computeRowVisualHash, mergeBackgroundRuns } from "../src/client/src/terminal-fast-renderer.js";

const makeCell = (overrides: Partial<GhosttyCell> = {}): GhosttyCell => ({
  codepoint: "a".codePointAt(0)!,
  fg_r: 220,
  fg_g: 220,
  fg_b: 220,
  bg_r: 0,
  bg_g: 0,
  bg_b: 0,
  fgIsDefault: true,
  bgIsDefault: true,
  flags: 0,
  width: 1,
  hyperlink_id: 0,
  grapheme_len: 0,
  ...overrides,
});

test("canUseAtlasGlyph accepts standard single-width glyphs and falls back for complex/special cells", () => {
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: "A".codePointAt(0)! })), true);
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: "│".codePointAt(0)!, flags: CellFlags.BOLD })), true);
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: "A".codePointAt(0)!, flags: CellFlags.FAINT })), true);
  // Spaces, italics, invisible, wide, grapheme clusters, block elements, powerline, Kitty placeholders
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: 0x20 })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: 0 })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ flags: CellFlags.ITALIC })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ flags: CellFlags.INVISIBLE })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ width: 2 })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ grapheme_len: 1 })), false);
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: 0x2588 })), false); // Full block
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: 0xe0b0 })), false); // Powerline
  assert.equal(canUseAtlasGlyph(makeCell({ codepoint: 0x10eeee })), false); // Kitty placeholder
});

test("mergeBackgroundRuns coalesces contiguous non-default, inverse, and selected backgrounds", () => {
  const theme = {
    foreground: "#eeeeee",
    background: "#101010",
    selectionBackground: "#264f78",
  };
  const cells: GhosttyCell[] = [
    makeCell(), // default bg -> skipped
    makeCell({ bgIsDefault: false, bg_r: 30, bg_g: 40, bg_b: 50 }),
    makeCell({ bgIsDefault: false, bg_r: 30, bg_g: 40, bg_b: 50 }),
    makeCell({ bgIsDefault: false, bg_r: 80, bg_g: 10, bg_b: 10 }),
    makeCell({ flags: CellFlags.INVERSE, fgIsDefault: true }), // default fg as bg
    makeCell({ flags: CellFlags.INVERSE, fgIsDefault: true }),
    makeCell(), // selected col 6
    makeCell(), // selected col 7
  ];

  const runs = mergeBackgroundRuns(cells, 0, theme, (col) => col === 6 || col === 7);
  assert.deepEqual(runs, [
    { startCol: 1, spanCols: 2, color: "rgb(30,40,50)" },
    { startCol: 3, spanCols: 1, color: "rgb(80,10,10)" },
    { startCol: 4, spanCols: 2, color: "#eeeeee" },
    { startCol: 6, spanCols: 2, color: "#264f78" },
  ]);
});

test("computeRowVisualHash matches identical rows and detects content, color, and flag changes", () => {
  const base = [makeCell({ codepoint: 65 }), makeCell({ codepoint: 66 }), makeCell({ codepoint: 32 })];
  const same = [makeCell({ codepoint: 65 }), makeCell({ codepoint: 66 }), makeCell({ codepoint: 32 })];
  const diffChar = [makeCell({ codepoint: 65 }), makeCell({ codepoint: 67 }), makeCell({ codepoint: 32 })];
  const diffColor = [
    makeCell({ codepoint: 65, fgIsDefault: false, fg_r: 255, fg_g: 0, fg_b: 0 }),
    makeCell({ codepoint: 66 }),
    makeCell({ codepoint: 32 }),
  ];
  const diffFlag = [
    makeCell({ codepoint: 65, flags: CellFlags.BOLD }),
    makeCell({ codepoint: 66 }),
    makeCell({ codepoint: 32 }),
  ];

  const hBase = computeRowVisualHash(base, 3);
  assert.equal(computeRowVisualHash(same, 3), hBase);
  assert.notEqual(computeRowVisualHash(diffChar, 3), hBase);
  assert.notEqual(computeRowVisualHash(diffColor, 3), hBase);
  assert.notEqual(computeRowVisualHash(diffFlag, 3), hBase);
});
