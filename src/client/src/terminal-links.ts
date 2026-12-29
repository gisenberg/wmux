import type { ILink, ILinkProvider, Terminal } from "ghostty-web";

export interface TerminalLinkCell {
  getCodepoint(): number;
  getHyperlinkId?: () => number;
  isUnderline?: () => number;
  getFgColor?: () => number;
}

export interface TerminalLinkLine {
  length: number;
  isWrapped?: boolean;
  getCell(x: number): TerminalLinkCell | undefined;
}

export interface TerminalLinkBuffer {
  type?: string;
  length: number;
  getLine(y: number): TerminalLinkLine | undefined;
}

export interface TerminalUrlLinkMatch {
  text: string;
  range: {
    start: { x: number; y: number };
    end: { x: number; y: number };
  };
}

interface RowGeometry {
  row: number;
  line: TerminalLinkLine;
  text: string;
  isWrapped: boolean;
  empty: boolean;
  leftBorderChar: string;
  leftBorderCol: number;
  rightBorderChar: string;
  rightBorderCol: number;
  contentStart: number;
  contentEnd: number;
  rightBoundary: number;
}

interface LinkSegment {
  row: number;
  startCol: number;
  endCol: number;
  text: string;
}

interface TableCellGeometry {
  row: number;
  leftSepCol: number;
  rightSepCol: number;
  contentStart: number;
  contentEnd: number;
  text: string;
  empty: boolean;
}

interface LinkDetectorInternals {
  providers?: ILinkProvider[];
  invalidateCache?: () => void;
}

interface TerminalLinkWasmInternals {
  isAlternateScreen?: () => boolean;
  getScrollbackLength?: () => number;
  getHyperlinkUri?: (row: number, col: number) => string | undefined;
  getScrollbackHyperlinkUri?: (row: number, col: number) => string | undefined;
}

interface TerminalLinkRendererInternals {
  charWidth?: number;
  charHeight?: number;
  getMetrics?: () => { width: number; height: number } | undefined;
}

export interface TerminalWithLinkSurface {
  buffer?: { active?: TerminalLinkBuffer };
  canvas?: Pick<HTMLCanvasElement, "getBoundingClientRect">;
  renderer?: TerminalLinkRendererInternals;
  wasmTerm?: TerminalLinkWasmInternals;
  getViewportY?: () => number;
  viewportY?: number;
  cols?: number;
  rows?: number;
  linkDetector?: LinkDetectorInternals;
  registerLinkProvider?: (provider: ILinkProvider) => void;
}

interface TerminalWithLinkDetector extends TerminalWithLinkSurface {}

export interface PendingTouchLinkTap {
  url: string;
  x: number;
  y: number;
  at: number;
}

const BLOCKED_URL_SCHEMES = new Set([
  "javascript",
  "vbscript",
  "data",
  "blob",
  "file",
  "about",
  "chrome",
  "chrome-extension",
  "moz-extension",
  "edge",
  "safari-extension",
  "view-source",
  "filesystem",
  "ws",
  "wss",
]);
const URL_SCHEME_PREFIX =
  /^(?:(?:mailto:|tel:|magnet:|news:)|([a-z][a-z0-9+.-]{1,31}):\/\/)/i;
const URL_REGEX =
  /(?<![a-z0-9_+-])(?:(?:mailto:|tel:|magnet:|news:)|([a-z][a-z0-9+.-]{1,31}):\/\/)[\w\-.~:\/?#@!$&*+,;=%()]+/gi;
const LOCAL_FILE_EXT_PATTERN =
  "md|markdown|mdx|html|htm|txt|log|json|jsonl|yaml|yml|toml|ini|conf|cfg|csv|tsv|xml|svg|png|jpe?g|gif|webp|avif|bmp|ico|pdf|wav|wave|ogg|oga|opus|mp3|flac|m4a|aac|weba|aiff?|mp4|m4v|webm|ogv|mov|mkv|avi|mpe?g|3gp|step|stp|stl|3mf|glb|gltf|obj|dxf|xbf|ply|scad|vtk|vtu|foam|kicad_pcb|kicad_sch|urdf|srdf|mjcf|gd|tscn|tres|gdshader|import|tsx?|jsx?|mjs|cjs|py|pyi|sh|bash|zsh|fish|css|scss|less|rs|go|c|h|cc|hh|cpp|hpp|cxx|hxx|java|kt|kts|swift|zig|lua|rb|php|pl|r|sql|graphql|gql|prisma|proto|pbtxt|vue|svelte|astro|wgsl|glsl|vert|frag|hlsl|cu|cuh|tex|bib|rst|org|adoc|env|lock|diff|patch|service|timer|socket|mount|target|cmake|tf|hcl|nix|zip|tar|gz|tgz|xz|zst|7z";
const EXPLICIT_LOCAL_FILE_EXT_PATTERN = "(?:[A-Za-z][A-Za-z0-9_]{0,11}|3mf|7z)";
const LOCAL_FILE_ANCHOR_PATTERN = "(?::(\\d+)(?:-(\\d+)|:(\\d+))?|#(L?\\d+(?:-L?\\d+)?))?";
const LOCAL_FILE_BOUNDARY_LOOKAHEAD = "(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9_/-]|:[0-9A-Za-z_/-])";
const ANCHORED_LOCAL_FILE_PATH_REGEX = new RegExp(
  `^(\\/(?:[A-Za-z0-9._@+-]+\\/)+[A-Za-z0-9._@+-]+\\.(?:${EXPLICIT_LOCAL_FILE_EXT_PATTERN}))${LOCAL_FILE_ANCHOR_PATTERN}${LOCAL_FILE_BOUNDARY_LOOKAHEAD}`,
  "i",
);
const ANCHORED_RELATIVE_FILE_PATH_REGEX = new RegExp(
  `^((?:(?:~\\/|\\.\\/|\\.[A-Za-z0-9._@+-]+\\/)(?:[A-Za-z0-9._@+-]+\\/)*[A-Za-z0-9._@+-]+\\.(?:${EXPLICIT_LOCAL_FILE_EXT_PATTERN})|(?![0-9]+\\/)[A-Za-z0-9._@+-]+\\/(?:[A-Za-z0-9._@+-]+\\/)*[A-Za-z0-9._@+-]+\\.(?:${LOCAL_FILE_EXT_PATTERN})))${LOCAL_FILE_ANCHOR_PATTERN}${LOCAL_FILE_BOUNDARY_LOOKAHEAD}`,
  "i",
);
const KNOWN_LOCAL_FILE_EXT_END_REGEX = new RegExp(
  `\\.(?:${LOCAL_FILE_EXT_PATTERN})${LOCAL_FILE_ANCHOR_PATTERN}$`,
  "i",
);
const LOCAL_PATH_START_REGEX =
  /(?<![a-zA-Z0-9_./:~-])\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]*)*(?::\d+(?:-\d+|:\d+)?|#L?\d+(?:-L?\d+)?)?/g;
const RELATIVE_PATH_START_REGEX =
  /(?<![a-zA-Z0-9_./:~-])(?:~\/|\.\/|(?![0-9]+\/)[A-Za-z0-9._@+-]+\/)[A-Za-z0-9._@+-]*(?:\/[A-Za-z0-9._@+-]*)*(?::\d+(?:-\d+|:\d+)?|#L?\d+(?:-L?\d+)?)?/g;
const PATH_CONT_REGEX = /^[A-Za-z0-9._@+/:~#-]+/;
const COMPLETE_LOCAL_PATH_END_REGEX = new RegExp(
  `\\.(?:${EXPLICIT_LOCAL_FILE_EXT_PATTERN})${LOCAL_FILE_ANCHOR_PATTERN}[.,;:!?\\])'"]*$`,
  "i",
);
const NEW_LOCAL_PATH_ROOT_REGEX = /^(?:\/|~\/|\.\/|[A-Za-z0-9._@+-]+\/)/;
const LIST_BULLET_PREFIX_REGEX = /^(?:[•◦▪▸*-]|\d+[.)])\s+/;
const TABLE_COL_SEP_CHARS = new Set(["│", "┃", "║", "┆", "┇", "┊", "┋"]);
const TABLE_RULE_ONLY_REGEX = /^[\s─━═┼╋╬├┤┬┴┌┐└┘╞╡╪╟╢╫│┃║┆┇┊┋]+$/;
const URL_CONT_REGEX = /^[\w\-.~:\/?#@!$&*+,;=%()]+/;
const TRAILING_PUNCTUATION = /[.,;:!?\]]+$/;
const URL_SYNTAX_CHAR = /[/?&=+%_~#@:0-9-]/;
const DANGLING_URL_END = /(?:[/?&=+%:_-]|%[0-9a-fA-F]?)$/;
const MIN_URL_LENGTH = 9;
const MAX_WRAP_ROWS = 24;
const MIN_FIXED_WRAP_WIDTH = 50;

const LEFT_BORDER_CHARS = new Set([
  "│",
  "┃",
  "║",
  "▏",
  "▎",
  "▍",
  "▌",
  "┆",
  "┇",
  "┊",
  "┋",
  "|",
  ">",
]);

const RIGHT_BORDER_CHARS = new Set([
  "│",
  "┃",
  "║",
  "▕",
  "┆",
  "┇",
  "┊",
  "┋",
  "|",
]);

const lineToText = (line: TerminalLinkLine): string => {
  const chars: string[] = [];
  for (let col = 0; col < line.length; col += 1) {
    const cell = line.getCell(col);
    if (!cell) {
      chars.push(" ");
      continue;
    }
    const codepoint = cell.getCodepoint();
    chars.push(codepoint === 0 || codepoint < 32 ? " " : String.fromCodePoint(codepoint));
  }
  return chars.join("");
};

const inspectRow = (buffer: TerminalLinkBuffer, row: number): RowGeometry | null => {
  if (row < 0 || row >= buffer.length) return null;
  const line = buffer.getLine(row);
  if (!line) return null;

  const text = lineToText(line);
  const cols = line.length;
  const isWrapped = Boolean(line.isWrapped);

  let left = 0;
  while (left < cols && text[left] === " ") left += 1;
  if (left >= cols) {
    return {
      row,
      line,
      text,
      isWrapped,
      empty: true,
      leftBorderChar: "",
      leftBorderCol: -1,
      rightBorderChar: "",
      rightBorderCol: -1,
      contentStart: -1,
      contentEnd: -1,
      rightBoundary: cols,
    };
  }

  let leftBorderChar = "";
  let leftBorderCol = -1;
  let contentStart = left;
  if (
    LEFT_BORDER_CHARS.has(text[left]!) &&
    (left + 1 >= cols || text[left + 1] === " ")
  ) {
    leftBorderChar = text[left]!;
    leftBorderCol = left;
    contentStart = left + 1;
    while (contentStart < cols && text[contentStart] === " ") contentStart += 1;
  }

  let right = cols - 1;
  while (right >= contentStart && text[right] === " ") right -= 1;

  let rightBorderChar = "";
  let rightBorderCol = -1;
  let contentEnd = right;
  let rightBoundary = cols;
  if (
    right > contentStart &&
    RIGHT_BORDER_CHARS.has(text[right]!) &&
    text[right - 1] === " "
  ) {
    rightBorderChar = text[right]!;
    rightBorderCol = right;
    rightBoundary = right;
    contentEnd = right - 1;
    while (contentEnd >= contentStart && text[contentEnd] === " ") contentEnd -= 1;
  }

  const empty = contentStart >= cols || contentEnd < contentStart;
  return {
    row,
    line,
    text,
    isWrapped,
    empty,
    leftBorderChar,
    leftBorderCol,
    rightBorderChar,
    rightBorderCol,
    contentStart: empty ? -1 : contentStart,
    contentEnd: empty ? -1 : contentEnd,
    rightBoundary,
  };
};

const isCellUnderlined = (line: TerminalLinkLine, col: number): boolean =>
  Boolean(line.getCell(col)?.isUnderline?.());

const cellFgColor = (line: TerminalLinkLine, col: number): number | undefined =>
  line.getCell(col)?.getFgColor?.();

const sameContainerGeometry = (prev: RowGeometry, next: RowGeometry): boolean =>
  prev.leftBorderChar === next.leftBorderChar &&
  prev.leftBorderCol === next.leftBorderCol &&
  prev.rightBorderChar === next.rightBorderChar &&
  prev.rightBorderCol === next.rightBorderCol;

const couldRowBeContinuation = (prev: RowGeometry, next: RowGeometry): boolean => {
  if (prev.empty || next.empty) return false;
  if (next.isWrapped) return true;
  if (!sameContainerGeometry(prev, next)) return false;
  const nextSlice = next.text.slice(next.contentStart, next.contentEnd + 1);
  if (URL_SCHEME_PREFIX.test(nextSlice)) return false;
  return true;
};

const trimAssembledUrl = (
  segments: LinkSegment[],
): { text: string; end: { x: number; y: number } } | null => {
  let raw = segments.map((segment) => segment.text).join("");
  let trimmed = raw.replace(TRAILING_PUNCTUATION, "");
  while (trimmed.endsWith(")")) {
    const openCount = trimmed.split("(").length - 1;
    const closeCount = trimmed.split(")").length - 1;
    if (closeCount > openCount) {
      trimmed = trimmed.slice(0, -1);
    } else {
      break;
    }
  }
  if (trimmed.length < MIN_URL_LENGTH) return null;

  let charsToDrop = raw.length - trimmed.length;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (charsToDrop < seg.text.length) {
      return {
        text: trimmed,
        end: { x: seg.endCol - charsToDrop, y: seg.row },
      };
    }
    charsToDrop -= seg.text.length;
  }
  return null;
};

const isPositionInsideRange = (
  col: number,
  row: number,
  range: TerminalUrlLinkMatch["range"],
): boolean => {
  if (row < range.start.y || row > range.end.y) return false;
  if (range.start.y === range.end.y) return col >= range.start.x && col <= range.end.x;
  if (row === range.start.y) return col >= range.start.x;
  if (row === range.end.y) return col <= range.end.x;
  return true;
};

export interface TerminalLinkLookupOptions {
  cwd?: string;
  getCwd?: () => string | undefined;
  /**
   * File links open through /api/file-preview, which reads the wmux server's
   * own filesystem. Enable them only for panes running on that machine so a
   * path printed by an SSH or Windows pane never previews a same-named server
   * file. Defaults to disabled.
   */
  localFiles?: boolean | (() => boolean);
}

const allowsLocalFileLinks = (options?: TerminalLinkLookupOptions): boolean => {
  const value = options?.localFiles;
  return typeof value === "function" ? value() : value === true;
};

const resolveLookupCwd = (options?: TerminalLinkLookupOptions): string | undefined => {
  const raw = (options?.getCwd ? options.getCwd() : options?.cwd)?.trim();
  if (!raw || !raw.startsWith("/")) return undefined;
  return raw.replace(/\/+$/, "") || "/";
};

const inferHomeDirFromCwd = (cwd: string): string | undefined => {
  const match = /^(\/(?:home|Users)\/[^/]+)(?:\/|$)/.exec(cwd);
  return match?.[1];
};

const encodeLocalPathToFileUrl = (
  absolutePath: string,
  colonLine?: string,
  colonEnd?: string,
  colonCol?: string,
  hashAnchor?: string,
): string => {
  const encodedPath = absolutePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  let fileUrl = `file://${encodedPath}`;
  if (hashAnchor) {
    fileUrl += `#${hashAnchor}`;
  } else if (colonLine && colonEnd) {
    fileUrl += `#L${colonLine}-L${colonEnd}`;
  } else if (colonLine) {
    fileUrl += colonCol ? `:${colonLine}:${colonCol}` : `:${colonLine}`;
  }
  return fileUrl;
};

const parseTableRowCells = (
  row: number,
  text: string,
  allowSingleColContinuation = false,
): TableCellGeometry[] | null => {
  if (!text || TABLE_RULE_ONLY_REGEX.test(text)) return null;
  const sepCols: number[] = [];
  for (let col = 0; col < text.length; col += 1) {
    if (TABLE_COL_SEP_CHARS.has(text[col]!)) {
      sepCols.push(col);
    }
  }
  if (sepCols.length === 0) return null;

  const hasLeftOutside = text.slice(0, sepCols[0]!).trim().length > 0;
  const hasRightOutside = text.slice(sepCols[sepCols.length - 1]! + 1).trim().length > 0;
  const isMultiColumn =
    sepCols.length >= 3 ||
    (sepCols.length === 2 && (hasLeftOutside || hasRightOutside || allowSingleColContinuation)) ||
    (sepCols.length === 1 && sepCols[0]! > 0 && (hasLeftOutside || allowSingleColContinuation));
  if (!isMultiColumn) return null;

  const boundaries = [-1, ...sepCols, text.length];
  const cells: TableCellGeometry[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const leftSepCol = boundaries[i]!;
    const rightSepCol = boundaries[i + 1]!;
    let contentStart = leftSepCol + 1;
    while (contentStart < rightSepCol && text[contentStart] === " ") contentStart += 1;
    let contentEnd = rightSepCol - 1;
    while (contentEnd >= contentStart && text[contentEnd] === " ") contentEnd -= 1;
    const empty = contentEnd < contentStart;
    cells.push({
      row,
      leftSepCol,
      rightSepCol,
      contentStart: empty ? -1 : contentStart,
      contentEnd: empty ? -1 : contentEnd,
      text: empty ? "" : text.slice(contentStart, contentEnd + 1),
      empty,
    });
  }
  return cells;
};

const resolveRelativeLocalPath = (
  relPath: string,
  cwd: string | undefined,
  homeDir: string | undefined,
): string | null => {
  if (!cwd || !relPath || relPath.includes("/../") || relPath.startsWith("../")) return null;
  if (relPath.startsWith("~/")) {
    return homeDir ? `${homeDir}/${relPath.slice(2)}` : null;
  }
  if (relPath.startsWith("./")) {
    return cwd === "/" ? `/${relPath.slice(2)}` : `${cwd}/${relPath.slice(2)}`;
  }
  return cwd === "/" ? `/${relPath}` : `${cwd}/${relPath}`;
};

const segmentSpanOnRow = (
  segments: readonly LinkSegment[],
  matchedLength: number,
  targetRow: number,
): { startCol: number; endCol: number } | null => {
  let remaining = matchedLength;
  for (const seg of segments) {
    if (remaining <= 0) break;
    const used = Math.min(seg.text.length, remaining);
    if (seg.row === targetRow) {
      return {
        startCol: seg.startCol,
        endCol: seg.startCol + used - 1,
      };
    }
    remaining -= used;
  }
  return null;
};

const segmentEndPosition = (
  segments: readonly LinkSegment[],
  matchedLength: number,
): { x: number; y: number } | null => {
  let remaining = matchedLength;
  for (const seg of segments) {
    if (remaining <= seg.text.length) {
      return {
        x: seg.startCol + remaining - 1,
        y: seg.row,
      };
    }
    remaining -= seg.text.length;
  }
  return null;
};

const findTableCellLinks = (
  getRow: (row: number) => RowGeometry | null,
  targetRow: number,
  localFileLinks: boolean,
  cwd: string | undefined,
  homeDir: string | undefined,
): TerminalUrlLinkMatch[] | null => {
  const targetGeom = getRow(targetRow);
  if (!targetGeom || targetGeom.empty) return null;

  let targetCells = parseTableRowCells(targetRow, targetGeom.text, false);
  if (!targetCells) {
    // Handle continuation rows of a 2- or 3-column borderless table where outer
    // columns are blank (so only 1-2 │ separators appear with whitespace outside).
    const candidate = parseTableRowCells(targetRow, targetGeom.text, true);
    if (!candidate) return null;
    const candidateSeps = candidate
      .slice(0, -1)
      .map((cell) => cell.rightSepCol);
    let confirmed = false;
    for (let delta = 1; delta <= MAX_WRAP_ROWS && !confirmed; delta += 1) {
      for (const neighborRow of [targetRow - delta, targetRow + delta]) {
        const neighbor = getRow(neighborRow);
        if (!neighbor) continue;
        const neighborCells = parseTableRowCells(neighborRow, neighbor.text, false);
        if (
          neighborCells &&
          candidateSeps.every((sep) => neighborCells.some((cell) => cell.rightSepCol === sep))
        ) {
          confirmed = true;
          break;
        }
      }
    }
    if (!confirmed) return null;
    targetCells = candidate;
  }

  const rowCellsCache = new Map<number, TableCellGeometry[] | null>();
  rowCellsCache.set(targetRow, targetCells);
  const getCellAt = (
    row: number,
    leftSepCol: number,
    rightSepCol: number,
  ): TableCellGeometry | null => {
    if (!rowCellsCache.has(row)) {
      const geom = getRow(row);
      rowCellsCache.set(row, geom ? parseTableRowCells(row, geom.text, true) : null);
    }
    const cells = rowCellsCache.get(row);
    if (!cells) return null;
    return (
      cells.find((cell) => cell.leftSepCol === leftSepCol && cell.rightSepCol === rightSepCol) ??
      null
    );
  };

  const results: TerminalUrlLinkMatch[] = [];
  const pushCellMatch = (url: string, startCol: number, endCol: number) => {
    const overlaps = results.some(
      (existing) =>
        isPositionInsideRange(startCol, targetRow, existing.range) ||
        isPositionInsideRange(endCol, targetRow, existing.range) ||
        (existing.range.start.y === targetRow &&
          existing.range.end.y === targetRow &&
          existing.range.start.x >= startCol &&
          existing.range.end.x <= endCol),
    );
    if (overlaps) return;
    results.push({
      text: url,
      range: {
        start: { x: startCol, y: targetRow },
        end: { x: endCol, y: targetRow },
      },
    });
  };

  for (const targetCell of targetCells) {
    if (targetCell.empty) continue;

    // Collect contiguous non-empty rows of this table column around targetRow.
    const colCells: TableCellGeometry[] = [];
    for (let r = targetRow - 1; r >= Math.max(0, targetRow - MAX_WRAP_ROWS); r -= 1) {
      const cell = getCellAt(r, targetCell.leftSepCol, targetCell.rightSepCol);
      if (!cell || cell.empty) break;
      colCells.unshift(cell);
    }
    colCells.push(targetCell);
    for (let r = targetRow + 1; r <= targetRow + MAX_WRAP_ROWS; r += 1) {
      const cell = getCellAt(r, targetCell.leftSepCol, targetCell.rightSepCol);
      if (!cell || cell.empty) break;
      colCells.push(cell);
    }

    const canWrapFromCell = (
      curCell: TableCellGeometry,
      nextCell: TableCellGeometry,
      contText: string,
      assembledSoFar: string,
      isPath: boolean,
    ): boolean => {
      if (!contText) return false;
      if (URL_SCHEME_PREFIX.test(contText)) return false;

      // If this isn't column 0 and column 0 transitions from blank to non-blank,
      // nextCell starts a new logical table row (e.g. packed Markdown tables).
      if (curCell.leftSepCol >= 0) {
        const curRowCells = rowCellsCache.get(curCell.row);
        const nextRowCells = rowCellsCache.get(nextCell.row);
        const curCol0 = curRowCells?.[0];
        const nextCol0 = nextRowCells?.[0];
        if (curCol0 && nextCol0 && curCol0.empty && !nextCol0.empty) {
          return false;
        }
      }

      const rightMargin = curCell.rightSepCol - 1 - curCell.contentEnd;
      if (isPath && COMPLETE_LOCAL_PATH_END_REGEX.test(assembledSoFar)) {
        // A path that already ends with a recognized extension continues only
        // when its text reached the column edge, where it may have been cut
        // mid-extension (.ts|x, .h|tml, .js|on) or before a :line/#L anchor,
        // and the next cell does not begin a new path.
        return rightMargin <= 2 && !NEW_LOCAL_PATH_ROOT_REGEX.test(contText);
      }

      if (rightMargin <= 2) return true;
      return (
        contText.length > Math.max(0, rightMargin - 1) &&
        /[/:_-]$/.test(assembledSoFar)
      );
    };

    // Track cells already consumed by an assembled link starting above.
    const claimedRanges: Array<{ row: number; startCol: number; endCol: number }> = [];
    const isClaimed = (row: number, col: number): boolean =>
      claimedRanges.some((r) => r.row === row && col >= r.startCol && col <= r.endCol);

    for (let i = 0; i < colCells.length; i += 1) {
      const startCell = colCells[i]!;
      if (startCell.row > targetRow) break;

      // 1) URLs wrapped inside this table column.
      URL_REGEX.lastIndex = 0;
      let urlMatch = URL_REGEX.exec(startCell.text);
      while (urlMatch !== null) {
        const hierarchicalScheme = urlMatch[1]?.toLowerCase();
        if (
          hierarchicalScheme &&
          (hierarchicalScheme === "file"
            ? !localFileLinks
            : BLOCKED_URL_SCHEMES.has(hierarchicalScheme))
        ) {
          urlMatch = URL_REGEX.exec(startCell.text);
          continue;
        }
        const startCol = startCell.contentStart + urlMatch.index;
        const endCol = startCol + urlMatch[0].length - 1;
        if (isClaimed(startCell.row, startCol)) {
          urlMatch = URL_REGEX.exec(startCell.text);
          continue;
        }
        const segments: LinkSegment[] = [
          { row: startCell.row, startCol, endCol, text: urlMatch[0] },
        ];
        let segIdx = i;
        let curCell = startCell;
        let curEndCol = endCol;
        let assembledSoFar = urlMatch[0];
        while (curEndCol === curCell.contentEnd && segIdx + 1 < colCells.length) {
          const nextCell = colCells[segIdx + 1]!;
          const contMatch = URL_CONT_REGEX.exec(nextCell.text);
          if (!contMatch) break;
          const contText = contMatch[0];
          if (!canWrapFromCell(curCell, nextCell, contText, assembledSoFar, false)) break;
          const contEndCol = nextCell.contentStart + contText.length - 1;
          segments.push({
            row: nextCell.row,
            startCol: nextCell.contentStart,
            endCol: contEndCol,
            text: contText,
          });
          assembledSoFar += contText;
          segIdx += 1;
          curCell = nextCell;
          curEndCol = contEndCol;
        }
        const assembled = trimAssembledUrl(segments);
        if (assembled && isClickableTerminalLinkUrl(assembled.text)) {
          for (const seg of segments) {
            claimedRanges.push({ row: seg.row, startCol: seg.startCol, endCol: seg.endCol });
          }
          const span = segmentSpanOnRow(segments, assembled.text.length, targetRow);
          if (span) pushCellMatch(assembled.text, span.startCol, span.endCol);
        }
        urlMatch = URL_REGEX.exec(startCell.text);
      }

      // 2) Standalone POSIX file paths (absolute or relative) wrapped inside this table column.
      if (!localFileLinks) continue;
      const scanPathStarts = (startRegex: RegExp, anchoredRegex: RegExp, isRelative: boolean) => {
        startRegex.lastIndex = 0;
        let pathStart = startRegex.exec(startCell.text);
        while (pathStart !== null) {
          const startCol = startCell.contentStart + pathStart.index;
          const endCol = startCol + pathStart[0].length - 1;
          if (isClaimed(startCell.row, startCol)) {
            pathStart = startRegex.exec(startCell.text);
            continue;
          }
          const segments: LinkSegment[] = [
            { row: startCell.row, startCol, endCol, text: pathStart[0] },
          ];
          let segIdx = i;
          let curCell = startCell;
          let curEndCol = endCol;
          let assembledSoFar = pathStart[0];
          while (curEndCol === curCell.contentEnd && segIdx + 1 < colCells.length) {
            const nextCell = colCells[segIdx + 1]!;
            const contMatch = PATH_CONT_REGEX.exec(nextCell.text);
            if (!contMatch) break;
            const contText = contMatch[0];
            if (!canWrapFromCell(curCell, nextCell, contText, assembledSoFar, true)) break;
            const contEndCol = nextCell.contentStart + contText.length - 1;
            segments.push({
              row: nextCell.row,
              startCol: nextCell.contentStart,
              endCol: contEndCol,
              text: contText,
            });
            assembledSoFar += contText;
            segIdx += 1;
            curCell = nextCell;
            curEndCol = contEndCol;
          }
          const fullMatch = anchoredRegex.exec(assembledSoFar);
          if (fullMatch && fullMatch[1]) {
            const rawPath = fullMatch[1];
            const resolved = isRelative
              ? resolveRelativeLocalPath(rawPath, cwd, homeDir)
              : !rawPath.includes("/../") && !rawPath.endsWith("/..")
                ? rawPath
                : null;
            if (resolved) {
              const fileUrl = encodeLocalPathToFileUrl(
                resolved,
                fullMatch[2],
                fullMatch[3],
                fullMatch[4],
                fullMatch[5],
              );
              if (isSidePanelFileLinkUrl(fileUrl)) {
                let rem = fullMatch[0].length;
                for (const seg of segments) {
                  if (rem <= 0) break;
                  const used = Math.min(seg.text.length, rem);
                  claimedRanges.push({
                    row: seg.row,
                    startCol: seg.startCol,
                    endCol: seg.startCol + used - 1,
                  });
                  rem -= used;
                }
                const span = segmentSpanOnRow(segments, fullMatch[0].length, targetRow);
                if (span) pushCellMatch(fileUrl, span.startCol, span.endCol);
              }
            }
          }
          pathStart = startRegex.exec(startCell.text);
        }
      };

      scanPathStarts(LOCAL_PATH_START_REGEX, ANCHORED_LOCAL_FILE_PATH_REGEX, false);
      if (cwd) {
        scanPathStarts(RELATIVE_PATH_START_REGEX, ANCHORED_RELATIVE_FILE_PATH_REGEX, true);
      }
    }
  }

  return results;
};

export const findTerminalUrlLinks = (
  buffer: TerminalLinkBuffer,
  targetRow: number,
  options?: TerminalLinkLookupOptions,
): TerminalUrlLinkMatch[] => {
  const localFileLinks = allowsLocalFileLinks(options);
  const rowCache = new Map<number, RowGeometry | null>();
  const getRow = (row: number): RowGeometry | null => {
    if (!rowCache.has(row)) rowCache.set(row, inspectRow(buffer, row));
    return rowCache.get(row) ?? null;
  };

  const target = getRow(targetRow);
  if (!target || target.empty) return [];

  const cwd = localFileLinks ? resolveLookupCwd(options) : undefined;
  const homeDir = cwd ? inferHomeDirFromCwd(cwd) : undefined;

  // If targetRow belongs to a multi-column box-drawing table (e.g. Markdown
  // tables rendered by agy/Codex/Rich), resolve links within each table column
  // so wrapped paths/URLs reassemble cleanly without bleeding across │ borders.
  const tableMatches = findTableCellLinks(getRow, targetRow, localFileLinks, cwd, homeDir);
  if (tableMatches !== null) {
    return tableMatches;
  }

  // Walk backward to locate the top of any soft- or hard-wrapped block
  // that might contain a URL continuing onto targetRow.
  let blockStartRow = targetRow;
  let stepsBack = 0;
  while (blockStartRow > 0 && stepsBack < MAX_WRAP_ROWS) {
    const cur = getRow(blockStartRow);
    const prev = getRow(blockStartRow - 1);
    if (!cur || !prev || !couldRowBeContinuation(prev, cur)) break;
    blockStartRow -= 1;
    stepsBack += 1;
  }

  const found: TerminalUrlLinkMatch[] = [];

  for (let row = blockStartRow; row <= targetRow; row += 1) {
    const startGeom = getRow(row);
    if (!startGeom || startGeom.empty) continue;

    const scanStart = startGeom.contentStart;
    const scanSlice = startGeom.text.slice(scanStart, startGeom.contentEnd + 1);
    URL_REGEX.lastIndex = 0;

    let match = URL_REGEX.exec(scanSlice);
    while (match !== null) {
      const hierarchicalScheme = match[1]?.toLowerCase();
      if (
        hierarchicalScheme &&
        (hierarchicalScheme === "file"
          ? !localFileLinks
          : BLOCKED_URL_SCHEMES.has(hierarchicalScheme))
      ) {
        match = URL_REGEX.exec(scanSlice);
        continue;
      }
      const matchStartCol = scanStart + match.index;
      const matchEndCol = matchStartCol + match[0].length - 1;

      if (found.some((existing) => isPositionInsideRange(matchStartCol, row, existing.range))) {
        match = URL_REGEX.exec(scanSlice);
        continue;
      }

      const segments: LinkSegment[] = [
        {
          row,
          startCol: matchStartCol,
          endCol: matchEndCol,
          text: match[0],
        },
      ];

      let curGeom = startGeom;
      let curSegEndCol = matchEndCol;
      let wrapCount = 0;

      while (curSegEndCol === curGeom.contentEnd && wrapCount < MAX_WRAP_ROWS) {
        const nextGeom = getRow(curGeom.row + 1);
        if (!nextGeom || nextGeom.empty) break;

        if (nextGeom.isWrapped) {
          const contMatch = URL_CONT_REGEX.exec(nextGeom.text);
          if (!contMatch) break;
          const contText = contMatch[0];
          const contEndCol = contText.length - 1;
          segments.push({
            row: nextGeom.row,
            startCol: 0,
            endCol: contEndCol,
            text: contText,
          });
          curGeom = nextGeom;
          curSegEndCol = contEndCol;
          wrapCount += 1;
          continue;
        }

        if (!sameContainerGeometry(curGeom, nextGeom)) break;

        const curLineSlice = curGeom.text.slice(curGeom.contentStart, curGeom.contentEnd + 1);
        const bulletMatch = LIST_BULLET_PREFIX_REGEX.exec(curLineSlice);
        const bulletContentStart = bulletMatch
          ? curGeom.contentStart + bulletMatch[0].length
          : -1;
        const indentMatches =
          nextGeom.contentStart === curGeom.contentStart ||
          (curGeom.row === row && nextGeom.contentStart === matchStartCol) ||
          (bulletContentStart >= 0 && nextGeom.contentStart === bulletContentStart);
        if (!indentMatches) break;

        const nextSlice = nextGeom.text.slice(nextGeom.contentStart, nextGeom.contentEnd + 1);
        const contMatch = URL_CONT_REGEX.exec(nextSlice);
        if (!contMatch) break;
        if (URL_SCHEME_PREFIX.test(contMatch[0])) break;

        const curUnderlined = isCellUnderlined(curGeom.line, curSegEndCol);
        const nextUnderlined = isCellUnderlined(nextGeom.line, nextGeom.contentStart);
        if (curUnderlined !== nextUnderlined) break;

        const curFg = cellFgColor(curGeom.line, curSegEndCol);
        const nextFg = cellFgColor(nextGeom.line, nextGeom.contentStart);
        const sameStyledUnderline =
          curUnderlined &&
          nextUnderlined &&
          (curFg === undefined || nextFg === undefined || curFg === nextFg);

        let contText = contMatch[0];
        if (sameStyledUnderline) {
          let styledLen = 0;
          while (styledLen < contText.length) {
            const col = nextGeom.contentStart + styledLen;
            const fg = cellFgColor(nextGeom.line, col);
            if (!isCellUnderlined(nextGeom.line, col)) break;
            if (curFg !== undefined && fg !== undefined && fg !== curFg) break;
            styledLen += 1;
          }
          contText = contText.slice(0, styledLen);
          if (!contText) break;
        }

        const rightMargin = curGeom.rightBoundary - 1 - curGeom.contentEnd;
        const maxRightMargin = Math.max(8, curGeom.contentStart + 4);
        const curContentWidth = curGeom.contentEnd - curGeom.contentStart + 1;
        const nearRightEdge = rightMargin <= maxRightMargin;
        const nextHasSpaces = contText.length < nextSlice.length;
        const fixedWidthWrap =
          curContentWidth >= MIN_FIXED_WRAP_WIDTH &&
          (sameStyledUnderline ||
            (!nextHasSpaces &&
              (nextGeom.contentEnd === curGeom.contentEnd ||
                URL_SYNTAX_CHAR.test(contText) ||
                DANGLING_URL_END.test(segments[segments.length - 1]!.text))));

        if (!nearRightEdge && !fixedWidthWrap) break;

        if (!sameStyledUnderline) {
          const startedInline = matchStartCol > startGeom.contentStart;
          if (nextHasSpaces) {
            const prevText = segments[segments.length - 1]!.text;
            const looksLikeUrlPart =
              URL_SYNTAX_CHAR.test(contText) || DANGLING_URL_END.test(prevText);
            if (!looksLikeUrlPart) break;
          } else if (startedInline && !nearRightEdge) {
            const prevText = segments[segments.length - 1]!.text;
            if (!URL_SYNTAX_CHAR.test(contText) && !DANGLING_URL_END.test(prevText)) break;
          }
        }

        const contEndCol = nextGeom.contentStart + contText.length - 1;
        segments.push({
          row: nextGeom.row,
          startCol: nextGeom.contentStart,
          endCol: contEndCol,
          text: contText,
        });
        curGeom = nextGeom;
        curSegEndCol = contEndCol;
        wrapCount += 1;
      }

      const assembled = trimAssembledUrl(segments);
      if (assembled && isClickableTerminalLinkUrl(assembled.text)) {
        found.push({
          text: assembled.text,
          range: {
            start: { x: matchStartCol, y: row },
            end: assembled.end,
          },
        });
      }

      match = URL_REGEX.exec(scanSlice);
    }

    // Also detect standalone POSIX file paths (absolute /path/to/file.ext, or
    // relative ./file.md / dir/file.html / ~/file.md when pane cwd is known)
    // including soft-wrapped terminal continuations, with optional :line,
    // :line:col, :start-end, or #Lstart-Lend anchors.
    if (localFileLinks) {
      const scanWrappedLocalPaths = (
        startRegex: RegExp,
        anchoredRegex: RegExp,
        isRelative: boolean,
      ) => {
        startRegex.lastIndex = 0;
        let pathStart = startRegex.exec(scanSlice);
        while (pathStart !== null) {
          const matchStartCol = scanStart + pathStart.index;
          const matchEndCol = matchStartCol + pathStart[0].length - 1;
          if (found.some((existing) => isPositionInsideRange(matchStartCol, row, existing.range))) {
            pathStart = startRegex.exec(scanSlice);
            continue;
          }
          const segments: Array<LinkSegment & { hardWrapped?: boolean }> = [
            { row, startCol: matchStartCol, endCol: matchEndCol, text: pathStart[0] },
          ];
          let curGeom = startGeom;
          let curSegEndCol = matchEndCol;
          let wrapCount = 0;
          let assembledSoFar = pathStart[0];
          while (curSegEndCol === curGeom.contentEnd && wrapCount < MAX_WRAP_ROWS) {
            const nextGeom = getRow(curGeom.row + 1);
            if (!nextGeom || nextGeom.empty) break;
            if (nextGeom.isWrapped) {
              const contMatch = PATH_CONT_REGEX.exec(nextGeom.text);
              if (!contMatch) break;
              const contText = contMatch[0];
              const contEndCol = contText.length - 1;
              segments.push({
                row: nextGeom.row,
                startCol: 0,
                endCol: contEndCol,
                text: contText,
              });
              assembledSoFar += contText;
              curGeom = nextGeom;
              curSegEndCol = contEndCol;
              wrapCount += 1;
              continue;
            }

            // Support TUI hard-wrapped paths (e.g. agy / Codex / Rich prose and bullet lists).
            if (!sameContainerGeometry(curGeom, nextGeom)) break;
            const curLineSlice = curGeom.text.slice(curGeom.contentStart, curGeom.contentEnd + 1);
            const bulletMatch = LIST_BULLET_PREFIX_REGEX.exec(curLineSlice);
            const bulletContentStart = bulletMatch
              ? curGeom.contentStart + bulletMatch[0].length
              : -1;
            const indentMatches =
              nextGeom.contentStart === curGeom.contentStart ||
              (curGeom.row === row && nextGeom.contentStart === matchStartCol) ||
              (bulletContentStart >= 0 && nextGeom.contentStart === bulletContentStart);
            if (!indentMatches) break;

            const rightMargin = curGeom.rightBoundary - 1 - curGeom.contentEnd;
            const maxRightMargin = Math.max(8, curGeom.contentStart + 4);
            const curContentWidth = curGeom.contentEnd - curGeom.contentStart + 1;
            const nearRightEdge = rightMargin <= maxRightMargin;
            const fixedWidthWrap = curContentWidth >= MIN_FIXED_WRAP_WIDTH;
            if (!nearRightEdge && !fixedWidthWrap) break;

            const nextSlice = nextGeom.text.slice(nextGeom.contentStart, nextGeom.contentEnd + 1);
            const contMatch = PATH_CONT_REGEX.exec(nextSlice);
            if (!contMatch) break;
            const contText = contMatch[0];
            if (URL_SCHEME_PREFIX.test(contText)) break;

            // If the path so far is already a valid complete path, only continue across a
            // hard wrap when it was split right at the column edge AND the continuation
            // either begins with a path/anchor delimiter or completes a known extension
            // (e.g. .ts + x -> .tsx), never gluing ordinary prose words onto a finished path.
            const alreadyComplete = Boolean(anchoredRegex.exec(assembledSoFar));
            if (alreadyComplete) {
              if (rightMargin > 2 || NEW_LOCAL_PATH_ROOT_REGEX.test(contText)) break;
              const startsWithPathOrAnchorChar = /^[/.:_#-]|^[A-Za-z0-9_-]+\//.test(contText);
              const completesKnownExt = KNOWN_LOCAL_FILE_EXT_END_REGEX.test(assembledSoFar + contText);
              if (!startsWithPathOrAnchorChar && !completesKnownExt) break;
            }

            const contEndCol = nextGeom.contentStart + contText.length - 1;
            segments.push({
              row: nextGeom.row,
              startCol: nextGeom.contentStart,
              endCol: contEndCol,
              text: contText,
              hardWrapped: true,
            });
            assembledSoFar += contText;
            curGeom = nextGeom;
            curSegEndCol = contEndCol;
            wrapCount += 1;
          }

          // Pick the longest segment prefix that yields a valid anchored path match
          // so a speculative hard-wrap continuation that didn't complete a path still
          // falls back cleanly to an earlier complete match.
          let fullMatch: RegExpExecArray | null = null;
          let matchedSegments: readonly LinkSegment[] = segments;
          for (let segCount = segments.length; segCount >= 1; segCount -= 1) {
            const candidateSegments = segments.slice(0, segCount);
            const candidateRaw = candidateSegments.map((seg) => seg.text).join("");
            const candidateMatch = anchoredRegex.exec(candidateRaw);
            if (candidateMatch && candidateMatch[1]) {
              fullMatch = candidateMatch;
              matchedSegments = candidateSegments;
              break;
            }
          }
          if (fullMatch && fullMatch[1]) {
            const rawPath = fullMatch[1];
            const resolved = isRelative
              ? resolveRelativeLocalPath(rawPath, cwd, homeDir)
              : !rawPath.includes("/../") && !rawPath.endsWith("/..")
                ? rawPath
                : null;
            const endPos = resolved ? segmentEndPosition(matchedSegments, fullMatch[0].length) : null;
            if (resolved && endPos) {
              const overlapsExisting = found.some(
                (existing) =>
                  isPositionInsideRange(matchStartCol, row, existing.range) ||
                  isPositionInsideRange(endPos.x, endPos.y, existing.range) ||
                  (existing.range.start.y === row &&
                    existing.range.end.y === endPos.y &&
                    existing.range.start.x >= matchStartCol &&
                    existing.range.end.x <= endPos.x),
              );
              if (!overlapsExisting) {
                const fileUrl = encodeLocalPathToFileUrl(
                  resolved,
                  fullMatch[2],
                  fullMatch[3],
                  fullMatch[4],
                  fullMatch[5],
                );
                if (isSidePanelFileLinkUrl(fileUrl)) {
                  found.push({
                    text: fileUrl,
                    range: {
                      start: { x: matchStartCol, y: row },
                      end: endPos,
                    },
                  });
                }
              }
            }
          }
          pathStart = startRegex.exec(scanSlice);
        }
      };

      scanWrappedLocalPaths(LOCAL_PATH_START_REGEX, ANCHORED_LOCAL_FILE_PATH_REGEX, false);
      if (cwd) {
        scanWrappedLocalPaths(RELATIVE_PATH_START_REGEX, ANCHORED_RELATIVE_FILE_PATH_REGEX, true);
      }
    }
  }

  return found.filter(
    (link) => link.range.start.y <= targetRow && link.range.end.y >= targetRow,
  );
};

export const isSafeTerminalLinkUrl = (url: string): boolean => {
  const trimmed = url.trim();
  const match = URL_SCHEME_PREFIX.exec(trimmed);
  if (!match) return false;
  const hierarchicalScheme = match[1]?.toLowerCase();
  if (hierarchicalScheme && BLOCKED_URL_SCHEMES.has(hierarchicalScheme)) return false;
  return true;
};

export interface ParsedFileTerminalLink {
  url: string;
  path: string;
  startLine?: number;
  endLine?: number;
  column?: number;
}

const FILE_HASH_LINE_RE = /^#L?(\d+)(?:-L?(\d+))?$/i;
const FILE_PATH_LINE_RANGE_RE = /^(.*):(\d+)-(\d+)$/;
const FILE_PATH_LINE_COL_RE = /^(.*):(\d+):(\d+)$/;
const FILE_PATH_LINE_RE = /^(.*):(\d+)$/;

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
};

export const parseFileTerminalLinkUrl = (url: string): ParsedFileTerminalLink | null => {
  const trimmed = url.trim();
  if (!/^file:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== "" && host !== "localhost") return null;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (!decodedPath.startsWith("/") || decodedPath.includes("\0")) return null;

  let startLine: number | undefined;
  let endLine: number | undefined;
  let column: number | undefined;

  if (parsed.hash) {
    const hashMatch = FILE_HASH_LINE_RE.exec(parsed.hash);
    if (hashMatch) {
      startLine = parsePositiveInt(hashMatch[1]);
      endLine = parsePositiveInt(hashMatch[2]);
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        [startLine, endLine] = [endLine, startLine];
      }
    }
  }

  if (startLine === undefined) {
    const lineRangeMatch = FILE_PATH_LINE_RANGE_RE.exec(decodedPath);
    const lineColMatch = !lineRangeMatch ? FILE_PATH_LINE_COL_RE.exec(decodedPath) : null;
    if (lineRangeMatch && lineRangeMatch[1] && lineRangeMatch[1].startsWith("/")) {
      const parsedStart = parsePositiveInt(lineRangeMatch[2]);
      const parsedEnd = parsePositiveInt(lineRangeMatch[3]);
      if (parsedStart !== undefined && parsedEnd !== undefined) {
        decodedPath = lineRangeMatch[1];
        startLine = Math.min(parsedStart, parsedEnd);
        endLine = Math.max(parsedStart, parsedEnd);
      }
    } else if (lineColMatch && lineColMatch[1] && lineColMatch[1].startsWith("/")) {
      const parsedLine = parsePositiveInt(lineColMatch[2]);
      const parsedCol = parsePositiveInt(lineColMatch[3]);
      if (parsedLine !== undefined && parsedCol !== undefined) {
        decodedPath = lineColMatch[1];
        startLine = parsedLine;
        column = parsedCol;
      }
    } else {
      const lineMatch = FILE_PATH_LINE_RE.exec(decodedPath);
      if (lineMatch && lineMatch[1] && lineMatch[1].startsWith("/")) {
        const parsedLine = parsePositiveInt(lineMatch[2]);
        if (parsedLine !== undefined) {
          decodedPath = lineMatch[1];
          startLine = parsedLine;
        }
      }
    }
  }

  if (decodedPath.length < 2) return null;
  return {
    url: trimmed,
    path: decodedPath,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(column !== undefined ? { column } : {}),
  };
};

export const isSidePanelFileLinkUrl = (url: string): boolean =>
  parseFileTerminalLinkUrl(url) !== null;

const normalizeHostname = (hostname: string): string =>
  hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

const parseIpv4Octets = (host: string): [number, number, number, number] | null => {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number.parseInt(part, 10);
    if (value < 0 || value > 255) return null;
    nums.push(value);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
};

const isLocalOrTailnetHostname = (hostname: string, currentHostname?: string): boolean => {
  const host = normalizeHostname(hostname);
  if (!host) return false;
  if (currentHostname && host === normalizeHostname(currentHostname)) return true;

  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "0.0.0.0") {
    return true;
  }

  if (
    host.endsWith(".ts.net") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }

  const ipv4 = parseIpv4Octets(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return true; // Loopback
    if (a === 10) return true; // RFC 1918
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
    if (a === 192 && b === 168) return true; // RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // Link-local
    return false;
  }

  // IPv6 ULA (fc00::/7, including Tailscale fd7a:115c:a1e0::/48) and link-local (fe80::/10)
  if (host.includes(":")) {
    return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  }

  // Unqualified single-label hostname (e.g. http://haswell:7447 or MagicDNS short name)
  if (!host.includes(".")) return true;

  return false;
};

export const isWebTerminalLinkUrl = (url: string): boolean =>
  /^https?:\/\//i.test(url.trim());

export const isSidePanelWebLinkUrl = (url: string, currentHostname?: string): boolean => {
  const trimmed = url.trim();
  if (!isWebTerminalLinkUrl(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  return isLocalOrTailnetHostname(parsed.hostname, currentHostname);
};

export const isSidePanelLinkUrl = (url: string, currentHostname?: string): boolean =>
  isSidePanelFileLinkUrl(url) || isSidePanelWebLinkUrl(url, currentHostname);

export const isClickableTerminalLinkUrl = (url: string): boolean =>
  isSafeTerminalLinkUrl(url) || isSidePanelFileLinkUrl(url);

const EXTERNAL_PROTOCOL_IFRAME_CLEANUP_MS = 1_500;

const dispatchExternalProtocolUrl = (url: string): boolean => {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return false;
  }
  const body = document.body;
  if (body && typeof body.appendChild === "function") {
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.src = url;
    body.appendChild(iframe);
    const cleanup = () => {
      if (typeof iframe.remove === "function") iframe.remove();
      else iframe.parentNode?.removeChild?.(iframe);
    };
    if (typeof setTimeout === "function") {
      setTimeout(cleanup, EXTERNAL_PROTOCOL_IFRAME_CLEANUP_MS);
    } else {
      cleanup();
    }
    return true;
  }
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.rel = "noopener noreferrer";
  anchor.click();
  return true;
};

export const openTerminalLinkUrl = (
  url: string,
  openWindow?: (url?: string | URL, target?: string, features?: string) => Window | null,
  openExternal?: (url: string) => void,
): boolean => {
  const trimmed = url.trim();
  if (!isSafeTerminalLinkUrl(trimmed)) return false;
  if (isWebTerminalLinkUrl(trimmed)) {
    const opener = openWindow ?? (typeof window !== "undefined" ? window.open.bind(window) : undefined);
    if (!opener) return false;
    opener(trimmed, "_blank", "noopener,noreferrer");
    return true;
  }
  if (openExternal) {
    openExternal(trimmed);
    return true;
  }
  if (dispatchExternalProtocolUrl(trimmed)) return true;
  if (openWindow) {
    openWindow(trimmed, "_self");
    return true;
  }
  return false;
};

export const effectiveTerminalScrollbackLength = (
  term: Pick<TerminalWithLinkSurface, "wasmTerm" | "buffer">,
): number => {
  if (term.wasmTerm?.isAlternateScreen?.() || term.buffer?.active?.type === "alternate") {
    return 0;
  }
  return term.wasmTerm?.getScrollbackLength?.() ?? 0;
};

export const findTerminalLinkAtCell = (
  term: TerminalWithLinkSurface,
  col: number,
  bufferRow: number,
  options?: TerminalLinkLookupOptions,
): string | null => {
  const buffer = term.buffer?.active;
  if (!buffer || col < 0 || bufferRow < 0 || bufferRow >= buffer.length) return null;
  const line = buffer.getLine(bufferRow);
  if (!line || col >= line.length) return null;

  // Check OSC 8 hyperlinks first to match ghostty-web provider priority.
  const cell = line.getCell(col);
  if (cell && (cell.getHyperlinkId?.() ?? 0) > 0 && term.wasmTerm) {
    const scrollbackLen = effectiveTerminalScrollbackLength(term);
    const screenRow = bufferRow - scrollbackLen;
    const uri =
      screenRow < 0
        ? term.wasmTerm.getScrollbackHyperlinkUri?.(bufferRow, col)
        : term.wasmTerm.getHyperlinkUri?.(screenRow, col);
    if (
      uri &&
      (isSafeTerminalLinkUrl(uri) ||
        (allowsLocalFileLinks(options) && isSidePanelFileLinkUrl(uri)))
    ) {
      return uri.trim();
    }
  }

  const matches = findTerminalUrlLinks(buffer, bufferRow, options);
  const hit = matches.find((match) => isPositionInsideRange(col, bufferRow, match.range));
  return hit && isClickableTerminalLinkUrl(hit.text) ? hit.text : null;
};

export const findTerminalLinkAtClientPoint = (
  term: TerminalWithLinkSurface,
  clientX: number,
  clientY: number,
  options?: TerminalLinkLookupOptions,
): string | null => {
  const canvas = term.canvas;
  const renderer = term.renderer;
  if (!canvas || !renderer) return null;
  const rect = canvas.getBoundingClientRect();
  if (
    rect.width <= 0
    || rect.height <= 0
    || clientX < rect.left
    || clientX >= rect.right
    || clientY < rect.top
    || clientY >= rect.bottom
  ) {
    return null;
  }
  const metrics = renderer.getMetrics?.();
  const charWidth = renderer.charWidth ?? metrics?.width ?? 0;
  const charHeight = renderer.charHeight ?? metrics?.height ?? 0;
  if (charWidth <= 0 || charHeight <= 0) return null;

  const col = Math.floor((clientX - rect.left) / charWidth);
  const viewportRow = Math.floor((clientY - rect.top) / charHeight);
  if (col < 0 || viewportRow < 0) return null;
  if (typeof term.cols === "number" && col >= term.cols) return null;
  if (typeof term.rows === "number" && viewportRow >= term.rows) return null;

  const scrollbackLen = effectiveTerminalScrollbackLength(term);
  const rawViewportY = typeof term.getViewportY === "function" ? term.getViewportY() : (term.viewportY ?? 0);
  const viewportY = scrollbackLen > 0 ? Math.max(0, Math.floor(rawViewportY)) : 0;
  const bufferRow = scrollbackLen + viewportRow - viewportY;
  return findTerminalLinkAtCell(term, col, bufferRow, options);
};

export const isTouchLinkTapMatch = (
  pending: PendingTouchLinkTap | null,
  clientX: number,
  clientY: number,
  now = Date.now(),
  maxAgeMs = 750,
  maxDistancePx = 24,
): boolean =>
  pending !== null
  && now - pending.at <= maxAgeMs
  && Math.hypot(clientX - pending.x, clientY - pending.y) <= maxDistancePx;

export const createWrappedUrlLinkProvider = (
  term: TerminalWithLinkDetector,
  openUrl: (url: string) => void = (url) => {
    openTerminalLinkUrl(url);
  },
  options?: TerminalLinkLookupOptions,
): ILinkProvider => ({
  provideLinks(y: number, callback: (links: ILink[] | undefined) => void) {
    const buffer = term.buffer?.active;
    if (!buffer) {
      callback(undefined);
      return;
    }
    const matches = findTerminalUrlLinks(buffer, y, options);
    if (matches.length === 0) {
      callback(undefined);
      return;
    }
    callback(
      matches.map((match) => ({
        text: match.text,
        range: match.range,
        activate: (event: MouseEvent) => {
          if (event.ctrlKey || event.metaKey) openUrl(match.text);
        },
      })),
    );
  },
  dispose() {},
});

const isBuiltInUrlRegexProvider = (provider: ILinkProvider): boolean =>
  typeof (provider as { lineToText?: unknown }).lineToText === "function";

const guardedWasmTerms = new WeakSet<object>();

/**
 * ghostty-vt's WASM `SCROLLBACK_ROWS` counter increments when a partial scroll
 * region (DECSTBM) scrolls inside the alternate screen, even though the
 * alternate buffer has no scrollback (`buffer.alternate.length === rows`).
 * That shifts link hover, Ctrl+Click, OSC 8 lookup, selection, and scrollbar
 * coordinates off-screen until a replay resets the terminal. Return 0 while
 * the alternate screen is active so all coordinate math stays aligned.
 */
export const guardAlternateScreenScrollback = (term: TerminalWithLinkSurface): void => {
  const wasmTerm = term.wasmTerm;
  if (!wasmTerm || typeof wasmTerm.getScrollbackLength !== "function" || guardedWasmTerms.has(wasmTerm)) {
    return;
  }
  const rawGetScrollbackLength = wasmTerm.getScrollbackLength.bind(wasmTerm);
  wasmTerm.getScrollbackLength = () =>
    wasmTerm.isAlternateScreen?.() ? 0 : rawGetScrollbackLength();
  guardedWasmTerms.add(wasmTerm);
};

export const invalidateTerminalLinkCache = (term: Terminal): void => {
  const internalTerm = term as unknown as TerminalWithLinkDetector;
  internalTerm.linkDetector?.invalidateCache?.();
};

export const installWrappedUrlLinkProvider = (
  term: Terminal,
  openUrl?: (url: string) => void,
  options?: TerminalLinkLookupOptions,
): void => {
  const internalTerm = term as unknown as TerminalWithLinkDetector;
  guardAlternateScreenScrollback(internalTerm);
  const provider = createWrappedUrlLinkProvider(internalTerm, openUrl, options);
  const detector = internalTerm.linkDetector;
  if (detector && Array.isArray(detector.providers)) {
    const builtInIndex = detector.providers.findIndex(isBuiltInUrlRegexProvider);
    if (builtInIndex >= 0) {
      detector.providers[builtInIndex] = provider;
    } else {
      detector.providers.push(provider);
    }
    detector.invalidateCache?.();
    return;
  }
  internalTerm.registerLinkProvider?.(provider);
};
