import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  HttpError,
  type ApiRoute,
  routePolicy,
} from "./route.js";

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_PDF_PREVIEW_BYTES = 50 * 1024 * 1024;
const MAX_AUDIO_PREVIEW_BYTES = 100 * 1024 * 1024;
const MAX_VIDEO_PREVIEW_BYTES = 500 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".wav": "audio/wav",
  ".wave": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".weba": "audio/webm",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
};

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpeg": "video/mpeg",
  ".mpg": "video/mpeg",
  ".3gp": "video/3gpp",
};

export type ParsedByteRange =
  | { kind: "none" }
  | { kind: "range"; start: number; end: number }
  | { kind: "unsatisfiable" };

/**
 * Parse a single RFC 9110 `bytes=` HTTP Range header against a known file size.
 * Multiple ranges fall back to a full 200 response (`kind: "none"`).
 */
export const parseByteRange = (
  rangeHeader: string | string[] | undefined,
  size: number,
): ParsedByteRange => {
  const raw = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader;
  if (!raw || !raw.trim()) return { kind: "none" };
  const trimmed = raw.trim();
  const match = /^bytes=(.+)$/i.exec(trimmed);
  if (!match) return { kind: "none" };
  const spec = match[1].trim();
  // Multi-range requests fall back to full 200 response.
  if (spec.includes(",")) return { kind: "none" };
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (!parts) return { kind: "none" };
  const [, startRaw, endRaw] = parts;
  if (!startRaw && !endRaw) return { kind: "none" };
  if (size <= 0) return { kind: "unsatisfiable" };

  if (!startRaw) {
    // Suffix byte-range: bytes=-N (last N bytes)
    const suffixLength = Number.parseInt(endRaw, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, size - suffixLength);
    return { kind: "range", start, end: size - 1 };
  }

  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 0 || start >= size) {
    return { kind: "unsatisfiable" };
  }
  if (!endRaw) {
    return { kind: "range", start, end: size - 1 };
  }
  const end = Math.min(size - 1, Number.parseInt(endRaw, 10));
  if (!Number.isFinite(end) || end < start) {
    return { kind: "unsatisfiable" };
  }
  return { kind: "range", start, end };
};

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const HTML_EXTS = new Set([".html", ".htm"]);

const safeInlineFilename = (name: string): string =>
  name.replace(/[^\w .()[\]-]+/g, "_").slice(0, 120) || "file";

const resolveRegularFile = async (rawPath: string | null): Promise<{
  requestedPath: string;
  realPath: string;
  stat: fs.Stats;
  name: string;
  ext: string;
}> => {
  let trimmed = (rawPath ?? "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new HttpError(400, "invalid_file_path");
  }
  if (trimmed.startsWith("~/")) {
    trimmed = path.join(os.homedir(), trimmed.slice(2));
  }
  if (!path.isAbsolute(trimmed)) {
    throw new HttpError(400, "file_path_must_be_absolute");
  }
  let realPath: string;
  let stat: fs.Stats;
  try {
    realPath = await fs.promises.realpath(trimmed);
    stat = await fs.promises.stat(realPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new HttpError(404, "file_not_found");
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new HttpError(403, "file_unreadable");
    }
    throw new HttpError(400, "file_stat_failed");
  }
  if (!stat.isFile()) {
    throw new HttpError(400, "not_a_regular_file");
  }
  const name = path.basename(realPath);
  const ext = path.extname(name).toLowerCase();
  return { requestedPath: trimmed, realPath, stat, name, ext };
};

const readBoundedBytes = async (
  filePath: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; truncated: boolean }> => {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(Math.min(maxBytes + 1, 64 * 1024));
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const toRead = Math.min(chunk.length, maxBytes + 1 - total);
      const { bytesRead } = await handle.read(chunk, 0, toRead, total);
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
      total += bytesRead;
    }
    const truncated = total > maxBytes;
    const combined = Buffer.concat(chunks, Math.min(total, maxBytes));
    return { buffer: combined, truncated };
  } finally {
    await handle.close();
  }
};

const looksBinary = (buffer: Buffer): boolean => {
  const limit = Math.min(buffer.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
};

export const filePreviewRoutes: readonly ApiRoute[] = [
  {
    id: "file-preview",
    method: "GET",
    pattern: "/api/file-preview",
    policy: routePolicy("file-preview", "GET", "/api/file-preview"),
    handler: async ({ sendJson, url }) => {
      const file = await resolveRegularFile(url.searchParams.get("path"));
      const imageMime = IMAGE_MIME_BY_EXT[file.ext];
      if (imageMime) {
        if (file.stat.size > MAX_IMAGE_PREVIEW_BYTES) {
          throw new HttpError(413, "file_too_large");
        }
        sendJson(
          200,
          {
            kind: "image",
            path: file.requestedPath,
            realPath: file.realPath,
            name: file.name,
            ext: file.ext,
            bytes: file.stat.size,
            mimeType: imageMime,
          },
          { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        );
        return;
      }
      if (file.ext === ".pdf") {
        if (file.stat.size > MAX_PDF_PREVIEW_BYTES) {
          throw new HttpError(413, "file_too_large");
        }
        sendJson(
          200,
          {
            kind: "pdf",
            path: file.requestedPath,
            realPath: file.realPath,
            name: file.name,
            ext: file.ext,
            bytes: file.stat.size,
            mimeType: "application/pdf",
          },
          { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        );
        return;
      }
      const audioMime = AUDIO_MIME_BY_EXT[file.ext];
      if (audioMime) {
        if (file.stat.size > MAX_AUDIO_PREVIEW_BYTES) {
          throw new HttpError(413, "file_too_large");
        }
        sendJson(
          200,
          {
            kind: "audio",
            path: file.requestedPath,
            realPath: file.realPath,
            name: file.name,
            ext: file.ext,
            bytes: file.stat.size,
            mimeType: audioMime,
          },
          { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        );
        return;
      }
      const videoMime = VIDEO_MIME_BY_EXT[file.ext];
      if (videoMime) {
        if (file.stat.size > MAX_VIDEO_PREVIEW_BYTES) {
          throw new HttpError(413, "file_too_large");
        }
        sendJson(
          200,
          {
            kind: "video",
            path: file.requestedPath,
            realPath: file.realPath,
            name: file.name,
            ext: file.ext,
            bytes: file.stat.size,
            mimeType: videoMime,
          },
          { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        );
        return;
      }

      const { buffer, truncated } = await readBoundedBytes(file.realPath, MAX_TEXT_PREVIEW_BYTES);
      if (looksBinary(buffer)) {
        sendJson(
          200,
          {
            kind: "binary",
            path: file.requestedPath,
            realPath: file.realPath,
            name: file.name,
            ext: file.ext,
            bytes: file.stat.size,
            mimeType: "application/octet-stream",
          },
          { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        );
        return;
      }

      const content = buffer.toString("utf8");
      const lineCount = content.length === 0 ? 0 : content.split("\n").length;
      const kind = MARKDOWN_EXTS.has(file.ext)
        ? "markdown"
        : HTML_EXTS.has(file.ext)
          ? "html"
          : "text";
      sendJson(
        200,
        {
          kind,
          path: file.requestedPath,
          realPath: file.realPath,
          name: file.name,
          ext: file.ext,
          bytes: file.stat.size,
          truncated,
          lineCount,
          content,
        },
        { "cache-control": "no-store", "x-content-type-options": "nosniff" },
      );
    },
  },
  {
    id: "file-preview-raw",
    method: "GET",
    pattern: "/api/file-preview/raw",
    policy: routePolicy("file-preview-raw", "GET", "/api/file-preview/raw"),
    handler: async ({ request, response, url }) => {
      const file = await resolveRegularFile(url.searchParams.get("path"));
      const imageMime = IMAGE_MIME_BY_EXT[file.ext];
      let mimeType: string | undefined = imageMime;
      let maxBytes = MAX_IMAGE_PREVIEW_BYTES;
      if (!mimeType && file.ext === ".pdf") {
        mimeType = "application/pdf";
        maxBytes = MAX_PDF_PREVIEW_BYTES;
      }
      if (!mimeType) {
        const audioMime = AUDIO_MIME_BY_EXT[file.ext];
        if (audioMime) {
          mimeType = audioMime;
          maxBytes = MAX_AUDIO_PREVIEW_BYTES;
        }
      }
      if (!mimeType) {
        const videoMime = VIDEO_MIME_BY_EXT[file.ext];
        if (videoMime) {
          mimeType = videoMime;
          maxBytes = MAX_VIDEO_PREVIEW_BYTES;
        }
      }
      if (!mimeType) {
        throw new HttpError(415, "unsupported_preview_media_type");
      }
      if (file.stat.size > maxBytes) {
        throw new HttpError(413, "file_too_large");
      }
      // Stream from an open handle so the advertised length always matches
      // the bytes of the file that was size-checked, even if it is replaced.
      const handle = await fs.promises.open(file.realPath, "r");
      let size: number;
      try {
        size = (await handle.stat()).size;
      } catch (error) {
        await handle.close();
        throw error;
      }
      if (size > maxBytes) {
        await handle.close();
        throw new HttpError(413, "file_too_large");
      }
      const parsedRange = parseByteRange(request.headers.range, size);
      if (parsedRange.kind === "unsatisfiable") {
        await handle.close();
        response.writeHead(416, {
          "content-range": `bytes */${size}`,
          "accept-ranges": "bytes",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end();
        return;
      }
      const isPartial = parsedRange.kind === "range";
      const start = isPartial ? parsedRange.start : 0;
      const end = isPartial ? parsedRange.end : size - 1;
      const contentLength = size === 0 ? 0 : end - start + 1;
      const headers: Record<string, string> = {
        "content-type": mimeType,
        "content-length": String(contentLength),
        "accept-ranges": "bytes",
        "content-disposition": `inline; filename="${safeInlineFilename(file.name)}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      if (isPartial) {
        headers["content-range"] = `bytes ${start}-${end}/${size}`;
      }
      if (mimeType === "image/svg+xml") {
        headers["content-security-policy"] = "sandbox";
      }
      response.writeHead(isPartial ? 206 : 200, headers);
      if (contentLength === 0) {
        await handle.close();
        response.end();
        return;
      }
      try {
        await pipeline(handle.createReadStream({ start, end, autoClose: true }), response);
      } catch {
        response.destroy();
      }
    },
  },
];
