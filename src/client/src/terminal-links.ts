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
  "md|markdown|mdx|html|htm|txt|log|json|jsonl|yaml|yml|toml|ini|conf|cfg|csv|tsv|xml|svg|png|jpe?g|gif|webp|avif|bmp|ico|pdf|wav|wave|ogg|oga|opus|mp3|flac|m4a|aac|weba|aiff?|tsx?|jsx?|mjs|cjs|py|sh|bash|zsh|css|scss|rs|go|c|h|cpp|hpp|java|rb|sql|diff|patch|service|timer";
const LOCAL_FILE_ANCHOR_PATTERN = "(?::(\\d+)(?:-(\\d+)|:(\\d+))?|#(L?\\d+(?:-L?\\d+)?))?";
const LOCAL_FILE_PATH_REGEX = new RegExp(
  `(?<![a-zA-Z0-9_./:~-])(\\/(?:[A-Za-z0-9._@+-]+\\/)+[A-Za-z0-9._@+-]+\\.(?:${LOCAL_FILE_EXT_PATTERN}))${LOCAL_FILE_ANCHOR_PATTERN}(?![A-Za-z0-9_./:-])`,
  "gi",
);
const RELATIVE_FILE_PATH_REGEX = new RegExp(
  `(?<![a-zA-Z0-9_./:~-])((?:~\\/|\\.\\/|(?![0-9]+\\/)[A-Za-z0-9._@+-]+\\/)(?:[A-Za-z0-9._@+-]+\\/)*[A-Za-z0-9._@+-]+\\.(?:${LOCAL_FILE_EXT_PATTERN}))${LOCAL_FILE_ANCHOR_PATTERN}(?![A-Za-z0-9_./:-])`,
  "gi",
);
const URL_CONT_REGEX = /^[\w\-.~:\/?#@!$&*+,;=%()]+/;
const TRAILING_PUNCTUATION = /[.,;!?\]]+$/;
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

        const indentMatches =
          nextGeom.contentStart === curGeom.contentStart ||
          (curGeom.row === row && nextGeom.contentStart === matchStartCol);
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
    // with optional :line, :line:col, :start-end, or #Lstart-Lend anchors.
    if (row === targetRow && localFileLinks) {
      const pushPathMatch = (
        filePath: string,
        startCol: number,
        endCol: number,
        colonLine?: string,
        colonEnd?: string,
        colonCol?: string,
        hashAnchor?: string,
      ) => {
        const overlapsExisting = found.some(
          (existing) =>
            isPositionInsideRange(startCol, row, existing.range) ||
            isPositionInsideRange(endCol, row, existing.range) ||
            (existing.range.start.y === row &&
              existing.range.end.y === row &&
              existing.range.start.x >= startCol &&
              existing.range.end.x <= endCol),
        );
        if (overlapsExisting || filePath.includes("/../") || filePath.endsWith("/..")) return;
        const fileUrl = encodeLocalPathToFileUrl(filePath, colonLine, colonEnd, colonCol, hashAnchor);
        if (isSidePanelFileLinkUrl(fileUrl)) {
          found.push({
            text: fileUrl,
            range: {
              start: { x: startCol, y: row },
              end: { x: endCol, y: row },
            },
          });
        }
      };

      LOCAL_FILE_PATH_REGEX.lastIndex = 0;
      let pathMatch = LOCAL_FILE_PATH_REGEX.exec(scanSlice);
      while (pathMatch !== null) {
        const rawMatch = pathMatch[0];
        const filePath = pathMatch[1];
        if (filePath) {
          pushPathMatch(
            filePath,
            scanStart + pathMatch.index,
            scanStart + pathMatch.index + rawMatch.length - 1,
            pathMatch[2],
            pathMatch[3],
            pathMatch[4],
            pathMatch[5],
          );
        }
        pathMatch = LOCAL_FILE_PATH_REGEX.exec(scanSlice);
      }

      const cwd = resolveLookupCwd(options);
      if (cwd) {
        const homeDir = inferHomeDirFromCwd(cwd);
        RELATIVE_FILE_PATH_REGEX.lastIndex = 0;
        let relMatch = RELATIVE_FILE_PATH_REGEX.exec(scanSlice);
        while (relMatch !== null) {
          const rawMatch = relMatch[0];
          const relPath = relMatch[1];
          if (relPath && !relPath.includes("/../") && !relPath.startsWith("../")) {
            let resolved: string | null = null;
            if (relPath.startsWith("~/")) {
              if (homeDir) resolved = `${homeDir}/${relPath.slice(2)}`;
            } else if (relPath.startsWith("./")) {
              resolved = cwd === "/" ? `/${relPath.slice(2)}` : `${cwd}/${relPath.slice(2)}`;
            } else {
              resolved = cwd === "/" ? `/${relPath}` : `${cwd}/${relPath}`;
            }
            if (resolved) {
              pushPathMatch(
                resolved,
                scanStart + relMatch.index,
                scanStart + relMatch.index + rawMatch.length - 1,
                relMatch[2],
                relMatch[3],
                relMatch[4],
                relMatch[5],
              );
            }
          }
          relMatch = RELATIVE_FILE_PATH_REGEX.exec(scanSlice);
        }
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
    if (uri && isClickableTerminalLinkUrl(uri)) return uri.trim();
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
