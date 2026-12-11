export type AnnotationTool = "arrow" | "rect" | "ellipse" | "freehand" | "callout" | "text";

export type AnnotationStrokeSize = "thin" | "medium" | "thick";

export interface AnnotationColorPreset {
  id: string;
  label: string;
  hex: string;
  textColor: string;
}

export const ANNOTATION_COLORS: readonly AnnotationColorPreset[] = [
  { id: "red", label: "Red", hex: "#ff453a", textColor: "#ffffff" },
  { id: "gold", label: "Yellow", hex: "#f4d35e", textColor: "#101114" },
  { id: "cyan", label: "Cyan", hex: "#38bdf8", textColor: "#0c141d" },
  { id: "green", label: "Green", hex: "#4ade80", textColor: "#0c1710" },
];

export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_COLORS[0]!.hex;

export interface NormalizedPoint {
  x: number;
  y: number;
}

interface AnnotationBase {
  id: string;
  color: string;
  size: AnnotationStrokeSize;
}

export interface ArrowAnnotation extends AnnotationBase {
  kind: "arrow";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface RectAnnotation extends AnnotationBase {
  kind: "rect";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface EllipseAnnotation extends AnnotationBase {
  kind: "ellipse";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface FreehandAnnotation extends AnnotationBase {
  kind: "freehand";
  points: NormalizedPoint[];
}

export interface CalloutAnnotation extends AnnotationBase {
  kind: "callout";
  x: number;
  y: number;
  number: number;
}

export interface TextAnnotation extends AnnotationBase {
  kind: "text";
  x: number;
  y: number;
  text: string;
}

export type ImageAnnotation =
  | ArrowAnnotation
  | RectAnnotation
  | EllipseAnnotation
  | FreehandAnnotation
  | CalloutAnnotation
  | TextAnnotation;

export const MAX_ANNOTATED_EXPORT_BYTES = 8 * 1024 * 1024;

export const clamp01 = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

export const clientPointToNormalized = (
  clientX: number,
  clientY: number,
  rect: Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">,
): NormalizedPoint => {
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  return {
    x: clamp01((clientX - rect.left) / rect.width),
    y: clamp01((clientY - rect.top) / rect.height),
  };
};

export const nextCalloutNumber = (annotations: readonly ImageAnnotation[]): number => {
  let maxNumber = 0;
  for (const item of annotations) {
    if (item.kind === "callout" && item.number > maxNumber) {
      maxNumber = item.number;
    }
  }
  return maxNumber + 1;
};

export const isMeaningfulAnnotation = (
  annotation: ImageAnnotation,
  minNormalizedSpan = 0.004,
): boolean => {
  switch (annotation.kind) {
    case "arrow":
      return Math.hypot(annotation.x2 - annotation.x1, annotation.y2 - annotation.y1) >= minNormalizedSpan;
    case "rect":
    case "ellipse":
      return (
        Math.abs(annotation.x2 - annotation.x1) >= minNormalizedSpan ||
        Math.abs(annotation.y2 - annotation.y1) >= minNormalizedSpan
      );
    case "freehand":
      return annotation.points.length >= 2;
    case "callout":
      return Number.isInteger(annotation.number) && annotation.number >= 1;
    case "text":
      return annotation.text.trim().length > 0;
  }
};

export const strokePxForImage = (
  size: AnnotationStrokeSize,
  width: number,
  height: number,
): number => {
  const refDim = Math.max(width, height, 320);
  const multiplier = size === "thin" ? 0.0032 : size === "thick" ? 0.008 : 0.0052;
  const raw = refDim * multiplier;
  const minPx = size === "thin" ? 2 : size === "thick" ? 4.5 : 3;
  const maxPx = size === "thin" ? 9 : size === "thick" ? 22 : 14;
  return Math.min(maxPx, Math.max(minPx, raw));
};

export const textFontPxForImage = (
  size: AnnotationStrokeSize,
  width: number,
  height: number,
): number => {
  const refDim = Math.max(width, height, 320);
  const multiplier = size === "thin" ? 0.0105 : size === "thick" ? 0.017 : 0.013;
  const minPx = size === "thin" ? 9 : size === "thick" ? 12 : 10;
  const maxPx = size === "thin" ? 20 : size === "thick" ? 30 : 24;
  return Math.round(Math.min(maxPx, Math.max(minPx, refDim * multiplier)));
};

const wrapTextLines = (
  ctx: CanvasRenderingContext2D,
  text: string,
  maxLineWidth: number,
): string[] => {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [text];
  const lines: string[] = [];
  let current = words[0]!;
  for (let i = 1; i < words.length; i += 1) {
    const candidate = `${current} ${words[i]}`;
    if (ctx.measureText(candidate).width <= maxLineWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i]!;
    }
  }
  lines.push(current);
  return lines;
};

const badgeTextColorFor = (hex: string): string => {
  const preset = ANNOTATION_COLORS.find((c) => c.hex.toLowerCase() === hex.toLowerCase());
  return preset ? preset.textColor : "#ffffff";
};

const drawWithContrastHalo = (
  ctx: CanvasRenderingContext2D,
  strokeWidth: number,
  color: string,
  drawPath: () => void,
): void => {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  ctx.beginPath();
  drawPath();
  ctx.strokeStyle = "rgba(10, 11, 14, 0.72)";
  ctx.lineWidth = strokeWidth + Math.max(2, strokeWidth * 0.55);
  ctx.stroke();

  ctx.beginPath();
  drawPath();
  ctx.strokeStyle = color;
  ctx.lineWidth = strokeWidth;
  ctx.stroke();
  ctx.restore();
};

const drawRoundedRectPath = (
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void => {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
};

export const renderAnnotationsToContext = (
  ctx: CanvasRenderingContext2D,
  annotations: readonly ImageAnnotation[],
  width: number,
  height: number,
): void => {
  if (width <= 0 || height <= 0) return;

  for (const item of annotations) {
    const strokeWidth = strokePxForImage(item.size, width, height);

    if (item.kind === "rect") {
      const x = Math.min(item.x1, item.x2) * width;
      const y = Math.min(item.y1, item.y2) * height;
      const w = Math.abs(item.x2 - item.x1) * width;
      const h = Math.abs(item.y2 - item.y1) * height;
      drawWithContrastHalo(ctx, strokeWidth, item.color, () => {
        ctx.rect(x, y, w, h);
      });
      continue;
    }

    if (item.kind === "ellipse") {
      const cx = ((item.x1 + item.x2) / 2) * width;
      const cy = ((item.y1 + item.y2) / 2) * height;
      const rx = (Math.abs(item.x2 - item.x1) / 2) * width;
      const ry = (Math.abs(item.y2 - item.y1) / 2) * height;
      if (rx < 0.5 && ry < 0.5) continue;
      drawWithContrastHalo(ctx, strokeWidth, item.color, () => {
        ctx.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
      });
      continue;
    }

    if (item.kind === "freehand") {
      if (item.points.length < 2) continue;
      drawWithContrastHalo(ctx, strokeWidth, item.color, () => {
        const first = item.points[0]!;
        ctx.moveTo(first.x * width, first.y * height);
        for (let i = 1; i < item.points.length; i += 1) {
          const pt = item.points[i]!;
          ctx.lineTo(pt.x * width, pt.y * height);
        }
      });
      continue;
    }

    if (item.kind === "arrow") {
      const x1 = item.x1 * width;
      const y1 = item.y1 * height;
      const x2 = item.x2 * width;
      const y2 = item.y2 * height;
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len < 1) continue;
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const headLen = Math.min(len * 0.45, Math.max(12, strokeWidth * 4.2));
      const headAngle = Math.PI / 6.5;
      const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.45);
      const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.45);
      const leftX = x2 - Math.cos(angle - headAngle) * headLen;
      const leftY = y2 - Math.sin(angle - headAngle) * headLen;
      const rightX = x2 - Math.cos(angle + headAngle) * headLen;
      const rightY = y2 - Math.sin(angle + headAngle) * headLen;

      drawWithContrastHalo(ctx, strokeWidth, item.color, () => {
        ctx.moveTo(x1, y1);
        ctx.lineTo(shaftEndX, shaftEndY);
        ctx.moveTo(leftX, leftY);
        ctx.lineTo(x2, y2);
        ctx.lineTo(rightX, rightY);
      });
      continue;
    }

    if (item.kind === "callout") {
      const cx = item.x * width;
      const cy = item.y * height;
      const radius = Math.max(9, Math.min(20, strokeWidth * 2.5));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fillStyle = item.color;
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, strokeWidth * 0.5);
      ctx.strokeStyle = "#101114";
      ctx.stroke();

      ctx.fillStyle = badgeTextColorFor(item.color);
      ctx.font = `700 ${Math.round(radius * 1.15)}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(item.number), cx, cy + 0.5);
      ctx.restore();
      continue;
    }

    if (item.kind === "text") {
      const label = item.text.trim();
      if (!label) continue;
      const fontSize = textFontPxForImage(item.size, width, height);
      const padX = Math.max(4, Math.round(fontSize * 0.42));
      const padY = Math.max(2, Math.round(fontSize * 0.24));
      const lineHeight = Math.ceil(fontSize * 1.24);
      ctx.save();
      ctx.font = `600 ${fontSize}px ui-sans-serif, system-ui, -apple-system, sans-serif`;
      const maxLineWidth = Math.max(100, width * 0.44);
      const lines = wrapTextLines(ctx, label, maxLineWidth);
      const measuredMax = lines.reduce(
        (max, line) => Math.max(max, Math.ceil(ctx.measureText(line).width)),
        0,
      );
      const boxW = measuredMax + padX * 2;
      const boxH = lines.length * lineHeight + padY * 2;
      const rawX = item.x * width;
      const rawY = item.y * height;
      const boxX = Math.min(Math.max(4, rawX), Math.max(4, width - boxW - 4));
      const boxY = Math.min(Math.max(4, rawY - boxH / 2), Math.max(4, height - boxH - 4));

      drawRoundedRectPath(ctx, boxX, boxY, boxW, boxH, Math.max(3, fontSize * 0.24));
      ctx.fillStyle = "rgba(16, 17, 20, 0.88)";
      ctx.fill();
      ctx.lineWidth = Math.max(1, Math.min(2, fontSize * 0.09));
      ctx.strokeStyle = item.color;
      ctx.stroke();

      ctx.fillStyle = item.color;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      for (let i = 0; i < lines.length; i += 1) {
        ctx.fillText(lines[i]!, boxX + padX, boxY + padY + lineHeight * (i + 0.5));
      }
      ctx.restore();
    }
  }
};

const canvasToBlob = (
  canvas: HTMLCanvasElement,
  mimeType: "image/png" | "image/jpeg",
  quality?: number,
): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Failed to encode annotated image"));
      },
      mimeType,
      quality,
    );
  });

export const exportAnnotatedImageBlob = async (
  image: HTMLImageElement,
  annotations: readonly ImageAnnotation[],
  maxBytes = MAX_ANNOTATED_EXPORT_BYTES,
): Promise<Blob> => {
  const baseWidth = image.naturalWidth || image.clientWidth || 1280;
  const baseHeight = image.naturalHeight || image.clientHeight || 720;

  const renderAtScale = (scale: number): HTMLCanvasElement => {
    const width = Math.max(1, Math.round(baseWidth * scale));
    const height = Math.max(1, Math.round(baseHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(image, 0, 0, width, height);
    renderAnnotationsToContext(ctx, annotations, width, height);
    return canvas;
  };

  const fullCanvas = renderAtScale(1);
  const pngBlob = await canvasToBlob(fullCanvas, "image/png");
  if (pngBlob.size <= maxBytes) return pngBlob;

  const jpegBlob = await canvasToBlob(fullCanvas, "image/jpeg", 0.92);
  if (jpegBlob.size <= maxBytes) return jpegBlob;

  for (const scale of [0.75, 0.5, 0.35]) {
    const scaledCanvas = renderAtScale(scale);
    const scaledJpeg = await canvasToBlob(scaledCanvas, "image/jpeg", 0.88);
    if (scaledJpeg.size <= maxBytes) return scaledJpeg;
  }

  throw new Error("Annotated image exceeds maximum upload size (8 MiB)");
};
