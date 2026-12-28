import { awaitAppShell, expect, test, type E2eWorkspace } from "./fixtures";

test("sidebar hibernate and click-to-resume flows work for inactive and active workspaces", async ({
  page,
  createReadyWorkspace,
  request,
}, testInfo) => {
  test.skip(!["chromium", "firefox"].includes(testInfo.project.name), "Desktop sidebar hibernation flow");
  test.setTimeout(90_000);

  let workspaceA: E2eWorkspace | undefined;
  let workspaceB: E2eWorkspace | undefined;

  try {
    workspaceA = await createReadyWorkspace();
    workspaceB = await createReadyWorkspace();
    const tabA = workspaceA.tabs[0]!;
    const paneA = tabA.panes[0]!.id;
    const tabB = workspaceB.tabs[0]!;
    const paneB = tabB.panes[0]!.id;

    // Simulate server hibernation state deterministically in route responses while
    // exercising the real AppShell, OpenTuiSidebar, context menu, and auto-resume hooks.
    const hibernatedPanes = new Map<string, { conversationId: string; hibernatedAt: string }>();
    const resumeRequests: string[] = [];

    const withSimulatedHibernation = (payload: Record<string, unknown>): Record<string, unknown> => {
      const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : [];
      return {
        ...payload,
        workspaces: workspaces.map((ws) => {
          const workspace = ws as { tabs?: Array<{ panes?: Array<Record<string, unknown>> }> };
          return {
            ...workspace,
            tabs: (workspace.tabs ?? []).map((tab) => ({
              ...tab,
              panes: (tab.panes ?? []).map((pane) => {
                const id = String(pane.id ?? "");
                const sim = hibernatedPanes.get(id);
                if (sim) return { ...pane, hibernatedAgy: sim };
                const { hibernatedAgy: _ignored, ...rest } = pane;
                return rest;
              }),
            })),
          };
        }),
      };
    };

    await page.route("**/api/bootstrap", async (route) => {
      const response = await route.fetch();
      const body = await response.json() as Record<string, unknown>;
      await route.fulfill({
        response,
        json: withSimulatedHibernation(body),
      });
    });

    await page.route("**/api/panes/*/hibernate-agent", async (route) => {
      const url = new URL(route.request().url());
      const match = url.pathname.match(/\/api\/panes\/([^/]+)\/hibernate-agent$/);
      const paneId = match ? decodeURIComponent(match[1]) : "";
      const conversationId = `conv-${paneId}`;
      hibernatedPanes.set(paneId, {
        conversationId,
        hibernatedAt: new Date().toISOString(),
      });
      const bootstrapRes = await request.get("/api/bootstrap");
      const bootstrap = await bootstrapRes.json() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        json: {
          hibernated: true,
          conversationId,
          state: withSimulatedHibernation(bootstrap),
        },
      });
    });

    await page.route("**/api/panes/*/resume-agent", async (route) => {
      const url = new URL(route.request().url());
      const match = url.pathname.match(/\/api\/panes\/([^/]+)\/resume-agent$/);
      const paneId = match ? decodeURIComponent(match[1]) : "";
      resumeRequests.push(paneId);
      const existing = hibernatedPanes.get(paneId);
      hibernatedPanes.delete(paneId);
      const bootstrapRes = await request.get("/api/bootstrap");
      const bootstrap = await bootstrapRes.json() as Record<string, unknown>;
      await route.fulfill({
        status: 200,
        json: {
          resumed: true,
          conversationId: existing?.conversationId ?? `conv-${paneId}`,
          state: withSimulatedHibernation(bootstrap),
        },
      });
    });

    // Open Workspace A (Workspace B is inactive)
    await page.goto(`/workspaces/${workspaceA.id}/tabs/${tabA.id}`);
    await awaitAppShell(page);

    const rowA = page.locator(`a[role="treeitem"][href^="/workspaces/${workspaceA.id}/"]`);
    const rowB = page.locator(`a[role="treeitem"][href^="/workspaces/${workspaceB.id}/"]`);
    await expect(rowA).toBeVisible();
    await expect(rowB).toBeVisible();

    const clickRow = async (
      row: typeof rowA,
      button: "left" | "right" = "left",
    ): Promise<void> => {
      const box = await row.boundingBox();
      expect(box).not.toBeNull();
      await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2, { button });
    };

    // 1. Hibernate INACTIVE Workspace B via context menu
    await clickRow(rowB, "right");
    await page.getByRole("menuitem", { name: /Hibernate agy/i }).click();
    await expect(rowB).toHaveAttribute("data-agent-status", "hibernated");
    await expect(rowB).toHaveAttribute("data-agent-marker", "☾");
    expect(resumeRequests).toEqual([]);

    // Clicking sleeping Workspace B must auto-resume it immediately!
    await clickRow(rowB, "left");
    await expect.poll(() => resumeRequests.filter((id) => id === paneB).length).toBe(1);
    await expect(rowB).not.toHaveAttribute("data-agent-status", "hibernated");

    // 2. Hibernate ACTIVE Workspace B via context menu -> stays sleeping until clicked again
    await clickRow(rowB, "right");
    await page.getByRole("menuitem", { name: /Hibernate agy/i }).click();
    await expect(rowB).toHaveAttribute("data-agent-status", "hibernated");
    // Give React a moment to verify it does NOT immediately auto-resume the just-hibernated active pane
    await page.waitForTimeout(300);
    expect(resumeRequests.filter((id) => id === paneB).length).toBe(1);

    // The in-pane sleeping banner is visible and lets the user resume in one click!
    const banner = page.getByRole("region", { name: "Hibernated agy session" });
    await expect(banner).toBeVisible();
    await banner.getByRole("button", { name: "[RESUME AGY]" }).click();
    await expect.poll(() => resumeRequests.filter((id) => id === paneB).length).toBe(2);
    await expect(rowB).not.toHaveAttribute("data-agent-status", "hibernated");
    await expect(banner).toHaveCount(0);

    // Hibernate ACTIVE Workspace B again -> clicking Workspace B in the sidebar also wakes it up!
    await clickRow(rowB, "right");
    await page.getByRole("menuitem", { name: /Hibernate agy/i }).click();
    await expect(rowB).toHaveAttribute("data-agent-status", "hibernated");
    await clickRow(rowB, "left");
    await expect.poll(() => resumeRequests.filter((id) => id === paneB).length).toBe(3);
    await expect(rowB).not.toHaveAttribute("data-agent-status", "hibernated");

    // 3. Hibernate INACTIVE Workspace A -> right-click -> Resume agy wakes it directly
    await clickRow(rowA, "right");
    await page.getByRole("menuitem", { name: /Hibernate agy/i }).click();
    await expect(rowA).toHaveAttribute("data-agent-status", "hibernated");
    await clickRow(rowA, "right");
    await page.getByRole("menuitem", { name: /Resume agy/i }).click();
    await expect.poll(() => resumeRequests.filter((id) => id === paneA).length).toBe(1);
    await expect(rowA).not.toHaveAttribute("data-agent-status", "hibernated");

    // 4. Stale-snapshot wake-from-sleep race: click Workspace A BEFORE the browser knows it was
    // hibernated hours ago, then simulate visibilitychange resync delivering the pre-click marker.
    await clickRow(rowA, "left");
    expect(resumeRequests.filter((id) => id === paneA).length).toBe(1);
    hibernatedPanes.set(paneA, {
      conversationId: `conv-${paneA}`,
      hibernatedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
    await expect.poll(() => resumeRequests.filter((id) => id === paneA).length).toBe(2);
    await expect(rowA).not.toHaveAttribute("data-agent-status", "hibernated");

    // 5. Safety invariant: a marker created AFTER the user clicked (e.g. sweeper or another
    // browser hibernating the active pane) must NOT auto-resume on resync.
    await clickRow(rowB, "left");
    hibernatedPanes.set(paneB, {
      conversationId: `conv-${paneB}`,
      hibernatedAt: new Date(Date.now() + 5_000).toISOString(),
    });
    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
    await expect(rowB).toHaveAttribute("data-agent-status", "hibernated");
    await expect(banner).toBeVisible();
    await page.waitForTimeout(300);
    expect(resumeRequests.filter((id) => id === paneB).length).toBe(3);

    // 6. Command palette navigation to sleeping Workspace B also triggers auto-resume!
    await clickRow(rowA, "left");
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    const search = palette.getByPlaceholder("Search commands, workspaces, tabs, hosts");
    await search.fill(`Open workspace: ${workspaceB.name}`);
    await search.press("Enter");
    await expect.poll(() => resumeRequests.filter((id) => id === paneB).length).toBe(4);
    await expect(rowB).not.toHaveAttribute("data-agent-status", "hibernated");
  } finally {
    if (workspaceB) await request.delete(`/api/workspaces/${workspaceB.id}`).catch(() => {});
    if (workspaceA) await request.delete(`/api/workspaces/${workspaceA.id}`).catch(() => {});
  }
});
