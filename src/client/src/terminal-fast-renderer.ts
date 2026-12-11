import { CellFlags, type FontMetrics, type GhosttyCell, type ITheme, type Terminal } from "ghostty-web";

// Ghostty 1.3 C ABI render-state & cell constants (matches vendored ghostty-web-pr169).
const DIRTY_NONE = 0;
const DIRTY_FULL = 2;

const RS_DATA_DIRTY = 3;
const RS_DATA_ROW_ITERATOR = 4;
const RS_DATA_COLOR_BACKGROUND = 5;
const RS_DATA_COLOR_FOREGROUND = 6;

const ROW_DATA_DIRTY = 1;
const ROW_DATA_RAW = 2;
const ROW_DATA_CELLS = 3;

const ROW_PROP_WRAP_CONTINUATION = 2;
const ROW_PROP_STYLED = 4;
const ROW_PROP_HYPERLINK = 5;

const CELL_DATA_RAW = 1;
const CELL_DATA_STYLE = 2;
const CELL_DATA_GRAPHEMES_LEN = 3;
const CELL_DATA_GRAPHEMES_BUF = 4;
const CELL_DATA_BG_COLOR = 5;
const CELL_DATA_FG_COLOR = 6;

const CELL_PROP_WIDE = 3;
const CELL_PROP_HAS_HYPERLINK = 7;

const CELL_WIDE = 1;
const CELL_SPACER_TAIL = 2;
const CELL_SPACER_HEAD = 3;

const STYLE_STRUCT_BYTES = 72;
const KITTY_PLACEHOLDER_CODEPOINT = 0x10eeee;

const ATLAS_COLS = 64;
const ATLAS_ROWS = 32;
const ATLAS_CAPACITY = ATLAS_COLS * ATLAS_ROWS;

interface WasmExportsLike {
  ghostty_render_state_update(renderHandle: number, termHandle: number): number;
  ghostty_render_state_get(renderHandle: number, data: number, outPtr: number): number;
  ghostty_render_state_row_iterator_next(rowIter: number): boolean | number;
  ghostty_render_state_row_get(rowIter: number, data: number, outPtr: number): number;
  ghostty_render_state_row_cells_next(rowCells: number): boolean | number;
  ghostty_render_state_row_cells_get(rowCells: number, data: number, outPtr: number): number;
  ghostty_row_get(rowRaw: bigint, prop: number, outPtr: number): number;
  ghostty_cell_get(cellRaw: bigint, prop: number, outPtr: number): number;
  ghostty_wasm_alloc_u8(): number;
  ghostty_wasm_free_u8(ptr: number): void;
  ghostty_wasm_alloc_u8_array(len: number): number;
  ghostty_wasm_free_u8_array(ptr: number, len: number): void;
}

interface InternalWasmTerm {
  exports?: Partial<WasmExportsLike>;
  memory?: WebAssembly.Memory;
  handle?: number;
  renderHandle?: number;
  rowIter?: number;
  rowCells?: number;
  cellPool?: GhosttyCell[];
  _cols?: number;
  _rows?: number;
  rowDirtyCache?: boolean[] | null;
  rowWrapCache?: boolean[] | null;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  reset?(): void;
  markClean?(): void;
  clearDirty?(): void;
  getViewport(): GhosttyCell[];
  getLine(y: number): GhosttyCell[] | null;
}

interface InternalCanvasRenderer {
  ctx?: CanvasRenderingContext2D;
  metrics?: FontMetrics;
  fontSize?: number;
  fontFamily?: string;
  devicePixelRatio?: number;
  theme?: Required<ITheme>;
  hoveredHyperlinkId?: number;
  hoveredLinkRange?: { startX: number; startY: number; endX: number; endY: number } | null;
  currentSelectionCoords?: { startRow: number; endRow: number } | null;
  currentDirectPlacements?: unknown[];
  kittyDamagedRows?: Set<number>;
  lastViewportY?: number;
  isInSelection?(col: number, row: number): boolean;
  isInHoveredLinkRange?(col: number, row: number): boolean;
  renderLine?(cells: GhosttyCell[], row: number, cols: number): void;
  renderCellText?(cell: GhosttyCell, col: number, row: number, fgOverride?: string): void;
  renderCursor?(x: number, y: number, style?: string, line?: GhosttyCell[] | null): void;
  resize?(cols: number, rows: number): void;
  clear?(): void;
}

export interface BackgroundRun {
  startCol: number;
  spanCols: number;
  color: string;
}

export interface FastTerminalController {
  getViewport(): GhosttyCell[] | undefined;
  getCellCodepoint(col: number, row: number): number | undefined;
  invalidateAtlas(): void;
  dispose(): void;
}

const isSemiTransparentColor = (color: string): boolean =>
  color.startsWith("rgba(")
  || color.startsWith("hsla(")
  || (color.startsWith("#") && (color.length === 5 || color.length === 9));

const RGB_CACHE_MAX = 4096;
const rgbCssCache = new Map<number, string>();

const rgbStringFromKey = (key: number, r: number, g: number, b: number): string => {
  let cached = rgbCssCache.get(key);
  if (cached !== undefined) return cached;
  if (rgbCssCache.size >= RGB_CACHE_MAX) rgbCssCache.clear();
  cached = `rgb(${r},${g},${b})`;
  rgbCssCache.set(key, cached);
  return cached;
};

const rgbString = (r: number, g: number, b: number): string =>
  rgbStringFromKey((r << 16) | (g << 8) | b, r, g, b);

// Sentinel negative color keys for default/theme colors in zero-alloc lookups.
const COLOR_KEY_DEFAULT_BG = -1;
const COLOR_KEY_DEFAULT_FG = -2;
const COLOR_KEY_SELECTION_BG = -3;
const COLOR_KEY_SELECTION_FG = -4;

/**
 * Computes a fast 32-bit FNV-1a visual fingerprint for a terminal row.
 * Used to skip redundant Canvas 2D repaints when a full-screen TUI redraws
 * unchanged rows or when ghostty-web marks clean neighbor rows (d-1/d+1).
 */
export const computeRowVisualHash = (cells: readonly GhosttyCell[], cols: number): number => {
  let h = 0x811c9dc5;
  const len = Math.min(cells.length, cols);
  h = Math.imul(h ^ len, 0x01000193);
  for (let i = 0; i < len; i += 1) {
    const cell = cells[i]!;
    // Pack codepoint, flags, width, grapheme_len, hyperlink_id, and default flags.
    const meta =
      ((cell.flags & 0xff) << 8)
      | ((cell.width & 0x3) << 6)
      | ((cell.grapheme_len & 0x7) << 3)
      | (cell.fgIsDefault ? 4 : 0)
      | (cell.bgIsDefault ? 2 : 0)
      | (cell.hyperlink_id > 0 ? 1 : 0);
    h = Math.imul(h ^ (cell.codepoint | 0), 0x01000193);
    h = Math.imul(h ^ meta, 0x01000193);
    if (!cell.fgIsDefault) {
      h = Math.imul(h ^ ((cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b), 0x01000193);
    }
    if (!cell.bgIsDefault) {
      h = Math.imul(h ^ ((cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b), 0x01000193);
    }
  }
  return h >>> 0;
};

const quotedFontFamily = (fontFamily: string): string =>
  fontFamily
    .split(",")
    .map((family) => {
      const trimmed = family.trim();
      if (trimmed.startsWith("\"") || trimmed.startsWith("'") || !trimmed.includes(" ")) return trimmed;
      return `"${trimmed}"`;
    })
    .join(", ");

/**
 * Standard single-width non-italic glyphs that render cleanly into a fixed-cell
 * bitmap atlas. Excludes block elements (drawn as exact vectors by ghostty-web),
 * Powerline/PUA glyphs, Kitty placeholders, wide chars, and combining graphemes.
 */
export const canUseAtlasGlyph = (cell: Pick<GhosttyCell, "codepoint" | "width" | "grapheme_len" | "flags">): boolean => {
  if (cell.width !== 1 || cell.grapheme_len !== 0) return false;
  if (cell.flags & (CellFlags.ITALIC | CellFlags.INVISIBLE)) return false;
  const cp = cell.codepoint;
  if (cp <= 0x20 || cp === KITTY_PLACEHOLDER_CODEPOINT) return false;
  if (cp >= 0x2580 && cp <= 0x259f) return false; // Block Elements (vector-rendered)
  if (cp >= 0xe000) return false; // Private Use Area / Powerline / Astral emoji
  return true;
};

/**
 * Coalesces adjacent cells sharing the same non-default background fill into
 * contiguous runs so Canvas 2D issues a few wide fillRect calls instead of
 * hundreds per row.
 */
export const mergeBackgroundRuns = (
  cells: readonly GhosttyCell[],
  row: number,
  theme: Pick<ITheme, "foreground" | "background" | "selectionBackground">,
  isInSelection: (col: number, row: number) => boolean,
): BackgroundRun[] => {
  const runs: BackgroundRun[] = [];
  const defaultBg = theme.background ?? "#000000";
  const defaultFg = theme.foreground ?? "#d4d4d4";
  const selectionBg = theme.selectionBackground ?? "#264f78";

  let runStart = -1;
  let runSpan = 0;
  let runColor = "";

  const flush = () => {
    if (runStart >= 0 && runSpan > 0) {
      runs.push({ startCol: runStart, spanCols: runSpan, color: runColor });
    }
    runStart = -1;
    runSpan = 0;
    runColor = "";
  };

  for (let col = 0; col < cells.length; col += 1) {
    const cell = cells[col];
    if (!cell || cell.width === 0) continue;

    let color: string | null = null;
    if (isInSelection(col, row)) {
      color = selectionBg;
    } else if (cell.flags & CellFlags.INVERSE) {
      color = cell.fgIsDefault ? defaultFg : rgbString(cell.fg_r, cell.fg_g, cell.fg_b);
    } else if (!cell.bgIsDefault) {
      color = rgbString(cell.bg_r, cell.bg_g, cell.bg_b);
    }

    if (color === null || color === defaultBg) {
      flush();
      continue;
    }

    if (runStart >= 0 && runColor === color && runStart + runSpan === col) {
      runSpan += cell.width;
    } else {
      flush();
      runStart = col;
      runSpan = cell.width;
      runColor = color;
    }
  }
  flush();
  return runs;
};

const hasRequiredWasmExports = (wasm: InternalWasmTerm): wasm is InternalWasmTerm & {
  exports: WasmExportsLike;
  memory: WebAssembly.Memory;
  handle: number;
  renderHandle: number;
  rowIter: number;
  rowCells: number;
  cellPool: GhosttyCell[];
} => {
  const e = wasm.exports;
  return Boolean(
    e
    && wasm.memory instanceof WebAssembly.Memory
    && typeof wasm.handle === "number"
    && typeof wasm.renderHandle === "number"
    && typeof wasm.rowIter === "number"
    && typeof wasm.rowCells === "number"
    && Array.isArray(wasm.cellPool)
    && typeof e.ghostty_render_state_update === "function"
    && typeof e.ghostty_render_state_get === "function"
    && typeof e.ghostty_render_state_row_iterator_next === "function"
    && typeof e.ghostty_render_state_row_get === "function"
    && typeof e.ghostty_render_state_row_cells_next === "function"
    && typeof e.ghostty_render_state_row_cells_get === "function"
    && typeof e.ghostty_row_get === "function"
    && typeof e.ghostty_cell_get === "function"
    && typeof e.ghostty_wasm_alloc_u8 === "function"
    && typeof e.ghostty_wasm_free_u8 === "function"
    && typeof e.ghostty_wasm_alloc_u8_array === "function"
    && typeof e.ghostty_wasm_free_u8_array === "function",
  );
};

interface IncrementalViewportCache {
  sync(): GhosttyCell[];
  getCellCodepoint(col: number, row: number): number | undefined;
  dispose(): void;
}

const installIncrementalViewportCache = (wasm: InternalWasmTerm): IncrementalViewportCache | null => {
  if (!hasRequiredWasmExports(wasm)) return null;

  const exports = wasm.exports;
  const memory = wasm.memory;
  const origWrite = wasm.write.bind(wasm);
  const origResize = wasm.resize.bind(wasm);
  const origReset = wasm.reset?.bind(wasm);
  const origMarkClean = wasm.markClean?.bind(wasm);
  const origGetViewport = wasm.getViewport.bind(wasm);
  const origGetLine = wasm.getLine.bind(wasm);

  // Allocate tiny WASM scratch buffers once per terminal instead of every frame.
  const ptrU32 = exports.ghostty_wasm_alloc_u8_array(4);
  const ptrRgb = exports.ghostty_wasm_alloc_u8_array(3);
  const ptrU8A = exports.ghostty_wasm_alloc_u8();
  const ptrU8B = exports.ghostty_wasm_alloc_u8();
  const ptrU64 = exports.ghostty_wasm_alloc_u8_array(8);
  const ptrStyle = exports.ghostty_wasm_alloc_u8_array(STYLE_STRUCT_BYTES);
  const ptrCellRaw = exports.ghostty_wasm_alloc_u8_array(8);
  const ptrCellProp = exports.ghostty_wasm_alloc_u8_array(4);
  const ptrHandle = exports.ghostty_wasm_alloc_u8_array(4);

  let disposed = false;
  let disabled = false;
  let cachedBuffer: ArrayBufferLike | null = null;
  let dv!: DataView;
  let u8!: Uint8Array;

  const refreshViews = () => {
    if (cachedBuffer !== memory.buffer) {
      cachedBuffer = memory.buffer;
      dv = new DataView(cachedBuffer);
      u8 = new Uint8Array(cachedBuffer);
    }
  };

  let writeGeneration = 1;
  let syncedGeneration = 0;
  let cacheValid = false;
  let cachedCols = 0;
  let cachedRows = 0;
  let cachedFgKey = -1;
  let cachedBgKey = -1;
  let cachedDirty: boolean[] = [];
  let cachedWrap: boolean[] = [];

  const readRgb = (dataKind: number): [number, number, number] => {
    exports.ghostty_render_state_get(wasm.renderHandle, dataKind, ptrRgb);
    refreshViews();
    return [u8[ptrRgb]!, u8[ptrRgb + 1]!, u8[ptrRgb + 2]!];
  };

  const sync = (): GhosttyCell[] => {
    if (disposed || disabled) return origGetViewport();
    try {
      const cols = wasm._cols ?? 0;
      const rows = wasm._rows ?? 0;
      const pool = wasm.cellPool;
      if (cols <= 0 || rows <= 0 || !pool || pool.length < cols * rows) {
        return origGetViewport();
      }

      if (cacheValid && syncedGeneration === writeGeneration && cols === cachedCols && rows === cachedRows) {
        if (wasm.rowDirtyCache === null) wasm.rowDirtyCache = cachedDirty;
        if (wasm.rowWrapCache === null) wasm.rowWrapCache = cachedWrap;
        return pool;
      }

      const updateStatus = exports.ghostty_render_state_update(wasm.renderHandle, wasm.handle);
      if (updateStatus !== 0) {
        disabled = true;
        return origGetViewport();
      }

      refreshViews();
      exports.ghostty_render_state_get(wasm.renderHandle, RS_DATA_DIRTY, ptrU32);
      refreshViews();
      const dirtyState = dv.getUint32(ptrU32, true);

      const [fgR, fgG, fgB] = readRgb(RS_DATA_COLOR_FOREGROUND);
      const [bgR, bgG, bgB] = readRgb(RS_DATA_COLOR_BACKGROUND);
      const fgKey = (fgR << 16) | (fgG << 8) | fgB;
      const bgKey = (bgR << 16) | (bgG << 8) | bgB;

      const mustFullSync =
        !cacheValid
        || dirtyState === DIRTY_FULL
        || cols !== cachedCols
        || rows !== cachedRows
        || fgKey !== cachedFgKey
        || bgKey !== cachedBgKey;

      if (!mustFullSync && dirtyState === DIRTY_NONE) {
        syncedGeneration = writeGeneration;
        wasm.rowDirtyCache = cachedDirty;
        wasm.rowWrapCache = cachedWrap;
        return pool;
      }

      if (cachedDirty.length !== rows) {
        cachedDirty = new Array<boolean>(rows).fill(false);
        cachedWrap = new Array<boolean>(rows).fill(false);
      }

      // Bind row iterator handle
      dv.setUint32(ptrHandle, wasm.rowIter, true);
      exports.ghostty_render_state_get(wasm.renderHandle, RS_DATA_ROW_ITERATOR, ptrHandle);
      refreshViews();
      dv.setUint32(ptrStyle, STYLE_STRUCT_BYTES, true);

      let row = 0;
      while (row < rows && exports.ghostty_render_state_row_iterator_next(wasm.rowIter)) {
        exports.ghostty_render_state_row_get(wasm.rowIter, ROW_DATA_DIRTY, ptrU8A);
        const rowDirty = u8[ptrU8A] !== 0;
        cachedDirty[row] = mustFullSync || rowDirty;

        if (!mustFullSync && !rowDirty) {
          row += 1;
          continue;
        }

        exports.ghostty_render_state_row_get(wasm.rowIter, ROW_DATA_RAW, ptrU64);
        const rowRaw = dv.getBigUint64(ptrU64, true);

        exports.ghostty_row_get(rowRaw, ROW_PROP_WRAP_CONTINUATION, ptrU8B);
        cachedWrap[row] = u8[ptrU8B] !== 0;

        exports.ghostty_row_get(rowRaw, ROW_PROP_STYLED, ptrU8B);
        const rowStyled = u8[ptrU8B] !== 0;

        exports.ghostty_row_get(rowRaw, ROW_PROP_HYPERLINK, ptrU8B);
        const rowHyperlink = u8[ptrU8B] !== 0;

        dv.setUint32(ptrHandle, wasm.rowCells, true);
        exports.ghostty_render_state_row_get(wasm.rowIter, ROW_DATA_CELLS, ptrHandle);
        refreshViews();

        const rowBase = row * cols;
        let col = 0;
        while (col < cols && exports.ghostty_render_state_row_cells_next(wasm.rowCells)) {
          const cell = pool[rowBase + col]!;
          exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_GRAPHEMES_LEN, ptrU32);
          const graphemeCount = dv.getUint32(ptrU32, true);

          if (graphemeCount > 0) {
            cell.grapheme_len = graphemeCount - 1;
            exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_GRAPHEMES_BUF, ptrU32);
            cell.codepoint = dv.getUint32(ptrU32, true);
          } else {
            cell.grapheme_len = 0;
            cell.codepoint = 0;
          }

          cell.fg_r = fgR;
          cell.fg_g = fgG;
          cell.fg_b = fgB;
          cell.fgIsDefault = true;
          cell.bg_r = bgR;
          cell.bg_g = bgG;
          cell.bg_b = bgB;
          cell.bgIsDefault = true;
          cell.flags = 0;

          if (rowStyled) {
            if (exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_FG_COLOR, ptrRgb) === 0) {
              cell.fg_r = u8[ptrRgb]!;
              cell.fg_g = u8[ptrRgb + 1]!;
              cell.fg_b = u8[ptrRgb + 2]!;
              cell.fgIsDefault = false;
            }
            if (exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_BG_COLOR, ptrRgb) === 0) {
              cell.bg_r = u8[ptrRgb]!;
              cell.bg_g = u8[ptrRgb + 1]!;
              cell.bg_b = u8[ptrRgb + 2]!;
              cell.bgIsDefault = false;
            }
            exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_STYLE, ptrStyle);
            let flags = 0;
            if (u8[ptrStyle + 56]) flags |= CellFlags.BOLD;
            if (u8[ptrStyle + 57]) flags |= CellFlags.ITALIC;
            if (u8[ptrStyle + 58]) flags |= CellFlags.FAINT;
            if (u8[ptrStyle + 59]) flags |= CellFlags.BLINK;
            if (u8[ptrStyle + 60]) flags |= CellFlags.INVERSE;
            if (u8[ptrStyle + 61]) flags |= CellFlags.INVISIBLE;
            if (u8[ptrStyle + 62]) flags |= CellFlags.STRIKETHROUGH;
            if (dv.getInt32(ptrStyle + 64, true) !== 0) flags |= CellFlags.UNDERLINE;
            cell.flags = flags;
          }

          if (graphemeCount > 0 || rowHyperlink || (col > 0 && pool[rowBase + col - 1]!.width === 2)) {
            exports.ghostty_render_state_row_cells_get(wasm.rowCells, CELL_DATA_RAW, ptrCellRaw);
            const cellRaw = dv.getBigUint64(ptrCellRaw, true);
            exports.ghostty_cell_get(cellRaw, CELL_PROP_WIDE, ptrCellProp);
            const wide = dv.getUint32(ptrCellProp, true);
            cell.width = wide === CELL_WIDE ? 2 : (wide === CELL_SPACER_TAIL || wide === CELL_SPACER_HEAD ? 0 : 1);
            if (rowHyperlink) {
              exports.ghostty_cell_get(cellRaw, CELL_PROP_HAS_HYPERLINK, ptrCellProp);
              cell.hyperlink_id = u8[ptrCellProp] !== 0 ? 1 : 0;
            } else {
              cell.hyperlink_id = 0;
            }
          } else {
            cell.width = 1;
            cell.hyperlink_id = 0;
          }

          col += 1;
        }

        // Zero any remaining columns if row iterator ended early
        while (col < cols) {
          const cell = pool[rowBase + col]!;
          cell.codepoint = 0;
          cell.fg_r = fgR;
          cell.fg_g = fgG;
          cell.fg_b = fgB;
          cell.bg_r = bgR;
          cell.bg_g = bgG;
          cell.bg_b = bgB;
          cell.fgIsDefault = true;
          cell.bgIsDefault = true;
          cell.flags = 0;
          cell.width = 1;
          cell.hyperlink_id = 0;
          cell.grapheme_len = 0;
          col += 1;
        }

        row += 1;
      }

      // Zero any trailing rows if row iterator ended early
      while (row < rows) {
        cachedDirty[row] = mustFullSync;
        cachedWrap[row] = false;
        const rowBase = row * cols;
        for (let col = 0; col < cols; col += 1) {
          const cell = pool[rowBase + col]!;
          cell.codepoint = 0;
          cell.fg_r = fgR;
          cell.fg_g = fgG;
          cell.fg_b = fgB;
          cell.bg_r = bgR;
          cell.bg_g = bgG;
          cell.bg_b = bgB;
          cell.fgIsDefault = true;
          cell.bgIsDefault = true;
          cell.flags = 0;
          cell.width = 1;
          cell.hyperlink_id = 0;
          cell.grapheme_len = 0;
        }
        row += 1;
      }

      cachedCols = cols;
      cachedRows = rows;
      cachedFgKey = fgKey;
      cachedBgKey = bgKey;
      cacheValid = true;
      syncedGeneration = writeGeneration;
      wasm.rowDirtyCache = cachedDirty;
      wasm.rowWrapCache = cachedWrap;
      return pool;
    } catch {
      disabled = true;
      return origGetViewport();
    }
  };

  wasm.write = (data: string | Uint8Array) => {
    writeGeneration += 1;
    origWrite(data);
  };

  wasm.resize = (cols: number, rows: number) => {
    writeGeneration += 1;
    cacheValid = false;
    origResize(cols, rows);
  };

  if (origReset) {
    wasm.reset = () => {
      writeGeneration += 1;
      cacheValid = false;
      origReset();
    };
  }

  if (origMarkClean) {
    wasm.markClean = () => {
      origMarkClean();
      cachedDirty.fill(false);
    };
  }

  wasm.getViewport = sync;

  wasm.getLine = (y: number): GhosttyCell[] | null => {
    const rows = wasm._rows ?? 0;
    const cols = wasm._cols ?? 0;
    if (y < 0 || y >= rows) return null;
    const pool = sync();
    const start = y * cols;
    return pool.slice(start, start + cols);
  };

  return {
    sync,
    getCellCodepoint: (col: number, row: number): number | undefined => {
      const cols = wasm._cols ?? 0;
      const rows = wasm._rows ?? 0;
      if (col < 0 || col >= cols || row < 0 || row >= rows) return undefined;
      const pool = sync();
      return pool[row * cols + col]?.codepoint;
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      wasm.write = origWrite;
      wasm.resize = origResize;
      if (origReset) wasm.reset = origReset;
      if (origMarkClean) wasm.markClean = origMarkClean;
      wasm.getViewport = origGetViewport;
      wasm.getLine = origGetLine;
      try {
        exports.ghostty_wasm_free_u8_array(ptrU32, 4);
        exports.ghostty_wasm_free_u8_array(ptrRgb, 3);
        exports.ghostty_wasm_free_u8(ptrU8A);
        exports.ghostty_wasm_free_u8(ptrU8B);
        exports.ghostty_wasm_free_u8_array(ptrU64, 8);
        exports.ghostty_wasm_free_u8_array(ptrStyle, STYLE_STRUCT_BYTES);
        exports.ghostty_wasm_free_u8_array(ptrCellRaw, 8);
        exports.ghostty_wasm_free_u8_array(ptrCellProp, 4);
        exports.ghostty_wasm_free_u8_array(ptrHandle, 4);
      } catch {
        // WASM instance may already be disposed.
      }
    },
  };
};

const installGlyphAtlasRenderer = (
  renderer: InternalCanvasRenderer,
): { invalidate: () => void; dispose: () => void } | null => {
  if (
    typeof document === "undefined"
    || !renderer.ctx
    || !renderer.metrics
    || !renderer.theme
    || typeof renderer.renderLine !== "function"
    || typeof renderer.renderCellText !== "function"
  ) {
    return null;
  }

  const origRenderLine = renderer.renderLine.bind(renderer);
  const origRenderCellText = renderer.renderCellText.bind(renderer);
  const origRenderCursor = typeof renderer.renderCursor === "function" ? renderer.renderCursor.bind(renderer) : null;
  const origResize = typeof renderer.resize === "function" ? renderer.resize.bind(renderer) : null;
  const origClear = typeof renderer.clear === "function" ? renderer.clear.bind(renderer) : null;

  const atlasCanvas = document.createElement("canvas");
  const atlasCtx = atlasCanvas.getContext("2d", { alpha: true });
  if (!atlasCtx) return null;

  // Two-level integer-keyed glyph cache: (codepoint<<2 | styleBits) -> (fgColorKey -> slot)
  // Avoids all per-cell string concatenation on the hot loop.
  const glyphSlots = new Map<number, Map<number, number>>();
  let nextSlot = 0;
  let atlasKey = "";
  let slotWidthPx = 0;
  let slotHeightPx = 0;
  let slotDrawWidthCss = 0;
  let slotDrawHeightCss = 0;
  let atlasFontRegular = "";
  let atlasFontBold = "";
  let lastAtlasFont = "";
  let lastAtlasFill = "";

  // Per-row visual hashes to skip painting unchanged rows on full-screen TUI redraws.
  let rowHashes = new Uint32Array(0);
  let rowHashValid = new Uint8Array(0);
  let lastThemeKey = "";

  const invalidateRowHashes = () => {
    rowHashValid.fill(0);
  };

  const invalidateRow = (row: number) => {
    if (row >= 0 && row < rowHashValid.length) {
      rowHashValid[row] = 0;
    }
  };

  const ensureRowHashCapacity = (row: number) => {
    if (row < rowHashes.length) return;
    const nextLen = Math.max(row + 16, rowHashes.length * 2, 64);
    const nextHashes = new Uint32Array(nextLen);
    const nextValid = new Uint8Array(nextLen);
    nextHashes.set(rowHashes);
    nextValid.set(rowHashValid);
    rowHashes = nextHashes;
    rowHashValid = nextValid;
  };

  const ensureAtlasConfig = (
    metrics: FontMetrics,
    fontSize: number,
    fontFamily: string,
    dpr: number,
    theme: Required<ITheme>,
  ) => {
    const themeKey = `${theme.background}|${theme.foreground}|${theme.selectionBackground}|${theme.selectionForeground}`;
    if (themeKey !== lastThemeKey) {
      lastThemeKey = themeKey;
      invalidateRowHashes();
    }
    const key = `${fontSize}|${fontFamily}|${metrics.width.toFixed(3)}|${metrics.height.toFixed(3)}|${metrics.baseline.toFixed(3)}|${dpr.toFixed(3)}`;
    if (key === atlasKey) return;
    atlasKey = key;
    invalidateRowHashes();
    // +1px horizontal padding protects bold overhangs without touching neighbor slots.
    slotWidthPx = Math.max(1, Math.ceil((metrics.width + 1) * dpr));
    slotHeightPx = Math.max(1, Math.ceil(metrics.height * dpr));
    slotDrawWidthCss = slotWidthPx / dpr;
    slotDrawHeightCss = slotHeightPx / dpr;
    atlasCanvas.width = ATLAS_COLS * slotWidthPx;
    atlasCanvas.height = ATLAS_ROWS * slotHeightPx;
    atlasCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    atlasCtx.textBaseline = "alphabetic";
    atlasCtx.textAlign = "left";
    const quoted = quotedFontFamily(fontFamily);
    atlasFontRegular = `${fontSize}px ${quoted}`;
    atlasFontBold = `bold ${fontSize}px ${quoted}`;
    lastAtlasFont = "";
    lastAtlasFill = "";
    glyphSlots.clear();
    nextSlot = 0;
  };

  const getOrRasterizeSlot = (
    codepoint: number,
    bold: boolean,
    faint: boolean,
    fgKey: number,
    fgColor: string,
    baseline: number,
  ): number => {
    const glyphKey = (codepoint << 2) | (bold ? 1 : 0) | (faint ? 2 : 0);
    let byColor = glyphSlots.get(glyphKey);
    if (byColor !== undefined) {
      const existing = byColor.get(fgKey);
      if (existing !== undefined) return existing;
    }

    if (nextSlot >= ATLAS_CAPACITY) {
      glyphSlots.clear();
      byColor = undefined;
      atlasCtx.save();
      atlasCtx.setTransform(1, 0, 0, 1, 0, 0);
      atlasCtx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);
      atlasCtx.restore();
      nextSlot = 0;
    }

    const slot = nextSlot;
    nextSlot += 1;
    const sx = (slot % ATLAS_COLS) * slotDrawWidthCss;
    const sy = Math.floor(slot / ATLAS_COLS) * slotDrawHeightCss;

    const font = bold ? atlasFontBold : atlasFontRegular;
    if (lastAtlasFont !== font) {
      atlasCtx.font = font;
      lastAtlasFont = font;
    }
    if (lastAtlasFill !== fgColor) {
      atlasCtx.fillStyle = fgColor;
      lastAtlasFill = fgColor;
    }
    if (faint) atlasCtx.globalAlpha = 0.5;
    atlasCtx.fillText(String.fromCodePoint(codepoint), sx, sy + baseline);
    if (faint) atlasCtx.globalAlpha = 1;

    if (byColor === undefined) {
      byColor = new Map<number, number>();
      glyphSlots.set(glyphKey, byColor);
    }
    byColor.set(fgKey, slot);
    return slot;
  };

  if (origRenderCursor) {
    renderer.renderCursor = (x, y, style, line) => {
      // Any row painted with a cursor must always repaint on the next pass so
      // cursor movement or blink never leaves a stale ghost behind.
      invalidateRow(y);
      origRenderCursor(x, y, style, line);
    };
  }

  if (origResize) {
    renderer.resize = (cols, rows) => {
      invalidateRowHashes();
      origResize(cols, rows);
    };
  }

  if (origClear) {
    renderer.clear = () => {
      invalidateRowHashes();
      origClear();
    };
  }

  renderer.renderLine = (cells: GhosttyCell[], row: number, cols: number) => {
    const ctx = renderer.ctx;
    const metrics = renderer.metrics;
    const theme = renderer.theme;
    if (!ctx || !metrics || !theme) {
      origRenderLine(cells, row, cols);
      return;
    }

    const fontSize = renderer.fontSize ?? 14;
    const fontFamily = renderer.fontFamily ?? "monospace";
    const dpr = renderer.devicePixelRatio ?? 1;
    ensureAtlasConfig(metrics, fontSize, fontFamily, dpr, theme);

    const sel = renderer.currentSelectionCoords;
    const rowHasSelection = Boolean(sel && row >= sel.startRow && row <= sel.endRow);
    const linkRange = renderer.hoveredLinkRange;
    const rowHasHoveredRange = Boolean(linkRange && row >= linkRange.startY && row <= linkRange.endY);
    const hoveredHyperlinkId = renderer.hoveredHyperlinkId ?? 0;
    const rowHasKitty = Boolean(
      (renderer.currentDirectPlacements && renderer.currentDirectPlacements.length > 0)
      || renderer.kittyDamagedRows?.has(row),
    );
    const scrolled = (renderer.lastViewportY ?? 0) > 0;

    // Fast path: skip repainting rows whose visual content is identical to the
    // previous frame (major win on full-screen TUI redraws & d-1/d+1 neighbors).
    const canHashSkip =
      !rowHasSelection
      && !rowHasHoveredRange
      && hoveredHyperlinkId === 0
      && !rowHasKitty
      && !scrolled;

    ensureRowHashCapacity(row);
    let rowHash = 0;
    if (canHashSkip) {
      rowHash = computeRowVisualHash(cells, cols);
      if (rowHashValid[row] === 1 && rowHashes[row] === rowHash) {
        return;
      }
    } else {
      rowHashValid[row] = 0;
    }

    const rowY = row * metrics.height;
    const rowWidth = cols * metrics.width;
    const cellW = metrics.width;
    const cellH = metrics.height;
    const defaultBg = theme.background ?? "#000000";
    const defaultFg = theme.foreground ?? "#d4d4d4";
    const selectionBg = theme.selectionBackground ?? "#264f78";
    const selectionFg = theme.selectionForeground ?? defaultFg;
    const isInSelection = rowHasSelection && renderer.isInSelection
      ? (col: number, r: number) => renderer.isInSelection!(col, r)
      : null;
    const isInHoveredLinkRange = rowHasHoveredRange && renderer.isInHoveredLinkRange
      ? (col: number, r: number) => renderer.isInHoveredLinkRange!(col, r)
      : null;

    // Pass 1: Background fill + zero-allocation inline merged background runs.
    if (isSemiTransparentColor(defaultBg)) {
      ctx.clearRect(0, rowY, rowWidth, cellH);
    }
    ctx.fillStyle = defaultBg;
    ctx.fillRect(0, rowY, rowWidth, cellH);

    let runStart = -1;
    let runSpan = 0;
    let runColorKey = COLOR_KEY_DEFAULT_BG;
    let runColorCss = defaultBg;
    let lastFillCss = defaultBg;

    const flushBgRun = () => {
      if (runStart >= 0 && runSpan > 0) {
        if (lastFillCss !== runColorCss) {
          ctx.fillStyle = runColorCss;
          lastFillCss = runColorCss;
        }
        ctx.fillRect(runStart * cellW, rowY, runSpan * cellW, cellH);
      }
      runStart = -1;
      runSpan = 0;
      runColorKey = COLOR_KEY_DEFAULT_BG;
    };

    const len = cells.length;
    for (let col = 0; col < len; col += 1) {
      const cell = cells[col];
      if (!cell || cell.width === 0) continue;

      let bgKey = COLOR_KEY_DEFAULT_BG;
      let bgCss = defaultBg;
      if (isInSelection && isInSelection(col, row)) {
        bgKey = COLOR_KEY_SELECTION_BG;
        bgCss = selectionBg;
      } else if (cell.flags & CellFlags.INVERSE) {
        if (cell.fgIsDefault) {
          bgKey = COLOR_KEY_DEFAULT_FG;
          bgCss = defaultFg;
        } else {
          bgKey = (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
          bgCss = rgbStringFromKey(bgKey, cell.fg_r, cell.fg_g, cell.fg_b);
        }
      } else if (!cell.bgIsDefault) {
        bgKey = (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b;
        bgCss = rgbStringFromKey(bgKey, cell.bg_r, cell.bg_g, cell.bg_b);
      }

      if (bgKey === COLOR_KEY_DEFAULT_BG || bgCss === defaultBg) {
        flushBgRun();
        continue;
      }

      if (runStart >= 0 && runColorKey === bgKey && runStart + runSpan === col) {
        runSpan += cell.width;
      } else {
        flushBgRun();
        runStart = col;
        runSpan = cell.width;
        runColorKey = bgKey;
        runColorCss = bgCss;
      }
    }
    flushBgRun();

    // Pass 2: Glyph atlas blits for standard cells, stock fallback for complex/special cells.
    const underlineY = rowY + metrics.baseline + 2;
    const strikeY = rowY + cellH / 2;
    let lastStrokeStyle = "";
    let usedFallback = false;

    for (let col = 0; col < len; col += 1) {
      const cell = cells[col];
      if (!cell || cell.width === 0) continue;
      if (cell.flags & CellFlags.INVISIBLE) continue;

      const cp = cell.codepoint || 32;
      const hoveredOsc8 = hoveredHyperlinkId > 0 && cell.hyperlink_id === hoveredHyperlinkId;
      const hoveredRegex = isInHoveredLinkRange !== null && isInHoveredLinkRange(col, row);
      const hasDecoration =
        (cell.flags & (CellFlags.UNDERLINE | CellFlags.STRIKETHROUGH)) !== 0
        || hoveredOsc8
        || hoveredRegex;

      if (cp === 32 && cell.grapheme_len === 0 && !hasDecoration) continue;

      if (!canUseAtlasGlyph(cell)) {
        if (cp !== 32 || cell.grapheme_len > 0) {
          origRenderCellText(cell, col, row);
          lastStrokeStyle = "";
          usedFallback = true;
          continue;
        }
      }

      const cellX = col * cellW;
      const selected = isInSelection !== null && isInSelection(col, row);
      let fgKey: number;
      let fgColor: string;
      if (selected) {
        fgKey = COLOR_KEY_SELECTION_FG;
        fgColor = selectionFg;
      } else if (cell.flags & CellFlags.INVERSE) {
        if (cell.bgIsDefault) {
          fgKey = COLOR_KEY_DEFAULT_BG;
          fgColor = defaultBg;
        } else {
          fgKey = (cell.bg_r << 16) | (cell.bg_g << 8) | cell.bg_b;
          fgColor = rgbStringFromKey(fgKey, cell.bg_r, cell.bg_g, cell.bg_b);
        }
      } else if (cell.fgIsDefault) {
        fgKey = COLOR_KEY_DEFAULT_FG;
        fgColor = defaultFg;
      } else {
        fgKey = (cell.fg_r << 16) | (cell.fg_g << 8) | cell.fg_b;
        fgColor = rgbStringFromKey(fgKey, cell.fg_r, cell.fg_g, cell.fg_b);
      }

      if (cp !== 32) {
        const bold = (cell.flags & CellFlags.BOLD) !== 0;
        const faint = (cell.flags & CellFlags.FAINT) !== 0;
        const slot = getOrRasterizeSlot(cp, bold, faint, fgKey, fgColor, metrics.baseline);
        const sxPx = (slot % ATLAS_COLS) * slotWidthPx;
        const syPx = Math.floor(slot / ATLAS_COLS) * slotHeightPx;
        ctx.drawImage(
          atlasCanvas,
          sxPx,
          syPx,
          slotWidthPx,
          slotHeightPx,
          cellX,
          rowY,
          slotDrawWidthCss,
          slotDrawHeightCss,
        );
      }

      if (hasDecoration) {
        const drawW = cellW * cell.width;
        ctx.lineWidth = 1;
        if (cell.flags & CellFlags.UNDERLINE) {
          if (lastStrokeStyle !== fgColor) {
            ctx.strokeStyle = fgColor;
            lastStrokeStyle = fgColor;
          }
          ctx.beginPath();
          ctx.moveTo(cellX, underlineY);
          ctx.lineTo(cellX + drawW, underlineY);
          ctx.stroke();
        }
        if (cell.flags & CellFlags.STRIKETHROUGH) {
          if (lastStrokeStyle !== fgColor) {
            ctx.strokeStyle = fgColor;
            lastStrokeStyle = fgColor;
          }
          ctx.beginPath();
          ctx.moveTo(cellX, strikeY);
          ctx.lineTo(cellX + drawW, strikeY);
          ctx.stroke();
        }
        if (hoveredOsc8 || hoveredRegex) {
          if (lastStrokeStyle !== "#4A90E2") {
            ctx.strokeStyle = "#4A90E2";
            lastStrokeStyle = "#4A90E2";
          }
          ctx.beginPath();
          ctx.moveTo(cellX, underlineY);
          ctx.lineTo(cellX + drawW, underlineY);
          ctx.stroke();
        }
      }
    }

    if (canHashSkip && !usedFallback) {
      rowHashes[row] = rowHash;
      rowHashValid[row] = 1;
    } else {
      rowHashValid[row] = 0;
    }
  };

  return {
    invalidate: () => {
      atlasKey = "";
      invalidateRowHashes();
      glyphSlots.clear();
      nextSlot = 0;
    },
    dispose: () => {
      renderer.renderLine = origRenderLine;
      if (origRenderCursor) renderer.renderCursor = origRenderCursor;
      if (origResize) renderer.resize = origResize;
      if (origClear) renderer.clear = origClear;
      invalidateRowHashes();
      glyphSlots.clear();
      atlasCanvas.width = 0;
      atlasCanvas.height = 0;
    },
  };
};

export const installFastTerminalAcceleration = (term: Terminal): FastTerminalController => {
  const internalTerm = term as unknown as {
    wasmTerm?: InternalWasmTerm;
    renderer?: InternalCanvasRenderer;
    reset?: () => void;
  };
  let boundWasm: InternalWasmTerm | undefined;
  let viewportCache: IncrementalViewportCache | null = null;

  const ensureViewportCache = (): IncrementalViewportCache | null => {
    const currentWasm = internalTerm.wasmTerm;
    if (currentWasm === boundWasm) return viewportCache;
    viewportCache?.dispose();
    boundWasm = currentWasm;
    viewportCache = currentWasm ? installIncrementalViewportCache(currentWasm) : null;
    return viewportCache;
  };

  ensureViewportCache();
  const origTermReset = typeof internalTerm.reset === "function" ? internalTerm.reset.bind(internalTerm) : null;
  if (origTermReset) {
    internalTerm.reset = () => {
      viewportCache?.dispose();
      viewportCache = null;
      boundWasm = undefined;
      origTermReset();
      ensureViewportCache();
    };
  }

  const atlasHandle = internalTerm.renderer ? installGlyphAtlasRenderer(internalTerm.renderer) : null;

  return {
    getViewport: () => {
      const cache = ensureViewportCache();
      return cache ? cache.sync() : term.wasmTerm?.getViewport();
    },
    getCellCodepoint: (col: number, row: number) => {
      const cache = ensureViewportCache();
      if (cache) return cache.getCellCodepoint(col, row);
      return term.wasmTerm?.getLine(row)?.[col]?.codepoint;
    },
    invalidateAtlas: () => {
      atlasHandle?.invalidate();
    },
    dispose: () => {
      if (origTermReset) internalTerm.reset = origTermReset;
      atlasHandle?.dispose();
      viewportCache?.dispose();
      viewportCache = null;
      boundWasm = undefined;
    },
  };
};
