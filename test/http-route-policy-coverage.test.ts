import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { privateTempDirectory } from "./private-fixture.js";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHttpServer } from "../src/server/http.js";
import { apiRoutes } from "../src/server/routes/index.js";
import { matchApiRoute } from "../src/server/routes/route.js";
import type { SessionManager } from "../src/server/session-manager.js";
import { SettingsStore } from "../src/server/settings.js";
import { StateStore } from "../src/server/state.js";

const documentedRoutes = [
  ["health", "GET", "/api/health"],
  ["auth-info", "GET", "/api/auth-info"],
  ["login", "POST", "/api/login"],
  ["bootstrap", "GET", "/api/bootstrap"],
  ["codex-binding-issue", "POST", "/api/codex-bindings"],
  ["codex-binding-observation", "POST", "/api/codex-bindings/observation"],
  ["codex-binding-revoke", "POST", "/api/codex-bindings/revoke"],
  ["codex-binding-resolve", "POST", "/api/codex-bindings/resolve"],
  ["codex-binding-lifecycle", "POST", "/api/codex-bindings/lifecycle"],
  ["codex-binding-title", "POST", "/api/codex-bindings/title"],
  ["codex-task-endpoints", "GET", "/api/codex-tasks/endpoints"],
  ["codex-task-list", "POST", "/api/codex-tasks/list"],
  ["codex-task-read", "POST", "/api/codex-tasks/read"],
  ["codex-task-associations", "GET", "/api/codex-task-associations"],
  ["codex-task-associate", "POST", "/api/codex-task-associations"],
  ["codex-task-association-remove", "DELETE", "/api/codex-task-associations/association"],
  ["codex-task-launch", "POST", "/api/codex-task-launches"],
  ["codex-task-launches", "GET", "/api/codex-task-launches"],
  ["codex-task-launch-acknowledge", "POST", "/api/codex-task-launches/123e4567-e89b-12d3-a456-426614174000/acknowledge"],
  ["codex-task-launch-read", "GET", "/api/codex-task-launches/123e4567-e89b-12d3-a456-426614174000"],
  ["registry-list", "GET", "/api/registry/hosts"],
  ["registry-register", "POST", "/api/registry/hosts"],
  ["registry-delete", "DELETE", "/api/registry/hosts/linux-box"],
  ["workspace-create", "POST", "/api/workspaces"],
  ["workspace-cleanup-configure", "POST", "/api/workspaces/workspace/cleanup"],
  ["workspace-close-schedule", "POST", "/api/workspaces/workspace/pending-close"],
  ["workspace-close-cancel", "DELETE", "/api/workspaces/workspace/pending-close"],
  ["workspace-close", "DELETE", "/api/workspaces/workspace"],
  ["workspace-title", "POST", "/api/workspaces/workspace/title"],
  ["tab-create", "POST", "/api/workspaces/workspace/tabs"],
  ["pane-split", "POST", "/api/tabs/tab/split"],
  ["pane-input", "POST", "/api/panes/pane/input"],
  ["pane-hibernate-agent", "POST", "/api/panes/pane/hibernate-agent"],
  ["pane-resume-agent", "POST", "/api/panes/pane/resume-agent"],
  ["agent-event", "POST", "/api/agent-events"],
  ["agent-session-timeline", "GET", "/api/agent-sessions/session"],
  ["agent-session-follow-up", "POST", "/api/agent-sessions/session/turns"],
  ["agent-input-registration-challenge", "POST", "/api/agent-input/sources/challenge"],
  ["agent-input-source-challenge", "POST", "/api/agent-input/sources/source/challenge"],
  ["agent-input-source-register", "POST", "/api/agent-input/sources/register"],
  ["agent-input-source-refresh", "POST", "/api/agent-input/sources/source/refresh"],
  ["agent-input-request-capture", "POST", "/api/agent-input/sources/source/requests"],
  ["agent-input-native-list-reconcile", "POST", "/api/agent-input/sources/source/native-list"],
  ["agent-input-delivery-poll", "GET", "/api/agent-input/sources/source/deliveries"],
  ["agent-input-delivery-start", "POST", "/api/agent-input/sources/source/deliveries/delivery/start"],
  ["agent-input-delivery-ack", "POST", "/api/agent-input/sources/source/deliveries/delivery/ack"],
  ["agent-input-native-pending-reconcile", "POST", "/api/agent-input/sources/source/requests/request/pending"],
  ["agent-input-native-resolve", "POST", "/api/agent-input/sources/source/requests/request/resolve"],
  ["agent-input-answer", "POST", "/api/agent-input/requests/request/answer"],
  ["repository-snapshot-read", "GET", "/api/repository-snapshots/snapshot"],
  ["run-event", "POST", "/api/run-events"],
  ["stream-request", "POST", "/api/streams/linux-box/request"],
  ["stream-release", "DELETE", "/api/streams/linux-box/request/request"],
  ["file-preview", "GET", "/api/file-preview"],
  ["file-preview-raw", "GET", "/api/file-preview/raw"],
] as const;

test("every dispatched HTTP route has one matching authorization policy", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-route-coverage-"));
  const state = new StateStore([], path.join(directory, "state.json"));
  const settings = new SettingsStore(path.join(directory, "settings.json"));
  const server = await createHttpServer(
    "127.0.0.1",
    state,
    [],
    {} as SessionManager,
    settings,
    {
      auth: {
        enabled: false,
        token: "",
        loginEnabled: false,
        sessionSecret: "route-coverage",
      },
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  try {
    const ids = apiRoutes.map((route) => route.id);
    assert.equal(new Set(ids).size, ids.length, "route ids must be unique");
    for (const route of apiRoutes) {
      assert.ok(route.policy, `missing policy for route ${route.id}`);
      assert.equal(route.policy.id, route.id);
      assert.equal(route.policy.method, route.method);
    }

    assert.deepEqual(documentedRoutes.map(([id, method, pathname]) =>
      matchApiRoute(apiRoutes, method, pathname)?.route.id
    ), documentedRoutes.map(([id]) => id));
  } finally {
    server.close();
    await once(server, "close");
    state.flush();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
