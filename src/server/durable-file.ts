import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface DurableFileOptions {
  /** Permission bits for the file and its backup. Defaults to owner-only. */
  mode?: number;
  /** Mode for a parent directory this writer creates. Omit to leave its mode alone. */
  directoryMode?: number;
  /** Keep the previous primary here before each replacement. */
  backupPath?: string;
  /**
   * Also fsync the parent directory so the rename itself survives a crash.
   * "each-rename" also makes the backup rename durable before the primary is replaced.
   */
  syncDirectory?: boolean | "each-rename";
  /** Replaces the directory fsync, for example to observe its boundaries in tests. */
  directorySync?: (directory: string, target: "backup" | "primary") => void | Promise<void>;
  /** Runs synchronously immediately before the primary rename. */
  beforeCommit?: () => void;
  /**
   * With backupPath: inspects the current primary before it becomes the backup.
   * Returning false keeps the existing backup; throwing aborts the write.
   */
  checkPrevious?: (contents: Buffer) => boolean | void;
}

export interface DurableWriteOptions {
  /** Make the backup a copy of the new content instead of the previous primary. */
  replaceBackup?: boolean;
  /** Leave the backup untouched for this write. */
  skipBackup?: boolean;
}

interface Waiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface QueuedWrite {
  produce: () => string;
  options: DurableWriteOptions;
  waiters: Waiter[];
}

/**
 * Owns atomic, durable replacement of one file.
 *
 * Synchronous fsyncs and copies on the main thread stall every request, timer,
 * and terminal stream behind slow disks, so background writes run their
 * temp-file write, fsync, and backup copy through the libuv thread pool. They
 * coalesce: while one write is in flight, later requests share a single next
 * write of the newest content, read when that write starts.
 *
 * Only the final renames run synchronously, after a generation check. That
 * keeps commits totally ordered: a synchronous write (startup, shutdown, or a
 * caller that must be durable before continuing) always supersedes a
 * background write already in flight, which then skips its own commit.
 */
export class DurableFileWriter {
  private generation = 0;
  private committedGeneration = 0;
  private temporarySequence = 0;
  private inFlight: Promise<void> | null = null;
  private queued: QueuedWrite | null = null;
  private readonly mode: number;

  constructor(
    readonly filePath: string,
    private readonly options: DurableFileOptions = {},
  ) {
    this.mode = options.mode ?? 0o600;
    this.removeStaleTemporaries();
  }

  /** Replace the file now, superseding any background write in flight. */
  writeSync(data: string, options: DurableWriteOptions = {}): void {
    const generation = ++this.generation;
    const temporaryPath = this.nextTemporaryPath();
    const backupTemporaryPath = this.backupTemporaryPathFor(options);
    try {
      this.ensureDirectorySync();
      writeAndSyncSync(temporaryPath, data, this.mode);
      if (backupTemporaryPath) {
        if (options.replaceBackup) writeAndSyncSync(backupTemporaryPath, data, this.mode);
        else this.copyPrimarySync(backupTemporaryPath);
      }
      if (this.commitBackup(backupTemporaryPath) && this.options.syncDirectory === "each-rename") {
        this.syncDirectoryNow("backup");
      }
      this.commitPrimary(generation, temporaryPath);
    } catch (error) {
      removeQuietly(temporaryPath);
      if (backupTemporaryPath) removeQuietly(backupTemporaryPath);
      throw error;
    }
    if (this.options.syncDirectory) this.syncDirectoryNow("primary");
    // Anything queued before this write is already covered by it.
    const queued = this.queued;
    this.queued = null;
    for (const waiter of queued?.waiters ?? []) waiter.resolve();
  }

  /**
   * Persist the content `produce` returns when the write starts. Resolves once
   * that content, or newer content from a superseding write, is durable.
   */
  write(produce: () => string, options: DurableWriteOptions = {}): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter = { resolve, reject };
      if (this.queued) {
        this.queued.produce = produce;
        this.queued.options = {
          replaceBackup: this.queued.options.replaceBackup || options.replaceBackup,
          skipBackup: this.queued.options.skipBackup && options.skipBackup,
        };
        this.queued.waiters.push(waiter);
      } else {
        this.queued = { produce, options, waiters: [waiter] };
      }
      this.pump();
    });
  }

  /** Resolves once no background write is queued or in flight. Never rejects. */
  async whenIdle(): Promise<void> {
    while (this.inFlight || this.queued) {
      await (this.inFlight ?? Promise.resolve()).catch(() => undefined);
      if (!this.inFlight && this.queued) this.pump();
    }
  }

  private pump(): void {
    if (this.inFlight || !this.queued) return;
    const { produce, options, waiters } = this.queued;
    this.queued = null;
    let data: string;
    try {
      data = produce();
    } catch (error) {
      for (const waiter of waiters) waiter.reject(error);
      this.pump();
      return;
    }
    const generation = ++this.generation;
    this.inFlight = this.writeInBackground(generation, data, options).then(
      () => { for (const waiter of waiters) waiter.resolve(); },
      (error) => { for (const waiter of waiters) waiter.reject(error); },
    ).finally(() => {
      this.inFlight = null;
      this.pump();
    });
  }

  private async writeInBackground(generation: number, data: string, options: DurableWriteOptions): Promise<void> {
    const temporaryPath = this.nextTemporaryPath();
    const backupTemporaryPath = this.backupTemporaryPathFor(options);
    let committed = false;
    try {
      await this.ensureDirectory();
      await writeAndSync(temporaryPath, data, this.mode);
      if (backupTemporaryPath) {
        if (options.replaceBackup) await writeAndSync(backupTemporaryPath, data, this.mode);
        else await this.copyPrimary(backupTemporaryPath);
      }
      // A newer write already reached disk while this one was in flight. Every
      // check below is immediately followed by its synchronous rename.
      if (this.committedGeneration > generation) return;
      if (this.commitBackup(backupTemporaryPath) && this.options.syncDirectory === "each-rename") {
        await this.syncDirectoryInBackground("backup");
        if (this.committedGeneration > generation) return;
      }
      this.commitPrimary(generation, temporaryPath);
      committed = true;
    } finally {
      if (!committed) {
        await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
        if (backupTemporaryPath) await fs.promises.rm(backupTemporaryPath, { force: true }).catch(() => undefined);
      }
    }
    if (this.options.syncDirectory) await this.syncDirectoryInBackground("primary");
  }

  private backupTemporaryPathFor(options: DurableWriteOptions): string | undefined {
    return this.options.backupPath && !options.skipBackup ? this.nextTemporaryPath(this.options.backupPath) : undefined;
  }

  /** Publishes a prepared backup; false when there was no previous primary to keep. */
  private commitBackup(backupTemporaryPath: string | undefined): boolean {
    if (!backupTemporaryPath || !this.options.backupPath || !fs.existsSync(backupTemporaryPath)) return false;
    fs.renameSync(backupTemporaryPath, this.options.backupPath);
    return true;
  }

  /** Synchronous so that no other commit can interleave between a generation check and this rename. */
  private commitPrimary(generation: number, temporaryPath: string): void {
    this.options.beforeCommit?.();
    fs.renameSync(temporaryPath, this.filePath);
    this.committedGeneration = generation;
  }

  private syncDirectoryNow(target: "backup" | "primary"): void {
    const directory = path.dirname(this.filePath);
    if (this.options.directorySync) {
      void this.options.directorySync(directory, target);
      return;
    }
    // Windows flushes file contents before rename but cannot fsync a directory.
    if (process.platform === "win32") return;
    syncDirectorySync(directory);
  }

  private async syncDirectoryInBackground(target: "backup" | "primary"): Promise<void> {
    const directory = path.dirname(this.filePath);
    if (this.options.directorySync) {
      await this.options.directorySync(directory, target);
      return;
    }
    if (process.platform === "win32") return;
    await syncDirectory(directory);
  }

  private copyPrimarySync(destination: string): void {
    let source: number;
    try {
      source = fs.openSync(this.filePath, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      const contents = fs.readFileSync(source);
      if (this.options.checkPrevious?.(contents) === false) return;
      writeAndSyncSync(destination, contents, this.mode);
    } finally {
      fs.closeSync(source);
    }
  }

  private async copyPrimary(destination: string): Promise<void> {
    let contents: Buffer;
    try {
      contents = await fs.promises.readFile(this.filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (this.options.checkPrevious?.(contents) === false) return;
    await writeAndSync(destination, contents, this.mode);
  }

  private ensureDirectorySync(): void {
    const directory = path.dirname(this.filePath);
    if (this.options.directoryMode === undefined) {
      fs.mkdirSync(directory, { recursive: true });
      return;
    }
    const existed = fs.existsSync(directory);
    fs.mkdirSync(directory, { recursive: true, mode: this.options.directoryMode });
    if (!existed) fs.chmodSync(directory, this.options.directoryMode);
  }

  private async ensureDirectory(): Promise<void> {
    const directory = path.dirname(this.filePath);
    if (this.options.directoryMode === undefined) {
      await fs.promises.mkdir(directory, { recursive: true });
      return;
    }
    // mkdir returns the first directory it created, or undefined when it already existed.
    const created = await fs.promises.mkdir(directory, { recursive: true, mode: this.options.directoryMode });
    if (created !== undefined) await fs.promises.chmod(directory, this.options.directoryMode);
  }

  private nextTemporaryPath(target = this.filePath): string {
    this.temporarySequence += 1;
    return `${target}.tmp.${process.pid}.${this.temporarySequence}`;
  }

  /** Temporaries left by a crash can never be committed; remove only names this writer creates. */
  private removeStaleTemporaries(): void {
    const directory = path.dirname(this.filePath);
    const prefixes = [this.filePath, this.options.backupPath].filter((value): value is string => Boolean(value))
      .map((target) => `${path.basename(target)}.tmp`);
    let entries: string[];
    try {
      entries = fs.readdirSync(directory);
    } catch {
      return;
    }
    for (const entry of entries) {
      for (const prefix of prefixes) {
        if (entry === prefix) {
          // The single fixed temporary name used before per-write temporaries.
          removeQuietly(path.join(directory, entry));
          continue;
        }
        const match = entry.startsWith(`${prefix}.`) ? /^(\d+)\.\d+$/.exec(entry.slice(prefix.length + 1)) : null;
        if (match && !isLiveOtherProcess(Number(match[1]))) removeQuietly(path.join(directory, entry));
      }
    }
  }
}

/** Another live process may own a temporary it is about to commit. */
const isLiveOtherProcess = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const writeAndSyncSync = (filePath: string, data: string | Buffer, mode: number): void => {
  const handle = fs.openSync(filePath, "w", mode);
  try {
    fs.writeFileSync(handle, data);
    // The open mode is filtered through the umask; set the exact bits.
    fs.fchmodSync(handle, mode);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
};

const writeAndSync = async (filePath: string, data: string | Buffer, mode: number): Promise<void> => {
  const handle = await fs.promises.open(filePath, "w", mode);
  try {
    await handle.writeFile(data);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const syncDirectorySync = (directory: string): void => {
  const handle = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
};

const syncDirectory = async (directory: string): Promise<void> => {
  const handle = await fs.promises.open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

const removeQuietly = (filePath: string): void => {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best effort: a leftover temporary is removed by the next startup.
  }
};

export interface WriteBehindFileOptions {
  /** Serializes the newest in-memory content when a write starts. */
  serialize: () => string;
  /** Per-write options, read when a write starts. */
  writeOptions?: () => DurableWriteOptions;
  /** Coalescing window after the first change; 0 writes on the next tick. */
  debounceMs?: number;
  onPersisted?: (options: DurableWriteOptions) => void;
  /** Called after each failed write; the newest content is retried with backoff. */
  onFailure?: (error: unknown) => void;
}

export interface WriteBehindHealth {
  dirty: boolean;
  failureCount: number;
  lastSuccessAt?: string;
  /** An errno-style code only: never a path, content, or message. */
  errorCode?: string;
}

const MAX_RETRY_DELAY_MS = 30_000;

/**
 * Write-behind persistence for stores whose in-memory state is authoritative
 * while the process lives and whose disk copy may trail it briefly: changes
 * return at once and reach disk in the background, a failed write keeps the
 * newest state dirty and retries with backoff, and flushSync() commits
 * synchronously for startup and shutdown.
 */
export class WriteBehindFile {
  private dirty = false;
  private changeSequence = 0;
  // The newest change sequence known to be on disk.
  private persistedSequence = 0;
  private failures = 0;
  private errorCode?: string;
  private lastSuccessAt?: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retrying = false;
  private lastFailure: unknown;
  private durableWaiters: Array<{ sequence: number; resolve: () => void; reject: (error: unknown) => void }> = [];

  constructor(
    private readonly writer: DurableFileWriter,
    private readonly options: WriteBehindFileOptions,
  ) {}

  get isDirty(): boolean {
    return this.dirty;
  }

  health(): WriteBehindHealth {
    return {
      dirty: this.dirty,
      failureCount: this.failures,
      lastSuccessAt: this.lastSuccessAt,
      errorCode: this.errorCode,
    };
  }

  /** Record a change; with `schedule` false, only the next write or flush persists it. */
  markDirty(schedule = true): void {
    this.changeSequence += 1;
    this.dirty = true;
    // During backoff the retry timer already covers the newest content.
    if (schedule && !this.retrying) this.schedule(this.options.debounceMs ?? 0, false);
  }

  /**
   * Resolves once every change recorded so far is on disk. Rejects if the
   * write attempt covering them fails; later attempts keep retrying.
   */
  whenDurable(): Promise<void> {
    if (this.persistedSequence >= this.changeSequence) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.durableWaiters.push({ sequence: this.changeSequence, resolve, reject });
    });
  }

  /** Persist synchronously, superseding any background write in flight. Throws on failure. */
  flushSync(force = false): void {
    if (!this.dirty && !force) return;
    this.clearTimer();
    const sequence = this.changeSequence;
    const writeOptions = this.options.writeOptions?.() ?? {};
    try {
      this.writer.writeSync(this.options.serialize(), writeOptions);
    } catch (error) {
      this.recordFailure(error, sequence);
      throw error;
    }
    this.retrying = false;
    this.recordSuccess(sequence, writeOptions);
  }

  /** Resolves once no write is scheduled, queued, or in flight; a backoff retry does not count. */
  async whenIdle(): Promise<void> {
    for (;;) {
      while (this.timer && !this.retrying) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await this.writer.whenIdle();
      // A completed write may have scheduled a follow-up for changes made meanwhile.
      if (!this.timer || this.retrying) return;
    }
  }

  dispose(): void {
    this.clearTimer();
  }

  private schedule(delayMs: number, unref: boolean): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeInBackground();
    }, delayMs);
    if (unref) this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private writeInBackground(): void {
    if (!this.dirty) {
      this.retrying = false;
      return;
    }
    let sequence = this.changeSequence;
    const writeOptions = this.options.writeOptions?.() ?? {};
    this.writer.write(() => {
      sequence = this.changeSequence;
      return this.options.serialize();
    }, writeOptions).then(() => {
      this.recordSuccess(sequence, writeOptions);
      if (this.retrying) {
        // This write recovered the store; drop the backoff so new changes use the normal delay.
        this.retrying = false;
        this.clearTimer();
      }
      if (this.dirty) this.schedule(this.options.debounceMs ?? 0, false);
    }, (error: unknown) => {
      // A synchronous flush already committed newer content: this failure is moot.
      if (this.persistedSequence >= sequence) return;
      // Coalesced requests share one write; count its failure once.
      if (error === this.lastFailure) {
        this.rejectWaiters(error, sequence);
        return;
      }
      this.lastFailure = error;
      // A failing disk must never throw into callers; retry the newest content without busy-looping.
      this.recordFailure(error, sequence);
      this.retrying = true;
      this.clearTimer();
      this.schedule(Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** Math.min(this.failures - 1, 5)), true);
    });
  }

  private recordSuccess(sequence: number, writeOptions: DurableWriteOptions): void {
    if (sequence > this.persistedSequence) this.persistedSequence = sequence;
    // Changes made while the write was in flight stay dirty for their own write.
    if (this.persistedSequence >= this.changeSequence) this.dirty = false;
    this.failures = 0;
    this.errorCode = undefined;
    this.lastSuccessAt = new Date().toISOString();
    this.options.onPersisted?.(writeOptions);
    const waiting = this.durableWaiters;
    this.durableWaiters = [];
    for (const waiter of waiting) {
      if (waiter.sequence <= this.persistedSequence) waiter.resolve();
      else this.durableWaiters.push(waiter);
    }
  }

  private recordFailure(error: unknown, sequence: number): void {
    this.dirty = true;
    this.failures += 1;
    const code = (error as NodeJS.ErrnoException)?.code;
    this.errorCode = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "WRITE_FAILED";
    this.options.onFailure?.(error);
    this.rejectWaiters(error, sequence);
  }

  private rejectWaiters(error: unknown, sequence: number): void {
    const waiting = this.durableWaiters;
    this.durableWaiters = [];
    for (const waiter of waiting) {
      if (waiter.sequence <= sequence) waiter.reject(error);
      else this.durableWaiters.push(waiter);
    }
  }
}

/**
 * Durably creates a file that is written once and never replaced, such as an
 * immutable archive, without blocking the event loop. The content is fsynced
 * under a temporary name before the rename publishes it.
 */
export const writeNewDurableFile = async (filePath: string, data: string, mode = 0o600): Promise<void> => {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    const handle = await fs.promises.open(temporaryPath, "wx", mode);
    try {
      await handle.writeFile(data);
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
};

/** Removes temporaries writeNewDurableFile left in `directory` when a process crashed mid-write. */
export const removeStaleNewFileTemporaries = (directory: string): void => {
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return;
  }
  for (const entry of entries) {
    const match = /\.tmp\.(\d+)\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.exec(entry);
    if (match && !isLiveOtherProcess(Number(match[1]))) removeQuietly(path.join(directory, entry));
  }
};
