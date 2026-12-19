import type { KeybindingMap } from "./keybindings.js";

export type { KeybindingAction, KeybindingMap } from "./keybindings.js";

export type MachineKind = "local" | "ssh" | "powershell" | "powershell-ssh" | "service";
export type MachinePlatform = "linux" | "mac" | "win";
export type SessionBackend = "auto" | "pty" | "tmux" | "screen" | "agent";
export type StreamProvider = "mediamtx" | "moonlight-gateway";
export type StreamReasonKind = "provider" | "gateway" | "upstream" | "target";
export type MachineVersionStatus = "current" | "outdated" | "unknown";
export const TERMINAL_COLOR_SCHEME_IDS = [
  "wmux",
  "flock",
  "catppuccin-mocha",
  "dracula",
  "nord",
  "solarized-dark",
  "gruvbox-dark",
  "tokyo-night",
] as const;
export type TerminalColorSchemeId = (typeof TERMINAL_COLOR_SCHEME_IDS)[number];
export type TerminalColorMode = "dark" | "light";
export const TERMINAL_COLOR_SCHEME_MODES: Record<TerminalColorSchemeId, TerminalColorMode> = {
  wmux: "dark",
  flock: "dark",
  "catppuccin-mocha": "dark",
  dracula: "dark",
  nord: "dark",
  "solarized-dark": "dark",
  "gruvbox-dark": "dark",
  "tokyo-night": "dark",
};
export type InactiveTabStreaming = "suspend" | "live";
export type TuiFrameRate = 15 | 30 | 60;
export type TerminalScrollMode = "batched" | "immediate";
export type DelegationMode = "review" | "change" | "deploy";

export const MIN_DELEGATION_WAIT_TIMEOUT_SECONDS = 0.1;
export const MAX_DELEGATION_WAIT_TIMEOUT_SECONDS = 14_400;
export const DEFAULT_DELEGATION_WAIT_TIMEOUT_SECONDS: Record<DelegationMode, number> = {
  review: 1_800,
  change: 7_200,
  deploy: 7_200,
};
export const DEFAULT_DELEGATION_NOTIFICATION_BUDGET_SECONDS = {
  running: 7_200,
  waiting: 300,
} as const;
export const MIN_DELEGATION_NOTIFICATION_BUDGET_SECONDS = 1;
export const MAX_DELEGATION_NOTIFICATION_BUDGET_SECONDS = 7 * 24 * 60 * 60;

export interface DelegationNotificationBudgets {
  running: number;
  waiting: number;
}

export interface DelegationConfig {
  preferHeadless: boolean;
  waitTimeoutSeconds: Record<DelegationMode, number>;
  notificationBudgetSeconds: DelegationNotificationBudgets;
  waitTimeoutBoundsSeconds: {
    min: number;
    max: number;
  };
}

/** Browser-safe stream configuration. Server-only credentials never cross this boundary. */
export interface MachineStreamConfig {
  provider?: StreamProvider;
  gatewayUrl?: string;
  gatewayOpenUrl?: string;
}

export interface MachineStatus {
  id: string;
  name: string;
  kind: MachineKind;
  platform: MachinePlatform;
  host?: string;
  user?: string;
  port?: number;
  sessionBackend?: SessionBackend;
  agentUrl?: string;
  agentPort?: number;
  reachable: boolean;
  stream?: MachineStreamConfig;
  reason?: string;
  checkedAt: string;
  endpoint?: string;
  backendDetail?: string;
  releaseVersion: string;
  runtimeVersion?: string;
  expectedRuntimeVersion?: string;
  runtimeProtocolVersion?: number;
  expectedRuntimeProtocolVersion?: number;
  helperBundleVersion?: string;
  expectedHelperBundleVersion?: string;
  versionStatus?: MachineVersionStatus;
  health?: Record<string, unknown>;
  source?: "config" | "registered";
  registeredAt?: string;
  lastSeenAt?: string;
  expiresAt?: string;
  online?: boolean;
}

export interface HibernatedAgyState {
  conversationId: string;
  hibernatedAt: string;
  cwd?: string;
}

export interface PaneState {
  id: string;
  machineId: string;
  /** Windows agent generation port pinned for restart-safe side-by-side rollouts. */
  agentPort?: number;
  title: string;
  cwd?: string;
  status: "idle" | "running" | "exited";
  exitCode?: number | null;
  hibernatedAgy?: HibernatedAgyState;
  createdAt: string;
}

export type RepositoryReviewKind = "working-tree";
export type RepositoryFileStatus =
  | "unmodified"
  | "modified"
  | "type-changed"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "unmerged"
  | "untracked"
  | "unknown";
export type RepositoryBinaryState = "yes" | "no" | "unknown";
export type RepositoryPathEncoding = "utf8" | "sanitized" | "undecodable";
export type RepositoryPatchTruncationReason =
  | "git-output"
  | "patch-bytes"
  | "hunks"
  | "lines"
  | "long-line"
  | "sanitized"
  | "undecodable"
  | "untracked-bytes"
  | "untracked-total-bytes";

export interface WorkingTreeReviewRequest {
  kind: "working-tree";
}

export interface RepositoryPatch {
  text: string;
  capturedBytes: number;
  hunkCount: number;
  lineCount: number;
  truncated: boolean;
  truncationReasons: RepositoryPatchTruncationReason[];
}

export interface RepositoryFileSummary {
  path: string;
  pathEncoding: RepositoryPathEncoding;
  originalPath?: string;
  originalPathEncoding?: RepositoryPathEncoding;
  indexStatus: RepositoryFileStatus;
  workingTreeStatus: RepositoryFileStatus;
  tracked: boolean;
  binary: RepositoryBinaryState;
  submodule: boolean;
  submoduleState?: string;
  headMode?: string;
  indexMode?: string;
  workingTreeMode?: string;
  modeOnly: boolean | "unknown";
  untrackedPatch?: RepositoryPatch;
  contentOmitted?: "binary" | "limit" | "undecodable-path" | "unsafe-path" | "symlink" | "unsupported-file";
}

export interface RepositorySnapshotLimits {
  timeoutMs: number;
  totalGitOutputBytes: number;
  patchBytes: number;
  fileCount: number;
  hunkCount: number;
  lineCount: number;
  pathBytes: number;
  longLineBytes: number;
  untrackedFileBytes: number;
  totalUntrackedBytes: number;
}

export interface WorkingTreeSnapshot {
  kind: "working-tree";
  contentRevision: string;
  headRevision: string | null;
  consistency: "verified" | "best-effort";
  ignoredFilesExcluded: true;
  complete: boolean;
  filesTruncated: boolean;
  observedFileCount: number;
  files: RepositoryFileSummary[];
  stagedPatch: RepositoryPatch;
  workingTreePatch: RepositoryPatch;
  limits: RepositorySnapshotLimits;
}

export type RepositoryReviewErrorCode =
  | "pane_not_found"
  | "repository_review_non_local"
  | "repository_cwd_invalid"
  | "repository_not_found"
  | "repository_changed"
  | "repository_timeout"
  | "repository_cancelled"
  | "repository_output_too_large"
  | "repository_process_failed";

export type TitleSource = "default" | "auto" | "user";
export type WorkspaceCreator = "user" | "agent";
export type WorkspaceCleanupPolicy = "on-success";
export type WorkspaceReorderPosition = "before" | "after" | "into" | "out-of";
export type SplitDirection = "horizontal" | "vertical";

export type LayoutNode =
  | { type: "pane"; paneId: string }
  | { type: "split"; direction: SplitDirection; first: LayoutNode; second: LayoutNode; ratio: number };

export interface SurfaceTab {
  id: string;
  title: string;
  titleSource?: TitleSource;
  activePaneId: string;
  layout: LayoutNode;
  panes: PaneState[];
  createdAt: string;
}

export interface Workspace {
  id: string;
  name: string;
  createdBy?: WorkspaceCreator;
  /** Agent-owned one-shot work may close after success and always has a bounded lifetime. */
  cleanupPolicy?: WorkspaceCleanupPolicy;
  cleanupAt?: string;
  /** Parent is represented by preorder placement in workspaces, never an order key. */
  parentWorkspaceId?: string;
  nameSource?: TitleSource;
  descriptor?: string;
  descriptorSource?: TitleSource;
  machineId: string;
  activeTabId: string;
  tabs: SurfaceTab[];
  createdAt: string;
  updatedAt: string;
}

export interface TerminalNotification {
  id: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  title: string;
  subtitle: string;
  body: string;
  createdAt: string;
  read: boolean;
  agentInputRequestId?: string;
  href?: string;
}

export interface TerminalMedia {
  id: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  name: string;
  mimeType: string;
  data: string;
  createdAt: string;
}

export interface TerminalClipboard {
  id: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  text: string;
  createdAt: string;
}

export interface AgentActivity {
  id: string;
  runId?: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  agent: string;
  status: string;
  /** True while this Prime session has at least one active scheduled heartbeat. */
  heartbeatActive?: boolean;
  title: string;
  summary: string;
  message?: string;
  createdAt: string;
}

export interface AgentInputQuestion {
  header: string;
  question: string;
  options: Array<{ label: string; description: string }>;
  multiple: boolean;
  custom: boolean;
}

export type AgentInputRequestState =
  | "pending"
  | "answered"
  | "rejected"
  | "failed"
  | "cancelled"
  | "closed";

export interface AgentInputRequest {
  id: string;
  sourceId: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  machineId?: string;
  openCodeSessionId: string;
  openCodeRequestId: string;
  generation: number;
  questions: AgentInputQuestion[];
  state: AgentInputRequestState;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  resolution?: "user" | "terminal" | "plugin" | "pane-closed" | "source-revoked" | "migration-unbound";
}

export type AgentInputAnswerResult =
  | { outcome: "delivered" }
  | { outcome: "already_resolved" }
  | { outcome: "conflict"; code: string }
  | { outcome: "invalid_answers" }
  | { outcome: "source_unavailable" }
  | { outcome: "delivery_timeout" }
  | { outcome: "sdk_error"; code: string; retryable: boolean };

export type DelegationState =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "error"
  | "cancelled"
  | "stopped"
  | "timed_out"
  | "interrupted";

export type DelegationAttentionReason =
  | "approval"
  | "login"
  | "blocked"
  | "input";

export type AgentTimelineEntryKind =
  | "prompt"
  | "status"
  | "outcome"
  | "snapshot";

export interface AgentTimelineSnapshotLink {
  id: string;
  kind: RepositoryReviewKind;
  url: string;
  capturedAt: string;
  complete: boolean;
  filesTouched: string[];
}

export interface AgentTimelineEntry {
  id: string;
  sessionId: string;
  turnId: string;
  runId?: string;
  kind: AgentTimelineEntryKind;
  actor: "user" | "agent" | "system";
  text: string;
  state?: DelegationState;
  filesTouched: string[];
  snapshot?: AgentTimelineSnapshotLink;
  createdAt: string;
}

export interface AgentSessionTimeline {
  id: string;
  runtime: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  createdAt: string;
  updatedAt: string;
  entries: AgentTimelineEntry[];
}

export interface DelegationRecord {
  runId: string;
  sessionId: string;
  state: DelegationState;
  runtime: string;
  title: string;
  summary: string;
  result: string;
  error: string;
  attentionReason?: DelegationAttentionReason;
  observerError?: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  machineId?: string;
  stateChangedAt: string;
  budgetNotifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type AgentFollowUpAction = "continue" | "review";

export interface AgentFollowUpRequest {
  action: AgentFollowUpAction;
  prompt?: string;
  model?: string;
  writeAccess?: boolean;
  unattended?: boolean;
}

export interface AgentFollowUpResult {
  action: AgentFollowUpAction;
  runId: string;
  sessionId: string;
  delegation: DelegationRecord;
  timeline: AgentSessionTimeline;
  snapshot?: AgentTimelineSnapshotLink;
}

export interface TerminalRun {
  id: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  command: string;
  status: "started" | "completed" | "failed";
  exitCode?: number | null;
  startedAt: string;
  completedAt?: string;
}

export interface StreamStatus {
  machineId: string;
  checkedAt: string;
  provider: StreamProvider;
  path: string;
  live: boolean;
  requested: boolean;
  requestCount: number;
  requestedUntil?: string;
  viewerCount: number;
  startedAt?: string;
  webRtcUrl: string;
  openUrl: string;
  gatewayUrl?: string;
  publishRtspUrl?: string;
  publishWhipUrl?: string;
  inputEnabled?: boolean;
  reason?: string;
  reasonKind?: StreamReasonKind;
}

export const AGY_AUTO_HIBERNATE_HOURS = [0, 1, 4, 12, 24] as const;
export type AgyAutoHibernateHours = (typeof AGY_AUTO_HIBERNATE_HOURS)[number];

export interface WmuxSettings {
  terminalFontSize: number;
  terminalScrollbackRows: number;
  colorScheme: TerminalColorSchemeId;
  inactiveTabStreaming: InactiveTabStreaming;
  tuiFrameRate: TuiFrameRate;
  terminalScrollMode: TerminalScrollMode;
  /** Keep sidebar rows partitioned by their presentation host. */
  groupSidebarSessionsByHost: boolean;
  /** Open internal side-panel links (local files & local/tailnet web URLs) on plain single-click. */
  singleClickInternalLinks: boolean;
  /** Automatically hibernate idle Antigravity (agy) panes after this many hours (0 = off). */
  agyAutoHibernateHours: AgyAutoHibernateHours;
  machineAliases: Record<string, string>;
  collapsedWorkspaceIds: string[];
  favoriteWorkspaceIds: string[];
}

export const DEFAULT_TERMINAL_FONT_FAMILY =
  '"Fira Code", "Cascadia Code", "Cascadia Mono", Consolas, "Courier New", monospace';
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 24;

export type ScopedCredentialKind = "automation" | "helper";

export interface ScopedCredentialMetadata {
  kind: ScopedCredentialKind;
  issuedAt: number;
  expiresAt: number;
  rotatable: boolean;
}

export interface BootstrapPayload {
  eventRevision: number;
  revision: number;
  workspaceTreeRevision: number;
  healthEpoch: number;
  machines: MachineStatus[];
  workspaces: Workspace[];
  activeWorkspaceId: string;
  notifications: TerminalNotification[];
  agentEvents: AgentActivity[];
  delegations: DelegationRecord[];
  agentTimelines: AgentSessionTimeline[];
  runs: TerminalRun[];
  delegation: DelegationConfig;
  terminalFontFamily: string;
  settings: WmuxSettings;
  keybindings: KeybindingMap;
  settingsDefaults: WmuxSettings;
  streams: StreamStatus[];
  agentInputRequests: AgentInputRequest[];
  scopedCredentials?: ScopedCredentialMetadata[];
}

export interface EventCollectionDelta<T> {
  upserted: T[];
  removedIds: string[];
  order?: string[];
}

export interface EventWorkspaceDelta {
  items?: EventCollectionDelta<Workspace>;
  activeWorkspaceId?: string;
  workspaceTreeRevision?: number;
}

export interface EventDelegationDelta {
  events?: EventCollectionDelta<AgentActivity>;
  delegations?: EventCollectionDelta<DelegationRecord>;
  timelines?: EventCollectionDelta<AgentSessionTimeline>;
}

export interface EventStateDelta {
  type: "delta";
  baseEventRevision: number;
  eventRevision: number;
  revision: number;
  healthEpoch: number;
  workspaces?: EventWorkspaceDelta;
  notifications?: EventCollectionDelta<TerminalNotification>;
  agents?: EventDelegationDelta;
  runs?: EventCollectionDelta<TerminalRun>;
  settings?: WmuxSettings;
  agentInputRequests?: EventCollectionDelta<AgentInputRequest>;
}

export interface DurableSessionAuditRow {
  backend: "tmux" | "screen" | "agent";
  name: string;
  paneId: string;
  attached: boolean;
  detail: string;
  activePane: boolean;
  status: "active" | "duplicate" | "orphan" | "unreachable";
  cleanupAllowed: boolean;
  remote?: boolean;
  machineId?: string;
  machineName?: string;
  endpoint?: string;
  cleanupKey?: string;
}

export interface DurableSessionMissingRow {
  paneId: string;
  name: string;
}

export interface DurableSessionAudit {
  summary: {
    statePath: string;
    activePaneCount: number;
    sessionCount: number;
    orphanCount: number;
    duplicateCount: number;
    missingCount: number;
    unreachableCount?: number;
  };
  sessions: DurableSessionAuditRow[];
  missing: DurableSessionMissingRow[];
}

export interface DoctorPaneReport {
  paneId: string;
  title: string;
  machineId: string;
  machineName: string;
  status: PaneState["status"];
  exitCode?: number | null;
  driver: "pty" | "session-agent" | "windows-agent";
  transport: "pty" | "local-multiplexer" | "ssh-multiplexer" | "session-agent" | "windows-agent";
  restartDurable: boolean;
  capabilitySource?: "live" | "unconfirmed";
  replay: boolean;
  cwd: "osc7" | "multiplexer" | "agent";
  machineReachable: boolean;
  issue?: string;
}

export interface CodexObservation {
  status: "starting" | "active" | "unknown" | "backing_off" | "stopped";
  reason?: string;
  receivedAt: number;
  sampledAt?: number;
  lastSuccessAt?: number;
  counters: Record<string, number>;
  pluginVersion?: string;
  stale: boolean;
}

export interface CodexBindingDiagnostic {
  workspaceId: string;
  tabId: string;
  paneId: string;
  sessionId: string;
  expiresAt: string;
  binding: "live" | "unavailable" | "expired";
  workspaceOwnership: "user" | "auto" | "default";
  tabOwnership: "user" | "auto" | "default";
  naming?: CodexObservation;
  activity?: CodexObservation;
}

export interface CodexDiagnosticReport {
  bindings: CodexBindingDiagnostic[];
  pendingCount: number;
  expiredCount: number;
  compatibility: { cli: "unverified"; server: "unverified"; pluginVersions: string[] };
}

export interface DoctorReport {
  codex?: CodexDiagnosticReport;
  checkedAt: string;
  persistence?: {
    dirty: boolean;
    failureCount: number;
    lastSuccessAt?: string;
    errorCode?: string;
  };
  summary: {
    paneCount: number;
    restartDurablePaneCount: number;
    exitedPaneCount: number;
    unreachableMachineCount: number;
    sessionIssueCount: number;
  };
  panes: DoctorPaneReport[];
}

export type PaneClientMessage =
  | { type: "input"; data: string; terminalResponse?: boolean; sequence?: number }
  | { type: "resize"; cols: number; rows: number; foreground?: boolean }
  | { type: "activate"; cols: number; rows: number; foreground?: boolean };

export type PaneReplayKind = "raw" | "checkpoint";

/**
 * How a pane's geometry reaches the browser.
 *
 * `local`: the browser resizes its terminal as soon as its container changes,
 * because the remote application redraws after the resize.
 * `sequenced`: the pane's size changes only at the exact output position where
 * the remote side applied it, announced by a `size` message in stream order,
 * and the terminal model reproduces the remote reflow selected by
 * `resizeMode`. Session-agent panes use this: ConPTY emits nothing when it
 * resizes, so a browser that resizes early renders old-geometry output into
 * the new grid.
 */
export type PaneGeometryMode = "local" | "sequenced";
export type PaneResizeMode = "native" | "conpty";
export type PaneStartupPhase =
  | "connecting"
  | "checking-agent"
  | "staging-helpers"
  | "starting-generation"
  | "creating-session"
  | "replaying";

export type PaneServerMessage =
  | { type: "starting"; paneId: string; phase: PaneStartupPhase; label: string }
  | {
      type: "ready";
      paneId: string;
      pid: number;
      title: string;
      status: PaneState["status"];
      cols: number;
      rows: number;
      resizeOwner: boolean;
      replay: string;
      replayKind: PaneReplayKind;
      geometry?: PaneGeometryMode;
      resizeMode?: PaneResizeMode;
      outputOnly?: boolean;
      waitForRefresh?: true;
    }
  | {
      type: "size";
      paneId: string;
      cols: number;
      rows: number;
      resizeOwner: boolean;
      geometry?: PaneGeometryMode;
      resizeMode?: PaneResizeMode;
    }
  | { type: "output"; paneId: string; data: string; inputSequence?: number }
  | { type: "title"; paneId: string; title: string }
  | { type: "exit"; paneId: string; code: number | null }
  | { type: "removed"; paneId: string };

export type EventClientMessage =
  | { type: "stream-request"; machineId: string; requestId: string; ttlMs?: number }
  | { type: "stream-release"; machineId: string; requestId: string };

export type EventServerMessage =
  | { type: "ready" }
  | { type: "snapshot"; reason: string; revision: number; state: BootstrapPayload }
  | EventStateDelta
  | { type: "health"; revision: number; healthEpoch: number; machines?: MachineStatus[]; streams?: StreamStatus[] }
  | { type: "notification"; notification: TerminalNotification }
  | { type: "media"; media: TerminalMedia }
  | { type: "clipboard"; clipboard: TerminalClipboard }
  | { type: "state" };
