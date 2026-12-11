import assert from "node:assert/strict";
import test from "node:test";
import {
  ANNOTATION_COLORS,
  DEFAULT_ANNOTATION_COLOR,
  clamp01,
  clientPointToNormalized,
  isMeaningfulAnnotation,
  nextCalloutNumber,
  renderAnnotationsToContext,
  strokePxForImage,
  textFontPxForImage,
  type ImageAnnotation,
} from "../src/client/src/image-annotations.js";

test("clamp01 clamps numeric inputs into [0, 1] and handles non-finite values", () => {
  assert.equal(clamp01(0.42), 0.42);
  assert.equal(clamp01(-0.2), 0);
  assert.equal(clamp01(1.8), 1);
  assert.equal(clamp01(Number.NaN), 0);
  assert.equal(clamp01(Number.POSITIVE_INFINITY), 0);
});

test("clientPointToNormalized converts client coordinates into normalized [0, 1] coordinates", () => {
  const rect = { left: 100, top: 50, width: 400, height: 200 };
  assert.deepEqual(clientPointToNormalized(300, 150, rect), { x: 0.5, y: 0.5 });
  assert.deepEqual(clientPointToNormalized(50, 0, rect), { x: 0, y: 0 });
  assert.deepEqual(clientPointToNormalized(900, 900, rect), { x: 1, y: 1 });
  assert.deepEqual(clientPointToNormalized(150, 100, { left: 0, top: 0, width: 0, height: 100 }), {
    x: 0,
    y: 0,
  });
});

test("nextCalloutNumber increments beyond the highest existing callout", () => {
  assert.equal(nextCalloutNumber([]), 1);
  const items: ImageAnnotation[] = [
    { id: "1", kind: "rect", color: DEFAULT_ANNOTATION_COLOR, size: "medium", x1: 0.1, y1: 0.1, x2: 0.3, y2: 0.3 },
    { id: "2", kind: "callout", color: DEFAULT_ANNOTATION_COLOR, size: "medium", x: 0.2, y: 0.2, number: 1 },
    { id: "3", kind: "callout", color: DEFAULT_ANNOTATION_COLOR, size: "medium", x: 0.4, y: 0.4, number: 3 },
  ];
  assert.equal(nextCalloutNumber(items), 4);
});

test("isMeaningfulAnnotation filters accidental clicks and keeps valid markups", () => {
  const color = DEFAULT_ANNOTATION_COLOR;
  assert.equal(
    isMeaningfulAnnotation({ id: "a", kind: "arrow", color, size: "medium", x1: 0.5, y1: 0.5, x2: 0.501, y2: 0.501 }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "a", kind: "arrow", color, size: "medium", x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.4 }),
    true,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "r", kind: "rect", color, size: "medium", x1: 0.1, y1: 0.1, x2: 0.101, y2: 0.101 }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "r", kind: "rect", color, size: "medium", x1: 0.1, y1: 0.1, x2: 0.25, y2: 0.2 }),
    true,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "e", kind: "ellipse", color, size: "medium", x1: 0.2, y1: 0.2, x2: 0.2, y2: 0.2 }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "f", kind: "freehand", color, size: "medium", points: [{ x: 0.2, y: 0.2 }] }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({
      id: "f",
      kind: "freehand",
      color,
      size: "medium",
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.3, y: 0.3 },
      ],
    }),
    true,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "c", kind: "callout", color, size: "medium", x: 0.5, y: 0.5, number: 0 }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "c", kind: "callout", color, size: "medium", x: 0.5, y: 0.5, number: 1 }),
    true,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "t", kind: "text", color, size: "medium", x: 0.5, y: 0.5, text: "   " }),
    false,
  );
  assert.equal(
    isMeaningfulAnnotation({ id: "t", kind: "text", color, size: "medium", x: 0.5, y: 0.5, text: "Fix spacing" }),
    true,
  );
});

test("strokePxForImage scales proportionally with image size and preserves thin < medium < thick", () => {
  const thinSmall = strokePxForImage("thin", 400, 300);
  const medSmall = strokePxForImage("medium", 400, 300);
  const thickSmall = strokePxForImage("thick", 400, 300);
  assert.ok(thinSmall < medSmall && medSmall < thickSmall);

  const medLarge = strokePxForImage("medium", 2400, 1600);
  assert.ok(medLarge > medSmall);
  assert.ok(medLarge <= 14);
});

test("textFontPxForImage stays compact across resolutions and scales with S/M/L", () => {
  const s = textFontPxForImage("thin", 1200, 800);
  const m = textFontPxForImage("medium", 1200, 800);
  const l = textFontPxForImage("thick", 1200, 800);
  assert.ok(s < m && m < l);
  assert.ok(m <= 18);
  assert.ok(textFontPxForImage("medium", 2560, 1440) <= 24);
  assert.ok(textFontPxForImage("thin", 480, 320) >= 9);
});

test("renderAnnotationsToContext renders every annotation kind without error", () => {
  const calls: string[] = [];
  const mockCtx = {
    lineCap: "butt",
    lineJoin: "miter",
    lineWidth: 1,
    strokeStyle: "",
    fillStyle: "",
    font: "",
    textAlign: "start",
    textBaseline: "alphabetic",
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    beginPath: () => calls.push("beginPath"),
    closePath: () => calls.push("closePath"),
    moveTo: () => calls.push("moveTo"),
    lineTo: () => calls.push("lineTo"),
    quadraticCurveTo: () => calls.push("quadraticCurveTo"),
    rect: () => calls.push("rect"),
    ellipse: () => calls.push("ellipse"),
    arc: () => calls.push("arc"),
    stroke: () => calls.push("stroke"),
    fill: () => calls.push("fill"),
    fillText: (text: string) => calls.push(`fillText:${text}`),
    measureText: (text: string) => ({ width: text.length * 8 }),
  } as unknown as CanvasRenderingContext2D;

  const annotations: ImageAnnotation[] = [
    { id: "1", kind: "arrow", color: ANNOTATION_COLORS[0]!.hex, size: "medium", x1: 0.1, y1: 0.1, x2: 0.4, y2: 0.4 },
    { id: "2", kind: "rect", color: ANNOTATION_COLORS[1]!.hex, size: "thin", x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.5 },
    { id: "3", kind: "ellipse", color: ANNOTATION_COLORS[2]!.hex, size: "thick", x1: 0.5, y1: 0.2, x2: 0.8, y2: 0.6 },
    {
      id: "4",
      kind: "freehand",
      color: ANNOTATION_COLORS[3]!.hex,
      size: "medium",
      points: [
        { x: 0.1, y: 0.8 },
        { x: 0.2, y: 0.85 },
        { x: 0.35, y: 0.78 },
      ],
    },
    { id: "5", kind: "callout", color: ANNOTATION_COLORS[0]!.hex, size: "medium", x: 0.7, y: 0.7, number: 1 },
    { id: "6", kind: "text", color: ANNOTATION_COLORS[1]!.hex, size: "medium", x: 0.3, y: 0.9, text: "Align button" },
  ];

  renderAnnotationsToContext(mockCtx, annotations, 1000, 800);
  assert.ok(calls.includes("rect"));
  assert.ok(calls.includes("ellipse"));
  assert.ok(calls.includes("arc"));
  assert.ok(calls.includes("fillText:1"));
  assert.ok(calls.includes("fillText:Align button"));

  const beforeZero = calls.length;
  renderAnnotationsToContext(mockCtx, annotations, 0, 800);
  assert.equal(calls.length, beforeZero);
});
