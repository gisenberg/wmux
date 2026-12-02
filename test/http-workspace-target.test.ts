import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { privateTempDirectory } from "./private-fixture.js";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHttpServer } from "../src/server/http.js";
import type { SessionManager } from "../src/server/session-manager.js";
import { SettingsStore } from "../src/server/settings.js";
import { StateStore } from "../src/server/state.js";
import type { MachineConfig, MachineSource } from "../src/server/types.js";

const withServer = async (
  initialMachines: MachineConfig[],
  run: (baseUrl: string) => Promise<void>,
  machineSource: MachineSource = initialMachines,
): Promise<void> => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-http-target-"));
  const state = new StateStore(initialMachines, path.join(directory, "state.json"));
  const settings = new SettingsStore(path.join(directory, "settings.json"));
  const server = await createHttpServer(
    "127.0.0.1",
    state,
    machineSource,
    {} as SessionManager,
    settings,
    { auth: { enabled: false, token: "", loginEnabled: false, sessionSecret: "test" } },
  );

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
    state.flush();
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const postWorkspace = (baseUrl: string, body: object = {}): Promise<Response> =>
  fetch(`${baseUrl}/api/workspaces`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("workspace creation defaults to the first configured remote machine", async () => {
  const machines: MachineConfig[] = [
    { id: "remote", name: "Remote", kind: "ssh", host: "remote.ts.net", user: "user" },
  ];
  await withServer(machines, async (baseUrl) => {
    const response = await postWorkspace(baseUrl);
    const payload = (await response.json()) as { workspace: { machineId: string } };

    assert.equal(response.status, 201);
    assert.equal(payload.workspace.machineId, "remote");
  });
});

test("workspace creation rejects an explicit unknown machine", async () => {
  const machines: MachineConfig[] = [
    { id: "remote", name: "Remote", kind: "ssh", host: "remote.ts.net", user: "user" },
  ];
  await withServer(machines, async (baseUrl) => {
    const response = await postWorkspace(baseUrl, { machineId: "missing" });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "unknown_machine" });
  });
});

test("workspace and tab title resets are independent, strict, and idempotent", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const created = await postWorkspace(baseUrl, { machineId: "local" });
    const payload = await created.json() as {
      workspace: { id: string; activeTabId: string };
      state: { revision: number };
    };
    const workspaceUrl = `${baseUrl}/api/workspaces/${payload.workspace.id}/title`;
    const tabUrl = `${baseUrl}/api/workspaces/${payload.workspace.id}/tabs/${payload.workspace.activeTabId}/title`;
    const post = (url: string, body: unknown) => fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    assert.equal((await post(workspaceUrl, { title: "Pinned workspace" })).status, 200);
    assert.equal((await post(tabUrl, { title: "Pinned tab" })).status, 200);
    const workspaceReset = await post(workspaceUrl, { clear: true });
    const workspaceState = await workspaceReset.json() as {
      workspace: { nameSource: string; tabs: Array<{ title: string; titleSource: string }> };
      state: { revision: number };
    };
    assert.equal(workspaceReset.status, 200);
    assert.equal(workspaceState.workspace.nameSource, "default");
    assert.deepEqual(workspaceState.workspace.tabs[0] && {
      title: workspaceState.workspace.tabs[0].title,
      titleSource: workspaceState.workspace.tabs[0].titleSource,
    }, { title: "Pinned tab", titleSource: "user" });

    const tabReset = await post(tabUrl, { clear: true });
    const tabState = await tabReset.json() as { tab: { title: string; titleSource: string }; state: { revision: number } };
    assert.equal(tabReset.status, 200);
    assert.equal(tabState.tab.title, "Shell");
    assert.equal(tabState.tab.titleSource, "default");
    const repeat = await post(tabUrl, { clear: true });
    const repeatState = await repeat.json() as { state: { revision: number } };
    assert.equal(repeat.status, 200);
    assert.equal(repeatState.state.revision, tabState.state.revision);

    assert.equal((await post(workspaceUrl, { clear: true, title: "ambiguous" })).status, 400);
    assert.equal((await post(tabUrl, { clear: false, title: "invalid" })).status, 400);
    assert.equal((await post(tabUrl, { title: "\u0000invalid" })).status, 400);
    assert.equal((await post(workspaceUrl, { title: "🧪".repeat(512) })).status, 200);
    assert.equal((await post(workspaceUrl, { title: "x".repeat(4097) })).status, 400);
  });
});

test("authenticated title mutations report deleted workspace and tab targets as not found", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-title-target-auth-"));
  const state = new StateStore(machines, path.join(directory, "state.json"));
  const settings = new SettingsStore(path.join(directory, "settings.json"));
  const token = "T".repeat(43);
  const server = await createHttpServer(
    "127.0.0.1",
    state,
    machines,
    {} as SessionManager,
    settings,
    { auth: { enabled: true, token, loginEnabled: false, sessionSecret: "test" } },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const post = (url: string, body: object) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

  try {
    const created = await post(`${baseUrl}/api/workspaces`, { machineId: "local" });
    assert.equal(created.status, 201);
    const workspace = (await created.json() as { workspace: { id: string; activeTabId: string } }).workspace;
    const workspaceUrl = `${baseUrl}/api/workspaces/${workspace.id}/title`;
    const tabUrl = `${baseUrl}/api/workspaces/${workspace.id}/tabs/${workspace.activeTabId}/title`;

    assert.equal((await post(workspaceUrl, { title: "Before deletion" })).status, 200);
    assert.equal((await post(tabUrl, { title: "Before deletion" })).status, 200);
    state.removeWorkspace(workspace.id);

    for (const [url, body, error] of [
      [workspaceUrl, { title: "Late rename" }, "workspace_not_found"],
      [workspaceUrl, { clear: true }, "workspace_not_found"],
      [tabUrl, { title: "Late tab rename" }, "workspace_not_found"],
      [tabUrl, { clear: true }, "workspace_not_found"],
    ] as const) {
      const response = await post(url, body);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error });
    }

    const replacement = state.createWorkspace("local");
    const missingTabUrl = `${baseUrl}/api/workspaces/${replacement.id}/tabs/tab_missing/title`;
    for (const body of [{ title: "Late tab rename" }, { clear: true }]) {
      const response = await post(missingTabUrl, body);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: "tab_not_found" });
    }
  } finally {
    server.close();
    await once(server, "close");
    state.flush();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("workspace creation accepts idempotent validated client ids", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const clientIds = {
      workspaceId: `ws_${"a".repeat(32)}`,
      tabId: `tab_${"b".repeat(32)}`,
      paneId: `pane_${"c".repeat(32)}`,
    };
    const first = await postWorkspace(baseUrl, { machineId: "local", clientIds });
    const firstPayload = await first.json() as { workspace: { id: string }; state: { revision: number } };
    const second = await postWorkspace(baseUrl, { machineId: "local", clientIds });
    const secondPayload = await second.json() as { workspace: { id: string }; state: { revision: number } };

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(firstPayload.workspace.id, clientIds.workspaceId);
    assert.equal(secondPayload.workspace.id, clientIds.workspaceId);
    assert.equal(secondPayload.state.revision, firstPayload.state.revision);
  });
});

test("workspace creation rejects malformed or conflicting client ids", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const malformed = await postWorkspace(baseUrl, {
      machineId: "local",
      clientIds: { workspaceId: "ws_short", tabId: "tab_short", paneId: "pane_short" },
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "invalid_client_ids" });

    const clientIds = {
      workspaceId: `ws_${"a".repeat(32)}`,
      tabId: `tab_${"b".repeat(32)}`,
      paneId: `pane_${"c".repeat(32)}`,
    };
    assert.equal((await postWorkspace(baseUrl, { machineId: "local", clientIds })).status, 201);
    const conflict = await postWorkspace(baseUrl, {
      machineId: "local",
      clientIds: { ...clientIds, tabId: `tab_${"d".repeat(32)}` },
    });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "client_id_conflict" });
  });
});

test("split creation rejects a pane outside the target tab without mutating state", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const first = await postWorkspace(baseUrl, { machineId: "local" });
    const firstPayload = await first.json() as {
      workspace: { activeTabId: string; tabs: Array<{ panes: Array<{ id: string }> }> };
    };
    const second = await postWorkspace(baseUrl, { machineId: "local" });
    const secondPayload = await second.json() as {
      workspace: { tabs: Array<{ panes: Array<{ id: string }> }> };
      state: { revision: number };
    };

    const response = await fetch(`${baseUrl}/api/tabs/${firstPayload.workspace.activeTabId}/split`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        paneId: secondPayload.workspace.tabs[0].panes[0].id,
        direction: "vertical",
      }),
    });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "pane_not_found" });

    const current = await fetch(`${baseUrl}/api/bootstrap`);
    const currentPayload = await current.json() as { revision: number };
    assert.equal(currentPayload.revision, secondPayload.state.revision);
  });
});

test("pane-scoped auto titles validate the exact workspace, tab, and pane tuple", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const first = await postWorkspace(baseUrl, { machineId: "local" });
    const firstPayload = await first.json() as {
      workspace: { id: string; tabs: Array<{ id: string; panes: Array<{ id: string }> }> };
    };
    const second = await postWorkspace(baseUrl, { machineId: "local" });
    const secondPayload = await second.json() as {
      workspace: { id: string; tabs: Array<{ id: string; panes: Array<{ id: string }> }> };
    };
    const firstTarget = firstPayload.workspace.tabs[0];
    const secondTarget = secondPayload.workspace.tabs[0];
    const postTitle = (body: object) => fetch(
      `${baseUrl}/api/workspaces/${firstPayload.workspace.id}/auto-title`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    const valid = await postTitle({
      title: "Exact target",
      tabId: firstTarget.id,
      paneId: firstTarget.panes[0].id,
      tabOnlyIfMultiple: false,
    });
    assert.equal(valid.status, 200);

    const missingTab = await postTitle({ title: "Missing tab", paneId: firstTarget.panes[0].id });
    assert.equal(missingTab.status, 400);
    assert.deepEqual(await missingTab.json(), { error: "auto_title_pane_requires_tab" });

    const missingPane = await postTitle({ title: "Missing pane", tabId: firstTarget.id, paneId: "pane_missing" });
    assert.equal(missingPane.status, 404);
    assert.deepEqual(await missingPane.json(), { error: "pane_not_found" });

    const mismatch = await postTitle({
      title: "Cross workspace",
      tabId: secondTarget.id,
      paneId: secondTarget.panes[0].id,
    });
    assert.equal(mismatch.status, 400);
    assert.deepEqual(await mismatch.json(), { error: "auto_title_target_mismatch" });
  });
});

test("auto-title route validates exact pane ownership and rejects ambiguous legacy sources", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const created = await postWorkspace(baseUrl, { machineId: "local" });
    const initial = await created.json() as {
      workspace: { id: string; activeTabId: string; tabs: Array<{ panes: Array<{ id: string }> }> };
    };
    const workspaceId = initial.workspace.id;
    const tabId = initial.workspace.activeTabId;
    const primaryPaneId = initial.workspace.tabs[0].panes[0].id;
    const postAutoTitle = (body: object) => fetch(
      `${baseUrl}/api/workspaces/${workspaceId}/auto-title`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    const legacy = await postAutoTitle({
      title: "Sole pane legacy",
      tabId,
      tabOnlyIfMultiple: false,
    });
    assert.equal(legacy.status, 200);

    const split = await fetch(`${baseUrl}/api/tabs/${tabId}/split`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paneId: primaryPaneId, direction: "vertical" }),
    });
    const splitPayload = await split.json() as {
      tab: { panes: Array<{ id: string }> };
    };
    const secondaryPaneId = splitPayload.tab.panes.find(
      (pane) => pane.id !== primaryPaneId,
    )?.id;
    assert.ok(secondaryPaneId);

    const ambiguous = await postAutoTitle({
      title: "Ambiguous legacy",
      tabId,
      tabOnlyIfMultiple: false,
    });
    assert.equal(ambiguous.status, 400);
    assert.deepEqual(await ambiguous.json(), { error: "ambiguous_auto_title_source" });

    const secondary = await postAutoTitle({
      title: "Secondary pane",
      tabId,
      paneId: secondaryPaneId,
      tabOnlyIfMultiple: false,
    });
    const secondaryPayload = await secondary.json() as {
      workspace: { name: string };
      tab: { title: string };
      workspaceApplied: boolean;
      tabApplied: boolean;
    };
    assert.equal(secondary.status, 200);
    assert.equal(secondaryPayload.workspaceApplied, false);
    assert.equal(secondaryPayload.tabApplied, false);
    assert.equal(secondaryPayload.workspace.name, "Sole pane legacy");
    assert.equal(secondaryPayload.tab.title, "Sole pane legacy");

    const exact = await postAutoTitle({
      title: "Primary pane",
      tabId,
      paneId: primaryPaneId,
      tabOnlyIfMultiple: false,
    });
    const exactPayload = await exact.json() as {
      workspace: { name: string };
      tab: { title: string };
    };
    assert.equal(exact.status, 200);
    assert.equal(exactPayload.workspace.name, "Primary pane");
    assert.equal(exactPayload.tab.title, "Primary pane");

    const other = await postWorkspace(baseUrl, { machineId: "local" });
    const otherPayload = await other.json() as {
      workspace: { tabs: Array<{ panes: Array<{ id: string }> }> };
    };
    const mismatch = await postAutoTitle({
      title: "Wrong tuple",
      tabId,
      paneId: otherPayload.workspace.tabs[0].panes[0].id,
      tabOnlyIfMultiple: false,
    });
    assert.equal(mismatch.status, 400);
    assert.deepEqual(await mismatch.json(), { error: "auto_title_target_mismatch" });
  });
});

test("auto-title route supports exact native-name mirroring with validation and manual pin preservation", async () => {
  const machines: MachineConfig[] = [{ id: "local", name: "Local", kind: "local" }];
  await withServer(machines, async (baseUrl) => {
    const created = await postWorkspace(baseUrl, { machineId: "local" });
    const initial = await created.json() as {
      workspace: { id: string; activeTabId: string; tabs: Array<{ panes: Array<{ id: string }> }> };
    };
    const workspaceId = initial.workspace.id;
    const tabId = initial.workspace.activeTabId;
    const paneId = initial.workspace.tabs[0].panes[0].id;
    const postAutoTitle = (body: object) => fetch(
      `${baseUrl}/api/workspaces/${workspaceId}/auto-title`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    const exactTitle = "Refactor Auth & Billing Pipeline — Investigate Timeout (v2.1)?";
    const applied = await postAutoTitle({
      title: exactTitle,
      tabId,
      paneId,
      tabOnlyIfMultiple: false,
      exact: true,
    });
    assert.equal(applied.status, 200);
    const appliedPayload = await applied.json() as {
      workspace: { name: string; nameSource: string };
      tab: { title: string; titleSource: string };
      workspaceApplied: boolean;
      tabApplied: boolean;
    };
    assert.equal(appliedPayload.workspace.name, exactTitle);
    assert.equal(appliedPayload.workspace.nameSource, "auto");
    assert.equal(appliedPayload.tab.title, exactTitle);
    assert.equal(appliedPayload.tab.titleSource, "auto");
    assert.equal(appliedPayload.workspaceApplied, true);
    assert.equal(appliedPayload.tabApplied, true);

    const badExact = await postAutoTitle({ title: exactTitle, tabId, paneId, exact: "yes" });
    assert.equal(badExact.status, 400);
    assert.deepEqual(await badExact.json(), { error: "invalid_auto_title_exact" });

    const controlChar = await postAutoTitle({ title: "Bad\ntitle", tabId, paneId, exact: true });
    assert.equal(controlChar.status, 400);
    assert.deepEqual(await controlChar.json(), { error: "invalid_title" });

    // Manual workspace pin survives exact auto-title updates; tab still updates independently.
    const pin = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/title`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Pinned sidebar" }),
    });
    assert.equal(pin.status, 200);

    const renamedTitle = "Renamed Native Title.";
    const whilePinned = await postAutoTitle({
      title: renamedTitle,
      tabId,
      paneId,
      tabOnlyIfMultiple: false,
      exact: true,
    });
    assert.equal(whilePinned.status, 200);
    const pinnedPayload = await whilePinned.json() as {
      workspace: { name: string; nameSource: string };
      tab: { title: string; titleSource: string };
      workspaceApplied: boolean;
      tabApplied: boolean;
    };
    assert.equal(pinnedPayload.workspace.name, "Pinned sidebar");
    assert.equal(pinnedPayload.workspace.nameSource, "user");
    assert.equal(pinnedPayload.workspaceApplied, false);
    assert.equal(pinnedPayload.tab.title, renamedTitle);
    assert.equal(pinnedPayload.tabApplied, true);

    // Unpinning converges on the next auto-title sample.
    const unpin = await fetch(`${baseUrl}/api/workspaces/${workspaceId}/title`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    assert.equal(unpin.status, 200);

    const afterUnpin = await postAutoTitle({
      title: renamedTitle,
      tabId,
      paneId,
      tabOnlyIfMultiple: false,
      exact: true,
    });
    assert.equal(afterUnpin.status, 200);
    const unpinnedPayload = await afterUnpin.json() as {
      workspace: { name: string; nameSource: string };
      workspaceApplied: boolean;
    };
    assert.equal(unpinnedPayload.workspace.name, renamedTitle);
    assert.equal(unpinnedPayload.workspace.nameSource, "auto");
    assert.equal(unpinnedPayload.workspaceApplied, true);
  });
});

test("workspace creation reports when no machine target exists", async () => {
  await withServer([], async (baseUrl) => {
    const response = await postWorkspace(baseUrl);
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "no_machine_available" });
  });
});

test("workspace target validation follows a live dynamic machine source", async () => {
  let liveMachines: MachineConfig[] = [
    {
      id: "dynamic",
      name: "Dynamic",
      kind: "ssh",
      host: "100.70.0.8",
      source: "registered",
      online: false,
    },
  ];
  await withServer([], async (baseUrl) => {
    const offline = await postWorkspace(baseUrl);
    assert.equal(offline.status, 409);
    assert.deepEqual(await offline.json(), { error: "no_machine_available" });

    liveMachines = [{ ...liveMachines[0], online: true }];
    const created = await postWorkspace(baseUrl);
    const payload = (await created.json()) as { workspace: { machineId: string } };
    assert.equal(created.status, 201);
    assert.equal(payload.workspace.machineId, "dynamic");

    liveMachines = [];
    const removed = await postWorkspace(baseUrl, { machineId: "dynamic" });
    assert.equal(removed.status, 400);
    assert.deepEqual(await removed.json(), { error: "unknown_machine" });
  }, () => liveMachines);
});
