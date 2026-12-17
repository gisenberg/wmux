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
    handler: async ({ response, url }) => {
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
      const headers: Record<string, string> = {
        "content-type": mimeType,
        "content-length": String(size),
        "content-disposition": `inline; filename="${safeInlineFilename(file.name)}"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      if (mimeType === "image/svg+xml") {
        headers["content-security-policy"] = "sandbox";
      }
      response.writeHead(200, headers);
      if (size === 0) {
        await handle.close();
        response.end();
        return;
      }
      try {
        await pipeline(handle.createReadStream({ start: 0, end: size - 1, autoClose: true }), response);
      } catch {
        response.destroy();
      }
    },
  },
];
