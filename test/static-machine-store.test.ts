import assert from "node:assert/strict";
import fs from "node:fs";
import { privateTempDirectory, assertPrivateFile } from "./private-fixture.js";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  StaticMachineStore,
  StaticMachineStoreError,
} from "../src/server/static-machine-store.js";

test("static machine CRUD is validated, atomic, owner-only, and secret-preserving", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-static-machines-"));
  const configPath = path.join(directory, ".wmux", "config.json");
  const store = new StaticMachineStore([{
    id: "local",
    name: "Local",
    kind: "local",
    agentToken: "existing-agent-secret",
    stream: {
      provider: "moonlight-gateway",
      gatewayUrl: "http://127.0.0.1:47990",
      gatewayToken: "existing-gateway-secret",
    },
  }], configPath);
  try {
    await store.create({
      id: "remote",
      name: "Remote",
      kind: "ssh",
      host: "100.64.0.8",
      user: "operator",
      sessionBackend: "auto",
    });
    assertPrivateFile(configPath);
    assertPrivateFile(path.dirname(configPath));
    assert.deepEqual(store.snapshot().map((machine) => machine.id), ["local", "remote"]);

    const publicLocal = store.publicSnapshot().find((machine) => machine.id === "local");
    assert.equal(publicLocal?.hasAgentToken, true);
    assert.equal(publicLocal?.hasGatewayToken, true);
    assert.doesNotMatch(JSON.stringify(publicLocal), /existing-agent-secret|existing-gateway-secret/);

    await store.update("local", {
      id: "local",
      name: "Renamed Local",
      kind: "local",
      stream: {
        provider: "moonlight-gateway",
        gatewayUrl: "http://127.0.0.1:47991",
      },
    });
    const updated = store.snapshot().find((machine) => machine.id === "local");
    assert.equal(updated?.agentToken, "existing-agent-secret");
    assert.equal(updated?.stream?.gatewayToken, "existing-gateway-secret");
    assert.ok(fs.existsSync(`${configPath}.bak`));

    await assert.rejects(
      () => store.update("local", { id: "changed", name: "Changed", kind: "local" }),
      (error) => error instanceof StaticMachineStoreError && error.code === "machine_id_immutable",
    );
    await assert.rejects(
      () => store.create({
        id: "leaky",
        name: "Leaky",
        kind: "ssh",
        agentToken: "must-not-enter-through-browser",
      }),
      (error) => error instanceof StaticMachineStoreError && error.code === "unsupported_machine_field",
    );

    assert.equal(await store.delete("remote"), true);
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      managedMachineCatalog: boolean;
      localMachine: boolean;
      machines: Array<{ id: string }>;
    };
    assert.equal(persisted.managedMachineCatalog, true);
    assert.equal(persisted.localMachine, false);
    assert.deepEqual(persisted.machines.map((machine) => machine.id), ["local"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("browser updates cannot retarget a hidden session-agent token", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-static-agent-origin-"));
  const configPath = path.join(directory, ".wmux", "config.json");
  const store = new StaticMachineStore([{
    id: "agent",
    name: "Agent",
    kind: "ssh",
    host: "agent.internal",
    sessionBackend: "agent",
    agentUrl: "http://100.64.0.8:3481",
    agentPort: 3481,
    agentToken: "hidden-agent-token",
  }], configPath);
  try {
    await assert.rejects(
      () => store.update("agent", {
        id: "agent",
        name: "Retargeted agent",
        kind: "ssh",
        host: "agent.internal",
        sessionBackend: "agent",
        agentUrl: "http://100.64.0.9:3481",
        agentPort: 3481,
      }),
      (error) => error instanceof StaticMachineStoreError
        && error.code === "agent_endpoint_immutable_with_token",
    );
    const updated = await store.update("agent", {
      id: "agent",
      name: "Renamed agent",
      kind: "ssh",
      host: "agent.internal",
      sessionBackend: "agent",
      agentUrl: "http://100.64.0.8:3481",
      agentPort: 3481,
    });
    assert.equal(updated.agentToken, "hidden-agent-token");
    assert.equal(updated.agentUrl, "http://100.64.0.8:3481");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const sshMachine = (id: string) => ({ id, name: id, kind: "ssh", host: "100.64.0.8", user: "operator", sessionBackend: "auto" });

test("static machine edits are serialized and durable before they apply", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-static-machines-transact-"));
  const configPath = path.join(directory, ".wmux", "config.json");
  const store = new StaticMachineStore([{ id: "local", name: "Local", kind: "local" }], configPath);
  try {
    const changes: string[][] = [];
    store.on("change", (machines: Array<{ id: string }>) => {
      changes.push(machines.map((machine) => machine.id));
      // Every published catalog is already on disk.
      const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as { machines: Array<{ id: string }> };
      assert.deepEqual(persisted.machines.map((machine) => machine.id), changes.at(-1));
    });
    await Promise.all([store.create(sshMachine("one")), store.create(sshMachine("two"))]);
    assert.deepEqual(store.snapshot().map((machine) => machine.id), ["local", "one", "two"]);
    assert.deepEqual(changes, [["local", "one"], ["local", "one", "two"]]);

    let guardCalls = 0;
    const withdrawn: string[][] = [];
    await assert.rejects(store.delete("one", {
      assertRemovable: () => {
        guardCalls += 1;
        throw new StaticMachineStoreError(409, "machine_in_use");
      },
      withdraw: (remaining) => withdrawn.push(remaining.map((machine) => machine.id)),
    }), (error) => error instanceof StaticMachineStoreError && error.code === "machine_in_use");
    assert.equal(guardCalls, 1);
    assert.deepEqual(withdrawn, [], "a refused delete never withdraws the machine");
    assert.deepEqual(store.snapshot().map((machine) => machine.id), ["local", "one", "two"]);

    // The machine is withdrawn before its removal reaches disk.
    let withdrawnBeforeWrite = false;
    assert.equal(await store.delete("one", {
      withdraw: (remaining) => {
        withdrawnBeforeWrite = JSON.parse(fs.readFileSync(configPath, "utf8")).machines.some((machine: { id: string }) => machine.id === "one");
        withdrawn.push(remaining.map((machine) => machine.id));
      },
    }), true);
    assert.equal(withdrawnBeforeWrite, true);
    assert.deepEqual(withdrawn, [["local", "two"]]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed or refused static machine write leaves the catalog unchanged", async (context) => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-static-machines-failure-"));
  const configPath = path.join(directory, ".wmux", "config.json");
  const store = new StaticMachineStore([{ id: "local", name: "Local", kind: "local" }], configPath);
  try {
    await store.create(sshMachine("one"));
    const originalRename = fs.renameSync;
    context.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === configPath) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return originalRename(from, to);
    });
    let changes = 0;
    store.on("change", () => { changes += 1; });
    await assert.rejects(store.create(sshMachine("two")), /disk full/);
    const restored: string[][] = [];
    await assert.rejects(store.delete("one", {
      withdraw: () => undefined,
      restore: (machines) => restored.push(machines.map((machine) => machine.id)),
    }), /disk full/);
    assert.deepEqual(restored, [["local", "one"]], "a failed delete restores the withdrawn machine");
    context.mock.restoreAll();
    assert.deepEqual(store.snapshot().map((machine) => machine.id), ["local", "one"]);
    assert.equal(changes, 0);

    // A hand edit that no longer validates is never replaced by the editor.
    fs.writeFileSync(configPath, "{\"machines\": \"not-a-list\"}", { mode: 0o600 });
    await assert.rejects(store.create(sshMachine("three")));
    assert.equal(fs.readFileSync(configPath, "utf8"), "{\"machines\": \"not-a-list\"}");
    assert.deepEqual(store.snapshot().map((machine) => machine.id), ["local", "one"]);
    assert.deepEqual(fs.readdirSync(path.dirname(configPath)).filter((entry) => entry.includes(".tmp")), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
