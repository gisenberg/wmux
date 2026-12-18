import { z } from "zod";
import { machineSchema } from "./config.js";
import { normalizeSessionAgentOrigin } from "./session-agent-origin.js";
import { MAX_TITLE_UTF16_LENGTH } from "../shared/title.js";
import type {
  DelegationAttentionReason,
  DelegationRecord,
  LayoutNode,
  PersistedState,
} from "./types.js";

export const CURRENT_STATE_SCHEMA_VERSION = 11;

export class UnsupportedStateVersionError extends Error {
  constructor(readonly version: number) {
    super(`state schema ${version} is newer than this wmux build supports (${CURRENT_STATE_SCHEMA_VERSION})`);
    this.name = "UnsupportedStateVersionError";
  }
}

const titleSourceSchema = z.enum(["default", "auto", "user"]);
const idSchema = z.string().min(1).max(120);
const delegationRunIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const timestampSchema = z.string().min(1).max(80);

const hibernatedAgySchema = z.object({
  conversationId: delegationRunIdSchema,
  hibernatedAt: timestampSchema,
  cwd: z.string().max(8192).optional(),
}).strict();

const paneSchema = z.object({
  id: idSchema,
  machineId: idSchema,
  agentUrl: z.string().max(2048).refine(
    (value) => normalizeSessionAgentOrigin(value) !== undefined,
    "legacy agentUrl must be a private/internal HTTP IPv4 origin",
  ).optional(),
  agentPort: z.number().int().min(1).max(65535).optional(),
  title: z.string().max(500),
  cwd: z.string().max(8192).optional(),
  status: z.enum(["idle", "running", "exited"]),
  exitCode: z.number().int().nullable().optional(),
  hibernatedAgy: hibernatedAgySchema.optional(),
  createdAt: timestampSchema,
}).strict().transform(({ agentUrl: _legacyAgentUrl, ...pane }) => pane);

const layoutSchema: z.ZodType<LayoutNode> = z.lazy(() => z.discriminatedUnion("type", [
  z.object({ type: z.literal("pane"), paneId: idSchema }).strict(),
  z.object({
    type: z.literal("split"),
    direction: z.enum(["horizontal", "vertical"]),
    first: layoutSchema,
    second: layoutSchema,
    ratio: z.number().finite().min(0.15).max(0.85),
  }).strict(),
]));

const tabSchema = z.object({
  id: idSchema,
  title: z.string().max(MAX_TITLE_UTF16_LENGTH),
  titleSource: titleSourceSchema.optional(),
  activePaneId: idSchema,
  layout: layoutSchema,
  panes: z.array(paneSchema).min(1),
  createdAt: timestampSchema,
}).strict();

const workspaceSchema = z.object({
  id: idSchema,
  name: z.string().max(MAX_TITLE_UTF16_LENGTH),
  createdBy: z.enum(["user", "agent"]).optional(),
  cleanupPolicy: z.literal("on-success").optional(),
  cleanupAt: timestampSchema.optional(),
  parentWorkspaceId: idSchema.optional(),
  nameSource: titleSourceSchema.optional(),
  descriptor: z.string().max(2000).optional(),
  descriptorSource: titleSourceSchema.optional(),
  machineId: idSchema,
  activeTabId: idSchema,
  tabs: z.array(tabSchema).min(1),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

const notificationSchema = z.object({
  id: idSchema,
  workspaceId: idSchema,
  tabId: idSchema,
  paneId: idSchema,
  title: z.string().max(500),
  subtitle: z.string().max(500),
  body: z.string().max(2000),
  createdAt: timestampSchema,
  read: z.boolean(),
  agentInputRequestId: idSchema.optional(),
  href: z.string().max(1_024).optional(),
}).strict();

const agentEventSchema = z.object({
  id: idSchema,
  runId: delegationRunIdSchema.optional(),
  workspaceId: idSchema,
  tabId: idSchema,
  paneId: idSchema,
  agent: z.string().max(500),
  status: z.string().max(500),
  heartbeatActive: z.boolean().optional(),
  title: z.string().max(500),
  summary: z.string().max(2000),
  message: z.string().max(12_000).optional(),
  createdAt: timestampSchema,
}).strict();

const delegationStateSchema = z.enum([
  "running",
  "waiting",
  "completed",
  "failed",
  "error",
  "cancelled",
  "stopped",
  "timed_out",
  "interrupted",
]);
const delegationAttentionReasonSchema = z.enum([
  "approval",
  "login",
  "blocked",
  "input",
]);

const delegationSchema: z.ZodType<DelegationRecord> = z.object({
  runId: delegationRunIdSchema,
  sessionId: delegationRunIdSchema,
  state: delegationStateSchema,
  runtime: z.string().max(500),
  title: z.string().max(500),
  summary: z.string().max(2000),
  result: z.string().max(64_000),
  error: z.string().max(64_000),
  attentionReason: delegationAttentionReasonSchema.optional(),
  observerError: z.string().max(64_000).optional(),
  workspaceId: idSchema,
  tabId: idSchema,
  paneId: idSchema,
  machineId: idSchema.optional(),
  stateChangedAt: timestampSchema,
  budgetNotifiedAt: timestampSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
}).strict();

const runSchema = z.object({
  id: idSchema,
  workspaceId: idSchema,
  tabId: idSchema,
  paneId: idSchema,
  command: z.string().max(500),
  status: z.enum(["started", "completed", "failed"]),
  exitCode: z.number().int().nullable().optional(),
  startedAt: timestampSchema,
  completedAt: timestampSchema.optional(),
}).strict();

const persistedStateSchema = z.object({
  schemaVersion: z.literal(CURRENT_STATE_SCHEMA_VERSION),
  revision: z.number().int().nonnegative().default(0),
  workspaceTreeRevision: z.number().int().nonnegative().default(0),
  machines: z.array(machineSchema).default([]),
  workspaces: z.array(workspaceSchema),
  activeWorkspaceId: z.string().max(120),
  notifications: z.array(notificationSchema).default([]),
  agentEvents: z.array(agentEventSchema).default([]),
  delegations: z.array(delegationSchema).default([]),
  runs: z.array(runSchema).default([]),
}).strict().superRefine((state, context) => {
  const workspaceIds = new Set<string>();
  const tabIdsGlobal = new Set<string>();
  const paneIdsGlobal = new Set<string>();
  for (const [workspaceIndex, workspace] of state.workspaces.entries()) {
    if (workspaceIds.has(workspace.id)) {
      context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "id"], message: "duplicate workspace id" });
    }
    workspaceIds.add(workspace.id);
    if (
      (workspace.cleanupPolicy || workspace.cleanupAt)
      && workspace.createdBy !== "agent"
    ) {
      context.addIssue({
        code: "custom",
        path: ["workspaces", workspaceIndex, "cleanupPolicy"],
        message: "only agent workspaces may have automatic cleanup",
      });
    }
    if (Boolean(workspace.cleanupPolicy) !== Boolean(workspace.cleanupAt)) {
      context.addIssue({
        code: "custom",
        path: ["workspaces", workspaceIndex, "cleanupAt"],
        message: "workspace cleanup policy and deadline must be configured together",
      });
    }
    if (workspace.parentWorkspaceId === workspace.id) context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "parentWorkspaceId"], message: "workspace cannot parent itself" });
    const tabIds = new Set<string>();
    for (const [tabIndex, tab] of workspace.tabs.entries()) {
      if (tabIds.has(tab.id)) {
        context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "id"], message: "duplicate tab id" });
      }
      tabIds.add(tab.id);
      if (tabIdsGlobal.has(tab.id)) context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "id"], message: "duplicate global tab id" });
      tabIdsGlobal.add(tab.id);
      const paneIds = new Set(tab.panes.map((pane) => pane.id));
      if (paneIds.size !== tab.panes.length) {
        context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "panes"], message: "duplicate pane id" });
      }
      for (const pane of tab.panes) { if (paneIdsGlobal.has(pane.id)) context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "panes"], message: "duplicate global pane id" }); paneIdsGlobal.add(pane.id); }
      if (!paneIds.has(tab.activePaneId)) {
        context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "activePaneId"], message: "active pane is missing" });
      }
      const layoutPaneIds = collectLayoutPaneIds(tab.layout);
      if (layoutPaneIds.length !== paneIds.size || layoutPaneIds.some((paneId) => !paneIds.has(paneId))) {
        context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "tabs", tabIndex, "layout"], message: "layout does not match tab panes" });
      }
    }
    if (!tabIds.has(workspace.activeTabId)) {
      context.addIssue({ code: "custom", path: ["workspaces", workspaceIndex, "activeTabId"], message: "active tab is missing" });
    }
  }
  const stack: string[] = [];
  for (const [index, workspace] of state.workspaces.entries()) {
    while (stack.length && stack.at(-1) !== workspace.parentWorkspaceId) stack.pop();
    if (workspace.parentWorkspaceId && !workspaceIds.has(workspace.parentWorkspaceId)) context.addIssue({ code: "custom", path: ["workspaces", index, "parentWorkspaceId"], message: "workspace parent is missing or subtree is not contiguous" });
    if (workspace.parentWorkspaceId && stack.at(-1) !== workspace.parentWorkspaceId) context.addIssue({ code: "custom", path: ["workspaces", index, "parentWorkspaceId"], message: "workspace subtree is not contiguous" });
    if (stack.length >= 4) context.addIssue({ code: "custom", path: ["workspaces", index, "parentWorkspaceId"], message: "workspace tree exceeds maximum depth" });
    stack.push(workspace.id);
  }
  if (state.workspaces.length > 0 && !workspaceIds.has(state.activeWorkspaceId)) {
    context.addIssue({ code: "custom", path: ["activeWorkspaceId"], message: "active workspace is missing" });
  }
  if (state.workspaces.length === 0 && state.activeWorkspaceId) {
    context.addIssue({ code: "custom", path: ["activeWorkspaceId"], message: "active workspace must be empty" });
  }
  const delegationRunIds = new Set<string>();
  for (const [delegationIndex, delegation] of state.delegations.entries()) {
    if (delegationRunIds.has(delegation.runId)) {
      context.addIssue({
        code: "custom",
        path: ["delegations", delegationIndex, "runId"],
        message: "duplicate delegation run id",
      });
    }
    delegationRunIds.add(delegation.runId);
  }
});

export interface ParsedPersistedState {
  state: PersistedState;
  migrated: boolean;
  normalized: boolean;
}

const normalizeNotificationBodies = (
  record: Record<string, unknown>,
): { record: Record<string, unknown>; normalized: boolean } => {
  if (!Array.isArray(record.notifications)) return { record, normalized: false };
  let normalized = false;
  const notifications = record.notifications.map((notification) => {
    if (!notification || typeof notification !== "object" || Array.isArray(notification)) return notification;
    const notificationRecord = notification as Record<string, unknown>;
    const body = notificationRecord.body;
    if (typeof body !== "string" || body.length <= 2000) return notification;
    let end = 2000;
    const finalCodeUnit = body.charCodeAt(end - 1);
    const followingCodeUnit = body.charCodeAt(end);
    if (
      finalCodeUnit >= 0xD800
      && finalCodeUnit <= 0xDBFF
      && followingCodeUnit >= 0xDC00
      && followingCodeUnit <= 0xDFFF
    ) end -= 1;
    normalized = true;
    return { ...notificationRecord, body: body.slice(0, end) };
  });
  return normalized
    ? { record: { ...record, notifications }, normalized }
    : { record, normalized };
};

const migratePreV2State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 2,
  workspaces: Array.isArray(record.workspaces)
    ? record.workspaces.map((workspace) => {
      if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return workspace;
      const workspaceRecord = workspace as Record<string, unknown>;
      return {
        ...workspaceRecord,
        tabs: Array.isArray(workspaceRecord.tabs)
          ? workspaceRecord.tabs.map((tab) => {
            if (!tab || typeof tab !== "object" || Array.isArray(tab)) return tab;
            const tabRecord = tab as Record<string, unknown>;
            return {
              ...tabRecord,
              panes: Array.isArray(tabRecord.panes)
                ? tabRecord.panes.map((pane) => {
                  if (!pane || typeof pane !== "object" || Array.isArray(pane)) return pane;
                  const paneRecord = pane as Record<string, unknown>;
                  if (paneRecord.kind !== "terminal") return pane;
                  const { kind: _legacyKind, ...migratedPane } = paneRecord;
                  return migratedPane;
                })
                : tabRecord.panes,
            };
          })
          : workspaceRecord.tabs,
      };
    })
    : record.workspaces,
});

/** v2 workspaces were a newest-first root array; preserve that exact order as the v3 forest. */
export const migrateV2ToV3State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 3,
  workspaceTreeRevision: 0,
  workspaces: Array.isArray(record.workspaces)
    ? record.workspaces.map((workspace) => {
      if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return workspace;
      const { parentWorkspaceId: _parentWorkspaceId, ...root } = workspace as Record<string, unknown>;
      return root;
    })
    : record.workspaces,
});

/** v3 delegation runs each become the first turn in a durable agent session. */
export const migrateV3ToV4State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 4,
  delegations: Array.isArray(record.delegations)
    ? record.delegations.map((delegation) => {
      if (!delegation || typeof delegation !== "object" || Array.isArray(delegation)) {
        return delegation;
      }
      const delegationRecord = delegation as Record<string, unknown>;
      return {
        ...delegationRecord,
        sessionId: delegationRecord.sessionId ?? delegationRecord.runId,
      };
    })
    : record.delegations,
});

const inferDelegationAttentionReason = (
  delegation: Record<string, unknown>,
): DelegationAttentionReason | undefined => {
  const text = [
    delegation.summary,
    delegation.result,
    delegation.error,
  ].filter((value): value is string => typeof value === "string").join(" ").toLowerCase();
  if (
    /["']outcome["']\s*:\s*["']blocked["']/.test(text)
    || (
      delegation.state === "failed"
      && /\b(blocked|cannot proceed|unable to proceed)\b/.test(text)
    )
  ) {
    return "blocked";
  }
  if (/\b(login|log in|sign in|authenticate|authentication)\b/.test(text)) return "login";
  if (/\b(approval|approve|permission|confirm)\b/.test(text)) return "approval";
  return delegation.state === "waiting" ? "input" : undefined;
};

const machineIdForDelegation = (
  record: Record<string, unknown>,
  delegation: Record<string, unknown>,
): string | undefined => {
  if (!Array.isArray(record.workspaces)) return undefined;
  const workspace = record.workspaces.find(
    (candidate) =>
      candidate
      && typeof candidate === "object"
      && !Array.isArray(candidate)
      && (candidate as Record<string, unknown>).id === delegation.workspaceId,
  ) as Record<string, unknown> | undefined;
  if (!workspace) return undefined;
  const tab = Array.isArray(workspace.tabs)
    ? workspace.tabs.find(
      (candidate) =>
        candidate
        && typeof candidate === "object"
        && !Array.isArray(candidate)
        && (candidate as Record<string, unknown>).id === delegation.tabId,
    ) as Record<string, unknown> | undefined
    : undefined;
  const pane = tab && Array.isArray(tab.panes)
    ? tab.panes.find(
      (candidate) =>
        candidate
        && typeof candidate === "object"
        && !Array.isArray(candidate)
        && (candidate as Record<string, unknown>).id === delegation.paneId,
    ) as Record<string, unknown> | undefined
    : undefined;
  return typeof pane?.machineId === "string"
    ? pane.machineId
    : typeof workspace.machineId === "string"
      ? workspace.machineId
      : undefined;
};

/** v4 delegations gain explicit attention and machine snapshots for fleet prioritization. */
export const migrateV4ToV5State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 5,
  delegations: Array.isArray(record.delegations)
    ? record.delegations.map((delegation) => {
      if (!delegation || typeof delegation !== "object" || Array.isArray(delegation)) {
        return delegation;
      }
      const delegationRecord = delegation as Record<string, unknown>;
      const attentionReason = inferDelegationAttentionReason(delegationRecord);
      const machineId = machineIdForDelegation(record, delegationRecord);
      return {
        ...delegationRecord,
        ...(attentionReason ? { attentionReason } : {}),
        ...(machineId ? { machineId } : {}),
      };
    })
    : record.delegations,
});

/** v5 delegations gain durable state-age and budget-notification timestamps. */
export const migrateV5ToV6State = (
  record: Record<string, unknown>,
): Record<string, unknown> => ({
  ...record,
  schemaVersion: 6,
  delegations: Array.isArray(record.delegations)
    ? record.delegations.map((delegation) => {
      if (!delegation || typeof delegation !== "object" || Array.isArray(delegation)) {
        return delegation;
      }
      const delegationRecord = delegation as Record<string, unknown>;
      return {
        ...delegationRecord,
        stateChangedAt:
          typeof delegationRecord.stateChangedAt === "string"
            ? delegationRecord.stateChangedAt
            : delegationRecord.updatedAt,
      };
    })
    : record.delegations,
});

/** v7 workspaces gain explicit cleanup policy and expiry metadata. */
export const migrateV6ToV7State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 7,
});

/** v8 notifications may carry stable, contentless agent-input deep links. */
export const migrateV7ToV8State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 8,
});

/** v9 agent activity may carry orthogonal scheduled-heartbeat presence. */
export const migrateV8ToV9State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 9,
});

/** v10 widens persisted workspace and tab title bounds for native-name mirroring. */
export const migrateV9ToV10State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 10,
});

const migrateV10ToV11State = (record: Record<string, unknown>): Record<string, unknown> => ({
  ...record,
  schemaVersion: 11,
});

export const parsePersistedState = (input: unknown): ParsedPersistedState => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("state must be a JSON object");
  }
  const record = input as Record<string, unknown>;
  const rawVersion = record.schemaVersion;
  if (typeof rawVersion === "number" && Number.isInteger(rawVersion) && rawVersion > CURRENT_STATE_SCHEMA_VERSION) {
    throw new UnsupportedStateVersionError(rawVersion);
  }
  if (
    rawVersion !== undefined
    && rawVersion !== 0
    && rawVersion !== 1
    && rawVersion !== 2
    && rawVersion !== 3
    && rawVersion !== 4
    && rawVersion !== 5
    && rawVersion !== 6
    && rawVersion !== 7
    && rawVersion !== 8
    && rawVersion !== 9
    && rawVersion !== 10
    && rawVersion !== CURRENT_STATE_SCHEMA_VERSION
  ) {
    throw new Error("state schemaVersion must be a supported integer");
  }
  const migrated = rawVersion !== CURRENT_STATE_SCHEMA_VERSION;
  const v2Candidate = rawVersion !== undefined && rawVersion >= 2
    ? record
    : migratePreV2State(record);
  const v3Candidate = rawVersion !== undefined && rawVersion >= 3
    ? record
    : migrateV2ToV3State(v2Candidate);
  const v4Candidate = rawVersion !== undefined && rawVersion >= 4
    ? record
    : migrateV3ToV4State(v3Candidate);
  const v5Candidate = rawVersion !== undefined && rawVersion >= 5
    ? record
    : migrateV4ToV5State(v4Candidate);
  const v6Candidate = rawVersion !== undefined && rawVersion >= 6
    ? record
    : migrateV5ToV6State(v5Candidate);
  const v7Candidate = rawVersion !== undefined && rawVersion >= 7
    ? record
    : migrateV6ToV7State(v6Candidate);
  const v8Candidate = rawVersion !== undefined && rawVersion >= 8
    ? record
    : migrateV7ToV8State(v7Candidate);
  const v9Candidate = rawVersion !== undefined && rawVersion >= 9
    ? record
    : migrateV8ToV9State(v8Candidate);
  const v10Candidate = rawVersion !== undefined && rawVersion >= 10
    ? record
    : migrateV9ToV10State(v9Candidate);
  const candidate = rawVersion === CURRENT_STATE_SCHEMA_VERSION
    ? record
    : migrateV10ToV11State(v10Candidate);
  const normalized = normalizeNotificationBodies(candidate);
  return {
    state: persistedStateSchema.parse(normalized.record),
    migrated,
    normalized: normalized.normalized,
  };
};

const collectLayoutPaneIds = (node: LayoutNode): string[] =>
  node.type === "pane"
    ? [node.paneId]
    : [...collectLayoutPaneIds(node.first), ...collectLayoutPaneIds(node.second)];
