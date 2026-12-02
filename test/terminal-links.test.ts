import assert from "node:assert/strict";
import test from "node:test";
import {
  findTerminalUrlLinks,
  installWrappedUrlLinkProvider,
  type TerminalLinkBuffer,
  type TerminalLinkCell,
  type TerminalLinkLine,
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
