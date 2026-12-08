import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  File,
  FileCode,
  FileText,
  Globe,
  Image as ImageIcon,
  RefreshCw,
  X,
} from "lucide-react";
import { api, type FilePreviewPayload } from "./api";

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
  onReload: () => void;
  onClose: () => void;
  onOpenExternal: (url: string) => void;
  onCopyText: (text: string) => void;
  onOpenLink: (url: string) => void;
}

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

const resolveRelativePosixPath = (baseDir: string, relativeRef: string): string => {
  const [rawPath, hashPart] = relativeRef.split("#", 2);
  const pathPart = (rawPath ?? "").split("?", 1)[0] ?? "";
  const combined = pathPart.startsWith("/") ? pathPart : `${baseDir}/${pathPart}`;
  const parts: string[] = [];
  for (const segment of combined.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  const encodedPath = `/${parts.map((part) => encodeURIComponent(part)).join("/")}`;
  return hashPart ? `file://${encodedPath}#${hashPart}` : `file://${encodedPath}`;
};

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

const renderInlineMarkdown = (
  text: string,
  baseDir: string,
  onOpenLink: (url: string) => void,
  keyPrefix: string,
): ReactNode[] => {
  const nodes: ReactNode[] = [];
  const tokenRegex = /(`[^`\n]+`)|(\[([^\]]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)/g;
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
    } else if (match[2] && match[3] !== undefined && match[4] !== undefined) {
      const label = match[3];
      const href = match[4];
      const resolvedHref =
        /^[a-z][a-z0-9+.-]*:/i.test(href)
          ? href
          : href.startsWith("#")
            ? href
            : resolveRelativePosixPath(baseDir, href);
      nodes.push(
        <a
          key={`${keyPrefix}-a-${partIdx}`}
          className="preview-md-link"
          href={resolvedHref.startsWith("http://") || resolvedHref.startsWith("https://") ? resolvedHref : "#"}
          title={href}
          onClick={(event) => {
            event.preventDefault();
            if (!href.startsWith("#")) onOpenLink(resolvedHref);
          }}
        >
          {label}
        </a>,
      );
    } else if (match[5] && match[6] !== undefined) {
      nodes.push(<strong key={`${keyPrefix}-b-${partIdx}`}>{match[6]}</strong>);
    } else if (match[7] && match[8] !== undefined) {
      nodes.push(<em key={`${keyPrefix}-i-${partIdx}`}>{match[8]}</em>);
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

const MarkdownPreviewBody = memo(function MarkdownPreviewBody({
  content,
  filePath,
  onOpenLink,
}: {
  content: string;
  filePath: string;
  onOpenLink: (url: string) => void;
}) {
  const baseDir = useMemo(() => dirnameOfPath(filePath), [filePath]);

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
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !lines[i]!.trim().startsWith(fence)) {
          codeLines.push(lines[i]!);
          i += 1;
        }
        if (i < lines.length) i += 1;
        elements.push(
          <pre key={`code-${i}`} className="preview-md-pre">
            {lang ? <div className="preview-md-code-lang">{lang}</div> : null}
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        continue;
      }

      // Heading
      const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        const level = headingMatch[1]!.length;
        const body = renderInlineMarkdown(headingMatch[2]!, baseDir, onOpenLink, `h-${i}`);
        const Tag = (`h${Math.min(6, level)}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6");
        elements.push(
          <Tag key={`h-${i}`} className={`preview-md-h preview-md-h${level}`}>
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

      // Blockquote
      if (trimmed.startsWith(">")) {
        const quoteLines: string[] = [];
        const startIdx = i;
        while (i < lines.length && lines[i]!.trim().startsWith(">")) {
          quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
          i += 1;
        }
        elements.push(
          <blockquote key={`bq-${startIdx}`} className="preview-md-blockquote">
            {quoteLines.map((qLine, qIdx) => (
              <p key={`bqp-${qIdx}`}>{renderInlineMarkdown(qLine, baseDir, onOpenLink, `bq-${startIdx}-${qIdx}`)}</p>
            ))}
          </blockquote>,
        );
        continue;
      }

      // Unordered list
      if (/^[-*+]\s+/.test(trimmed)) {
        const items: string[] = [];
        const startIdx = i;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*[-*+]\s+/, ""));
          i += 1;
        }
        elements.push(
          <ul key={`ul-${startIdx}`} className="preview-md-list">
            {items.map((item, idx) => (
              <li key={`uli-${idx}`}>{renderInlineMarkdown(item, baseDir, onOpenLink, `ul-${startIdx}-${idx}`)}</li>
            ))}
          </ul>,
        );
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items: string[] = [];
        const startIdx = i;
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
          items.push(lines[i]!.replace(/^\s*\d+\.\s+/, ""));
          i += 1;
        }
        elements.push(
          <ol key={`ol-${startIdx}`} className="preview-md-list">
            {items.map((item, idx) => (
              <li key={`oli-${idx}`}>{renderInlineMarkdown(item, baseDir, onOpenLink, `ol-${startIdx}-${idx}`)}</li>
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
                    <th key={`th-${cIdx}`}>{renderInlineMarkdown(cell, baseDir, onOpenLink, `th-${startIdx}-${cIdx}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={`tr-${rIdx}`}>
                    {headers.map((_, cIdx) => (
                      <td key={`td-${cIdx}`}>
                        {renderInlineMarkdown(row[cIdx] ?? "", baseDir, onOpenLink, `td-${startIdx}-${rIdx}-${cIdx}`)}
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
          {renderInlineMarkdown(paraLines.join(" "), baseDir, onOpenLink, `p-${startIdx}`)}
        </p>,
      );
    }

    return elements;
  }, [baseDir, content, onOpenLink]);

  return <div className="preview-md-body">{blocks}</div>;
});

const TextPreviewBody = memo(function TextPreviewBody({
  content,
  truncated,
  totalBytes,
  startLine,
  endLine,
}: {
  content: string;
  truncated: boolean;
  totalBytes: number;
  startLine?: number;
  endLine?: number;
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
      <div className="preview-code-lines" role="region" aria-label="File contents">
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
  onReload,
  onClose,
  onOpenExternal,
  onCopyText,
  onOpenLink,
}: PreviewSidePanelProps) {
  const [filePayload, setFilePayload] = useState<FilePreviewPayload | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [imageDimensions, setImageDimensions] = useState<{ width: number; height: number } | null>(null);
  const [markdownMode, setMarkdownMode] = useState<"rendered" | "raw">(
    entry.kind === "file" && entry.startLine !== undefined ? "raw" : "rendered",
  );
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (entry.kind === "file") {
      setMarkdownMode(entry.startLine !== undefined ? "raw" : "rendered");
    }
  }, [entry.kind, entry.kind === "file" ? entry.path : "", entry.kind === "file" ? entry.startLine : undefined]);

  useEffect(() => {
    if (entry.kind !== "file") {
      setFilePayload(null);
      setFileLoading(false);
      setFileError(null);
      setBlobUrl(null);
      setImageDimensions(null);
      return;
    }

    let cancelled = false;
    let createdObjectUrl: string | null = null;
    setFileLoading(true);
    setFileError(null);
    setImageDimensions(null);
    setBlobUrl(null);

    const load = async () => {
      try {
        const payload = await api.previewFile(entry.path);
        if (cancelled) return;
        setFilePayload(payload);
        if (payload.kind === "image" || payload.kind === "pdf") {
          const blob = await api.fetchPreviewFileBlob(entry.path);
          if (cancelled) return;
          createdObjectUrl = URL.createObjectURL(blob);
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
  }, [entry.kind, entry.kind === "file" ? entry.path : "", entry.reloadNonce]);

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
    entry.kind === "web"
      ? Globe
      : filePayload?.kind === "image"
        ? ImageIcon
        : filePayload?.kind === "markdown"
          ? FileText
          : filePayload?.kind === "text"
            ? FileCode
            : File;

  return (
    <aside
      className="preview-side-panel"
      aria-label="Side panel preview"
      draggable={false}
      onDragStart={(event) => {
        if (entry.kind === "web" || entry.kind === "file") {
          const target = event.target as HTMLElement | null;
          if (!target?.closest(".preview-code-scroll, .preview-md-scroll")) {
            event.preventDefault();
          }
        }
      }}
    >
      <header className="preview-side-panel-header">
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
          {entry.kind === "file" && filePayload?.kind === "markdown" ? (
            <button
              type="button"
              className="preview-side-panel-btn preview-side-panel-mode-btn"
              title={markdownMode === "rendered" ? "Show raw markdown" : "Show rendered markdown"}
              onClick={() =>
                setMarkdownMode((current) => (current === "rendered" ? "raw" : "rendered"))
              }
            >
              {markdownMode === "rendered" ? <Code2 size={13} /> : <FileText size={13} />}
              <span>{markdownMode === "rendered" ? "Raw" : "View"}</span>
            </button>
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
          if (entry.kind === "web") {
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
        ) : filePayload?.kind === "text" ? (
          <TextPreviewBody
            content={filePayload.content}
            truncated={filePayload.truncated}
            totalBytes={filePayload.bytes}
            startLine={entry.startLine}
            endLine={entry.endLine}
          />
        ) : filePayload?.kind === "markdown" ? (
          markdownMode === "raw" ? (
            <TextPreviewBody
              content={filePayload.content}
              truncated={filePayload.truncated}
              totalBytes={filePayload.bytes}
              startLine={entry.startLine}
              endLine={entry.endLine}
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
              />
            </div>
          )
        ) : filePayload?.kind === "image" ? (
          <div className="preview-image-stage">
            {blobUrl ? (
              <img
                src={blobUrl}
                alt={filePayload.name}
                className="preview-image-img"
                onLoad={(event) => {
                  const img = event.currentTarget;
                  if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                    setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight });
                  }
                }}
              />
            ) : (
              <div className="preview-side-panel-state">Loading image…</div>
            )}
            <div className="preview-image-meta">
              <span>{filePayload.mimeType}</span>
              <span>{formatByteSize(filePayload.bytes)}</span>
              {imageDimensions ? (
                <span>
                  {imageDimensions.width} × {imageDimensions.height}
                </span>
              ) : null}
            </div>
          </div>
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
    </aside>
  );
});
