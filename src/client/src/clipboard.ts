import type { TerminalClipboard } from "./types";

export const CLIPBOARD_HANDOFF_TTL_MS = 5 * 60_000;

export type ClipboardHandoffStatus = "idle" | "copied" | "blocked";

export interface ClipboardHandoffState {
  item: TerminalClipboard | null;
  status: ClipboardHandoffStatus;
}

export interface ClipboardHandoffControllerOptions {
  ttlMs?: number;
  canAttemptImmediateWrite?: () => boolean;
  writeClipboard?: (text: string) => Promise<void>;
  onChange?: (state: ClipboardHandoffState) => void;
  onCopied?: (item: TerminalClipboard) => void;
  onBlocked?: (item: TerminalClipboard) => void;
  onCopyError?: (item: TerminalClipboard, error: unknown) => void;
  onExpired?: () => void;
  now?: () => number;
  setTimer?: (callback: () => void, delay: number) => number;
  clearTimer?: (timer: number) => void;
}

const copyViaExecCommand = (text: string): boolean => {
  if (
    typeof document === "undefined"
    || !document.body
    || typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } finally {
    textarea.remove();
    if (previousFocus && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }
};

// Best-effort browser clipboard write. Some browsers block writes outside a
// user gesture or focused document (and on plain-HTTP origins); callers keep a
// visible fallback buffer for that case.
export const writeBrowserClipboard = async (text: string): Promise<void> => {
  let primaryError: unknown;
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch (error) {
      primaryError = error;
    }
  }

  // execCommand("copy") requires an active user gesture and focuses a temporary
  // textarea; avoid running it on background WebSocket events so terminal focus
  // is not disrupted.
  if (
    typeof navigator !== "undefined"
    && navigator.userActivation
    && !navigator.userActivation.isActive
  ) {
    throw primaryError ?? new Error("clipboard write blocked");
  }

  if (copyViaExecCommand(text)) return;
  throw primaryError ?? new Error("clipboard write blocked");
};

const defaultCanAttemptImmediateWrite = (): boolean =>
  typeof document !== "undefined"
  && document.visibilityState !== "hidden"
  && (typeof document.hasFocus !== "function" || document.hasFocus());

export class ClipboardHandoffController {
  private readonly ttlMs: number;
  private readonly canAttemptImmediateWrite: () => boolean;
  private readonly writeClipboard: (text: string) => Promise<void>;
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, delay: number) => number;
  private readonly clearTimer: (timer: number) => void;
  private item: TerminalClipboard | null = null;
  private status: ClipboardHandoffStatus = "idle";
  private generation = 0;
  private expiresAt = 0;
  private expiryTimer: number | undefined;

  constructor(private readonly options: ClipboardHandoffControllerOptions = {}) {
    this.ttlMs = options.ttlMs ?? CLIPBOARD_HANDOFF_TTL_MS;
    this.canAttemptImmediateWrite = options.canAttemptImmediateWrite ?? defaultCanAttemptImmediateWrite;
    this.writeClipboard = options.writeClipboard ?? writeBrowserClipboard;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((callback, delay) => window.setTimeout(callback, delay));
    this.clearTimer = options.clearTimer ?? ((timer) => window.clearTimeout(timer));
  }

  snapshot(): ClipboardHandoffState {
    return { item: this.item, status: this.status };
  }

  receive(item: TerminalClipboard): void {
    const generation = ++this.generation;
    this.item = item;
    this.scheduleExpiry(generation);

    if (!this.canAttemptImmediateWrite()) {
      this.status = "blocked";
      this.emitState();
      this.options.onBlocked?.(item);
      return;
    }

    this.status = "idle";
    this.emitState();
    void this.writeClipboard(item.text).then(
      () => {
        if (this.generation !== generation) return;
        this.status = "copied";
        this.emitState();
        this.options.onCopied?.(item);
      },
      () => {
        if (this.generation !== generation) return;
        this.status = "blocked";
        this.emitState();
        this.options.onBlocked?.(item);
      },
    );
  }

  copyCurrent(): Promise<boolean> {
    if (!this.item || this.expiresAt < this.now()) {
      this.clear();
      return Promise.resolve(false);
    }
    const item = this.item;
    const generation = this.generation;
    return this.writeClipboard(item.text).then(
      () => {
        if (this.generation !== generation) return false;
        this.status = "copied";
        this.emitState();
        this.options.onCopied?.(item);
        return true;
      },
      (error) => {
        if (this.generation !== generation) return false;
        this.status = "blocked";
        this.emitState();
        this.options.onCopyError?.(item, error);
        return false;
      },
    );
  }

  clear(): void {
    if (this.expiryTimer !== undefined) this.clearTimer(this.expiryTimer);
    this.expiryTimer = undefined;
    this.expiresAt = 0;
    this.generation += 1;
    if (this.item === null && this.status === "idle") return;
    this.item = null;
    this.status = "idle";
    this.emitState();
  }

  dispose(): void {
    this.clear();
  }

  private scheduleExpiry(generation: number): void {
    if (this.expiryTimer !== undefined) this.clearTimer(this.expiryTimer);
    this.expiresAt = this.now() + this.ttlMs;
    this.expiryTimer = this.setTimer(() => {
      if (this.generation !== generation) return;
      this.clear();
      this.options.onExpired?.();
    }, this.ttlMs);
  }

  private emitState(): void {
    this.options.onChange?.({ item: this.item, status: this.status });
  }
}
