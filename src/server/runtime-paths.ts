import os from "node:os";
import path from "node:path";

// Root for wmux's ephemeral per-user runtime files: staged pane runtimes,
// SSH control sockets, and pasted images. `WMUX_RUNTIME_DIR` relocates it
// without changing XDG_RUNTIME_DIR, which also locates the user's systemd
// manager for pane scoping.
export const wmuxRuntimeRoot = (): string => {
  const override = process.env.WMUX_RUNTIME_DIR;
  if (override) return path.resolve(override);
  const base = process.env.XDG_RUNTIME_DIR?.startsWith("/")
    ? process.env.XDG_RUNTIME_DIR
    : path.join(os.homedir(), ".wmux", "run");
  return path.join(base, "wmux");
};
