import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { durableSessionName } from "./durable-session.js";
import type { SettingsStore } from "./settings.js";
import type { StateStore } from "./state.js";
import type { AgentActivity, MachineConfig } from "./types.js";

const AGY_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ACTIVE_AGENT_STATUSES = new Set([
  "running",
  "started",
  "working",
  "waiting",
]);

/**
 * A hibernation marker ends only when agy is demonstrably running again: an
 * active-status event that arrives after the hibernation. Terminal events from
 * the process being stopped (completed, interrupted, SessionEnd) keep it.
 */
export const agyEventEndsHibernation = (
  status: string,
  eventCreatedAt: string,
  hibernatedAt: string,
): boolean => {
  if (!ACTIVE_AGENT_STATUSES.has(status)) return false;
  const eventMs = Date.parse(eventCreatedAt);
  const hibernatedMs = Date.parse(hibernatedAt);
  return Number.isFinite(eventMs) && Number.isFinite(hibernatedMs) && eventMs > hibernatedMs;
};

const WRAPPER_SHELLS = new Set(["sh", "dash", "bash", "zsh"]);

const AGY_BG_TASK_START_RE = /^Created At:\s*([^\n]+)\nTool is running as a background task with task id:\s*(\S+)(?:\n|$)/;
const AGY_BG_TASK_DESC_RE = /^Task Description:\s*(.+)$/m;
const AGY_BG_TASK_CANCEL_RE = /(?:^|\n)Task\s+"([^"]+)"\s+cancelled\.(?:\s*$|\n)/;
const AGY_BG_TASK_LIST_RE = /You have\s+(\d+)\s+background task\(s\) currently running(?::\s*(\[[\s\S]*\]))?/;
const AGY_BG_TASK_NONE_RE = /No background tasks are currently running\./;
const AGY_BG_TASK_SENDER_RE = /\[Message\][^\n]*?\bsender=(\S+)/;
const AGY_BG_TASK_ITER_RE = /\(iteration\s+(\d+)\)\s*(?:<\/SYSTEM_MESSAGE>\s*)?$/;

const DB_QUERY_PYTHON = `
import json, os, sqlite3, stat, sys, urllib.parse
conversation_id = sys.argv[1]
app_data_dir = sys.argv[2]
db_path = os.path.join(app_data_dir, "conversation_summaries.db")
try:
    st = os.lstat(db_path)
    if not stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode):
        sys.exit(0)
except OSError:
    sys.exit(0)
uri = f"file:{urllib.parse.quote(os.path.abspath(db_path), safe='/')}?mode=ro"
con = None
try:
    con = sqlite3.connect(uri, uri=True, timeout=0.5)
    cols = {
        str(info[1])
        for info in con.execute("PRAGMA table_info(conversation_summaries)").fetchall()
        if len(info) > 1
    }
    has_killed = "killed" in cols
    has_not_fully_idle = "not_fully_idle" in cols
    nfi_expr = "COALESCE(not_fully_idle, 0)" if has_not_fully_idle else "0"
    row = con.execute(
        f"SELECT status, {nfi_expr} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1",
        (conversation_id,),
    ).fetchone()
    if row is None:
        sys.exit(0)
    status_val = str(row[0] or "").strip()
    not_fully_idle = bool(row[1])
    alive_filter = " AND COALESCE(killed, 0) = 0" if has_killed else ""
    active_expr = (
        "(status != 'CASCADE_RUN_STATUS_IDLE' OR COALESCE(not_fully_idle, 0) != 0)"
        if has_not_fully_idle
        else "status != 'CASCADE_RUN_STATUS_IDLE'"
    )
    child_active = con.execute(
        f"""
        WITH RECURSIVE descendants(id) AS (
            SELECT conversation_id FROM conversation_summaries
            WHERE parent_conversation_id = ?{alive_filter}
            UNION
            SELECT cs.conversation_id FROM conversation_summaries cs
            JOIN descendants d ON cs.parent_conversation_id = d.id
            WHERE 1=1{alive_filter.replace('killed', 'cs.killed')}
        )
        SELECT 1 FROM conversation_summaries
        WHERE conversation_id IN (SELECT id FROM descendants)
          AND {active_expr}
        LIMIT 1
        """,
        (conversation_id,),
    ).fetchone()
    print(json.dumps({
        "status": status_val,
        "notFullyIdle": not_fully_idle,
        "hasActiveDescendant": child_active is not None,
    }))
except sqlite3.Error:
    sys.exit(0)
finally:
    if con is not None:
        try:
            con.close()
        except sqlite3.Error:
            pass
`.trim();

export type AgyHibernateReason =
  | "pane_not_found"
  | "already_hibernated"
  | "non_local_machine"
  | "no_tmux_session"
  | "no_agy_process"
  | "agent_busy"
  | "agent_scheduled"
  | "active_child_pty"
  | "missing_conversation_id"
  | "conversation_not_found"
  | "db_busy"
  | "db_unavailable"
  | "active_background_task"
  | "resume_in_progress"
  | "process_changed";

export type AgyInspectResult =
  | {
      eligible: true;
      paneId: string;
      sessionName: string;
      panePid: number;
      agyPid: number;
      agyStartTime?: string;
      agyCmdline?: string[];
      conversationId: string;
      cwd?: string;
      sessionActivityMs?: number;
    }
  | {
      eligible: false;
      reason: AgyHibernateReason;
      detail?: string;
    };

export type AgyHibernateResult =
  | { hibernated: true; conversationId: string }
  | { hibernated: false; reason: AgyHibernateReason; detail?: string };

export type AgyResumeResult =
  | { resumed: true; conversationId: string; alreadyRunning?: boolean }
  | {
      resumed: false;
      reason:
        | "pane_not_found"
        | "not_hibernated"
        | "resume_in_progress"
        | "hibernation_in_progress"
        | "non_local_machine"
        | "no_tmux_session"
        | "shell_busy"
        | "send_failed";
      detail?: string;
    };

export interface TmuxPaneInfo {
  panePid: number;
  sessionActivitySec: number;
  cwd?: string;
}

export interface AgyProcessInfo {
  pid: number;
  startTime?: string;
  ttyNr?: number;
  cmdline?: string[];
}

export interface AgyObserverState {
  conversationId?: string;
  /** Epoch milliseconds. The observer writes epoch seconds as a number. */
  createdAtMs?: number;
  appDataDir?: string;
  transcriptPath?: string;
}

export interface AgyObserverIdleState {
  conversationId?: string;
  state?: string;
}

export interface TmuxShellReadiness {
  panePid: number;
  inMode: boolean;
  alternateScreen: boolean;
}

export interface AgyDbState {
  status: string;
  notFullyIdle: boolean;
  hasActiveDescendant: boolean;
}

export interface AgyBackgroundTaskState {
  hasActiveSchedule: boolean;
  hasActiveOther: boolean;
}

export interface AgyHibernationDeps {
  getTmuxPaneInfo?: (sessionName: string) => Promise<TmuxPaneInfo | null>;
  findDirectAgyChild?: (shellPid: number) => Promise<AgyProcessInfo | null>;
  hasActiveChildPtyTask?: (agyPid: number, startTime?: string) => Promise<boolean>;
  readObserverState?: (paneId: string) => Promise<AgyObserverState | null>;
  readObserverIdleState?: (paneId: string) => Promise<AgyObserverIdleState | null>;
  transcriptAwaitsResponse?: (transcriptPath: string) => Promise<boolean>;
  verifyAgyProcess?: (process: AgyProcessInfo, panePid: number) => boolean;
  getShellReadiness?: (sessionName: string) => Promise<TmuxShellReadiness | null>;
  isShellForeground?: (panePid: number) => boolean;
  removeObserverIdleFile?: (paneId: string) => Promise<void>;
  conversationExistsOnDisk?: (conversationId: string, appDataDir: string) => boolean;
  readDbState?: (conversationId: string, appDataDir: string) => Promise<AgyDbState | null>;
  inspectBackgroundTasks?: (
    transcriptPath: string,
    conversationId: string,
    minCreatedEpoch?: number,
  ) => Promise<AgyBackgroundTaskState>;
  sendSignal?: (pid: number, signal: NodeJS.Signals) => boolean;
  isProcessAlive?: (pid: number, startTime?: string) => boolean;
  readShellPaneEnvId?: (shellPid: number) => string | null;
  sendTmuxResume?: (sessionName: string, command: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  defaultAppDataDir?: () => string;
  procStartEpoch?: (startTime?: string) => number | undefined;
  connectedEventClients?: () => number;
  gracefulExitTimeoutMs?: number;
  gracefulPollIntervalMs?: number;
}

interface ProcStatInfo {
  comm: string;
  state: string;
  ppid: number;
  pgrp: number;
  tpgid: number;
  startTime: string;
  ttyNr: number;
}

const execFileAsync = (
  file: string,
  args: string[],
  timeoutMs = 2_000,
): Promise<{ stdout: string; stderr: string } | null> =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });

const readProcStat = (pid: number): ProcStatInfo | null => {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const start = raw.indexOf("(");
    const end = raw.lastIndexOf(")");
    if (start < 0 || end <= start) return null;
    const comm = raw.slice(start + 1, end);
    const fields = raw.slice(end + 2).trim().split(/\s+/);
    if (fields.length <= 19) return null;
    const ppid = Number.parseInt(fields[1], 10);
    const pgrp = Number.parseInt(fields[2], 10);
    const ttyNr = Number.parseInt(fields[4], 10);
    const tpgid = Number.parseInt(fields[5], 10);
    if (![ppid, pgrp, ttyNr, tpgid].every(Number.isFinite)) return null;
    return {
      comm,
      state: fields[0],
      ppid,
      pgrp,
      tpgid,
      startTime: fields[19],
      ttyNr,
    };
  } catch {
    return null;
  }
};

const readProcCmdline = (pid: number): string[] => {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
    if (raw.length === 0) return [];
    return raw
      .toString("utf8")
      .split("\0")
      .filter((part) => part.length > 0);
  } catch {
    return [];
  }
};

const readDirectChildren = (pid: number): number[] => {
  const result = new Set<number>();
  let tids: string[];
  try {
    tids = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  let childrenSupported = false;
  for (const tid of tids) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.join(`/proc/${pid}/task`, tid, "children"), "utf8");
    } catch {
      // A vanished thread, or a kernel without task/*/children.
      continue;
    }
    childrenSupported = true;
    for (const token of raw.trim().split(/\s+/)) {
      if (!token) continue;
      const childPid = Number.parseInt(token, 10);
      if (Number.isFinite(childPid) && childPid > 1) result.add(childPid);
    }
  }
  if (childrenSupported) return [...result];
  // Kernels without CONFIG_PROC_CHILDREN: derive children from every process's parent.
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const candidatePid = Number.parseInt(entry, 10);
      const info = readProcStat(candidatePid);
      if (info && info.ppid === pid) result.add(candidatePid);
    }
  } catch {
    return [];
  }
  return [...result];
};

const isAgyCommand = (comm: string, cmdline: string[]): boolean => {
  const lower = comm.toLowerCase();
  if (lower !== "agy" && !lower.startsWith("antigravity")) return false;
  // Never touch `agy remote-control serve` daemon processes.
  if (cmdline.includes("remote-control")) return false;
  return true;
};

const parseResumeConversationId = (cmdline: string[] | undefined): string | undefined => {
  if (!cmdline || cmdline.length === 0) return undefined;
  for (let i = 0; i < cmdline.length; i += 1) {
    const arg = cmdline[i];
    if (arg === "--resume" && i + 1 < cmdline.length) {
      const value = cmdline[i + 1].trim();
      if (AGY_CONVERSATION_ID_RE.test(value)) return value;
    } else if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (AGY_CONVERSATION_ID_RE.test(value)) return value;
    }
  }
  return undefined;
};

const defaultGetTmuxPaneInfo = async (sessionName: string): Promise<TmuxPaneInfo | null> => {
  const result = await execFileAsync("tmux", [
    "list-panes",
    "-t",
    sessionName,
    "-F",
    "#{pane_pid}\t#{session_activity}\t#{pane_current_path}",
  ]);
  if (!result) return null;
  const firstLine = result.stdout.split(/\r?\n/).find((line) => line.trim().length > 0);
  if (!firstLine) return null;
  const parts = firstLine.split("\t");
  const panePid = Number.parseInt(parts[0] ?? "", 10);
  const sessionActivitySec = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(panePid) || panePid <= 1) return null;
  return {
    panePid,
    sessionActivitySec: Number.isFinite(sessionActivitySec) ? sessionActivitySec : 0,
    cwd: parts[2]?.trim() || undefined,
  };
};

export const defaultFindDirectAgyChild = async (shellPid: number): Promise<AgyProcessInfo | null> => {
  if (process.platform !== "linux" || !fs.existsSync("/proc")) return null;
  const queue: Array<{ pid: number; depth: number }> = [{ pid: shellPid, depth: 0 }];
  const visited = new Set<number>([shellPid]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = readDirectChildren(current.pid);
    for (const childPid of children) {
      if (visited.has(childPid)) continue;
      visited.add(childPid);
      const stat = readProcStat(childPid);
      if (!stat || stat.state === "Z" || stat.state === "X") continue;
      const cmdline = readProcCmdline(childPid);
      if (isAgyCommand(stat.comm, cmdline)) {
        return {
          pid: childPid,
          startTime: stat.startTime,
          ttyNr: stat.ttyNr,
          cmdline,
        };
      }
      if (current.depth < 1 && WRAPPER_SHELLS.has(stat.comm.toLowerCase())) {
        queue.push({ pid: childPid, depth: current.depth + 1 });
      }
    }
  }
  return null;
};

const isPaneAgyParent = (parentPid: number, panePid: number): boolean => {
  if (parentPid === panePid) return true;
  const wrapper = readProcStat(parentPid);
  return Boolean(
    wrapper
    && wrapper.ppid === panePid
    && wrapper.state !== "Z"
    && wrapper.state !== "X"
    && WRAPPER_SHELLS.has(wrapper.comm.toLowerCase()),
  );
};

/**
 * Synchronously re-checks, immediately before a signal, that the PID still
 * names the same agy process inside this pane, so PID reuse or an exit during
 * inspection can never redirect the signal.
 */
export const defaultVerifyAgyProcess = (agy: AgyProcessInfo, panePid: number): boolean => {
  if (process.platform !== "linux" || agy.startTime === undefined) return false;
  const stat = readProcStat(agy.pid);
  if (!stat || stat.state === "Z" || stat.state === "X") return false;
  if (stat.startTime !== agy.startTime) return false;
  if (!isAgyCommand(stat.comm, readProcCmdline(agy.pid))) return false;
  return isPaneAgyParent(stat.ppid, panePid);
};

/** The pane shell owns the terminal foreground: no job (vim, ssh, sudo, a REPL) would receive typed keys. */
export const defaultIsShellForeground = (panePid: number): boolean => {
  if (process.platform !== "linux") return false;
  const stat = readProcStat(panePid);
  return Boolean(stat && stat.state !== "Z" && stat.tpgid > 0 && stat.tpgid === stat.pgrp);
};

const defaultGetShellReadiness = async (sessionName: string): Promise<TmuxShellReadiness | null> => {
  const result = await execFileAsync("tmux", [
    "display-message",
    "-p",
    "-t",
    sessionName,
    "#{pane_pid}\t#{pane_in_mode}\t#{alternate_on}",
  ]);
  if (!result) return null;
  const [pidRaw, inModeRaw, alternateRaw] = result.stdout.trim().split("\t");
  const panePid = Number.parseInt(pidRaw ?? "", 10);
  if (!Number.isFinite(panePid) || panePid <= 1) return null;
  return { panePid, inMode: inModeRaw !== "0", alternateScreen: alternateRaw !== "0" };
};

const defaultHasActiveChildPtyTask = async (
  agyPid: number,
  startTime?: string,
): Promise<boolean> => {
  if (process.platform !== "linux" || !fs.existsSync("/proc")) return false;
  const parent = readProcStat(agyPid);
  if (!parent || parent.state === "Z" || parent.state === "X") return false;
  if (startTime !== undefined && parent.startTime !== startTime) return false;
  for (const childPid of readDirectChildren(agyPid)) {
    const child = readProcStat(childPid);
    if (!child || child.state === "Z" || child.state === "X") continue;
    if (child.ttyNr !== 0 && child.ttyNr !== parent.ttyNr) {
      return true;
    }
  }
  return false;
};

const observerRuntimeDir = (): string =>
  process.env.WMUX_AGY_OBSERVER_RUNTIME_DIR?.trim()
  || path.join(os.homedir(), ".wmux", "agy-name-observer");

const observerDigest = (paneId: string): string =>
  crypto.createHash("sha256").update(paneId, "utf8").digest("hex");

const readObserverRecord = async (filePath: string): Promise<Record<string, unknown> | null> => {
  try {
    const stat = await fs.promises.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 65_536) return null;
    const parsed = JSON.parse(await fs.promises.readFile(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
};

/** Accepts the observer's epoch-seconds number and an ISO string for robustness. */
export const parseObserverCreatedAtMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value * 1000;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

const defaultReadObserverState = async (paneId: string): Promise<AgyObserverState | null> => {
  const parsed = await readObserverRecord(path.join(observerRuntimeDir(), `${observerDigest(paneId)}.json`));
  if (!parsed) return null;
  return {
    conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : undefined,
    createdAtMs: parseObserverCreatedAtMs(parsed.createdAt),
    appDataDir: typeof parsed.appDataDir === "string" ? parsed.appDataDir.trim() : undefined,
    transcriptPath: typeof parsed.transcriptPath === "string" ? parsed.transcriptPath.trim() : undefined,
  };
};

const defaultReadObserverIdleState = async (paneId: string): Promise<AgyObserverIdleState | null> => {
  const parsed = await readObserverRecord(path.join(observerRuntimeDir(), `${observerDigest(paneId)}.idle`));
  if (!parsed) return null;
  return {
    conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId.trim() : undefined,
    state: typeof parsed.state === "string" ? parsed.state : "running",
  };
};

const TRANSCRIPT_TAIL_BYTES = 131_072;
const MAX_TRANSCRIPT_SCAN_BYTES = 16 * 1024 * 1024;

const isRegularTranscript = async (transcriptPath: string): Promise<fs.Stats | null> => {
  if (!transcriptPath) return null;
  try {
    const stat = await fs.promises.lstat(transcriptPath);
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null;
  } catch {
    return null;
  }
};

/**
 * Mirrors the observer's mid-turn guard: a transcript whose last entry is an
 * explicit user prompt means agy has accepted work it has not answered yet,
 * even if conversation_summaries.db briefly reports IDLE.
 */
export const transcriptAwaitsAgyResponse = async (transcriptPath: string): Promise<boolean> => {
  const stat = await isRegularTranscript(transcriptPath);
  if (!stat) return false;
  let raw: string;
  try {
    const handle = await fs.promises.open(transcriptPath, "r");
    try {
      const length = Math.min(stat.size, TRANSCRIPT_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, stat.size - length);
      raw = buffer.toString("utf8");
      if (stat.size > length) raw = raw.slice(raw.indexOf("\n") + 1);
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
  let last: Record<string, unknown> | undefined;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) last = parsed as Record<string, unknown>;
    } catch {
      // Ignore a partially written trailing line.
    }
  }
  return last?.type === "USER_INPUT" && last.source === "USER_EXPLICIT";
};

const defaultRemoveObserverIdleFile = async (paneId: string): Promise<void> => {
  const idlePath = path.join(observerRuntimeDir(), `${observerDigest(paneId)}.idle`);
  try {
    fs.rmSync(idlePath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
};

const defaultAppDataDir = (): string => {
  const configured = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
};

const defaultConversationExistsOnDisk = (
  conversationId: string,
  appDataDir: string,
): boolean => {
  if (!AGY_CONVERSATION_ID_RE.test(conversationId)) return false;
  const brainDir = path.join(appDataDir, "brain", conversationId);
  try {
    return fs.statSync(brainDir).isDirectory();
  } catch {
    return false;
  }
};

const defaultReadDbState = async (
  conversationId: string,
  appDataDir: string,
): Promise<AgyDbState | null> => {
  if (!AGY_CONVERSATION_ID_RE.test(conversationId)) return null;
  const result = await execFileAsync(
    "python3",
    ["-c", DB_QUERY_PYTHON, conversationId, appDataDir],
    2_000,
  );
  if (!result || !result.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(result.stdout.trim()) as Partial<AgyDbState>;
    if (typeof parsed.status !== "string") return null;
    return {
      status: parsed.status,
      notFullyIdle: Boolean(parsed.notFullyIdle),
      hasActiveDescendant: Boolean(parsed.hasActiveDescendant),
    };
  } catch {
    return null;
  }
};

let cachedBootTimeSec: number | null | undefined;
let cachedClkTck: number | null | undefined;

const readLinuxBootTimeSec = (): number | null => {
  if (cachedBootTimeSec !== undefined) return cachedBootTimeSec;
  try {
    const raw = fs.readFileSync("/proc/stat", "utf8");
    const match = raw.match(/^btime\s+(\d+)/m);
    cachedBootTimeSec = match ? Number.parseFloat(match[1]) : null;
  } catch {
    cachedBootTimeSec = null;
  }
  return cachedBootTimeSec;
};

const readClkTck = (): number => {
  if (cachedClkTck !== undefined && cachedClkTck !== null) return cachedClkTck;
  // Standard Linux USER_HZ is 100 on x86_64/arm64.
  cachedClkTck = 100;
  return cachedClkTck;
};

const defaultProcStartEpoch = (startTime?: string): number | undefined => {
  if (!startTime) return undefined;
  const ticks = Number.parseFloat(startTime);
  const btime = readLinuxBootTimeSec();
  if (!Number.isFinite(ticks) || btime === null) return undefined;
  return btime + ticks / readClkTck();
};

interface PendingScheduleMeta {
  maxIterations: number | null;
  timerCondition: string | null;
}

const parsePendingScheduleMeta = (toolCalls: unknown): PendingScheduleMeta => {
  if (!Array.isArray(toolCalls)) return { maxIterations: null, timerCondition: null };
  for (const call of toolCalls) {
    if (!call || typeof call !== "object") continue;
    const record = call as Record<string, unknown>;
    if (record.name !== "schedule") continue;
    const args = record.args;
    if (!args || typeof args !== "object") continue;
    const argRecord = args as Record<string, unknown>;
    let maxIterations: number | null = null;
    if (argRecord.MaxIterations !== undefined && argRecord.MaxIterations !== null) {
      const parsed = Number.parseInt(String(argRecord.MaxIterations).trim().replace(/^"|"$/g, ""), 10);
      if (Number.isFinite(parsed) && parsed > 0) maxIterations = parsed;
    }
    let timerCondition: string | null = null;
    if (argRecord.TimerCondition !== undefined && argRecord.TimerCondition !== null) {
      const cleaned = String(argRecord.TimerCondition).trim().replace(/^"|"$/g, "");
      if (cleaned && cleaned !== "never") timerCondition = cleaned;
    }
    return { maxIterations, timerCondition };
  }
  return { maxIterations: null, timerCondition: null };
};

export const inspectAgyBackgroundTasks = async (
  transcriptPath: string,
  conversationId = "",
  minCreatedEpoch?: number,
): Promise<AgyBackgroundTaskState> => {
  const stat = await isRegularTranscript(transcriptPath);
  if (!stat) return { hasActiveSchedule: false, hasActiveOther: false };
  // Too large to scan without stalling the event loop: report unknown work
  // so callers stay conservative.
  if (stat.size > MAX_TRANSCRIPT_SCAN_BYTES) return { hasActiveSchedule: false, hasActiveOther: true };

  const activeTasks = new Map<
    string,
    { kind: "cron" | "timer" | "other"; maxIterations: number | null; timerCondition: string | null }
  >();
  let pendingMeta: PendingScheduleMeta = { maxIterations: null, timerCondition: null };
  const expectedPrefix = conversationId ? `${conversationId}/task-` : "";

  let raw = "";
  try {
    raw = await fs.promises.readFile(transcriptPath, "utf8");
  } catch {
    return { hasActiveSchedule: false, hasActiveOther: false };
  }

  for (const line of raw.split(/\r?\n/)) {
    if (
      !line.includes('"schedule"')
      && !line.includes("background task")
      && !line.includes("cancelled.")
      && !line.includes('"SYSTEM_MESSAGE"')
    ) {
      continue;
    }
    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const stepType = entry.type;
    if (stepType === "PLANNER_RESPONSE") {
      pendingMeta = parsePendingScheduleMeta(entry.tool_calls);
      continue;
    }
    const content = entry.content;
    if (typeof content !== "string" || !content) continue;
    if (stepType === "GENERIC") {
      const startMatch = AGY_BG_TASK_START_RE.exec(content);
      if (startMatch && entry.status === "RUNNING") {
        const createdRaw = startMatch[1].trim();
        const taskId = startMatch[2].trim();
        const stepIdx = entry.step_index;
        if (expectedPrefix && !taskId.startsWith(expectedPrefix)) continue;
        if (typeof stepIdx === "number" && !taskId.endsWith(`/task-${stepIdx}`)) continue;
        if (minCreatedEpoch !== undefined) {
          const createdSource = typeof entry.created_at === "string" && entry.created_at
            ? entry.created_at
            : createdRaw;
          const createdMs = Date.parse(createdSource);
          if (Number.isFinite(createdMs) && createdMs / 1000 < minCreatedEpoch - 5) {
            continue;
          }
        }
        const descMatch = AGY_BG_TASK_DESC_RE.exec(content);
        const desc = descMatch ? descMatch[1].trim() : "";
        const kind: "cron" | "timer" | "other" = desc.startsWith("Cron:")
          ? "cron"
          : desc.startsWith("Timer:")
            ? "timer"
            : "other";
        activeTasks.set(taskId, {
          kind,
          maxIterations: kind === "cron" ? pendingMeta.maxIterations : null,
          timerCondition: kind === "timer" ? pendingMeta.timerCondition : null,
        });
        if (kind === "cron" || kind === "timer") {
          pendingMeta = { maxIterations: null, timerCondition: null };
        }
        continue;
      }
      if (AGY_BG_TASK_NONE_RE.test(content)) {
        activeTasks.clear();
        continue;
      }
      const cancelMatch = AGY_BG_TASK_CANCEL_RE.exec(content);
      if (cancelMatch) {
        activeTasks.delete(cancelMatch[1].trim());
        continue;
      }
      const listMatch = AGY_BG_TASK_LIST_RE.exec(content);
      if (listMatch) {
        const count = Number.parseInt(listMatch[1], 10);
        if (count === 0) {
          activeTasks.clear();
        } else if (listMatch[2]) {
          try {
            const listed = JSON.parse(listMatch[2]);
            if (Array.isArray(listed)) {
              const liveIds = new Set(
                listed
                  .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
                  .map((item) => String(item.taskId ?? "").trim())
                  .filter(Boolean),
              );
              for (const taskId of [...activeTasks.keys()]) {
                if (!liveIds.has(taskId)) activeTasks.delete(taskId);
              }
            }
          } catch {
            // Ignore malformed list payload.
          }
        }
      }
    } else if (stepType === "SYSTEM_MESSAGE") {
      const senderMatch = AGY_BG_TASK_SENDER_RE.exec(content);
      const senderId = senderMatch ? senderMatch[1].trim() : "";
      // A timer with TimerCondition ("any" or a matching senderId) is cancelled
      // automatically by agy when a matching message arrives.
      for (const [candidateId, candidateInfo] of [...activeTasks.entries()]) {
        if (
          candidateInfo.kind === "timer"
          && candidateInfo.timerCondition
          && (candidateInfo.timerCondition === "any" || (senderId && candidateInfo.timerCondition === senderId))
        ) {
          activeTasks.delete(candidateId);
        }
      }
      if (!senderId) continue;
      const info = activeTasks.get(senderId);
      if (!info) continue;
      if (info.kind === "timer") {
        activeTasks.delete(senderId);
      } else if (info.kind === "cron") {
        if (info.maxIterations !== null) {
          const iterMatch = AGY_BG_TASK_ITER_RE.exec(content);
          if (iterMatch && Number.parseInt(iterMatch[1], 10) >= info.maxIterations) {
            activeTasks.delete(senderId);
          }
        }
      } else if (content.includes("finished with result:") || content.includes("exited with")) {
        activeTasks.delete(senderId);
      }
    }
  }

  let hasActiveSchedule = false;
  let hasActiveOther = false;
  for (const task of activeTasks.values()) {
    if (task.kind === "cron" || task.kind === "timer") hasActiveSchedule = true;
    else hasActiveOther = true;
  }
  return { hasActiveSchedule, hasActiveOther };
};

const defaultSendSignal = (pid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return false;
    throw error;
  }
};

const defaultIsProcessAlive = (pid: number, startTime?: string): boolean => {
  if (process.platform === "linux" && fs.existsSync("/proc")) {
    const info = readProcStat(pid);
    if (!info || info.state === "Z" || info.state === "X") return false;
    return startTime === undefined || info.startTime === startTime;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const defaultReadShellPaneEnvId = (shellPid: number): string | null => {
  if (process.platform !== "linux" || !fs.existsSync("/proc")) return null;
  try {
    const raw = fs.readFileSync(`/proc/${shellPid}/environ`);
    for (const entry of raw.toString("utf8").split("\0")) {
      if (entry.startsWith("WMUX_PANE_ID=")) {
        return entry.slice("WMUX_PANE_ID=".length).trim();
      }
    }
    return "";
  } catch {
    return null;
  }
};

const defaultSendTmuxResume = async (sessionName: string, command: string): Promise<boolean> => {
  // Discard any half-typed command line so the resume runs alone.
  const cleared = await execFileAsync("tmux", ["send-keys", "-t", sessionName, "C-e", "C-u"], 3_000);
  if (!cleared) return false;
  const literal = await execFileAsync("tmux", ["send-keys", "-t", sessionName, "-l", command], 3_000);
  if (!literal) return false;
  const enter = await execFileAsync("tmux", ["send-keys", "-t", sessionName, "Enter"], 3_000);
  return Boolean(enter);
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

const latestPaneAgyEvent = (
  events: readonly AgentActivity[],
  paneId: string,
): AgentActivity | undefined =>
  events.find(
    (event) => event.paneId === paneId && event.agent.toLowerCase() === "agy",
  );

export class AgyHibernationService {
  private readonly getTmuxPaneInfo: (sessionName: string) => Promise<TmuxPaneInfo | null>;
  private readonly findDirectAgyChild: (shellPid: number) => Promise<AgyProcessInfo | null>;
  private readonly hasActiveChildPtyTask: (agyPid: number, startTime?: string) => Promise<boolean>;
  private readonly readObserverState: (paneId: string) => Promise<AgyObserverState | null>;
  private readonly readObserverIdleState: (paneId: string) => Promise<AgyObserverIdleState | null>;
  private readonly transcriptAwaitsResponse: (transcriptPath: string) => Promise<boolean>;
  private readonly verifyAgyProcess: (process: AgyProcessInfo, panePid: number) => boolean;
  private readonly getShellReadiness: (sessionName: string) => Promise<TmuxShellReadiness | null>;
  private readonly isShellForeground: (panePid: number) => boolean;
  private readonly removeObserverIdleFile: (paneId: string) => Promise<void>;
  private readonly conversationExistsOnDisk: (conversationId: string, appDataDir: string) => boolean;
  private readonly readDbState: (conversationId: string, appDataDir: string) => Promise<AgyDbState | null>;
  private readonly inspectBackgroundTasks: (
    transcriptPath: string,
    conversationId: string,
    minCreatedEpoch?: number,
  ) => Promise<AgyBackgroundTaskState>;
  private readonly sendSignal: (pid: number, signal: NodeJS.Signals) => boolean;
  private readonly isProcessAlive: (pid: number, startTime?: string) => boolean;
  private readonly readShellPaneEnvId: (shellPid: number) => string | null;
  private readonly sendTmuxResume: (sessionName: string, command: string) => Promise<boolean>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly defaultAppDataDir: () => string;
  private readonly procStartEpoch: (startTime?: string) => number | undefined;
  private readonly connectedEventClients: () => number;
  private readonly gracefulExitTimeoutMs: number;
  private readonly gracefulPollIntervalMs: number;

  private readonly inFlightResumes = new Set<string>();
  private readonly inFlightHibernations = new Set<string>();

  constructor(
    private readonly state: StateStore,
    private readonly settings: SettingsStore,
    private readonly currentMachines: () => MachineConfig[],
    deps: AgyHibernationDeps = {},
  ) {
    this.getTmuxPaneInfo = deps.getTmuxPaneInfo ?? defaultGetTmuxPaneInfo;
    this.findDirectAgyChild = deps.findDirectAgyChild ?? defaultFindDirectAgyChild;
    this.hasActiveChildPtyTask = deps.hasActiveChildPtyTask ?? defaultHasActiveChildPtyTask;
    this.readObserverState = deps.readObserverState ?? defaultReadObserverState;
    this.readObserverIdleState = deps.readObserverIdleState ?? defaultReadObserverIdleState;
    this.transcriptAwaitsResponse = deps.transcriptAwaitsResponse ?? transcriptAwaitsAgyResponse;
    this.verifyAgyProcess = deps.verifyAgyProcess ?? defaultVerifyAgyProcess;
    this.getShellReadiness = deps.getShellReadiness ?? defaultGetShellReadiness;
    this.isShellForeground = deps.isShellForeground ?? defaultIsShellForeground;
    this.removeObserverIdleFile = deps.removeObserverIdleFile ?? defaultRemoveObserverIdleFile;
    this.conversationExistsOnDisk = deps.conversationExistsOnDisk ?? defaultConversationExistsOnDisk;
    this.readDbState = deps.readDbState ?? defaultReadDbState;
    this.inspectBackgroundTasks = deps.inspectBackgroundTasks ?? inspectAgyBackgroundTasks;
    this.sendSignal = deps.sendSignal ?? defaultSendSignal;
    this.isProcessAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
    this.readShellPaneEnvId = deps.readShellPaneEnvId ?? defaultReadShellPaneEnvId;
    this.sendTmuxResume = deps.sendTmuxResume ?? defaultSendTmuxResume;
    this.sleep = deps.sleep ?? defaultSleep;
    this.now = deps.now ?? (() => Date.now());
    this.defaultAppDataDir = deps.defaultAppDataDir ?? defaultAppDataDir;
    this.procStartEpoch = deps.procStartEpoch ?? defaultProcStartEpoch;
    this.connectedEventClients = deps.connectedEventClients ?? (() => 0);
    this.gracefulExitTimeoutMs = deps.gracefulExitTimeoutMs ?? 3_000;
    this.gracefulPollIntervalMs = deps.gracefulPollIntervalMs ?? 150;
  }

  async inspectPane(paneId: string): Promise<AgyInspectResult> {
    const context = this.state.findPaneContext(paneId);
    if (!context) return { eligible: false, reason: "pane_not_found" };
    if (context.pane.hibernatedAgy) {
      return { eligible: false, reason: "already_hibernated" };
    }
    const machine = this.currentMachines().find((candidate) => candidate.id === context.pane.machineId);
    if (!machine || machine.kind !== "local") {
      return { eligible: false, reason: "non_local_machine" };
    }

    const busy = this.latestEventBlocksHibernation(paneId);
    if (busy) return busy;

    const sessionName = durableSessionName(paneId);
    const tmuxInfo = await this.getTmuxPaneInfo(sessionName);
    if (!tmuxInfo) return { eligible: false, reason: "no_tmux_session" };

    const agyProc = await this.findDirectAgyChild(tmuxInfo.panePid);
    if (!agyProc) return { eligible: false, reason: "no_agy_process" };
    return this.inspectAgyProcess(paneId, context.pane.cwd, sessionName, tmuxInfo, agyProc);
  }

  private latestEventBlocksHibernation(paneId: string): Extract<AgyInspectResult, { eligible: false }> | undefined {
    const latestEvent = latestPaneAgyEvent(this.state.snapshot().agentEvents, paneId);
    if (latestEvent) {
      if (ACTIVE_AGENT_STATUSES.has(latestEvent.status)) {
        return {
          eligible: false,
          reason: "agent_busy",
          detail: `agy status is ${latestEvent.status}`,
        };
      }
      if (latestEvent.heartbeatActive) {
        return {
          eligible: false,
          reason: "agent_scheduled",
          detail: "agy has an active scheduled task",
        };
      }
    }
    return undefined;
  }

  private async inspectAgyProcess(
    paneId: string,
    paneCwd: string | undefined,
    sessionName: string,
    tmuxInfo: TmuxPaneInfo,
    agyProc: AgyProcessInfo,
  ): Promise<AgyInspectResult> {
    if (await this.hasActiveChildPtyTask(agyProc.pid, agyProc.startTime)) {
      return {
        eligible: false,
        reason: "active_child_pty",
        detail: "agy has a running command in a child PTY",
      };
    }

    const observer = await this.readObserverState(paneId);
    const appDataDir = observer?.appDataDir || this.defaultAppDataDir();
    const cmdlineConversationId = parseResumeConversationId(agyProc.cmdline);
    const observerConversationId = observer?.conversationId && AGY_CONVERSATION_ID_RE.test(observer.conversationId)
      ? observer.conversationId
      : undefined;

    const procStartSec = this.procStartEpoch(agyProc.startTime);
    // The observer rewrites its state at every agy session start and exits with
    // its agy, so only an observer created after this process started describes
    // it. An older one belongs to an earlier run and would resume the wrong
    // conversation.
    const observerDescribesProcess = observerConversationId !== undefined
      && observer?.createdAtMs !== undefined
      && procStartSec !== undefined
      && observer.createdAtMs / 1000 >= procStartSec - 2;
    const conversationId = observerDescribesProcess ? observerConversationId : cmdlineConversationId;

    if (!conversationId || !AGY_CONVERSATION_ID_RE.test(conversationId)) {
      return {
        eligible: false,
        reason: "missing_conversation_id",
        detail: "could not determine a resumable agy conversation ID",
      };
    }

    const idle = await this.readObserverIdleState(paneId);
    if (idle && (!idle.conversationId || idle.conversationId === conversationId)) {
      if (idle.state === "running") {
        return { eligible: false, reason: "agent_busy", detail: "agy has a turn in progress" };
      }
      if (idle.state === "heartbeat") {
        return { eligible: false, reason: "agent_scheduled", detail: "agy has an active scheduled task" };
      }
    }

    const dbState = await this.readDbState(conversationId, appDataDir);
    if (!dbState) {
      // Without the database there is no positive evidence that agy is idle.
      return {
        eligible: false,
        reason: this.conversationExistsOnDisk(conversationId, appDataDir) ? "db_unavailable" : "conversation_not_found",
        detail: `could not confirm that agy conversation ${conversationId} is idle`,
      };
    }

    const transcriptPath = observer?.transcriptPath
      || path.join(appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");

    if (
      dbState.status !== "CASCADE_RUN_STATUS_IDLE"
      || dbState.notFullyIdle
      || dbState.hasActiveDescendant
    ) {
      if (dbState.status === "CASCADE_RUN_STATUS_IDLE" && dbState.notFullyIdle && !dbState.hasActiveDescendant) {
        const bgTasks = await this.inspectBackgroundTasks(transcriptPath, conversationId, procStartSec);
        if (bgTasks.hasActiveSchedule) {
          return {
            eligible: false,
            reason: "agent_scheduled",
            detail: "agy has an active cron or timer schedule",
          };
        }
      }
      return {
        eligible: false,
        reason: "db_busy",
        detail: dbState.hasActiveDescendant
          ? "agy has an active subagent or descendant"
          : `agy DB state is ${dbState.status}${dbState.notFullyIdle ? " (not fully idle)" : ""}`,
      };
    }

    // A concurrent agy startup can briefly reset the database to IDLE mid-turn.
    if (await this.transcriptAwaitsResponse(transcriptPath)) {
      return { eligible: false, reason: "agent_busy", detail: "agy has an unanswered prompt" };
    }

    return {
      eligible: true,
      paneId,
      sessionName,
      panePid: tmuxInfo.panePid,
      agyPid: agyProc.pid,
      agyStartTime: agyProc.startTime,
      agyCmdline: agyProc.cmdline,
      conversationId,
      cwd: tmuxInfo.cwd ?? paneCwd,
      sessionActivityMs: tmuxInfo.sessionActivitySec > 0 ? tmuxInfo.sessionActivitySec * 1000 : undefined,
    };
  }

  /** One operation per pane at a time: a resume must never interleave with a kill. */
  private busyReason(paneId: string): "resume_in_progress" | "hibernation_in_progress" | undefined {
    if (this.inFlightHibernations.has(paneId)) return "hibernation_in_progress";
    if (this.inFlightResumes.has(paneId)) return "resume_in_progress";
    return undefined;
  }

  async hibernatePane(paneId: string): Promise<AgyHibernateResult> {
    const busy = this.busyReason(paneId);
    if (busy === "hibernation_in_progress") return { hibernated: false, reason: "already_hibernated" };
    if (busy) return { hibernated: false, reason: "resume_in_progress" };
    this.inFlightHibernations.add(paneId);
    try {
      const inspection = await this.inspectPane(paneId);
      if (!inspection.eligible) {
        return {
          hibernated: false,
          reason: inspection.reason,
          ...(inspection.detail ? { detail: inspection.detail } : {}),
        };
      }

      // Final synchronous checks with no await before the signal: the agent
      // has not reported new work and the PID still names the same agy.
      const lateBusy = this.latestEventBlocksHibernation(paneId);
      if (lateBusy) return { hibernated: false, reason: lateBusy.reason, ...(lateBusy.detail ? { detail: lateBusy.detail } : {}) };
      const target: AgyProcessInfo = {
        pid: inspection.agyPid,
        startTime: inspection.agyStartTime,
        cmdline: inspection.agyCmdline,
      };
      if (!this.verifyAgyProcess(target, inspection.panePid)) {
        return { hibernated: false, reason: "process_changed", detail: "the agy process changed during inspection" };
      }

      // Persist hibernated state BEFORE terminating agy so a crash/restart
      // never loses the resumable conversationId.
      const hibernatedAt = new Date(this.now()).toISOString();
      this.state.setPaneHibernatedAgy(paneId, {
        conversationId: inspection.conversationId,
        hibernatedAt,
        ...(inspection.cwd ? { cwd: inspection.cwd } : {}),
      });

      try {
        const signaled = this.sendSignal(inspection.agyPid, "SIGTERM");
        if (signaled) {
          const deadline = this.now() + this.gracefulExitTimeoutMs;
          while (
            this.isProcessAlive(inspection.agyPid, inspection.agyStartTime)
            && this.now() < deadline
          ) {
            await this.sleep(this.gracefulPollIntervalMs);
          }
          if (this.verifyAgyProcess(target, inspection.panePid)) {
            this.sendSignal(inspection.agyPid, "SIGKILL");
          }
        }
      } catch (error) {
        this.state.setPaneHibernatedAgy(paneId, undefined);
        throw error;
      }

      await this.removeObserverIdleFile(paneId);
      return {
        hibernated: true,
        conversationId: inspection.conversationId,
      };
    } finally {
      this.inFlightHibernations.delete(paneId);
    }
  }

  async resumePane(paneId: string): Promise<AgyResumeResult> {
    const busy = this.busyReason(paneId);
    if (busy) return { resumed: false, reason: busy };
    const context = this.state.findPaneContext(paneId);
    if (!context) return { resumed: false, reason: "pane_not_found" };
    const hibernated = context.pane.hibernatedAgy;
    if (!hibernated) return { resumed: false, reason: "not_hibernated" };

    const machine = this.currentMachines().find((candidate) => candidate.id === context.pane.machineId);
    if (!machine || machine.kind !== "local") {
      return { resumed: false, reason: "non_local_machine" };
    }
    if (!AGY_CONVERSATION_ID_RE.test(hibernated.conversationId)) {
      this.state.setPaneHibernatedAgy(paneId, undefined);
      return { resumed: false, reason: "not_hibernated" };
    }

    this.inFlightResumes.add(paneId);
    try {
      const sessionName = durableSessionName(paneId);
      const tmuxInfo = await this.getTmuxPaneInfo(sessionName);
      if (!tmuxInfo) {
        return { resumed: false, reason: "no_tmux_session" };
      }

      const existingAgy = await this.findDirectAgyChild(tmuxInfo.panePid);
      if (existingAgy) {
        this.state.setPaneHibernatedAgy(paneId, undefined);
        return {
          resumed: true,
          conversationId: hibernated.conversationId,
          alreadyRunning: true,
        };
      }

      // Typed keys go to whatever owns the terminal. Only type into an idle
      // shell prompt: never into vim, ssh, a REPL, a password prompt, or copy mode.
      const readiness = await this.getShellReadiness(sessionName);
      if (
        !readiness
        || readiness.panePid !== tmuxInfo.panePid
        || readiness.inMode
        || readiness.alternateScreen
        || !this.isShellForeground(readiness.panePid)
      ) {
        return {
          resumed: false,
          reason: "shell_busy",
          detail: "the pane is not at an idle shell prompt; finish the foreground program and try again",
        };
      }

      const shellPaneEnvId = this.readShellPaneEnvId(tmuxInfo.panePid);
      const envNeedsRepair = shellPaneEnvId !== null && shellPaneEnvId !== paneId;
      const safeEnvIds =
        AGY_CONVERSATION_ID_RE.test(paneId)
        && AGY_CONVERSATION_ID_RE.test(context.workspace.id)
        && AGY_CONVERSATION_ID_RE.test(context.tab.id);
      const resumeCommand = envNeedsRepair && safeEnvIds
        ? `export WMUX_PANE_ID=${paneId} WMUX_WORKSPACE_ID=${context.workspace.id} WMUX_TAB_ID=${context.tab.id} && agy --resume ${hibernated.conversationId}`
        : `agy --resume ${hibernated.conversationId}`;
      const sent = await this.sendTmuxResume(sessionName, resumeCommand);
      if (!sent) {
        return { resumed: false, reason: "send_failed" };
      }
      this.state.setPaneHibernatedAgy(paneId, undefined);
      return {
        resumed: true,
        conversationId: hibernated.conversationId,
      };
    } finally {
      this.inFlightResumes.delete(paneId);
    }
  }

  async sweepIdlePanes(nowMs = this.now()): Promise<Array<{ paneId: string; conversationId: string }>> {
    const snapshot = this.state.snapshot();
    const machines = this.currentMachines();
    // Reconcile stale hibernation markers when the user manually resumed agy
    // (e.g. Up+Enter in the shell) without emitting an agent event yet.
    for (const workspace of snapshot.workspaces) {
      for (const tab of workspace.tabs) {
        for (const pane of tab.panes) {
          if (!pane.hibernatedAgy || this.busyReason(pane.id)) continue;
          const machine = machines.find((candidate) => candidate.id === pane.machineId);
          if (!machine || machine.kind !== "local") continue;
          const tmuxInfo = await this.getTmuxPaneInfo(durableSessionName(pane.id));
          if (!tmuxInfo) continue;
          const existingAgy = await this.findDirectAgyChild(tmuxInfo.panePid);
          if (!existingAgy) continue;
          // The probes awaited: clear only the marker that was observed, and
          // never while a hibernate or resume now owns the pane.
          const current = this.state.findPane(pane.id)?.hibernatedAgy;
          if (
            this.busyReason(pane.id)
            || current?.hibernatedAt !== pane.hibernatedAgy.hibernatedAt
            || current.conversationId !== pane.hibernatedAgy.conversationId
          ) {
            continue;
          }
          this.state.setPaneHibernatedAgy(pane.id, undefined);
        }
      }
    }

    const thresholdHours = this.settings.snapshot().agyAutoHibernateHours;
    if (!thresholdHours || thresholdHours <= 0) return [];
    const thresholdMs = thresholdHours * 60 * 60 * 1000;
    const hasConnectedClients = this.connectedEventClients() > 0;
    const hibernated: Array<{ paneId: string; conversationId: string }> = [];

    for (const workspace of snapshot.workspaces) {
      if (hasConnectedClients && workspace.id === snapshot.activeWorkspaceId) {
        continue;
      }
      for (const tab of workspace.tabs) {
        for (const pane of tab.panes) {
          if (pane.hibernatedAgy || this.busyReason(pane.id)) continue;
          const latestEvent = latestPaneAgyEvent(snapshot.agentEvents, pane.id);
          const eventMs = latestEvent ? Date.parse(latestEvent.createdAt) : NaN;
          const createdMs = Date.parse(pane.createdAt);
          const knownActivityMs = Math.max(
            Number.isFinite(eventMs) ? eventMs : 0,
            Number.isFinite(createdMs) ? createdMs : 0,
          );
          // Cheap threshold first: only inspect (tmux, /proc, sqlite) panes idle long enough.
          if (knownActivityMs <= 0 || nowMs - knownActivityMs < thresholdMs) continue;
          const inspection = await this.inspectPane(pane.id);
          if (!inspection.eligible) continue;
          const lastActivityMs = Math.max(knownActivityMs, inspection.sessionActivityMs ?? 0);
          if (nowMs - lastActivityMs < thresholdMs) continue;
          const outcome = await this.hibernatePane(pane.id);
          if (outcome.hibernated) {
            hibernated.push({ paneId: pane.id, conversationId: outcome.conversationId });
          }
        }
      }
    }
    return hibernated;
  }
}
