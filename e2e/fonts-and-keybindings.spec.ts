import { awaitAppShell, routeTerminalFontFamily, expect, test } from "./fixtures";

const waitForSimulatedTerminalRoundTrip = async (
  page: import("@playwright/test").Page,
  milliseconds = 350,
): Promise<void> => {
  // These tests deliberately delay external PTY WebSocket frames, so the fixed wait is the condition under test.
  await page.waitForTimeout(milliseconds);
};

test("uses a configured shortcut while preserving defaults for omitted actions", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop keyboard coverage");

  await page.addInitScript(() => {
    const inputs: string[] = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (typeof data === "string") {
        try {
          const message = JSON.parse(data) as { type?: string; data?: string };
          if (message.type === "input" && typeof message.data === "string") inputs.push(message.data);
        } catch {
          // Ignore non-JSON websocket traffic.
        }
      }
      return originalSend.call(this, data);
    };
    (window as unknown as { __wmuxKeybindingInputs: string[] }).__wmuxKeybindingInputs = inputs;
  });
  await page.reload();
  await awaitAppShell(page);
  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
  await activePane.locator(".terminal-host textarea").evaluate((textarea: HTMLTextAreaElement) => textarea.focus());

  await page.keyboard.press("Control+Shift+P");
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __wmuxKeybindingInputs: string[] }).__wmuxKeybindingInputs.join(""),
  )).toContain("\x1bb");

  await page.keyboard.press("Control+K");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
});

test("registers and loads the bundled Meslo terminal font", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop Chromium font coverage");
  await routeTerminalFontFamily(page, '"MesloLGM Nerd Font"');
  await page.reload();
  await awaitAppShell(page);
  await expect(page.locator(".terminal-pane.active")).toHaveClass(/terminal-ready/, { timeout: 10_000 });

  const result = await page.evaluate(() => {
    const faces = [...document.fonts]
      .filter((face) => face.family === "MesloLGM Nerd Font")
      .map((face) => ({ style: face.style, weight: face.weight, status: face.status }));
    const terminalFontFamily = getComputedStyle(document.querySelector(".terminal-host") as HTMLElement).fontFamily;
    const predictionCanvas = document.querySelector(".terminal-input-prediction-canvas");
    return {
      faces,
      hasPredictionCanvas: predictionCanvas instanceof HTMLCanvasElement,
      terminalFontFamily,
    };
  });

  expect(result.faces).toEqual(expect.arrayContaining([
    { style: "normal", weight: "400", status: "loaded" },
    { style: "normal", weight: "700", status: "loaded" },
    { style: "italic", weight: "400", status: "loaded" },
    { style: "italic", weight: "700", status: "loaded" },
  ]));
  expect(result.faces).toHaveLength(4);
  expect(result.terminalFontFamily).toContain("MesloLGM Nerd Font");
  expect(result.hasPredictionCanvas).toBe(true);
});

test("does not block terminal startup on slow bundled fonts", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop Chromium font coverage");
  await page.route("**/fonts/meslo-v3.4.0/**", async (route) => {
    // This artificial asset delay verifies that terminal startup does not wait for an external font response.
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    await route.continue();
  });
  await routeTerminalFontFamily(page, '"MesloLGM Nerd Font"');

  await page.reload();
  await awaitAppShell(page);
  const startedAt = Date.now();
  await expect(page.locator(".terminal-pane.active")).toHaveClass(/terminal-ready/, { timeout: 3_500 });
  expect(Date.now() - startedAt).toBeLessThan(3_500);
});

test("pastes text after a full reload without forwarding Ctrl+V to the pane", async ({
  page,
  context,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop clipboard coverage");

  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });
  await page.addInitScript(() => {
    const inputs: string[] = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (typeof data === "string") {
        try {
          const message = JSON.parse(data) as { type?: string; data?: string };
          if (message.type === "input" && typeof message.data === "string") inputs.push(message.data);
        } catch {
          // Ignore non-JSON websocket traffic.
        }
      }
      return originalSend.call(this, data);
    };
    (window as unknown as { __wmuxPasteInputs: string[] }).__wmuxPasteInputs = inputs;
  });
  await page.reload();
  await awaitAppShell(page);

  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
  await activePane.locator(".terminal-host textarea").evaluate((textarea: HTMLTextAreaElement) => textarea.focus());
  await page.evaluate(() => {
    (window as unknown as { __wmuxPasteInputs: string[] }).__wmuxPasteInputs.length = 0;
  });

  const text = "wmux-paste-after-refresh";
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.keyboard.press("Control+V");

  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __wmuxPasteInputs: string[] }).__wmuxPasteInputs.join(""),
  )).toContain(text);
  const paneInputs = await page.evaluate(() =>
    (window as unknown as { __wmuxPasteInputs: string[] }).__wmuxPasteInputs,
  );
  expect(paneInputs).not.toContain("\x16");
});

test("copies tmux default-selection OSC 52 requests to the browser clipboard", async ({
  page,
  context,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop clipboard coverage");

  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });

  let bootstrapResponse = await request.get("/api/bootstrap");
  let bootstrap = await bootstrapResponse.json() as {
    activeWorkspaceId?: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    const created = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(created.ok()).toBeTruthy();
    await page.reload();
    await awaitAppShell(page);
    bootstrapResponse = await request.get("/api/bootstrap");
    bootstrap = await bootstrapResponse.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  expect(pane).toBeTruthy();

  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
  await activePane.locator(".terminal-host textarea").evaluate((textarea: HTMLTextAreaElement) => textarea.focus());
  await page.keyboard.press("Enter");

  const copiedText = "wmux Codex copy ✓";
  const encoded = Buffer.from(copiedText).toString("base64");
  await page.evaluate(() => navigator.clipboard.writeText("wmux-copy-sentinel"));
  await page.keyboard.type(`printf '\\033]52;;${encoded}\\a'`);
  await page.keyboard.press("Enter");

  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(copiedText);
  await expect(page.getByRole("button", { name: "Copy terminal request" })).toBeHidden();
});

test("delivers wmux-copy clipboard pushes immediately and falls back to clickable UI when blocked", async ({
  page,
  context,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop clipboard coverage");

  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });

  let bootstrapResponse = await request.get("/api/bootstrap");
  let bootstrap = await bootstrapResponse.json() as {
    activeWorkspaceId?: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    const created = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(created.ok()).toBeTruthy();
    await page.reload();
    await awaitAppShell(page);
    bootstrapResponse = await request.get("/api/bootstrap");
    bootstrap = await bootstrapResponse.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  expect(pane).toBeTruthy();

  await page.bringToFront();
  await page.locator(".terminal-pane.active").click();

  // 1. Permitted immediate clipboard handoff via POST /api/clipboard.
  const directText = "wmux-copy direct delivery ✓";
  await page.evaluate(() => navigator.clipboard.writeText("wmux-clipboard-sentinel"));
  const directResponse = await request.post("/api/clipboard", {
    data: { workspaceId: workspace.id, tabId: tab.id, paneId: pane.id, text: directText },
  });
  expect(directResponse.status()).toBe(201);
  const directPayload = await directResponse.json() as { deliveredClients: number };
  expect(directPayload.deliveredClients).toBeGreaterThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(directText);

  // 2. When browser blocks automatic clipboard write (e.g. Safari/Firefox/unfocused tab),
  //    wmux retains the buffer and surfaces both toast and topbar one-click copy fallbacks.
  const blockedText = "wmux-copy fallback delivery ✓";
  await page.evaluate(() => {
    const originalWrite = navigator.clipboard.writeText.bind(navigator.clipboard);
    const originalExecCommand = document.execCommand.bind(document);
    let blockNext = true;
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => {
        if (blockNext) {
          blockNext = false;
          throw new DOMException("Document is not focused.", "NotAllowedError");
        }
        return originalWrite(text);
      },
    });
    document.execCommand = (commandId: string, showUI?: boolean, value?: string) => {
      if (commandId === "copy" && !blockNext) {
        // Restore after blocking the immediate fallback attempt.
        document.execCommand = originalExecCommand;
        return false;
      }
      return originalExecCommand(commandId, showUI, value);
    };
  });

  const blockedResponse = await request.post("/api/clipboard", {
    data: { workspaceId: workspace.id, tabId: tab.id, paneId: pane.id, text: blockedText },
  });
  expect(blockedResponse.status()).toBe(201);

  const toastCopyButton = page.locator(".wmux-toasts").getByRole("button", { name: "Copy wmux clipboard buffer" });
  const topbarCopyButton = page.locator(".open-tui-topbar").getByRole("button", { name: /Click to copy wmux clipboard buffer/i });
  await expect(toastCopyButton).toBeVisible();
  await expect(topbarCopyButton).toBeVisible();
  // Clipboard still holds the earlier text until user clicks Copy.
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(directText);

  await toastCopyButton.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(blockedText);
  await expect(topbarCopyButton).toBeHidden();
});

test("tapping a terminal link on mobile opens synchronously and shows a native anchor fallback", async ({
  page,
  request,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "mobile-webkit" && testInfo.project.name !== "mobile-chromium",
    "mobile touch terminal link coverage",
  );

  let bootstrapResponse = await request.get("/api/bootstrap");
  let bootstrap = await bootstrapResponse.json() as {
    activeWorkspaceId?: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    const created = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(created.ok()).toBeTruthy();
    await page.reload();
    await awaitAppShell(page);
    bootstrapResponse = await request.get("/api/bootstrap");
    bootstrap = await bootstrapResponse.json();
  }

  const terminalModeButton = page.getByRole("tab", { name: "Terminal" });
  if (await terminalModeButton.isVisible()) {
    await terminalModeButton.click();
  }

  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });

  const targetUrl = "https://example.com/ios-firefox-link-test";
  await page.evaluate(() => {
    (window as unknown as { __wmuxOpenedLinks?: Array<{ url: string; target?: string; features?: string }> }).__wmuxOpenedLinks = [];
    window.open = ((url?: string | URL, target?: string, features?: string) => {
      (window as unknown as { __wmuxOpenedLinks: Array<{ url: string; target?: string; features?: string }> }).__wmuxOpenedLinks.push({
        url: String(url ?? ""),
        target,
        features,
      });
      return null;
    }) as typeof window.open;
  });

  // Print the URL cleanly at the top of the screen so its canvas coordinates are deterministic.
  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  expect(pane).toBeTruthy();

  const inputResponse = await request.post(`/api/panes/${encodeURIComponent(pane.id)}/input`, {
    data: { data: `printf '\\033[2J\\033[H${targetUrl}\\n\\n'\r` },
  });
  expect(inputResponse.ok()).toBeTruthy();

  const canvas = activePane.locator(".terminal-host canvas").first();
  const box = await canvas.boundingBox();
  expect(box).toBeTruthy();

  // 1. Tapping row 0 near the URL start shows the native anchor fallback banner.
  // Retry the tap until the cleared screen and URL have rendered instead of sleeping.
  const linkBanner = activePane.getByRole("region", { name: "Detected terminal link" });
  await expect(async () => {
    await page.touchscreen.tap(box!.x + 60, box!.y + 10);
    await expect(linkBanner).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 10_000 });
  const anchor = linkBanner.getByRole("link", { name: "Open link" });
  await expect(anchor).toHaveAttribute("href", targetUrl);
  await expect(anchor).toHaveAttribute("target", "_blank");
  await expect(anchor).toHaveAttribute("rel", /noopener/);

  // 2. Synchronous window.open was also triggered during the tap click.
  await expect.poll(() =>
    page.evaluate(() => (window as unknown as { __wmuxOpenedLinks?: Array<{ url: string }> }).__wmuxOpenedLinks ?? []),
  ).toContainEqual({
    url: targetUrl,
    target: "_blank",
    features: "noopener,noreferrer",
  });

  // 3. Dismissing closes the banner cleanly.
  await linkBanner.getByRole("button", { name: "Dismiss terminal link" }).click();
  await expect(linkBanner).toBeHidden();
});

test("predicts bounded shell and alternate-screen input locally", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop terminal prediction coverage");
  test.setTimeout(60_000);

  const simulatedOutputDelay = 250;
  const waitForAuthoritativeOutput = () => waitForSimulatedTerminalRoundTrip(page, simulatedOutputDelay + 300);
  const settleDeliveredOutput = () => page.evaluate(() =>
    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  let holdAuthoritativeOutput = false;
  const heldAuthoritativeOutput: Array<() => void> = [];
  const releaseAuthoritativeOutput = () => {
    holdAuthoritativeOutput = false;
    for (const send of heldAuthoritativeOutput.splice(0)) send();
  };
  let deliveredTerminalOutput = "";
  let sawAlternateScreen = false;
  await page.routeWebSocket(/\/ws\/panes\//, (browserSocket) => {
    const serverSocket = browserSocket.connectToServer();
    browserSocket.onMessage((message) => serverSocket.send(message));
    serverSocket.onMessage((message) => {
      let delay = 0;
      let output = "";
      try {
        const parsed = JSON.parse(String(message)) as { type?: string; data?: string };
        if (parsed.type === "output") {
          delay = simulatedOutputDelay;
          output = parsed.data ?? "";
        }
        if (parsed.data?.includes("\x1b[?1049h")) sawAlternateScreen = true;
      } catch {
        // Forward non-JSON frames without delay.
      }
      const deliver = () => {
        browserSocket.send(message);
        deliveredTerminalOutput += output;
      };
      if (delay > 0 && holdAuthoritativeOutput) {
        heldAuthoritativeOutput.push(deliver);
        return;
      }
      // The delayed external terminal frame is required to make prediction visible before authoritative echo.
      setTimeout(deliver, delay);
    });
  });

  const created = await request.post("/api/workspaces", { data: { machineId: "local" } });
  expect(created.ok()).toBeTruthy();
  const payload = await created.json() as {
    workspace: { id: string; activeTabId: string };
  };
  try {
    await page.goto(`/workspaces/${payload.workspace.id}/tabs/${payload.workspace.activeTabId}`);
    await awaitAppShell(page);
    const activePane = page.locator(".terminal-pane.active");
    await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
    const textarea = activePane.locator(".terminal-host textarea");
    const predictionCanvas = activePane.locator(".terminal-input-prediction-canvas");
    await textarea.evaluate((element: HTMLTextAreaElement) => element.focus());
    await expect.poll(() => deliveredTerminalOutput, { timeout: 10_000 }).toMatch(/(?:^|\r?\n)[$#] $/);
    await settleDeliveredOutput();
    await page.keyboard.type("a");
    await expect(predictionCanvas).toHaveAttribute("data-armed-screen", "normal", { timeout: 10_000 });

    holdAuthoritativeOutput = true;
    await page.keyboard.type("x");
    await expect(predictionCanvas).toHaveAttribute("data-active", "true");
    const predictedX = JSON.parse(
      (await predictionCanvas.getAttribute("data-prediction-cells")) ?? "[]",
    )[0] as { col: number; row: number };
    await page.keyboard.press("Backspace");
    await expect.poll(() => predictionCanvas.getAttribute("data-prediction-cursor"))
      .toBe(JSON.stringify({ col: predictedX.col, row: predictedX.row }));
    releaseAuthoritativeOutput();
    await expect(predictionCanvas).not.toHaveAttribute("data-active", "true", { timeout: 3_000 });

    await page.keyboard.press("Backspace");
    await waitForAuthoritativeOutput();
    const bashOutputOffset = deliveredTerminalOutput.length;
    await page.keyboard.type("PS1=$'\\e[30;46mP>' bash --noprofile --norc -i");
    await page.keyboard.press("Enter");
    await expect.poll(
      () => deliveredTerminalOutput.slice(bashOutputOffset),
      { timeout: 10_000 },
    ).toContain("\x1b[30;46mP>");
    await settleDeliveredOutput();
    await page.keyboard.type("a");
    await expect(predictionCanvas).toHaveAttribute("data-armed-screen", "normal", { timeout: 10_000 });
    holdAuthoritativeOutput = true;
    await page.keyboard.type("x");
    await expect(predictionCanvas).toHaveAttribute("data-active", "true");
    await page.keyboard.press("Control+C");
    releaseAuthoritativeOutput();
    await waitForAuthoritativeOutput();
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await waitForAuthoritativeOutput();
    const alternateOutputOffset = deliveredTerminalOutput.length;
    await page.keyboard.type("printf '\\033[?1049h\\033[2J\\033[HREADY\\r\\n'");
    await page.keyboard.press("Enter");
    await expect.poll(
      () => deliveredTerminalOutput.slice(alternateOutputOffset),
      { timeout: 10_000 },
    ).toContain("READY");
    await waitForAuthoritativeOutput();
    await settleDeliveredOutput();
    expect(sawAlternateScreen).toBe(true);
    await page.keyboard.type("a");
    await expect(predictionCanvas).toHaveAttribute("data-armed-screen", "alternate", { timeout: 10_000 });

    holdAuthoritativeOutput = true;
    await page.keyboard.type("z");
    await expect(predictionCanvas).toHaveAttribute("data-active", "true");
    const predictedZ = JSON.parse(
      (await predictionCanvas.getAttribute("data-prediction-cells")) ?? "[]",
    )[0] as { col: number; row: number };
    await page.keyboard.press("Backspace");
    await expect.poll(() => predictionCanvas.getAttribute("data-prediction-cursor"))
      .toBe(JSON.stringify({ col: predictedZ.col, row: predictedZ.row }));
    releaseAuthoritativeOutput();
    await waitForAuthoritativeOutput();
    await page.keyboard.press("Control+C");
    await waitForAuthoritativeOutput();
    await page.keyboard.type("printf '\\033[?1049l'");
    await page.keyboard.press("Enter");
    await waitForAuthoritativeOutput();

    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByPlaceholder("Search commands, workspaces, tabs, hosts").fill("Open diagnostics");
    await palette.getByPlaceholder("Search commands, workspaces, tabs, hosts").press("Enter");
    const diagnostics = page.getByRole("dialog", { name: "wmux diagnostics" });
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).toContainText("WMUX::SYSTEM_CONSOLE");
    await expect(diagnostics).toContainText("CLIENT::TERMINAL_LATENCY");
    await expect(diagnostics.getByRole("button", { name: /REFRESH/ })).toBeVisible();
    await expect(diagnostics.locator(".latency-row", { hasText: /SHELL::PREDICTED/i }).locator("span").nth(1)).not.toHaveText("0");
    await expect(diagnostics.locator(".latency-row", { hasText: /SHELL::CANVAS/i }).locator("span").nth(1)).not.toHaveText("0");
    await expect(diagnostics.locator(".latency-row", { hasText: /TUI::PREDICTED/i }).locator("span").nth(1)).not.toHaveText("0");
  } finally {
    releaseAuthoritativeOutput();
    const removed = await request.delete(`/api/workspaces/${payload.workspace.id}`);
    expect(removed.ok()).toBeTruthy();
  }
});

test("sends Shift+Enter as one Ctrl+J newline while preserving plain Enter", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop keyboard coverage");

  await page.addInitScript(() => {
    const inputs: string[] = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (typeof data === "string") {
        try {
          const message = JSON.parse(data) as { type?: string; data?: string; terminalResponse?: boolean };
          if (message.type === "input" && typeof message.data === "string" && message.terminalResponse !== true) {
            inputs.push(message.data);
          }
        } catch {
          // Ignore non-JSON websocket traffic.
        }
      }
      return originalSend.call(this, data);
    };
    (window as unknown as { __wmuxKeyboardInputs: string[] }).__wmuxKeyboardInputs = inputs;
  });

  const bootstrapResponse = await request.get("/api/bootstrap");
  const bootstrap = await bootstrapResponse.json() as { workspaces: unknown[] };
  if (bootstrap.workspaces.length === 0) {
    const createResponse = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(createResponse.ok()).toBeTruthy();
  }
  await page.reload();
  await awaitAppShell(page);

  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
  await activePane.locator(".terminal-host textarea").evaluate((textarea: HTMLTextAreaElement) => textarea.focus());
  await page.evaluate(() => {
    (window as unknown as { __wmuxKeyboardInputs: string[] }).__wmuxKeyboardInputs.length = 0;
  });

  await page.keyboard.press("Shift+Enter");
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __wmuxKeyboardInputs: string[] }).__wmuxKeyboardInputs,
  )).toEqual(["\n"]);

  await page.evaluate(() => {
    (window as unknown as { __wmuxKeyboardInputs: string[] }).__wmuxKeyboardInputs.length = 0;
  });
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __wmuxKeyboardInputs: string[] }).__wmuxKeyboardInputs,
  )).toEqual(["\r"]);
});

test("persists a color scheme and applies it to the shared chrome palette", async ({ page, request }, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop settings coverage");
  const before = await request.get("/api/bootstrap");
  expect(before.ok()).toBeTruthy();
  const originalSettings = (await before.json() as { settings: Record<string, unknown> }).settings;

  try {
    await page.goto("/");
    await awaitAppShell(page);
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("combobox").fill("Open settings");
    await page.keyboard.press("Enter");
    const settings = page.getByRole("dialog", { name: "Settings" });
    await expect(settings).toBeVisible();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => page.locator("html").evaluate((element) =>
      element.style.getPropertyValue("--black"),
    )).toBe("#0c0d0f");
    await expect.poll(() => page.locator("html").evaluate((element) => ({
      browserChrome: element.style.getPropertyValue("--wmux-browser-chrome"),
      terminalBackground: element.style.getPropertyValue("--terminal-background"),
      scheme: element.dataset.colorScheme,
    }))).toEqual({
      browserChrome: "#0c0d0f",
      terminalBackground: "#0c0d0f",
      scheme: "flock",
    });
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#0c0d0f");
    await page.keyboard.press("Control+S");

    await expect.poll(async () => {
      const response = await request.get("/api/bootstrap");
      return (await response.json() as { settings: { colorScheme: string } }).settings.colorScheme;
    }).toBe("flock");
    await page.reload();
    await awaitAppShell(page);
    await expect.poll(() => page.locator("html").evaluate((element) =>
      element.style.getPropertyValue("--black"),
    )).toBe("#0c0d0f");

    await page.routeWebSocket(/\/ws\/panes\//, (browserSocket) => {
      const serverSocket = browserSocket.connectToServer();
      browserSocket.onMessage((message) => serverSocket.send(message));
      // The delayed external terminal frame is required to make prediction visible before authoritative echo.
      serverSocket.onMessage((message) => setTimeout(() => browserSocket.send(message), 250));
    });
    await page.reload();
    await awaitAppShell(page);
    const activePane = page.locator(".terminal-pane.active");
    await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
    await activePane.locator(".terminal-host textarea").evaluate((element: HTMLTextAreaElement) => element.focus());
    await page.keyboard.type("a");
    await waitForSimulatedTerminalRoundTrip(page);
    await page.keyboard.type("x");
    await expect(activePane.locator(".terminal-input-prediction-canvas")).toHaveAttribute("data-active", "true");
  } finally {
    const restored = await request.post("/api/settings", { data: originalSettings });
    expect(restored.ok()).toBeTruthy();
  }
});

test("completes a Ctrl+Alt-drag rectangle on outside mouseup and clears it on keyboard input", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop mouse gesture coverage");

  let response = await request.get("/api/bootstrap");
  expect(response.ok()).toBeTruthy();
  let bootstrap = await response.json() as {
    activeWorkspaceId: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    response = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(response.ok()).toBeTruthy();
    await page.reload();
    await awaitAppShell(page);
    response = await request.get("/api/bootstrap");
    bootstrap = await response.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  const seed = await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "printf 'rect-one\\nrect-two\\nrect-three\\n'\r", cols: 100, rows: 30 },
  });
  expect(seed.ok()).toBeTruthy();

  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });
  const canvas = activePane.locator(".terminal-host canvas");
  await expect(canvas).toBeVisible();
  const canvasBox = await canvas.boundingBox();
  if (!canvasBox) throw new Error("terminal canvas has no bounding box");

  await page.keyboard.down("Control");
  await page.keyboard.down("Alt");
  await page.mouse.move(canvasBox.x + 12, canvasBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(canvasBox.x + 92, canvasBox.y + 52, { steps: 4 });
  await expect(activePane.locator(".terminal-rectangle-selection")).toBeVisible();
  await page.mouse.move(canvasBox.x + 92, Math.max(1, canvasBox.y - 8));
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await page.keyboard.up("Control");

  const overlay = activePane.locator(".terminal-rectangle-selection");
  await expect(overlay).toBeVisible();
  const overlayBox = await overlay.boundingBox();
  expect(overlayBox).toBeTruthy();
  expect(overlayBox!.y).toBeGreaterThanOrEqual(canvasBox.y - 1);
  expect(overlayBox!.y + overlayBox!.height).toBeLessThanOrEqual(canvasBox.y + canvasBox.height + 1);

  await page.keyboard.press("x");
  await expect(overlay).toHaveCount(0);
  await page.keyboard.press("Control+C");
});

test("does not forward a primary drag from the hidden terminal input as PTY mouse motion", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop mouse gesture coverage");

  await page.addInitScript(() => {
    const sent: string[] = [];
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function send(data) {
      if (typeof data === "string") sent.push(data);
      return originalSend.call(this, data);
    };
    (window as unknown as { __wmuxSentSocketMessages: string[] }).__wmuxSentSocketMessages = sent;
  });
  await page.reload();

  let response = await request.get("/api/bootstrap");
  let bootstrap = await response.json() as {
    activeWorkspaceId: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    response = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(response.ok()).toBeTruthy();
    await page.reload();
    response = await request.get("/api/bootstrap");
    bootstrap = await response.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });

  const enableMouse = await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "printf '\\033[?1000h\\033[?1002h\\033[?1006h'\r", cols: 100, rows: 30 },
  });
  expect(enableMouse.ok()).toBeTruthy();
  await waitForSimulatedTerminalRoundTrip(page, 200);
  await page.evaluate(() => {
    (window as unknown as { __wmuxSentSocketMessages: string[] }).__wmuxSentSocketMessages.length = 0;
  });

  await activePane.locator(".terminal-host textarea").evaluate((textarea) => {
    const rect = textarea.getBoundingClientRect();
    const down = new MouseEvent("mousedown", {
      bubbles: true,
      button: 0,
      clientX: rect.left + 1,
      clientY: rect.top + 1,
    });
    const move = new MouseEvent("mousemove", {
      bubbles: true,
      buttons: 1,
      clientX: rect.left + 24,
      clientY: rect.top + 12,
    });
    const up = new MouseEvent("mouseup", {
      bubbles: true,
      button: 0,
      clientX: rect.left + 24,
      clientY: rect.top + 12,
    });
    textarea.dispatchEvent(down);
    textarea.dispatchEvent(move);
    textarea.dispatchEvent(up);
  });

  const paneInputs = await page.evaluate(() =>
    (window as unknown as { __wmuxSentSocketMessages: string[] }).__wmuxSentSocketMessages
      .flatMap((message) => {
        try {
          const parsed = JSON.parse(message) as { type?: string; data?: string };
          return parsed.type === "input" && typeof parsed.data === "string" ? [parsed.data] : [];
        } catch {
          return [];
        }
      }),
  );
  expect(paneInputs.some((data) => data.includes("\x1b[<32;"))).toBe(false);
});

test("recovers terminal link hover after a missed mouseup or window blur", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop mouse hover coverage");

  let response = await request.get("/api/bootstrap");
  let bootstrap = await response.json() as {
    activeWorkspaceId: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    response = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(response.ok()).toBeTruthy();
    await page.reload();
    response = await request.get("/api/bootstrap");
    bootstrap = await response.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });

  const interruptLine = await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "\u0003", cols: 100, rows: 30 },
  });
  expect(interruptLine.ok()).toBeTruthy();
  await waitForSimulatedTerminalRoundTrip(page, 100);

  const printLink = await request.post(`/api/panes/${pane.id}/input`, {
    data: {
      data: "seq 1 80 >/dev/stdout; printf '\\033[?1000h\\033[?1002h\\033[?1006h\\033[2J\\033[Hhttps://example.test/hover-recovery\\r\\n'\r",
      cols: 100,
      rows: 30,
    },
  });
  expect(printLink.ok()).toBeTruthy();
  await waitForSimulatedTerminalRoundTrip(page, 250);

  const canvas = activePane.locator(".terminal-host canvas").first();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const linkX = box!.x + 48;
  const linkY = box!.y + 8;
  const emptyX = box!.x + 48;
  const emptyY = box!.y + Math.min(box!.height - 16, 160);

  // Baseline: hovering the URL activates pointer cursor.
  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");
  await page.mouse.move(emptyX, emptyY);
  await expect(canvas).toHaveCSS("cursor", "text");

  // Case 1: primary mousedown with missed mouseup (e.g. released outside browser window).
  await canvas.evaluate((element, point) => {
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: point.x,
        clientY: point.y,
      }),
    );
  }, { x: emptyX, y: emptyY });
  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");
  await page.mouse.move(emptyX, emptyY);
  await expect(canvas).toHaveCSS("cursor", "text");

  // Case 2: primary mousedown interrupted by window blur.
  await canvas.evaluate((element, point) => {
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: point.x,
        clientY: point.y,
      }),
    );
    window.dispatchEvent(new Event("blur"));
  }, { x: emptyX, y: emptyY });
  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");
  await page.mouse.move(emptyX, emptyY);
  await expect(canvas).toHaveCSS("cursor", "text");

  // Case 3: Alt+mousedown (rectangular selection / WM Alt+drag) with missed mouseup.
  await canvas.evaluate((element, point) => {
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        altKey: true,
        clientX: point.x,
        clientY: point.y,
      }),
    );
  }, { x: emptyX, y: emptyY });
  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");
  await page.mouse.move(emptyX, emptyY);
  await expect(canvas).toHaveCSS("cursor", "text");

  // Case 4: Scrollbar drag mousedown with missed mouseup.
  const scrollbarX = box!.x + box!.width - 8;
  const scrollbarY = box!.y + box!.height - 16;
  await canvas.evaluate((element, point) => {
    element.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        clientX: point.x,
        clientY: point.y,
      }),
    );
  }, { x: scrollbarX, y: scrollbarY });
  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");

  await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "\u0003\u0015printf '\\033[?1000l\\033[?1002l\\033[?1006l'\r", cols: 100, rows: 30 },
  });
});

test("keeps links interactive in alternate screen after partial-region scrolling", async ({
  page,
  request,
}, testInfo) => {
  test.skip(testInfo.project.name !== "chromium", "desktop mouse hover and ctrl-click coverage");

  let response = await request.get("/api/bootstrap");
  let bootstrap = await response.json() as {
    activeWorkspaceId: string;
    workspaces: Array<{
      id: string;
      activeTabId: string;
      tabs: Array<{ id: string; panes: Array<{ id: string }> }>;
    }>;
  };
  if (bootstrap.workspaces.length === 0) {
    response = await request.post("/api/workspaces", { data: { machineId: "local" } });
    expect(response.ok()).toBeTruthy();
    await page.reload();
    response = await request.get("/api/bootstrap");
    bootstrap = await response.json();
  }

  const workspace = bootstrap.workspaces.find(({ id }) => id === bootstrap.activeWorkspaceId)
    ?? bootstrap.workspaces[0];
  const tab = workspace.tabs.find(({ id }) => id === workspace.activeTabId) ?? workspace.tabs[0];
  const pane = tab.panes[0];
  const activePane = page.locator(".terminal-pane.active");
  await expect(activePane).toHaveClass(/terminal-ready/, { timeout: 10_000 });

  await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "\u0003", cols: 100, rows: 30 },
  });
  await waitForSimulatedTerminalRoundTrip(page, 100);

  // Enter alternate screen, scroll inside a partial scroll region (DECSTBM) so
  // ghostty-vt's raw SCROLLBACK_ROWS counter grows while alternate screen is
  // active, then render a fresh link on row 1 — without the alternate-screen
  // scrollback guard, hover and Ctrl+Click shift into an empty/out-of-bounds row.
  const drawAltRegion = await request.post(`/api/panes/${pane.id}/input`, {
    data: {
      data: "printf '\\033[?1049h\\033[1;10r\\033[10;1H\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n\\033[r\\033[Hhttps://example.test/alt-scroll-region\\r\\n'\r",
      cols: 100,
      rows: 30,
    },
  });
  expect(drawAltRegion.ok()).toBeTruthy();
  await waitForSimulatedTerminalRoundTrip(page, 300);

  const canvas = activePane.locator(".terminal-host canvas").first();
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  const linkX = box!.x + 48;
  const linkY = box!.y + 8;

  // Intercept window.open so Ctrl+Click can be asserted without opening an external page.
  await page.evaluate(() => {
    const win = window as unknown as { __wmuxOpenedLinks?: string[] };
    win.__wmuxOpenedLinks = [];
    window.open = ((url?: string | URL) => {
      win.__wmuxOpenedLinks?.push(String(url ?? ""));
      return null;
    }) as typeof window.open;
  });

  await page.mouse.move(linkX, linkY);
  await expect(canvas).toHaveCSS("cursor", "pointer");

  await page.keyboard.down("Control");
  await page.mouse.click(linkX, linkY);
  await page.keyboard.up("Control");

  const opened = await page.evaluate(
    () => (window as unknown as { __wmuxOpenedLinks?: string[] }).__wmuxOpenedLinks ?? [],
  );
  expect(opened).toContain("https://example.test/alt-scroll-region");

  await request.post(`/api/panes/${pane.id}/input`, {
    data: { data: "\u0003\u0015printf '\\033[?1049l'\r", cols: 100, rows: 30 },
  });
});
