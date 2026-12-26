import assert from "node:assert/strict";
import fs from "node:fs";
import { privateTempDirectory, assertPrivateFile, setDirectoryPrivate } from "./private-fixture.js";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AgentInputCredentialStore,
  agentInputCredentialStorePathOverride,
  CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
  UnsupportedAgentInputCredentialVersionError,
} from "../src/server/agent-input-credential-store.js";
import {
  createOpenCodeRuntimeAttestation,
} from "../src/server/opencode-question-contract.js";

const context = {
  workspaceId: "workspace-one",
  tabId: "tab-one",
  paneId: "pane-one",
  machineId: "local",
  sourceKind: "opencode" as const,
};
const schema3Fixture = fs.readFileSync(
  new URL("./fixtures/agent-input/schema3-parent-5d476f84.json", import.meta.url),
  "utf8",
);
const schema3RelaySecret = "ais_00000000-0000-4000-8000-000000000002.AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
const schema3UnusedCapability = "aic_00000000-0000-4000-8000-000000000004.AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI";
const schema3SourceId = "source_00000000-0000-4000-8000-000000000002";

test("server credential-store override cannot be confused with a pane broker credential", () => {
  const keys = [
    "WMUX_AGENT_INPUT_CREDENTIAL_STORE_PATH",
    "WMUX_AGENT_INPUT_CREDENTIAL_PATH",
    "WMUX_AGENT_INPUT_CAPABILITY_PATH",
    "WMUX_PANE_ID",
  ] as const;
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.WMUX_AGENT_INPUT_CREDENTIAL_PATH = "/legacy/server-store.json";
    delete process.env.WMUX_AGENT_INPUT_CREDENTIAL_STORE_PATH;
    delete process.env.WMUX_AGENT_INPUT_CAPABILITY_PATH;
    delete process.env.WMUX_PANE_ID;
    assert.equal(agentInputCredentialStorePathOverride(), "/legacy/server-store.json");

    process.env.WMUX_PANE_ID = "pane-one";
    process.env.WMUX_AGENT_INPUT_CAPABILITY_PATH = "/pane/capability";
    assert.equal(agentInputCredentialStorePathOverride(), undefined);

    process.env.WMUX_AGENT_INPUT_CREDENTIAL_STORE_PATH = "/server/store.json";
    assert.equal(agentInputCredentialStorePathOverride(), "/server/store.json");
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

const registration = (
  store: AgentInputCredentialStore,
  principal: Parameters<AgentInputCredentialStore["issueRuntimeChallenge"]>[0],
  nonce: string,
  nowMs: number,
  relaySecretSeed?: string,
) => {
  const challenge = store.issueRuntimeChallenge(principal, nowMs - 1);
  return {
    instanceNonce: nonce,
    kind: "opencode" as const,
    runtimeAttestation: createOpenCodeRuntimeAttestation(nonce, challenge, nowMs),
    ...(relaySecretSeed ? { relaySecretSeed } : {}),
  };
};

test("single-use capability exchange persists hashes only and relay refresh rotates immediately", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-"));
  const filePath = path.join(directory, "credentials.json");
  try {
    const store = new AgentInputCredentialStore(filePath, { hashKey: "server-key", capabilityTtlMs: 100, relayTtlMs: 500 });
    const issued = store.issueRegistrationCapability(context, 1_000);
    const registrationPrincipal = store.authenticate(issued.capability, 1_001);
    assert.equal(registrationPrincipal?.kind, "agent-input-registration");
    if (registrationPrincipal?.kind !== "agent-input-registration") return;
    const relaySecretSeed = "Q".repeat(43);
    const registrationBody = registration(store, registrationPrincipal, "N".repeat(43), 1_002, relaySecretSeed);
    const exchange = store.exchange(registrationPrincipal, registrationBody, 1_002);
    assert.equal(exchange.outcome, "issued");
    if (exchange.outcome !== "issued") return;
    assert.notEqual(exchange.relaySecret, issued.capability);
    assert.equal(exchange.relaySecret.endsWith(`.${relaySecretSeed}`), true);
    const persisted = fs.readFileSync(filePath, "utf8");
    assert.doesNotMatch(persisted, new RegExp(issued.capability.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(persisted, new RegExp(exchange.relaySecret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assertPrivateFile(filePath);
    assert.equal(store.authenticate(issued.capability, 1_003)?.kind, "agent-input-registration");
    assert.throws(() => registration(store, registrationPrincipal, "N".repeat(43), 1_003), /unauthorized/);
    assert.deepEqual(store.exchange(registrationPrincipal, registrationBody, 1_003), {
      outcome: "already_exchanged", sourceId: exchange.sourceId,
      expiresAt: exchange.expiresAt, supported: true, credentialGeneration: 1,
    });
    assert.equal(store.exchange(registrationPrincipal, registrationBody, 1_101).outcome, "already_exchanged",
      "the exact replay receipt survives the shorter unused-capability TTL");
    assert.throws(() => store.exchange(registrationPrincipal, {
      ...registrationBody, instanceNonce: "D".repeat(43),
    }, 1_003), /invalid_capability/);
    assert.throws(() => store.exchange(registrationPrincipal, {
      ...registrationBody, relaySecretSeed: "Z".repeat(43),
    }, 1_003), /invalid_capability/);

    const v7Path = path.join(directory, "credentials-v7.json");
    const v7 = store.snapshot();
    fs.writeFileSync(v7Path, `${JSON.stringify({
      ...v7,
      schemaVersion: 7,
      capabilities: v7.capabilities.map(({ exchangeRequestVerifier: _verifier, ...capability }) => capability),
    })}\n`, { mode: 0o600 });
    const migratedV7 = new AgentInputCredentialStore(v7Path, { hashKey: "server-key" });
    assert.equal(migratedV7.snapshot().schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assert.equal(migratedV7.authenticate(issued.capability, 1_003), undefined,
      "a consumed schema-7 capability has no exact replay receipt and remains non-replayable");
    assert.equal(migratedV7.authenticate(exchange.relaySecret, 1_003)?.kind, "agent-input-source");

    const sourcePrincipal = store.authenticate(exchange.relaySecret, 1_110);
    assert.equal(sourcePrincipal?.kind, "agent-input-source");
    if (sourcePrincipal?.kind !== "agent-input-source") return;
    assert.equal(sourcePrincipal.sourceId, exchange.sourceId);
    assert.equal(sourcePrincipal.paneId, context.paneId);
    const refreshed = store.refresh(sourcePrincipal, registration(store, sourcePrincipal, "R".repeat(43), 1_120), 1_120);
    assert.notEqual(refreshed.relaySecret, exchange.relaySecret);
    assert.equal(store.authenticate(exchange.relaySecret, 1_121), undefined);
    const refreshedPrincipal = store.authenticate(refreshed.relaySecret, 1_121);
    assert.equal(refreshedPrincipal?.kind, "agent-input-source");
    assert.equal(store.revoke(exchange.sourceId, 1_130), true);
    assert.equal(store.authenticate(refreshed.relaySecret, 1_131), undefined);
    const disabledCapability = store.issueRegistrationCapability(context, 2_000);
    assert.equal(store.invalidateCapabilities(2_001), 1);
    assert.equal(store.authenticate(disabledCapability.capability, 2_002), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("new capabilities supersede stale registration authority and one bound context has one active source", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-supersede-"));
  try {
    const store = new AgentInputCredentialStore(path.join(directory, "credentials.json"), {
      hashKey: "server-key", capabilityTtlMs: 10_000, relayTtlMs: 20_000,
    });
    const boundContext = {
      ...context,
      backendId: "durable-multiplexer" as const,
      sessionIncarnation: "a".repeat(64),
      endpointFingerprint: "b".repeat(64),
    };
    const stale = store.issueRegistrationCapability(boundContext, 1_000);
    const current = store.issueRegistrationCapability(boundContext, 1_001);
    assert.equal(store.authenticate(stale.capability, 1_002), undefined);
    const principal = store.authenticate(current.capability, 1_002);
    assert.equal(principal?.kind, "agent-input-registration");
    if (principal?.kind !== "agent-input-registration") return;
    const first = store.exchange(principal, registration(store, principal, "A".repeat(43), 1_003), 1_003);
    assert.equal(first.outcome, "issued");

    const parallel = store.issueRegistrationCapability(boundContext, 1_004);
    const parallelPrincipal = store.authenticate(parallel.capability, 1_005);
    assert.equal(parallelPrincipal?.kind, "agent-input-registration");
    if (parallelPrincipal?.kind !== "agent-input-registration") return;
    assert.throws(
      () => store.exchange(
        parallelPrincipal,
        registration(store, parallelPrincipal, "B".repeat(43), 1_006),
        1_006,
      ),
      /source_already_registered/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("server challenges are one-shot, renewable, and exact to capability, pane, source, and credential generation", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-server-challenge-"));
  try {
    const store = new AgentInputCredentialStore(path.join(directory, "credentials.json"), {
      hashKey: "server-key", challengeTtlMs: 1_000, relayTtlMs: 10_000,
    });
    const issuePrincipal = (paneId: string, nowMs: number) => {
      const issued = store.issueRegistrationCapability({ ...context, paneId }, nowMs);
      const principal = store.authenticate(issued.capability, nowMs + 1);
      if (principal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
      return principal;
    };
    const principalA = issuePrincipal("pane-a", 1_000);
    const principalB = issuePrincipal("pane-b", 1_000);
    const challengeA = store.issueRuntimeChallenge(principalA, 1_002);
    const challengeB = store.issueRuntimeChallenge(principalB, 1_002);
    const bodyA = {
      instanceNonce: "A".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("A".repeat(43), challengeA, 1_003),
    };
    assert.throws(() => store.exchange(principalB, bodyA, 1_003), /runtime_attestation_invalid/,
      "a challenge for capability A cannot attest capability or pane B");
    const sourceA = store.exchange(principalA, bodyA, 1_003);
    if (sourceA.outcome !== "issued") throw new Error("source A unavailable");

    const bodyB = {
      instanceNonce: "B".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("B".repeat(43), challengeB, 1_003),
    };
    const sourceB = store.exchange(principalB, bodyB, 1_003);
    if (sourceB.outcome !== "issued") throw new Error("source B unavailable");
    let sourcePrincipalA = store.authenticate(sourceA.relaySecret, 1_004);
    const sourcePrincipalB = store.authenticate(sourceB.relaySecret, 1_004);
    if (sourcePrincipalA?.kind !== "agent-input-source" || sourcePrincipalB?.kind !== "agent-input-source") {
      throw new Error("source principal unavailable");
    }

    const lost = store.issueRuntimeChallenge(sourcePrincipalA, 1_005);
    const renewed = store.issueRuntimeChallenge(sourcePrincipalA, 1_006);
    const lostBody = {
      instanceNonce: "L".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("L".repeat(43), lost, 1_007),
    };
    assert.throws(() => store.refresh(sourcePrincipalA, lostBody, 1_007), /runtime_attestation_invalid/,
      "the earlier of concurrent or response-loss challenges is unusable after renewal");
    const renewedBody = {
      instanceNonce: "R".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("R".repeat(43), renewed, 1_007),
    };
    const rotatedA = store.refresh(sourcePrincipalA, renewedBody, 1_007);
    sourcePrincipalA = store.authenticate(rotatedA.relaySecret, 1_008);
    if (sourcePrincipalA?.kind !== "agent-input-source") throw new Error("rotated source unavailable");

    const challengeForA = store.issueRuntimeChallenge(sourcePrincipalA, 1_009);
    const crossSourceBody = {
      instanceNonce: "X".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("X".repeat(43), challengeForA, 1_010),
    };
    assert.throws(() => store.refresh(sourcePrincipalB, crossSourceBody, 1_010), /runtime_attestation_invalid/);
    const currentA = store.refresh(sourcePrincipalA, crossSourceBody, 1_010);
    const currentPrincipalA = store.authenticate(currentA.relaySecret, 1_011);
    if (currentPrincipalA?.kind !== "agent-input-source") throw new Error("current source unavailable");
    assert.throws(() => store.refresh(currentPrincipalA, crossSourceBody, 1_011), /runtime_attestation_invalid/,
      "a consumed challenge cannot be replayed by the replacement credential");

    const expiringPrincipal = issuePrincipal("pane-expired", 2_000);
    const expired = store.issueRuntimeChallenge(expiringPrincipal, 2_002);
    const expiredBody = {
      instanceNonce: "E".repeat(43), kind: "opencode" as const,
      runtimeAttestation: createOpenCodeRuntimeAttestation("E".repeat(43), expired, 2_003),
    };
    assert.throws(() => store.exchange(expiringPrincipal, expiredBody, expired.deadline), /runtime_attestation_invalid/);
    store.prune(expired.deadline);
    assert.equal(store.snapshot().challenges.length, 0, "expired challenges are removed by bounded cleanup");

    const persisted = fs.readFileSync(store.filePath, "utf8");
    for (const nonce of [challengeA.nonce, challengeB.nonce, lost.nonce, renewed.nonce, challengeForA.nonce, expired.nonce]) {
      assert.doesNotMatch(persisted, new RegExp(nonce));
    }
    const sanitized = store.source(sourceA.sourceId)?.runtimeAttestation as Record<string, unknown>;
    assert.equal("nonce" in sanitized, false);
    assert.equal("serverChallenge" in sanitized, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("capability and source expiry, unsupported versions, migrations, backup recovery, and future refusal fail closed", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-durable-"));
  const filePath = path.join(directory, "credentials.json");
  try {
    const store = new AgentInputCredentialStore(filePath, { hashKey: "server-key", capabilityTtlMs: 10, relayTtlMs: 20 });
    const expired = store.issueRegistrationCapability(context, 1_000);
    assert.equal(store.authenticate(expired.capability, 1_011), undefined);
    const valid = store.issueRegistrationCapability(context, 2_000);
    const principal = store.authenticate(valid.capability, 2_001);
    assert.equal(principal?.kind, "agent-input-registration");
    if (principal?.kind !== "agent-input-registration") return;
    assert.throws(() => store.exchange(principal, {
      ...registration(store, principal, "U".repeat(43), 2_002),
      runtimeAttestation: { ...registration(store, principal, "U".repeat(43), 2_002).runtimeAttestation, release: "future" },
    }, 2_002), /runtime_attestation_invalid/);
    const futureChallenge = store.issueRuntimeChallenge(principal, 2_001);
    assert.throws(() => store.exchange(principal, {
      instanceNonce: "T".repeat(43),
      kind: "opencode",
      runtimeAttestation: createOpenCodeRuntimeAttestation("T".repeat(43), futureChallenge, 20_000),
    }, 2_002), /runtime_attestation_invalid/, "future-dated runtime evidence is not fresh");

    await store.whenDurable();
    const envelope = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const legacyHash = { salt: "00".repeat(16), digest: "00".repeat(32) };
    const migrationPath = path.join(directory, "migration.json");
    fs.writeFileSync(migrationPath, JSON.stringify({
      schemaVersion: 0,
      capabilities: envelope.capabilities.map(({ verifier: _verifier, ...value }: any) => ({ ...value, hash: legacyHash })),
      sources: envelope.sources.map(({ secretVerifier: _verifier, runtimeAttestation: _attestation,
        runtimeReady: _runtimeReady, diagnostic: _diagnostic, ...value }: any) => ({
        ...value, pluginVersion: "1.18.9", sdkVersion: "1.18.9",
        compatibilityFingerprint: "legacy", secretHash: legacyHash,
      })),
    }), { mode: 0o600 });
    const migrated = new AgentInputCredentialStore(migrationPath, { hashKey: "server-key" });
    assert.equal(JSON.parse(fs.readFileSync(migrationPath, "utf8")).schemaVersion,
      CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assert.ok(migrated.snapshot().sources.every((source) => source.revokedAt !== undefined));

    store.issueRegistrationCapability(context, 3_000);
    await store.whenDurable();
    store.issueRegistrationCapability(context, 3_001);
    await store.whenDurable();
    fs.writeFileSync(filePath, "{broken", { mode: 0o600 });
    const recovered = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
    assert.ok(recovered.snapshot().capabilities.length >= 1);

    const futurePath = path.join(directory, "future.json");
    const future = `${JSON.stringify({ schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION + 1 })}\n`;
    fs.writeFileSync(futurePath, future, { mode: 0o600 });
    assert.throws(() => new AgentInputCredentialStore(futurePath, { hashKey: "key" }), UnsupportedAgentInputCredentialVersionError);
    assert.equal(fs.readFileSync(futurePath, "utf8"), future);

    let fail = false;
    const atomicPath = path.join(directory, "atomic.json");
    const atomic = new AgentInputCredentialStore(atomicPath, {
      hashKey: "server-key",
      beforeRename: () => { if (fail) throw new Error("injected"); },
    });
    fail = true;
    const unpersisted = atomic.issueRegistrationCapability(context);
    await assert.rejects(atomic.whenDurable(), /injected/);
    assert.equal(JSON.parse(fs.readFileSync(atomicPath, "utf8")).capabilities.length, 0, "a failed write never lands partially");
    assert.deepEqual(fs.readdirSync(directory).filter((entry) => entry.startsWith("atomic.json.") && entry.includes(".tmp")), []);
    const restartedAtomic = new AgentInputCredentialStore(atomicPath, { hashKey: "server-key" });
    assert.equal(restartedAtomic.authenticate(unpersisted.capability), undefined, "an unpersisted grant fails closed after a restart");
    restartedAtomic.dispose();
    fail = false;
    atomic.dispose();
    assert.equal(JSON.parse(fs.readFileSync(atomicPath, "utf8")).capabilities.length, 1, "shutdown flushes the pending grant");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("credential store refuses unsafe parents and symlinks", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-security-"));
  try {
    setDirectoryPrivate(directory, false);
    assert.throws(() => new AgentInputCredentialStore(path.join(directory, "credentials.json"), { hashKey: "key" }), /owner-only/);
    setDirectoryPrivate(directory, true);
    if (process.platform === "win32") {
      const target = path.join(directory, "target-directory");
      fs.mkdirSync(target);
      const link = path.join(directory, "junction");
      fs.symlinkSync(target, link, "junction");
      assert.throws(() => new AgentInputCredentialStore(path.join(link, "credentials.json"), { hashKey: "key" }), /symlinks/);
      return;
    }
    const target = path.join(directory, "target.json");
    fs.writeFileSync(target, "{}", { mode: 0o600 });
    const link = path.join(directory, "link.json");
    fs.symlinkSync(target, link);
    assert.throws(() => new AgentInputCredentialStore(link, { hashKey: "key" }), /non-symlink/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("schema-2 pre-attestation capabilities and sources migrate disabled and require a fresh pane", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v2-"));
  const currentPath = path.join(directory, "current.json");
  const migrationPath = path.join(directory, "migration.json");
  try {
    const current = new AgentInputCredentialStore(currentPath, { hashKey: "server-key" });
    const capability = current.issueRegistrationCapability(context, 1_000);
    const principal = current.authenticate(capability.capability, 1_001);
    if (principal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = current.exchange(principal, registration(current, principal, "V".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    const envelope = current.snapshot();
    const inconsistentPath = path.join(directory, "inconsistent-current.json");
    fs.writeFileSync(inconsistentPath, `${JSON.stringify({
      ...envelope,
      sources: envelope.sources.map(({ runtimeAttestation: _attestation, ...source }) => source),
    })}\n`, { mode: 0o600 });
    assert.throws(() => new AgentInputCredentialStore(inconsistentPath, { hashKey: "server-key" }),
      /credential store is invalid/, "current schema cannot load a ready source without its attestation");
    fs.writeFileSync(migrationPath, `${JSON.stringify({
      schemaVersion: 2,
      capabilities: envelope.capabilities,
      sources: envelope.sources.map(({ runtimeAttestation: _attestation, runtimeReady: _ready,
        diagnostic: _diagnostic, ...source }) => ({ ...source, pluginVersion: "1.18.9", sdkVersion: "1.18.9",
        compatibilityFingerprint: "legacy-package-authority" })),
      capabilityTombstones: envelope.capabilityTombstones,
    })}\n`, { mode: 0o600 });
    const migrated = new AgentInputCredentialStore(migrationPath, { hashKey: "server-key" });
    const snapshot = migrated.snapshot();
    assert.equal(snapshot.schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assert.ok(snapshot.capabilities.every((item) => item.usedAt !== undefined));
    assert.ok(snapshot.sources.every((source) => source.revokedAt !== undefined
      && !source.runtimeReady && !source.supported && source.diagnostic === "attestation_required"));
    assert.equal(migrated.authenticate(capability.capability, 1_003), undefined);
    assert.equal(migrated.authenticate(exchange.relaySecret, 1_003), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("authentic parent schema-3 primary migrates with only source refresh authority", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v3-"));
  const migrationPath = path.join(directory, "migration.json");
  try {
    fs.writeFileSync(migrationPath, schema3Fixture, { mode: 0o600 });

    const migrated = new AgentInputCredentialStore(migrationPath, { hashKey: "schema3-fixture-key" });
    assert.equal(migrated.snapshot().schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assertPrivateFile(migrationPath);
    assert.equal(migrated.authenticate(schema3UnusedCapability, 1_003), undefined,
      "unexchanged schema-3 registration capability must not survive the challenge boundary");
    const disabled = migrated.source(schema3SourceId)!;
    assert.equal(disabled.runtimeReady, false);
    assert.equal(disabled.supported, false);
    assert.equal(disabled.diagnostic, "attestation_required");
    assert.equal(disabled.runtimeAttestation, undefined);
    const principal = migrated.authenticate(schema3RelaySecret, 1_003);
    if (principal?.kind !== "agent-input-source") throw new Error("migration lost refresh authority");
    const refreshed = migrated.refresh(principal, registration(migrated, principal, "N".repeat(43), 1_004), 1_004);
    assert.equal(migrated.authenticate(schema3RelaySecret, 1_005), undefined);
    assert.equal(migrated.authenticate(refreshed.relaySecret, 1_005)?.kind, "agent-input-source");
    const ready = migrated.source(schema3SourceId)!;
    assert.equal(ready.runtimeReady, true);
    assert.equal(ready.supported, true);
    assert.equal("nonce" in (ready.runtimeAttestation as Record<string, unknown>), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("schema-4 injected-client health evidence migrates to source-authenticated serverUrl reattestation", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v4-"));
  const seedPath = path.join(directory, "seed.json");
  const migrationPath = path.join(directory, "migration.json");
  try {
    const seed = new AgentInputCredentialStore(seedPath, { hashKey: "server-key", relayTtlMs: 10_000 });
    const capability = seed.issueRegistrationCapability(context, 1_000);
    const registrationPrincipal = seed.authenticate(capability.capability, 1_001);
    if (registrationPrincipal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = seed.exchange(registrationPrincipal,
      registration(seed, registrationPrincipal, "V".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    const current = seed.snapshot();
    const old = {
      ...current,
      schemaVersion: 4,
      sources: current.sources.map((source) => ({
        ...source,
        runtimeAttestation: {
          type: "runtime_attestation",
          handshakeSchema: 2,
          observedAt: 1_002,
          contractDigest: "e40431c973b2be0db6ffe684669e3fe2cfd03477203bae08015d2a6736452334",
          compatibilityFingerprint: "opencode-question-occurrence-stream-v5-server-challenge-1.18.9",
          eventEnvelope: "legacy-properties",
          release: "1.18.9",
          health: { called: true, outcome: "ok", status: 200, healthy: true, release: "1.18.9" },
          capabilities: { globalHealth: true, questionList: true, questionReply: true, sessionGet: true },
          diagnostic: "ok",
        },
      })),
    };
    fs.writeFileSync(migrationPath, `${JSON.stringify(old)}\n`, { mode: 0o600 });

    const migrated = new AgentInputCredentialStore(migrationPath, { hashKey: "server-key", relayTtlMs: 10_000 });
    assert.equal(migrated.snapshot().schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    const disabled = migrated.source(exchange.sourceId)!;
    assert.equal(disabled.runtimeReady, false);
    assert.equal(disabled.supported, false);
    assert.equal(disabled.diagnostic, "attestation_required");
    assert.equal(disabled.runtimeAttestation, undefined);
    const sourcePrincipal = migrated.authenticate(exchange.relaySecret, 1_003);
    if (sourcePrincipal?.kind !== "agent-input-source") throw new Error("migration lost refresh authority");
    const refreshed = migrated.refresh(sourcePrincipal,
      registration(migrated, sourcePrincipal, "W".repeat(43), 1_004), 1_004);
    assert.equal(migrated.authenticate(refreshed.relaySecret, 1_005)?.kind, "agent-input-source");
    const ready = migrated.source(exchange.sourceId)!;
    assert.equal(ready.runtimeReady, true);
    assert.equal(ready.runtimeAttestation?.health.source, "plugin.injectedTransport:/global/health");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("schema-5 serverUrl health evidence migrates to injected-transport reattestation", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v5-"));
  const seedPath = path.join(directory, "seed.json");
  const migrationPath = path.join(directory, "migration.json");
  try {
    const seed = new AgentInputCredentialStore(seedPath, { hashKey: "server-key", relayTtlMs: 10_000 });
    const capability = seed.issueRegistrationCapability(context, 1_000);
    const registrationPrincipal = seed.authenticate(capability.capability, 1_001);
    if (registrationPrincipal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = seed.exchange(registrationPrincipal,
      registration(seed, registrationPrincipal, "V".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    const current = seed.snapshot();
    const old = {
      ...current,
      schemaVersion: 5,
      sources: current.sources.map((source) => ({
        ...source,
        runtimeAttestation: {
          type: "runtime_attestation",
          handshakeSchema: 3,
          observedAt: 1_002,
          contractDigest: "eedf100f6c031ef0695eaf110d943d0493154fd729a3e74475c5b95ee7f554be",
          compatibilityFingerprint: "opencode-question-occurrence-stream-v7-dedicated-v2-client-plugin.serverUrl:/global/health-server-challenge-1.18.9",
          eventEnvelope: "legacy-properties",
          release: "1.18.9",
          health: { source: "plugin.serverUrl:/global/health", called: true, outcome: "ok",
            status: 200, healthy: true, release: "1.18.9" },
          capabilities: { questionList: true, questionReply: true, sessionGet: true },
          diagnostic: "ok",
        },
      })),
    };
    fs.writeFileSync(migrationPath, `${JSON.stringify(old)}\n`, { mode: 0o600 });

    const migrated = new AgentInputCredentialStore(migrationPath, { hashKey: "server-key", relayTtlMs: 10_000 });
    assert.equal(migrated.snapshot().schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    const disabled = migrated.source(exchange.sourceId)!;
    assert.equal(disabled.runtimeReady, false);
    assert.equal(disabled.supported, false);
    assert.equal(disabled.diagnostic, "attestation_required");
    assert.equal(disabled.runtimeAttestation, undefined);
    const sourcePrincipal = migrated.authenticate(exchange.relaySecret, 1_003);
    if (sourcePrincipal?.kind !== "agent-input-source") throw new Error("migration lost refresh authority");
    const refreshed = migrated.refresh(sourcePrincipal,
      registration(migrated, sourcePrincipal, "W".repeat(43), 1_004), 1_004);
    assert.equal(migrated.authenticate(refreshed.relaySecret, 1_005)?.kind, "agent-input-source");
    assert.equal(migrated.source(exchange.sourceId)?.runtimeAttestation?.health.source,
      "plugin.injectedTransport:/global/health");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("schema-6 credentials without live session bindings migrate revoked", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v6-binding-"));
  const filePath = path.join(directory, "credentials.json");
  try {
    const store = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
    const capability = store.issueRegistrationCapability(context);
    const principal = store.authenticate(capability.capability);
    if (principal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const now = Date.now();
    const exchange = store.exchange(principal, registration(store, principal, "S".repeat(43), now), now);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    store.dispose();
    const legacy = JSON.parse(fs.readFileSync(filePath, "utf8"));
    legacy.schemaVersion = 6;
    fs.writeFileSync(filePath, `${JSON.stringify(legacy)}\n`, { mode: 0o600 });
    const migrated = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
    assert.equal(migrated.snapshot().schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assert.equal(migrated.authenticate(capability.capability), undefined);
    assert.equal(migrated.authenticate(exchange.relaySecret), undefined);
    assert.ok(migrated.snapshot().sources.every((source) => source.revokedAt !== undefined));
    assert.deepEqual(migrated.snapshot().challenges, []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("authentic parent schema-3 backup recovery revokes all recovered authority", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v3-backup-"));
  const migrationPath = path.join(directory, "migration.json");
  try {
    fs.writeFileSync(migrationPath, "{broken", { mode: 0o600 });
    fs.writeFileSync(`${migrationPath}.bak`, schema3Fixture, { mode: 0o600 });
    const recovered = new AgentInputCredentialStore(migrationPath, { hashKey: "schema3-fixture-key" });
    const persisted = JSON.parse(fs.readFileSync(migrationPath, "utf8"));
    assert.equal(persisted.schemaVersion, CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION);
    assertPrivateFile(migrationPath);
    assert.equal(recovered.authenticate(schema3UnusedCapability, 1_003), undefined);
    assert.equal(recovered.authenticate(schema3RelaySecret, 1_003), undefined);
    assert.equal(recovered.source(schema3SourceId)?.diagnostic, "recovery_invalidated");
    assert.ok(recovered.snapshot().sources.every((source) => source.revokedAt !== undefined));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("schema-3 malformed attestation is rejected and future primary refuses valid backup fallback", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-v3-invalid-"));
  try {
    const malformedPath = path.join(directory, "malformed.json");
    const malformed = JSON.parse(schema3Fixture);
    malformed.sources[0].runtimeAttestation.handshakeSchema = 2;
    const malformedBytes = `${JSON.stringify(malformed)}\n`;
    fs.writeFileSync(malformedPath, malformedBytes, { mode: 0o600 });
    assert.throws(() => new AgentInputCredentialStore(malformedPath, { hashKey: "schema3-fixture-key" }),
      /credential store is invalid/);
    assert.equal(fs.readFileSync(malformedPath, "utf8"), malformedBytes);

    const futurePath = path.join(directory, "future.json");
    const futureBytes = `${JSON.stringify({ schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION + 1, preserve: true })}\n`;
    fs.writeFileSync(futurePath, futureBytes, { mode: 0o600 });
    fs.writeFileSync(`${futurePath}.bak`, schema3Fixture, { mode: 0o600 });
    assert.throws(() => new AgentInputCredentialStore(futurePath, { hashKey: "schema3-fixture-key" }),
      UnsupportedAgentInputCredentialVersionError);
    assert.equal(fs.readFileSync(futurePath, "utf8"), futureBytes);
    assert.equal(fs.readFileSync(`${futurePath}.bak`, "utf8"), schema3Fixture);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("record-id HMAC authentication keeps malformed bearer floods off the event-loop scrypt path", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-flood-"));
  try {
    const store = new AgentInputCredentialStore(path.join(directory, "credentials.json"), { hashKey: "server-key" });
    let timerFired = false;
    const timer = setTimeout(() => { timerFired = true; }, 0);
    for (let index = 0; index < 10_000; index += 1) {
      assert.equal(store.authenticate(`ais_00000000-0000-4000-8000-${String(index).padStart(12, "0")}.${"x".repeat(43)}`), undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    clearTimeout(timer);
    assert.equal(timerFired, true);
    assert.doesNotMatch(fs.readFileSync(new URL("../src/server/agent-input-credential-store.ts", import.meta.url), "utf8"), /scryptSync|dummyHash/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("credential rotation and revoke fsync directory rename boundaries and fail closed after an unacknowledged primary fsync", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-directory-fsync-"));
  const filePath = path.join(directory, "credentials.json");
  try {
    const events: string[] = [];
    const store = new AgentInputCredentialStore(filePath, {
      hashKey: "server-key",
      directoryFsync: (syncedDirectory, target) => {
        assert.equal(syncedDirectory, directory);
        assert.ok(fs.existsSync(target === "backup" ? `${filePath}.bak` : filePath));
        events.push(target);
      },
    });
    assert.deepEqual(events, ["primary"]);
    const capability = store.issueRegistrationCapability(context, 1_000);
    const registrationPrincipal = store.authenticate(capability.capability, 1_001);
    if (registrationPrincipal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = store.exchange(registrationPrincipal, registration(store, registrationPrincipal, "N".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    const principal = store.authenticate(exchange.relaySecret, 1_003);
    if (principal?.kind !== "agent-input-source") throw new Error("principal unavailable");
    const refreshInput = registration(store, principal, "R".repeat(43), 1_004);
    events.length = 0;
    const refreshed = store.refresh(principal, refreshInput, 1_004);
    await store.whenDurable();
    assert.deepEqual(events, ["backup", "primary"], "rotation fsyncs the backup and primary directory entries");
    events.length = 0;
    assert.equal(store.revoke(exchange.sourceId, 1_005), true);
    await store.whenDurable();
    assert.deepEqual(events, ["backup", "primary"], "revoke fsyncs the backup and primary directory entries");
    assert.equal(store.authenticate(refreshed.relaySecret, 1_006), undefined);

    const faultPath = path.join(directory, "fault-credentials.json");
    let failPrimarySync = false;
    const faulted = new AgentInputCredentialStore(faultPath, {
      hashKey: "server-key",
      directoryFsync: (_syncedDirectory, target) => {
        if (failPrimarySync && target === "primary") {
          assert.equal(JSON.parse(fs.readFileSync(faultPath, "utf8")).sources[0].credentialGeneration, 2,
            "credential rotation rename precedes its directory fsync");
          throw new Error("injected-directory-fsync");
        }
      },
    });
    const faultCapability = faulted.issueRegistrationCapability(context, 2_000);
    const faultRegistration = faulted.authenticate(faultCapability.capability, 2_001);
    if (faultRegistration?.kind !== "agent-input-registration") throw new Error("fault registration unavailable");
    const faultExchange = faulted.exchange(faultRegistration, registration(faulted, faultRegistration, "F".repeat(43), 2_002), 2_002);
    if (faultExchange.outcome !== "issued") throw new Error("fault source unavailable");
    const faultPrincipal = faulted.authenticate(faultExchange.relaySecret, 2_003);
    if (faultPrincipal?.kind !== "agent-input-source") throw new Error("fault principal unavailable");
    const faultRefreshInput = registration(faulted, faultPrincipal, "R".repeat(43), 2_004);
    await faulted.whenDurable();
    failPrimarySync = true;
    faulted.refresh(faultPrincipal, faultRefreshInput, 2_004);
    await assert.rejects(faulted.whenDurable(), /injected-directory-fsync/,
      "the refresh route never discloses a rotation whose directory entry is unacknowledged");
    assert.equal(faulted.authenticate(faultExchange.relaySecret, 2_005), undefined,
      "the old secret is retired in memory at once");
    failPrimarySync = false;
    faulted.dispose();
    const restarted = new AgentInputCredentialStore(faultPath, { hashKey: "server-key" });
    assert.equal(restarted.snapshot().sources[0].credentialGeneration, 2);
    assert.equal(restarted.authenticate(faultExchange.relaySecret, 2_005), undefined,
      "restart fails closed because the unreturned rotated plaintext cannot be reconstructed");

    fs.writeFileSync(filePath, "{broken", { mode: 0o600 });
    events.length = 0;
    new AgentInputCredentialStore(filePath, {
      hashKey: "server-key",
      directoryFsync: (_syncedDirectory, target) => events.push(target),
    });
    assert.deepEqual(events, ["quarantine", "primary"], "recovery fsyncs both quarantine and restored-primary renames");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("backup recovery invalidates pre-refresh, pre-revoke, and pre-exchange authority before authentication", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-monotonic-recovery-"));
  try {
    const createSource = async (name: string) => {
      const filePath = path.join(directory, `${name}.json`);
      const store = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
      const capability = store.issueRegistrationCapability(context, 1_000);
      const registrationPrincipal = store.authenticate(capability.capability, 1_001);
      if (registrationPrincipal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
      const exchange = store.exchange(registrationPrincipal,
        registration(store, registrationPrincipal, "N".repeat(42) + name[0], 1_002), 1_002);
      if (exchange.outcome !== "issued") throw new Error("source unavailable");
      // The register route discloses the relay secret only after this.
      await store.whenDurable();
      const principal = store.authenticate(exchange.relaySecret, 1_003);
      if (principal?.kind !== "agent-input-source") throw new Error("principal unavailable");
      return { filePath, store, capability, exchange, principal };
    };

    const exchanged = await createSource("exchange");
    fs.writeFileSync(exchanged.filePath, "{broken", { mode: 0o600 });
    const recoveredExchange = new AgentInputCredentialStore(exchanged.filePath, { hashKey: "server-key" });
    assert.equal(recoveredExchange.authenticate(exchanged.capability.capability, 1_004), undefined);
    assert.equal(recoveredExchange.authenticate(exchanged.exchange.relaySecret, 1_004), undefined);
    assert.ok(recoveredExchange.snapshot().capabilities.every((item) => item.usedAt !== undefined));
    assert.ok(recoveredExchange.snapshot().sources.every((item) => item.revokedAt !== undefined));

    const refreshed = await createSource("refresh");
    const rotated = refreshed.store.refresh(refreshed.principal,
      registration(refreshed.store, refreshed.principal, "R".repeat(43), 1_004), 1_004);
    await refreshed.store.whenDurable();
    fs.writeFileSync(refreshed.filePath, "{broken", { mode: 0o600 });
    const recoveredRefresh = new AgentInputCredentialStore(refreshed.filePath, { hashKey: "server-key" });
    assert.equal(recoveredRefresh.authenticate(refreshed.exchange.relaySecret, 1_005), undefined);
    assert.equal(recoveredRefresh.authenticate(rotated.relaySecret, 1_005), undefined);
    assert.ok(recoveredRefresh.snapshot().sources.every((item) => item.revokedAt !== undefined));

    const revoked = await createSource("revoke");
    revoked.store.revoke(revoked.exchange.sourceId, 1_004);
    await revoked.store.whenDurable();
    fs.writeFileSync(revoked.filePath, "{broken", { mode: 0o600 });
    const recoveredRevoke = new AgentInputCredentialStore(revoked.filePath, { hashKey: "server-key" });
    assert.equal(recoveredRevoke.authenticate(revoked.exchange.relaySecret, 1_005), undefined);
    assert.ok(recoveredRevoke.snapshot().sources.every((item) => item.revokedAt !== undefined));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("retired source records compact without allowing an old source ID or credential to return", () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-retirement-"));
  try {
    const store = new AgentInputCredentialStore(path.join(directory, "credentials.json"), { hashKey: "server-key" });
    const issue = (nonce: string, nowMs: number) => {
      const capability = store.issueRegistrationCapability(context, nowMs);
      const principal = store.authenticate(capability.capability, nowMs + 1);
      if (principal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
      const runtimeNonce = nonce.slice(0, 1).toUpperCase().padEnd(43, "N");
      const exchange = store.exchange(principal, registration(store, principal, runtimeNonce, nowMs + 2), nowMs + 2);
      if (exchange.outcome !== "issued") throw new Error("source unavailable");
      return exchange;
    };
    const old = issue("old", 1_000);
    assert.equal(store.revoke(old.sourceId, 2_000), true);
    store.prune(31 * 24 * 60 * 60 * 1_000);
    assert.equal(store.source(old.sourceId), undefined);
    assert.equal(store.authenticate(old.relaySecret, 31 * 24 * 60 * 60 * 1_000), undefined);
    const current = issue("current", 31 * 24 * 60 * 60 * 1_000 + 1_000);
    assert.notEqual(current.sourceId, old.sourceId);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("credential commits never fsync on the event loop and are durable once whenDurable resolves", async (context_) => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-background-"));
  const filePath = path.join(directory, "credentials.json");
  const store = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
  try {
    const blockingCalls: string[] = [];
    for (const name of ["fsyncSync", "copyFileSync", "writeFileSync"] as const) {
      const original = fs[name] as (...args: unknown[]) => unknown;
      context_.mock.method(fs, name, (...args: unknown[]) => {
        blockingCalls.push(name);
        return original(...args);
      });
    }
    const capability = store.issueRegistrationCapability(context, 1_000);
    const principal = store.authenticate(capability.capability, 1_001);
    if (principal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = store.exchange(principal, registration(store, principal, "B".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    await store.whenDurable();
    const persisted = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(persisted.sources.length, 1);
    assert.equal(persisted.sources[0].id, exchange.sourceId);
    const backup = JSON.parse(fs.readFileSync(`${filePath}.bak`, "utf8"));
    assert.ok(backup.capabilities.length <= persisted.capabilities.length);

    const source = store.authenticate(exchange.relaySecret, 1_003);
    if (source?.kind !== "agent-input-source") throw new Error("source principal unavailable");
    const refreshed = store.refresh(source, registration(store, source, "C".repeat(43), 1_004), 1_004);
    assert.equal(store.authenticate(exchange.relaySecret, 1_005), undefined, "rotation retires the old secret in memory at once");
    await store.whenDurable();
    assert.equal(JSON.parse(fs.readFileSync(filePath, "utf8")).sources[0].credentialGeneration, refreshed.credentialGeneration);
    context_.mock.restoreAll();
    assert.deepEqual(blockingCalls, []);
  } finally {
    store.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a refresh whose write fails rolls back so the current credential keeps working", async () => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-input-auth-refresh-rollback-"));
  const filePath = path.join(directory, "credentials.json");
  let fail = false;
  const store = new AgentInputCredentialStore(filePath, {
    hashKey: "server-key",
    beforeRename: () => { if (fail) throw Object.assign(new Error("injected-refresh-write"), { code: "EIO" }); },
  });
  try {
    const capability = store.issueRegistrationCapability(context, 1_000);
    const registrationPrincipal = store.authenticate(capability.capability, 1_001);
    if (registrationPrincipal?.kind !== "agent-input-registration") throw new Error("registration unavailable");
    const exchange = store.exchange(registrationPrincipal, registration(store, registrationPrincipal, "K".repeat(43), 1_002), 1_002);
    if (exchange.outcome !== "issued") throw new Error("source unavailable");
    await store.whenDurable();
    const principal = store.authenticate(exchange.relaySecret, 1_003);
    if (principal?.kind !== "agent-input-source") throw new Error("principal unavailable");

    fail = true;
    await assert.rejects(store.refreshDurably(principal, registration(store, principal, "L".repeat(43), 1_004), 1_004),
      /injected-refresh-write/);
    const retained = store.authenticate(exchange.relaySecret, 1_005);
    assert.equal(retained?.kind, "agent-input-source", "the undisclosed rotation is rolled back");
    fail = false;
    store.dispose();
    const restarted = new AgentInputCredentialStore(filePath, { hashKey: "server-key" });
    assert.equal(restarted.authenticate(exchange.relaySecret, 1_006)?.kind, "agent-input-source",
      "the rolled-back credential is what reaches disk");
    restarted.dispose();
  } finally {
    store.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
