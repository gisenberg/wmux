import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DurableFileWriter, WriteBehindFile, writeNewDurableFile } from "../src/server/durable-file.js";
import { assertPrivateFile, privateTempDirectory } from "./private-fixture.js";

const withDirectory = async (run: (directory: string) => Promise<void> | void): Promise<void> => {
  const directory = privateTempDirectory(path.join(os.tmpdir(), "wmux-durable-file-"));
  try {
    await run(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

const temporaries = (directory: string): string[] =>
  fs.readdirSync(directory).filter((entry) => entry.includes(".tmp"));

test("synchronous writes are private and keep the previous primary as the backup", () => withDirectory((directory) => {
  const filePath = path.join(directory, "store.json");
  const backupPath = `${filePath}.bak`;
  const writer = new DurableFileWriter(filePath, { backupPath });
  writer.writeSync("one");
  assert.equal(fs.readFileSync(filePath, "utf8"), "one");
  assert.equal(fs.existsSync(backupPath), false, "a first write has no previous primary to back up");
  writer.writeSync("two");
  assert.equal(fs.readFileSync(filePath, "utf8"), "two");
  assert.equal(fs.readFileSync(backupPath, "utf8"), "one");
  assertPrivateFile(filePath);
  assertPrivateFile(backupPath);
  writer.writeSync("three", { replaceBackup: true });
  assert.equal(fs.readFileSync(backupPath, "utf8"), "three");
  assert.deepEqual(temporaries(directory), []);
}));

test("background writes resolve once durable and coalesce to the newest content", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  const writer = new DurableFileWriter(filePath, { backupPath: `${filePath}.bak`, syncDirectory: process.platform !== "win32" });
  let produced = 0;
  let current = "a";
  const write = () => writer.write(() => { produced += 1; return current; });
  const first = write();
  current = "b";
  const second = write();
  current = "c";
  const third = write();
  await Promise.all([first, second, third]);
  assert.equal(fs.readFileSync(filePath, "utf8"), "c");
  assert.equal(produced, 2, "requests made during an in-flight write share one follow-up write");
  assert.equal(fs.readFileSync(`${filePath}.bak`, "utf8"), "a");
  assertPrivateFile(filePath);
  assert.deepEqual(temporaries(directory), []);
}));

test("a synchronous write supersedes a background write that is still in flight", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  const backupPath = `${filePath}.bak`;
  const writer = new DurableFileWriter(filePath, { backupPath });
  writer.writeSync("base");
  const background = writer.write(() => "stale");
  const queued = writer.write(() => "queued");
  writer.writeSync("fresh");
  await background;
  await queued;
  await writer.whenIdle();
  assert.equal(fs.readFileSync(filePath, "utf8"), "fresh", "the older in-flight content must never land afterwards");
  assert.equal(fs.readFileSync(backupPath, "utf8"), "base");
  assert.deepEqual(temporaries(directory), []);
}));

test("background write failures reject without leaving temporaries, and later writes recover", () => withDirectory(async (directory) => {
  const blocker = path.join(directory, "not-a-directory");
  fs.writeFileSync(blocker, "");
  const writer = new DurableFileWriter(path.join(blocker, "store.json"));
  await assert.rejects(writer.write(() => "lost"));
  await assert.rejects(writer.write(() => { throw new Error("serialize failed"); }), /serialize failed/);

  const filePath = path.join(directory, "store.json");
  const healthy = new DurableFileWriter(filePath);
  fs.mkdirSync(`${filePath}.tmp.${process.pid}.1`);
  await assert.rejects(healthy.write(() => "blocked by a directory at the temporary path"));
  fs.rmdirSync(`${filePath}.tmp.${process.pid}.1`);
  await healthy.write(() => "recovered");
  assert.equal(fs.readFileSync(filePath, "utf8"), "recovered");
  assert.deepEqual(temporaries(directory), []);
}));

test("startup removes temporaries a crash left behind but keeps those of a live process", () => withDirectory((directory) => {
  const filePath = path.join(directory, "store.json");
  const otherLivePid = process.ppid;
  const leftovers = [
    "store.json.tmp",
    "store.json.tmp.999999999.3",
    `store.json.tmp.${process.pid}.7`,
    "store.json.bak.tmp.999999999.1",
  ];
  const kept = [`store.json.tmp.${otherLivePid}.2`, "store.json.tmpfile", "other.json.tmp.999999999.1"];
  for (const entry of [...leftovers, ...kept]) fs.writeFileSync(path.join(directory, entry), "");
  new DurableFileWriter(filePath, { backupPath: `${filePath}.bak` });
  assert.deepEqual(fs.readdirSync(directory).sort(), kept.sort());
}));

test("a created parent directory receives the requested mode", { skip: process.platform === "win32" }, () => withDirectory(async (directory) => {
  const nested = path.join(directory, "state", "store.json");
  const writer = new DurableFileWriter(nested, { directoryMode: 0o700 });
  await writer.write(() => "{}");
  assert.equal(fs.statSync(path.dirname(nested)).mode & 0o777, 0o700);
  const syncNested = path.join(directory, "sync-state", "store.json");
  new DurableFileWriter(syncNested, { directoryMode: 0o700 }).writeSync("{}");
  assert.equal(fs.statSync(path.dirname(syncNested)).mode & 0o777, 0o700);
}));

test("write-behind keeps changes made during an in-flight write dirty until they persist", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  let value = "one";
  const persistence = new WriteBehindFile(new DurableFileWriter(filePath), { serialize: () => value });
  persistence.markDirty();
  await new Promise((resolve) => setImmediate(resolve));
  value = "two";
  persistence.markDirty();
  await persistence.whenIdle();
  assert.equal(persistence.isDirty, false);
  assert.equal(fs.readFileSync(filePath, "utf8"), "two");
  assert.equal(persistence.health().failureCount, 0);
  assert.ok(persistence.health().lastSuccessAt);
}));

test("write-behind failures report a code only and retry the newest content", (context) => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  const originalRename = fs.renameSync;
  let failing = true;
  context.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (failing && to === filePath) throw Object.assign(new Error(`cannot write ${filePath}`), { code: "ENOSPC" });
    return originalRename(from, to);
  });
  let value = "first";
  const failures: unknown[] = [];
  const persistence = new WriteBehindFile(new DurableFileWriter(filePath), {
    serialize: () => value,
    onFailure: (error) => failures.push(error),
  });
  try {
    persistence.markDirty();
    while (failures.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(persistence.health(), { dirty: true, failureCount: 1, lastSuccessAt: undefined, errorCode: "ENOSPC" });
    assert.doesNotMatch(JSON.stringify(persistence.health()), /cannot write/);
    // Changes during backoff wait for the retry instead of hammering the disk.
    value = "second";
    persistence.markDirty();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(failures.length, 1);
    failing = false;
    const deadline = Date.now() + 5_000;
    while (persistence.isDirty && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fs.readFileSync(filePath, "utf8"), "second");
    assert.equal(persistence.health().errorCode, undefined);
  } finally {
    persistence.dispose();
  }
}));

test("write-behind flushSync supersedes a background write and throws on failure", (context) => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  let value = "background";
  const persistence = new WriteBehindFile(new DurableFileWriter(filePath), { serialize: () => value });
  persistence.markDirty();
  await new Promise((resolve) => setImmediate(resolve));
  value = "flushed";
  persistence.markDirty();
  persistence.flushSync();
  assert.equal(persistence.isDirty, false);
  await persistence.whenIdle();
  assert.equal(fs.readFileSync(filePath, "utf8"), "flushed");

  persistence.flushSync();
  context.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("disk full"), { code: "EIO" }); });
  persistence.markDirty(false);
  assert.throws(() => persistence.flushSync(), /disk full/);
  assert.equal(persistence.health().errorCode, "EIO");
  persistence.dispose();
}));

test("write-once files are private and published only after their content is durable", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "archives", "snapshot.json");
  await writeNewDurableFile(filePath, "{\"complete\":true}");
  assert.equal(fs.readFileSync(filePath, "utf8"), "{\"complete\":true}");
  assertPrivateFile(filePath);
  assert.deepEqual(temporaries(path.dirname(filePath)), []);
}));

test("each-rename makes the backup entry durable before the primary is replaced", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  const backupPath = `${filePath}.bak`;
  const events: string[] = [];
  const writer = new DurableFileWriter(filePath, {
    backupPath,
    syncDirectory: "each-rename",
    directorySync: (_directory, target) => {
      events.push(`${target}:${fs.readFileSync(target === "backup" ? backupPath : filePath, "utf8")}`);
    },
    beforeCommit: () => events.push("before-commit"),
  });
  writer.writeSync("one");
  assert.deepEqual(events, ["before-commit", "primary:one"], "a first write has no backup to sync");
  events.length = 0;
  await writer.write(() => "two");
  assert.deepEqual(events, ["backup:one", "before-commit", "primary:two"]);
  events.length = 0;
  writer.writeSync("three", { skipBackup: true });
  assert.equal(fs.readFileSync(backupPath, "utf8"), "one", "skipBackup leaves the backup untouched");
  assert.deepEqual(events, ["before-commit", "primary:three"]);
}));

test("checkPrevious can keep the existing backup instead of rotating an invalid primary", () => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  const backupPath = `${filePath}.bak`;
  const writer = new DurableFileWriter(filePath, {
    backupPath,
    checkPrevious: (contents) => contents.toString("utf8") !== "damaged",
  });
  writer.writeSync("good");
  writer.writeSync("damaged");
  assert.equal(fs.readFileSync(backupPath, "utf8"), "good");
  await writer.write(() => "repaired");
  assert.equal(fs.readFileSync(backupPath, "utf8"), "good", "the damaged primary never becomes the backup");
  assert.equal(fs.readFileSync(filePath, "utf8"), "repaired");
  assert.deepEqual(temporaries(directory), []);
}));

test("write-behind durability waiters resolve on success and reject only for the attempt that covered them", (context) => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  let value = "one";
  const persistence = new WriteBehindFile(new DurableFileWriter(filePath), { serialize: () => value });
  await persistence.whenDurable();
  persistence.markDirty();
  await persistence.whenDurable();
  assert.equal(fs.readFileSync(filePath, "utf8"), "one");

  const originalRename = fs.renameSync;
  let failing = true;
  context.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (failing && to === filePath) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    return originalRename(from, to);
  });
  value = "two";
  persistence.markDirty();
  await assert.rejects(persistence.whenDurable(), /disk full/);
  failing = false;
  persistence.flushSync();
  await persistence.whenDurable();
  assert.equal(fs.readFileSync(filePath, "utf8"), "two");
  persistence.dispose();
}));

test("a superseded background write that fails does not report the store unhealthy", (context) => withDirectory(async (directory) => {
  const filePath = path.join(directory, "store.json");
  let value = "background";
  const failures: unknown[] = [];
  const persistence = new WriteBehindFile(new DurableFileWriter(filePath), { serialize: () => value, onFailure: (error) => failures.push(error) });
  const originalOpen = fs.promises.open;
  let parked = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  context.mock.method(fs.promises, "open", async (...args: Parameters<typeof fs.promises.open>) => {
    if (!String(args[0]).startsWith(`${filePath}.tmp.`)) return originalOpen(...args);
    parked += 1;
    await gate;
    throw Object.assign(new Error("late failure"), { code: "EIO" });
  });
  persistence.markDirty();
  while (parked === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  // A synchronous flush commits newer content while the background write is parked.
  value = "flushed";
  persistence.flushSync();
  release();
  await persistence.whenIdle();
  context.mock.restoreAll();
  assert.deepEqual(failures, []);
  assert.equal(persistence.health().errorCode, undefined);
  assert.equal(persistence.isDirty, false);
  assert.equal(fs.readFileSync(filePath, "utf8"), "flushed");
  persistence.dispose();
}));
