import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  File,
  FileCode,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Music,
  Pencil,
  RefreshCw,
  Table2,
  WrapText,
  X,
} from "lucide-react";
import { api, type FilePreviewPayload } from "./api";
import { AudioPreviewPlayer } from "./AudioPreviewPlayer";
import { ImageAnnotator } from "./ImageAnnotator";
import { VideoPreviewPlayer } from "./VideoPreviewPlayer";

export type WorkspacePreviewEntry =
  | {
      kind: "web";
      url: string;
      reloadNonce: number;
    }
  | {
      kind: "file";
      url: string;
      path: string;
      startLine?: number;
      endLine?: number;
      reloadNonce: number;
    };

export interface PreviewSidePanelProps {
  entry: WorkspacePreviewEntry;
  draggingResize: boolean;
  canInsertToPane?: boolean;
  onReload: () => void;
  onClose: () => void;
  onOpenExternal: (url: string) => void;
  onCopyText: (text: string) => void;
  onOpenLink: (url: string) => void;
  onInsertAnnotatedImage?: (blob: Blob) => Promise<void>;
}

const MAX_CSV_TABLE_ROWS = 2_000;

const formatByteSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
};

const basenameOfPath = (filePath: string): string => {
  const normalized = filePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) || "/" : normalized || filePath;
};

const dirnameOfPath = (filePath: string): string => {
  const normalized = filePath.replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "/";
  return normalized.slice(0, index);
};

const normalizePosixPath = (baseDir: string, relativeRef: string): string => {
  const combined = relativeRef.startsWith("/") ? relativeRef : `${baseDir}/${relativeRef}`;
  const parts: string[] = [];
  for (const segment of combined.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return `/${parts.join("/")}`;
};

const resolveRelativePosixPath = (baseDir: string, relativeRef: string): string => {
  const [rawPath, hashPart] = relativeRef.split("#", 2);
  const pathPart = (rawPath ?? "").split("?", 1)[0] ?? "";
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // keep raw
  }
  const normalized = normalizePosixPath(baseDir, decoded);
  const encodedPath = normalized
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return hashPart ? `file://${encodedPath}#${hashPart}` : `file://${encodedPath}`;
};

const slugifyHeading = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");

const webPreviewTitle = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    const fileParam = parsed.searchParams.get("file");
    if (fileParam) {
      const base = basenameOfPath(fileParam);
      if (base) return `${base} · ${parsed.host}`;
    }
    const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return `${parsed.host}${pathPart}`;
  } catch {
    return rawUrl;
  }
};

const lineBadgeLabel = (startLine?: number, endLine?: number): string | null => {
  if (startLine === undefined) return null;
  if (endLine !== undefined && endLine !== startLine) return `L${startLine}–L${endLine}`;
  return `L${startLine}`;
};

const parseDelimitedTable = (
  content: string,
  delimiter: "," | "\t",
  maxRows = MAX_CSV_TABLE_ROWS,
): { headers: string[]; rows: string[][]; truncatedRows: boolean } => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let truncatedRows = false;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && content[i + 1] === "\n") i += 1;
      row.push(cell);
      cell = "";
      if (row.some((value) => value.length > 0)) {
        rows.push(row);
        if (rows.length > maxRows + 1) {
          truncatedRows = true;
          rows.pop();
          break;
        }
      }
      row = [];
    } else {
      cell += ch;
    }
  }
  if (!truncatedRows && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    if (row.some((value) => value.length > 0)) {
      rows.push(row);
    }
  }

  const headers = rows[0] ?? [];
  return { headers, rows: rows.slice(1), truncatedRows };
};

const MarkdownLocalImage = memo(function MarkdownLocalImage({
  src,
  alt,
  baseDir,
}: {
  src: string;
  alt: string;
  baseDir: string;
}) {
  const isRemoteOrData =
    /^https?:\/\//i.test(src) || /^data:image\//i.test(src);
  const resolvedLocalPath = useMemo(() => {
    if (isRemoteOrData) return null;
    if (/^file:\/\//i.test(src)) {
      try {
        return decodeURIComponent(new URL(src).pathname);
      } catch {
        return null;
      }
    }
    const clean = src.split(/[?#]/, 1)[0] ?? "";
    let decoded = clean;
    try {
      decoded = decodeURIComponent(clean);
    } catch {
      // keep raw
    }
    return normalizePosixPath(baseDir, decoded);
  }, [baseDir, isRemoteOrData, src]);

  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!resolvedLocalPath) return;
    let cancelled = false;
    let objectUrl: string | null = null;
    setFailed(false);
    setBlobUrl(null);
    void api
      .fetchPreviewFileBlob(resolvedLocalPath)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [resolvedLocalPath]);

  if (isRemoteOrData) {
    return <img src={src} alt={alt} className="preview-md-img" loading="lazy" />;
  }
  if (failed) {
    return (
      <span className="preview-md-img-missing" title={resolvedLocalPath ?? src}>
        [image unavailable: {alt || basenameOfPath(resolvedLocalPath ?? src)}]
      </span>
    );
  }
  if (!blobUrl) {
    return <span className="preview-md-img-loading">Loading image…</span>;
  }
  return <img src={blobUrl} alt={alt} className="preview-md-img" title={resolvedLocalPath ?? undefined} />;
});

const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  lang,
  code,
  onCopyText,
}: {
  lang: string;
  code: string;
  onCopyText: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="preview-md-pre-wrap">
      <div className="preview-md-code-bar">
        <span className="preview-md-code-lang">{lang || "code"}</span>
        <button
          type="button"
          className="preview-md-code-copy"
          title="Copy code block"
          onClick={() => {
            onCopyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
          }}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="preview-md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
});

const renderInlineMarkdown = (
  text: string,
  baseDir: string,
  onOpenLink: (url: string) => void,
  onScrollAnchor: (slug: string) => void,
  keyPrefix: string,
  depth = 0,
): ReactNode[] => {
  const nodes: ReactNode[] = [];
  const tokenRegex =
    /(`[^`\n]+`)|(!\[([^\]]*)\]\(([^)\s]+)\))|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*\*([^*\n]+)\*\*\*)|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;!?\]])/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRegex.exec(text);
  let partIdx = 0;

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    if (match[1]) {
      nodes.push(
        <code key={`${keyPrefix}-c-${partIdx}`} className="preview-md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2] && match[4] !== undefined) {
      nodes.push(
        <MarkdownLocalImage
          key={`${keyPrefix}-img-${partIdx}`}
          alt={match[3] ?? ""}
          src={match[4]}
          baseDir={baseDir}
        />,
      );
    } else if (match[5] && match[6] !== undefined && match[7] !== undefined) {
      const label = match[6];
      const href = match[7];
      const isHashOnly = href.startsWith("#");
      const resolvedHref =
        isHashOnly
          ? href
          : /^[a-z][a-z0-9+.-]*:/i.test(href)
            ? href
            : resolveRelativePosixPath(baseDir, href);
      const renderedLabel =
        depth < 2
          ? renderInlineMarkdown(label, baseDir, onOpenLink, onScrollAnchor, `${keyPrefix}-al-${partIdx}`, depth + 1)
          : label;
      nodes.push(
        <a
          key={`${keyPrefix}-a-${partIdx}`}
          className="preview-md-link"
          href={resolvedHref.startsWith("http://") || resolvedHref.startsWith("https://") ? resolvedHref : "#"}
          title={href}
          onClick={(event) => {
            event.preventDefault();
            if (isHashOnly) {
              onScrollAnchor(slugifyHeading(href.slice(1)));
            } else {
              onOpenLink(resolvedHref);
            }
          }}
        >
          {renderedLabel}
        </a>,
      );
    } else if (match[8] && match[9] !== undefined) {
      nodes.push(
        <strong key={`${keyPrefix}-bi-${partIdx}`}>
          <em>{match[9]}</em>
        </strong>,
      );
    } else if (match[10] && match[11] !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-b-${partIdx}`}>{match[11]}</strong>);
    } else if (match[12] && match[13] !== undefined) {
      nodes.push(<del key={`${keyPrefix}-del-${partIdx}`}>{match[13]}</del>);
    } else if (match[14] && match[15] !== undefined) {
      nodes.push(<em key={`${keyPrefix}-i-${partIdx}`}>{match[15]}</em>);
    } else if (match[16]) {
      const url = match[16];
      nodes.push(
        <a
          key={`${keyPrefix}-u-${partIdx}`}
          className="preview-md-link"
          href={url}
          title={url}
          onClick={(event) => {
            event.preventDefault();
            onOpenLink(url);
          }}
        >
          {url}
        </a>,
      );
    }
    lastIndex = tokenRegex.lastIndex;
    partIdx += 1;
    match = tokenRegex.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
};

type MarkdownAlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_LABELS: Record<MarkdownAlertKind, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const MarkdownPreviewBody = memo(function MarkdownPreviewBody({
  content,
  filePath,
  onOpenLink,
  onCopyText,
}: {
  content: string;
  filePath: string;
  onOpenLink: (url: string) => void;
  onCopyText: (text: string) => void;
}) {
  const baseDir = useMemo(() => dirnameOfPath(filePath), [filePath]);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const scrollToAnchor = useMemo(
    () => (slug: string) => {
      const root = containerRef.current;
      if (!root || !slug) return;
      const target = root.querySelector(`[data-md-anchor="${CSS.escape(slug)}"]`);
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [],
  );

  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const elements: ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i]!;
      const trimmed = line.trim();

      if (!trimmed) {
        i += 1;
        continue;
      }

      // Fenced code block
      const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (fenceMatch) {
        const fence = fenceMatch[1]!;
        const lang = (fenceMatch[2] ?? "").trim();
        const startIdx = i;
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i]!.trim().startsWith(fence)) {
          codeLines.push(lines[i]!);
          i += 1;
        }
        if (i < lines.length) i += 1;
        elements.push(
          <MarkdownCodeBlock
            key={`code-${startIdx}`}
            lang={lang}
            code={codeLines.join("\n")}
            onCopyText={onCopyText}
          />,
        );
        continue;
      }

      // Heading
      const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        const rawHeading = headingMatch[2]!;
        const slug = slugifyHeading(rawHeading);
        const body = renderInlineMarkdown(rawHeading, baseDir, onOpenLink, scrollToAnchor, `h-${i}`);
        const Tag = (`h${Math.min(6, level)}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
        elements.push(
          <Tag
            key={`h-${i}`}
            data-md-anchor={slug || undefined}
            className={`preview-md-h preview-md-h${level}`}
          >
            {body}
          </Tag>,
        );
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
        elements.push(<hr key={`hr-${i}`} className="preview-md-hr" />);
        i += 1;
        continue;
      }

      // Blockquote / GitHub Alert callout
      if (trimmed.startsWith(">")) {
        const quoteLines: string[] = [];
        const startIdx = i;
        while (i < lines.length && lines[i]!.trim().startsWith(">")) {
          quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
          i += 1;
        }
        const firstLine = quoteLines[0] ?? "";
        const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i.exec(firstLine.trim());
        if (alertMatch) {
          const alertKind = alertMatch[1]!.toLowerCase() as MarkdownAlertKind;
          const bodyLines = quoteLines.slice(1).filter((entry) => entry.length > 0);
          elements.push(
            <div key={`alert-${startIdx}`} className={`preview-md-alert preview-md-alert-${alertKind}`}>
              <div className="preview-md-alert-title">{ALERT_LABELS[alertKind]}</div>
              {bodyLines.map((qLine, qIdx) => (
                <p key={`ap-${qIdx}`}>
                  {renderInlineMarkdown(qLine, baseDir, onOpenLink, scrollToAnchor, `al-${startIdx}-${qIdx}`)}
                </p>
              ))}
            </div>,
          );
        } else {
          elements.push(
            <blockquote key={`bq-${startIdx}`} className="preview-md-blockquote">
              {quoteLines.map((qLine, qIdx) => (
                <p key={`bqp-${qIdx}`}>
                  {renderInlineMarkdown(qLine, baseDir, onOpenLink, scrollToAnchor, `bq-${startIdx}-${qIdx}`)}
                </p>
              ))}
            </blockquote>,
          );
        }
        continue;
      }

      // Unordered list (with optional task checkboxes & indentation)
      if (/^[-*+]\s+/.test(trimmed)) {
        const items: Array<{ indent: number; text: string; checked?: boolean }> = [];
        const startIdx = i;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
          const rawLine = lines[i]!;
          const indentMatch = /^(\s*)[-*+]\s+(.*)$/.exec(rawLine);
          if (!indentMatch) break;
          const indent = Math.min(4, Math.floor((indentMatch[1]?.length ?? 0) / 2));
          let itemText = indentMatch[2] ?? "";
          let checked: boolean | undefined;
          const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(itemText);
          if (taskMatch) {
            checked = taskMatch[1]!.toLowerCase() === "x";
            itemText = taskMatch[2] ?? "";
          }
          items.push({ indent, text: itemText, checked });
          i += 1;
        }
        elements.push(
          <ul key={`ul-${startIdx}`} className="preview-md-list">
            {items.map((item, idx) => (
              <li
                key={`uli-${idx}`}
                className={item.checked !== undefined ? "preview-md-task-item" : undefined}
                style={item.indent > 0 ? { marginLeft: `${item.indent * 16}px` } : undefined}
              >
                {item.checked !== undefined ? (
                  <input
                    type="checkbox"
                    checked={item.checked}
                    readOnly
                    tabIndex={-1}
                    className="preview-md-task-box"
                  />
                ) : null}
                <span>
                  {renderInlineMarkdown(item.text, baseDir, onOpenLink, scrollToAnchor, `ul-${startIdx}-${idx}`)}
                </span>
              </li>
            ))}
          </ul>,
        );
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items: Array<{ indent: number; text: string }> = [];
        const startIdx = i;
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
          const indentMatch = /^(\s*)\d+\.\s+(.*)$/.exec(lines[i]!);
          if (!indentMatch) break;
          const indent = Math.min(4, Math.floor((indentMatch[1]?.length ?? 0) / 2));
          items.push({ indent, text: indentMatch[2] ?? "" });
          i += 1;
        }
        elements.push(
          <ol key={`ol-${startIdx}`} className="preview-md-list">
            {items.map((item, idx) => (
              <li
                key={`oli-${idx}`}
                style={item.indent > 0 ? { marginLeft: `${item.indent * 16}px` } : undefined}
              >
                {renderInlineMarkdown(item.text, baseDir, onOpenLink, scrollToAnchor, `ol-${startIdx}-${idx}`)}
              </li>
            ))}
          </ol>,
        );
        continue;
      }

      // Simple pipe table
      if (
        trimmed.includes("|") &&
        i + 1 < lines.length &&
        /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(lines[i + 1]!.trim())
      ) {
        const parseRow = (row: string) =>
          row
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((cell) => cell.trim());
        const headers = parseRow(line);
        const startIdx = i;
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim().length > 0) {
          rows.push(parseRow(lines[i]!));
          i += 1;
        }
        elements.push(
          <div key={`tbl-${startIdx}`} className="preview-md-table-wrap">
            <table className="preview-md-table">
              <thead>
                <tr>
                  {headers.map((cell, cIdx) => (
                    <th key={`th-${cIdx}`}>
                      {renderInlineMarkdown(cell, baseDir, onOpenLink, scrollToAnchor, `th-${startIdx}-${cIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={`tr-${rIdx}`}>
                    {headers.map((_, cIdx) => (
                      <td key={`td-${cIdx}`}>
                        {renderInlineMarkdown(
                          row[cIdx] ?? "",
                          baseDir,
                          onOpenLink,
                          scrollToAnchor,
                          `td-${startIdx}-${rIdx}-${cIdx}`,
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      const startIdx = i;
      while (
        i < lines.length &&
        lines[i]!.trim() !== "" &&
        !/^(?:`{3,}|~{3,}|#{1,6}\s|>|[-*+]\s|\d+\.\s|(?:[-*_]\s*){3,}$)/.test(lines[i]!.trim())
      ) {
        paraLines.push(lines[i]!);
        i += 1;
      }
      elements.push(
        <p key={`p-${startIdx}`} className="preview-md-p">
          {renderInlineMarkdown(paraLines.join(" "), baseDir, onOpenLink, scrollToAnchor, `p-${startIdx}`)}
        </p>,
      );
    }

    return elements;
  }, [baseDir, content, onCopyText, onOpenLink, scrollToAnchor]);

  return (
    <div ref={containerRef} className="preview-md-body">
      {blocks}
    </div>
  );
});

const CsvTablePreviewBody = memo(function CsvTablePreviewBody({
  content,
  delimiter,
  truncatedFile,
  totalBytes,
}: {
  content: string;
  delimiter: "," | "\t";
  truncatedFile: boolean;
  totalBytes: number;
}) {
  const parsed = useMemo(() => parseDelimitedTable(content, delimiter), [content, delimiter]);
  return (
    <div className="preview-csv-scroll">
      {truncatedFile ? (
        <div className="preview-truncated-banner" role="status">
          Showing first 2 MiB of {formatByteSize(totalBytes)}
        </div>
      ) : null}
      {parsed.truncatedRows ? (
        <div className="preview-truncated-banner" role="status">
          Showing first {MAX_CSV_TABLE_ROWS.toLocaleString()} rows (switch to Raw for full text)
        </div>
      ) : null}
      <table className="preview-csv-table">
        <thead>
          <tr>
            <th className="preview-csv-rownum">#</th>
            {parsed.headers.map((header, idx) => (
              <th key={`h-${idx}`}>{header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {parsed.rows.map((row, rIdx) => (
            <tr key={`r-${rIdx}`}>
              <td className="preview-csv-rownum">{rIdx + 1}</td>
              {parsed.headers.map((_, cIdx) => (
                <td key={`c-${cIdx}`}>{row[cIdx] ?? ""}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

const TextPreviewBody = memo(function TextPreviewBody({
  content,
  truncated,
  totalBytes,
  startLine,
  endLine,
  wrapLines,
}: {
  content: string;
  truncated: boolean;
  totalBytes: number;
  startLine?: number;
  endLine?: number;
  wrapLines: boolean;
}) {
  const lines = useMemo(() => content.replace(/\r\n/g, "\n").split("\n"), [content]);
  const highlightStart = startLine;
  const highlightEnd = startLine !== undefined ? (endLine ?? startLine) : undefined;
  const firstHighlightedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (highlightStart === undefined) return;
    const frame = window.requestAnimationFrame(() => {
      firstHighlightedRef.current?.scrollIntoView({ block: "center", behavior: "auto" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [content, highlightStart, highlightEnd]);

  return (
    <div className="preview-code-scroll">
      {truncated ? (
        <div className="preview-truncated-banner" role="status">
          Showing first 2 MiB of {formatByteSize(totalBytes)}
        </div>
      ) : null}
      <div
        className={`preview-code-lines${wrapLines ? " wrap" : ""}`}
        role="region"
        aria-label="File contents"
      >
        {lines.map((line, index) => {
          const lineNumber = index + 1;
          const highlighted =
            highlightStart !== undefined &&
            highlightEnd !== undefined &&
            lineNumber >= highlightStart &&
            lineNumber <= highlightEnd;
          return (
            <div
              key={lineNumber}
              ref={lineNumber === highlightStart ? firstHighlightedRef : undefined}
              className={`preview-code-line${highlighted ? " highlighted" : ""}`}
            >
              <span className="preview-code-gutter" aria-hidden="true">
                {lineNumber}
              </span>
              <span className="preview-code-text">{line.length > 0 ? line : " "}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

export const PreviewSidePanel = memo(function PreviewSidePanel({
  entry,
  draggingResize,
  canInsertToPane = false,
  onReload,
  onClose,
  onOpenExternal,
  onCopyText,
  onOpenLink,
  onInsertAnnotatedImage,
}: PreviewSidePanelProps) {
  const [filePayload, setFilePayload] = useState<FilePreviewPayload | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [imageActualSize, setImageActualSize] = useState(false);
  const [imageAnnotating, setImageAnnotating] = useState(false);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">(
    entry.kind === "file" && entry.startLine !== undefined ? "raw" : "rendered",
  );
  const [wrapLines, setWrapLines] = useState(false);
  const [copied, setCopied] = useState(false);
  const [headerContextMenu, setHeaderContextMenu] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!headerContextMenu) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest(".terminal-link-context-menu")) {
        return;
      }
      setHeaderContextMenu(null);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHeaderContextMenu(null);
      }
    };
    const closeMenu = () => setHeaderContextMenu(null);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("blur", closeMenu);
    window.addEventListener("resize", closeMenu);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("blur", closeMenu);
      window.removeEventListener("resize", closeMenu);
    };
  }, [headerContextMenu]);

  const entryPath = entry.kind === "file" ? entry.path : "";
  const entryStartLine = entry.kind === "file" ? entry.startLine : undefined;

  useEffect(() => {
    if (entry.kind === "file") {
      setViewMode(entry.startLine !== undefined ? "raw" : "rendered");
      setImageActualSize(false);
      setImageAnnotating(false);
    } else {
      setImageAnnotating(false);
    }
  }, [entry.kind, entryPath, entryStartLine]);

  useEffect(() => {
    if (entry.kind !== "file") {
      setFilePayload(null);
      setFileLoading(false);
      setFileError(null);
      setBlobUrl(null);
      setPreviewBlob(null);
      return;
    }

    let cancelled = false;
    let createdObjectUrl: string | null = null;
    setFileLoading(true);
    setFileError(null);
    setBlobUrl(null);
    setPreviewBlob(null);

    const load = async () => {
      try {
        const payload = await api.previewFile(entry.path);
        if (cancelled) return;
        setFilePayload(payload);
        if (payload.kind === "image" || payload.kind === "pdf" || payload.kind === "audio") {
          const blob = await api.fetchPreviewFileBlob(entry.path);
          if (cancelled) return;
          createdObjectUrl = URL.createObjectURL(blob);
          setPreviewBlob(blob);
          setBlobUrl(createdObjectUrl);
        }
        setFileLoading(false);
      } catch (error) {
        if (cancelled) return;
        setFilePayload(null);
        setFileError(error instanceof Error ? error.message : String(error));
        setFileLoading(false);
      }
    };

    void load();

    return () => {
      cancelled = true;
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [entry.kind, entryPath, entry.reloadNonce]);

  const isCsvOrTsv =
    filePayload?.kind === "text" && (filePayload.ext === ".csv" || filePayload.ext === ".tsv");

  const prettyJsonContent = useMemo(() => {
    if (filePayload?.kind !== "text" || filePayload.ext !== ".json" || filePayload.truncated) {
      return null;
    }
    try {
      const formatted = JSON.stringify(JSON.parse(filePayload.content), null, 2);
      return formatted !== filePayload.content ? formatted : null;
    } catch {
      return null;
    }
  }, [filePayload]);

  const supportsRenderedToggle =
    entry.kind === "file" &&
    (filePayload?.kind === "markdown" ||
      filePayload?.kind === "html" ||
      isCsvOrTsv ||
      prettyJsonContent !== null);

  const showingRawText =
    entry.kind === "file" &&
    (filePayload?.kind === "text" && !isCsvOrTsv
      ? true
      : (filePayload?.kind === "markdown" || filePayload?.kind === "html" || isCsvOrTsv) &&
        viewMode === "raw");

  const handleCopy = () => {
    onCopyText(entry.kind === "file" ? entry.path : entry.url);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  const title =
    entry.kind === "web"
      ? webPreviewTitle(entry.url)
      : basenameOfPath(entry.path);
  const subtitle = entry.kind === "web" ? entry.url : entry.path;
  const lineBadge =
    entry.kind === "file" ? lineBadgeLabel(entry.startLine, entry.endLine) : null;

  const HeaderIcon =
    entry.kind === "web" || filePayload?.kind === "html"
      ? Globe
      : filePayload?.kind === "image"
        ? ImageIcon
        : filePayload?.kind === "audio"
          ? Music
          : filePayload?.kind === "video"
            ? Film
            : filePayload?.kind === "markdown"
            ? FileText
            : isCsvOrTsv
              ? Table2
              : filePayload?.kind === "text"
                ? FileCode
                : File;

  const renderedToggleLabel = isCsvOrTsv
    ? viewMode === "rendered"
      ? "Raw"
      : "Table"
    : prettyJsonContent !== null
      ? viewMode === "rendered"
        ? "Raw"
        : "Pretty"
      : viewMode === "rendered"
        ? "Raw"
        : "View";

  return (
    <aside
      className="preview-side-panel"
      aria-label="Side panel preview"
      draggable={false}
      onDragStart={(event) => {
        if (entry.kind === "web" || entry.kind === "file") {
          const target = event.target as HTMLElement | null;
          if (!target?.closest(".preview-code-scroll, .preview-md-scroll, .preview-csv-scroll")) {
            event.preventDefault();
          }
        }
      }}
    >
      <header
        className="preview-side-panel-header"
        onContextMenu={(event) => {
          if (event.shiftKey) return;
          event.preventDefault();
          setHeaderContextMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        <div className="preview-side-panel-heading">
          <HeaderIcon size={14} className="preview-side-panel-icon" aria-hidden="true" />
          <div className="preview-side-panel-titles">
            <div className="preview-side-panel-title-row">
              <strong className="preview-side-panel-title" title={title}>
                {title}
              </strong>
              {lineBadge ? (
                <span className="preview-side-panel-badge">{lineBadge}</span>
              ) : null}
            </div>
            <span className="preview-side-panel-subtitle" title={subtitle}>
              {subtitle}
            </span>
          </div>
        </div>
        <div className="preview-side-panel-actions">
          {supportsRenderedToggle ? (
            <button
              type="button"
              className="preview-side-panel-btn preview-side-panel-mode-btn"
              title={`Switch to ${renderedToggleLabel} view`}
              onClick={() =>
                setViewMode((current) => (current === "rendered" ? "raw" : "rendered"))
              }
            >
              {viewMode === "rendered" ? (
                <Code2 size={13} />
              ) : isCsvOrTsv ? (
                <Table2 size={13} />
              ) : (
                <FileText size={13} />
              )}
              <span>{renderedToggleLabel}</span>
            </button>
          ) : null}
          {showingRawText ? (
            <button
              type="button"
              className={`preview-side-panel-btn${wrapLines ? " active" : ""}`}
              title={wrapLines ? "Disable word wrap" : "Wrap long lines"}
              aria-label={wrapLines ? "Disable word wrap" : "Wrap long lines"}
              aria-pressed={wrapLines}
              onClick={() => setWrapLines((current) => !current)}
            >
              <WrapText size={13} />
            </button>
          ) : null}
          {entry.kind === "file" && filePayload?.kind === "image" ? (
            <>
              <button
                type="button"
                className={`preview-side-panel-btn preview-side-panel-mode-btn${imageAnnotating ? " active" : ""}`}
                title={imageAnnotating ? "Exit annotation mode" : "Annotate image to send feedback"}
                aria-label={imageAnnotating ? "Exit annotation mode" : "Annotate image"}
                aria-pressed={imageAnnotating}
                onClick={() => setImageAnnotating((current) => !current)}
              >
                <Pencil size={13} />
                <span>Annotate</span>
              </button>
              <button
                type="button"
                className={`preview-side-panel-btn${imageActualSize ? " active" : ""}`}
                title={imageActualSize ? "Fit image to panel" : "Show actual size (100%)"}
                aria-label={imageActualSize ? "Fit image to panel" : "Show actual size (100%)"}
                onClick={() => setImageActualSize((current) => !current)}
              >
                {imageActualSize ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="preview-side-panel-btn"
            title="Reload preview"
            aria-label="Reload preview"
            onClick={onReload}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="preview-side-panel-btn"
            title={entry.kind === "file" ? "Copy file path" : "Copy URL"}
            aria-label={entry.kind === "file" ? "Copy file path" : "Copy URL"}
            onClick={handleCopy}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
          {entry.kind === "web" ? (
            <button
              type="button"
              className="preview-side-panel-btn"
              title="Open in new browser tab"
              aria-label="Open in new browser tab"
              onClick={() => onOpenExternal(entry.url)}
            >
              <ExternalLink size={13} />
            </button>
          ) : null}
          <button
            type="button"
            className="preview-side-panel-btn preview-side-panel-close"
            title="Close side panel"
            aria-label="Close side panel"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </header>
      <div
        className="preview-side-panel-body"
        draggable={false}
        onPointerDown={() => {
          if (entry.kind === "web" || filePayload?.kind === "html") {
            window.getSelection()?.removeAllRanges();
          }
        }}
      >
        {entry.kind === "web" ? (
          <iframe
            key={`${entry.url}#${entry.reloadNonce}`}
            src={entry.url}
            title={title}
            draggable={false}
            onDragStart={(event) => event.preventDefault()}
            className={`preview-side-panel-iframe${draggingResize ? " dragging" : ""}`}
            allow="fullscreen; clipboard-read; clipboard-write"
          />
        ) : fileLoading ? (
          <div className="preview-side-panel-state" role="status">
            Loading {basenameOfPath(entry.path)}…
          </div>
        ) : fileError ? (
          <div className="preview-side-panel-state preview-side-panel-error" role="alert">
            <strong>Unable to preview file</strong>
            <p>{fileError}</p>
            <button type="button" className="preview-side-panel-retry" onClick={onReload}>
              Retry
            </button>
          </div>
        ) : filePayload?.kind === "html" ? (
          viewMode === "raw" ? (
            <TextPreviewBody
              content={filePayload.content}
              truncated={filePayload.truncated}
              totalBytes={filePayload.bytes}
              startLine={entry.startLine}
              endLine={entry.endLine}
              wrapLines={wrapLines}
            />
          ) : (
            <div className="preview-html-stage">
              {filePayload.truncated ? (
                <div className="preview-truncated-banner" role="status">
                  Showing first 2 MiB of {formatByteSize(filePayload.bytes)}
                </div>
              ) : null}
              <iframe
                key={`html:${filePayload.realPath}#${entry.reloadNonce}`}
                srcDoc={filePayload.content}
                title={filePayload.name}
                sandbox="allow-scripts allow-forms allow-popups"
                referrerPolicy="no-referrer"
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                className={`preview-side-panel-iframe preview-html-iframe${draggingResize ? " dragging" : ""}`}
              />
            </div>
          )
        ) : filePayload?.kind === "markdown" ? (
          viewMode === "raw" ? (
            <TextPreviewBody
              content={filePayload.content}
              truncated={filePayload.truncated}
              totalBytes={filePayload.bytes}
              startLine={entry.startLine}
              endLine={entry.endLine}
              wrapLines={wrapLines}
            />
          ) : (
            <div className="preview-md-scroll">
              {filePayload.truncated ? (
                <div className="preview-truncated-banner" role="status">
                  Showing first 2 MiB of {formatByteSize(filePayload.bytes)}
                </div>
              ) : null}
              <MarkdownPreviewBody
                content={filePayload.content}
                filePath={filePayload.realPath}
                onOpenLink={onOpenLink}
                onCopyText={onCopyText}
              />
            </div>
          )
        ) : filePayload?.kind === "text" && isCsvOrTsv && viewMode === "rendered" ? (
          <CsvTablePreviewBody
            content={filePayload.content}
            delimiter={filePayload.ext === ".tsv" ? "\t" : ","}
            truncatedFile={filePayload.truncated}
            totalBytes={filePayload.bytes}
          />
        ) : filePayload?.kind === "text" ? (
          <TextPreviewBody
            content={
              prettyJsonContent !== null && viewMode === "rendered"
                ? prettyJsonContent
                : filePayload.content
            }
            truncated={filePayload.truncated}
            totalBytes={filePayload.bytes}
            startLine={
              prettyJsonContent !== null && viewMode === "rendered" ? undefined : entry.startLine
            }
            endLine={
              prettyJsonContent !== null && viewMode === "rendered" ? undefined : entry.endLine
            }
            wrapLines={wrapLines}
          />
        ) : filePayload?.kind === "image" ? (
          blobUrl ? (
            <ImageAnnotator
              src={blobUrl}
              alt={filePayload.name}
              mimeType={filePayload.mimeType}
              bytesLabel={formatByteSize(filePayload.bytes)}
              actualSize={imageActualSize}
              annotating={imageAnnotating}
              canInsertToPane={canInsertToPane}
              onInsertToPane={onInsertAnnotatedImage}
            />
          ) : (
            <div className="preview-side-panel-state">Loading image…</div>
          )
        ) : filePayload?.kind === "audio" ? (
          blobUrl ? (
            <AudioPreviewPlayer
              src={blobUrl}
              blob={previewBlob}
              name={filePayload.name}
              ext={filePayload.ext}
              mimeType={filePayload.mimeType}
              bytesLabel={formatByteSize(filePayload.bytes)}
              realPath={filePayload.realPath}
            />
          ) : (
            <div className="preview-side-panel-state">Loading audio…</div>
          )
        ) : filePayload?.kind === "video" ? (
          <VideoPreviewPlayer
            src={api.previewFileRawUrl(filePayload.path, entry.reloadNonce)}
            name={filePayload.name}
            ext={filePayload.ext}
            mimeType={filePayload.mimeType}
            videoCodec={filePayload.videoCodec}
            bytesLabel={formatByteSize(filePayload.bytes)}
            realPath={filePayload.realPath}
          />
        ) : filePayload?.kind === "pdf" ? (
          blobUrl ? (
            <iframe
              src={blobUrl}
              title={filePayload.name}
              draggable={false}
              onDragStart={(event) => event.preventDefault()}
              className={`preview-side-panel-iframe${draggingResize ? " dragging" : ""}`}
            />
          ) : (
            <div className="preview-side-panel-state">Loading PDF…</div>
          )
        ) : filePayload?.kind === "binary" ? (
          <div className="preview-side-panel-state">
            <File size={24} aria-hidden="true" />
            <strong>{filePayload.name}</strong>
            <p className="preview-binary-meta">
              Binary file · {formatByteSize(filePayload.bytes)} · {filePayload.mimeType}
            </p>
            <p className="preview-binary-path">{filePayload.realPath}</p>
          </div>
        ) : null}
      </div>
      {headerContextMenu ? (() => {
        const menuWidth = 220;
        const menuHeight = entry.kind === "web" ? 134 : 134;
        const left = Math.max(8, Math.min(headerContextMenu.x, window.innerWidth - menuWidth - 8));
        const top = Math.max(8, Math.min(headerContextMenu.y, window.innerHeight - menuHeight - 8));
        return (
          <div
            className="terminal-link-context-menu"
            role="menu"
            aria-label="Side panel preview actions"
            style={{ left: `${left}px`, top: `${top}px` }}
            onContextMenu={(event) => event.preventDefault()}
          >
            <div className="terminal-link-context-header" title={subtitle}>
              {subtitle}
            </div>
            <button
              type="button"
              role="menuitem"
              className="terminal-link-context-item"
              onClick={() => {
                handleCopy();
                setHeaderContextMenu(null);
              }}
            >
              {entry.kind === "file" ? "Copy Path" : "Copy URL"}
            </button>
            {entry.kind === "file" ? (
              <button
                type="button"
                role="menuitem"
                className="terminal-link-context-item"
                onClick={() => {
                  onCopyText(entry.url);
                  setHeaderContextMenu(null);
                }}
              >
                Copy file:// URL
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="terminal-link-context-item"
                onClick={() => {
                  onOpenExternal(entry.url);
                  setHeaderContextMenu(null);
                }}
              >
                Open in New Tab
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="terminal-link-context-item"
              onClick={() => {
                onReload();
                setHeaderContextMenu(null);
              }}
            >
              Reload
            </button>
            <button
              type="button"
              role="menuitem"
              className="terminal-link-context-item"
              onClick={() => {
                setHeaderContextMenu(null);
                onClose();
              }}
            >
              Close Side Panel
            </button>
          </div>
        );
      })() : null}
    </aside>
  );
});
