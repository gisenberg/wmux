import type http from "node:http";
import type { CodexTasksService } from "../codex-tasks.js";
import type { AgentFollowUpService } from "../agent-follow-up.js";
import type { AgentSessionService } from "../agent-sessions.js";
import type { AgyHibernationService } from "../agy-hibernation.js";
import type { AuthConfig, AuthPrincipal } from "../auth.js";
import type { BrowserSessionStore } from "../browser-session-store.js";
import type { ScopedCredentialStore } from "../scoped-credential-store.js";
import type { HostRegistry } from "../host-registry.js";
import type { LoginAttemptThrottle } from "../login-throttle.js";
import type { RepositoryReviewService } from "../repository-review.js";
import type { SessionManager } from "../session-manager.js";
import type { SettingsStore } from "../settings.js";
import type { StaticMachineStore } from "../static-machine-store.js";
import type { StateStore } from "../state.js";
import type { AgentInputRequestStore } from "../agent-input-request-store.js";
import type { AgentInputCredentialStore } from "../agent-input-credential-store.js";
import type { AgentInputRegistrationCapability } from "../agent-input-credential-store.js";
import type { AgentInputRelay } from "../agent-input-relay.js";
import type { StreamRequestStore } from "../streams.js";
import type {
  MachineConfig,
  MachineStatus,
  PaneState,
  StreamStatus,
} from "../types.js";

export type ApiMethod = "GET" | "POST" | "PUT" | "DELETE";
type ScopedPrincipal = "automation" | "helper";
export type RouteAccess = "public" | "normal" | "registration" | "agent-input-registration" | "agent-input-source";

export interface HttpRoutePolicy {
  id: string;
  method: string;
  pattern: RegExp;
  access: RouteAccess;
  scoped?: readonly ScopedPrincipal[];
  browserSessionOnly?: boolean;
  browserDenied?: boolean;
  registeredHost?: boolean;
  userOnly?: boolean;
}

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export interface ServerDeps {
  codexTasks: CodexTasksService;
  bindHost: string;
  auth: AuthConfig;
  browserSessions?: BrowserSessionStore;
  scopedCredentials?: ScopedCredentialStore;
  agentInputRequests: AgentInputRequestStore;
  agentInputCredentials: AgentInputCredentialStore;
  agentInputRelay: AgentInputRelay;
  agentInputEnabled: boolean;
  issueAgentInputRegistrationCapability: (paneId: string) => AgentInputRegistrationCapability;
  browserSessionCookieSecure?: boolean;
  agentFollowUps: AgentFollowUpService;
  agentSessions: AgentSessionService;
  agyHibernation?: AgyHibernationService;
  trustedProxies: ReadonlySet<string>;
  loginAttempts: LoginAttemptThrottle;
  state: StateStore;
  sessions: SessionManager;
  settings: SettingsStore;
  staticMachines?: StaticMachineStore;
  hostRegistry?: HostRegistry;
  streamRequests: StreamRequestStore;
  repositoryReviews: RepositoryReviewService;
  currentMachines: () => MachineConfig[];
  currentPayload: () => unknown;
  bootstrapFresh: () => Promise<unknown>;
  refreshMachineStatuses: (publish?: boolean, force?: boolean) => Promise<void>;
  refreshStreamStatuses: (publish?: boolean, force?: boolean) => Promise<void>;
  getMachineStatuses: () => MachineStatus[];
  getStreamStatuses: () => StreamStatus[];
  connectedEventClients?: () => number;
  markStreamMutation: () => void;
  notifyScopedCredentialsChanged?: () => void;
  resolveMachineId: (
    machines: MachineConfig[],
    requested?: string,
    fallback?: string,
  ) => string;
  cwdForSourcePane: (
    machines: MachineConfig[],
    sourcePane: PaneState | undefined,
    targetMachineId: string,
  ) => Promise<string | undefined>;
}

export interface RouteContext {
  url: URL;
  request: http.IncomingMessage;
  response: http.ServerResponse;
  principal: AuthPrincipal;
  machines: MachineConfig[];
  match?: RegExpMatchArray;
  deps: ServerDeps;
  sendJson: (
    status: number,
    payload: unknown,
    headers?: Record<string, string>,
  ) => void;
  readJsonBody: (maxBytes?: number) => Promise<unknown>;
  readBinaryBody: (maxBytes?: number) => Promise<Buffer>;
}

export interface ApiRoute {
  id: string;
  method: ApiMethod;
  pattern: RegExp | string;
  policy: HttpRoutePolicy;
  handler: (ctx: RouteContext) => Promise<void>;
}

const exactPattern = (pattern: string): RegExp =>
  new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

export const routePolicy = (
  id: string,
  method: ApiMethod,
  pattern: RegExp | string,
  access: HttpRoutePolicy["access"] = "normal",
  scoped?: HttpRoutePolicy["scoped"],
  browserSessionOnly = false,
  registeredHost = false,
  browserDenied = false,
): HttpRoutePolicy => ({
  id,
  method,
  pattern: typeof pattern === "string" ? exactPattern(pattern) : pattern,
  access,
  scoped,
  browserSessionOnly,
  registeredHost,
  browserDenied,
});

export interface MatchedApiRoute {
  route: ApiRoute;
  match?: RegExpMatchArray;
}

export const matchApiRoute = (
  routes: readonly ApiRoute[],
  method: string | undefined,
  pathname: string,
): MatchedApiRoute | undefined => {
  for (const route of routes) {
    if (route.method !== method) continue;
    if (typeof route.pattern === "string") {
      if (route.pattern === pathname) return { route };
      continue;
    }
    const match = pathname.match(route.pattern);
    if (match) return { route, match };
  }
  return undefined;
};
