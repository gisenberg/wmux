import assert from "node:assert/strict";
import fs from "node:fs";
import { privateTempDirectory, assertPrivateFile } from "./private-fixture.js";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  TerminalCheckpointStore,
  UnsupportedTerminalCheckpointVersionError,
} from "../src/server/terminal-checkpoint-store.js";

const checkpoint = (label: string) => ({
  data: `\x1bc\x1b[2J\x1b[H${label}`,
  kind: "checkpoint" as const,
});

test("terminal checkpoints are owner-only, atomic, and recover from backup", () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-store-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory);
    store.schedule(
      "pane-one",
      "raw-pty",
      () => checkpoint("first"),
    );
    store.flush();
    const checkpointPath = path.join(
      directory,
      fs.readdirSync(directory).find((entry) => entry.endsWith(".json"))!,
    );
    assertPrivateFile(directory);
    assertPrivateFile(checkpointPath);
    assert.deepEqual(
      store.load("pane-one", "raw-pty"),
      checkpoint("first"),
    );
    assert.equal(
      store.load("pane-one", "windows-agent"),
      undefined,
    );

    store.schedule(
      "pane-one",
      "raw-pty",
      () => checkpoint("second"),
    );
    store.flush();
    fs.writeFileSync(checkpointPath, "{corrupt");
    const recovered = new TerminalCheckpointStore(directory).load(
      "pane-one",
      "raw-pty",
    );
    assert.deepEqual(recovered, checkpoint("first"));
    assert.equal(
      fs.readdirSync(directory).some((entry) =>
        entry.includes(".corrupt-")),
      true,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("terminal checkpoint downgrade refusal preserves a future file", () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-version-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory);
    store.schedule(
      "pane-future",
      "raw-pty",
      () => checkpoint("current"),
    );
    store.flush();
    const checkpointPath = path.join(
      directory,
      fs.readdirSync(directory).find((entry) => entry.endsWith(".json"))!,
    );
    const future = JSON.stringify({
      schemaVersion: 2,
      paneId: "pane-future",
      backendId: "raw-pty",
      capturedAt: new Date().toISOString(),
      replay: checkpoint("future"),
    });
    fs.writeFileSync(checkpointPath, future);

    assert.throws(
      () => store.load("pane-future", "raw-pty"),
      UnsupportedTerminalCheckpointVersionError,
    );
    assert.equal(fs.readFileSync(checkpointPath, "utf8"), future);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("checkpoint pruning removes panes no longer present in state", () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-prune-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory);
    for (const paneId of ["retained", "removed"]) {
      store.schedule(
        paneId,
        "raw-pty",
        () => checkpoint(paneId),
      );
    }
    store.flush();
    store.prune(new Set(["retained"]));
    assert.deepEqual(
      store.load("retained", "raw-pty"),
      checkpoint("retained"),
    );
    assert.equal(store.load("removed", "raw-pty"), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Lets the debounce timer (at most 10 ms in these tests) fire, then waits for
// the background write itself, whose fsync can take hundreds of milliseconds.
const settleBackgroundWrites = async (store: TerminalCheckpointStore) => {
  await new Promise((resolve) => setTimeout(resolve, 20));
  await store.whenIdle();
};

test("scheduled checkpoints persist asynchronously without blocking and skip identical writes", async () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-async-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory, 10);
    store.schedule("pane-async", "raw-pty", () => checkpoint("async-one"));
    await settleBackgroundWrites(store);
    assert.deepEqual(
      store.load("pane-async", "raw-pty"),
      checkpoint("async-one"),
    );
    const checkpointPath = path.join(
      directory,
      fs.readdirSync(directory).find((entry) => entry.endsWith(".json"))!,
    );
    assertPrivateFile(checkpointPath);
    const mtimeBefore = fs.statSync(checkpointPath).mtimeMs;
    store.schedule("pane-async", "raw-pty", () => checkpoint("async-one"));
    await settleBackgroundWrites(store);
    assert.equal(fs.statSync(checkpointPath).mtimeMs, mtimeBefore);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Runs `interrupt` on the next turn of the event loop after the scheduled
// background write has captured its snapshot, while that write is in flight.
const interruptInFlightWrite = async (
  store: TerminalCheckpointStore,
  paneId: string,
  label: string,
  interrupt: () => void,
) => {
  let interrupted: Promise<void> | undefined;
  store.schedule(paneId, "raw-pty", () => {
    interrupted = new Promise((resolve) => {
      setImmediate(() => {
        interrupt();
        resolve();
      });
    });
    return checkpoint(label);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(interrupted, "background write should have started");
  await interrupted;
  await store.whenIdle();
};

test("a synchronous save supersedes an in-flight background checkpoint", async () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-race-save-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory, 0);
    await interruptInFlightWrite(store, "pane-race", "stale", () => {
      store.save("pane-race", "raw-pty", checkpoint("fresh"));
    });
    assert.deepEqual(store.load("pane-race", "raw-pty"), checkpoint("fresh"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("deleting a pane cancels its in-flight background checkpoint", async () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-race-delete-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory, 0);
    await interruptInFlightWrite(store, "pane-deleted", "stale", () => {
      store.delete("pane-deleted");
    });
    assert.equal(store.load("pane-deleted", "raw-pty"), undefined);
    assert.deepEqual(
      fs.readdirSync(directory).filter((entry) => !entry.includes(".tmp")),
      [],
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("pruning a pane cancels its in-flight background checkpoint", async () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-race-prune-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory, 0);
    await interruptInFlightWrite(store, "pane-pruned", "stale", () => {
      store.prune(new Set());
    });
    assert.equal(store.load("pane-pruned", "raw-pty"), undefined);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a pruned pane writes again after its checkpoint is rescheduled", async () => {
  const directory = privateTempDirectory(
    path.join(os.tmpdir(), "wmux-checkpoint-prune-rewrite-"),
  );
  try {
    const store = new TerminalCheckpointStore(directory, 0);
    store.schedule("pane-again", "raw-pty", () => checkpoint("same"));
    await settleBackgroundWrites(store);
    store.prune(new Set());
    assert.equal(store.load("pane-again", "raw-pty"), undefined);
    // The identical-snapshot skip must not suppress the rewrite after prune.
    store.schedule("pane-again", "raw-pty", () => checkpoint("same"));
    await settleBackgroundWrites(store);
    assert.deepEqual(store.load("pane-again", "raw-pty"), checkpoint("same"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
