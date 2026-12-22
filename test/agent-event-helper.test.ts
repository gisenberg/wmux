import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agentEventScript = path.join(repoRoot, "scripts", "wmux-agent-event");
const agentEventEnv = (home: string, values: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
  };
  for (const key of [
    "WMUX_AUTOMATION_TOKEN",
    "WMUX_AUTOMATION_TOKEN_PATH",
    "WMUX_E2E_TOKEN",
    "WMUX_HELPER_TOKEN",
    "WMUX_HELPER_TOKEN_PATH",
    "WMUX_BROWSER_AUTH_MODE",
    "WMUX_TOKEN",
    "WMUX_TOKEN_PATH",
    "WMUX_WORKSPACE_ID",
    "WMUX_TAB_ID",
    "WMUX_PANE_ID",
    "TMUX",
    "TMUX_PANE",
    "WMUX_AGY_OBSERVER_RUNTIME_DIR",
    "WMUX_AGY_OBSERVER_DISABLE",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_CSRF_TOKEN",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_APP_DATA_DIR",
  ]) delete environment[key];
  return Object.assign(environment, values);
};
const runAgentEvent = (args: string[], env: NodeJS.ProcessEnv) =>
  execFileAsync("python3", [agentEventScript, ...args], { env });
const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for agent event");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const resolveHelperUrl = (env: Record<string, string>, persistedUrl?: string): string => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agent-event-url-"));
  try {
    if (persistedUrl) {
      fs.mkdirSync(path.join(home, ".wmux"));
      fs.writeFileSync(path.join(home, ".wmux", "url"), `${persistedUrl}\n`);
    }
    const childEnv = agentEventEnv(home, env);
    delete childEnv.WMUX_HELPER_URL;
    delete childEnv.WMUX_PUBLIC_URL;
    delete childEnv.WMUX_URL;
    Object.assign(childEnv, env);
    return execFileSync(
      "python3",
      ["-c", "import importlib.machinery, sys; print(importlib.machinery.SourceFileLoader('agent_event', sys.argv[1]).load_module()._wmux_url())", path.join(repoRoot, "scripts", "wmux-agent-event")],
      { encoding: "utf8", env: childEnv },
    ).trim();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
};

test("agent event callback URL prefers refreshed state, then helper/public/legacy fallbacks", () => {
  assert.equal(resolveHelperUrl({ WMUX_HELPER_URL: "http://stale-helper:3478", WMUX_URL: "http://stale-legacy:3478" }, "http://persisted:3478"), "http://persisted:3478");
  assert.equal(resolveHelperUrl({ WMUX_HELPER_URL: " http://helper:3478 " }), "http://helper:3478");
  assert.equal(resolveHelperUrl({ WMUX_HELPER_URL: " \t", WMUX_PUBLIC_URL: " https://public.example " }), "https://public.example");
  assert.equal(resolveHelperUrl({ WMUX_PUBLIC_URL: "https://public.example", WMUX_URL: "http://legacy:3478" }, "http://persisted:3478"), "http://persisted:3478");
  assert.equal(resolveHelperUrl({ WMUX_PUBLIC_URL: "https://public.example", WMUX_URL: "http://legacy:3478" }), "https://public.example");
  assert.equal(resolveHelperUrl({ WMUX_URL: "http://legacy:3478" }), "http://legacy:3478");
  assert.equal(resolveHelperUrl({}), "http://127.0.0.1:3478");
  assert.match(fs.readFileSync(path.join(repoRoot, "scripts", "wmux-agent-event"), "utf8"), /add_argument\("--url", default=_wmux_url\(\)\)/);
});

test("agent event helper prefers the refreshed token file over a stale environment token", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agent-event-token-"));
  const authorizations: string[] = [];
  const server = http.createServer((request, response) => {
    authorizations.push(request.headers.authorization ?? "");
    response.writeHead(201).end();
  });
  try {
    fs.mkdirSync(path.join(home, ".wmux"));
    fs.writeFileSync(path.join(home, ".wmux", "token"), "current-token\n", { mode: 0o600 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const invoke = () => runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--pane", "pane-1", "--force"],
      agentEventEnv(home, { WMUX_TOKEN: "stale-token" }),
    );
    await invoke();
    fs.rmSync(path.join(home, ".wmux", "token"));
    await invoke();
    assert.deepEqual(authorizations, ["Bearer current-token", "Bearer stale-token"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("agent event helper uses helper scope and never falls back in login-only mode", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agent-event-helper-token-"));
  const authorizations: string[] = [];
  const server = http.createServer((request, response) => {
    authorizations.push(request.headers.authorization ?? "");
    response.writeHead(request.headers.authorization === `Bearer ${"H".repeat(43)}` ? 201 : 401).end();
  });
  try {
    fs.mkdirSync(path.join(home, ".wmux"));
    fs.writeFileSync(path.join(home, ".wmux", "helper-token"), `${"H".repeat(43)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(home, ".wmux", "token"), "legacy-token\n", { mode: 0o600 });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--pane", "pane-1", "--force"],
      agentEventEnv(home, { WMUX_BROWSER_AUTH_MODE: "login-only", WMUX_TOKEN: "stale-legacy" }),
    );
    assert.deepEqual(authorizations, [`Bearer ${"H".repeat(43)}`]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("agent event helper sends the full assistant response as structured JSON", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agent-event-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Please fix mobile chat" }] },
      }),
      JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            { type: "output_text", text: "First line of the response.\n\nSecond detailed line." },
            { type: "tool_call", text: '{"internal":"fragment"}' },
          ],
        },
      }),
    ].join("\n"),
  );

  let captured: Record<string, unknown> | undefined;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent([
      "--url",
      `http://127.0.0.1:${address.port}`,
      "--agent",
      "codex",
      "--status",
      "completed",
      "--transcript",
      transcriptPath,
      "--force",
    ], agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        WMUX_HELPER_URL: "http://127.0.0.1:1",
        WMUX_URL: "http://127.0.0.1:1",
        WMUX_DELEGATION_RUN_ID: "run-durable-1",
    }));

    assert.equal(captured?.runId, "run-durable-1");
    assert.equal(captured?.title, "fix mobile chat");
    assert.equal(captured?.summary, "First line of the response.");
    assert.equal(captured?.message, "First line of the response.\n\nSecond detailed line.");
    assert.equal(JSON.stringify(captured).includes("internal"), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent start hooks never replay the previous assistant response", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agent-start-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ message: { role: "user", content: "new mobile prompt" } }),
      JSON.stringify({ message: { role: "assistant", content: "response from the prior turn" } }),
    ].join("\n"),
  );
  let captured: Record<string, unknown> | undefined;
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "codex", "--codex-hook", "--pane", "pane-1", "--force"],
      agentEventEnv(dir, {
          WMUX_TOKEN: "",
          WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
          HOOK_INPUT: JSON.stringify({
            hook_event_name: "UserPromptSubmit",
            prompt: "new mobile prompt",
            transcript_path: transcriptPath,
            last_assistant_message: "response from the prior turn",
          }),
      }),
    );
    assert.equal(captured?.status, "running");
    assert.equal(captured?.title, "new mobile prompt");
    assert.equal(captured?.summary, "codex running");
    assert.equal("message" in (captured ?? {}), false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex tool hooks restore running state without replaying prior output", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-codex-tool-"));
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201).end();
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "codex", "--codex-hook", "--pane", "pane-1", "--force"],
      agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        HOOK_INPUT: JSON.stringify({
          hook_event_name: "PreToolUse",
          turn_id: "turn-continued",
          last_assistant_message: "response from the prior turn",
        }),
      }),
    );
    assert.equal(captured.length, 1);
    assert.deepEqual({
      agent: captured[0]?.agent,
      status: captured[0]?.status,
      title: captured[0]?.title,
      summary: captured[0]?.summary,
      body: captured[0]?.body,
      coalesce: captured[0]?.coalesce,
      paneId: captured[0]?.paneId,
    }, {
      agent: "codex",
      status: "running",
      title: "",
      summary: "codex running",
      body: "",
      coalesce: true,
      paneId: "pane-1",
    });
    assert.equal("message" in captured[0], false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex stop reconciliation observes an automatic continuation before completing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-codex-reconcile-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-first" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Continue the goal" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Finished one step." }] } }),
    ].join("\n") + "\n",
  );
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201).end();
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "codex", "--codex-hook", "--pane", "pane-1", "--force"],
      agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        WMUX_CODEX_RECONCILE_TIMEOUT_MS: "1000",
        WMUX_CODEX_RECONCILE_GRACE_MS: "50",
        HOOK_INPUT: JSON.stringify({
          hook_event_name: "Stop",
          turn_id: "turn-first",
          transcript_path: transcriptPath,
          last_assistant_message: "Finished one step.",
        }),
      }),
    );
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-first" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-second" } }),
      ].join("\n") + "\n",
    );
    await waitFor(() => captured.length === 1);
    assert.equal(captured[0]?.status, "running");
    assert.equal(captured[0]?.summary, "codex running");
    assert.equal(captured[0]?.coalesce, true);
    assert.equal("message" in captured[0], false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex stop reconciliation emits one completion when no continuation starts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-codex-complete-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: "event_msg", payload: { type: "task_started", turn_id: "turn-final" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Finish the goal" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "The goal is complete." }] } }),
    ].join("\n") + "\n",
  );
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201).end();
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "codex", "--codex-hook", "--pane", "pane-1", "--force"],
      agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        WMUX_CODEX_RECONCILE_TIMEOUT_MS: "1000",
        WMUX_CODEX_RECONCILE_GRACE_MS: "50",
        HOOK_INPUT: JSON.stringify({
          hook_event_name: "Stop",
          turn_id: "turn-final",
          transcript_path: transcriptPath,
        }),
      }),
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "turn-final" } }) + "\n",
    );
    await waitFor(() => captured.length === 1);
    assert.equal(captured[0]?.status, "completed");
    assert.equal(captured[0]?.summary, "The goal is complete.");
    assert.equal(captured[0]?.message, "The goal is complete.");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-selected Codex titles survive prompt, tool, stop, and deferred stop telemetry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-codex-semantic-title-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(transcript, [
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "ok now test it" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Tests pass." }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-done" } },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.writeHead(201).end();
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    for (const input of [
      { hook_event_name: "UserPromptSubmit", prompt: "ok now test it" },
      { hook_event_name: "PreToolUse" },
      { hook_event_name: "Stop" },
      { hook_event_name: "Stop", turn_id: "turn-done" },
    ]) {
      const count = captured.length;
      await runAgentEvent(["--url", `http://127.0.0.1:${address.port}`, "--agent", "codex", "--codex-hook", "--no-title", "--pane", "pane-test"], agentEventEnv(dir, {
        WMUX_CODEX_RECONCILE_GRACE_MS: "10", WMUX_CODEX_RECONCILE_TIMEOUT_MS: "100",
        HOOK_INPUT: JSON.stringify({ ...input, transcript_path: transcript }),
      }));
      await waitFor(() => captured.length > count);
    }
    assert.deepEqual(captured.map((item) => item.title), ["", "", "", ""]);
    assert.deepEqual(captured.map((item) => item.status), ["running", "running", "completed", "completed"]);
    assert.equal(captured[3].message, "Tests pass.");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode hooks report running, waiting, failed, and completed lifecycles", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-opencode-event-"));
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    for (const input of [
      { hook_event_name: "UserPromptSubmit", title: "OpenCode session title", prompt: "fix OpenCode hooks", last_assistant_message: "stale response" },
      { hook_event_name: "Question", prompt: "fix OpenCode hooks", last_assistant_message: "stale response" },
      { hook_event_name: "Resume", prompt: "fix OpenCode hooks", last_assistant_message: "stale response" },
      { hook_event_name: "Error", prompt: "fix OpenCode hooks" },
      { hook_event_name: "Stop", prompt: "fix OpenCode hooks", last_assistant_message: "Done." },
    ]) {
      await runAgentEvent([
        "--url", `http://127.0.0.1:${address.port}`, "--agent", "opencode", "--opencode-hook", "--pane", "pane-1",
      ], agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        HOOK_INPUT: JSON.stringify(input),
      }));
    }
    assert.deepEqual(captured.map(({ status, summary, message }) => ({ status, summary, message })), [
      { status: "running", summary: "opencode running", message: undefined },
      { status: "waiting", summary: "opencode waiting for input", message: undefined },
      { status: "running", summary: "opencode running", message: undefined },
      { status: "failed", summary: "opencode failed", message: undefined },
      { status: "completed", summary: "Done.", message: "Done." },
    ]);
    assert.equal(captured[0]?.title, "OpenCode session title");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test("Prime Agent hooks report questionnaire waiting and explicit input attention", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-prime-agent-event-"));
  const captured: Record<string, unknown>[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    for (const input of [
      { hook_event_name: "UserPromptSubmit", prompt: "add Prime Agent support", wmux_heartbeat_active: true },
      { hook_event_name: "HeartbeatScheduled" },
      { hook_event_name: "Stop", prompt: "add Prime Agent support", last_assistant_message: "Prime Agent done.", wmux_heartbeat_active: true },
      { hook_event_name: "HeartbeatCleared" },
      { hook_event_name: "Question", prompt: "choose deployment" },
      { hook_event_name: "Resume", prompt: "choose deployment" },
      { hook_event_name: "InputRequired", prompt: "approve deployment", last_assistant_message: "Approval required." },
      { hook_event_name: "Error", last_assistant_message: "Prime Agent failed." },
      { hook_event_name: "Interrupted", last_assistant_message: "Prime Agent was interrupted." },
    ]) {
      await runAgentEvent([
        "--url", `http://127.0.0.1:${address.port}`, "--agent", "prime-agent", "--prime-agent-hook", "--pane", "pane-1",
      ], agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        HOOK_INPUT: JSON.stringify(input),
      }));
    }
    assert.deepEqual(captured.map(({ agent, status, heartbeatActive, summary, message, attentionReason }) => ({
      agent, status, heartbeatActive, summary, message, attentionReason,
    })), [
      {
        agent: "prime-agent",
        status: "running",
        heartbeatActive: true,
        summary: "prime-agent running",
        message: undefined,
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: undefined,
        heartbeatActive: true,
        summary: "",
        message: undefined,
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: "completed",
        heartbeatActive: true,
        summary: "Prime Agent done.",
        message: "Prime Agent done.",
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: undefined,
        heartbeatActive: false,
        summary: "",
        message: undefined,
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: "waiting",
        heartbeatActive: undefined,
        summary: "prime-agent waiting for question",
        message: undefined,
        attentionReason: "input",
      },
      {
        agent: "prime-agent",
        status: "running",
        heartbeatActive: undefined,
        summary: "prime-agent running",
        message: undefined,
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: "waiting",
        heartbeatActive: undefined,
        summary: "Approval required.",
        message: "Approval required.",
        attentionReason: "input",
      },
      {
        agent: "prime-agent",
        status: "failed",
        heartbeatActive: undefined,
        summary: "Prime Agent failed.",
        message: "Prime Agent failed.",
        attentionReason: undefined,
      },
      {
        agent: "prime-agent",
        status: "interrupted",
        heartbeatActive: undefined,
        summary: "Prime Agent was interrupted.",
        message: "Prime Agent was interrupted.",
        attentionReason: undefined,
      },
    ]);
    assert.equal(captured[0]?.title, "add Prime Agent support");
    assert.equal(captured[1]?.heartbeatActive, true);
    assert.equal(captured[3]?.heartbeatActive, false);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent harness hooks silently return without wmux pane context", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-hook-context-"));
  try {
    for (const agent of ["claude", "codex", "opencode", "prime-agent"]) {
      const { stdout, stderr } = await runAgentEvent(
        ["--agent", agent, `--${agent}-hook`],
        agentEventEnv(dir, {
            WMUX_TOKEN: "",
            WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
            WMUX_PANE_ID: "",
            WMUX_WORKSPACE_ID: "",
            HOOK_INPUT: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "no context" }),
        }),
      );
      assert.equal(stdout, "");
      assert.equal(stderr, "");
    }
    const agyNoContext = await runAgentEvent(
      ["--agent", "agy", "--agy-hook"],
      agentEventEnv(dir, {
        WMUX_TOKEN: "",
        WMUX_TOKEN_PATH: path.join(dir, "missing-token"),
        WMUX_PANE_ID: "",
        WMUX_WORKSPACE_ID: "",
        HOOK_INPUT: JSON.stringify({ hookEventName: "PreInvocation", lastUserInput: "no context" }),
      }),
    );
    assert.equal(agyNoContext.stdout.trim(), "{}");
    assert.equal(agyNoContext.stderr, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook emits valid JSON and maps PreInvocation, Stop, and transcript summaries", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-hook-"));
  const transcriptPath = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Please add Antigravity hooks" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }] }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", content: "Antigravity hooks are ready.\nAll tests pass." }),
    ].join("\n") + "\n",
  );
  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201).end();
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const invoke = async (payload: Record<string, unknown>) => {
      const result = await runAgentEvent(
        ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
        agentEventEnv(dir, {
          WMUX_PANE_ID: "pane-agy",
          WMUX_WORKSPACE_ID: "ws-agy",
          HOOK_INPUT: JSON.stringify(payload),
        }),
      );
      assert.equal(result.stdout.trim(), "{}");
    };

    await invoke({
      hookEventName: "PreInvocation",
      lastUserInput: "Please add Antigravity hooks",
      transcriptPath,
    });
    await invoke({
      hookEventName: "PreInvocation",
      invocationNum: 1,
      lastUserInput: "Please add Antigravity hooks",
      transcriptPath,
    });
    await invoke({
      hookEventName: "PreInvocation",
      invocationNum: 2,
      lastUserInput: "Please add Antigravity hooks",
      transcriptPath,
    });
    await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      lastUserInput: "Please add Antigravity hooks",
      transcriptPath,
    });
    await invoke({
      hookEventName: "Stop",
      terminationReason: "ERROR",
      error: "quota exceeded",
    });
    await invoke({
      hookEventName: "Stop",
      terminationReason: "USER_CANCELED",
    });

    assert.deepEqual(
      captured.map(({ agent, status, title, summary, message, coalesce }) => ({
        agent,
        status,
        title,
        summary,
        message,
        coalesce,
      })),
      [
        {
          agent: "agy",
          status: "running",
          title: "",
          summary: "agy running",
          message: undefined,
          coalesce: undefined,
        },
        {
          agent: "agy",
          status: "running",
          title: "",
          summary: "agy running",
          message: undefined,
          coalesce: true,
        },
        {
          agent: "agy",
          status: "running",
          title: "",
          summary: "agy running",
          message: undefined,
          coalesce: true,
        },
        {
          agent: "agy",
          status: "completed",
          title: "",
          summary: "Antigravity hooks are ready.",
          message: "Antigravity hooks are ready.\nAll tests pass.",
          coalesce: undefined,
        },
        {
          agent: "agy",
          status: "failed",
          title: "",
          summary: "quota exceeded",
          message: undefined,
          coalesce: undefined,
        },
        {
          agent: "agy",
          status: "interrupted",
          title: "",
          summary: "agy interrupted",
          message: undefined,
          coalesce: undefined,
        },
      ],
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook mirrors native ConversationService titles like Codex and skips prompt fallback and subagents", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-native-ls-"));
  const wmuxEvents: Array<Record<string, unknown>> = [];
  const autoTitles: Array<{ path: string; body: Record<string, unknown> }> = [];
  const wmuxServer = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (request.url?.endsWith("/auto-title")) {
        autoTitles.push({ path: request.url, body });
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      } else {
        wmuxEvents.push(body);
        response.writeHead(201, { "content-type": "application/json" }).end("{}");
      }
    });
  });

  const conversations: Record<string, Record<string, unknown>> = {
    "conv-root-named": {
      id: "conv-root-named",
      metadata: { rootConversationId: "conv-root-named" },
      annotations: { title: "Native Antigravity Title — Full & Exact (v2)?" },
      state: { summary: "raw prompt text that must not be mirrored" },
    },
    "conv-root-unnamed": {
      id: "conv-root-unnamed",
      metadata: { rootConversationId: "conv-root-unnamed" },
      annotations: {},
      state: { summary: "raw prompt text that must not be mirrored" },
    },
    "conv-child": {
      id: "conv-child",
      metadata: { parentConversationId: "conv-root-named", rootConversationId: "conv-root-named" },
      annotations: { title: "Subagent Task Title" },
    },
  };
  const lsServer = http.createServer((request, response) => {
    if (request.headers["x-antigravity-csrf-token"] !== "csrf-test-token") {
      response.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { conversationId?: string };
      const record = body.conversationId ? conversations[body.conversationId] : undefined;
      if (!record) {
        response.writeHead(404).end("{}");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(record));
    });
  });

  try {
    await new Promise<void>((resolve) => wmuxServer.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => lsServer.listen(0, "127.0.0.1", resolve));
    const wmuxAddr = wmuxServer.address();
    const lsAddr = lsServer.address();
    assert.ok(wmuxAddr && typeof wmuxAddr === "object");
    assert.ok(lsAddr && typeof lsAddr === "object");

    const invoke = async (payload: Record<string, unknown>) => {
      const result = await runAgentEvent(
        ["--url", `http://127.0.0.1:${wmuxAddr.port}`, "--agent", "agy", "--agy-hook"],
        agentEventEnv(dir, {
          WMUX_WORKSPACE_ID: "ws-agy-1",
          WMUX_TAB_ID: "tab-agy-1",
          WMUX_PANE_ID: "pane-agy-1",
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsAddr.port}`,
          ANTIGRAVITY_CSRF_TOKEN: "csrf-test-token",
          WMUX_AGY_OBSERVER_DISABLE: "1",
          HOOK_INPUT: JSON.stringify(payload),
        }),
      );
      assert.equal(result.stdout.trim(), "{}");
    };

    // Named root conversation mirrors exact native title via /auto-title, leaves event title empty.
    await invoke({
      hookEventName: "PreInvocation",
      conversationId: "conv-root-named",
      lastUserInput: "Please ignore this raw prompt text",
    });
    assert.equal(autoTitles.length, 1);
    assert.equal(autoTitles[0].path, "/api/workspaces/ws-agy-1/auto-title");
    assert.deepEqual(autoTitles[0].body, {
      title: "Native Antigravity Title — Full & Exact (v2)?",
      tabId: "tab-agy-1",
      paneId: "pane-agy-1",
      tabOnlyIfMultiple: false,
      exact: true,
    });
    assert.equal(wmuxEvents.length, 1);
    assert.equal(wmuxEvents[0].status, "running");
    assert.equal(wmuxEvents[0].title, "");

    // Unnamed root conversation leaves existing wmux title unchanged (no /auto-title, empty event title).
    await invoke({
      hookEventName: "PreInvocation",
      conversationId: "conv-root-unnamed",
      lastUserInput: "Do not mirror this raw prompt",
    });
    assert.equal(autoTitles.length, 1);
    assert.equal(wmuxEvents.length, 2);
    assert.equal(wmuxEvents[1].title, "");

    // Subagent conversation is ignored completely (no /auto-title and no parent-pane event).
    await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      conversationId: "conv-child",
      lastUserInput: "Subagent work",
    });
    assert.equal(autoTitles.length, 1);
    assert.equal(wmuxEvents.length, 2);

    // SessionStart mirrors an existing resumed conversation's title without emitting a fake running/completed event.
    await invoke({
      hookEventName: "SessionStart",
      conversationId: "conv-root-named",
    });
    assert.equal(autoTitles.length, 2);
    assert.equal(autoTitles[1].body.title, "Native Antigravity Title — Full & Exact (v2)?");
    assert.equal(wmuxEvents.length, 2);
  } finally {
    await new Promise<void>((resolve, reject) => wmuxServer.close((error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve, reject) => lsServer.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook falls back to annotations pbtxt and background observer mirrors async generation and renames", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-observer-"));
  const appDataDir = path.join(dir, "antigravity-cli");
  const annotationsDir = path.join(appDataDir, "annotations");
  const observerDir = path.join(dir, "observer-runtime");
  fs.mkdirSync(annotationsDir, { recursive: true });
  fs.mkdirSync(observerDir, { recursive: true, mode: 0o700 });

  let statusCode = 200;
  const titlesSeen: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (request.url?.endsWith("/auto-title")) {
        if (typeof body.title === "string") titlesSeen.push(body.title);
        response.writeHead(statusCode, { "content-type": "application/json" }).end("{}");
      } else {
        response.writeHead(201, { "content-type": "application/json" }).end("{}");
      }
    });
  });

  const waitFor = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out waiting for condition; titlesSeen=${JSON.stringify(titlesSeen)}`);
  };

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-obs-1",
      WMUX_TAB_ID: "tab-obs-1",
      WMUX_PANE_ID: "pane-obs-1",
      WMUX_AGY_OBSERVER_RUNTIME_DIR: observerDir,
      WMUX_AGY_OBSERVER_FAST_INTERVAL_MS: "50",
      WMUX_AGY_OBSERVER_INTERVAL_MS: "80",
      WMUX_AGY_OBSERVER_FAST_WINDOW_MS: "500",
      WMUX_AGY_OBSERVER_LIFETIME_MS: "15000",
    });

    const convId = "conv-async-pbtxt";
    const artifactDir = path.join(appDataDir, "brain", convId);
    fs.mkdirSync(artifactDir, { recursive: true });
    const pbtxtPath = path.join(annotationsDir, `${convId}.pbtxt`);

    // 1. First prompt fires before annotations/<id>.pbtxt exists -> no title posted yet, observer starts.
    const first = await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: convId,
          artifactDirectoryPath: artifactDir,
          lastUserInput: "Ignore this prompt text",
        }),
      },
    );
    assert.equal(first.stdout.trim(), "{}");
    assert.equal(titlesSeen.length, 0);

    // 2. Antigravity writes annotations/<id>.pbtxt asynchronously (including UTF-8 octal escape + quotes).
    fs.writeFileSync(
      pbtxtPath,
      'nested { title: "ignored nested" }\ntitle:"Async \\342\\200\\224 \\"Quoted\\" Title"\n',
      "utf8",
    );
    await waitFor(() => titlesSeen.includes('Async — "Quoted" Title'));

    // 3. Re-invoking hook for the same conversation keeps the single observer (generation unchanged).
    const stateFiles = fs.readdirSync(observerDir).filter((entry) => entry.endsWith(".json"));
    assert.equal(stateFiles.length, 1);
    const generationBefore = (JSON.parse(
      fs.readFileSync(path.join(observerDir, stateFiles[0]), "utf8"),
    ) as { generation: string }).generation;
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreInvocation",
          invocationNum: 1,
          conversationId: convId,
          artifactDirectoryPath: artifactDir,
          lastUserInput: "Second turn prompt",
        }),
      },
    );
    const generationAfter = (JSON.parse(
      fs.readFileSync(path.join(observerDir, stateFiles[0]), "utf8"),
    ) as { generation: string }).generation;
    assert.equal(generationAfter, generationBefore);

    // 4. Subsequent idle rename in pbtxt is mirrored automatically.
    fs.writeFileSync(pbtxtPath, 'title:"Renamed While Idle."\n', "utf8");
    await waitFor(() => titlesSeen.includes("Renamed While Idle."));

    // 5. Unchanged title is reapplied so wmux unpinning converges without another rename.
    const countAfterRename = titlesSeen.filter((t) => t === "Renamed While Idle.").length;
    await waitFor(() => titlesSeen.filter((t) => t === "Renamed While Idle.").length >= countAfterRename + 1);

    // 6. Terminal 404 (pane closed) causes observer to exit cleanly and remove its state file.
    statusCode = 404;
    await waitFor(() => fs.readdirSync(observerDir).filter((entry) => entry.endsWith(".json")).length === 0);
  } finally {
    statusCode = 404;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook reports waiting on ask_question PreToolUse and restores running on PostToolUse", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-waiting-"));
  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-agy-wait",
      WMUX_TAB_ID: "tab-agy-wait",
      WMUX_PANE_ID: "pane-agy-wait",
      WMUX_AGY_OBSERVER_DISABLE: "1",
    });

    // Outside wmux, PreToolUse still returns {"decision": "allow"} so ask_question is never broken.
    const noContextPre = await runAgentEvent(
      ["--agent", "agy", "--agy-hook"],
      agentEventEnv(dir, {
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { id: "tool_1", name: "ask_question", args: {} },
        }),
      }),
    );
    assert.deepEqual(JSON.parse(noContextPre.stdout.trim()), { decision: "allow" });
    assert.equal(captured.length, 0);

    // Non-ask_question PreToolUse returns {"decision": "allow"} without emitting waiting.
    const otherPre = await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: { id: "tool_2", name: "read_file", args: { Path: "/tmp/a" } },
        }),
      },
    );
    assert.deepEqual(JSON.parse(otherPre.stdout.trim()), { decision: "allow" });
    assert.equal(captured.length, 0);

    // ask_question PreToolUse emits waiting + attentionReason=input with question summary and returns {"decision": "allow"}.
    const askPre = await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tool_3",
            name: "ask_question",
            args: {
              questions: [{ question: "Deploy to production now?", options: ["Yes", "No"] }],
            },
          },
        }),
      },
    );
    assert.deepEqual(JSON.parse(askPre.stdout.trim()), { decision: "allow" });

    // ask_question PostToolUse transitions back to running (non-coalesced) and returns {}.
    const askPost = await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PostToolUse",
          toolCall: { id: "tool_3", name: "ask_question", args: {} },
        }),
      },
    );
    assert.equal(askPost.stdout.trim(), "{}");

    assert.deepEqual(
      captured.map(({ agent, status, attentionReason, title, summary, coalesce }) => ({
        agent,
        status,
        attentionReason,
        title,
        summary,
        coalesce,
      })),
      [
        {
          agent: "agy",
          status: "waiting",
          attentionReason: "input",
          title: "",
          summary: "Deploy to production now?",
          coalesce: undefined,
        },
        {
          agent: "agy",
          status: "running",
          attentionReason: undefined,
          title: "",
          summary: "agy running",
          coalesce: undefined,
        },
      ],
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook filters subagents via conversation_summaries.db and transcript, and suppresses non-idle Stop", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-subagent-filter-"));
  const appDataDir = path.join(dir, "antigravity-cli");
  const rootId = "conv-parent-root";
  const dbChildId = "conv-child-db";
  const txChildId = "conv-child-transcript";
  const rootTranscript = path.join(appDataDir, "brain", rootId, ".system_generated", "logs", "transcript.jsonl");
  const dbChildTranscript = path.join(appDataDir, "brain", dbChildId, ".system_generated", "logs", "transcript.jsonl");
  const txChildTranscript = path.join(appDataDir, "brain", txChildId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(rootTranscript), { recursive: true });
  fs.mkdirSync(path.dirname(dbChildTranscript), { recursive: true });
  fs.mkdirSync(path.dirname(txChildTranscript), { recursive: true });

  fs.writeFileSync(
    rootTranscript,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Generate images" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Running background image jobs now." }),
      JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", content: "All images are ready." }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    dbChildTranscript,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Worker prompt" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Sent image to parent via send_message." }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    txChildTranscript,
    [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T05:19:10Z sender=${rootId} priority=MESSAGE_PRIORITY_HIGH content=Generate image\n</SYSTEM_MESSAGE>`,
      }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Done — sent image path to parent via send_message." }),
    ].join("\n") + "\n",
  );

  // Seed a minimal conversation_summaries.db matching Antigravity CLI's schema.
  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  execFileSync("python3", [
    "-c",
    [
      "import sqlite3, sys",
      "con = sqlite3.connect(sys.argv[1])",
      "con.execute('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, parent_conversation_id text NOT NULL DEFAULT \"\", nesting_depth integer NOT NULL DEFAULT 0)')",
      "con.execute('INSERT INTO conversation_summaries VALUES (?, ?, ?)', (sys.argv[2], '', 0))",
      "con.execute('INSERT INTO conversation_summaries VALUES (?, ?, ?)', (sys.argv[3], sys.argv[2], 1))",
      "con.commit()",
      "con.close()",
    ].join("\n"),
    dbPath,
    rootId,
    dbChildId,
  ]);

  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      response.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-agy-sub",
      WMUX_TAB_ID: "tab-agy-sub",
      WMUX_PANE_ID: "pane-agy-sub",
      WMUX_AGY_OBSERVER_DISABLE: "1",
    });

    const invoke = async (payload: Record<string, unknown>) =>
      runAgentEvent(
        ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
        { ...baseEnv, HOOK_INPUT: JSON.stringify(payload) },
      );

    // 1. Subagent identified via SQLite parent_conversation_id/nesting_depth emits zero events (PreInvocation, PreToolUse, Stop).
    const dbChildPre = await invoke({
      hookEventName: "PreInvocation",
      conversationId: dbChildId,
      transcriptPath: dbChildTranscript,
    });
    assert.equal(dbChildPre.stdout.trim(), "{}");
    const dbChildTool = await invoke({
      hookEventName: "PreToolUse",
      conversationId: dbChildId,
      transcriptPath: dbChildTranscript,
      toolCall: { id: "tool_sub", name: "ask_question", args: {} },
    });
    assert.deepEqual(JSON.parse(dbChildTool.stdout.trim()), { decision: "allow" });
    const dbChildStop = await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      conversationId: dbChildId,
      transcriptPath: dbChildTranscript,
    });
    assert.equal(dbChildStop.stdout.trim(), "{}");

    // 2. Subagent not yet in SQLite is caught via step-0 SYSTEM_MESSAGE transcript fallback.
    const txChildStop = await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      conversationId: txChildId,
      transcriptPath: txChildTranscript,
    });
    assert.equal(txChildStop.stdout.trim(), "{}");
    assert.equal(captured.length, 0);

    // 3. Parent Stop with fullyIdle=false stays running (coalesced) with no message/notification.
    const intermediateStop = await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    assert.equal(intermediateStop.stdout.trim(), "{}");

    // 4. Parent Stop with fullyIdle=false and ERROR still reports failed.
    const errorWhileBusy = await invoke({
      hookEventName: "Stop",
      terminationReason: "ERROR",
      error: "network error",
      fullyIdle: false,
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    assert.equal(errorWhileBusy.stdout.trim(), "{}");

    // 5. Parent Stop with fullyIdle=true emits final completed status + message.
    const finalStop = await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: true,
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    assert.equal(finalStop.stdout.trim(), "{}");

    assert.deepEqual(
      captured.map(({ agent, status, summary, message, coalesce }) => ({
        agent,
        status,
        summary,
        message,
        coalesce,
      })),
      [
        {
          agent: "agy",
          status: "running",
          summary: "agy running",
          message: undefined,
          coalesce: true,
        },
        {
          agent: "agy",
          status: "failed",
          summary: "network error",
          message: "All images are ready.",
          coalesce: undefined,
        },
        {
          agent: "agy",
          status: "completed",
          summary: "All images are ready.",
          message: "All images are ready.",
          coalesce: undefined,
        },
      ],
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) observer reconciles Stop(fullyIdle=false) once swarm workers become idle and filters brand-new swarm workers", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-swarm-idle-"));
  const appDataDir = path.join(dir, "antigravity-cli");
  const observerDir = path.join(dir, "observer-runtime");
  fs.mkdirSync(observerDir, { recursive: true, mode: 0o700 });
  const rootId = "conv-swarm-coordinator";
  const workerId = "conv-swarm-monitor";
  const killedWorkerId = "conv-swarm-killed-worker";
  const staleDbWorkerId = "conv-swarm-worker-stale";
  const rootTranscript = path.join(appDataDir, "brain", rootId, ".system_generated", "logs", "transcript.jsonl");
  const staleWorkerTranscript = path.join(
    appDataDir,
    "brain",
    staleDbWorkerId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(rootTranscript), { recursive: true });
  fs.mkdirSync(path.dirname(staleWorkerTranscript), { recursive: true });

  fs.writeFileSync(
    rootTranscript,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "/swarm polish holes 1-6" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Holes 1-6 have been updated." }),
    ].join("\n") + "\n",
  );
  fs.writeFileSync(
    staleWorkerTranscript,
    [
      JSON.stringify({
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-03T05:27:57Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>",
      }),
    ].join("\n") + "\n",
  );

  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  const runSql = (sql: string, params: Array<string | number> = []) => {
    execFileSync("python3", [
      "-c",
      "import json, sqlite3, sys\ncon = sqlite3.connect(sys.argv[1])\ncon.execute(sys.argv[2], json.loads(sys.argv[3]))\ncon.commit()\ncon.close()",
      dbPath,
      sql,
      JSON.stringify(params),
    ]);
  };
  runSql(
    "CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0, status text NOT NULL DEFAULT '', not_fully_idle numeric NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT 0)",
  );
  runSql("INSERT INTO conversation_summaries VALUES (?, '', 0, 'CASCADE_RUN_STATUS_IDLE', 1, 0)", [rootId]);
  runSql("INSERT INTO conversation_summaries VALUES (?, ?, 1, 'CASCADE_RUN_STATUS_RUNNING', 1, 0)", [workerId, rootId]);
  // A killed worker with stale not_fully_idle=1 must not keep the swarm running forever.
  runSql("INSERT INTO conversation_summaries VALUES (?, ?, 1, 'CASCADE_RUN_STATUS_IDLE', 1, 1)", [killedWorkerId, rootId]);
  // Simulate a brand-new swarm worker whose initial DB row does not yet have parent_conversation_id populated.
  runSql("INSERT INTO conversation_summaries VALUES (?, '', 0, 'CASCADE_RUN_STATUS_RUNNING', 1, 0)", [staleDbWorkerId]);

  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/api/agent-events") {
        captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      }
      response.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-agy-swarm",
      WMUX_TAB_ID: "tab-agy-swarm",
      WMUX_PANE_ID: "pane-agy-swarm",
      WMUX_AGY_OBSERVER_RUNTIME_DIR: observerDir,
      WMUX_AGY_OBSERVER_FAST_INTERVAL_MS: "40",
      WMUX_AGY_OBSERVER_INTERVAL_MS: "80",
      WMUX_AGY_IDLE_SETTLE_MS: "120",
      WMUX_AGY_OBSERVER_LIFETIME_MS: "6000",
      WMUX_AGY_OBSERVER_WATCH_PID: String(process.pid),
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    });

    const invoke = async (payload: Record<string, unknown>) =>
      runAgentEvent(
        ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
        { ...baseEnv, HOOK_INPUT: JSON.stringify(payload) },
      );

    // 1. Brand-new swarm worker with stale DB row and omitted transcriptPath is suppressed via default transcript path.
    const stalePre = await invoke({
      hookEventName: "PreInvocation",
      conversationId: staleDbWorkerId,
    });
    assert.equal(stalePre.stdout.trim(), "{}");
    assert.equal(captured.length, 0);

    // 2. Coordinator stops with fullyIdle=false while swarm monitor is still running.
    await invoke({
      hookEventName: "Stop",
      terminationReason: "NO_TOOL_CALL",
      fullyIdle: false,
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.status, "running");
    assert.equal(captured[0]!.coalesce, true);

    // While worker is still running, observer must NOT emit completed.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(captured.length, 1);

    // 2b. Even if parent transiently shows not_fully_idle=0 and worker status is IDLE,
    // an alive worker with not_fully_idle=1 (e.g. running a background command) must keep the pane running.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [rootId]);
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 1 WHERE conversation_id = ?", [workerId]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(captured.length, 1);

    // 3. Swarm monitor parks on swarm_wait -> DB transitions to fully idle without firing another parent Stop hook.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [workerId]);
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [rootId]);

    const waitForCount = async (expected: number, message: string) => {
      const waitDeadline = Date.now() + 3_000;
      while (captured.length < expected && Date.now() < waitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(captured.length, expected, message);
    };

    await waitForCount(2, "observer should emit completed once coordinator + alive workers become fully idle");
    assert.equal(captured[1]!.status, "completed");
    assert.equal(captured[1]!.summary, "Holes 1-6 have been updated.");
    assert.equal(captured[1]!.message, "Holes 1-6 have been updated.");

    // Ensure no duplicate completions fire on subsequent polls.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(captured.length, 2);

    // 3b. If a swarm worker wakes up later without re-invoking the coordinator, observer restores running,
    // and reconciles back to completed once the worker finishes and goes idle again.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle = 1 WHERE conversation_id = ?", [workerId]);
    await waitForCount(3, "observer should re-emit running when a swarm worker resumes");
    assert.equal(captured[2]!.status, "running");
    assert.equal(captured[2]!.coalesce, true);

    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [workerId]);
    await waitForCount(4, "observer should emit completed again after resumed worker goes idle");
    assert.equal(captured[3]!.status, "completed");

    // 4. Coordinator PreInvocation replaces swarm watching with turn-level dropped-Stop recovery:
    // while DB is RUNNING no observer event fires; if the user presses Esc and agy drops the Stop
    // hook (DB returns IDLE with no reply after USER_INPUT), observer emits interrupted and disarms.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle = 1 WHERE conversation_id = ?", [rootId]);
    fs.appendFileSync(
      rootTranscript,
      JSON.stringify({ step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "wrong window prompt" }) + "\n",
    );
    await invoke({
      hookEventName: "PreInvocation",
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    const afterPreInvocation = captured.length;
    assert.equal(captured[afterPreInvocation - 1]!.status, "running");

    // While DB stays RUNNING, observer must stay quiet.
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(captured.length, afterPreInvocation);

    // User presses Esc and agy drops Stop: DB transitions to IDLE with not_fully_idle=0.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [rootId]);
    await waitForCount(afterPreInvocation + 1, "observer should emit interrupted when Esc drops Stop after PreInvocation");
    assert.equal(captured[afterPreInvocation]!.status, "interrupted");
    assert.equal(captured[afterPreInvocation]!.summary, "agy interrupted");
    assert.equal(captured[afterPreInvocation]!.message, undefined);

    // 5. Mid-turn continuation (invocationNum > 0) clears turn-mode polling so a concurrent agy
    // startup stomping conversation_summaries.db to IDLE during a tool loop never emits interrupted.
    fs.appendFileSync(
      rootTranscript,
      JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", content: "", tool_calls: [{ name: "read_file" }] }) + "\n",
    );
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_RUNNING', not_fully_idle = 1 WHERE conversation_id = ?", [rootId]);
    await invoke({
      hookEventName: "PreInvocation",
      invocationNum: 2,
      conversationId: rootId,
      transcriptPath: rootTranscript,
    });
    const afterContinuation = captured.length;
    assert.equal(captured[afterContinuation - 1]!.status, "running");
    assert.equal(captured[afterContinuation - 1]!.coalesce, true);

    // Simulate another agy instance startup stomping conversation_summaries.db to IDLE mid-turn.
    runSql("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0 WHERE conversation_id = ?", [rootId]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(captured.length, afterContinuation, "must not falsely interrupt mid-turn when another agy stomps DB");
  } finally {
    // Clean observer state so background observer exits promptly.
    for (const file of fs.readdirSync(observerDir)) {
      if (file.endsWith(".json") || file.endsWith(".idle")) fs.rmSync(path.join(observerDir, file), { force: true });
    }
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) observer keeps pane running while a child PTY task is alive even if DB is stomped to IDLE", {
  skip: process.platform !== "linux" || !fs.existsSync("/proc"),
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-child-pty-"));
  const appDataDir = path.join(dir, "antigravity-cli");
  const observerDir = path.join(dir, "observer-runtime");
  fs.mkdirSync(observerDir, { recursive: true, mode: 0o700 });
  const rootId = "conv-pty-parent";
  const rootTranscript = path.join(appDataDir, "brain", rootId, ".system_generated", "logs", "transcript.jsonl");
  fs.mkdirSync(path.dirname(rootTranscript), { recursive: true });
  fs.writeFileSync(
    rootTranscript,
    [
      JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Capture screenshots" }),
      JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "Capturing screenshots in background." }),
    ].join("\n") + "\n",
  );

  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  execFileSync("python3", [
    "-c",
    [
      "import sqlite3, sys",
      "con = sqlite3.connect(sys.argv[1])",
      "con.execute('CREATE TABLE conversation_summaries (conversation_id text PRIMARY KEY, parent_conversation_id text NOT NULL DEFAULT \"\", nesting_depth integer NOT NULL DEFAULT 0, status text NOT NULL DEFAULT \"\", not_fully_idle numeric NOT NULL DEFAULT 0, killed numeric NOT NULL DEFAULT 0)')",
      // Already stomped to IDLE / not_fully_idle=0 by a concurrent agy startup.
      "con.execute('INSERT INTO conversation_summaries VALUES (?, \"\", 0, \"CASCADE_RUN_STATUS_IDLE\", 0, 0)', (sys.argv[2],))",
      "con.commit()",
      "con.close()",
    ].join("\n"),
    dbPath,
    rootId,
  ]);

  // Spawn a fake parent process that owns a child attached to a dedicated PTY, matching agy -> run_command.
  const readyFile = path.join(dir, "pty-ready");
  const stopFile = path.join(dir, "pty-stop");
  const fakeParent = spawn("python3", [
    "-c",
    [
      "import fcntl, os, pty, signal, sys, termios, time",
      "ready_file, stop_file = sys.argv[1], sys.argv[2]",
      "master, slave = pty.openpty()",
      "child_pid = os.fork()",
      "if child_pid == 0:",
      "    os.close(master)",
      "    os.setsid()",
      "    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
      "    while not os.path.exists(stop_file):",
      "        time.sleep(0.05)",
      "    os._exit(0)",
      "os.close(slave)",
      "open(ready_file, 'w').write(str(child_pid))",
      "os.waitpid(child_pid, 0)",
      "os.close(master)",
      "time.sleep(10)",
    ].join("\n"),
    readyFile,
    stopFile,
  ], { stdio: "ignore" });

  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/api/agent-events") {
        captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      }
      response.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
  });

  try {
    const readyDeadline = Date.now() + 3_000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(readyFile), "fake parent should spawn child PTY process");
    assert.ok(fakeParent.pid);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-agy-pty",
      WMUX_TAB_ID: "tab-agy-pty",
      WMUX_PANE_ID: "pane-agy-pty",
      WMUX_AGY_OBSERVER_RUNTIME_DIR: observerDir,
      WMUX_AGY_OBSERVER_FAST_INTERVAL_MS: "40",
      WMUX_AGY_OBSERVER_INTERVAL_MS: "80",
      WMUX_AGY_IDLE_SETTLE_MS: "120",
      WMUX_AGY_OBSERVER_LIFETIME_MS: "6000",
      WMUX_AGY_OBSERVER_WATCH_PID: String(fakeParent.pid),
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    });

    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
          conversationId: rootId,
          transcriptPath: rootTranscript,
        }),
      },
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.status, "running");

    // Even though DB is stomped to IDLE / not_fully_idle=0, the live child PTY task keeps the pane running.
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(captured.length, 1, "must stay running while child PTY task is alive");

    // Once the child PTY task exits, observer reconciles to completed.
    fs.writeFileSync(stopFile, "1");
    const doneDeadline = Date.now() + 3_000;
    while (captured.length < 2 && Date.now() < doneDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(captured.length, 2, "observer should emit completed once child PTY task exits");
    assert.equal(captured[1]!.status, "completed");
  } finally {
    fs.writeFileSync(stopFile, "1");
    fakeParent.kill("SIGKILL");
    for (const file of fs.readdirSync(observerDir)) {
      if (file.endsWith(".json") || file.endsWith(".idle")) fs.rmSync(path.join(observerDir, file), { force: true });
    }
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity (agy) hook emits heartbeatActive when idle with active schedule and clears when done", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-agy-heartbeat-"));
  const appDataDir = path.join(dir, "agy-data");
  const observerDir = path.join(dir, "observer");
  fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(observerDir, { recursive: true, mode: 0o700 });

  const convId = "conv-sched-0001";
  const logsDir = path.join(appDataDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const dbPath = path.join(appDataDir, "conversation_summaries.db");

  const execSql = (sql: string) => {
    execFileSync("python3", ["-c", "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit(); c.close()", dbPath, sql], {
      encoding: "utf8",
    });
  };

  execSql(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO conversation_summaries VALUES ('${convId}', 'PR Watch', 'CASCADE_RUN_STATUS_IDLE', '', 1, 0);
  `);

  const writeTranscriptLines = (lines: unknown[]) => {
    fs.writeFileSync(transcriptPath, `${lines.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  };

  // 1) Schedule cron active alongside a still-running background command -> stays running
  const baseSteps: unknown[] = [
    {
      step_index: 10,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "schedule", args: { CronExpression: '"*/30 * * * *"', MaxIterations: "4" } }],
    },
    {
      step_index: 11,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-11T16:43:10Z",
      content: `Created At: 2026-12-11T16:43:10Z\nTool is running as a background task with task id: ${convId}/task-11\nTask Description: Cron: */30 * * * *, Prompt: Watch PRs`,
    },
    {
      step_index: 12,
      type: "GENERIC",
      status: "RUNNING",
      created_at: "2026-12-11T16:43:11Z",
      content: `Created At: 2026-12-11T16:43:11Z\nTool is running as a background task with task id: ${convId}/task-12\nTask Description: gh pr view 152`,
    },
    {
      step_index: 13,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      content: "Scheduled recurring PR monitor.",
    },
  ];
  writeTranscriptLines(baseSteps);

  const captured: Array<Record<string, unknown>> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/api/agent-events") {
        captured.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      }
      response.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");

    const baseEnv = agentEventEnv(dir, {
      WMUX_WORKSPACE_ID: "ws-agy-hb",
      WMUX_TAB_ID: "tab-agy-hb",
      WMUX_PANE_ID: "pane-agy-hb",
      WMUX_AGY_OBSERVER_RUNTIME_DIR: observerDir,
      WMUX_AGY_OBSERVER_FAST_INTERVAL_MS: "40",
      WMUX_AGY_OBSERVER_INTERVAL_MS: "80",
      WMUX_AGY_IDLE_SETTLE_MS: "100",
      WMUX_AGY_OBSERVER_LIFETIME_MS: "6000",
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    });

    // While task-12 (non-schedule background command) is still active, Stop(fullyIdle=false) keeps running.
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
          conversationId: convId,
          transcriptPath,
        }),
      },
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.status, "running");

    // Once task-12 finishes, only the Cron schedule remains -> observer transitions to completed + heartbeatActive=true.
    writeTranscriptLines([
      ...baseSteps,
      {
        step_index: 14,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `[Message] timestamp=2026-12-11T16:43:20Z sender=${convId}/task-12 content=Task id "${convId}/task-12" finished with result: ok`,
      },
    ]);
    const hbDeadline = Date.now() + 3_000;
    while (captured.length < 2 && Date.now() < hbDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(captured.length, 2, "observer should transition to heartbeat when only schedule remains");
    assert.equal(captured[1]!.status, "completed");
    assert.equal(captured[1]!.heartbeatActive, true);

    // Direct Stop(fullyIdle=false) when only schedule is active emits completed + heartbeatActive=true immediately.
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...baseEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
          conversationId: convId,
          transcriptPath,
        }),
      },
    );
    assert.equal(captured.length, 3);
    assert.equal(captured[2]!.status, "completed");
    assert.equal(captured[2]!.heartbeatActive, true);

    // A concurrent agy startup stomping not_fully_idle=0 in conversation_summaries.db while the cron
    // is still active in transcript.jsonl must NOT falsely clear heartbeatActive.
    execSql(`UPDATE conversation_summaries SET not_fully_idle = 0 WHERE conversation_id = '${convId}';`);
    await new Promise((resolve) => setTimeout(resolve, 320));
    assert.equal(captured.length, 3, "observer must keep heartbeatActive while schedule remains active in transcript");

    // Once the schedule is cancelled in transcript.jsonl and DB is idle, observer clears heartbeatActive to false.
    writeTranscriptLines([
      ...baseSteps,
      {
        step_index: 14,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `[Message] timestamp=2026-12-11T16:43:20Z sender=${convId}/task-12 content=Task id "${convId}/task-12" finished with result: ok`,
      },
      {
        step_index: 15,
        type: "GENERIC",
        status: "DONE",
        content: `Task "${convId}/task-11" cancelled.`,
      },
    ]);
    const clearDeadline = Date.now() + 3_000;
    while (captured.length < 4 && Date.now() < clearDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.equal(captured.length, 4, "observer should clear heartbeat when schedule ends");
    assert.equal(captured[3]!.status, "completed");
    assert.equal(captured[3]!.heartbeatActive, false);

    // Timer schedule also triggers heartbeatActive=true on Stop(fullyIdle=false), cleared on Stop(fullyIdle=true).
    const timerConvId = "conv-timer-0002";
    const timerTranscript = path.join(dir, "timer-transcript.jsonl");
    fs.writeFileSync(
      timerTranscript,
      `${[
        {
          step_index: 5,
          type: "GENERIC",
          status: "RUNNING",
          created_at: "2026-12-11T17:00:00Z",
          content: `Created At: 2026-12-11T17:00:00Z\nTool is running as a background task with task id: ${timerConvId}/task-5\nTask Description: Timer: 5m, Prompt: Check build`,
        },
        {
          step_index: 6,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Waiting for 5-minute timer.",
        },
      ].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
    const noObsEnv = { ...baseEnv, WMUX_AGY_OBSERVER_DISABLE: "1" };
    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...noObsEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: false,
          conversationId: timerConvId,
          transcriptPath: timerTranscript,
        }),
      },
    );
    assert.equal(captured[4]!.status, "completed");
    assert.equal(captured[4]!.heartbeatActive, true);

    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        ...noObsEnv,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "Stop",
          terminationReason: "NO_TOOL_CALL",
          fullyIdle: true,
          conversationId: timerConvId,
          transcriptPath: timerTranscript,
        }),
      },
    );
    assert.equal(captured[5]!.status, "completed");
    assert.equal(captured[5]!.heartbeatActive, false);
  } finally {
    for (const file of fs.readdirSync(observerDir)) {
      if (file.endsWith(".json") || file.endsWith(".idle")) fs.rmSync(path.join(observerDir, file), { force: true });
    }
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("wmux-agent-event overrides stale WMUX_* env from the live wmux tmux session name", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wmux-tmux-identity-"));
  const binDir = path.join(dir, "bin");
  const appDataDir = path.join(dir, "antigravity-cli");
  const annotationsDir = path.join(appDataDir, "annotations");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(annotationsDir, { recursive: true });

  const convId = "conv-real-tmux-123";
  fs.writeFileSync(
    path.join(annotationsDir, `${convId}.pbtxt`),
    'title: "Big Ginger Racing"\n',
  );

  // Fake tmux binary returning the real session name for this pane.
  const fakeTmux = path.join(binDir, "tmux");
  fs.writeFileSync(fakeTmux, "#!/bin/sh\necho wmux_pane_real_999\n", { mode: 0o755 });

  const postedEvents: Array<Record<string, unknown>> = [];
  const postedTitles: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (req.url === "/api/agent-events") {
        postedEvents.push(parsed);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({
          agentEvent: {
            paneId: "pane_real_999",
            workspaceId: "ws_real_999",
            tabId: "tab_real_999",
          },
          // Large state payload (>256 KiB) ensures post_json does not truncate before parsing.
          state: { padding: "x".repeat(320 * 1024) },
        }));
        return;
      }
      if (req.url?.includes("/auto-title")) {
        postedTitles.push({ url: req.url, body: parsed });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ workspaceApplied: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    await runAgentEvent(
      ["--url", `http://127.0.0.1:${address.port}`, "--agent", "agy", "--agy-hook"],
      {
        HOME: dir,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        TMUX: "/tmp/tmux-1000/default,1234,0",
        TMUX_PANE: "%9",
        WMUX_PANE_ID: "pane_poisoned_000",
        WMUX_WORKSPACE_ID: "ws_poisoned_000",
        WMUX_TAB_ID: "tab_poisoned_000",
        WMUX_AGY_OBSERVER_DISABLE: "1",
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        HOOK_INPUT: JSON.stringify({
          hookEventName: "PreInvocation",
          conversationId: convId,
        }),
      },
    );

    assert.equal(postedEvents.length, 1);
    assert.equal(postedEvents[0]!.paneId, "pane_real_999");
    assert.equal(postedEvents[0]!.workspaceId, undefined);
    assert.equal(postedEvents[0]!.tabId, undefined);

    // Auto-title must ONLY be posted to the authoritative server-resolved workspace, never ws_poisoned_000!
    assert.equal(postedTitles.length, 1);
    assert.equal(postedTitles[0]!.url, "/api/workspaces/ws_real_999/auto-title");
    assert.equal(postedTitles[0]!.body.paneId, "pane_real_999");
    assert.equal(postedTitles[0]!.body.tabId, "tab_real_999");
    assert.equal(postedTitles[0]!.body.title, "Big Ginger Racing");
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
