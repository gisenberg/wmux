import assert from "node:assert/strict";
import test from "node:test";
import {
  effectiveTerminalScrollbackLength,
  findTerminalLinkAtCell,
  findTerminalLinkAtClientPoint,
  findTerminalUrlLinks,
  guardAlternateScreenScrollback,
  installWrappedUrlLinkProvider,
  isClickableTerminalLinkUrl,
  isSafeTerminalLinkUrl,
  isSidePanelFileLinkUrl,
  isSidePanelLinkUrl,
  isSidePanelWebLinkUrl,
  isTouchLinkTapMatch,
  isWebTerminalLinkUrl,
  openTerminalLinkUrl,
  parseFileTerminalLinkUrl,
  type TerminalLinkBuffer,
  type TerminalLinkCell,
  type TerminalLinkLine,
  type TerminalWithLinkSurface,
} from "../src/client/src/terminal-links.js";

interface FakeLineSpec {
  text: string;
  cols?: number;
  isWrapped?: boolean;
  underlineRange?: [number, number];
  fgColor?: number;
  underlineFgColor?: number;
}

const makeBuffer = (specs: FakeLineSpec[], defaultCols = 199): TerminalLinkBuffer => {
  const lines: TerminalLinkLine[] = specs.map((spec) => {
    const cols = spec.cols ?? Math.max(defaultCols, spec.text.length);
    const chars = Array.from(spec.text);
    const cells: TerminalLinkCell[] = Array.from({ length: cols }, (_, index) => {
      const ch = chars[index];
      const codepoint = ch ? ch.codePointAt(0) ?? 32 : 0;
      const inUnderline =
        spec.underlineRange !== undefined &&
        index >= spec.underlineRange[0] &&
        index <= spec.underlineRange[1];
      const fg = inUnderline
        ? (spec.underlineFgColor ?? spec.fgColor ?? 0x5097ff)
        : (spec.fgColor ?? 0xd8dee9);
      return {
        getCodepoint: () => codepoint,
        isUnderline: () => (inUnderline ? 1 : 0),
        getFgColor: () => fg,
      };
    });
    return {
      length: cols,
      isWrapped: spec.isWrapped ?? false,
      getCell: (x: number) => cells[x],
    };
  });

  return {
    length: lines.length,
    getLine: (y: number) => lines[y],
  };
};

test("stitches agy OAuth hard-wrapped 4-line underlined URL regardless of hovered row", () => {
  const line1 =
    " https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=qaZREb1TL06uugfa7LzDCpuXaB9EvQuAyN_b";
  const line2 =
    " rP4WQ_c&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-platform+ht";
  const line3 =
    " tps%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcclog+https%3A%2F%2Fwww.googleapis.com%2F";
  const line4 =
    " auth%2Fexperimentsandconfigs+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode+openid&state=6Toz8m2xq2Tw_peJ7L4DtA";

  const expected =
    line1.trim() + line2.trim() + line3.trim() + line4.trim();

  const buffer = makeBuffer(
    [
      { text: " Your browser should open automatically. If not:" },
      { text: "" },
      { text: line1, underlineRange: [1, line1.length - 1] },
      { text: line2, underlineRange: [1, line2.length - 1] },
      { text: line3, underlineRange: [1, line3.length - 1] },
      { text: line4, underlineRange: [1, line4.length - 1] },
      { text: "" },
      { text: " If you aren't automatically redirected, paste the authorization code below:" },
    ],
    199,
  );

  for (const row of [2, 3, 4, 5]) {
    const links = findTerminalUrlLinks(buffer, row);
    assert.equal(links.length, 1, `expected 1 link when querying row ${row}`);
    assert.equal(links[0]!.text, expected);
    assert.deepEqual(links[0]!.range, {
      start: { x: 1, y: 2 },
      end: { x: line4.length - 1, y: 5 },
    });
  }
});

test("stitches plain non-underlined TUI fenced code block wrapped URL", () => {
  const line1 =
    "    https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&code_challenge=qaZREb1TL06uugfa7LzDCpuXaB9EvQu";
  const line2 =
    "    AyN_brP4WQ_c&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcloud-p";
  const line3 =
    "    latform+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.email+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fuserinfo.profile+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fcclog+https%3A%2F%2Fwww.go";
  const line4 =
    "    ogleapis.com%2Fauth%2Fexperimentsandconfigs+https%3A%2F%2Fwww.googleapis.com%2Fauth%2Faicode+openid&state=6Toz8m2xq2Tw_peJ7L4DtA";

  const expected =
    line1.trim() + line2.trim() + line3.trim() + line4.trim();

  const buffer = makeBuffer(
    [
      { text: "  Open this in your browser:" },
      { text: "" },
      { text: line1 },
      { text: line2 },
      { text: line3 },
      { text: line4 },
      { text: "" },
    ],
    199,
  );

  for (const row of [2, 3, 4, 5]) {
    const links = findTerminalUrlLinks(buffer, row);
    assert.equal(links.length, 1, `expected 1 link when querying row ${row}`);
    assert.equal(links[0]!.text, expected);
    assert.deepEqual(links[0]!.range, {
      start: { x: 4, y: 2 },
      end: { x: line4.length - 1, y: 5 },
    });
  }
});

test("stitches URLs wrapped inside box-drawing borders and excludes borders", () => {
  const buffer = makeBuffer(
    [
      { text: "  ┌────────────────────────────────────────────────────────────────────────┐" },
      { text: "  │  https://example.com/oauth/authorize?client_id=abc1234567890&redirect  │" },
      { text: "  │  _uri=https%3A%2F%2Fapp.example.com%2Fcallback&state=xyz9876543210     │" },
      { text: "  └────────────────────────────────────────────────────────────────────────┘" },
    ],
    80,
  );

  const links = findTerminalUrlLinks(buffer, 2);
  assert.equal(links.length, 1);
  assert.equal(
    links[0]!.text,
    "https://example.com/oauth/authorize?client_id=abc1234567890&redirect_uri=https%3A%2F%2Fapp.example.com%2Fcallback&state=xyz9876543210",
  );
  assert.deepEqual(links[0]!.range, {
    start: { x: 5, y: 1 },
    end: { x: 69, y: 2 },
  });
});

test("stitches terminal soft-wrapped URLs across isWrapped rows", () => {
  const row0 = "URL: https://example.com/some/very/long/path/that/reaches/the/exact/edge";
  const row1 = "/and/continues/on/row/two?alpha=1&beta=2 trailing text";

  const buffer = makeBuffer(
    [
      { text: row0, cols: row0.length, isWrapped: false },
      { text: row1, cols: row0.length, isWrapped: true },
    ],
    row0.length,
  );

  for (const row of [0, 1]) {
    const links = findTerminalUrlLinks(buffer, row);
    assert.equal(links.length, 1);
    assert.equal(
      links[0]!.text,
      "https://example.com/some/very/long/path/that/reaches/the/exact/edge/and/continues/on/row/two?alpha=1&beta=2",
    );
    assert.deepEqual(links[0]!.range, {
      start: { x: 5, y: 0 },
      end: { x: 39, y: 1 },
    });
  }
});

test("preserves intermediate period at wrap boundary and strips only final trailing punctuation", () => {
  const row0 = "  https://accounts.google.com/o/oauth2/auth?client_id=1071006060591.apps.";
  const row1 = "  googleusercontent.com&state=ok.";

  const buffer = makeBuffer(
    [
      { text: row0, cols: row0.length + 2 },
      { text: row1, cols: row0.length + 2 },
    ],
    row0.length + 2,
  );

  const links = findTerminalUrlLinks(buffer, 0);
  assert.equal(links.length, 1);
  assert.equal(
    links[0]!.text,
    "https://accounts.google.com/o/oauth2/auth?client_id=1071006060591.apps.googleusercontent.com&state=ok",
  );
  assert.deepEqual(links[0]!.range, {
    start: { x: 2, y: 0 },
    end: { x: row1.length - 2, y: 1 },
  });
});

test("does not merge two stacked URLs", () => {
  const row0 = "  https://example.com/first/very/long/path/reaching/near/the/right/edge";
  const row1 = "  https://example.com/second/path";

  const buffer = makeBuffer(
    [
      { text: row0, cols: row0.length + 2 },
      { text: row1, cols: row0.length + 2 },
    ],
    row0.length + 2,
  );

  const firstLinks = findTerminalUrlLinks(buffer, 0);
  assert.equal(firstLinks.length, 1);
  assert.equal(firstLinks[0]!.text, row0.trim());
  assert.equal(firstLinks[0]!.range.end.y, 0);

  const secondLinks = findTerminalUrlLinks(buffer, 1);
  assert.equal(secondLinks.length, 1);
  assert.equal(secondLinks[0]!.text, row1.trim());
  assert.equal(secondLinks[0]!.range.start.y, 1);
});

test("does not merge an inline URL at end of line into normal prose on the next line", () => {
  const row0 = "  Read the guide at https://example.com/docs/getting-started/installation";
  const row1 = "  and then restart the background service.";

  const buffer = makeBuffer(
    [
      { text: row0, cols: row0.length + 2 },
      { text: row1, cols: row0.length + 2 },
    ],
    row0.length + 2,
  );

  const links = findTerminalUrlLinks(buffer, 0);
  assert.equal(links.length, 1);
  assert.equal(links[0]!.text, "https://example.com/docs/getting-started/installation");
  assert.equal(links[0]!.range.end.y, 0);
});

test("does not merge an underlined URL into non-underlined text on the next line", () => {
  const row0 = " https://example.com/oauth/authorize?client_id=1234567890123456789012345";
  const row1 = " token_label_not_part_of_link";

  const buffer = makeBuffer(
    [
      { text: row0, cols: row0.length + 1, underlineRange: [1, row0.length - 1] },
      { text: row1, cols: row0.length + 1 },
    ],
    row0.length + 1,
  );

  const links = findTerminalUrlLinks(buffer, 0);
  assert.equal(links.length, 1);
  assert.equal(links[0]!.text, row0.trim());
  assert.equal(links[0]!.range.end.y, 0);
});

test("installWrappedUrlLinkProvider preserves OSC 8 provider first and replaces single-line URL provider", () => {
  const osc8Provider = { provideLinks() {}, findLinkRange() {} };
  const builtInUrlProvider = { provideLinks() {}, lineToText() {} };
  let invalidated = 0;

  const fakeTerm = {
    buffer: { active: makeBuffer([]) },
    linkDetector: {
      providers: [osc8Provider, builtInUrlProvider],
      invalidateCache() {
        invalidated += 1;
      },
    },
  };

  installWrappedUrlLinkProvider(fakeTerm as never);

  assert.equal(fakeTerm.linkDetector.providers.length, 2);
  assert.equal(fakeTerm.linkDetector.providers[0], osc8Provider);
  assert.notEqual(fakeTerm.linkDetector.providers[1], builtInUrlProvider);
  assert.equal(invalidated, 1);
});

test("findTerminalLinkAtClientPoint resolves wrapped URLs and OSC 8 links synchronously with scrollback offset", () => {
  const row0 = "scrollback https://example.com/scrollback-only";
  const row1 = "  https://example.com/wrapped-path/part-one-that-continues-right-at-the-edge";
  const row2 = "  /part-two-continuation";
  const row3 = "click here for osc8 link";

  const baseBuffer = makeBuffer(
    [
      { text: row0, cols: 80 },
      { text: row1, cols: 80, underlineRange: [2, row1.length - 1] },
      { text: row2, cols: 80, underlineRange: [2, row2.length - 1] },
      { text: row3, cols: 80 },
    ],
    80,
  );

  // Mark cells 6..9 ("here") on row 3 as an OSC 8 hyperlink.
  const patchedBuffer: TerminalLinkBuffer = {
    length: baseBuffer.length,
    getLine: (y: number) => {
      const line = baseBuffer.getLine(y);
      if (!line || y !== 3) return line;
      return {
        length: line.length,
        isWrapped: line.isWrapped,
        getCell: (x: number) => {
          const cell = line.getCell(x);
          if (!cell) return undefined;
          return {
            ...cell,
            getHyperlinkId: () => (x >= 6 && x <= 9 ? 7 : 0),
          };
        },
      };
    },
  };

  let viewportY = 0;
  const term = {
    buffer: { active: patchedBuffer },
    canvas: {
      getBoundingClientRect: () =>
        ({ left: 100, top: 50, right: 900, bottom: 130, width: 800, height: 80 }) as DOMRect,
    },
    renderer: { charWidth: 10, charHeight: 20 },
    wasmTerm: {
      getScrollbackLength: () => 1,
      getHyperlinkUri: (screenRow: number, col: number) =>
        screenRow === 2 && col >= 6 && col <= 9 ? "https://osc8.example.com/target" : undefined,
      getScrollbackHyperlinkUri: () => undefined,
    },
    getViewportY: () => viewportY,
    cols: 80,
    rows: 4,
  };

  // Screen row 0 (buffer row 1) col 10 -> wrapped URL
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 10 * 10 + 2, 50 + 0 * 20 + 5),
    row1.trim() + row2.trim(),
  );
  // Screen row 1 (buffer row 2) col 5 -> same wrapped URL continuation
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 5 * 10 + 2, 50 + 1 * 20 + 5),
    row1.trim() + row2.trim(),
  );
  // Screen row 2 (buffer row 3) col 7 -> OSC 8 hyperlink
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 7 * 10 + 2, 50 + 2 * 20 + 5),
    "https://osc8.example.com/target",
  );
  // Screen row 2 (buffer row 3) col 0 -> plain text, no link
  assert.equal(findTerminalLinkAtClientPoint(term, 100 + 2, 50 + 2 * 20 + 5), null);

  // Scrolled up by 1 line (viewportY = 1): screen row 0 is now scrollback buffer row 0.
  viewportY = 1;
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 15 * 10 + 2, 50 + 0 * 20 + 5),
    "https://example.com/scrollback-only",
  );
});

test("findTerminalLinkAtCell and openTerminalLinkUrl reject unsafe schemes", () => {
  const buffer = makeBuffer([{ text: "evil", cols: 20 }], 20);
  const unsafeBuffer: TerminalLinkBuffer = {
    length: 1,
    getLine: () => ({
      length: 20,
      getCell: (x: number) => ({
        getCodepoint: () => buffer.getLine(0)!.getCell(x)!.getCodepoint(),
        getHyperlinkId: () => (x < 4 ? 1 : 0),
      }),
    }),
  };
  const term = {
    buffer: { active: unsafeBuffer },
    wasmTerm: {
      getScrollbackLength: () => 0,
      getHyperlinkUri: () => "javascript:alert(1)",
    },
  };

  assert.equal(isSafeTerminalLinkUrl("https://example.com/ok"), true);
  assert.equal(isSafeTerminalLinkUrl("javascript:alert(1)"), false);
  assert.equal(findTerminalLinkAtCell(term, 1, 0), null);

  const opened: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
  assert.equal(
    openTerminalLinkUrl("javascript:alert(1)", (u, t, f) => {
      opened.push([u, t, f]);
      return null;
    }),
    false,
  );
  assert.equal(
    openTerminalLinkUrl("https://example.com/ok", (u, t, f) => {
      opened.push([u, t, f]);
      return null;
    }),
    true,
  );
  assert.deepEqual(opened, [["https://example.com/ok", "_blank", "noopener,noreferrer"]]);
});

test("isTouchLinkTapMatch enforces time and proximity bounds", () => {
  const pending = { url: "https://example.com", x: 100, y: 200, at: 1_000 };
  assert.equal(isTouchLinkTapMatch(pending, 105, 205, 1_100), true);
  assert.equal(isTouchLinkTapMatch(pending, 140, 200, 1_100), false);
  assert.equal(isTouchLinkTapMatch(pending, 105, 205, 2_000), false);
  assert.equal(isTouchLinkTapMatch(null, 105, 205, 1_100), false);
});

test("detects and opens custom desktop protocol links while blocking unsafe schemes", () => {
  const customUrl = "bambustudio://local?path=h3c-color-benchy%2F3MF%2FH3C_Realistic_Color_Benchy.3mf";
  const buffer = makeBuffer([
    { text: `Open in slicer: ${customUrl}`, cols: 120 },
    { text: "Blocked: file://remote.example/share ws://127.0.0.1:3478/ws javascript://alert(1)", cols: 120 },
    { text: "Not links: foo:bar localhost:3478 std::vector", cols: 120 },
  ], 120);

  const customMatches = findTerminalUrlLinks(buffer, 0);
  assert.equal(customMatches.length, 1);
  assert.equal(customMatches[0]!.text, customUrl);
  assert.equal(customMatches[0]!.range.start.x, "Open in slicer: ".length);
  assert.equal(customMatches[0]!.range.end.x, "Open in slicer: ".length + customUrl.length - 1);

  // Blocked schemes and non-hierarchical colon text must not produce links.
  assert.deepEqual(findTerminalUrlLinks(buffer, 1), []);
  assert.deepEqual(findTerminalUrlLinks(buffer, 2), []);

  assert.equal(isSafeTerminalLinkUrl(customUrl), true);
  assert.equal(isSafeTerminalLinkUrl("vscode://file/mnt/storage/app.ts:10"), true);
  assert.equal(isSafeTerminalLinkUrl("mailto:user@example.com"), true);
  assert.equal(isSafeTerminalLinkUrl("file:///etc/passwd"), false);
  assert.equal(isSafeTerminalLinkUrl("javascript://alert(1)"), false);
  assert.equal(isSafeTerminalLinkUrl("data:text/html,hi"), false);
  assert.equal(isSafeTerminalLinkUrl("blob:https://example.com/id"), false);
  assert.equal(isSafeTerminalLinkUrl("ws://127.0.0.1:3478/ws"), false);
  assert.equal(isSafeTerminalLinkUrl("wss://example.com/ws"), false);

  assert.equal(isWebTerminalLinkUrl("https://example.com/ok"), true);
  assert.equal(isWebTerminalLinkUrl("http://example.com/ok"), true);
  assert.equal(isWebTerminalLinkUrl(customUrl), false);
  assert.equal(isWebTerminalLinkUrl("mailto:user@example.com"), false);

  const openedWindows: Array<[string | URL | undefined, string | undefined, string | undefined]> = [];
  const openedExternal: string[] = [];
  assert.equal(
    openTerminalLinkUrl(
      "https://example.com/ok",
      (u, t, f) => {
        openedWindows.push([u, t, f]);
        return null;
      },
      (u) => {
        openedExternal.push(u);
      },
    ),
    true,
  );
  assert.equal(
    openTerminalLinkUrl(
      customUrl,
      (u, t, f) => {
        openedWindows.push([u, t, f]);
        return null;
      },
      (u) => {
        openedExternal.push(u);
      },
    ),
    true,
  );
  assert.deepEqual(openedWindows, [["https://example.com/ok", "_blank", "noopener,noreferrer"]]);
  assert.deepEqual(openedExternal, [customUrl]);

  // Verify default DOM dispatch for external protocols uses a hidden iframe (no _blank tab) and cleans it up.
  const originalDocument = (globalThis as { document?: unknown }).document;
  const originalSetTimeout = globalThis.setTimeout;
  const scheduled: Array<() => void> = [];
  const appended: Array<{ src: string; display: string; ariaHidden: string | null; removed: boolean }> = [];
  const clickedAnchors: Array<{ href: string; target?: string; rel: string }> = [];
  try {
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = ((fn: () => void) => {
      scheduled.push(fn);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    (globalThis as { document?: unknown }).document = {
      body: {
        appendChild: (node: { src: string; style: { display: string }; attrs: Record<string, string>; removed: boolean }) => {
          appended.push({
            src: node.src,
            display: node.style.display,
            ariaHidden: node.attrs["aria-hidden"] ?? null,
            removed: node.removed,
          });
        },
      },
      createElement: (tag: string) => {
        if (tag === "iframe") {
          const el = {
            src: "",
            style: { display: "" },
            attrs: {} as Record<string, string>,
            removed: false,
            setAttribute(name: string, value: string) {
              this.attrs[name] = value;
            },
            remove() {
              this.removed = true;
              if (appended.length > 0) appended[appended.length - 1]!.removed = true;
            },
          };
          return el;
        }
        return {
          href: "",
          rel: "",
          click() {
            clickedAnchors.push({ href: this.href, rel: this.rel });
          },
        };
      },
    };

    const windowCalls: unknown[] = [];
    assert.equal(
      openTerminalLinkUrl(customUrl, (...args) => {
        windowCalls.push(args);
        return null;
      }),
      true,
    );
    assert.deepEqual(windowCalls, []);
    assert.deepEqual(appended, [{ src: customUrl, display: "none", ariaHidden: "true", removed: false }]);
    assert.equal(scheduled.length, 1);
    scheduled[0]!();
    assert.equal(appended[0]!.removed, true);

    // Fallback when document.body is unavailable: non-_blank anchor click.
    ((globalThis as { document: { body: unknown } }).document).body = null;
    assert.equal(openTerminalLinkUrl("mailto:user@example.com"), true);
    assert.deepEqual(clickedAnchors, [{ href: "mailto:user@example.com", rel: "noopener noreferrer" }]);
  } finally {
    (globalThis as { document?: unknown }).document = originalDocument;
    (globalThis as { setTimeout: typeof setTimeout }).setTimeout = originalSetTimeout;
  }
});

test("ignores bogus non-zero wasm scrollback while alternate screen is active", () => {
  const base = makeBuffer([
    { text: "header", cols: 60 },
    { text: "  https://example.com/alt-screen-link", cols: 60 },
    { text: "  click-osc8", cols: 60 },
    { text: "footer", cols: 60 },
  ], 60);
  const altBuffer: TerminalLinkBuffer = {
    type: "alternate",
    length: base.length,
    getLine: (y: number) => {
      const line = base.getLine(y);
      if (!line) return undefined;
      return {
        length: line.length,
        getCell: (x: number) => {
          const cell = line.getCell(x);
          if (!cell) return undefined;
          return {
            getCodepoint: () => cell.getCodepoint(),
            getHyperlinkId: () => (y === 2 && x >= 2 && x < 12 ? 1 : 0),
          };
        },
      };
    },
  };

  let altScreen = true;
  let rawScrollback = 12;
  const term: TerminalWithLinkSurface = {
    buffer: { active: altBuffer },
    canvas: {
      getBoundingClientRect: () => ({ left: 100, top: 50, right: 700, bottom: 130, width: 600, height: 80 }),
    } as Pick<HTMLCanvasElement, "getBoundingClientRect">,
    renderer: { charWidth: 10, charHeight: 20 },
    wasmTerm: {
      isAlternateScreen: () => altScreen,
      getScrollbackLength: () => rawScrollback,
      getHyperlinkUri: (row: number, col: number) =>
        row === 2 && col >= 2 && col < 12 ? "https://osc8.example.com/alt" : undefined,
    },
    getViewportY: () => 0,
    cols: 60,
    rows: 4,
  };

  assert.equal(effectiveTerminalScrollbackLength(term), 0);
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 10 * 10 + 2, 50 + 1 * 20 + 5),
    "https://example.com/alt-screen-link",
  );
  assert.equal(
    findTerminalLinkAtClientPoint(term, 100 + 5 * 10 + 2, 50 + 2 * 20 + 5),
    "https://osc8.example.com/alt",
  );

  // guardAlternateScreenScrollback wraps wasmTerm.getScrollbackLength idempotently
  // so ghostty-web internals also see 0 in alternate screen and real scrollback in normal screen.
  guardAlternateScreenScrollback(term);
  guardAlternateScreenScrollback(term);
  assert.equal(term.wasmTerm?.getScrollbackLength?.(), 0);

  altScreen = false;
  rawScrollback = 42;
  assert.equal(term.wasmTerm?.getScrollbackLength?.(), 42);
});

test("classifies local/tailnet web URLs and file:// links for the side panel without weakening openTerminalLinkUrl", () => {
  // CAD viewer & local/tailnet web links route to side panel.
  assert.equal(
    isSidePanelWebLinkUrl("https://haswell.tailac3d8.ts.net:7447/?file=project%2Fpart.3mf"),
    true,
  );
  assert.equal(isSidePanelWebLinkUrl("http://localhost:3000/docs"), true);
  assert.equal(isSidePanelWebLinkUrl("http://127.0.0.1:8080/status"), true);
  assert.equal(isSidePanelWebLinkUrl("http://[::1]:5173/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://192.168.1.42:8000/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://10.0.0.5:3000/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://172.20.1.2/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://100.80.1.2:7447/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://haswell.internal:7447/"), true);
  assert.equal(isSidePanelWebLinkUrl("http://printer.local/"), true);
  assert.equal(isSidePanelWebLinkUrl("https://dev.example.com/app", "dev.example.com"), true);

  // Public web URLs and non-web schemes do NOT route to side panel web view.
  assert.equal(isSidePanelWebLinkUrl("https://github.com/gisenberg/wmux"), false);
  assert.equal(isSidePanelWebLinkUrl("https://1.1.1.1/"), false);
  assert.equal(isSidePanelWebLinkUrl("https://172.32.0.1/"), false);
  assert.equal(isSidePanelWebLinkUrl("https://100.128.0.1/"), false);
  assert.equal(isSidePanelWebLinkUrl("bambustudio://local?path=test.3mf"), false);
  assert.equal(isSidePanelWebLinkUrl("file:///mnt/storage/a.ts"), false);

  // file:// parsing with line ranges, single lines, :line:col suffixes, and decoding.
  assert.deepEqual(
    parseFileTerminalLinkUrl("file:///mnt/storage/sw_projects/wmux/src/app.ts#L10-L25"),
    {
      url: "file:///mnt/storage/sw_projects/wmux/src/app.ts#L10-L25",
      path: "/mnt/storage/sw_projects/wmux/src/app.ts",
      startLine: 10,
      endLine: 25,
    },
  );
  assert.deepEqual(
    parseFileTerminalLinkUrl("file:///mnt/storage/notes%20v2.md#L42"),
    {
      url: "file:///mnt/storage/notes%20v2.md#L42",
      path: "/mnt/storage/notes v2.md",
      startLine: 42,
    },
  );
  assert.deepEqual(
    parseFileTerminalLinkUrl("file://localhost/tmp/stack.ts:15:3"),
    {
      url: "file://localhost/tmp/stack.ts:15:3",
      path: "/tmp/stack.ts",
      startLine: 15,
      column: 3,
    },
  );
  assert.deepEqual(
    parseFileTerminalLinkUrl("file:///tmp/rev.ts#L20-L10"),
    {
      url: "file:///tmp/rev.ts#L20-L10",
      path: "/tmp/rev.ts",
      startLine: 10,
      endLine: 20,
    },
  );
  assert.equal(parseFileTerminalLinkUrl("file://remote.example/share/a.txt"), null);
  assert.equal(parseFileTerminalLinkUrl("file:///"), null);
  assert.equal(parseFileTerminalLinkUrl("https://example.com/a.ts"), null);

  // Clickable in terminal (plain text + OSC 8), but NEVER opened directly via window.open.
  const fileUrl = "file:///mnt/storage/sw_projects/wmux/README.md#L5-L12";
  assert.equal(isSidePanelFileLinkUrl(fileUrl), true);
  assert.equal(isSidePanelLinkUrl(fileUrl), true);
  assert.equal(isClickableTerminalLinkUrl(fileUrl), true);
  assert.equal(isSafeTerminalLinkUrl(fileUrl), false);
  assert.equal(openTerminalLinkUrl(fileUrl), false);

  const buffer = makeBuffer([{ text: `See ${fileUrl} for details`, cols: 100 }], 100);
  const matches = findTerminalUrlLinks(buffer, 0, { localFiles: true });
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.text, fileUrl);

  // Plain absolute POSIX file paths (without file://) also become clickable side-panel links
  // without interfering with http(s) URLs or single-segment paths.
  const pathBuffer = makeBuffer(
    [
      { text: "Report: /home/iceparrot/reports/daily.html and /mnt/storage/sw_projects/wmux/README.md#L10-L20", cols: 120 },
      { text: "Error at /tmp/demo/app.ts:42:5 and /mnt/storage/sw_projects/wmux/src/PreviewSidePanel.tsx:1-40", cols: 120 },
      { text: "See https://example.com/docs/guide.html and /tmp/demo/ok.ts:10", cols: 120 },
      { text: "Not paths: /index.html relative/dir/file.md /a/../b/c.md 12/31.md", cols: 120 },
      { text: "Rel: .gemini/antigravity-cli/brain/id/scratch/preview-demo.html ./README.md ~/reports/daily.html", cols: 120 },
    ],
    120,
  );
  const row0 = findTerminalUrlLinks(pathBuffer, 0, { localFiles: true });
  assert.deepEqual(
    row0.map((m) => m.text),
    [
      "file:///home/iceparrot/reports/daily.html",
      "file:///mnt/storage/sw_projects/wmux/README.md#L10-L20",
    ],
  );
  const row1 = findTerminalUrlLinks(pathBuffer, 1, { localFiles: true });
  assert.deepEqual(
    row1.map((m) => m.text),
    [
      "file:///tmp/demo/app.ts:42:5",
      "file:///mnt/storage/sw_projects/wmux/src/PreviewSidePanel.tsx#L1-L40",
    ],
  );
  assert.deepEqual(
    parseFileTerminalLinkUrl("file:///mnt/storage/sw_projects/wmux/src/PreviewSidePanel.tsx:1-40"),
    {
      url: "file:///mnt/storage/sw_projects/wmux/src/PreviewSidePanel.tsx:1-40",
      path: "/mnt/storage/sw_projects/wmux/src/PreviewSidePanel.tsx",
      startLine: 1,
      endLine: 40,
    },
  );
  const row2 = findTerminalUrlLinks(pathBuffer, 2, { localFiles: true });
  assert.deepEqual(
    row2.map((m) => m.text),
    [
      "https://example.com/docs/guide.html",
      "file:///tmp/demo/ok.ts:10",
    ],
  );
  // Without cwd, relative paths do not match.
  assert.deepEqual(findTerminalUrlLinks(pathBuffer, 3, { localFiles: true }), []);
  assert.deepEqual(findTerminalUrlLinks(pathBuffer, 4, { localFiles: true }), []);

  // With pane cwd, relative paths (including agy-shortened .gemini/... paths, ./ and ~/) resolve cleanly.
  assert.deepEqual(
    findTerminalUrlLinks(pathBuffer, 4, { cwd: "/home/iceparrot", localFiles: true }).map((m) => m.text),
    [
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/id/scratch/preview-demo.html",
      "file:///home/iceparrot/README.md",
      "file:///home/iceparrot/reports/daily.html",
    ],
  );
  assert.deepEqual(
    findTerminalUrlLinks(pathBuffer, 3, { cwd: "/home/iceparrot", localFiles: true }).map((m) => m.text),
    ["file:///home/iceparrot/relative/dir/file.md"],
  );
});

test("file links stay inert unless the pane runs on the wmux server's machine", () => {
  const buffer = makeBuffer([
    { text: "See file:///etc/hosts and /tmp/report.md:3 and ./notes.md", cols: 100 },
  ], 100);
  const remote = findTerminalUrlLinks(buffer, 0, { cwd: "/home/remote" });
  assert.deepEqual(remote, []);
  assert.deepEqual(findTerminalUrlLinks(buffer, 0, { cwd: "/home/remote", localFiles: () => false }), []);
  assert.deepEqual(
    findTerminalUrlLinks(buffer, 0, { cwd: "/home/local", localFiles: () => true }).map((m) => m.text),
    ["file:///etc/hosts", "file:///tmp/report.md:3", "file:///home/local/notes.md"],
  );
});

test("terminal link detection recognizes common audio file paths for the side-panel player", () => {
  const buffer = makeBuffer([
    { text: "Exported /tmp/sfx/click.wav ./audio/wind.ogg ~/music/theme.mp3 and sfx/win.flac", cols: 120 },
  ], 120);
  const links = findTerminalUrlLinks(buffer, 0, { cwd: "/home/iceparrot/game", localFiles: true });
  assert.deepEqual(
    links.map((m) => m.text),
    [
      "file:///tmp/sfx/click.wav",
      "file:///home/iceparrot/game/audio/wind.ogg",
      "file:///home/iceparrot/music/theme.mp3",
      "file:///home/iceparrot/game/sfx/win.flac",
    ],
  );
  for (const link of links) {
    assert.equal(isSidePanelLinkUrl(link.text), true);
  }
});

test("terminal link detection recognizes common video file paths for the side-panel player", () => {
  const buffer = makeBuffer([
    { text: "Rendered /tmp/out/clip.mp4 ./captures/demo.webm ~/Videos/phone.mov clips/shot.mkv ./demo.m4v and out/test.ogv", cols: 140 },
  ], 140);
  const links = findTerminalUrlLinks(buffer, 0, { cwd: "/home/iceparrot/game", localFiles: true });
  assert.deepEqual(
    links.map((m) => m.text),
    [
      "file:///tmp/out/clip.mp4",
      "file:///home/iceparrot/game/captures/demo.webm",
      "file:///home/iceparrot/Videos/phone.mov",
      "file:///home/iceparrot/game/clips/shot.mkv",
      "file:///home/iceparrot/game/demo.m4v",
      "file:///home/iceparrot/game/out/test.ogv",
    ],
  );
  for (const link of links) {
    assert.equal(isSidePanelLinkUrl(link.text), true);
  }
});

test("terminal link detection reassembles local file paths and URLs wrapped inside box-drawing table cells", () => {
  const tableLines = [
    " Context                        │ Theme & Instrumentation          │ Mastered Loop File                      │ Length / Loudness",
    "────────────────────────────────┼──────────────────────────────────┼─────────────────────────────────────────┼────────────────────────────────",
    " Title Screen & Clubhouse Menus │ Nostalgic springtime grand piano │ /mnt/storage/sw_projects/deckbuilding-g │ 102.5s · -15.96 LUFS (2.18 MB)",
    "                                │ & warm chamber strings evoking   │ olf-prototype/godot/audio/music/title_c │",
    "                                │ the CBS Masters broadcast        │ lubhouse.ogg                            │",
    "                                │ atmosphere                       │                                         │",
    " Meadowbrook Country Club       │ Sunlit American parkland         │ /mnt/storage/sw_projects/deckbuilding-g │ 91.3s · -15.97 LUFS (2.03 MB)",
    "                                │ acoustic fingerstyle guitar,     │ olf-prototype/godot/audio/music/course_ │",
    "                                │ upright bass, brushed snare,     │ meadowbrook.ogg                         │",
    "                                │ flute & piano                    │                                         │",
    " Red Mesa Desert Club           │ Atmospheric Sonoran Americana    │ /mnt/storage/sw_projects/deckbuilding-g │ 94.4s · -15.98 LUFS (2.01 MB)",
    "                                │ with nylon guitar, slide/Dobro   │ olf-prototype/godot/audio/music/course_ │",
    "                                │ bends, hand percussion & cedar   │ red_mesa.ogg                            │",
    "                                │ flute                            │                                         │",
    " Royal Dunmore Links            │ Scottish/Irish coastal Celtic    │ /mnt/storage/sw_projects/deckbuilding-g │ 90.6s · -15.95 LUFS (1.91 MB)",
    "                                │ chamber folk with harp           │ olf-prototype/godot/audio/music/course_ │",
    "                                │ arpeggios, whistle, fiddle &     │ coastal_links.ogg                       │",
    "                                │ cello                            │                                         │",
  ];
  const cols = Math.max(...tableLines.map((line) => line.length));
  const buffer = makeBuffer(tableLines.map((text) => ({ text, cols })), cols);
  const expectedByGroup: Array<[number[], string]> = [
    [[2, 3, 4], "file:///mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/music/title_clubhouse.ogg"],
    [[6, 7, 8], "file:///mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/music/course_meadowbrook.ogg"],
    [[10, 11, 12], "file:///mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/music/course_red_mesa.ogg"],
    [[14, 15, 16], "file:///mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/music/course_coastal_links.ogg"],
  ];

  // Header & horizontal rule rows contain no links.
  assert.deepEqual(findTerminalUrlLinks(buffer, 0, { localFiles: true }), []);
  assert.deepEqual(findTerminalUrlLinks(buffer, 1, { localFiles: true }), []);

  for (const [rows, expectedUrl] of expectedByGroup) {
    for (const row of rows) {
      const matches = findTerminalUrlLinks(buffer, row, { localFiles: true });
      assert.equal(matches.length, 1, `row ${row} should resolve one table-cell link`);
      assert.equal(matches[0]!.text, expectedUrl);
      assert.equal(matches[0]!.range.start.y, row);
      assert.equal(matches[0]!.range.end.y, row);
      // Range must stay strictly inside column 3 between the two │ borders (cols 67..109).
      assert.ok(matches[0]!.range.start.x > 67, `row ${row} link must start after left │`);
      assert.ok(matches[0]!.range.end.x < 109, `row ${row} link must end before right │`);
    }
  }
  // Separator rows where column 3 is blank produce no links.
  for (const blankCellRow of [5, 9, 13, 17]) {
    assert.deepEqual(findTerminalUrlLinks(buffer, blankCellRow, { localFiles: true }), []);
  }
});

test("terminal link detection keeps adjacent packed table rows separate and supports wrapped URLs and soft-wrapped paths", () => {
  const packedLines = [
    " A │ /mnt/storage/audio/one_track_padded_ │ 10s",
    "   │ exact_width_match_12345678901234.ogg │",
    " B │ /mnt/storage/audio/second_track_name │ 12s",
    "   │ _continued_cleanly.wav               │",
    " C │ https://haswell.tailac3d8.ts.net:744 │ web",
    "   │ 7/cad-doc-12345?token=abcdef123456   │",
  ];
  const cols = Math.max(...packedLines.map((line) => line.length));
  const packedBuf = makeBuffer(packedLines.map((text) => ({ text, cols })), cols);

  assert.equal(
    findTerminalUrlLinks(packedBuf, 0, { localFiles: true })[0]?.text,
    "file:///mnt/storage/audio/one_track_padded_exact_width_match_12345678901234.ogg",
  );
  assert.equal(
    findTerminalUrlLinks(packedBuf, 1, { localFiles: true })[0]?.text,
    "file:///mnt/storage/audio/one_track_padded_exact_width_match_12345678901234.ogg",
  );
  assert.equal(
    findTerminalUrlLinks(packedBuf, 2, { localFiles: true })[0]?.text,
    "file:///mnt/storage/audio/second_track_name_continued_cleanly.wav",
  );
  assert.equal(
    findTerminalUrlLinks(packedBuf, 3, { localFiles: true })[0]?.text,
    "file:///mnt/storage/audio/second_track_name_continued_cleanly.wav",
  );
  assert.equal(
    findTerminalUrlLinks(packedBuf, 4, { localFiles: true })[0]?.text,
    "https://haswell.tailac3d8.ts.net:7447/cad-doc-12345?token=abcdef123456",
  );
  assert.equal(
    findTerminalUrlLinks(packedBuf, 5, { localFiles: true })[0]?.text,
    "https://haswell.tailac3d8.ts.net:7447/cad-doc-12345?token=abcdef123456",
  );

  // Soft-wrapped standalone local file path outside a table.
  const wrappedPathBuf = makeBuffer(
    [
      { text: "Track: /mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/", cols: 72 },
      { text: "music/title_clubhouse.ogg ready", isWrapped: true, cols: 72 },
    ],
    72,
  );
  const softMatches0 = findTerminalUrlLinks(wrappedPathBuf, 0, { localFiles: true });
  const softMatches1 = findTerminalUrlLinks(wrappedPathBuf, 1, { localFiles: true });
  assert.equal(
    softMatches0[0]?.text,
    "file:///mnt/storage/sw_projects/deckbuilding-golf-prototype/godot/audio/music/title_clubhouse.ogg",
  );
  assert.equal(softMatches1[0]?.text, softMatches0[0]?.text);
  assert.deepEqual(softMatches0[0]?.range, {
    start: { x: 7, y: 0 },
    end: { x: 24, y: 1 },
  });

  // Packed multi-column table with relative .gemini/... paths and no blank lines between entries
  // must keep each row's wrapped link separate rather than concatenating across rows.
  const packedRelativeLines = [
    "   Method                                           │ 24 fps Animation                                                        │ In-Game Brass Frame (1080p)                                                   │ Honest Take",
    "  ──────────────────────────────────────────────────┼─────────────────────────────────────────────────────────────────────────┼───────────────────────────────────────────────────────────────────────────────┼────────────────",
    "   1 · Blender Cycles 3D + Freestyle Ink (Colab L4) │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shoot │ Best raw 3D",
    "                                                    │ _shootout/method1_blender.gif                                           │ out/in_game_method1_blender.png                                               │ diorama look",
    "   2 · Layered 2D Macro Plate + Foreground Lip Mask │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shoot │ Strongest match",
    "                                                    │ _shootout/method2_layered_2d.gif                                        │ out/in_game_method2_layered_2d.png                                            │ to the game",
    "   3 · Live Godot 3D SubViewport + Cel Ink          │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt │ .gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shoot │ Zero pre-baked",
    "                                                    │ _shootout/method3_godot_3d.gif                                          │ out/in_game_method3_godot_3d.png                                              │ sprite assets",
  ];
  const packedRelCols = Math.max(...packedRelativeLines.map((line) => line.length));
  const packedRelBuf = makeBuffer(
    packedRelativeLines.map((text) => ({ text, cols: packedRelCols })),
    packedRelCols,
  );
  const relOpts = { cwd: "/home/iceparrot", localFiles: true };
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 2, relOpts).map((m) => m.text),
    [
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/method1_blender.gif",
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/in_game_method1_blender.png",
    ],
  );
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 3, relOpts).map((m) => m.text),
    findTerminalUrlLinks(packedRelBuf, 2, relOpts).map((m) => m.text),
  );
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 4, relOpts).map((m) => m.text),
    [
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/method2_layered_2d.gif",
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/in_game_method2_layered_2d.png",
    ],
  );
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 5, relOpts).map((m) => m.text),
    findTerminalUrlLinks(packedRelBuf, 4, relOpts).map((m) => m.text),
  );
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 6, relOpts).map((m) => m.text),
    [
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/method3_godot_3d.gif",
      "file:///home/iceparrot/.gemini/antigravity-cli/brain/95e77609-ae31-4af9-9f83-d52bc22cb0ae/putt_shootout/in_game_method3_godot_3d.png",
    ],
  );
  assert.deepEqual(
    findTerminalUrlLinks(packedRelBuf, 7, relOpts).map((m) => m.text),
    findTerminalUrlLinks(packedRelBuf, 6, relOpts).map((m) => m.text),
  );
});

test("table-cell paths wrapped mid-extension at the column edge stay whole", () => {
  // Each path is cut exactly at the cell's right edge, where its prefix is
  // itself a recognized extension (.ts/.tsx, .js/.json, .h/.html, .c/.cpp, .md/.mdx).
  const cases = [
    ["/srv/app/src/App.ts", "x", "/srv/app/src/App.tsx"],
    ["/srv/app/package.js", "on", "/srv/app/package.json"],
    ["/srv/app/www/index.h", "tml", "/srv/app/www/index.html"],
    ["/srv/app/src/main.c", "pp", "/srv/app/src/main.cpp"],
    ["/srv/app/docs/intro.md", "x", "/srv/app/docs/intro.mdx"],
  ] as const;
  for (const [head, tail, expected] of cases) {
    const lines = [
      ` 1 │ ${head} │ note`,
      `   │ ${tail.padEnd(head.length)} │ more`,
    ];
    const cols = Math.max(...lines.map((line) => line.length));
    const buf = makeBuffer(lines.map((text) => ({ text, cols })), cols);
    const opts = { cwd: "/srv/app", localFiles: true };
    for (const row of [0, 1]) {
      assert.deepEqual(
        findTerminalUrlLinks(buf, row, opts).map((m) => m.text),
        [`file://${expected}`],
        `${head}+${tail} on row ${row}`,
      );
    }
  }
});

test("detects local file paths followed by sentence punctuation, delimiters, and broad/CAD/Godot extensions", () => {
  const opts = { cwd: "/home/iceparrot", localFiles: true };

  // Real-world regressions from ws_15dee24362165c0302a533ce2b9436d3 and ws_433c2ee31dd52ccd2010e2a664988765.
  const cfdLines = [
    "  Completed the constrained excimer-chamber wall optimization. Full tables are in",
    "  .gemini/antigravity-cli/brain/44d98f6a-193d-4cf4-9916-5929f27a562a/excimer_wall_optimization_report.md.",
    "  • Optimized CAD & Optional 3D Viewer (HTTP 200): /mnt/storage/3d_models/projects/excimer-chamber-wall-opt/STEP/v4_streamlined_dual_vane.step | V4 3D Flow GLB https://haswell.tailac3d8.ts.net:7447/2f7637b7-699e-500a-b2c2-1e9d6ff0ff58?token=32503680000.r41qQPzO7JzEbOv1ciAwrQW8CToZY-wZUF5z-Cz5Z7A | V0 3D Flow GLB",
    "  • Explored 4 files (v0_baseline_screen/heatmap_2d.png, v1_attached_diffuser_screen/heatmap_2d.png, +1)",
    "  Audio cues: audio/sfx/tiger_die_hit.ogg, audio/sfx/tiger_die_roll.ogg, and audio/sfx/tiger_die_miss.ogg.",
  ];
  const cfdCols = Math.max(...cfdLines.map((line) => line.length)) + 4;
  const cfdBuf = makeBuffer(cfdLines.map((text) => ({ text, cols: cfdCols })), cfdCols);

  const reportMatches = findTerminalUrlLinks(cfdBuf, 1, opts);
  assert.deepEqual(reportMatches.map((m) => m.text), [
    "file:///home/iceparrot/.gemini/antigravity-cli/brain/44d98f6a-193d-4cf4-9916-5929f27a562a/excimer_wall_optimization_report.md",
  ]);
  // Trailing period must NOT be included in the link range.
  assert.equal(cfdLines[1]![reportMatches[0]!.range.end.x], "d");

  const cadLineMatches = findTerminalUrlLinks(cfdBuf, 2, opts).sort((a, b) => a.range.start.x - b.range.start.x);
  assert.deepEqual(cadLineMatches.map((m) => m.text), [
    "file:///mnt/storage/3d_models/projects/excimer-chamber-wall-opt/STEP/v4_streamlined_dual_vane.step",
    "https://haswell.tailac3d8.ts.net:7447/2f7637b7-699e-500a-b2c2-1e9d6ff0ff58?token=32503680000.r41qQPzO7JzEbOv1ciAwrQW8CToZY-wZUF5z-Cz5Z7A",
  ]);

  const exploredMatches = findTerminalUrlLinks(cfdBuf, 3, opts).sort((a, b) => a.range.start.x - b.range.start.x);
  assert.deepEqual(exploredMatches.map((m) => m.text), [
    "file:///home/iceparrot/v0_baseline_screen/heatmap_2d.png",
    "file:///home/iceparrot/v1_attached_diffuser_screen/heatmap_2d.png",
  ]);

  const audioListMatches = findTerminalUrlLinks(cfdBuf, 4, opts).sort((a, b) => a.range.start.x - b.range.start.x);
  assert.deepEqual(audioListMatches.map((m) => m.text), [
    "file:///home/iceparrot/audio/sfx/tiger_die_hit.ogg",
    "file:///home/iceparrot/audio/sfx/tiger_die_roll.ogg",
    "file:///home/iceparrot/audio/sfx/tiger_die_miss.ogg",
  ]);

  // Exhaustive trailing punctuation, wrapping delimiters, anchors, and URL colon trimming.
  const punctuationCases: Array<[string, string[]]> = [
    ["See /tmp/a/report.md.", ["file:///tmp/a/report.md"]],
    ["See /tmp/a/report.md:", ["file:///tmp/a/report.md"]],
    ["See /tmp/a/report.md...", ["file:///tmp/a/report.md"]],
    ["See /tmp/a/report.md, /tmp/a/other.png;", ["file:///tmp/a/report.md", "file:///tmp/a/other.png"]],
    ["Open (/tmp/a/report.md) or [/tmp/a/other.md]!", ["file:///tmp/a/report.md", "file:///tmp/a/other.md"]],
    ["Quoted '/tmp/a/one.gd', \"/tmp/a/two.tscn\", `/tmp/a/three.tres`?", [
      "file:///tmp/a/one.gd",
      "file:///tmp/a/two.tscn",
      "file:///tmp/a/three.tres",
    ]],
    ["Env OUT=/mnt/storage/model/part.3mf and STL=/mnt/storage/model/part.stl.", [
      "file:///mnt/storage/model/part.3mf",
      "file:///mnt/storage/model/part.stl",
    ]],
    ["Anchors /tmp/a/app.ts:42., /tmp/a/app.ts:42:7:, /tmp/a/app.ts#L10-L20.", [
      "file:///tmp/a/app.ts:42",
      "file:///tmp/a/app.ts:42:7",
      "file:///tmp/a/app.ts#L10-L20",
    ]],
    ["Custom explicit ext /mnt/storage/weights.safetensors and ~/notes/table.parquet.", [
      "file:///mnt/storage/weights.safetensors",
      "file:///home/iceparrot/notes/table.parquet",
    ]],
    ["CAD/CFD/KiCad src/part.glb src/mesh.vtu hw/board.kicad_pcb robot/bot.urdf", [
      "file:///home/iceparrot/src/part.glb",
      "file:///home/iceparrot/src/mesh.vtu",
      "file:///home/iceparrot/hw/board.kicad_pcb",
      "file:///home/iceparrot/robot/bot.urdf",
    ]],
    ["Trailing colon on URL: https://haswell.tailac3d8.ts.net:7447/doc:", [
      "https://haswell.tailac3d8.ts.net:7447/doc",
    ]],
  ];
  for (const [text, expected] of punctuationCases) {
    const buf = makeBuffer([{ text, cols: text.length + 4 }], text.length + 4);
    const got = findTerminalUrlLinks(buf, 0, opts)
      .sort((a, b) => a.range.start.x - b.range.start.x)
      .map((m) => m.text);
    assert.deepEqual(got, expected, `failed for: ${text}`);
  }

  // Negative cases: never falsely match numeric version paths, extensionless segments,
  // unknown extensions on bare prose, or partial prefixes of longer tokens.
  const negativeCases = [
    "Version /api/v1.0/users and /usr/bin/python3.12",
    "Plain slash and/or either/or with no extension",
    "Bare prose e.g./foo.notanext should not match",
    "Path /tmp/a/report.md/child or /tmp/a/report.md-old",
  ];
  for (const text of negativeCases) {
    const buf = makeBuffer([{ text, cols: text.length + 4 }], text.length + 4);
    assert.deepEqual(findTerminalUrlLinks(buf, 0, opts), [], `unexpected match for: ${text}`);
  }
});

test("reassembles TUI hard-wrapped local file paths and URLs in prose and bullet lists without gluing prose", () => {
  const opts = { cwd: "/home/iceparrot", localFiles: true };

  // 1. Hard-wrapped absolute path in 2-space indented prose (isWrapped: false).
  const proseLines = [
    "  See /mnt/storage/3d_models/projects/excimer-chamber-wall-opt/runs/v4_streamlined",
    "  _dual_vane_verified_200W/heatmap_2d.png. Next sentence starts here.",
  ];
  const proseCols = proseLines[0]!.length + 2;
  const proseBuf = makeBuffer(proseLines.map((text) => ({ text, cols: proseCols })), proseCols);
  for (const row of [0, 1]) {
    assert.deepEqual(
      findTerminalUrlLinks(proseBuf, row, opts).map((m) => m.text),
      ["file:///mnt/storage/3d_models/projects/excimer-chamber-wall-opt/runs/v4_streamlined_dual_vane_verified_200W/heatmap_2d.png"],
      `hard-wrapped prose row ${row}`,
    );
  }

  // 2. Hard-wrapped relative .gemini path in bullet list with hanging indent.
  const bulletPathLines = [
    "  • Report: .gemini/antigravity-cli/brain/44d98f6a-193d-4cf4-9916-5929f27a562a/excimer",
    "    _wall_optimization_report.md.",
  ];
  const bulletCols = bulletPathLines[0]!.length + 2;
  const bulletBuf = makeBuffer(bulletPathLines.map((text) => ({ text, cols: bulletCols })), bulletCols);
  for (const row of [0, 1]) {
    assert.deepEqual(
      findTerminalUrlLinks(bulletBuf, row, opts).map((m) => m.text),
      ["file:///home/iceparrot/.gemini/antigravity-cli/brain/44d98f6a-193d-4cf4-9916-5929f27a562a/excimer_wall_optimization_report.md"],
      `hard-wrapped bullet path row ${row}`,
    );
  }

  // 3. Hard-wrapped https:// URL in bullet list with hanging indent.
  const bulletUrlLines = [
    "  • Viewer: https://haswell.tailac3d8.ts.net:7447/2f7637b7-699e-500a-b2c2-1e9d6ff0ff58",
    "    ?token=32503680000.r41qQPzO7JzEbOv1ciAwrQW8CToZY",
  ];
  const bulletUrlCols = bulletUrlLines[0]!.length + 2;
  const bulletUrlBuf = makeBuffer(bulletUrlLines.map((text) => ({ text, cols: bulletUrlCols })), bulletUrlCols);
  for (const row of [0, 1]) {
    assert.deepEqual(
      findTerminalUrlLinks(bulletUrlBuf, row, opts).map((m) => m.text),
      ["https://haswell.tailac3d8.ts.net:7447/2f7637b7-699e-500a-b2c2-1e9d6ff0ff58?token=32503680000.r41qQPzO7JzEbOv1ciAwrQW8CToZY"],
      `hard-wrapped bullet url row ${row}`,
    );
  }

  // 4. Anti-glue guard: a complete path ending right at the margin must NOT glue
  // ordinary prose words from the next line onto its extension.
  const antiGlueLines = [
    "  Full verification summary is written to /mnt/storage/projects/excimer/report.md",
    "  and comparison plots are saved in /mnt/storage/projects/excimer/heatmap_2d.png.",
  ];
  const antiGlueCols = antiGlueLines[0]!.length + 1;
  const antiGlueBuf = makeBuffer(antiGlueLines.map((text) => ({ text, cols: antiGlueCols })), antiGlueCols);
  assert.deepEqual(
    findTerminalUrlLinks(antiGlueBuf, 0, opts).map((m) => m.text),
    ["file:///mnt/storage/projects/excimer/report.md"],
  );
  assert.deepEqual(
    findTerminalUrlLinks(antiGlueBuf, 1, opts).map((m) => m.text),
    ["file:///mnt/storage/projects/excimer/heatmap_2d.png"],
  );
});

test("OSC 8 file:// hyperlinks resolve on local panes and are blocked on remote panes", () => {
  const rowText = "  • Before vs. After: V0 Baseline XZ vs. V4 Optimized XZ";
  const labelStart = rowText.indexOf("V0 Baseline XZ");
  const labelEnd = labelStart + "V0 Baseline XZ".length - 1;
  const fileUri = "file:///mnt/storage/3d_models/projects/excimer-chamber-wall-opt/runs/v0_baseline_verified_200W/heatmap_2d.png";
  const httpUri = "https://haswell.tailac3d8.ts.net:7447/2f7637b7?token=abc";

  const makeOsc8Term = (uri: string): TerminalWithLinkSurface => ({
    buffer: {
      active: {
        type: "normal",
        length: 1,
        getLine: () => ({
          length: rowText.length,
          getCell: (x: number) => ({
            getCodepoint: () => rowText.codePointAt(x) ?? 32,
            getHyperlinkId: () => (x >= labelStart && x <= labelEnd ? 1 : 0),
          }),
        }),
      },
    },
    wasmTerm: {
      isAlternateScreen: () => false,
      getScrollbackLength: () => 0,
      getHyperlinkUri: (_row: number, col: number) =>
        col >= labelStart && col <= labelEnd ? uri : undefined,
    },
  });

  // Local pane allows OSC 8 file:// links.
  assert.equal(
    findTerminalLinkAtCell(makeOsc8Term(fileUri), labelStart + 2, 0, { localFiles: true }),
    fileUri,
  );
  // Remote pane blocks OSC 8 file:// links so remote output cannot preview local server files.
  assert.equal(
    findTerminalLinkAtCell(makeOsc8Term(fileUri), labelStart + 2, 0, { localFiles: false }),
    null,
  );
  // Remote pane still allows safe https:// OSC 8 links.
  assert.equal(
    findTerminalLinkAtCell(makeOsc8Term(httpUri), labelStart + 2, 0, { localFiles: false }),
    httpUri,
  );
});
