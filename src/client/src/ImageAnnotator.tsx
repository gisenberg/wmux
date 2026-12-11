import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  ArrowUpRight,
  Check,
  Circle,
  Copy,
  Hash,
  Pencil,
  Redo2,
  Send,
  Square,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";
import {
  ANNOTATION_COLORS,
  DEFAULT_ANNOTATION_COLOR,
  clientPointToNormalized,
  exportAnnotatedImageBlob,
  isMeaningfulAnnotation,
  nextCalloutNumber,
  renderAnnotationsToContext,
  type AnnotationStrokeSize,
  type AnnotationTool,
  type ImageAnnotation,
} from "./image-annotations";

export interface ImageAnnotatorProps {
  src: string;
  alt: string;
  mimeType: string;
  bytesLabel: string;
  actualSize: boolean;
  annotating: boolean;
  canInsertToPane: boolean;
  onInsertToPane?: (blob: Blob) => Promise<void>;
}

const STROKE_SIZES: readonly AnnotationStrokeSize[] = ["thin", "medium", "thick"];
const STROKE_SIZE_LABELS: Record<AnnotationStrokeSize, string> = {
  thin: "S",
  medium: "M",
  thick: "L",
};

const TOOL_ITEMS: ReadonlyArray<{
  id: AnnotationTool;
  label: string;
  shortcut: string;
  Icon: typeof ArrowUpRight;
}> = [
  { id: "arrow", label: "Arrow", shortcut: "1", Icon: ArrowUpRight },
  { id: "rect", label: "Box", shortcut: "2", Icon: Square },
  { id: "ellipse", label: "Circle", shortcut: "3", Icon: Circle },
  { id: "freehand", label: "Pen", shortcut: "4", Icon: Pencil },
  { id: "callout", label: "Numbered pin", shortcut: "5", Icon: Hash },
  { id: "text", label: "Text label", shortcut: "6", Icon: Type },
];

let annotationSeq = 0;
const nextAnnotationId = (): string => `ann_${++annotationSeq}`;

export const ImageAnnotator = memo(function ImageAnnotator({
  src,
  alt,
  mimeType,
  bytesLabel,
  actualSize,
  annotating,
  canInsertToPane,
  onInsertToPane,
}: ImageAnnotatorProps) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [tool, setTool] = useState<AnnotationTool>("arrow");
  const [color, setColor] = useState<string>(DEFAULT_ANNOTATION_COLOR);
  const [strokeSize, setStrokeSize] = useState<AnnotationStrokeSize>("medium");
  const [history, setHistory] = useState<{ items: ImageAnnotation[]; redo: ImageAnnotation[] }>({
    items: [],
    redo: [],
  });
  const annotations = history.items;
  const redoStack = history.redo;
  const [draft, setDraft] = useState<ImageAnnotation | null>(null);
  const [pendingText, setPendingText] = useState<{ x: number; y: number; value: string } | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [renderVersion, setRenderVersion] = useState(0);
  const [busyAction, setBusyAction] = useState<"insert" | "copy" | null>(null);
  const [statusNote, setStatusNote] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const activePointerIdRef = useRef<number | null>(null);
  const draftRef = useRef<ImageAnnotation | null>(null);
  draftRef.current = draft;
  const pendingTextRef = useRef<{ x: number; y: number; value: string } | null>(null);
  pendingTextRef.current = pendingText;

  useEffect(() => {
    setHistory({ items: [], redo: [] });
    setDraft(null);
    setPendingText(null);
    setDimensions(null);
    setStatusNote(null);
  }, [src]);

  useEffect(() => {
    if (!annotating) {
      setDraft(null);
      setPendingText(null);
      activePointerIdRef.current = null;
    }
  }, [annotating]);

  useEffect(() => {
    if (!statusNote) return;
    const timer = window.setTimeout(() => setStatusNote(null), 2400);
    return () => window.clearTimeout(timer);
  }, [statusNote]);

  useEffect(() => {
    if (pendingText) {
      window.requestAnimationFrame(() => textInputRef.current?.focus());
    }
  }, [pendingText !== null]);

  const showOverlay = annotating || annotations.length > 0;

  // Keep overlay canvas sized to the rendered <img> rect across resize & zoom.
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !showOverlay) return;
    const bump = () => setRenderVersion((v) => v + 1);
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", bump);
      return () => window.removeEventListener("resize", bump);
    }
    const observer = new ResizeObserver(bump);
    observer.observe(img);
    return () => observer.disconnect();
  }, [showOverlay, src, actualSize]);

  useEffect(() => {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas || !showOverlay) return;
    const rect = img.getBoundingClientRect();
    const cssWidth = Math.max(0, Math.round(rect.width));
    const cssHeight = Math.max(0, Math.round(rect.height));
    if (cssWidth <= 0 || cssHeight <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const backingWidth = Math.max(1, Math.round(cssWidth * dpr));
    const backingHeight = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
      canvas.width = backingWidth;
      canvas.height = backingHeight;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    const items = draft ? [...annotations, draft] : annotations;
    renderAnnotationsToContext(ctx, items, cssWidth, cssHeight);
  }, [annotations, draft, showOverlay, renderVersion, actualSize]);

  const commitAnnotation = useCallback((item: ImageAnnotation) => {
    if (!isMeaningfulAnnotation(item)) return;
    setHistory((prev) => ({
      items: [...prev.items, item],
      redo: [],
    }));
  }, []);

  const commitPendingText = useCallback((): ImageAnnotation | null => {
    const current = pendingTextRef.current;
    if (!current) return null;
    pendingTextRef.current = null;
    setPendingText(null);
    const trimmed = current.value.trim();
    if (!trimmed) return null;
    const item: ImageAnnotation = {
      id: nextAnnotationId(),
      kind: "text",
      color,
      size: strokeSize,
      x: current.x,
      y: current.y,
      text: trimmed,
    };
    commitAnnotation(item);
    return item;
  }, [color, commitAnnotation, strokeSize]);

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.items.length === 0) return prev;
      const last = prev.items[prev.items.length - 1]!;
      return {
        items: prev.items.slice(0, -1),
        redo: [...prev.redo, last],
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((prev) => {
      if (prev.redo.length === 0) return prev;
      const last = prev.redo[prev.redo.length - 1]!;
      return {
        items: [...prev.items, last],
        redo: prev.redo.slice(0, -1),
      };
    });
  }, []);

  const handleClear = useCallback(() => {
    setDraft(null);
    pendingTextRef.current = null;
    setPendingText(null);
    setHistory({ items: [], redo: [] });
  }, []);

  const handleCycleStrokeSize = useCallback(() => {
    setStrokeSize((current) => {
      const idx = STROKE_SIZES.indexOf(current);
      return STROKE_SIZES[(idx + 1) % STROKE_SIZES.length]!;
    });
  }, []);

  const handleInsertToPane = useCallback(async () => {
    const img = imgRef.current;
    if (!img || !onInsertToPane || !canInsertToPane || busyAction) return;
    const committedText = commitPendingText();
    const itemsToExport = committedText ? [...annotations, committedText] : annotations;
    setBusyAction("insert");
    setStatusNote(null);
    try {
      const blob = await exportAnnotatedImageBlob(img, itemsToExport);
      await onInsertToPane(blob);
      setStatusNote({ kind: "ok", text: "Inserted into terminal" });
    } catch (error) {
      setStatusNote({
        kind: "err",
        text: error instanceof Error ? error.message : "Failed to insert annotated image",
      });
    } finally {
      setBusyAction(null);
    }
  }, [annotations, busyAction, canInsertToPane, commitPendingText, onInsertToPane]);

  const handleCopyPng = useCallback(async () => {
    const img = imgRef.current;
    if (!img || busyAction) return;
    const committedText = commitPendingText();
    const itemsToExport = committedText ? [...annotations, committedText] : annotations;
    setBusyAction("copy");
    setStatusNote(null);
    try {
      const blob = await exportAnnotatedImageBlob(img, itemsToExport);
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard?.write ||
        typeof ClipboardItem === "undefined"
      ) {
        throw new Error("Browser clipboard image copy is unavailable");
      }
      const pngBlob =
        blob.type === "image/png"
          ? blob
          : await exportAnnotatedImageBlob(img, itemsToExport, Number.POSITIVE_INFINITY);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      setStatusNote({ kind: "ok", text: "Copied PNG to clipboard" });
    } catch (error) {
      setStatusNote({
        kind: "err",
        text: error instanceof Error ? error.message : "Failed to copy PNG",
      });
    } finally {
      setBusyAction(null);
    }
  }, [annotations, busyAction, commitPendingText]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!annotating || event.button !== 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    event.preventDefault();
    event.stopPropagation();
    rootRef.current?.focus({ preventScroll: true });

    if (pendingText) {
      commitPendingText();
      return;
    }

    const pt = clientPointToNormalized(event.clientX, event.clientY, canvas.getBoundingClientRect());

    if (tool === "callout") {
      commitAnnotation({
        id: nextAnnotationId(),
        kind: "callout",
        color,
        size: strokeSize,
        x: pt.x,
        y: pt.y,
        number: nextCalloutNumber(annotations),
      });
      return;
    }

    if (tool === "text") {
      setPendingText({ x: pt.x, y: pt.y, value: "" });
      return;
    }

    canvas.setPointerCapture(event.pointerId);
    activePointerIdRef.current = event.pointerId;

    if (tool === "freehand") {
      setDraft({
        id: nextAnnotationId(),
        kind: "freehand",
        color,
        size: strokeSize,
        points: [pt],
      });
    } else {
      setDraft({
        id: nextAnnotationId(),
        kind: tool,
        color,
        size: strokeSize,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      });
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (activePointerIdRef.current !== event.pointerId) return;
    const canvas = canvasRef.current;
    const current = draftRef.current;
    if (!canvas || !current) return;
    event.preventDefault();
    const pt = clientPointToNormalized(event.clientX, event.clientY, canvas.getBoundingClientRect());

    if (current.kind === "freehand") {
      const prev = current.points[current.points.length - 1];
      if (prev && Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.002) return;
      setDraft({ ...current, points: [...current.points, pt] });
    } else if (current.kind === "arrow" || current.kind === "rect" || current.kind === "ellipse") {
      setDraft({ ...current, x2: pt.x, y2: pt.y });
    }
  };

  const finishPointer = (event: ReactPointerEvent<HTMLCanvasElement>, commit: boolean) => {
    if (activePointerIdRef.current !== event.pointerId) return;
    activePointerIdRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const current = draftRef.current;
    setDraft(null);
    if (commit && current) {
      commitAnnotation(current);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!annotating) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      void handleInsertToPane();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) handleRedo();
      else handleUndo();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      event.stopPropagation();
      handleRedo();
      return;
    }
    if (event.key === "Escape") {
      if (draft || pendingText) {
        event.preventDefault();
        event.stopPropagation();
        setDraft(null);
        setPendingText(null);
        activePointerIdRef.current = null;
      }
      return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const matched = TOOL_ITEMS.find((item) => item.shortcut === event.key);
      if (matched) {
        event.preventDefault();
        event.stopPropagation();
        setTool(matched.id);
      }
    }
  };

  const nextPin = nextCalloutNumber(annotations);

  return (
    <div
      ref={rootRef}
      className="preview-annotator-root"
      tabIndex={annotating ? 0 : -1}
      onKeyDown={handleKeyDown}
    >
      {annotating ? (
        <div className="preview-annotator-toolbar" role="toolbar" aria-label="Image annotation tools">
          <div className="preview-annotator-group">
            {TOOL_ITEMS.map(({ id, label, shortcut, Icon }) => (
              <button
                key={id}
                type="button"
                className={`preview-side-panel-btn preview-annotator-tool-btn${tool === id ? " active" : ""}`}
                title={id === "callout" ? `${label} #${nextPin} (${shortcut})` : `${label} (${shortcut})`}
                aria-label={label}
                aria-pressed={tool === id}
                onClick={() => {
                  commitPendingText();
                  setTool(id);
                }}
              >
                <Icon size={13} />
              </button>
            ))}
          </div>

          <div className="preview-annotator-group" role="group" aria-label="Annotation color">
            {ANNOTATION_COLORS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`preview-annotator-swatch${color === preset.hex ? " active" : ""}`}
                style={{ "--swatch-color": preset.hex } as CSSProperties}
                title={preset.label}
                aria-label={`Color ${preset.label}`}
                aria-pressed={color === preset.hex}
                onClick={() => setColor(preset.hex)}
              />
            ))}
            <button
              type="button"
              className="preview-side-panel-btn preview-annotator-size-btn"
              title={`Stroke size: ${strokeSize} (click to cycle)`}
              aria-label={`Stroke size ${strokeSize}`}
              onClick={handleCycleStrokeSize}
            >
              {STROKE_SIZE_LABELS[strokeSize]}
            </button>
          </div>

          <div className="preview-annotator-group">
            <button
              type="button"
              className="preview-side-panel-btn"
              title="Undo (Ctrl+Z)"
              aria-label="Undo annotation"
              disabled={annotations.length === 0}
              onClick={handleUndo}
            >
              <Undo2 size={13} />
            </button>
            <button
              type="button"
              className="preview-side-panel-btn"
              title="Redo (Ctrl+Shift+Z)"
              aria-label="Redo annotation"
              disabled={redoStack.length === 0}
              onClick={handleRedo}
            >
              <Redo2 size={13} />
            </button>
            <button
              type="button"
              className="preview-side-panel-btn"
              title="Clear all annotations"
              aria-label="Clear annotations"
              disabled={annotations.length === 0 && !pendingText}
              onClick={handleClear}
            >
              <Trash2 size={13} />
            </button>
          </div>

          <div className="preview-annotator-group preview-annotator-actions">
            <button
              type="button"
              className="preview-side-panel-btn preview-annotator-action-btn"
              title="Copy annotated PNG to clipboard"
              disabled={busyAction !== null}
              onClick={() => void handleCopyPng()}
            >
              {statusNote?.kind === "ok" && statusNote.text.includes("Copied") ? (
                <Check size={13} />
              ) : (
                <Copy size={13} />
              )}
              <span>Copy PNG</span>
            </button>
            {canInsertToPane && onInsertToPane ? (
              <button
                type="button"
                className="preview-side-panel-btn preview-annotator-send-btn"
                title="Stage annotated image and insert its path into the active terminal (Ctrl+Enter)"
                disabled={busyAction !== null}
                onClick={() => void handleInsertToPane()}
              >
                {statusNote?.kind === "ok" && statusNote.text.includes("Inserted") ? (
                  <Check size={13} />
                ) : (
                  <Send size={13} />
                )}
                <span>{busyAction === "insert" ? "Sending…" : "Insert in Pane"}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {statusNote ? (
        <div
          className={`preview-annotator-status ${statusNote.kind === "err" ? "error" : "ok"}`}
          role="status"
          aria-live="polite"
        >
          {statusNote.text}
        </div>
      ) : null}

      <div className={`preview-image-stage${actualSize ? " actual-size" : ""}`}>
        <div className={`preview-annotator-frame${actualSize ? " actual-size" : ""}`}>
          <img
            ref={imgRef}
            src={src}
            alt={alt}
            draggable={false}
            className={`preview-image-img${actualSize ? " actual-size" : ""}`}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDimensions({ width: img.naturalWidth, height: img.naturalHeight });
              }
              setRenderVersion((v) => v + 1);
            }}
          />
          {showOverlay ? (
            <canvas
              ref={canvasRef}
              className={`preview-annotator-canvas${annotating ? " interactive" : ""}${tool === "text" ? " text-cursor" : ""}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={(event) => finishPointer(event, true)}
              onPointerCancel={(event) => finishPointer(event, false)}
              onLostPointerCapture={(event) => finishPointer(event, true)}
            />
          ) : null}
          {annotating && pendingText ? (
            <input
              ref={textInputRef}
              type="text"
              className="preview-annotator-text-input"
              aria-label="Annotation label text"
              placeholder="Label…"
              value={pendingText.value}
              style={{
                left: `${Math.min(82, Math.max(2, pendingText.x * 100))}%`,
                top: `${Math.min(92, Math.max(6, pendingText.y * 100))}%`,
                borderColor: color,
                color,
              }}
              onChange={(event) =>
                setPendingText((current) =>
                  current ? { ...current, value: event.target.value } : null,
                )
              }
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  void handleInsertToPane();
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  commitPendingText();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  pendingTextRef.current = null;
                  setPendingText(null);
                }
              }}
              onBlur={commitPendingText}
            />
          ) : null}
        </div>
        <div className="preview-image-meta">
          <span>{mimeType}</span>
          <span>{bytesLabel}</span>
          {dimensions ? (
            <span>
              {dimensions.width} × {dimensions.height}
            </span>
          ) : null}
          {annotations.length > 0 ? (
            <span>
              {annotations.length} {annotations.length === 1 ? "markup" : "markups"}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
});
