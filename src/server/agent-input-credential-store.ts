import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { DurableFileWriter, WriteBehindFile } from "./durable-file.js";
import { hasPrivatePermissions } from "./private-permissions.js";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { StateStore } from "./state.js";
import {
  isSupportedOpenCodeRuntimeAttestation,
  openCodeRuntimeAttestationSchema,
  sanitizeOpenCodeRuntimeAttestation,
  sanitizedOpenCodeRuntimeAttestationSchema,
  type OpenCodeServerChallenge,
  type OpenCodeRuntimeAttestation,
} from "./opencode-question-contract.js";

export const CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION = 8;
export const DEFAULT_AGENT_INPUT_CAPABILITY_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_AGENT_INPUT_RELAY_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_INPUT_CHALLENGE_TTL_MS = 15_000;
export const DEFAULT_AGENT_INPUT_SOURCE_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_INPUT_CREDENTIAL_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export const agentInputCredentialStorePathOverride = (): string | undefined => {
  if (process.env.WMUX_AGENT_INPUT_CREDENTIAL_STORE_PATH) {
    return process.env.WMUX_AGENT_INPUT_CREDENTIAL_STORE_PATH;
  }
  if (process.env.WMUX_PANE_ID || process.env.WMUX_AGENT_INPUT_CAPABILITY_PATH) {
    return undefined;
  }
  return process.env.WMUX_AGENT_INPUT_CREDENTIAL_PATH;
};

const defaultPath = (): string =>
  agentInputCredentialStorePathOverride()
  ?? path.join(os.homedir(), ".wmux", "agent-input-credentials.json");

const value = (max = 256) => z.string().min(1).max(max);
const contextSchema = z.object({
  workspaceId: value(),
  tabId: value(),
  paneId: value(),
  machineId: value().optional(),
  sourceKind: z.literal("opencode"),
  backendId: z.enum(["raw-pty", "durable-multiplexer", "windows-agent"]).optional(),
  sessionIncarnation: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  endpointFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict().refine((context) => {
  const bindings = [context.backendId, context.sessionIncarnation, context.endpointFingerprint];
  return bindings.every((value) => value === undefined) || bindings.every((value) => value !== undefined);
}, "incomplete agent input session binding");
const legacyHashSchema = z.object({
  salt: z.string().regex(/^[a-f0-9]{32}$/),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const verifierSchema = z.object({
  kind: z.literal("hmac-sha256"),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const capabilitySchema = z.object({
  id: z.string().uuid(),
  verifier: verifierSchema,
  context: contextSchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  usedAt: z.number().int().nonnegative().optional(),
  exchangeNonce: value().optional(),
  sourceId: value().optional(),
  exchangeRequestVerifier: verifierSchema.optional(),
}).strict();
const attestationlessSourceFields = {
  id: value(),
  credentialId: z.string().uuid(),
  credentialGeneration: z.number().int().positive(),
  context: contextSchema,
  instanceNonce: value(),
  pluginVersion: value(64),
  sdkVersion: value(64),
  compatibilityFingerprint: value(256),
  supported: z.boolean(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  refreshedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
};
const sourceSchema = z.object({
  id: value(),
  credentialId: z.string().uuid(),
  secretVerifier: verifierSchema,
  credentialGeneration: z.number().int().positive(),
  context: contextSchema,
  instanceNonce: value(),
  runtimeAttestation: sanitizedOpenCodeRuntimeAttestationSchema.optional(),
  runtimeReady: z.boolean(),
  supported: z.boolean(),
  diagnostic: z.enum(["runtime_ready", "attestation_required", "recovery_invalidated"]),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  refreshedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
}).strict().superRefine((source, ctx) => {
  const ready = source.runtimeReady && source.supported
    && source.diagnostic === "runtime_ready" && source.runtimeAttestation !== undefined;
  const disabled = !source.runtimeReady && !source.supported && source.diagnostic !== "runtime_ready";
  if (!ready && !disabled) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "inconsistent runtime attestation state" });
  }
});
const sourceV2Schema = z.object({ ...attestationlessSourceFields, secretVerifier: verifierSchema }).strict();
// Credential schema 3 was written by handshake schema 1. Keep its persisted
// shape independent of the current challenge-bound wire contract.
const historicalRuntimeAttestationV1Schema = z.object({
  type: z.literal("runtime_attestation"),
  handshakeSchema: z.literal(1),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  challengeIssuedAt: z.number().int().nonnegative(),
  challengeDeadline: z.number().int().positive(),
  observedAt: z.number().int().nonnegative(),
  contractDigest: z.string().regex(/^[a-f0-9]{64}$/),
  compatibilityFingerprint: z.string().min(1).max(256),
  eventEnvelope: z.string().min(1).max(64),
  release: z.string().max(64),
  health: z.object({
    called: z.boolean(),
    outcome: z.enum(["ok", "missing", "timeout", "error", "malformed", "release_mismatch"]),
    status: z.number().int().min(0).max(999),
    healthy: z.boolean(),
    release: z.string().max(64),
  }).strict(),
  capabilities: z.object({
    globalHealth: z.boolean(),
    questionList: z.boolean(),
    questionReply: z.boolean(),
    sessionGet: z.boolean(),
  }).strict(),
  diagnostic: z.enum([
    "ok",
    "health_method_missing",
    "health_timeout",
    "health_error",
    "health_malformed",
    "health_release_mismatch",
    "client_method_missing",
  ]),
}).strict();
const sourceV3Schema = z.object({
  id: value(),
  credentialId: z.string().uuid(),
  secretVerifier: verifierSchema,
  credentialGeneration: z.number().int().positive(),
  context: contextSchema,
  instanceNonce: value(),
  runtimeAttestation: historicalRuntimeAttestationV1Schema.optional(),
  runtimeReady: z.boolean(),
  supported: z.boolean(),
  diagnostic: z.enum(["runtime_ready", "attestation_required", "recovery_invalidated"]),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  refreshedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
}).strict().superRefine((source, ctx) => {
  const ready = source.runtimeReady && source.supported
    && source.diagnostic === "runtime_ready" && source.runtimeAttestation !== undefined;
  const disabled = !source.runtimeReady && !source.supported && source.diagnostic !== "runtime_ready";
  if (!ready && !disabled) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "inconsistent runtime attestation state" });
  }
});
// Credential schema 4 stored the challenge-bound injected-client health
// evidence. Preserve only its source credential while requiring the new
// plugin.serverUrl health probe before readiness.
const historicalSanitizedRuntimeAttestationV2Schema = z.object({
  type: z.literal("runtime_attestation"),
  handshakeSchema: z.literal(2),
  observedAt: z.number().int().nonnegative(),
  contractDigest: z.string().regex(/^[a-f0-9]{64}$/),
  compatibilityFingerprint: z.string().min(1).max(256),
  eventEnvelope: z.string().min(1).max(64),
  release: z.string().max(64),
  health: z.object({
    called: z.boolean(),
    outcome: z.enum(["ok", "missing", "timeout", "error", "malformed", "release_mismatch"]),
    status: z.number().int().min(0).max(999),
    healthy: z.boolean(),
    release: z.string().max(64),
  }).strict(),
  capabilities: z.object({
    globalHealth: z.boolean(),
    questionList: z.boolean(),
    questionReply: z.boolean(),
    sessionGet: z.boolean(),
  }).strict(),
  diagnostic: z.enum([
    "ok",
    "health_method_missing",
    "health_timeout",
    "health_error",
    "health_malformed",
    "health_release_mismatch",
    "client_method_missing",
  ]),
}).strict();
const sourceV4Schema = z.object({
  id: value(),
  credentialId: z.string().uuid(),
  secretVerifier: verifierSchema,
  credentialGeneration: z.number().int().positive(),
  context: contextSchema,
  instanceNonce: value(),
  runtimeAttestation: historicalSanitizedRuntimeAttestationV2Schema.optional(),
  runtimeReady: z.boolean(),
  supported: z.boolean(),
  diagnostic: z.enum(["runtime_ready", "attestation_required", "recovery_invalidated"]),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  refreshedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
}).strict().superRefine((source, ctx) => {
  const ready = source.runtimeReady && source.supported
    && source.diagnostic === "runtime_ready" && source.runtimeAttestation !== undefined;
  const disabled = !source.runtimeReady && !source.supported && source.diagnostic !== "runtime_ready";
  if (!ready && !disabled) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "inconsistent runtime attestation state" });
  }
});
// Credential schema 5 stored handshake-schema-3 serverUrl health evidence.
// Preserve source refresh authority, but require the pinned injected transport
// contract to attest again before structured handling resumes.
const historicalSanitizedRuntimeAttestationV3Schema = z.object({
  type: z.literal("runtime_attestation"),
  handshakeSchema: z.literal(3),
  observedAt: z.number().int().nonnegative(),
  contractDigest: z.string().regex(/^[a-f0-9]{64}$/),
  compatibilityFingerprint: z.string().min(1).max(256),
  eventEnvelope: z.string().min(1).max(64),
  release: z.string().max(64),
  health: z.object({
    source: z.literal("plugin.serverUrl:/global/health"),
    called: z.boolean(),
    outcome: z.enum([
      "ok", "server_url_missing", "server_url_invalid", "timeout", "network_error", "redirect", "status",
      "body_too_large", "json_invalid", "shape_invalid", "release_mismatch",
    ]),
    status: z.number().int().min(0).max(999),
    healthy: z.boolean(),
    release: z.string().max(64),
  }).strict(),
  capabilities: z.object({
    questionList: z.boolean(),
    questionReply: z.boolean(),
    sessionGet: z.boolean(),
  }).strict(),
  diagnostic: z.enum([
    "ok", "server_url_missing", "server_url_invalid", "health_timeout", "health_network_error",
    "health_redirect", "health_status", "health_body_too_large", "health_json_invalid", "health_shape_invalid",
    "health_release_mismatch", "v2_client_import_error", "v2_client_construction_error", "client_method_missing",
  ]),
}).strict();
const sourceV5Schema = z.object({
  id: value(),
  credentialId: z.string().uuid(),
  secretVerifier: verifierSchema,
  credentialGeneration: z.number().int().positive(),
  context: contextSchema,
  instanceNonce: value(),
  runtimeAttestation: historicalSanitizedRuntimeAttestationV3Schema.optional(),
  runtimeReady: z.boolean(),
  supported: z.boolean(),
  diagnostic: z.enum(["runtime_ready", "attestation_required", "recovery_invalidated"]),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
  refreshedAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
}).strict().superRefine((source, ctx) => {
  const ready = source.runtimeReady && source.supported
    && source.diagnostic === "runtime_ready" && source.runtimeAttestation !== undefined;
  const disabled = !source.runtimeReady && !source.supported && source.diagnostic !== "runtime_ready";
  if (!ready && !disabled) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "inconsistent runtime attestation state" });
  }
});
const capabilityTombstoneSchema = z.object({
  id: z.string().uuid(),
  sourceId: value(),
  exchangeNonce: value(),
  expiresAt: z.number().int().positive(),
}).strict();
const challengeBindingSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("registration"),
    capabilityId: z.string().uuid(),
    paneId: value(),
  }).strict(),
  z.object({
    kind: z.literal("source"),
    sourceId: value(),
    credentialId: z.string().uuid(),
    credentialGeneration: z.number().int().positive(),
    paneId: value(),
  }).strict(),
]);
const challengeSchema = z.object({
  id: z.string().uuid(),
  verifier: verifierSchema,
  binding: challengeBindingSchema,
  context: contextSchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
}).strict();
const envelopeSchema = z.object({
  schemaVersion: z.literal(CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION),
  capabilities: z.array(capabilitySchema).max(4_000),
  sources: z.array(sourceSchema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
  challenges: z.array(challengeSchema).max(4_000),
}).strict();
const legacyCapabilitySchema = capabilitySchema.omit({ verifier: true }).extend({ hash: legacyHashSchema }).strict();
const legacySourceSchema = z.object({ ...attestationlessSourceFields, secretHash: legacyHashSchema }).strict();
const envelopeV1Schema = z.object({
  schemaVersion: z.literal(1),
  capabilities: z.array(legacyCapabilitySchema).max(4_000),
  sources: z.array(legacySourceSchema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
}).strict();
const envelopeV0Schema = z.object({
  schemaVersion: z.literal(0),
  capabilities: z.array(legacyCapabilitySchema).max(4_000),
  sources: z.array(legacySourceSchema).max(2_000),
}).strict();
const envelopeV2Schema = z.object({
  schemaVersion: z.literal(2),
  capabilities: z.array(capabilitySchema).max(4_000),
  sources: z.array(sourceV2Schema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
}).strict();
const envelopeV3Schema = z.object({
  schemaVersion: z.literal(3),
  capabilities: z.array(capabilitySchema).max(4_000),
  sources: z.array(sourceV3Schema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
}).strict();
const envelopeV4Schema = z.object({
  schemaVersion: z.literal(4),
  capabilities: z.array(capabilitySchema).max(4_000),
  sources: z.array(sourceV4Schema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
  challenges: z.array(challengeSchema).max(4_000),
}).strict();
const envelopeV5Schema = z.object({
  schemaVersion: z.literal(5),
  capabilities: z.array(capabilitySchema).max(4_000),
  sources: z.array(sourceV5Schema).max(2_000),
  capabilityTombstones: z.array(capabilityTombstoneSchema).max(8_000),
  challenges: z.array(challengeSchema).max(4_000),
}).strict();
const envelopeV6Schema = envelopeSchema.omit({ schemaVersion: true }).extend({
  schemaVersion: z.literal(6),
}).strict();
const envelopeV7Schema = envelopeSchema.omit({ schemaVersion: true }).extend({
  schemaVersion: z.literal(7),
}).strict();
type Envelope = z.infer<typeof envelopeSchema>;
export type AgentInputSourceRecord = z.infer<typeof sourceSchema>;
export type AgentInputSourceContext = z.infer<typeof contextSchema>;
export interface AgentInputSessionBinding {
  backendId: "raw-pty" | "durable-multiplexer" | "windows-agent";
  sessionIncarnation: string;
  endpointFingerprint: string;
}

export interface AgentInputRegistrationPrincipal {
  kind: "agent-input-registration";
  capabilityId: string;
  paneId: string;
}

export interface AgentInputSourcePrincipal {
  kind: "agent-input-source";
  sourceId: string;
  paneId: string;
  credentialId: string;
  credentialGeneration: number;
}

export class UnsupportedAgentInputCredentialVersionError extends Error {
  constructor(readonly version: number) {
    super(`agent input credential schema ${version} is newer than this wmux build supports (${CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION})`);
    this.name = "UnsupportedAgentInputCredentialVersionError";
  }
}

export class AgentInputCredentialError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "AgentInputCredentialError";
  }
}

export interface RegisterAgentInputSource {
  instanceNonce: string;
  kind: "opencode";
  runtimeAttestation: OpenCodeRuntimeAttestation;
  relaySecretSeed?: string;
}

export type RefreshAgentInputSource = Omit<RegisterAgentInputSource, "relaySecretSeed">;

export type AgentInputSourceExchange =
  | {
      outcome: "issued";
      sourceId: string;
      relaySecret: string;
      expiresAt: number;
      supported: boolean;
      credentialGeneration: number;
    }
  | {
      outcome: "already_exchanged";
      sourceId: string;
      expiresAt: number;
      supported: boolean;
      credentialGeneration: number;
    };

export interface AgentInputCredentialStoreOptions {
  hashKey: string;
  capabilityTtlMs?: number;
  relayTtlMs?: number;
  challengeTtlMs?: number;
  beforeRename?: () => void;
  directoryFsync?: (directory: string, target: "backup" | "primary" | "quarantine") => void;
  pruneIntervalMs?: number;
}

export interface AgentInputRegistrationCapability {
  capability: string;
  capabilityId: string;
  expiresAt: number;
}

export class AgentInputCredentialStore extends EventEmitter {
  private data: Envelope;
  private readonly capabilityTtlMs: number;
  private readonly relayTtlMs: number;
  private readonly challengeTtlMs: number;
  private readonly pruneTimer?: ReturnType<typeof setInterval>;
  private disposed = false;
  private readonly writer: DurableFileWriter;
  // Commits apply to memory at once and reach disk in the background, so a
  // slow disk never stalls pane spawns or requests. Anything that discloses
  // a secret or rotation awaits whenDurable() first; see the class notes.
  private readonly persistence: WriteBehindFile;
  private persistenceFailureLogged = false;

  constructor(
    readonly filePath = defaultPath(),
    private readonly options: AgentInputCredentialStoreOptions,
  ) {
    super();
    if (!options.hashKey) throw new Error("agent input credential hash key is required");
    this.capabilityTtlMs = options.capabilityTtlMs ?? DEFAULT_AGENT_INPUT_CAPABILITY_TTL_MS;
    this.relayTtlMs = options.relayTtlMs ?? DEFAULT_AGENT_INPUT_RELAY_TTL_MS;
    this.challengeTtlMs = options.challengeTtlMs ?? DEFAULT_AGENT_INPUT_CHALLENGE_TTL_MS;
    if (!Number.isSafeInteger(this.challengeTtlMs) || this.challengeTtlMs < 1_000 || this.challengeTtlMs > 30_000) {
      throw new Error("agent input challenge TTL must be between 1 and 30 seconds");
    }
    this.ensureSecureParent();
    this.writer = new DurableFileWriter(this.filePath, {
      backupPath: `${this.filePath}.bak`,
      // The backup rename is durable before the primary rename replaces it.
      syncDirectory: "each-rename",
      // Tests observe directory fsync boundaries; production uses the writer's own,
      // which runs off the event loop for background writes.
      directorySync: this.options.directoryFsync
        ? (_directory, target) => this.options.directoryFsync?.(path.dirname(path.resolve(this.filePath)), target)
        : undefined,
      beforeCommit: () => this.options.beforeRename?.(),
      // Rotate only a valid primary into the backup; never a damaged one.
      checkPrevious: (contents) => {
        this.assertSecureFile(this.filePath);
        return this.parseEnvelope(contents.toString("utf8")) !== undefined;
      },
    });
    removeLegacyTemporaries(this.filePath);
    this.persistence = new WriteBehindFile(this.writer, {
      serialize: () => this.serialize(),
      onPersisted: () => { this.persistenceFailureLogged = false; },
      onFailure: (error) => {
        if (this.persistenceFailureLogged) return;
        this.persistenceFailureLogged = true;
        console.error(`wmux: failed to persist agent input credentials; retrying: ${(error as NodeJS.ErrnoException)?.code ?? "WRITE_FAILED"}`);
      },
    });
    const loaded = this.load();
    this.data = loaded.recovered ? invalidateRecoveredEnvelope(loaded.data, this.options.hashKey) : loaded.data;
    if (loaded.recovered || loaded.migrated || !fs.existsSync(this.filePath)) {
      this.writer.writeSync(this.serialize(), { skipBackup: true });
    }
    const pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_AGENT_INPUT_CREDENTIAL_PRUNE_INTERVAL_MS;
    if (pruneIntervalMs > 0) {
      this.pruneTimer = setInterval(() => this.prune(), pruneIntervalMs);
      this.pruneTimer.unref?.();
    }
  }

  issueRegistrationCapability(context: AgentInputSourceContext, nowMs = Date.now()): {
    capability: string;
    capabilityId: string;
    expiresAt: number;
  } {
    this.prune(nowMs);
    contextSchema.parse(context);
    const id = crypto.randomUUID();
    const secret = crypto.randomBytes(32).toString("base64url");
    const expiresAt = nowMs + this.capabilityTtlMs;
    this.commit((draft) => {
      const supersededIds = new Set(draft.capabilities
        .filter((candidate) => candidate.usedAt === undefined && sameContext(candidate.context, context))
        .map((candidate) => candidate.id));
      draft.capabilities = draft.capabilities.filter((candidate) => !supersededIds.has(candidate.id));
      draft.challenges = draft.challenges.filter((candidate) => candidate.binding.kind !== "registration"
        || !supersededIds.has(candidate.binding.capabilityId));
      draft.capabilities.push({
        id,
        verifier: this.verifier("capability", id, secret),
        context: structuredClone(context),
        issuedAt: nowMs,
        expiresAt,
      });
    });
    return { capability: `aic_${id}.${secret}`, capabilityId: id, expiresAt };
  }

  issueRuntimeChallenge(
    principal: AgentInputRegistrationPrincipal | AgentInputSourcePrincipal,
    nowMs = Date.now(),
  ): OpenCodeServerChallenge {
    const id = crypto.randomUUID();
    const nonce = crypto.randomBytes(32).toString("base64url");
    const expiresAt = nowMs + this.challengeTtlMs;
    let sourceId: string | undefined;
    this.commit((draft) => {
      draft.challenges = draft.challenges.filter((candidate) => candidate.expiresAt > nowMs);
      let binding: z.infer<typeof challengeBindingSchema>;
      let context: AgentInputSourceContext;
      if (principal.kind === "agent-input-registration") {
        const capability = draft.capabilities.find((candidate) => candidate.id === principal.capabilityId);
        if (!capability || capability.usedAt !== undefined || capability.expiresAt <= nowMs
          || capability.context.paneId !== principal.paneId) {
          throw new AgentInputCredentialError("unauthorized");
        }
        binding = { kind: "registration", capabilityId: capability.id, paneId: capability.context.paneId };
        context = capability.context;
      } else {
        const source = draft.sources.find((candidate) => candidate.id === principal.sourceId);
        if (!source || source.revokedAt !== undefined || source.expiresAt <= nowMs
          || source.credentialId !== principal.credentialId
          || source.credentialGeneration !== principal.credentialGeneration
          || source.context.paneId !== principal.paneId) {
          throw new AgentInputCredentialError("unauthorized");
        }
        binding = {
          kind: "source",
          sourceId: source.id,
          credentialId: source.credentialId,
          credentialGeneration: source.credentialGeneration,
          paneId: source.context.paneId,
        };
        context = source.context;
        sourceId = source.id;
        source.runtimeAttestation = undefined;
        source.runtimeReady = false;
        source.supported = false;
        source.diagnostic = "attestation_required";
      }
      draft.challenges = draft.challenges.filter((candidate) => !sameChallengeBinding(candidate.binding, binding));
      if (draft.challenges.length >= 4_000) throw new AgentInputCredentialError("challenge_limit");
      draft.challenges.push({
        id,
        verifier: this.verifier("challenge", id, nonce),
        binding,
        context: structuredClone(context),
        issuedAt: nowMs,
        expiresAt,
      });
    }, () => {
      if (sourceId) this.emit("attestation-required", sourceId);
    });
    return { id, nonce, issuedAt: nowMs, deadline: expiresAt };
  }

  authenticate(presented: string, nowMs = Date.now()): AgentInputRegistrationPrincipal | AgentInputSourcePrincipal | undefined {
    const capability = /^aic_([0-9a-f-]{36})\.([A-Za-z0-9_-]{32,256})$/.exec(presented);
    if (capability) {
      const record = this.data.capabilities.find((candidate) => candidate.id === capability[1]);
      if (!record || record.expiresAt <= nowMs
        || (record.usedAt !== undefined && (!record.exchangeNonce || !record.sourceId || !record.exchangeRequestVerifier))
        || !this.verify("capability", record.id, capability[2], record.verifier)) return undefined;
      return { kind: "agent-input-registration", capabilityId: record.id, paneId: record.context.paneId };
    }
    const relay = /^ais_([0-9a-f-]{36})\.([A-Za-z0-9_-]{32,256})$/.exec(presented);
    if (!relay) return undefined;
    const sourceId = `source_${relay[1]}`;
    const source = this.data.sources.find((candidate) => candidate.id === sourceId);
    if (!source || source.revokedAt !== undefined || source.expiresAt <= nowMs
      || !this.verify("source", source.id, relay[2], source.secretVerifier)) return undefined;
    return {
      kind: "agent-input-source",
      sourceId: source.id,
      paneId: source.context.paneId,
      credentialId: source.credentialId,
      credentialGeneration: source.credentialGeneration,
    };
  }

  exchange(
    principal: AgentInputRegistrationPrincipal,
    input: RegisterAgentInputSource,
    nowMs = Date.now(),
  ): AgentInputSourceExchange {
    const parsed = z.object({
      instanceNonce: value(),
      kind: z.literal("opencode"),
      runtimeAttestation: openCodeRuntimeAttestationSchema,
      relaySecretSeed: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
    }).strict().parse(input);
    let plaintext = "";
    const result = this.commit((draft) => {
      const capability = draft.capabilities.find((candidate) => candidate.id === principal.capabilityId);
      if (!capability || capability.expiresAt <= nowMs || capability.context.paneId !== principal.paneId) {
        throw new AgentInputCredentialError("invalid_capability");
      }
      if (capability.usedAt !== undefined) {
        if (capability.exchangeNonce !== parsed.instanceNonce || !capability.sourceId
          || !capability.exchangeRequestVerifier
          || !this.verifyRegistrationRequest(capability, parsed)) {
          throw new AgentInputCredentialError("invalid_capability");
        }
        const source = draft.sources.find((candidate) => candidate.id === capability.sourceId);
        if (!source || source.revokedAt !== undefined || !source.runtimeReady || !source.supported
          || (parsed.relaySecretSeed
          && !this.verify("source", source.id, parsed.relaySecretSeed, source.secretVerifier))) {
          throw new AgentInputCredentialError("invalid_capability");
        }
        return {
          outcome: "already_exchanged" as const,
          sourceId: source.id,
          expiresAt: source.expiresAt,
          supported: source.supported,
          credentialGeneration: source.credentialGeneration,
        };
      }
      this.consumeRuntimeChallenge(draft, principal, capability.context, parsed, nowMs);
      if (draft.sources.some((source) => source.revokedAt === undefined && source.expiresAt > nowMs
        && sameContext(source.context, capability.context))) {
        throw new AgentInputCredentialError("source_already_registered");
      }
      if (draft.sources.length >= 2_000) throw new AgentInputCredentialError("source_limit");
      const sourceUuid = crypto.randomUUID();
      const sourceId = `source_${sourceUuid}`;
      plaintext = parsed.relaySecretSeed ?? crypto.randomBytes(32).toString("base64url");
      const credentialId = crypto.randomUUID();
      const source: AgentInputSourceRecord = {
        id: sourceId,
        credentialId,
        secretVerifier: this.verifier("source", sourceId, plaintext),
        credentialGeneration: 1,
        context: structuredClone(capability.context),
        instanceNonce: parsed.instanceNonce,
        runtimeAttestation: sanitizeOpenCodeRuntimeAttestation(parsed.runtimeAttestation),
        runtimeReady: true,
        supported: true,
        diagnostic: "runtime_ready",
        issuedAt: nowMs,
        refreshedAt: nowMs,
        expiresAt: nowMs + this.relayTtlMs,
      };
      draft.sources.push(source);
      capability.usedAt = nowMs;
      capability.exchangeNonce = parsed.instanceNonce;
      capability.sourceId = sourceId;
      capability.exchangeRequestVerifier = this.registrationRequestVerifier(capability, parsed);
      // Once consumed, this token can only replay the exact HMAC-bound exchange.
      // Keep that recovery receipt alive for the source lifetime, not merely the
      // shorter unused-capability staging window.
      capability.expiresAt = source.expiresAt;
      draft.capabilityTombstones.push({
        id: capability.id,
        sourceId,
        exchangeNonce: parsed.instanceNonce,
        expiresAt: nowMs + this.relayTtlMs,
      });
      return {
        outcome: "issued" as const,
        sourceId,
        relaySecret: `ais_${sourceUuid}.${plaintext}`,
        expiresAt: source.expiresAt,
        supported: true,
        credentialGeneration: 1,
      };
    });
    if (result.outcome === "issued") this.emit("issued", result.sourceId);
    return result;
  }

  /**
   * Rotates the source credential and resolves once the rotation is durable.
   * If that write fails, the rotation is rolled back so the caller's current
   * credential keeps working: the new secret was never disclosed, and leaving
   * it in place would lock the source out for good.
   */
  async refreshDurably(principal: AgentInputSourcePrincipal, input: RefreshAgentInputSource, nowMs = Date.now()): Promise<{
    sourceId: string;
    relaySecret: string;
    expiresAt: number;
    credentialGeneration: number;
  }> {
    const previous = this.data.sources.find((candidate) => candidate.id === principal.sourceId);
    const before = previous ? structuredClone(previous) : undefined;
    const result = this.refresh(principal, input, nowMs);
    try {
      await this.whenDurable();
    } catch (error) {
      if (before) {
        this.commit((draft) => {
          const index = draft.sources.findIndex((candidate) => candidate.id === result.sourceId);
          // Roll back only this rotation: never a later one, and never a revocation.
          const current = index >= 0 ? draft.sources[index] : undefined;
          if (current && current.revokedAt === undefined && current.credentialGeneration === result.credentialGeneration) {
            draft.sources[index] = before;
          }
        });
      }
      throw error;
    }
    return result;
  }

  refresh(principal: AgentInputSourcePrincipal, input: RefreshAgentInputSource, nowMs = Date.now()): {
    sourceId: string;
    relaySecret: string;
    expiresAt: number;
    credentialGeneration: number;
  } {
    const parsed = z.object({
      instanceNonce: value(),
      kind: z.literal("opencode"),
      runtimeAttestation: openCodeRuntimeAttestationSchema,
    }).strict().parse(input);
    let plaintext = "";
    return this.commit((draft) => {
      const source = draft.sources.find((candidate) => candidate.id === principal.sourceId);
      if (!source || source.revokedAt !== undefined || source.expiresAt <= nowMs
        || source.credentialId !== principal.credentialId
        || source.credentialGeneration !== principal.credentialGeneration
        || source.context.paneId !== principal.paneId) {
        throw new AgentInputCredentialError("unauthorized");
      }
      this.consumeRuntimeChallenge(draft, principal, source.context, parsed, nowMs);
      plaintext = crypto.randomBytes(32).toString("base64url");
      source.secretVerifier = this.verifier("source", source.id, plaintext);
      source.credentialId = crypto.randomUUID();
      source.credentialGeneration += 1;
      source.instanceNonce = parsed.instanceNonce;
      source.runtimeAttestation = sanitizeOpenCodeRuntimeAttestation(parsed.runtimeAttestation);
      source.runtimeReady = true;
      source.supported = true;
      source.diagnostic = "runtime_ready";
      source.refreshedAt = nowMs;
      source.expiresAt = nowMs + this.relayTtlMs;
      return {
        sourceId: source.id,
        relaySecret: `ais_${source.id.slice("source_".length)}.${plaintext}`,
        expiresAt: source.expiresAt,
        credentialGeneration: source.credentialGeneration,
      };
    }, () => this.emit("rotated", principal.sourceId));
  }

  revoke(sourceId: string, nowMs = Date.now()): boolean {
    return this.commit((draft) => {
      const source = draft.sources.find((candidate) => candidate.id === sourceId);
      if (!source || source.revokedAt !== undefined) return false;
      source.revokedAt = nowMs;
      draft.challenges = draft.challenges.filter((challenge) =>
        challenge.binding.kind !== "source" || challenge.binding.sourceId !== sourceId);
      return true;
    }, () => this.emit("revoked", sourceId));
  }

  revokeAll(nowMs = Date.now()): number {
    const ids = this.data.sources.filter((source) => source.revokedAt === undefined).map((source) => source.id);
    const count = this.commit((draft) => {
      let changed = 0;
      for (const source of draft.sources) {
        if (source.revokedAt !== undefined) continue;
        source.revokedAt = nowMs;
        changed += 1;
      }
      draft.challenges = draft.challenges.filter((challenge) => challenge.binding.kind !== "source");
      return changed;
    });
    for (const id of ids) this.emit("revoked", id);
    return count;
  }

  invalidateCapabilities(nowMs = Date.now()): number {
    return this.commit((draft) => {
      let count = 0;
      for (const capability of draft.capabilities) {
        if (capability.expiresAt <= nowMs) continue;
        capability.expiresAt = nowMs;
        capability.usedAt ??= nowMs;
        count += 1;
      }
      draft.challenges = draft.challenges.filter((challenge) => challenge.binding.kind !== "registration");
      return count;
    });
  }

  source(sourceId: string): AgentInputSourceRecord | undefined {
    const source = this.data.sources.find((candidate) => candidate.id === sourceId);
    return source ? structuredClone(source) : undefined;
  }

  sourceForPrincipal(principal: AgentInputSourcePrincipal, nowMs = Date.now()): AgentInputSourceRecord | undefined {
    const source = this.data.sources.find((candidate) => candidate.id === principal.sourceId);
    if (!source || source.revokedAt !== undefined || source.expiresAt <= nowMs
      || source.credentialId !== principal.credentialId
      || source.credentialGeneration !== principal.credentialGeneration
      || source.context.paneId !== principal.paneId) return undefined;
    return structuredClone(source);
  }

  registrationContext(capabilityId: string): AgentInputSourceContext | undefined {
    const capability = this.data.capabilities.find((candidate) => candidate.id === capabilityId);
    return capability ? structuredClone(capability.context) : undefined;
  }

  isAvailable(sourceId: string, nowMs = Date.now()): boolean {
    const source = this.data.sources.find((candidate) => candidate.id === sourceId);
    return Boolean(source && source.runtimeReady && source.supported
      && source.revokedAt === undefined && source.expiresAt > nowMs);
  }

  snapshot(): Envelope {
    return structuredClone(this.data);
  }

  prune(nowMs = Date.now()): void {
    this.commit((draft) => {
      draft.capabilities = draft.capabilities.filter((capability) => capability.expiresAt > nowMs);
      draft.capabilityTombstones = draft.capabilityTombstones.filter((tombstone) => tombstone.expiresAt > nowMs);
      draft.challenges = draft.challenges.filter((challenge) => challenge.expiresAt > nowMs);
      draft.sources = draft.sources.filter((source) =>
        (source.revokedAt ?? source.expiresAt) + DEFAULT_AGENT_INPUT_SOURCE_RETENTION_MS > nowMs);
    });
  }

  /**
   * Resolves once every commit made so far is durable, and rejects if the write
   * that covers them fails. Await it before disclosing a secret, a rotation, or
   * a challenge, so a crash can never revive authority the caller saw retired.
   */
  whenDurable(): Promise<void> {
    return this.persistence.whenDurable();
  }

  /** Stops timers and persists pending commits synchronously. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    try {
      this.persistence.flushSync();
    } catch {
      console.error("wmux: could not persist agent input credentials during shutdown");
    }
    this.persistence.dispose();
  }

  private verifier(kind: "capability" | "source" | "challenge", id: string, secret: string): z.infer<typeof verifierSchema> {
    return {
      kind: "hmac-sha256",
      digest: crypto.createHmac("sha256", this.options.hashKey)
        .update(`wmux-agent-input-${kind}\0${id}\0${secret}`)
        .digest("hex"),
    };
  }

  private registrationRequestVerifier(
    capability: Pick<z.infer<typeof capabilitySchema>, "id" | "context">,
    input: RegisterAgentInputSource,
  ): z.infer<typeof verifierSchema> {
    return {
      kind: "hmac-sha256",
      digest: crypto.createHmac("sha256", this.options.hashKey)
        .update("wmux-agent-input-registration-request\0")
        .update(JSON.stringify({ capabilityId: capability.id, context: capability.context, input }))
        .digest("hex"),
    };
  }

  private verifyRegistrationRequest(
    capability: z.infer<typeof capabilitySchema>,
    input: RegisterAgentInputSource,
  ): boolean {
    if (!capability.exchangeRequestVerifier) return false;
    const actual = Buffer.from(this.registrationRequestVerifier(capability, input).digest, "hex");
    const expected = Buffer.from(capability.exchangeRequestVerifier.digest, "hex");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  private verify(
    kind: "capability" | "source" | "challenge",
    id: string,
    secret: string,
    verifier: z.infer<typeof verifierSchema>,
  ): boolean {
    const actual = Buffer.from(this.verifier(kind, id, secret).digest, "hex");
    const expected = Buffer.from(verifier.digest, "hex");
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }

  private consumeRuntimeChallenge(
    draft: Envelope,
    principal: AgentInputRegistrationPrincipal | AgentInputSourcePrincipal,
    context: AgentInputSourceContext,
    input: RegisterAgentInputSource,
    nowMs: number,
  ): void {
    const invalid = (): never => { throw new AgentInputCredentialError("runtime_attestation_invalid"); };
    const attestation = input.runtimeAttestation;
    if (input.instanceNonce !== attestation.nonce || !isSupportedOpenCodeRuntimeAttestation(attestation, nowMs)) invalid();
    const challenge = draft.challenges.find((candidate) => candidate.id === attestation.serverChallenge.id) ?? invalid();
    if (challenge.expiresAt <= nowMs || challenge.issuedAt !== attestation.serverChallenge.issuedAt
      || challenge.expiresAt !== attestation.serverChallenge.deadline
      || !sameContext(challenge.context, context)
      || !this.verify("challenge", challenge.id, attestation.serverChallenge.nonce, challenge.verifier)) invalid();
    const bindingMatches = principal.kind === "agent-input-registration"
      ? challenge.binding.kind === "registration"
        && challenge.binding.capabilityId === principal.capabilityId
        && challenge.binding.paneId === principal.paneId
      : challenge.binding.kind === "source"
        && challenge.binding.sourceId === principal.sourceId
        && challenge.binding.credentialId === principal.credentialId
        && challenge.binding.credentialGeneration === principal.credentialGeneration
        && challenge.binding.paneId === principal.paneId;
    if (!bindingMatches) invalid();
    draft.challenges = draft.challenges.filter((candidate) => candidate.id !== challenge.id);
  }

  private commit<T>(mutate: (draft: Envelope) => T, after?: () => void): T {
    const draft = structuredClone(this.data);
    const result = mutate(draft);
    envelopeSchema.parse(draft);
    if (JSON.stringify(draft) !== JSON.stringify(this.data)) {
      this.data = draft;
      this.persistence.markDirty();
      this.emit("change");
      after?.();
    }
    return structuredClone(result);
  }

  private serialize(): string {
    // Re-check the storage boundary at every write, not only at startup.
    this.ensureSecureParent();
    const backupPath = `${this.filePath}.bak`;
    if (fs.existsSync(backupPath)) this.assertSecureFile(backupPath);
    return `${JSON.stringify(this.data, null, 2)}\n`;
  }

  private load(): { data: Envelope; recovered: boolean; migrated: boolean } {
    if (!fs.existsSync(this.filePath)) return { data: emptyEnvelope(), recovered: false, migrated: false };
    const primary = this.readEnvelope(this.filePath);
    if (primary) return { data: primary.data, recovered: false, migrated: primary.migrated };
    const backup = this.readEnvelope(`${this.filePath}.bak`);
    if (!backup) throw new Error(`wmux agent input credential store is invalid: ${this.filePath}`);
    fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
    this.fsyncContainingDirectory("quarantine");
    return { data: backup.data, recovered: true, migrated: backup.migrated };
  }

  private readEnvelope(filePath: string): { data: Envelope; migrated: boolean } | undefined {
    if (!fs.existsSync(filePath)) return undefined;
    this.assertSecureFile(filePath);
    return this.parseEnvelope(fs.readFileSync(filePath, "utf8"));
  }

  private parseEnvelope(raw: string): { data: Envelope; migrated: boolean } | undefined {
    try {
      const input = JSON.parse(raw) as unknown;
      const version = input && typeof input === "object" ? (input as { schemaVersion?: unknown }).schemaVersion : undefined;
      if (typeof version === "number" && Number.isInteger(version) && version > CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION) {
        throw new UnsupportedAgentInputCredentialVersionError(version);
      }
      if (version === 0) {
        const old = envelopeV0Schema.parse(input);
        return {
          data: invalidateLegacyEnvelope(old.capabilities, old.sources, [], this.options.hashKey),
          migrated: true,
        };
      }
      if (version === 1) {
        const old = envelopeV1Schema.parse(input);
        return {
          data: invalidateLegacyEnvelope(old.capabilities, old.sources, old.capabilityTombstones, this.options.hashKey),
          migrated: true,
        };
      }
      if (version === 2) {
        const old = envelopeV2Schema.parse(input);
        return {
          data: invalidateAttestationlessEnvelope(old, this.options.hashKey),
          migrated: true,
        };
      }
      if (version === 3) {
        const old = envelopeV3Schema.parse(input);
        return {
          data: migrateChallengeBoundEnvelope(old),
          migrated: true,
        };
      }
      if (version === 4) {
        const old = envelopeV4Schema.parse(input);
        return {
          data: migrateServerUrlHealthEnvelope(old),
          migrated: true,
        };
      }
      if (version === 5) {
        const old = envelopeV5Schema.parse(input);
        return {
          data: migrateInjectedTransportHealthEnvelope(old),
          migrated: true,
        };
      }
      if (version === 6) {
        const old = envelopeV6Schema.parse(input);
        const nowMs = Date.now();
        return {
          data: {
            schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
            capabilities: old.capabilities.map((capability) => ({
              ...capability,
              expiresAt: Math.min(capability.expiresAt, nowMs),
              usedAt: capability.usedAt ?? nowMs,
            })),
            sources: old.sources.map((source) => ({
              ...source,
              runtimeAttestation: undefined,
              runtimeReady: false,
              supported: false,
              diagnostic: "recovery_invalidated" as const,
              revokedAt: source.revokedAt ?? nowMs,
            })),
            capabilityTombstones: old.capabilityTombstones,
            challenges: [],
          },
          migrated: true,
        };
      }
      if (version === 7) {
        const old = envelopeV7Schema.parse(input);
        return {
          data: {
            ...old,
            schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
          },
          migrated: true,
        };
      }
      const parsed = envelopeSchema.safeParse(input);
      return parsed.success ? { data: parsed.data, migrated: false } : undefined;
    } catch (error) {
      if (error instanceof UnsupportedAgentInputCredentialVersionError) throw error;
      return undefined;
    }
  }

  private ensureSecureParent(): void {
    const parentPath = path.dirname(path.resolve(this.filePath));
    if (!fs.existsSync(parentPath)) fs.mkdirSync(parentPath, { recursive: true, mode: 0o700 });
    const parent = fs.lstatSync(parentPath);
    if (!parent.isDirectory() || parent.isSymbolicLink() || fs.realpathSync(parentPath) !== parentPath) {
      throw new Error("agent input credential parent directory must not use symlinks");
    }
    if (typeof process.getuid === "function" && parent.uid !== process.getuid()) {
      throw new Error("agent input credential parent directory must be owned by the wmux user");
    }
    if (!hasPrivatePermissions(parentPath, parent, true)) throw new Error("agent input credential parent directory must be owner-only");
  }

  private assertSecureFile(filePath: string): void {
    const file = fs.lstatSync(filePath);
    if (!file.isFile() || file.isSymbolicLink() || fs.realpathSync(filePath) !== path.resolve(filePath)) {
      throw new Error("agent input credential store must be a regular non-symlink file");
    }
    if (typeof process.getuid === "function" && file.uid !== process.getuid()) {
      throw new Error("agent input credential store must be owned by the wmux user");
    }
    if (!hasPrivatePermissions(filePath, file)) throw new Error("agent input credential store permissions must be 0600");
  }

  private fsyncContainingDirectory(target: "backup" | "primary" | "quarantine"): void {
    const directory = path.dirname(path.resolve(this.filePath));
    if (this.options.directoryFsync) {
      this.options.directoryFsync(directory, target);
      return;
    }
    fsyncDirectory(directory);
  }
}

/** Pane-staging seam: derive the immutable binding from server state, never caller input. */
export const issueAgentInputRegistrationCapabilityForPane = (
  store: AgentInputCredentialStore,
  state: StateStore,
  paneId: string,
  binding?: AgentInputSessionBinding,
  nowMs = Date.now(),
): AgentInputRegistrationCapability => {
  const context = state.findPaneContext(paneId);
  if (!context) throw new AgentInputCredentialError("pane_unavailable");
  return store.issueRegistrationCapability({
    workspaceId: context.workspace.id,
    tabId: context.tab.id,
    paneId: context.pane.id,
    machineId: context.pane.machineId,
    sourceKind: "opencode",
    ...(binding ?? {}),
  }, nowMs);
};

export const contextSessionBinding = (
  context: AgentInputSourceContext,
): AgentInputSessionBinding | undefined => context.backendId && context.sessionIncarnation && context.endpointFingerprint
  ? {
      backendId: context.backendId,
      sessionIncarnation: context.sessionIncarnation,
      endpointFingerprint: context.endpointFingerprint,
    }
  : undefined;

const emptyEnvelope = (): Envelope => ({
  schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
  capabilities: [],
  sources: [],
  capabilityTombstones: [],
  challenges: [],
});

const invalidateLegacyEnvelope = (
  capabilities: Array<z.infer<typeof legacyCapabilitySchema>>,
  sources: Array<z.infer<typeof legacySourceSchema>>,
  capabilityTombstones: Envelope["capabilityTombstones"],
  hashKey: string,
): Envelope => {
  const invalid = (kind: string, id: string): z.infer<typeof verifierSchema> => ({
    kind: "hmac-sha256",
    digest: crypto.createHmac("sha256", hashKey).update(`invalidated-${kind}\0${id}`).digest("hex"),
  });
  return {
    schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
    capabilities: capabilities.map(({ hash: _hash, ...capability }) => ({
      ...capability,
      verifier: invalid("capability", capability.id),
      usedAt: capability.usedAt ?? capability.issuedAt,
    })),
    sources: sources.map((source) => {
      const {
        secretHash: _secretHash,
        pluginVersion: _pluginVersion,
        sdkVersion: _sdkVersion,
        compatibilityFingerprint: _compatibilityFingerprint,
        ...rest
      } = source;
      return {
        ...rest,
        secretVerifier: invalid("source", source.id),
        runtimeReady: false,
        supported: false,
        diagnostic: "attestation_required" as const,
        revokedAt: source.revokedAt ?? source.refreshedAt,
      };
    }),
    capabilityTombstones,
    challenges: [],
  };
};

const invalidateAttestationlessEnvelope = (
  input: z.infer<typeof envelopeV2Schema>,
  hashKey: string,
): Envelope => {
  const invalid = (kind: string, id: string): z.infer<typeof verifierSchema> => ({
    kind: "hmac-sha256",
    digest: crypto.createHmac("sha256", hashKey).update(`attestation-required-${kind}\0${id}`).digest("hex"),
  });
  return {
    schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
    capabilities: input.capabilities.map((capability) => ({
      ...capability,
      verifier: invalid("capability", capability.id),
      usedAt: capability.usedAt ?? capability.issuedAt,
    })),
    sources: input.sources.map((source) => {
      const {
        pluginVersion: _pluginVersion,
        sdkVersion: _sdkVersion,
        compatibilityFingerprint: _compatibilityFingerprint,
        ...rest
      } = source;
      return {
        ...rest,
        secretVerifier: invalid("source", source.id),
        runtimeReady: false,
        supported: false,
        diagnostic: "attestation_required" as const,
        revokedAt: source.revokedAt ?? source.refreshedAt,
      };
    }),
    capabilityTombstones: input.capabilityTombstones,
    challenges: [],
  };
};

const migrateChallengeBoundEnvelope = (input: z.infer<typeof envelopeV3Schema>): Envelope => ({
  schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
  capabilities: input.capabilities.map((capability) => ({
    ...capability,
    usedAt: capability.usedAt ?? capability.issuedAt,
  })),
  sources: input.sources.map((source) => {
    const { runtimeAttestation: _runtimeAttestation, ...rest } = source;
    return {
      ...rest,
      runtimeReady: false,
      supported: false,
      diagnostic: "attestation_required" as const,
    };
  }),
  capabilityTombstones: structuredClone(input.capabilityTombstones),
  challenges: [],
});

const migrateServerUrlHealthEnvelope = (input: z.infer<typeof envelopeV4Schema>): Envelope => ({
  schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
  capabilities: structuredClone(input.capabilities),
  sources: input.sources.map((source) => {
    const { runtimeAttestation: _runtimeAttestation, ...rest } = source;
    return {
      ...rest,
      runtimeReady: false,
      supported: false,
      diagnostic: "attestation_required" as const,
    };
  }),
  capabilityTombstones: structuredClone(input.capabilityTombstones),
  challenges: [],
});

const migrateInjectedTransportHealthEnvelope = (input: z.infer<typeof envelopeV5Schema>): Envelope => ({
  schemaVersion: CURRENT_AGENT_INPUT_CREDENTIAL_SCHEMA_VERSION,
  capabilities: structuredClone(input.capabilities),
  sources: input.sources.map((source) => {
    const { runtimeAttestation: _runtimeAttestation, ...rest } = source;
    return {
      ...rest,
      runtimeReady: false,
      supported: false,
      diagnostic: "attestation_required" as const,
    };
  }),
  capabilityTombstones: structuredClone(input.capabilityTombstones),
  challenges: [],
});

const invalidateRecoveredEnvelope = (input: Envelope, hashKey: string, nowMs = Date.now()): Envelope => {
  const invalid = (kind: string, id: string): z.infer<typeof verifierSchema> => ({
    kind: "hmac-sha256",
    digest: crypto.createHmac("sha256", hashKey).update(`recovery-invalidated-${kind}\0${id}\0${nowMs}`).digest("hex"),
  });
  return {
    ...structuredClone(input),
    capabilities: input.capabilities.map((capability) => ({
      ...capability,
      verifier: invalid("capability", capability.id),
      expiresAt: Math.min(capability.expiresAt, nowMs),
      usedAt: capability.usedAt ?? nowMs,
    })),
    sources: input.sources.map((source) => ({
      ...source,
      secretVerifier: invalid("source", source.id),
      runtimeReady: false,
      supported: false,
      diagnostic: "recovery_invalidated" as const,
      revokedAt: source.revokedAt ?? nowMs,
    })),
    challenges: [],
  };
};

const sameContext = (left: AgentInputSourceContext, right: AgentInputSourceContext): boolean =>
  left.workspaceId === right.workspaceId
  && left.tabId === right.tabId
  && left.paneId === right.paneId
  && left.machineId === right.machineId
  && left.sourceKind === right.sourceKind
  && left.backendId === right.backendId
  && left.sessionIncarnation === right.sessionIncarnation
  && left.endpointFingerprint === right.endpointFingerprint;

const sameChallengeBinding = (
  left: z.infer<typeof challengeBindingSchema>,
  right: z.infer<typeof challengeBindingSchema>,
): boolean => left.kind === right.kind && (left.kind === "registration" && right.kind === "registration"
  ? left.capabilityId === right.capabilityId && left.paneId === right.paneId
  : left.kind === "source" && right.kind === "source"
    && left.sourceId === right.sourceId
    && left.credentialId === right.credentialId
    && left.credentialGeneration === right.credentialGeneration
    && left.paneId === right.paneId);

export const loadOrCreateAgentInputSecret = (filePath: string): string => {
  const parent = path.dirname(path.resolve(filePath));
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentStat = fs.lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || fs.realpathSync(parent) !== parent || !hasPrivatePermissions(parent, parentStat, true)) {
    throw new Error("agent input secret parent must be owner-only and must not use symlinks");
  }
  if (typeof process.getuid === "function" && parentStat.uid !== process.getuid()) {
    throw new Error("agent input secret parent must be owned by the wmux user");
  }
  if (fs.existsSync(filePath)) {
    const file = fs.lstatSync(filePath);
    if (!file.isFile() || file.isSymbolicLink() || fs.realpathSync(filePath) !== path.resolve(filePath)
      || !hasPrivatePermissions(filePath, file)) {
      throw new Error("agent input secret must be a regular 0600 file");
    }
    if (typeof process.getuid === "function" && file.uid !== process.getuid()) {
      throw new Error("agent input secret must be owned by the wmux user");
    }
    const value = fs.readFileSync(filePath, "utf8").trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(value)) return value;
    throw new Error("agent input secret is invalid");
  }
  const secret = crypto.randomBytes(32).toString("base64url");
  const temporary = `${filePath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    const handle = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(handle, `${secret}\n`);
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, filePath);
    fsyncDirectory(parent);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  return secret;
};

const fsyncDirectory = (directory: string): void => {
  // Windows flushes the file before rename but does not support directory fsync.
  if (process.platform === "win32") return;
  const handle = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
};

/** Removes temporaries of the pre-DurableFileWriter naming (`<file>.<pid>.<hex>.tmp`) left by a crash. */
const removeLegacyTemporaries = (filePath: string): void => {
  const directory = path.dirname(filePath);
  const names = [path.basename(filePath), `${path.basename(filePath)}.bak`];
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    for (const name of names) {
      const match = entry.startsWith(`${name}.`) ? /^(\d+)\.[0-9a-f]{16}\.tmp$/.exec(entry.slice(name.length + 1)) : null;
      if (!match) continue;
      const pid = Number(match[1]);
      let live = false;
      if (pid !== process.pid) {
        try { process.kill(pid, 0); live = true; } catch (error) { live = (error as NodeJS.ErrnoException).code === "EPERM"; }
      }
      if (!live) fs.rmSync(path.join(directory, entry), { force: true });
    }
  }
};
