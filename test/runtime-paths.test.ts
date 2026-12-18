import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { wmuxRuntimeRoot } from "../src/server/runtime-paths.js";

test("wmux runtime root honors WMUX_RUNTIME_DIR, then XDG_RUNTIME_DIR, then the home fallback", () => {
  const saved = { runtime: process.env.WMUX_RUNTIME_DIR, xdg: process.env.XDG_RUNTIME_DIR };
  const restore = (key: "WMUX_RUNTIME_DIR" | "XDG_RUNTIME_DIR", value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  try {
    process.env.XDG_RUNTIME_DIR = "/run/user/4242";
    process.env.WMUX_RUNTIME_DIR = "/tmp/wmux-explicit-runtime";
    assert.equal(wmuxRuntimeRoot(), "/tmp/wmux-explicit-runtime");

    delete process.env.WMUX_RUNTIME_DIR;
    assert.equal(wmuxRuntimeRoot(), path.join("/run/user/4242", "wmux"));

    // A relative XDG_RUNTIME_DIR is invalid per the XDG spec and is ignored.
    process.env.XDG_RUNTIME_DIR = "relative/runtime";
    assert.equal(wmuxRuntimeRoot(), path.join(os.homedir(), ".wmux", "run", "wmux"));
    delete process.env.XDG_RUNTIME_DIR;
    assert.equal(wmuxRuntimeRoot(), path.join(os.homedir(), ".wmux", "run", "wmux"));
  } finally {
    restore("WMUX_RUNTIME_DIR", saved.runtime);
    restore("XDG_RUNTIME_DIR", saved.xdg);
  }
});
