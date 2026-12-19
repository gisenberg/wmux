import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentSessionService } from "../src/server/agent-sessions.js";
import {
  AgyHibernationService,
  inspectAgyBackgroundTasks,
  type AgyHibernationDeps,
} from "../src/server/agy-hibernation.js";
import { createHttpServer } from "../src/server/http.js";
import type { SessionManager } from "../src/server/session-manager.js";
import { SettingsStore } from "../src/server/settings.js";
import { StateStore } from "../src/server/state.js";
import type { MachineConfig } from "../src/server/types.js";
import { privateTempDirectory } from "./private-fixture.js";

const localMachines: MachineConfig[] = [
  { id: "local", name: "Local", kind: "local", cwd: "/tmp" },
  { id: "remote", name: "Remote", kind: "ssh", host: "remote.example" },
];

const withFixture = async (
  run: (ctx: {
    dir: string;
    state: StateStore;
    settings: SettingsStore;
    agentSessions: AgentSessionService;
    paneId: string;
    workspaceId: string;
  }) => Promise<void>,
): Promise<void> => {
  const dir = privateTempDirectory(path.join(os.tmpdir(), "wmux-agy-hibernate-"));
  const state = new StateStore(localMachines, path.join(dir, "state.json"));
  const settings = new SettingsStore(path.join(dir, "settings.json"));
  const agentSessions = new AgentSessionService(state);
  const workspace = state.snapshot().workspaces[0];
  const paneId = workspace.tabs[0].panes[0].id;
  try {
    await run({ dir, state, settings, agentSessions, paneId, workspaceId: workspace.id });
  } finally {
    state.flush();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const idleDeps = (overrides: AgyHibernationDeps = {}): AgyHibernationDeps => ({
  getTmuxPaneInfo: async () => ({
    panePid: 1000,
    sessionActivitySec: 1_700_000_000,
    cwd: "/tmp/work",
  }),
  findDirectAgyChild: async () => ({
    pid: 2000,
    startTime: "100",
    ttyNr: 34817,
    cmdline: ["agy"],
  }),
  hasActiveChildPtyTask: async () => false,
  readObserverState: async () => ({
    conversationId: "conv-1234-abcd",
    createdAt: "2026-12-18T10:00:00.000Z",
    appDataDir: "/tmp/agy",
  }),
  removeObserverIdleFile: async () => {},
  conversationExistsOnDisk: () => true,
  readDbState: async () => ({
    status: "CASCADE_RUN_STATUS_IDLE",
    notFullyIdle: false,
    hasActiveDescendant: false,
  }),
  inspectBackgroundTasks: () => ({
    hasActiveSchedule: false,
    hasActiveOther: false,
  }),
  sendSignal: () => true,
  isProcessAlive: () => false,
  sendTmuxResume: async () => true,
  sleep: async () => {},
  now: () => Date.parse("2026-12-18T15:00:00.000Z"),
  defaultAppDataDir: () => "/tmp/agy",
  procStartEpoch: () => Date.parse("2026-12-18T09:00:00.000Z") / 1000,
  connectedEventClients: () => 0,
  gracefulExitTimeoutMs: 50,
  gracefulPollIntervalMs: 5,
  ...overrides,
});

test("hibernatePane refuses busy, waiting, scheduled, child-PTY, DB-busy, and missing-ID panes", async () => {
  await withFixture(async ({ state, settings, agentSessions, paneId }) => {
    // 1. Running agent event
    agentSessions.recordAgentEvent({ paneId, agent: "agy", status: "running" });
    let service = new AgyHibernationService(state, settings, () => localMachines, idleDeps());
    assert.deepEqual((await service.hibernatePane(paneId)).hibernated, false);
    assert.equal((await service.inspectPane(paneId)).eligible, false);
    let inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "agent_busy");

    // 2. Waiting agent event
    agentSessions.recordAgentEvent({ paneId, agent: "agy", status: "waiting" });
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "agent_busy");

    // 3. Scheduled heartbeat active
    agentSessions.recordAgentEvent({ paneId, agent: "agy", status: "completed", heartbeatActive: true });
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "agent_scheduled");

    // Clear heartbeat
    agentSessions.recordAgentEvent({ paneId, agent: "agy", status: "completed", heartbeatActive: false });

    // 4. Active child PTY task
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      hasActiveChildPtyTask: async () => true,
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "active_child_pty");

    // 5. DB busy / active descendant
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      readDbState: async () => ({
        status: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: false,
        hasActiveDescendant: true,
      }),
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "db_busy");

    // 6. Active transcript schedule when DB reports notFullyIdle=true (or DB unavailable)
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      readDbState: async () => ({
        status: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: true,
        hasActiveDescendant: false,
      }),
      inspectBackgroundTasks: () => ({ hasActiveSchedule: true, hasActiveOther: false }),
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "agent_scheduled");

    // 6b. When DB explicitly reports fully idle (notFullyIdle=false), stale transcript timer entries do not block hibernation
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      readDbState: async () => ({
        status: "CASCADE_RUN_STATUS_IDLE",
        notFullyIdle: false,
        hasActiveDescendant: false,
      }),
      inspectBackgroundTasks: () => ({ hasActiveSchedule: true, hasActiveOther: false }),
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(inspected.eligible, true);

    // 7. Missing conversation ID (fail closed)
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      readObserverState: async () => null,
      findDirectAgyChild: async () => ({ pid: 2000, startTime: "100", cmdline: ["agy"] }),
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "missing_conversation_id");

    // 8. Conversation missing on disk and DB
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      conversationExistsOnDisk: () => false,
      readDbState: async () => null,
    }));
    inspected = await service.inspectPane(paneId);
    assert.equal(!inspected.eligible && inspected.reason, "conversation_not_found");

    // 9. Non-local machine
    const remoteWs = state.createWorkspace("remote");
    const remotePaneId = remoteWs.tabs[0].panes[0].id;
    service = new AgyHibernationService(state, settings, () => localMachines, idleDeps());
    inspected = await service.inspectPane(remotePaneId);
    assert.equal(!inspected.eligible && inspected.reason, "non_local_machine");
  });
});

test("hibernatePane persists hibernatedAgy, signals SIGTERM -> SIGKILL if needed, and removes idle marker", async () => {
  await withFixture(async ({ state, settings, paneId }) => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let removedIdleFor: string | undefined;
    let fakeNow = Date.parse("2026-12-18T15:00:00.000Z");

    const service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      sendSignal: (pid, signal) => {
        signals.push({ pid, signal });
        return true;
      },
      isProcessAlive: () => !signals.some((entry) => entry.signal === "SIGKILL"),
      sleep: async (ms) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
      removeObserverIdleFile: async (id) => {
        removedIdleFor = id;
      },
    }));

    const result = await service.hibernatePane(paneId);
    assert.deepEqual(result, { hibernated: true, conversationId: "conv-1234-abcd" });
    assert.deepEqual(signals, [
      { pid: 2000, signal: "SIGTERM" },
      { pid: 2000, signal: "SIGKILL" },
    ]);
    assert.equal(removedIdleFor, paneId);
    assert.deepEqual(state.findPane(paneId)?.hibernatedAgy, {
      conversationId: "conv-1234-abcd",
      hibernatedAt: "2026-12-18T15:00:00.000Z",
      cwd: "/tmp/work",
    });
  });
});

test("inspectPane falls back to --resume cmdline when observer state is absent or stale", async () => {
  await withFixture(async ({ state, settings, paneId }) => {
    const service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      readObserverState: async () => ({
        conversationId: "old-conv-1111",
        createdAt: "2026-12-17T01:00:00.000Z",
      }),
      findDirectAgyChild: async () => ({
        pid: 2000,
        startTime: "100",
        cmdline: ["agy", "--resume", "fresh-conv-2222"],
      }),
      procStartEpoch: () => Date.parse("2026-12-18T12:00:00.000Z") / 1000,
    }));

    const inspected = await service.inspectPane(paneId);
    assert.equal(inspected.eligible, true);
    if (inspected.eligible) {
      assert.equal(inspected.conversationId, "fresh-conv-2222");
    }
  });
});

test("resumePane sends agy --resume, skips when already running, and agent events clear hibernatedAgy", async () => {
  await withFixture(async ({ state, settings, agentSessions, paneId }) => {
    state.setPaneHibernatedAgy(paneId, {
      conversationId: "conv-resume-99",
      hibernatedAt: "2026-12-18T14:00:00.000Z",
    });

    const sentCommands: Array<{ session: string; command: string }> = [];
    const service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      findDirectAgyChild: async () => null,
      sendTmuxResume: async (session, command) => {
        sentCommands.push({ session, command });
        return true;
      },
    }));

    const resumed = await service.resumePane(paneId);
    assert.deepEqual(resumed, { resumed: true, conversationId: "conv-resume-99" });
    assert.equal(sentCommands.length, 1);
    assert.equal(sentCommands[0].command, "agy --resume conv-resume-99");
    assert.equal(state.findPane(paneId)?.hibernatedAgy, undefined);

    // Already-running agy skips send-keys and clears metadata
    state.setPaneHibernatedAgy(paneId, {
      conversationId: "conv-resume-99",
      hibernatedAt: "2026-12-18T14:05:00.000Z",
    });
    const alreadyRunningService = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      sendTmuxResume: async () => {
        throw new Error("should not send resume when agy is already running");
      },
    }));
    const skipped = await alreadyRunningService.resumePane(paneId);
    assert.deepEqual(skipped, { resumed: true, conversationId: "conv-resume-99", alreadyRunning: true });
    assert.equal(state.findPane(paneId)?.hibernatedAgy, undefined);

    // Incoming agy agent event clears hibernatedAgy automatically
    state.setPaneHibernatedAgy(paneId, {
      conversationId: "conv-resume-99",
      hibernatedAt: "2026-12-18T14:10:00.000Z",
    });
    agentSessions.recordAgentEvent({ paneId, agent: "agy", status: "running" });
    assert.equal(state.findPane(paneId)?.hibernatedAgy, undefined);
  });
});

test("sweepIdlePanes honors off setting, active workspace guard, and idle threshold", async () => {
  await withFixture(async ({ state, settings, paneId, workspaceId }) => {
    const secondWorkspace = state.createWorkspace("local");
    const secondPaneId = secondWorkspace.tabs[0].panes[0].id;
    // Make first workspace active and backdate pane createdAt so createdAt doesn't look fresh
    state.commitMutation((persisted) => {
      persisted.activeWorkspaceId = workspaceId;
      for (const ws of persisted.workspaces) {
        for (const tab of ws.tabs) {
          for (const pane of tab.panes) {
            pane.createdAt = "2026-12-18T07:00:00.000Z";
          }
        }
      }
      return { result: undefined, changed: true };
    });

    const oldTimeSec = Math.floor(Date.parse("2026-12-18T08:00:00.000Z") / 1000);
    const nowMs = Date.parse("2026-12-18T14:00:00.000Z"); // 6 hours later

    const service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      getTmuxPaneInfo: async () => ({ panePid: 1000, sessionActivitySec: oldTimeSec, cwd: "/tmp" }),
      connectedEventClients: () => 1,
      now: () => nowMs,
    }));

    // Off by default -> sweeps nothing
    assert.deepEqual(await service.sweepIdlePanes(nowMs), []);

    // Threshold 12h (> 6h idle) -> sweeps nothing
    settings.update({ agyAutoHibernateHours: 12 });
    assert.deepEqual(await service.sweepIdlePanes(nowMs), []);

    // Threshold 4h (< 6h idle) -> skips active workspace (client connected), hibernates inactive workspace!
    settings.update({ agyAutoHibernateHours: 4 });
    const hibernated = await service.sweepIdlePanes(nowMs);
    assert.deepEqual(hibernated, [{ paneId: secondPaneId, conversationId: "conv-1234-abcd" }]);
    assert.equal(state.findPane(paneId)?.hibernatedAgy, undefined);
    assert.equal(state.findPane(secondPaneId)?.hibernatedAgy?.conversationId, "conv-1234-abcd");
  });
});

test("inspectAgyBackgroundTasks detects active and cancelled cron schedules in transcript.jsonl", () => {
  const dir = privateTempDirectory(path.join(os.tmpdir(), "wmux-agy-bg-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  try {
    const convId = "conv-sched-1";
    const lines = [
      JSON.stringify({
        type: "GENERIC",
        status: "RUNNING",
        step_index: 5,
        created_at: "2026-12-18T12:00:00Z",
        content: `Created At: 2026-12-18T12:00:00Z\nTool is running as a background task with task id: ${convId}/task-5\nTask Description: Cron: check PRs`,
      }),
    ];
    fs.writeFileSync(transcriptPath, `${lines.join("\n")}\n`);
    assert.deepEqual(inspectAgyBackgroundTasks(transcriptPath, convId), {
      hasActiveSchedule: true,
      hasActiveOther: false,
    });

    // After cancellation, schedule is no longer active
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "GENERIC",
        content: `Task "${convId}/task-5" cancelled.`,
      })}\n`,
    );
    assert.deepEqual(inspectAgyBackgroundTasks(transcriptPath, convId), {
      hasActiveSchedule: false,
      hasActiveOther: false,
    });

    // TimerCondition="any" timer is automatically cleared when a subsequent SYSTEM_MESSAGE arrives
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "schedule", args: { DurationSeconds: "720", TimerCondition: "\"any\"" } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          status: "RUNNING",
          step_index: 9,
          created_at: "2026-12-18T12:10:00Z",
          content: `Created At: 2026-12-18T12:10:00Z\nTool is running as a background task with task id: ${convId}/task-9\nTask Description: Timer: 12m, Prompt: Watchdog`,
        }),
      ].join("\n") + "\n",
    );
    assert.deepEqual(inspectAgyBackgroundTasks(transcriptPath, convId), {
      hasActiveSchedule: true,
      hasActiveOther: false,
    });
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "SYSTEM_MESSAGE",
        content: "The following is a <SYSTEM_MESSAGE> swarm update.",
      })}\n`,
    );
    assert.deepEqual(inspectAgyBackgroundTasks(transcriptPath, convId), {
      hasActiveSchedule: false,
      hasActiveOther: false,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP hibernate and resume routes persist and clear hibernatedAgy", async () => {
  await withFixture(async ({ state, settings, paneId }) => {
    let agyRunning = true;
    const service = new AgyHibernationService(state, settings, () => localMachines, idleDeps({
      findDirectAgyChild: async () => (agyRunning ? { pid: 2000, startTime: "100", cmdline: ["agy"] } : null),
      sendSignal: () => {
        agyRunning = false;
        return true;
      },
      sendTmuxResume: async () => {
        agyRunning = true;
        return true;
      },
    }));

    const server = await createHttpServer(
      "127.0.0.1",
      state,
      localMachines,
      {} as SessionManager,
      settings,
      {
        auth: {
          enabled: false,
          token: "",
          loginEnabled: false,
          sessionSecret: "test-secret",
        },
        agyHibernation: service,
      },
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;

    try {
      const hibRes = await fetch(`${baseUrl}/api/panes/${encodeURIComponent(paneId)}/hibernate-agent`, {
        method: "POST",
      });
      assert.equal(hibRes.status, 200);
      const hibBody = (await hibRes.json()) as { hibernated: boolean; conversationId: string };
      assert.equal(hibBody.hibernated, true);
      assert.equal(hibBody.conversationId, "conv-1234-abcd");
      assert.equal(state.findPane(paneId)?.hibernatedAgy?.conversationId, "conv-1234-abcd");

      const resRes = await fetch(`${baseUrl}/api/panes/${encodeURIComponent(paneId)}/resume-agent`, {
        method: "POST",
      });
      assert.equal(resRes.status, 200);
      const resBody = (await resRes.json()) as { resumed: boolean; conversationId: string };
      assert.equal(resBody.resumed, true);
      assert.equal(resBody.conversationId, "conv-1234-abcd");
      assert.equal(state.findPane(paneId)?.hibernatedAgy, undefined);
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
