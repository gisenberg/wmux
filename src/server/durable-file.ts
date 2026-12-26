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
  /** Also fsync the parent directory so the rename itself survives a crash. */
  syncDirectory?: boolean;
  /** With backupPath: inspects the current primary before it becomes the backup; throwing aborts the write. */
  checkPrevious?: (contents: Buffer) => void;
}

export interface DurableWriteOptions {
  /** Make the backup a copy of the new content instead of the previous primary. */
  replaceBackup?: boolean;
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
    const backupTemporaryPath = this.options.backupPath ? this.nextTemporaryPath(this.options.backupPath) : undefined;
    try {
      this.ensureDirectorySync();
      writeAndSyncSync(temporaryPath, data, this.mode);
      if (backupTemporaryPath) {
        if (options.replaceBackup) writeAndSyncSync(backupTemporaryPath, data, this.mode);
        else this.copyPrimarySync(backupTemporaryPath);
      }
      this.commit(generation, temporaryPath, backupTemporaryPath);
    } catch (error) {
      removeQuietly(temporaryPath);
      if (backupTemporaryPath) removeQuietly(backupTemporaryPath);
      throw error;
    }
    if (this.options.syncDirectory) syncDirectorySync(path.dirname(this.filePath));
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
        this.queued.options = { replaceBackup: this.queued.options.replaceBackup || options.replaceBackup };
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
    const backupTemporaryPath = this.options.backupPath ? this.nextTemporaryPath(this.options.backupPath) : undefined;
    let committed = false;
    try {
      await this.ensureDirectory();
      await writeAndSync(temporaryPath, data, this.mode);
      if (backupTemporaryPath) {
        if (options.replaceBackup) await writeAndSync(backupTemporaryPath, data, this.mode);
        else await this.copyPrimary(backupTemporaryPath);
      }
      // A newer write already reached disk while this one was in flight.
      if (this.committedGeneration > generation) return;
      this.commit(generation, temporaryPath, backupTemporaryPath);
      committed = true;
    } finally {
      if (!committed) {
        await fs.promises.rm(temporaryPath, { force: true }).catch(() => undefined);
        if (backupTemporaryPath) await fs.promises.rm(backupTemporaryPath, { force: true }).catch(() => undefined);
      }
    }
    if (this.options.syncDirectory) await syncDirectory(path.dirname(this.filePath));
  }

  /** Synchronous so that no other commit can interleave between the check and the renames. */
  private commit(generation: number, temporaryPath: string, backupTemporaryPath: string | undefined): void {
    if (backupTemporaryPath && this.options.backupPath) {
      if (fs.existsSync(backupTemporaryPath)) fs.renameSync(backupTemporaryPath, this.options.backupPath);
    }
    fs.renameSync(temporaryPath, this.filePath);
    this.committedGeneration = generation;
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
      this.options.checkPrevious?.(contents);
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
    this.options.checkPrevious?.(contents);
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
  private failures = 0;
  private errorCode?: string;
  private lastSuccessAt?: string;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retrying = false;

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

  /** Persist synchronously, superseding any background write in flight. Throws on failure. */
  flushSync(force = false): void {
    if (!this.dirty && !force) return;
    this.clearTimer();
    const writeOptions = this.options.writeOptions?.() ?? {};
    try {
      this.writer.writeSync(this.options.serialize(), writeOptions);
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
    this.dirty = false;
    this.retrying = false;
    this.recordSuccess(writeOptions);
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
    let writtenSequence = -1;
    let writeOptions: DurableWriteOptions = {};
    this.writer.write(() => {
      writtenSequence = this.changeSequence;
      writeOptions = this.options.writeOptions?.() ?? {};
      return this.options.serialize();
    }).then(() => {
      // Changes made while the write was in flight stay dirty for their own write.
      if (this.changeSequence === writtenSequence) this.dirty = false;
      this.retrying = false;
      this.recordSuccess(writeOptions);
      if (this.dirty) this.schedule(this.options.debounceMs ?? 0, false);
    }, (error: unknown) => {
      // A failing disk must never throw into callers; retry the newest content without busy-looping.
      this.recordFailure(error);
      this.retrying = true;
      this.clearTimer();
      this.schedule(Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** Math.min(this.failures - 1, 5)), true);
    });
  }

  private recordSuccess(writeOptions: DurableWriteOptions): void {
    this.failures = 0;
    this.errorCode = undefined;
    this.lastSuccessAt = new Date().toISOString();
    this.options.onPersisted?.(writeOptions);
  }

  private recordFailure(error: unknown): void {
    this.dirty = true;
    this.failures += 1;
    const code = (error as NodeJS.ErrnoException)?.code;
    this.errorCode = typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "WRITE_FAILED";
    this.options.onFailure?.(error);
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
