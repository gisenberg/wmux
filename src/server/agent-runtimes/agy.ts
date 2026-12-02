import type {
  AdapterEvent,
  AgentRuntimeAdapter,
} from "./adapter.js";
import {
  nestedText,
  parseJsonLines,
  tuiLaunch,
} from "./runtime-helpers.js";
import { classifyTuiMarkers } from "./tui-markers.js";

export const agyTuiAdapter: AgentRuntimeAdapter = {
  runtime: "agy",
  mode: "tui",
  buildLaunch: (request) =>
    tuiLaunch(
      request,
      "agy",
      request.model ? ["--model", request.model] : [],
    ),
  classifyOutput: classifyTuiMarkers,
};

export const agyHeadlessAdapter: AgentRuntimeAdapter = {
  runtime: "agy",
  mode: "headless",
  buildLaunch: (request) => {
    const mode = request.writeAccess
      ? (request.unattended ? "auto" : "accept-edits")
      : "plan";
    return {
      file: "agy",
      args: [
        "--input-format",
        "text",
        "--output-format",
        "stream-json",
        "--mode",
        mode,
        ...(request.writeAccess && request.unattended
          ? ["--dangerously-skip-permissions"]
          : []),
        ...(request.model ? ["--model", request.model] : []),
      ],
      cwd: request.directory,
      stdin: "prompt",
    };
  },
  classifyOutput: (chunk, state) =>
    parseJsonLines(chunk, state, (value): AdapterEvent[] => {
      const event = value.event;
      if (
        event === "result"
        && value.result
        && typeof value.result === "object"
        && !Array.isArray(value.result)
      ) {
        const result = value.result as Record<string, unknown>;
        const status = typeof result.status === "string" ? result.status : "";
        const error = nestedText(result.error);
        const response = nestedText(result.response);
        if (error || (status && status !== "SUCCESS")) {
          return [{
            type: "error",
            message: error || response || "Antigravity failed",
          }];
        }
        return response ? [{ type: "text", text: response }] : [];
      }
      if (event === "error") {
        return [{
          type: "error",
          message: nestedText(value) || "Antigravity failed",
        }];
      }
      return [];
    }),
};
