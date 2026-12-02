import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_MARKERS,
  type DelegationRequest,
} from "../src/shared/agent-contract.js";
import {
  agentRuntimeAdapter,
} from "../src/server/agent-runtimes/index.js";
import {
  agyHeadlessAdapter,
  agyTuiAdapter,
} from "../src/server/agent-runtimes/agy.js";
import {
  claudeHeadlessAdapter,
} from "../src/server/agent-runtimes/claude.js";
import {
  codexHeadlessAdapter,
  codexTuiAdapter,
} from "../src/server/agent-runtimes/codex.js";
import {
  opencodeHeadlessAdapter,
  opencodeTuiAdapter,
} from "../src/server/agent-runtimes/opencode.js";
import {
  primeAgentHeadlessAdapter,
  primeAgentTuiAdapter,
} from "../src/server/agent-runtimes/prime-agent.js";
import {
  createAdapterScanState,
} from "../src/server/agent-runtimes/adapter.js";

const request: DelegationRequest = {
  runId: "adapter-1",
  runtime: "codex",
  prompt: "private prompt",
  directory: "/work/repository",
  writeAccess: true,
  sandboxMode: "workspace-write",
};

test("TUI marker parsing survives chunks and terminal styling", () => {
  const state = createAdapterScanState();
  const first = codexTuiAdapter.classifyOutput(
    `\u001b[32m${AGENT_MARKERS.tuiLaunch} adapter`,
    state,
  );
  assert.deepEqual(first, []);
  const second = codexTuiAdapter.classifyOutput("-1\u001b[0m\r\n", state);
  assert.deepEqual(second, [{ type: "launch", runId: "adapter-1" }]);
});

test("runtime adapters keep prompts out of process arguments", () => {
  for (const adapter of [
    agyHeadlessAdapter,
    claudeHeadlessAdapter,
    codexHeadlessAdapter,
    opencodeHeadlessAdapter,
    primeAgentHeadlessAdapter,
  ]) {
    const launch = adapter.buildLaunch({
      ...request,
      runtime: adapter.runtime,
      ...(adapter.runtime === "prime-agent" ? { unattended: true } : {}),
    });
    assert.equal(launch.stdin, "prompt");
    assert.equal(launch.args.some((arg) => arg.includes(request.prompt)), false);
  }
});

test("Claude unattended approval never grants write access by itself", () => {
  const readOnly = claudeHeadlessAdapter.buildLaunch({
    ...request,
    runtime: "claude",
    writeAccess: false,
    unattended: true,
    sandboxMode: "read-only",
  });
  assert.deepEqual(
    readOnly.args.slice(
      readOnly.args.indexOf("--permission-mode"),
      readOnly.args.indexOf("--permission-mode") + 2,
    ),
    ["--permission-mode", "plan"],
  );

  const writable = claudeHeadlessAdapter.buildLaunch({
    ...request,
    runtime: "claude",
    writeAccess: true,
    unattended: true,
  });
  assert.ok(writable.args.includes("bypassPermissions"));
});

test("headless adapters parse recorded structured output", () => {
  const codex = codexHeadlessAdapter.classifyOutput(
    '{"type":"item.completed","item":{"type":"agent_message","text":"Codex done"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(codex, [{ type: "text", text: "Codex done" }]);

  const claude = claudeHeadlessAdapter.classifyOutput(
    '{"type":"result","result":"Claude done"}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(claude, [{ type: "text", text: "Claude done" }]);

  const opencode = opencodeHeadlessAdapter.classifyOutput(
    '{"type":"text","part":{"text":"OpenCode done"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(opencode, [{ type: "text", text: "OpenCode done" }]);

  const primeAgent = primeAgentHeadlessAdapter.classifyOutput(
    '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Prime Agent done"}],"stopReason":"stop"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(primeAgent, [{ type: "text", text: "Prime Agent done" }]);

  const primeAgentError = primeAgentHeadlessAdapter.classifyOutput(
    '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"provider failed"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(primeAgentError, [{ type: "error", message: "provider failed" }]);

  const primeAgentAborted = primeAgentHeadlessAdapter.classifyOutput(
    '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"aborted"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(primeAgentAborted, [{ type: "error", message: "Prime Agent failed" }]);

  const agy = agyHeadlessAdapter.classifyOutput(
    '{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"Agy done\\n"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(agy, [{ type: "text", text: "Agy done\n" }]);

  const agyError = agyHeadlessAdapter.classifyOutput(
    '{"event":"result","result":{"conversation_id":"conv-1","status":"ERROR","response":"","error":"model unavailable"}}\n',
    createAdapterScanState(),
  );
  assert.deepEqual(agyError, [{ type: "error", message: "model unavailable" }]);
});

test("Codex and OpenCode TUI quirks are adapter-owned", () => {
  assert.deepEqual(
    codexTuiAdapter.classifyOutput(
      "OpenAI Codex\n› ",
      createAdapterScanState(),
    ),
    [{ type: "runtime-ready" }],
  );
  assert.deepEqual(
    opencodeTuiAdapter.classifyOutput(
      'session_title: "Fresh title"\n',
      createAdapterScanState(),
    ),
    [{ type: "title-refresh", title: "Fresh title" }],
  );
  assert.ok(
    codexTuiAdapter
      .buildLaunch(request)
      .args.includes("check_for_update_on_startup=false"),
  );
  assert.deepEqual(
    primeAgentTuiAdapter.buildLaunch({
      ...request,
      runtime: "prime-agent",
      model: "openai/gpt-5",
    }).args,
    ["--no-session", "--model", "openai/gpt-5"],
  );
});

test("Prime Agent headless delegation requires explicit full-access acknowledgements", () => {
  assert.throws(
    () => primeAgentHeadlessAdapter.buildLaunch({
      ...request,
      runtime: "prime-agent",
      writeAccess: false,
      unattended: true,
    }),
    /cannot enforce read-only mode/,
  );
  assert.throws(
    () => primeAgentHeadlessAdapter.buildLaunch({
      ...request,
      runtime: "prime-agent",
      writeAccess: true,
      unattended: false,
    }),
    /has no approval prompts/,
  );
  assert.deepEqual(
    primeAgentHeadlessAdapter.buildLaunch({
      ...request,
      runtime: "prime-agent",
      writeAccess: true,
      unattended: true,
      model: "provider/model",
    }),
    {
      file: "prime-agent",
      args: [
        "--print", "--mode", "json", "--no-session", "--cwd", "/work/repository",
        "--model", "provider/model",
      ],
      stdin: "prompt",
    },
  );
});

test("Antigravity (agy) adapter enforces plan mode without writeAccess and builds TUI launch", () => {
  const readOnly = agyHeadlessAdapter.buildLaunch({
    ...request,
    runtime: "agy",
    writeAccess: false,
    unattended: true,
  });
  assert.deepEqual(readOnly, {
    file: "agy",
    args: ["--input-format", "text", "--output-format", "stream-json", "--mode", "plan"],
    cwd: "/work/repository",
    stdin: "prompt",
  });

  const interactiveWrite = agyHeadlessAdapter.buildLaunch({
    ...request,
    runtime: "agy",
    writeAccess: true,
    unattended: false,
  });
  assert.deepEqual(interactiveWrite.args, [
    "--input-format", "text", "--output-format", "stream-json", "--mode", "accept-edits",
  ]);

  const unattendedWrite = agyHeadlessAdapter.buildLaunch({
    ...request,
    runtime: "agy",
    writeAccess: true,
    unattended: true,
    model: "Gemini 4 Neon (High)",
  });
  assert.deepEqual(unattendedWrite.args, [
    "--input-format", "text", "--output-format", "stream-json", "--mode", "auto",
    "--dangerously-skip-permissions", "--model", "Gemini 4 Neon (High)",
  ]);

  assert.deepEqual(
    agyTuiAdapter.buildLaunch({
      ...request,
      runtime: "agy",
      model: "Gemini 4 Carbon (Low)",
    }).args,
    ["--model", "Gemini 4 Carbon (Low)"],
  );
});

test("selection keeps TUI default and always uses it for interactive work", () => {
  assert.equal(
    agentRuntimeAdapter("codex", {
      interactive: false,
      preferHeadless: false,
    }).mode,
    "tui",
  );
  assert.equal(
    agentRuntimeAdapter("codex", {
      interactive: false,
      preferHeadless: true,
    }).mode,
    "headless",
  );
  assert.equal(
    agentRuntimeAdapter("codex", {
      interactive: true,
      preferHeadless: true,
    }).mode,
    "tui",
  );
});
