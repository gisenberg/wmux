import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { WebSocket } from "ws";
import {
  ClipboardHandoffController,
  type ClipboardHandoffState,
} from "../src/client/src/clipboard.ts";
import { hostShellPath } from "../src/server/host-shell.js";
import { createHttpServer } from "../src/server/http.js";
import type { SessionManager } from "../src/server/session-manager.js";
import { SettingsStore } from "../src/server/settings.js";
import { StateStore } from "../src/server/state.js";
import type { MachineConfig, TerminalClipboard } from "../src/server/types.js";
import { privateTempDirectory } from "./private-fixture.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wmuxCopyScript = hostShellPath(path.join(repoRoot, "scripts", "wmux-copy"));

const makeClipboard = (id: string, text: string): TerminalClipboard => ({
  id,
  workspaceId: "ws_1",
  tabId: "tab_1",
  paneId: "pane_1",
  text,
  createdAt: "2026-12-02T00:00:00.000Z",
});

const listen = async (server: http.Server): Promise<number> => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
};

const close = async (server: http.Server): Promise<void> => {
  server.close();
  await once(server, "close");
};

const nextSocketMessage = <T>(ws: WebSocket, predicate: (message: unknown) => boolean): Promise<T> =>
  new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("timed out waiting for WebSocket message"));
    }, 2_000);
    const onMessage = (raw: WebSocket.RawData) => {
      const message: unknown = JSON.parse(raw.toString());
      if (!predicate(message)) return;
      cleanup();
      resolve(message as T);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off("message", onMessage);
      ws.off("error", onError);
    };
    ws.on("message", onMessage);
    ws.on("error", onError);
  });

test("ClipboardHandoffController writes immediately when permitted and retains blocked buffers for explicit copy", async () => {
  let immediateAllowed = true;
  let shouldReject = false;
  let now = 1_000;
  let nextTimer = 0;
  const timers = new Map<number, () => void>();
  const writes: string[] = [];
  const states: ClipboardHandoffState[] = [];
  const copied: string[] = [];
  const blocked: string[] = [];
  const copyErrors: string[] = [];
  let expiredCount = 0;

  const controller = new ClipboardHandoffController({
    ttlMs: 30_000,
    canAttemptImmediateWrite: () => immediateAllowed,
    writeClipboard: async (text) => {
      if (shouldReject) throw new Error("NotAllowedError: Document is not focused");
      writes.push(text);
    },
    onChange: (state) => states.push(state),
    onCopied: (item) => copied.push(item.text),
    onBlocked: (item) => blocked.push(item.text),
    onCopyError: (item) => copyErrors.push(item.text),
    onExpired: () => {
      expiredCount += 1;
    },
    now: () => now,
    setTimer: (callback) => {
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimer: (timer) => {
      timers.delete(timer);
    },
  });

  // 1. Immediate focused write succeeds.
  controller.receive(makeClipboard("clip_1", "hello"));
  await Promise.resolve();
  assert.deepEqual(writes, ["hello"]);
  assert.deepEqual(copied, ["hello"]);
  assert.equal(controller.snapshot().status, "copied");

  // 2. Unfocused/hidden document retains buffer without attempting write.
  immediateAllowed = false;
  controller.receive(makeClipboard("clip_2", "from-agent"));
  assert.deepEqual(writes, ["hello"]);
  assert.deepEqual(blocked, ["from-agent"]);
  assert.equal(controller.snapshot().status, "blocked");
  assert.equal(controller.snapshot().item?.text, "from-agent");

  // Explicit click copies retained buffer.
  assert.equal(await controller.copyCurrent(), true);
  assert.deepEqual(writes, ["hello", "from-agent"]);
  assert.deepEqual(copied, ["hello", "from-agent"]);
  assert.equal(controller.snapshot().status, "copied");

  // 3. Browser gesture rejection (Safari/Firefox) retains buffer and allows retry.
  immediateAllowed = true;
  shouldReject = true;
  controller.receive(makeClipboard("clip_3", "gesture-needed"));
  await Promise.resolve();
  assert.equal(controller.snapshot().status, "blocked");
  assert.deepEqual(blocked, ["from-agent", "gesture-needed"]);

  // Explicit retry failing keeps blocked status and surfaces error.
  assert.equal(await controller.copyCurrent(), false);
  assert.equal(controller.snapshot().status, "blocked");
  assert.deepEqual(copyErrors, ["gesture-needed"]);

  // Explicit retry succeeding updates status to copied.
  shouldReject = false;
  assert.equal(await controller.copyCurrent(), true);
  assert.equal(controller.snapshot().status, "copied");
  assert.deepEqual(writes, ["hello", "from-agent", "gesture-needed"]);

  // 4. TTL expiry clears buffered text from memory.
  now += 31_000;
  for (const callback of [...timers.values()]) callback();
  assert.equal(expiredCount, 1);
  assert.deepEqual(controller.snapshot(), { item: null, status: "idle" });
  assert.ok(states.length > 0);
  controller.dispose();
});

test("ClipboardHandoffController ignores stale async write results after a newer clipboard push", async () => {
  const pendingWrites: Array<{ text: string; resolve: () => void; reject: (error: Error) => void }> = [];
  const copied: string[] = [];
  const blocked: string[] = [];

  const controller = new ClipboardHandoffController({
    ttlMs: 30_000,
    canAttemptImmediateWrite: () => true,
    writeClipboard: (text) =>
      new Promise<void>((resolve, reject) => {
        pendingWrites.push({ text, resolve, reject });
      }),
    onCopied: (item) => copied.push(item.text),
    onBlocked: (item) => blocked.push(item.text),
    setTimer: () => 1,
    clearTimer: () => undefined,
  });

  controller.receive(makeClipboard("clip_old", "first"));
  controller.receive(makeClipboard("clip_new", "second"));

  pendingWrites[0].reject(new Error("stale failure"));
  pendingWrites[1].resolve();
  await Promise.resolve();

  assert.deepEqual(blocked, []);
  assert.deepEqual(copied, ["second"]);
  assert.equal(controller.snapshot().item?.text, "second");
  assert.equal(controller.snapshot().status, "copied");
  controller.dispose();
});

test("POST /api/clipboard reports connected client count, broadcasts over /ws/events, and wmux-copy warns when no browser is attached", async () => {
  const dir = privateTempDirectory(path.join(os.tmpdir(), "wmux-clipboard-http-"));
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  const state = new StateStore(machines, path.join(dir, "state.json"));
  const workspace = state.snapshot().workspaces[0];
  const tab = workspace.tabs[0];
  const pane = tab.panes[0];
  const settings = new SettingsStore(path.join(dir, "settings.json"));
  const previousCodexCatalogConfig = process.env.WMUX_CODEX_CATALOG_CONFIG;
  delete process.env.WMUX_CODEX_CATALOG_CONFIG;
  let server: http.Server | undefined;
  let ws: WebSocket | undefined;
  try {
    server = await createHttpServer("127.0.0.1", state, machines, {} as SessionManager, settings, {
      auth: { enabled: false, token: "", loginEnabled: false, sessionSecret: "test" },
    });
    const port = await listen(server);
    const baseUrl = `http://127.0.0.1:${port}`;
    const inputFile = path.join(dir, "clip.txt");
    fs.writeFileSync(hostShellPath(inputFile), "wmux clipboard handoff ✓");

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: dir,
      WMUX_URL: baseUrl,
      WMUX_PANE_ID: pane.id,
      WMUX_WORKSPACE_ID: workspace.id,
      WMUX_TAB_ID: tab.id,
    };
    delete env.WMUX_HELPER_TOKEN;
    delete env.WMUX_HELPER_TOKEN_PATH;
    delete env.WMUX_TOKEN;
    delete env.WMUX_TOKEN_PATH;

    // Without a browser client connected, wmux-copy warns on stderr.
    const disconnectedRun = await execFileAsync("python3", [wmuxCopyScript, hostShellPath(inputFile)], {
      cwd: repoRoot,
      env,
    });
    assert.match(disconnectedRun.stderr, /no connected wmux browser client/i);

    // Connect a browser event stream client.
    ws = new WebSocket(`ws://127.0.0.1:${port}/ws/events`);
    await nextSocketMessage(ws, (message) => (message as { type?: string }).type === "ready");

    const clipboardEvent = nextSocketMessage<{ type: "clipboard"; clipboard: TerminalClipboard }>(
      ws,
      (message) => (message as { type?: string }).type === "clipboard",
    );

    const connectedRun = await execFileAsync("python3", [wmuxCopyScript, hostShellPath(inputFile)], {
      cwd: repoRoot,
      env,
    });
    assert.equal(connectedRun.stderr, "");

    const delivered = await clipboardEvent;
    assert.equal(delivered.clipboard.text, "wmux clipboard handoff ✓");
    assert.equal(delivered.clipboard.paneId, pane.id);
    assert.equal(delivered.clipboard.workspaceId, workspace.id);
    assert.equal(delivered.clipboard.tabId, tab.id);

    // Direct API response includes deliveredClients count.
    const apiResponse = await fetch(`${baseUrl}/api/clipboard`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paneId: pane.id, text: "direct-api-copy" }),
    });
    assert.equal(apiResponse.status, 201);
    const body = (await apiResponse.json()) as { clipboard: TerminalClipboard; deliveredClients: number };
    assert.equal(body.clipboard.text, "direct-api-copy");
    assert.equal(body.deliveredClients, 1);
  } finally {
    ws?.close();
    if (server) await close(server);
    if (previousCodexCatalogConfig === undefined) delete process.env.WMUX_CODEX_CATALOG_CONFIG;
    else process.env.WMUX_CODEX_CATALOG_CONFIG = previousCodexCatalogConfig;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
