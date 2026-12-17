import type { ScopedCredentialMetadata } from "./types";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;

export const SCOPED_CREDENTIAL_WARNING_WINDOW_MS = 14 * DAY_MS;
export const SCOPED_CREDENTIAL_CRITICAL_WINDOW_MS = 3 * DAY_MS;

export type ScopedCredentialWarningLevel = "expired" | "critical" | "warning";
export type ScopedCredentialExpiryState = ScopedCredentialWarningLevel | "ok";

export interface ScopedCredentialWarningItem {
  credential: ScopedCredentialMetadata;
  state: ScopedCredentialWarningLevel;
  remainingMs: number;
}

export interface ScopedCredentialWarningSummary {
  level: ScopedCredentialWarningLevel | null;
  items: ScopedCredentialWarningItem[];
  headline: string;
  detail: string;
  signature: string;
}

const SEVERITY_RANK: Record<ScopedCredentialWarningLevel, number> = {
  expired: 3,
  critical: 2,
  warning: 1,
};

export const classifyScopedCredentialExpiry = (
  credential: Pick<ScopedCredentialMetadata, "expiresAt">,
  nowMs: number = Date.now(),
): ScopedCredentialExpiryState => {
  const remainingMs = credential.expiresAt - nowMs;
  if (remainingMs <= 0) return "expired";
  if (remainingMs <= SCOPED_CREDENTIAL_CRITICAL_WINDOW_MS) return "critical";
  if (remainingMs <= SCOPED_CREDENTIAL_WARNING_WINDOW_MS) return "warning";
  return "ok";
};

export const formatCredentialDuration = (absMs: number): string => {
  const clamped = Math.max(0, absMs);
  if (clamped >= DAY_MS) {
    const days = Math.max(1, Math.round(clamped / DAY_MS));
    return days === 1 ? "1 day" : `${days} days`;
  }
  if (clamped >= HOUR_MS) {
    const hours = Math.max(1, Math.round(clamped / HOUR_MS));
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return "<1 hour";
};

const joinKinds = (items: readonly ScopedCredentialWarningItem[]): string => {
  const kinds = [...new Set(items.map((item) => item.credential.kind))];
  if (kinds.length <= 1) return kinds[0] ?? "";
  return `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}`;
};

export const evaluateScopedCredentialWarnings = (
  credentials: readonly ScopedCredentialMetadata[] | undefined,
  nowMs: number = Date.now(),
): ScopedCredentialWarningSummary => {
  if (!credentials?.length) {
    return { level: null, items: [], headline: "", detail: "", signature: "" };
  }

  const items: ScopedCredentialWarningItem[] = [];
  for (const credential of credentials) {
    const state = classifyScopedCredentialExpiry(credential, nowMs);
    if (state === "ok") continue;
    items.push({
      credential,
      state,
      remainingMs: credential.expiresAt - nowMs,
    });
  }

  if (items.length === 0) {
    return { level: null, items: [], headline: "", detail: "", signature: "" };
  }

  items.sort((left, right) =>
    (SEVERITY_RANK[right.state] - SEVERITY_RANK[left.state])
    || (left.credential.expiresAt - right.credential.expiresAt)
    || left.credential.kind.localeCompare(right.credential.kind));

  const level = items[0]!.state;
  const expiredItems = items.filter((item) => item.state === "expired");
  let headline: string;
  let detail: string;

  if (expiredItems.length > 0) {
    const kinds = joinKinds(expiredItems);
    const plural = expiredItems.length > 1 ? "s" : "";
    headline = `Scoped ${kinds} credential${plural} expired`;
    const includesHelper = expiredItems.some((item) => item.credential.kind === "helper");
    const includesAutomation = expiredItems.some((item) => item.credential.kind === "automation");
    if (includesHelper && includesAutomation) {
      detail = "Agent hooks, sidebar status updates, and CLI automation fail until rotated.";
    } else if (includesHelper) {
      detail = "Agent hooks and sidebar status updates fail until rotated.";
    } else {
      detail = "CLI automation requests fail until rotated.";
    }
  } else {
    const soonest = items[0]!;
    const kinds = joinKinds(items);
    const plural = items.length > 1 ? "s" : "";
    const verb = items.length > 1 ? "expire" : "expires";
    headline = `Scoped ${kinds} credential${plural} ${verb} in ${formatCredentialDuration(soonest.remainingMs)}`;
    detail = "Rotate before expiry so agent hooks and automation keep working.";
  }

  const signature = items
    .map((item) => `${item.credential.kind}:${item.state}:${item.credential.expiresAt}`)
    .join("|");

  return { level, items, headline, detail, signature };
};

export const formatScopedCredentialExpiryDetail = (
  credential: ScopedCredentialMetadata,
  formattedTimestamp: string,
  nowMs: number = Date.now(),
  canRotate: boolean = true,
): string => {
  const state = classifyScopedCredentialExpiry(credential, nowMs);
  const suffix = !credential.rotatable
    ? " / environment-backed"
    : canRotate
      ? ""
      : " / sign in with password to rotate";
  if (state === "expired") {
    return `EXPIRED ${formatCredentialDuration(nowMs - credential.expiresAt)} ago (${formattedTimestamp})${suffix}`;
  }
  if (state === "critical" || state === "warning") {
    return `expires in ${formatCredentialDuration(credential.expiresAt - nowMs)} (${formattedTimestamp})${suffix}`;
  }
  return `expires ${formattedTimestamp}${suffix}`;
};
