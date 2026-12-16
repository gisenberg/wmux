import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHttpServer } from "../src/server/http.js";
import type { SessionManager } from "../src/server/session-manager.js";
import { SettingsStore } from "../src/server/settings.js";
import { StateStore } from "../src/server/state.js";
import { privateTempDirectory } from "./private-fixture.js";

test("file preview routes require auth and serve text, markdown, images, svg, pdf, and binary metadata", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-file-preview-"));
  const state = new StateStore([], path.join(directory, "state.json"));
  const settings = new SettingsStore(path.join(directory, "settings.json"));
  const token = "preview-secret-token";

  const tsFile = path.join(directory, "sample.ts");
  fs.writeFileSync(tsFile, "const a = 1;\nconst b = 2;\nexport const sum = a + b;\n", "utf8");

  const mdFile = path.join(directory, "notes.md");
  fs.writeFileSync(mdFile, "# Heading\n\n- item one\n", "utf8");

  const htmlFile = path.join(directory, "report.html");
  fs.writeFileSync(htmlFile, "<!doctype html><html><body><h1>Report</h1></body></html>\n", "utf8");

  const pngFile = path.join(directory, "dot.png");
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2mEAAAAASUVORK5CYII=",
    "base64",
  );
  fs.writeFileSync(pngFile, pngBytes);

  const svgFile = path.join(directory, "icon.svg");
  fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"></svg>', "utf8");

  const pdfFile = path.join(directory, "doc.pdf");
  fs.writeFileSync(pdfFile, "%PDF-1.4\n%%EOF\n", "utf8");

  const wavFile = path.join(directory, "click.wav");
  const wavBytes = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");
  fs.writeFileSync(wavFile, wavBytes);

  const oggFile = path.join(directory, "ambience.ogg");
  const oggBytes = Buffer.from("OggS\x00\x02\x00\x00", "binary");
  fs.writeFileSync(oggFile, oggBytes);

  const mp3File = path.join(directory, "theme.mp3");
  const mp3Bytes = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "binary");
  fs.writeFileSync(mp3File, mp3Bytes);

  const flacFile = path.join(directory, "loop.flac");
  fs.writeFileSync(flacFile, Buffer.from("fLaC\x00\x00\x00\x22", "binary"));

  const m4aFile = path.join(directory, "voice.m4a");
  fs.writeFileSync(m4aFile, Buffer.from("\x00\x00\x00\x18ftypM4A ", "binary"));

  const binFile = path.join(directory, "blob.dat");
  fs.writeFileSync(binFile, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01]));

  const server = await createHttpServer(
    "127.0.0.1",
    state,
    [],
    {} as SessionManager,
    settings,
    {
      auth: {
        enabled: true,
        token,
        loginEnabled: false,
        sessionSecret: "file-preview-test",
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const authHeader = { authorization: `Bearer ${token}` };

  try {
    // Unauthenticated requests are rejected.
    const unauthMeta = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(tsFile)}`);
    assert.equal(unauthMeta.status, 401);
    const unauthRaw = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(pngFile)}`);
    assert.equal(unauthRaw.status, 401);

    // Code/text file preview.
    const tsRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(tsFile)}`, {
      headers: authHeader,
    });
    assert.equal(tsRes.status, 200);
    assert.equal(tsRes.headers.get("cache-control"), "no-store");
    assert.equal(tsRes.headers.get("x-content-type-options"), "nosniff");
    const tsBody = await tsRes.json() as Record<string, unknown>;
    assert.equal(tsBody.kind, "text");
    assert.equal(tsBody.name, "sample.ts");
    assert.equal(tsBody.truncated, false);
    assert.equal(tsBody.lineCount, 4);
    assert.match(String(tsBody.content), /export const sum/);

    // Markdown preview.
    const mdRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(mdFile)}`, {
      headers: authHeader,
    });
    assert.equal(mdRes.status, 200);
    const mdBody = await mdRes.json() as Record<string, unknown>;
    assert.equal(mdBody.kind, "markdown");
    assert.equal(mdBody.name, "notes.md");

    // HTML preview.
    const htmlRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(htmlFile)}`, {
      headers: authHeader,
    });
    assert.equal(htmlRes.status, 200);
    const htmlBody = await htmlRes.json() as Record<string, unknown>;
    assert.equal(htmlBody.kind, "html");
    assert.equal(htmlBody.name, "report.html");
    assert.match(String(htmlBody.content), /<h1>Report<\/h1>/);

    // Image metadata + raw bytes.
    const pngMetaRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(pngFile)}`, {
      headers: authHeader,
    });
    assert.equal(pngMetaRes.status, 200);
    const pngMeta = await pngMetaRes.json() as Record<string, unknown>;
    assert.equal(pngMeta.kind, "image");
    assert.equal(pngMeta.mimeType, "image/png");

    const pngRawRes = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(pngFile)}`, {
      headers: authHeader,
    });
    assert.equal(pngRawRes.status, 200);
    assert.equal(pngRawRes.headers.get("content-type"), "image/png");
    assert.equal(pngRawRes.headers.get("x-content-type-options"), "nosniff");
    const rawBuf = Buffer.from(await pngRawRes.arrayBuffer());
    assert.deepEqual(rawBuf, pngBytes);

    // SVG raw endpoint sets sandbox CSP.
    const svgRawRes = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(svgFile)}`, {
      headers: authHeader,
    });
    assert.equal(svgRawRes.status, 200);
    assert.equal(svgRawRes.headers.get("content-type"), "image/svg+xml");
    assert.equal(svgRawRes.headers.get("content-security-policy"), "sandbox");

    // PDF metadata + inline raw endpoint.
    const pdfMetaRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(pdfFile)}`, {
      headers: authHeader,
    });
    assert.equal(pdfMetaRes.status, 200);
    assert.equal((await pdfMetaRes.json() as Record<string, unknown>).kind, "pdf");

    const pdfRawRes = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(pdfFile)}`, {
      headers: authHeader,
    });
    assert.equal(pdfRawRes.status, 200);
    assert.equal(pdfRawRes.headers.get("content-type"), "application/pdf");
    assert.match(pdfRawRes.headers.get("content-disposition") ?? "", /^inline;/);

    // Audio metadata + inline raw endpoint for common audio formats.
    for (const [audioPath, expectedMime, expectedBytes] of [
      [wavFile, "audio/wav", wavBytes],
      [oggFile, "audio/ogg", oggBytes],
      [mp3File, "audio/mpeg", mp3Bytes],
      [flacFile, "audio/flac", null],
      [m4aFile, "audio/mp4", null],
    ] as const) {
      const metaRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(audioPath)}`, {
        headers: authHeader,
      });
      assert.equal(metaRes.status, 200);
      const meta = await metaRes.json() as Record<string, unknown>;
      assert.equal(meta.kind, "audio");
      assert.equal(meta.mimeType, expectedMime);

      const rawRes = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(audioPath)}`, {
        headers: authHeader,
      });
      assert.equal(rawRes.status, 200);
      assert.equal(rawRes.headers.get("content-type"), expectedMime);
      assert.equal(rawRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(rawRes.headers.get("content-disposition") ?? "", /^inline;/);
      if (expectedBytes) {
        assert.deepEqual(Buffer.from(await rawRes.arrayBuffer()), expectedBytes);
      }
    }

    // Binary file sniff.
    const binRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(binFile)}`, {
      headers: authHeader,
    });
    assert.equal(binRes.status, 200);
    assert.equal((await binRes.json() as Record<string, unknown>).kind, "binary");

    // Unsupported raw media type returns 415.
    const tsRawRes = await fetch(`${baseUrl}/api/file-preview/raw?path=${encodeURIComponent(tsFile)}`, {
      headers: authHeader,
    });
    assert.equal(tsRawRes.status, 415);

    // Validation & error cases.
    const relRes = await fetch(`${baseUrl}/api/file-preview?path=relative/file.ts`, {
      headers: authHeader,
    });
    assert.equal(relRes.status, 400);

    const dirRes = await fetch(`${baseUrl}/api/file-preview?path=${encodeURIComponent(directory)}`, {
      headers: authHeader,
    });
    assert.equal(dirRes.status, 400);

    const missingRes = await fetch(
      `${baseUrl}/api/file-preview?path=${encodeURIComponent(path.join(directory, "missing.ts"))}`,
      { headers: authHeader },
    );
    assert.equal(missingRes.status, 404);
  } finally {
    server.close();
    await once(server, "close");
    state.flush();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
