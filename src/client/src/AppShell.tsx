import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AlertTriangle, GripVertical, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { api, modalSettingsUpdate, UnauthorizedError, WorkspaceReorderConflictError } from "./api";
import { DiagnosticsModal } from "./DiagnosticsModal";
import { CodexTasksModal } from "./CodexTasksModal";
import { ActivityPanel, buildActivityItems } from "./ActivityPanel";
import { AgentFleet, type AgentFleetRow } from "./AgentFleet";
import { buildSessionRows, sessionActivities } from "./session-inventory";
import { HostInspector } from "./HostInspector";
import { directionalPane, type PaneDirection } from "./pane-navigation";
import { AgentInputRequestShelf } from "./AgentInputRequestShelf";
import { isAgentInputRequestVisible } from "./agent-input-reference";
import { CommandPalette, type PaletteCommand } from "./CommandPalette";
import { TitleRenameDialog } from "./TitleRenameDialog";
import { displayTitle } from "../../shared/title";
import { SettingsModal, cleanAlias, defaultSettings } from "./SettingsModal";
import { evaluateScopedCredentialWarnings } from "./scoped-credential-warnings";
import { MachineManagerModal } from "./MachineManagerModal";
import { ColorSchemeProvider } from "./color-scheme-context";
import { colorSchemeById, colorSchemeCssVariables } from "./color-schemes";

// The full pane surface (Ghostty + Kitty graphics) stays lazy; the lightweight
// boot screen owns the initial Ghostty startup while the API bootstrap runs.
const LayoutView = lazy(() => import("./LayoutView").then((m) => ({ default: m.LayoutView })));

const DEFAULT_PREVIEW_PANEL_WIDTH = 520;
const MIN_PREVIEW_PANEL_WIDTH = 280;
const PREVIEW_PANEL_WIDTH_STORAGE_KEY = "wmux.previewPanelWidth";

const loadPreviewPanelWidth = (): number => {
  try {
    const raw = window.localStorage.getItem(PREVIEW_PANEL_WIDTH_STORAGE_KEY);
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= MIN_PREVIEW_PANEL_WIDTH && parsed <= 1600) {
      return parsed;
    }
  } catch {
    // Ignore storage failures
  }
  return DEFAULT_PREVIEW_PANEL_WIDTH;
};

const automaticNameStatus = (source: "default" | "auto" | "user" | undefined): string =>
  source === "user"
    ? "a custom name pinned by you"
    : source === "auto"
      ? "an automatic native name"
      : "an automatic name awaiting a native title";
import { useAppState, useAppStore } from "./app-store";
import { RetroBootScreen } from "./RetroBootScreen";
import { EmptyWorkspaceView } from "./EmptyWorkspaceView";
import { MobileAgentSurface } from "./MobileAgentSurface";
import { MobileCloseDialog, type MobileCloseRequest } from "./MobileCloseDialog";
import { OpenTuiActivityPanel } from "./OpenTuiActivityPanel";
import { OpenTuiMobileChrome } from "./OpenTuiMobileChrome";
import type { OpenTuiActivityRow } from "./OpenTuiActivityPanel";
import { OpenTuiCommandPalette } from "./OpenTuiCommandPalette";
import { OpenTuiSidebar } from "./OpenTuiSidebar";
import { aggregateAgentActivityByWorkspace, agentLifecycleStatus, latestAgentActivityByPane } from "./workspace-agent-activity";
import type { OpenTuiSidebarMachine, OpenTuiSidebarWorkspace } from "./OpenTuiSidebar";
import { OpenTuiTopbar } from "./OpenTuiTopbar";
import { applyClientViewToState, loadActivePaneSelections, loadActiveTabSelections, markWorkspaceNotificationsReadInState, parseRouteTarget, workspaceTabPath } from "./route-state";
import { compactMiddlePath, normalizeUserPath } from "./path-display";
import { formatSessionReference } from "./session-reference";
import { ScreenStreamViewer } from "./ScreenStream";
import { PreviewSidePanel, type WorkspacePreviewEntry } from "./PreviewSidePanel";
import { quoteStagedImagePath } from "./clipboard-images";
import {
  isSidePanelWebLinkUrl,
  openTerminalLinkUrl,
  parseFileTerminalLinkUrl,
} from "./terminal-links";
import { Toasts, useToasts } from "./Toasts";
import { hidePendingWorkspaceCloses } from "./workspace-close";
import { WORKSPACE_CLOSE_GRACE_MS } from "../../shared/workspace-close";
import { useAppRouting } from "./useAppRouting";
import { useStoreLifecycle } from "./store/use-store-lifecycle";
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { isApplePlatform } from "./keybinding-platform";
import { defaultKeybindings, displayBindingForAction, type KeybindingAction } from "../../shared/keybindings";
import { usePaneActions } from "./usePaneActions";
import { maxSidebarWidth, useSidebar } from "./useSidebar";
import {
  ClipboardHandoffController,
  writeBrowserClipboard,
  type ClipboardHandoffState,
} from "./clipboard";
import { summarizeWorkspaceVersion } from "./workspace-version";
import { useMobileViewportState } from "./mobile-viewport";
import { loadMachineTargetId, persistMachineTargetId, resolveMachineTargetId } from "./machine-target";
import {
  workspacePresentationDescriptor,
  workspacePresentationMachineId,
  workspacePresentationTarget,
} from "./workspace-presentation";
import {
  contextMobileSurfaceMode,
  legacyMobileSurfaceModeStorageKey,
  loadLegacyMobileSurfaceMode,
  loadMobileSurfaceModes,
  pruneMobileSurfaceModes,
  sameMobileSurfaceModes,
  saveMobileSurfaceModes,
  type MobileSurfaceMode,
} from "./mobile-surface-mode";
import {
  deriveWorkspaceTree,
  expandWorkspaceAncestors,
  orderWorkspaceRowsForDisplay,
  pruneCollapsedWorkspaceIds,
  pruneFavoriteWorkspaceIds,
  rebaseCollapsedWorkspaceIds,
  rebaseFavoriteWorkspaceIds,
  sameWorkspaceIds,
  type WorkspaceActivityAggregate,
  type WorkspaceAgentStatus,
} from "./workspace-tree";
import { DEFAULT_TERMINAL_FONT_FAMILY } from "./types";
import {
  applyOptimisticCreations,
  createClientSplitIds,
  createClientTabIds,
  createClientWorkspaceIds,
  optimisticSplitCreation,
  optimisticTabCreation,
  optimisticWorkspaceCreation,
} from "./store/optimistic-creation";
import { useOptimisticCreations } from "./store/use-optimistic-creations";
import type {
  AgentActivity,
  BootstrapPayload,
  DoctorReport,
  DurableSessionAudit,
  LayoutNode,
  MachineStatus,
  SplitDirection,
  SurfaceTab,
  TerminalClipboard,
  TerminalMedia,
  TerminalNotification,
  TerminalRun,
  Workspace,
  WorkspaceReorderPosition,
  WmuxSettings,
} from "./types";

const maxMountedTabViews = 6;

const currentAgentInputDeepLink = (): { id: string; generation?: number } | null => {
  const query = new URLSearchParams(window.location.search);
  const id = query.get("agentInput");
  if (!id) return null;
  const rawGeneration = query.get("generation");
  const generation = rawGeneration && /^\d+$/.test(rawGeneration) ? Number(rawGeneration) : undefined;
  return { id, ...(generation && Number.isSafeInteger(generation) ? { generation } : {}) };
};

const removeCurrentAgentInputDeepLink = (): void => {
  const url = new URL(window.location.href);
  if (!url.searchParams.has("agentInput") && !url.searchParams.has("generation")) return;
  url.searchParams.delete("agentInput");
  url.searchParams.delete("generation");
  window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
};

interface MountedTabView {
  key: string;
  tabId: string;
  tab: SurfaceTab;
}

interface TerminalFocusRequest {
  key: string;
  token: number;
}

interface PendingAction {
  key: string;
  label: string;
}

interface PendingWorkspaceClose {
  request: ReturnType<typeof api.scheduleWorkspaceClose>;
  toastId: number;
  restoreTabId?: string;
}

export function AppShell() {
  const mobileViewport = useMobileViewportState();
  const store = useAppStore();
  const authoritativeState = useAppState();
  const [pendingWorkspaceIds, setPendingWorkspaceIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pendingWorkspaceCloses = useRef(new Map<string, PendingWorkspaceClose>());
  const state = useMemo(
    () => hidePendingWorkspaceCloses(authoritativeState, pendingWorkspaceIds),
    [authoritativeState, pendingWorkspaceIds],
  );
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("legacy")) return;
    url.searchParams.delete("legacy");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }, []);
  const [newMachineId, setNewMachineId] = useState(() => loadMachineTargetId(window.localStorage));
  const [credentialClockMs, setCredentialClockMs] = useState(() => Date.now());
  const [dismissedCredentialWarningSig, setDismissedCredentialWarningSig] = useState("");
  useEffect(() => {
    const timer = window.setInterval(() => setCredentialClockMs(Date.now()), 5 * 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const scopedCredentialWarning = useMemo(
    () => evaluateScopedCredentialWarnings(state?.scopedCredentials, credentialClockMs),
    [state?.scopedCredentials, credentialClockMs],
  );
  const showScopedCredentialBanner = Boolean(
    scopedCredentialWarning.level
    && scopedCredentialWarning.signature !== dismissedCredentialWarningSig,
  );
  const [bootComplete, setBootComplete] = useState(false);
  const { toasts, pushToast, dismissToast } = useToasts();
  const [clipboardState, setClipboardState] = useState<ClipboardHandoffState>({ item: null, status: "idle" });
  const clipboardControllerRef = useRef<ClipboardHandoffController | null>(null);
  const clipboardToastIdRef = useRef<number | null>(null);
  const dismissClipboardToast = useCallback(() => {
    if (clipboardToastIdRef.current !== null) {
      dismissToast(clipboardToastIdRef.current);
      clipboardToastIdRef.current = null;
    }
  }, [dismissToast]);
  const copyWmuxClipboard = useCallback(() => {
    void clipboardControllerRef.current?.copyCurrent();
  }, []);
  useEffect(() => {
    const controller = new ClipboardHandoffController({
      onChange: setClipboardState,
      onCopied: (item) => {
        dismissClipboardToast();
        clipboardToastIdRef.current = pushToast(
          `Copied to clipboard (${formatBytes(utf8ByteLength(item.text))})`,
          "info",
          { status: "CLIPBOARD", durationMs: 3500 },
        );
      },
      onBlocked: (item) => {
        dismissClipboardToast();
        clipboardToastIdRef.current = pushToast(
          `Clipboard blocked by browser (${formatBytes(utf8ByteLength(item.text))})`,
          "info",
          {
            status: "CLIPBOARD",
            durationMs: 0,
            dismissible: true,
            action: {
              label: "Copy",
              accessibleLabel: "Copy wmux clipboard buffer",
              run: () => {
                void controller.copyCurrent();
              },
            },
          },
        );
      },
      onCopyError: (_item, error) => {
        dismissClipboardToast();
        clipboardToastIdRef.current = pushToast(
          `Clipboard copy failed: ${describeActionError(error)}`,
          "error",
          { status: "CLIPBOARD" },
        );
      },
      onExpired: () => {
        dismissClipboardToast();
      },
    });
    clipboardControllerRef.current = controller;
    return () => {
      controller.dispose();
      if (clipboardControllerRef.current === controller) clipboardControllerRef.current = null;
    };
  }, [dismissClipboardToast, pushToast]);
  const handleIncomingClipboard = useCallback((clipboard: TerminalClipboard) => {
    clipboardControllerRef.current?.receive(clipboard);
  }, []);
  useEffect(() => {
    if (!authoritativeState) return;
    const authoritativeWorkspaceIds = new Set(
      authoritativeState.workspaces.map((workspace) => workspace.id),
    );
    const closedWorkspaceIds = [...pendingWorkspaceCloses.current.keys()].filter(
      (workspaceId) => !authoritativeWorkspaceIds.has(workspaceId),
    );
    if (closedWorkspaceIds.length === 0) return;
    for (const workspaceId of closedWorkspaceIds) {
      const pending = pendingWorkspaceCloses.current.get(workspaceId);
      if (pending) dismissToast(pending.toastId);
      pendingWorkspaceCloses.current.delete(workspaceId);
    }
    setPendingWorkspaceIds((current) => {
      const next = new Set(current);
      for (const workspaceId of closedWorkspaceIds) next.delete(workspaceId);
      return next;
    });
  }, [authoritativeState, dismissToast]);
  const {
    sidebarCollapsed,
    sidebarWidth,
    toggleSidebar,
    collapseSidebar,
    expandSidebar,
    startSidebarResize,
    onSidebarResizerKeyDown,
  } = useSidebar(mobileViewport.isMobile);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [machineManagerOpen, setMachineManagerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandPaletteQuery, setCommandPaletteQuery] = useState("");
  const [renameWorkspaceDialog, setRenameWorkspaceDialog] = useState<{ id: string; title: string } | null>(null);
  const [renameTabDialog, setRenameTabDialog] = useState<{ workspaceId: string; tabId: string; title: string } | null>(null);
  const [previewSettings, setPreviewSettings] = useState<WmuxSettings | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [agentFleetOpen, setAgentFleetOpen] = useState(false);
  const [fleetDocked, setFleetDocked] = useState(false);
  const [zoomedTabId, setZoomedTabId] = useState<string | null>(null);
  const [inspectedHostId, setInspectedHostId] = useState<string | null>(null);
  const [streamOpen, setStreamOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [codexTasksOpen, setCodexTasksOpen] = useState(false);
  const [previewByWorkspaceId, setPreviewByWorkspaceId] = useState<Record<string, WorkspacePreviewEntry>>({});
  const [previewPanelWidth, setPreviewPanelWidth] = useState<number>(loadPreviewPanelWidth);
  const [previewResizing, setPreviewResizing] = useState(false);
  const workspaceStageRef = useRef<HTMLDivElement | null>(null);
  const previewResizeDragRef = useRef<{
    pointerId: number;
    stageRight: number;
    maxWidth: number;
    width: number;
  } | null>(null);
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [doctorError, setDoctorError] = useState("");
  const [mobileSurfaceModes, setMobileSurfaceModes] = useState<Record<string, MobileSurfaceMode>>(() =>
    loadMobileSurfaceModes(window.sessionStorage),
  );
  const [legacyMobileSurfaceMode, setLegacyMobileSurfaceMode] = useState<MobileSurfaceMode | undefined>(() =>
    loadLegacyMobileSurfaceMode(window.localStorage),
  );
  const [pendingMobileClose, setPendingMobileClose] = useState<MobileCloseRequest | null>(null);
  const [bellPaneIds, setBellPaneIds] = useState<Set<string>>(() => new Set());
  const [mountedTabKeys, setMountedTabKeys] = useState<string[]>([]);
  const [terminalFocusRequest, setTerminalFocusRequest] = useState<TerminalFocusRequest | null>(null);
  const [pendingActions, setPendingActions] = useState<PendingAction[]>([]);
  const {
    begin: beginOptimisticCreation,
    creations: optimisticCreations,
    finish: finishOptimisticCreation,
    pendingPaneLabels,
  } = useOptimisticCreations(store);
  const pendingActionKeys = useRef(new Set<string>());
  const collapseWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const collapseWriteVersion = useRef(0);
  const desiredCollapsedWorkspaceIds = useRef<string[] | null>(null);
  const favoriteWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const favoriteWriteVersion = useRef(0);
  const desiredFavoriteWorkspaceIds = useRef<string[] | null>(null);
  const terminalFocusToken = useRef(0);
  const [agentInputDeepLink, setAgentInputDeepLink] = useState(() => currentAgentInputDeepLink());
  const mobileSidebarRef = useRef<HTMLElement | null>(null);
  const mobileSidebarCloseRef = useRef<HTMLButtonElement | null>(null);
  const finishBoot = useCallback(() => setBootComplete(true), []);
  const dismissMobileClose = useCallback(() => setPendingMobileClose(null), []);
  const openMobileNavigation = useCallback(() => {
    if (!sidebarCollapsed) return;
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    mobileViewport.dispatchInteraction("drawer-opened");
    expandSidebar();
  }, [expandSidebar, mobileViewport.dispatchInteraction, sidebarCollapsed]);
  const toggleMobileNavigation = useCallback(() => {
    if (sidebarCollapsed) openMobileNavigation();
    else collapseSidebar();
  }, [collapseSidebar, openMobileNavigation, sidebarCollapsed]);

  const rebaseIncomingState = useCallback((payload: BootstrapPayload): BootstrapPayload =>
    rebaseFavoriteWorkspaceIds(
      rebaseCollapsedWorkspaceIds(
        applyOptimisticCreations({ ...payload, agentInputRequests: payload.agentInputRequests ?? [] }, optimisticCreations.current.values()),
        desiredCollapsedWorkspaceIds.current,
      ),
      desiredFavoriteWorkspaceIds.current,
    ), []);

  useEffect(() => {
    if (!mobileViewport.isMobile || sidebarCollapsed) return;
    const closeNavigation = (event: KeyboardEvent) => {
      if (event.key === "Escape") collapseSidebar();
    };
    window.addEventListener("keydown", closeNavigation);
    return () => window.removeEventListener("keydown", closeNavigation);
  }, [collapseSidebar, mobileViewport.isMobile, sidebarCollapsed]);

  useEffect(() => {
    if (mobileSidebarRef.current) mobileSidebarRef.current.inert = mobileViewport.isMobile && sidebarCollapsed;
  }, [mobileViewport.isMobile, sidebarCollapsed]);

  useEffect(() => {
    if (!mobileViewport.isMobile) return;
    mobileViewport.dispatchInteraction(sidebarCollapsed ? "drawer-closed" : "drawer-opened");
  }, [mobileViewport.dispatchInteraction, mobileViewport.isMobile, sidebarCollapsed]);

  useEffect(() => {
    if (!mobileViewport.isMobile) return;
    if (mobileViewport.interactionState === "drawer-open") {
      mobileSidebarCloseRef.current?.focus({ preventScroll: true });
      return;
    }
    if (mobileViewport.interactionState !== "drawer-closing-focus-return") return;
    const triggers = Array.from(document.querySelectorAll<HTMLButtonElement>('[aria-controls="wmux-sidebar"]'));
    triggers.find((trigger) => trigger.getClientRects().length > 0)?.focus({ preventScroll: true });
    mobileViewport.dispatchInteraction("drawer-focus-restored");
  }, [
    mobileViewport.dispatchInteraction,
    mobileViewport.interactionState,
    mobileViewport.isMobile,
  ]);

  const runPending = useCallback(
    async <T,>(key: string, label: string, action: () => Promise<T>): Promise<T | undefined> => {
      if (pendingActionKeys.current.has(key)) return undefined;
      pendingActionKeys.current.add(key);
      setPendingActions((current) => [...current, { key, label }]);
      try {
        return await action();
      } catch (nextError) {
        pushToast(`${label.replace(/\.{3}$/, "")} failed: ${describeActionError(nextError)}`);
        return undefined;
      } finally {
        pendingActionKeys.current.delete(key);
        setPendingActions((current) => current.filter((candidate) => candidate.key !== key));
      }
    },
    [pushToast],
  );

  const refreshDiagnostics = useCallback(async () => {
    setDoctorLoading(true);
    setDoctorError("");
    try {
      setDoctorReport(await api.doctor());
    } catch (nextError) {
      setDoctorError(describeActionError(nextError));
    } finally {
      setDoctorLoading(false);
    }
  }, []);

  const openDiagnostics = useCallback(() => {
    setDiagnosticsOpen(true);
    void refreshDiagnostics();
  }, [refreshDiagnostics]);

  const {
    authRequired,
    dismissMedia,
    load: loadBootstrap,
    loadError,
    loadRef: loadBootstrapRef,
    mediaItems,
    refreshRef,
    sendEventSocketMessage,
    serviceConnection,
  } = useStoreLifecycle({
    store,
    rebaseIncomingState,
    activateRouteTarget,
    describeError: describeActionError,
    onClipboard: handleIncomingClipboard,
  });

  const activeWorkspace = useMemo(
    () => state?.workspaces.find((workspace) => workspace.id === state.activeWorkspaceId) ?? state?.workspaces[0],
    [state],
  );
  const activeWorkspaceIdRef = useRef<string | null>(null);
  activeWorkspaceIdRef.current = activeWorkspace?.id ?? null;
  const activePreview = activeWorkspace ? (previewByWorkspaceId[activeWorkspace.id] ?? null) : null;
  const activePreviewOpen = Boolean(activePreview);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      window.dispatchEvent(new Event("resize"));
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activePreviewOpen]);

  const handleOpenTerminalLink = useCallback((url: string): boolean => {
    const workspaceId = activeWorkspaceIdRef.current;
    if (!workspaceId) return false;
    const parsedFile = parseFileTerminalLinkUrl(url);
    if (parsedFile) {
      window.getSelection()?.removeAllRanges();
      setPreviewByWorkspaceId((current) => {
        const previous = current[workspaceId];
        const reloadNonce =
          previous?.kind === "file" && previous.path === parsedFile.path
            ? previous.reloadNonce + 1
            : 1;
        return {
          ...current,
          [workspaceId]: {
            kind: "file",
            url: parsedFile.url,
            path: parsedFile.path,
            ...(parsedFile.startLine !== undefined ? { startLine: parsedFile.startLine } : {}),
            ...(parsedFile.endLine !== undefined ? { endLine: parsedFile.endLine } : {}),
            reloadNonce,
          },
        };
      });
      return true;
    }
    if (isSidePanelWebLinkUrl(url, window.location.hostname)) {
      const trimmed = url.trim();
      window.getSelection()?.removeAllRanges();
      setPreviewByWorkspaceId((current) => {
        const previous = current[workspaceId];
        const reloadNonce =
          previous?.kind === "web" && previous.url === trimmed
            ? previous.reloadNonce + 1
            : 1;
        return {
          ...current,
          [workspaceId]: {
            kind: "web",
            url: trimmed,
            reloadNonce,
          },
        };
      });
      return true;
    }
    return false;
  }, []);

  const handleOpenPreviewPanelLink = useCallback((url: string) => {
    if (handleOpenTerminalLink(url)) return;
    openTerminalLinkUrl(url);
  }, [handleOpenTerminalLink]);

  const handleReloadActivePreview = useCallback(() => {
    const workspaceId = activeWorkspaceIdRef.current;
    if (!workspaceId) return;
    setPreviewByWorkspaceId((current) => {
      const existing = current[workspaceId];
      if (!existing) return current;
      return {
        ...current,
        [workspaceId]: {
          ...existing,
          reloadNonce: existing.reloadNonce + 1,
        },
      };
    });
  }, []);

  const handleCloseActivePreview = useCallback(() => {
    const workspaceId = activeWorkspaceIdRef.current;
    if (!workspaceId) return;
    setPreviewByWorkspaceId((current) => {
      if (!current[workspaceId]) return current;
      const next = { ...current };
      delete next[workspaceId];
      return next;
    });
  }, []);

  const handleOpenPreviewExternal = useCallback((url: string) => {
    openTerminalLinkUrl(url);
  }, []);

  const handleCopyPreviewText = useCallback((text: string) => {
    void writeBrowserClipboard(text).catch(() => undefined);
  }, []);

  const persistPreviewWidth = useCallback((width: number) => {
    try {
      window.localStorage.setItem(PREVIEW_PANEL_WIDTH_STORAGE_KEY, String(Math.round(width)));
    } catch {
      // Ignore storage failures
    }
  }, []);

  const clampPreviewWidth = useCallback((width: number, stageWidth?: number): number => {
    const measuredStage = stageWidth ?? workspaceStageRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const maxWidth = Math.max(MIN_PREVIEW_PANEL_WIDTH + 60, Math.floor(measuredStage * 0.78));
    return Math.round(Math.min(maxWidth, Math.max(MIN_PREVIEW_PANEL_WIDTH, width)));
  }, []);

  const startPreviewResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = workspaceStageRef.current;
    if (!stage) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = stage.getBoundingClientRect();
    const maxWidth = Math.max(MIN_PREVIEW_PANEL_WIDTH + 60, Math.floor(rect.width * 0.78));
    const width = Math.round(Math.min(maxWidth, Math.max(MIN_PREVIEW_PANEL_WIDTH, rect.right - event.clientX)));
    event.currentTarget.setPointerCapture(event.pointerId);
    previewResizeDragRef.current = {
      pointerId: event.pointerId,
      stageRight: rect.right,
      maxWidth,
      width,
    };
    setPreviewResizing(true);
    document.body.classList.add("preview-panel-resizing");
    setPreviewPanelWidth(width);
  }, []);

  const movePreviewResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = previewResizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const width = Math.round(Math.min(drag.maxWidth, Math.max(MIN_PREVIEW_PANEL_WIDTH, drag.stageRight - event.clientX)));
    drag.width = width;
    setPreviewPanelWidth(width);
  }, []);

  const finishPreviewResize = useCallback(() => {
    const drag = previewResizeDragRef.current;
    if (!drag) return;
    previewResizeDragRef.current = null;
    setPreviewResizing(false);
    document.body.classList.remove("preview-panel-resizing");
    persistPreviewWidth(drag.width);
    window.requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }, [persistPreviewWidth]);

  const endPreviewResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = previewResizeDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    finishPreviewResize();
  }, [finishPreviewResize]);

  useEffect(() => {
    if (!previewResizing) return;
    window.addEventListener("pointerup", finishPreviewResize);
    window.addEventListener("pointercancel", finishPreviewResize);
    window.addEventListener("blur", finishPreviewResize);
    return () => {
      window.removeEventListener("pointerup", finishPreviewResize);
      window.removeEventListener("pointercancel", finishPreviewResize);
      window.removeEventListener("blur", finishPreviewResize);
    };
  }, [finishPreviewResize, previewResizing]);

  const onPreviewResizerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowLeft" ? 28 : -28;
    setPreviewPanelWidth((current) => {
      const next = clampPreviewWidth(current + delta);
      persistPreviewWidth(next);
      window.requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
      return next;
    });
  }, [clampPreviewWidth, persistPreviewWidth]);

  const resetPreviewWidth = useCallback(() => {
    const stageWidth = workspaceStageRef.current?.getBoundingClientRect().width;
    const next = clampPreviewWidth(stageWidth ? Math.round(stageWidth * 0.48) : DEFAULT_PREVIEW_PANEL_WIDTH, stageWidth);
    setPreviewPanelWidth(next);
    persistPreviewWidth(next);
    window.requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }, [clampPreviewWidth, persistPreviewWidth]);

  useEffect(
    () => () => {
      document.body.classList.remove("preview-panel-resizing");
    },
    [],
  );
  const activeTab = activeWorkspace?.tabs.find((tab) => tab.id === activeWorkspace.activeTabId) ?? activeWorkspace?.tabs[0];
  const activePane = activeTab?.panes.find((pane) => pane.id === activeTab.activePaneId) ?? activeTab?.panes[0];
  const activeTabIdRef = useRef<string | null>(null);
  activeTabIdRef.current = activeTab?.id ?? null;
  const activePaneIdRef = useRef<string | null>(null);
  activePaneIdRef.current = activePane?.id ?? null;
  const activeTabKey = activeWorkspace && activeTab ? mountedTabViewKey(activeWorkspace.id, activeTab.id) : null;
  const tabViewsByKey = useMemo(() => {
    const views = new Map<string, MountedTabView>();
    for (const workspace of state?.workspaces ?? []) {
      for (const tab of workspace.tabs) {
        const key = mountedTabViewKey(workspace.id, tab.id);
        views.set(key, { key, tabId: tab.id, tab });
      }
    }
    return views;
  }, [state?.workspaces]);
  const renderedTabKeys = useMemo(() => {
    if (!activeTabKey || mountedTabKeys.includes(activeTabKey)) return mountedTabKeys;
    return [activeTabKey, ...mountedTabKeys].slice(0, maxMountedTabViews);
  }, [activeTabKey, mountedTabKeys]);
  const mountedTabViews = useMemo(
    () => renderedTabKeys.flatMap((key) => {
      const view = tabViewsByKey.get(key);
      return view ? [view] : [];
    }),
    [renderedTabKeys, tabViewsByKey],
  );
  const machines = state?.machines ?? [];
  const keybindings = state?.keybindings ?? defaultKeybindings;
  const appleKeybindings = useMemo(isApplePlatform, []);
  const shortcutFor = useCallback(
    (action: KeybindingAction) => displayBindingForAction(keybindings, action, appleKeybindings),
    [appleKeybindings, keybindings],
  );
  const persistedSettings = state?.settings ?? defaultSettings;
  const settingsDefaults = state?.settingsDefaults ?? defaultSettings;
  const settings = previewSettings ?? persistedSettings;
  const displayMachines = useMemo(() => machines.map((machine) => withMachineAlias(machine, settings)), [machines, settings]);
  const targetMachineId = resolveMachineTargetId(newMachineId, displayMachines);
  const selectedMachine = displayMachines.find((machine) => machine.id === targetMachineId);
  const notifications = state?.notifications ?? [];
  const unreadNotifications = notifications.filter((notification) => !notification.read);
  const unreadByPaneId = useMemo(() => countUnreadBy(notifications, "paneId"), [notifications]);
  const unreadByTabId = useMemo(() => countUnreadBy(notifications, "tabId"), [notifications]);
  const unreadByWorkspaceId = useMemo(() => countUnreadBy(notifications, "workspaceId"), [notifications]);
  const latestUnreadByWorkspaceId = useMemo(() => latestUnreadByWorkspace(notifications), [notifications]);
  const mediaByPaneId = useMemo(() => groupMediaByPane(mediaItems), [mediaItems]);
  const sessionRows = useMemo(() => state ? buildSessionRows(state, displayMachines) : [], [state, displayMachines]);
  const agentEvents = useMemo(() => sessionActivities(sessionRows), [sessionRows]);
  const runs = state?.runs ?? [];
  const streams = state?.streams ?? [];
  const bellByWorkspaceId = useMemo(() => bellWorkspaces(state, bellPaneIds), [bellPaneIds, state]);
  const agentActivityByWorkspaceId = useMemo(() => aggregateAgentActivityByWorkspace(agentEvents), [agentEvents]);
  const latestAgentByPaneId = useMemo(() => latestAgentActivityByPane(agentEvents), [agentEvents]);
  const latestRunByPaneId = useMemo(() => latestRunByPane(runs), [runs]);
  const activePaneHasAgentContext = paneHasAgentContext(
    activePane,
    activePane ? latestAgentByPaneId.get(activePane.id) : undefined,
  );
  const mobileSurfaceMode = activePane
    ? mobileSurfaceModes[activePane.id] ?? legacyMobileSurfaceMode ?? contextMobileSurfaceMode(activePaneHasAgentContext)
    : "terminal";
  const setMobileSurfaceMode = useCallback((mode: MobileSurfaceMode) => {
    if (!activePane) return;
    setMobileSurfaceModes((current) => current[activePane.id] === mode ? current : { ...current, [activePane.id]: mode });
  }, [activePane]);

  useEffect(() => {
    if (!mobileViewport.isMobile || !activePane || mobileSurfaceModes[activePane.id]) return;
    const initial = legacyMobileSurfaceMode ?? contextMobileSurfaceMode(activePaneHasAgentContext);
    setMobileSurfaceModes((current) => current[activePane.id] ? current : { ...current, [activePane.id]: initial });
    if (legacyMobileSurfaceMode) {
      window.localStorage.removeItem(legacyMobileSurfaceModeStorageKey);
      setLegacyMobileSurfaceMode(undefined);
    }
  }, [activePane, activePaneHasAgentContext, legacyMobileSurfaceMode, mobileSurfaceModes, mobileViewport.isMobile]);

  useEffect(() => {
    if (!state) return;
    const paneIds = (state?.workspaces ?? []).flatMap((workspace) =>
      workspace.tabs.flatMap((tab) => tab.panes.map((pane) => pane.id)),
    );
    setMobileSurfaceModes((current) => {
      const next = pruneMobileSurfaceModes(current, paneIds);
      return sameMobileSurfaceModes(current, next) ? current : next;
    });
  }, [state?.workspaces]);

  useEffect(() => {
    saveMobileSurfaceModes(window.sessionStorage, mobileSurfaceModes);
  }, [mobileSurfaceModes]);

  useEffect(() => {
    if (!mobileViewport.isMobile) setPendingMobileClose(null);
  }, [mobileViewport.isMobile]);

  useEffect(() => {
    setMountedTabKeys((current) => {
      const validKeys = current.filter((key) => tabViewsByKey.has(key));
      const next = activeTabKey
        ? [activeTabKey, ...validKeys.filter((key) => key !== activeTabKey)]
        : validKeys;
      const limited = next.slice(0, maxMountedTabViews);
      return sameStringList(current, limited) ? current : limited;
    });
  }, [activeTabKey, tabViewsByKey]);

  useEffect(() => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.closest(".layout-cache-item.hidden")) {
      activeElement.blur();
    }
  }, [activeTabKey]);

  const workspaceActivity = useMemo(() => {
    const activity = new Map<string, WorkspaceActivityAggregate>();
    for (const workspace of state?.workspaces ?? []) {
      const agent = agentActivityByWorkspaceId.get(workspace.id)?.representative;
      const baseStatus = agent ? workspaceAgentStatusClass(agent.status, agent.heartbeatActive) : undefined;
      activity.set(workspace.id, {
        unreadCount: unreadByWorkspaceId.get(workspace.id) ?? 0,
        bell: bellByWorkspaceId.has(workspace.id),
        agentStatus: effectiveWorkspaceAgentStatus(workspace, baseStatus),
      });
    }
    return activity;
  }, [agentActivityByWorkspaceId, bellByWorkspaceId, state?.workspaces, unreadByWorkspaceId]);
  const openTuiWorkspaceTree = useMemo(() => deriveWorkspaceTree({
    workspaces: state?.workspaces ?? [],
    activeWorkspaceId: activeWorkspace?.id,
    collapsedWorkspaceIds: persistedSettings.collapsedWorkspaceIds,
    activityByWorkspaceId: workspaceActivity,
  }), [activeWorkspace?.id, persistedSettings.collapsedWorkspaceIds, state?.workspaces, workspaceActivity]);
  const openTuiWorkspaces = useMemo<OpenTuiSidebarWorkspace[]>(
    () =>
      openTuiWorkspaceTree.rows.flatMap((treeRow) => {
        const workspace = treeRow.workspace;
        const agentActivity = agentActivityByWorkspaceId.get(workspace.id);
        const latestAgent = agentActivity?.representative;
        const presentation = workspacePresentationTarget(workspace, latestAgent);
        const presentationMachineId = presentation.machineId;
        const machine = machineFor(displayMachines, presentationMachineId);
        const sourceMachine = machineFor(machines, presentationMachineId);
        const affinityMachine = machineFor(machines, workspace.machineId);
        const latestUnread = latestUnreadByWorkspaceId.get(workspace.id);
        const latestAgentName = latestAgent ? workspaceAgentName(latestAgent) : undefined;
        const latestAgentStatusLabel = latestAgent ? workspaceAgentStatusLabel(latestAgent) : undefined;
        const tab = presentation.tab;
        if (!tab) return [];
        const pane = presentation.pane;
        const cwd = normalizeUserPath(pane?.cwd);
        const descriptor = dedupeAgentDescriptor(
          latestUnread?.body ||
            latestUnread?.subtitle ||
            workspaceAgentSummary(latestAgent) ||
            displayWorkspaceDescriptor(
              workspacePresentationDescriptor(workspace, machine?.name ?? presentationMachineId, affinityMachine?.name),
              machine,
              sourceMachine,
              presentationMachineId,
              workspace.machineId,
            ),
          latestAgentStatusLabel,
        );
        const host = displayWorkspaceHost(machine, sourceMachine, presentationMachineId);
        const visibleDescriptor = compactWorkspaceDescription(descriptor, 72);
        const version = summarizeWorkspaceVersion(workspace, displayMachines);
        return [
          {
            id: workspace.id,
            tabId: tab.id,
            title: workspace.name,
            descriptor: visibleDescriptor && visibleDescriptor !== host ? visibleDescriptor : "",
            machineId: presentationMachineId,
            host,
            cwd,
            reachable: Boolean(machine?.reachable),
            active: workspace.id === activeWorkspace?.id,
            unreadCount: treeRow.ownActivity.unreadCount,
            agentCreated: workspace.createdBy === "agent",
            agentName: latestAgentName,
            agentStatus: effectiveWorkspaceAgentStatus(
              workspace,
              latestAgent ? workspaceAgentStatusClass(latestAgent.status, latestAgent.heartbeatActive) : undefined,
            ),
            hibernated: workspaceHasHibernatedAgy(workspace),
            agentPaneCount: agentActivity?.paneCount ?? 0,
            activeAgentPaneCount: agentActivity?.activePaneCount ?? 0,
            heartbeatAgentPaneCount: agentActivity?.heartbeatPaneCount ?? 0,
            paneCount: workspace.tabs.reduce((count, candidate) => count + candidate.panes.length, 0),
            sessionId: pane?.id,
            versionStatus: version?.status,
            versionLabel: version?.label,
            versionDetail: version?.detail,
            bell: treeRow.ownActivity.bell,
            depth: treeRow.depth,
            hasChildren: treeRow.hasChildren,
            expanded: treeRow.effectiveExpanded,
            hiddenUnreadCount: treeRow.hiddenActivity.unreadCount,
            hiddenBell: treeRow.hiddenActivity.bell,
            hiddenAgentStatus: treeRow.hiddenActivity.agentStatus,
            canOutdent: Boolean(treeRow.parentId),
            parentId: treeRow.parentId,
            favorite: (persistedSettings.favoriteWorkspaceIds ?? []).includes(workspace.id),
          },
        ];
      }),
    [
      activeWorkspace?.id,
      bellByWorkspaceId,
      displayMachines,
      agentActivityByWorkspaceId,
      latestUnreadByWorkspaceId,
      machines,
      unreadByWorkspaceId,
      openTuiWorkspaceTree.rows,
      persistedSettings.favoriteWorkspaceIds,
    ],
  );
  const openTuiMachines = useMemo<OpenTuiSidebarMachine[]>(
    () =>
      displayMachines.map((machine) => {
        const machineWorkspaces = (state?.workspaces ?? []).filter(
          (workspace) => workspacePresentationTarget(
            workspace,
            agentActivityByWorkspaceId.get(workspace.id)?.representative,
          ).machineId === machine.id,
        );
        const activeAgentCount = machineWorkspaces.filter((workspace) => {
          const agent = agentActivityByWorkspaceId.get(workspace.id)?.representative;
          if (!agent) return false;
          const status = agentLifecycleStatus(agent.status);
          return status === "running" || status === "waiting";
        }).length;
        return {
          id: machine.id,
          name: machine.name,
          version: machine.releaseVersion,
          reachable: machine.reachable,
          detail: machineStatusDetail(machine),
          workspaceCount: machineWorkspaces.length,
          activeAgentCount,
        };
      }),
    [agentActivityByWorkspaceId, displayMachines, state?.workspaces],
  );
  // The same visible order the sidebar renders; digit and previous/next
  // workspace shortcuts index into this list.
  const displayOrderedWorkspaces = useMemo(
    () => orderWorkspaceRowsForDisplay(
      openTuiWorkspaces,
      openTuiMachines.map((machine) => machine.id),
      settings.groupSidebarSessionsByHost,
    ),
    [openTuiMachines, openTuiWorkspaces, settings.groupSidebarSessionsByHost],
  );
  const openTuiActivityRows = useMemo<OpenTuiActivityRow[]>(
    () => {
      if (!state) return [];
      return buildActivityItems(state.agentEvents, state.runs)
        .slice(0, 100)
        .map((item): OpenTuiActivityRow => {
          if (item.kind === "agent") {
            const workspace = state.workspaces.find((candidate) => candidate.id === item.event.workspaceId);
            const machine = workspace ? machineFor(displayMachines, workspace.machineId) : undefined;
            const title = item.event.title || workspace?.name || item.event.agent;
            const summary = compactWorkspaceDescription(item.event.summary, 140);
            return {
              id: item.id,
              kind: item.event.agent,
              title,
              summary,
              meta: [item.event.status, workspace?.name ?? "workspace removed", machine?.name ?? workspace?.machineId ?? "host unknown", formatRelativeTime(item.event.createdAt)]
                .filter(Boolean)
                .join(" / "),
              status: openTuiActivityStatus(item.event.status),
            };
          }
          const workspace = state.workspaces.find((candidate) => candidate.id === item.run.workspaceId);
          const tab = workspace?.tabs.find((candidate) => candidate.id === item.run.tabId);
          const machine = workspace ? machineFor(displayMachines, workspace.machineId) : undefined;
          return {
            id: item.id,
            kind: "run",
            title: item.run.command,
            summary: `${item.run.status === "started" ? "running" : `exit ${item.run.exitCode ?? "?"}`}${item.run.completedAt ? ` / ${formatDuration(item.run.startedAt, item.run.completedAt)}` : ""}`,
            meta: [workspace?.name ?? "workspace removed", tab?.title ?? "tab removed", machine?.name ?? workspace?.machineId ?? "host unknown", formatRelativeTime(item.run.completedAt ?? item.run.startedAt)]
              .filter(Boolean)
              .join(" / "),
            status: openTuiActivityStatus(item.run.status),
          };
        });
    },
    [displayMachines, state],
  );

  const clearBellPanes = useCallback((paneIds: string[]) => {
    if (paneIds.length === 0) return;
    setBellPaneIds((current) => {
      if (paneIds.every((paneId) => !current.has(paneId))) return current;
      const next = new Set(current);
      for (const paneId of paneIds) next.delete(paneId);
      return next;
    });
  }, []);

  const requestTerminalFocus = useCallback((workspaceId: string, tabId: string) => {
    setTerminalFocusRequest({
      key: mountedTabViewKey(workspaceId, tabId),
      token: ++terminalFocusToken.current,
    });
  }, []);

  // Nothing focuses the active terminal while the boot overlay covers the
  // shell, so request focus once when the overlay lifts. This is a fallback:
  // if another surface (an agent-input question card opened from a deep link)
  // already holds focus, it must keep it.
  useEffect(() => {
    if (!bootComplete || mobileViewport.isMobile) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body && !focused.closest(".retro-boot-screen")) return;
    if (activeWorkspace && activeTab) requestTerminalFocus(activeWorkspace.id, activeTab.id);
  }, [bootComplete]);

  const { refresh, activateWorkspaceTab, activatePane } = useAppRouting({
    store,
    activeWorkspace,
    activeTab,
    onError: (message) => pushToast(`Sync failed: ${message}`),
    onMobileNavigate: () => {
      collapseSidebar();
      settleMobileViewportAfterNavigation();
    },
    isMobile: mobileViewport.isMobile,
    clearBellPanes,
    requestTerminalFocus,
    rebaseIncomingState,
  });
  refreshRef.current = refresh;

  useEffect(() => {
    const update = () => setAgentInputDeepLink(currentAgentInputDeepLink());
    const notificationNavigate = () => update();
    window.addEventListener("popstate", update);
    window.addEventListener("wmux-notification-navigate", notificationNavigate);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener("wmux-notification-navigate", notificationNavigate);
    };
  }, []);

  const clearAgentInputDeepLink = useCallback(() => {
    removeCurrentAgentInputDeepLink();
    setAgentInputDeepLink(null);
  }, []);

  useEffect(() => {
    const requestId = agentInputDeepLink?.id;
    if (!requestId || !state) return;
    const request = (state.agentInputRequests ?? []).find((candidate) => candidate.id === requestId);
    if (!request || (agentInputDeepLink.generation !== undefined
      && request.generation !== agentInputDeepLink.generation)) return;
    const requestVisible = isAgentInputRequestVisible(request.state);
    if (activeWorkspace?.id !== request.workspaceId || activeTab?.id !== request.tabId) {
      activateWorkspaceTab(request.workspaceId, request.tabId);
      return;
    }
    if (activePane?.id !== request.paneId) {
      activatePane(request.tabId, request.paneId);
      if (!requestVisible) clearAgentInputDeepLink();
      return;
    }
    if (!requestVisible) {
      clearAgentInputDeepLink();
      return;
    }
    // The navigation above also queued a terminal focus request. Drop it so a
    // terminal that finishes mounting after the reassert window below cannot
    // steal focus from the question card on slow hardware.
    setTerminalFocusRequest(null);
    let settleTimer: number | undefined;
    let focusInterval: number | undefined;
    const focusCard = (settled: boolean) => {
      const card = document.querySelector<HTMLElement>(`[data-request-id="${CSS.escape(requestId)}"]`);
      const focusTarget = card?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)") ?? card;
      focusTarget?.focus({ preventScroll: false });
      card?.scrollIntoView({ block: "nearest" });
      if (card && settled) clearAgentInputDeepLink();
    };
    const frame = window.requestAnimationFrame(() => {
      focusCard(false);
      // Terminal startup also requests focus in several mount phases. Reassert
      // through that bounded window so the stable request generation wins.
      focusInterval = window.setInterval(() => focusCard(false), 50);
      settleTimer = window.setTimeout(() => {
        if (focusInterval) window.clearInterval(focusInterval);
        focusInterval = undefined;
        focusCard(true);
      }, 500);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (focusInterval) window.clearInterval(focusInterval);
      if (settleTimer) window.clearTimeout(settleTimer);
    };
  }, [activatePane, activateWorkspaceTab, activePane?.id, activeTab?.id, activeWorkspace?.id, agentInputDeepLink, clearAgentInputDeepLink, state]);

  const persistCollapsedWorkspaceIds = useCallback((collapsedWorkspaceIds: string[]): Promise<void> => {
    const version = ++collapseWriteVersion.current;
    desiredCollapsedWorkspaceIds.current = collapsedWorkspaceIds;
    store.update((current) => current ? { ...current, settings: { ...current.settings, collapsedWorkspaceIds } } : current);
    const request = collapseWriteQueue.current
      .catch(() => undefined)
      .then(async () => {
        const response = await api.updateCollapsedWorkspaceIds(collapsedWorkspaceIds);
        if (version === collapseWriteVersion.current) {
          desiredCollapsedWorkspaceIds.current = null;
          await refresh(response.state);
        }
      })
      .catch((error) => {
        if (version === collapseWriteVersion.current) {
          desiredCollapsedWorkspaceIds.current = null;
          pushToast(`Workspace collapse sync failed: ${describeActionError(error)}`);
          void loadBootstrapRef.current();
        }
      });
    collapseWriteQueue.current = request;
    return request;
  }, [pushToast, refresh, store]);

  const toggleWorkspaceCollapsed = useCallback((workspaceId: string) => {
    const current = store.get();
    if (!current) return;
    const currentIds = desiredCollapsedWorkspaceIds.current ?? current.settings.collapsedWorkspaceIds;
    const nextIds = currentIds.includes(workspaceId)
      ? currentIds.filter((id) => id !== workspaceId)
      : [...currentIds, workspaceId];
    void persistCollapsedWorkspaceIds(nextIds);
  }, [persistCollapsedWorkspaceIds, store]);

  const persistFavoriteWorkspaceIds = useCallback((favoriteWorkspaceIds: string[]): Promise<void> => {
    const version = ++favoriteWriteVersion.current;
    desiredFavoriteWorkspaceIds.current = favoriteWorkspaceIds;
    store.update((current) => current ? { ...current, settings: { ...current.settings, favoriteWorkspaceIds } } : current);
    const request = favoriteWriteQueue.current
      .catch(() => undefined)
      .then(async () => {
        const response = await api.updateFavoriteWorkspaceIds(favoriteWorkspaceIds);
        if (version === favoriteWriteVersion.current) {
          desiredFavoriteWorkspaceIds.current = null;
          await refresh(response.state);
        }
      })
      .catch((error) => {
        if (version === favoriteWriteVersion.current) {
          desiredFavoriteWorkspaceIds.current = null;
          pushToast(`Favorite sync failed: ${describeActionError(error)}`);
          void loadBootstrapRef.current();
        }
      });
    favoriteWriteQueue.current = request;
    return request;
  }, [pushToast, refresh, store]);

  const toggleFavoriteWorkspace = useCallback((workspaceId: string) => {
    const current = store.get();
    if (!current) return;
    const currentIds = desiredFavoriteWorkspaceIds.current ?? current.settings.favoriteWorkspaceIds ?? [];
    const nextIds = currentIds.includes(workspaceId)
      ? currentIds.filter((id) => id !== workspaceId)
      : [...currentIds, workspaceId];
    void persistFavoriteWorkspaceIds(nextIds);
  }, [persistFavoriteWorkspaceIds, store]);

  useEffect(() => {
    if (!authoritativeState) return;
    if (desiredCollapsedWorkspaceIds.current) return;
    let desired = pruneCollapsedWorkspaceIds(
      authoritativeState.workspaces,
      authoritativeState.settings.collapsedWorkspaceIds,
    );
    if (activeWorkspace) {
      desired = expandWorkspaceAncestors(
        authoritativeState.workspaces,
        desired,
        activeWorkspace.id,
      );
    }
    if (!sameWorkspaceIds(desired, authoritativeState.settings.collapsedWorkspaceIds)) {
      void persistCollapsedWorkspaceIds(desired);
    }
  }, [
    activeWorkspace?.id,
    authoritativeState?.settings.collapsedWorkspaceIds,
    authoritativeState?.workspaces,
    persistCollapsedWorkspaceIds,
  ]);

  useEffect(() => {
    if (!authoritativeState || desiredFavoriteWorkspaceIds.current) return;
    const currentIds = authoritativeState.settings.favoriteWorkspaceIds ?? [];
    const desired = pruneFavoriteWorkspaceIds(authoritativeState.workspaces, currentIds);
    if (!sameWorkspaceIds(desired, currentIds)) void persistFavoriteWorkspaceIds(desired);
  }, [
    authoritativeState?.settings.favoriteWorkspaceIds,
    authoritativeState?.workspaces,
    persistFavoriteWorkspaceIds,
  ]);

  const activeWorkspaceUnreadCount = activeWorkspace ? unreadByWorkspaceId.get(activeWorkspace.id) ?? 0 : 0;
  useEffect(() => {
    if (!activeWorkspace || activeWorkspaceUnreadCount === 0) return;
    const workspaceId = activeWorkspace.id;
    store.update((current) => current ? markWorkspaceNotificationsReadInState(current, workspaceId) : current);
    void api.markWorkspaceNotificationsRead(workspaceId)
      .then((payload) => refresh(payload))
      .catch((nextError) => pushToast(`Mark notifications read failed: ${describeActionError(nextError)}`));
  }, [activeWorkspace?.id, activeWorkspaceUnreadCount, pushToast, refresh, store]);

  const updateSettings = async (nextSettings: WmuxSettings) => {
    await runPending("settings:save", "Saving settings...", async () => {
      const response = await api.updateSettings(modalSettingsUpdate(nextSettings));
      setPreviewSettings(null);
      await refresh(response.state);
      setSettingsOpen(false);
    });
  };

  const openSettings = useCallback(() => {
    setSettingsOpen(true);
  }, []);

  const cancelSettings = () => {
    setPreviewSettings(null);
    setSettingsOpen(false);
  };

  const openMachineManager = useCallback(() => {
    setPreviewSettings(null);
    setSettingsOpen(false);
    setMachineManagerOpen(true);
  }, []);

  useEffect(() => {
    if (!state) return;
    if (targetMachineId !== newMachineId) {
      setNewMachineId(targetMachineId);
      return;
    }
    persistMachineTargetId(window.localStorage, targetMachineId);
  }, [newMachineId, state, targetMachineId]);
  const activeStreamMachineId = activePane?.machineId
    ?? (activeWorkspace ? workspacePresentationMachineId(activeWorkspace) : undefined)
    ?? selectedMachine?.id
    ?? targetMachineId;
  const activeStreamMachine = machineFor(displayMachines, activeStreamMachineId);
  const activeStream = streams.find((stream) => stream.machineId === activeStreamMachineId);
  const canOpenStream = !mobileViewport.isMobile && Boolean(activeStream);
  const activeColorScheme = colorSchemeById(settings.colorScheme);
  useLayoutEffect(() => {
    const root = document.documentElement;
    for (const [property, value] of Object.entries(colorSchemeCssVariables(activeColorScheme))) {
      root.style.setProperty(property, value);
    }
    root.dataset.colorScheme = activeColorScheme.id;
    document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute(
      "content",
      activeColorScheme.terminal.background,
    );
  }, [activeColorScheme]);
  const appStyle = {
    "--wmux-sidebar-width": `${sidebarWidth}px`,
  } as CSSProperties;
  const showMobileModeBar = mobileViewport.isMobile;
  const showMobileAgentSurface = showMobileModeBar && mobileSurfaceMode === "agent";
  const activeAgentInputRequests = activePane
    ? (state?.agentInputRequests ?? []).filter((request) => (
      request.paneId === activePane.id && isAgentInputRequestVisible(request.state)
    ))
    : [];
  const mobileHeaderMachine = activePane
    ? machineFor(displayMachines, activePane.machineId)
    : activeWorkspace
      ? machineFor(displayMachines, activeWorkspace.machineId)
      : undefined;
  const mobileHeaderAgent = activePane ? latestAgentByPaneId.get(activePane.id) : undefined;
  const mobileHeaderStatus = activePane?.hibernatedAgy
    ? "hibernated"
    : mobileHeaderAgent
      ? workspaceAgentStatusClass(mobileHeaderAgent.status, mobileHeaderAgent.heartbeatActive)
      : activePane?.status === "running"
        ? "running"
        : activePane?.status === "exited"
          ? "failed"
          : "updated";
  const mobileHeaderStatusLabel = mobileHeaderStatus === "hibernated"
    ? "sleeping"
    : mobileHeaderStatus === "heartbeat"
      ? "prime-agent heartbeat"
      : mobileHeaderAgent?.status ?? activePane?.status ?? "idle";
  const mobilePaneIndex = activeTab && activePane
    ? activeTab.panes.findIndex((candidate) => candidate.id === activePane.id)
    : -1;
  const mobilePaneContext = activeTab && activeTab.panes.length > 1 && mobilePaneIndex >= 0
    ? `pane ${mobilePaneIndex + 1}/${activeTab.panes.length}`
    : "";
  const mobileHeaderSubtitle = [activeTab?.title, mobilePaneContext, mobileHeaderMachine?.name ?? activeWorkspace?.machineId]
    .filter(Boolean)
    .join(" / ");
  const mobileHeaderVersion = activeWorkspace
    ? summarizeWorkspaceVersion(activeWorkspace, displayMachines)
    : undefined;

  const inFlightAutoResumeKeysRef = useRef<Set<string>>(new Set());
  const explicitActivationRef = useRef<{ paneId: string; at: number } | null>(null);

  const triggerAutoResumePane = useCallback((paneId: string, hibernatedAt: string) => {
    const resumeKey = `${paneId}:${hibernatedAt}`;
    if (inFlightAutoResumeKeysRef.current.has(resumeKey)) return;
    inFlightAutoResumeKeysRef.current.add(resumeKey);
    void api.resumePaneAgent(paneId)
      .then(async (response) => {
        if (response.state) await refresh(response.state);
        if (response.resumed && !response.alreadyRunning) {
          pushToast("Resuming agy session...", "info");
        } else if (!response.resumed && response.reason !== "not_hibernated" && response.reason !== "resume_in_progress" && response.reason !== "hibernation_in_progress") {
          pushToast(`Could not resume agy: ${response.detail || response.reason || "unknown error"}`);
        }
      })
      .catch((error) => {
        pushToast(`Could not resume agy: ${describeActionError(error)}`);
      })
      .finally(() => {
        inFlightAutoResumeKeysRef.current.delete(resumeKey);
      });
  }, [pushToast, refresh]);

  const resumeHibernatedPaneForExplicitActivation = useCallback(
    (workspaceId: string, tabId?: string, explicitPaneId?: string) => {
      const workspace = store.get()?.workspaces.find((candidate) => candidate.id === workspaceId);
      if (!workspace) return;
      const targetTab = (tabId ? workspace.tabs.find((candidate) => candidate.id === tabId) : undefined)
        ?? workspace.tabs.find((candidate) => candidate.id === workspace.activeTabId)
        ?? workspace.tabs[0];
      const targetPane = (explicitPaneId
        ? targetTab?.panes.find((candidate) => candidate.id === explicitPaneId)
        : undefined)
        ?? targetTab?.panes.find((candidate) => candidate.id === targetTab.activePaneId)
        ?? targetTab?.panes[0];
      if (!targetPane) return;
      if (targetPane.hibernatedAgy) {
        explicitActivationRef.current = null;
        triggerAutoResumePane(targetPane.id, targetPane.hibernatedAgy.hibernatedAt);
        return;
      }
      // Remember this explicit activation briefly so a stale client snapshot
      // catching up right after wake-from-sleep or WS reconnect still honors
      // the click when the pane was already hibernated before the click.
      explicitActivationRef.current = { paneId: targetPane.id, at: Date.now() };
      if (serviceConnection !== "online") {
        void refresh().catch(() => undefined);
      }
    },
    [refresh, serviceConnection, store, triggerAutoResumePane],
  );

  useEffect(() => {
    const intent = explicitActivationRef.current;
    const hibernated = activePane?.hibernatedAgy;
    if (!intent || !activePane || intent.paneId !== activePane.id) return;
    if (Date.now() - intent.at > 15_000) {
      explicitActivationRef.current = null;
      return;
    }
    if (!hibernated) return;
    const hibernatedAtMs = Date.parse(hibernated.hibernatedAt);
    // Resume only if the pane was already hibernated before the user's explicit
    // activation (2s guard against clock skew). A marker created afterward by
    // the sweeper or another browser must never type into the pane on its own.
    if (Number.isFinite(hibernatedAtMs) && hibernatedAtMs < intent.at - 2_000) {
      explicitActivationRef.current = null;
      triggerAutoResumePane(activePane.id, hibernated.hibernatedAt);
    } else {
      explicitActivationRef.current = null;
    }
  }, [activePane?.id, activePane?.hibernatedAgy?.hibernatedAt, triggerAutoResumePane]);

  const activatePaneInTab = useCallback((tabId: string, paneId: string) => {
    const snapshot = store.get();
    const targetWorkspace = snapshot?.workspaces.find((workspace) =>
      workspace.tabs.some((tab) => tab.id === tabId));
    const targetTab = targetWorkspace?.tabs.find((tab) => tab.id === tabId);
    if (targetWorkspace && targetTab && targetTab.activePaneId !== paneId) {
      resumeHibernatedPaneForExplicitActivation(targetWorkspace.id, tabId, paneId);
    }
    clearBellPanes([paneId]);
    activatePane(tabId, paneId);
  }, [activatePane, clearBellPanes, resumeHibernatedPaneForExplicitActivation, store]);

  const optimisticSplitPaneRequest = useCallback(async (
    tabId: string,
    paneId: string,
    direction: SplitDirection,
    machineId?: string,
  ): ReturnType<typeof api.splitPane> => {
    const snapshot = store.get();
    const sourcePane = snapshot?.workspaces
      .flatMap((workspace) => workspace.tabs)
      .flatMap((tab) => tab.panes)
      .find((pane) => pane.id === paneId);
    if (!snapshot || !sourcePane) return api.splitPane(tabId, paneId, direction, machineId);
    const targetMachineId = machineId ?? sourcePane.machineId;
    const ids = createClientSplitIds();
    const creation = optimisticSplitCreation(
      snapshot,
      tabId,
      paneId,
      direction,
      targetMachineId,
      ids,
      targetMachineId === sourcePane.machineId ? sourcePane.cwd : undefined,
    );
    if (!creation) return api.splitPane(tabId, paneId, direction, machineId, ids);
    beginOptimisticCreation(creation, `Creating shell on ${targetMachineId}…`);
    try {
      const response = await api.splitPane(tabId, paneId, direction, machineId, ids);
      finishOptimisticCreation(creation);
      return response;
    } catch (error) {
      finishOptimisticCreation(creation);
      await refresh().catch(() => undefined);
      throw error;
    }
  }, [beginOptimisticCreation, finishOptimisticCreation, refresh, store]);

  const { splitPaneInTab, resizeSplitInTab, closePaneInTab, splitPane } = usePaneActions({
    activeTabId: activeTab?.id,
    refresh,
    activatePane,
    runPending,
    splitPaneRequest: optimisticSplitPaneRequest,
  });
  const requestClosePaneInTab = useCallback((tabId: string, paneId: string) => {
    if (!mobileViewport.isMobile) {
      void closePaneInTab(tabId, paneId);
      return;
    }
    const snapshot = store.get();
    const pane = snapshot?.workspaces
      .flatMap((workspace) => workspace.tabs)
      .find((tab) => tab.id === tabId)
      ?.panes.find((candidate) => candidate.id === paneId);
    setPendingMobileClose({
      kind: "pane",
      title: pane?.title ?? "this pane",
      sessionCount: 1,
      run: () => closePaneInTab(tabId, paneId),
    });
  }, [closePaneInTab, mobileViewport.isMobile, store]);

  const recordPaneBell = useCallback((paneId: string) => {
    const snapshot = store.get();
    if (!snapshot) return;
    const context = findPaneContextInState(snapshot, paneId);
    if (!context) return;
    const sessionIsCurrent =
      snapshot.activeWorkspaceId === context.workspace.id &&
      context.workspace.activeTabId === context.tab.id;
    if (sessionIsCurrent) return;
    setBellPaneIds((current) => {
      if (current.has(paneId)) return current;
      const next = new Set(current);
      next.add(paneId);
      return next;
    });
  }, [store]);

  // Wrap a mutation with duplicate suppression, visible progress, and a toast
  // on failure. The key can include the target so unrelated work may proceed.
  const guard = <A extends unknown[]>(keyFor: (...args: A) => string, pendingLabel: string, fn: (...args: A) => Promise<void>) => (
    async (...args: A): Promise<void> => {
      await runPending(keyFor(...args), pendingLabel, () => fn(...args));
    }
  );

  const createWorkspace = guard((machineId: string) => `machine:${machineId}:create-workspace`, "Creating workspace...", async (machineId: string) => {
    if (!machineId) return;
    const snapshot = store.get();
    if (!snapshot) return;
    const ids = createClientWorkspaceIds();
    const creation = optimisticWorkspaceCreation(
      snapshot,
      machineId,
      ids,
      activePane?.machineId === machineId ? activePane.cwd : undefined,
    );
    beginOptimisticCreation(creation, `Creating shell on ${machineId}…`);
    try {
      const response = await api.createWorkspace(machineId, activePane?.id, ids);
      finishOptimisticCreation(creation);
      await refresh(response.state);
      activateWorkspaceTab(response.workspace.id, response.workspace.activeTabId, {
        focusTerminal: !mobileViewport.isMobile,
      });
      if (mobileViewport.isMobile) collapseSidebar();
    } catch (error) {
      finishOptimisticCreation(creation);
      await refresh().catch(() => undefined);
      throw error;
    }
  });

  const activateWorkspaceLink = (
    event: React.MouseEvent<HTMLAnchorElement>,
    workspaceId: string,
    tabId: string,
    options: { focusTerminal?: boolean } = {},
  ) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    resumeHibernatedPaneForExplicitActivation(workspaceId, tabId);
    activateWorkspaceTab(workspaceId, tabId, options);
    if (mobileViewport.isMobile) collapseSidebar();
  };

  const activateWorkspaceFromChrome = (workspaceId: string, tabId: string) => {
    // Resume only on explicit activation. A marker that merely appears
    // (the sweeper, another browser) must never type into a pane on its own.
    resumeHibernatedPaneForExplicitActivation(workspaceId, tabId);
    activateWorkspaceTab(workspaceId, tabId, { focusTerminal: true });
    if (mobileViewport.isMobile) collapseSidebar();
  };

  const activateTabFromChrome = (tabId: string) => {
    if (!activeWorkspace) return;
    resumeHibernatedPaneForExplicitActivation(activeWorkspace.id, tabId);
    activateWorkspaceTab(activeWorkspace.id, tabId);
  };

  const copyActiveLink = async () => {
    if (!activeWorkspace || !activeTab) return;
    const url = new URL(workspaceTabPath(activeWorkspace.id, activeTab.id), window.location.origin);
    await writeBrowserClipboard(url.toString());
  };

  const createTab = guard((machineId: string) => `machine:${machineId}:create-tab`, "Creating tab...", async (machineId: string) => {
    if (!activeWorkspace || !machineId) return;
    const snapshot = store.get();
    if (!snapshot) return;
    const ids = createClientTabIds();
    const creation = optimisticTabCreation(
      snapshot,
      activeWorkspace.id,
      machineId,
      ids,
      activePane?.machineId === machineId ? activePane.cwd : undefined,
    );
    if (!creation) return;
    beginOptimisticCreation(creation, `Creating shell on ${machineId}…`);
    try {
      const response = await api.createTab(activeWorkspace.id, machineId, activePane?.id, ids);
      finishOptimisticCreation(creation);
      await refresh(response.state);
      activateWorkspaceTab(activeWorkspace.id, response.tab.id, {
        focusTerminal: !mobileViewport.isMobile,
      });
      if (mobileViewport.isMobile) collapseSidebar();
    } catch (error) {
      finishOptimisticCreation(creation);
      await refresh().catch(() => undefined);
      throw error;
    }
  });

  const closeTabById = guard((workspaceId: string, tabId: string) => `tab:${tabId}:close`, "Closing tab...", async (workspaceId: string, tabId: string) => {
    const response = await api.closeTab(workspaceId, tabId);
    await refresh(response.state);
  });

  const closeWorkspaceById = guard((workspaceId: string) => `workspace:${workspaceId}:close`, "Closing workspace...", async (workspaceId: string) => {
    const response = await api.closeWorkspace(workspaceId);
    await refresh(response.state);
  });

  const revealPendingWorkspace = useCallback((workspaceId: string) => {
    setPendingWorkspaceIds((current) => {
      if (!current.has(workspaceId)) return current;
      const next = new Set(current);
      next.delete(workspaceId);
      return next;
    });
  }, []);

  const undoWorkspaceClose = useCallback(async (workspaceId: string): Promise<void> => {
    const pending = pendingWorkspaceCloses.current.get(workspaceId);
    if (!pending) return;
    pendingWorkspaceCloses.current.delete(workspaceId);
    revealPendingWorkspace(workspaceId);
    dismissToast(pending.toastId);

    await pending.request.catch(() => undefined);
    try {
      const response = await api.cancelWorkspaceClose(workspaceId);
      await refresh(response.state);
      if (response.cancelled && pending.restoreTabId) {
        activateWorkspaceTab(workspaceId, pending.restoreTabId, { replaceHistory: true });
      } else if (!response.cancelled) {
        pushToast("The workspace close deadline had already passed.", "info", {
          status: "closed",
        });
      }
    } catch (error) {
      pushToast(`Undo close failed: ${describeActionError(error)}`);
      void loadBootstrapRef.current();
    }
  }, [activateWorkspaceTab, dismissToast, pushToast, refresh, revealPendingWorkspace]);

  const scheduleWorkspaceClose = useCallback((workspaceId: string): void => {
    if (pendingWorkspaceCloses.current.has(workspaceId)) return;
    const workspace = store.get()?.workspaces.find(
      (candidate) => candidate.id === workspaceId,
    );
    if (!workspace) return;

    setPendingWorkspaceIds((current) => new Set(current).add(workspaceId));
    const request = api.scheduleWorkspaceClose(workspaceId);
    const toastId = pushToast(
      `${workspace.name} hidden. Closing in 10 seconds.`,
      "info",
      {
        action: {
          label: "[U] UNDO",
          accessibleLabel: `Undo close ${workspace.name}`,
          run: () => void undoWorkspaceClose(workspaceId),
        },
        dismissible: false,
        durationMs: WORKSPACE_CLOSE_GRACE_MS,
        status: "pending",
      },
    );
    pendingWorkspaceCloses.current.set(workspaceId, {
      request,
      toastId,
      ...(store.get()?.activeWorkspaceId === workspaceId
        ? { restoreTabId: workspace.activeTabId }
        : {}),
    });

    void request.catch((error) => {
      const pending = pendingWorkspaceCloses.current.get(workspaceId);
      if (!pending || pending.request !== request) return;
      pendingWorkspaceCloses.current.delete(workspaceId);
      revealPendingWorkspace(workspaceId);
      dismissToast(toastId);
      pushToast(`Close workspace failed: ${describeActionError(error)}`);
    });
  }, [dismissToast, pushToast, revealPendingWorkspace, store, undoWorkspaceClose]);

  const closeActiveTab = () => {
    if (!activeWorkspace || !activeTab) return;
    const run = () => closeTabById(activeWorkspace.id, activeTab.id);
    if (!mobileViewport.isMobile) {
      void run();
      return;
    }
    setPendingMobileClose({
      kind: "tab",
      title: activeTab.title,
      sessionCount: activeTab.panes.length,
      run,
    });
  };

  const requestCloseWorkspace = (workspaceId: string, returnFocus?: HTMLElement | null) => {
    const workspace = store.get()?.workspaces.find((candidate) => candidate.id === workspaceId);
    if (!workspace) return;
    const run = () => scheduleWorkspaceClose(workspace.id);
    if (!mobileViewport.isMobile) {
      void run();
      return;
    }
    setPendingMobileClose({
      kind: "workspace",
      title: workspace.name,
      sessionCount: workspace.tabs.reduce((count, tab) => count + tab.panes.length, 0),
      run,
      returnFocus,
    });
  };

  const closeWorkspaceGroup = guard(
    (machineId: string) => `machine:${machineId}:close-workspaces`,
    "Closing agent group...",
    async (machineId: string) => {
      const workspaceIds = (store.get()?.workspaces ?? [])
        .filter((workspace) => workspacePresentationTarget(
          workspace,
          agentActivityByWorkspaceId.get(workspace.id)?.representative,
        ).machineId === machineId)
        .map((workspace) => workspace.id);
      let latestState: BootstrapPayload | undefined;
      try {
        for (const workspaceId of workspaceIds) {
          const response = await api.closeWorkspace(workspaceId);
          latestState = response.state;
        }
      } finally {
        if (latestState) await refresh(latestState);
      }
    },
  );

  const closeActiveWorkspace = () => {
    if (!activeWorkspace) return;
    requestCloseWorkspace(activeWorkspace.id);
  };

  const renameWorkspace = guard(
    (workspaceId: string, _title: string) => `workspace:${workspaceId}:rename`,
    "Renaming workspace...",
    async (workspaceId: string, title: string) => {
      const response = await api.setWorkspaceTitle(workspaceId, title);
      await refresh(response.state);
    },
  );

  const useAutomaticWorkspaceName = guard(
    (workspaceId: string) => `workspace:${workspaceId}:automatic-name`,
    "Using automatic workspace name...",
    async (workspaceId: string) => {
      const response = await api.clearWorkspaceTitle(workspaceId);
      await refresh(response.state);
      pushToast("Workspace name now follows the automatic native name when available.", "info");
    },
  );

  const hibernateWorkspace = guard(
    (workspaceId: string) => `workspace:${workspaceId}:hibernate-agy`,
    "Hibernating agy...",
    async (workspaceId: string) => {
      const workspace = store.get()?.workspaces.find((candidate) => candidate.id === workspaceId);
      if (!workspace) return;
      const targetTab = workspace.tabs.find((candidate) => candidate.id === workspace.activeTabId) ?? workspace.tabs[0];
      const targetPane = targetTab?.panes.find((candidate) => candidate.id === targetTab.activePaneId) ?? targetTab?.panes[0];
      if (!targetPane) return;
      explicitActivationRef.current = null;
      const response = await api.hibernatePaneAgent(targetPane.id);
      if (response.state) await refresh(response.state);
      if (response.hibernated) {
        pushToast("Hibernated agy session. Click this workspace later to resume.", "info");
      } else {
        pushToast(`Cannot hibernate agy: ${describeHibernateRefusal(response.reason, response.detail)}`);
      }
    },
  );

  const resumeWorkspace = guard(
    (workspaceId: string) => `workspace:${workspaceId}:resume-agy`,
    "Resuming agy...",
    async (workspaceId: string) => {
      const workspace = store.get()?.workspaces.find((candidate) => candidate.id === workspaceId);
      if (!workspace) return;
      const activeTabInWorkspace = workspace.tabs.find((candidate) => candidate.id === workspace.activeTabId) ?? workspace.tabs[0];
      const preferredPane = activeTabInWorkspace?.panes.find((candidate) => candidate.id === activeTabInWorkspace.activePaneId);
      const hibernatedPane = preferredPane?.hibernatedAgy
        ? preferredPane
        : workspace.tabs.flatMap((tab) => tab.panes).find((pane) => Boolean(pane.hibernatedAgy));
      if (!hibernatedPane) return;
      const response = await api.resumePaneAgent(hibernatedPane.id);
      if (response.state) await refresh(response.state);
      if (response.resumed) {
        pushToast("Resuming agy session...", "info");
      } else {
        pushToast(`Could not resume agy: ${response.detail || response.reason || "unknown error"}`);
      }
    },
  );

  const renameTab = guard(
    (workspaceId: string, tabId: string, _title: string) => `workspace:${workspaceId}:tab:${tabId}:rename`,
    "Renaming tab...",
    async (workspaceId: string, tabId: string, title: string) => {
      const response = await api.setTabTitle(workspaceId, tabId, title);
      await refresh(response.state);
    },
  );

  const useAutomaticTabName = guard(
    (workspaceId: string, tabId: string) => `workspace:${workspaceId}:tab:${tabId}:automatic-name`,
    "Using automatic tab name...",
    async (workspaceId: string, tabId: string) => {
      const response = await api.clearTabTitle(workspaceId, tabId);
      await refresh(response.state);
      pushToast("Tab name now follows the automatic native name when available.", "info");
    },
  );

  const reorderWorkspace = guard(
    (workspaceId: string, _targetWorkspaceId: string | undefined, _position: WorkspaceReorderPosition) => `workspace:${workspaceId}:reorder`,
    "Reordering workspace...",
    async (workspaceId: string, targetWorkspaceId: string | undefined, position: WorkspaceReorderPosition) => {
      if (workspaceId === targetWorkspaceId) return;
      const current = store.get();
      if (!current || openTuiWorkspaceTree.movesDisabled) return;
      try {
        const response = await api.reorderWorkspace(workspaceId, targetWorkspaceId, position, current.workspaceTreeRevision);
        await refresh(response.state);
      } catch (error) {
        if (error instanceof WorkspaceReorderConflictError) {
          await refresh(error.state);
          pushToast("Workspace tree changed; move canceled.");
          return;
        }
        throw error;
      }
    },
  );

  const sendPaneInput = async (
    paneId: string,
    data: string,
    timelinePrompt?: string,
  ): Promise<void> => {
    try {
      await refresh(
        await api.sendPaneInput(paneId, data, timelinePrompt),
      );
    } catch (nextError) {
      pushToast(`Send input failed: ${describeActionError(nextError)}`);
      throw nextError;
    }
  };

  const handleInsertAnnotatedImage = useCallback(async (blob: Blob): Promise<void> => {
    const workspaceId = activeWorkspaceIdRef.current;
    const tabId = activeTabIdRef.current;
    const paneId = activePaneIdRef.current;
    if (!paneId) {
      throw new Error("No active terminal pane");
    }
    let staged;
    try {
      staged = await api.stagePanePasteImage(paneId, blob);
    } catch (error) {
      const code = error instanceof Error ? error.message : "paste_image_stage_failed";
      const detail =
        code === "paste_image_target_unsupported"
          ? "Active pane does not support image staging"
          : code === "paste_image_pane_not_live"
            ? "Active pane is not connected"
            : code === "paste_image_too_large"
              ? "Annotated image exceeds the 8 MiB limit"
              : describeActionError(error);
      throw new Error(detail);
    }
    let quotedPath: string;
    try {
      quotedPath = quoteStagedImagePath(staged.targetPath);
    } catch (error) {
      await api.discardPanePasteImage(paneId, staged.stageId).catch(() => undefined);
      throw error;
    }
    try {
      await refresh(await api.sendPaneInput(paneId, `${quotedPath} `));
    } catch (error) {
      await api.discardPanePasteImage(paneId, staged.stageId).catch(() => undefined);
      throw new Error(`Failed to send path to pane: ${describeActionError(error)}`);
    }
    if (workspaceId && tabId) {
      requestTerminalFocus(workspaceId, tabId);
    }
  }, [refresh, requestTerminalFocus]);

  const activateWorkspaceAt = (index: number) => {
    if (!state) return;
    const row = displayOrderedWorkspaces[index];
    const workspace = row ? state.workspaces.find((candidate) => candidate.id === row.id) : undefined;
    const tab = workspace?.tabs.find((candidate) => candidate.id === workspace.activeTabId) ?? workspace?.tabs[0];
    if (workspace && tab) {
      resumeHibernatedPaneForExplicitActivation(workspace.id, tab.id);
      activateWorkspaceTab(workspace.id, tab.id);
    }
  };

  const activateWorkspaceRelative = (delta: number) => {
    if (!activeWorkspace || displayOrderedWorkspaces.length === 0) return;
    const current = displayOrderedWorkspaces.findIndex((row) => row.id === activeWorkspace.id);
    if (current === -1) return;
    const next = modulo(current + delta, displayOrderedWorkspaces.length);
    activateWorkspaceAt(next);
  };

  const activateTabAt = (index: number) => {
    if (!activeWorkspace) return;
    const tab = activeWorkspace.tabs[index];
    if (tab) {
      resumeHibernatedPaneForExplicitActivation(activeWorkspace.id, tab.id);
      activateWorkspaceTab(activeWorkspace.id, tab.id);
    }
  };

  const activateTabRelative = (delta: number) => {
    if (!activeWorkspace || !activeTab) return;
    const current = activeWorkspace.tabs.findIndex((tab) => tab.id === activeTab.id);
    if (current === -1) return;
    const next = modulo(current + delta, activeWorkspace.tabs.length);
    activateTabAt(next);
  };

  const focusPaneRelative = async (delta: number) => {
    if (!activeTab) return;
    const paneIds = flattenPaneIds(activeTab.layout);
    const current = paneIds.indexOf(activeTab.activePaneId);
    if (current === -1 || paneIds.length < 2) return;
    const nextPaneId = paneIds[modulo(current + delta, paneIds.length)];
    await activatePaneInTab(activeTab.id, nextPaneId);
  };

  const jumpLatestUnread = async () => {
    const latest = notifications.find((notification) => !notification.read);
    if (!latest) return;
    resumeHibernatedPaneForExplicitActivation(latest.workspaceId, latest.tabId, latest.paneId);
    activateWorkspaceTab(latest.workspaceId, latest.tabId);
    await activatePaneInTab(latest.tabId, latest.paneId);
    if (latest.href && latest.agentInputRequestId) {
      window.history.pushState(null, "", latest.href);
      setAgentInputDeepLink(currentAgentInputDeepLink());
    }
  };

  const openCommandPalette = () => {
    setCommandPaletteQuery("");
    setCommandPaletteOpen(true);
  };

  const activePaneForSplit = activeTab?.panes.find((candidate) => candidate.id === activeTab.activePaneId);
  useKeyboardShortcuts({
    keybindings,
    apple: appleKeybindings,
    modalOpen: !bootComplete || settingsOpen || machineManagerOpen || commandPaletteOpen || Boolean(renameWorkspaceDialog) || Boolean(renameTabDialog) || diagnosticsOpen || codexTasksOpen
      || Boolean(inspectedHostId) || (agentFleetOpen && (!fleetDocked || mobileViewport.isMobile)),
    openCommandPalette,
    openSettings,
    toggleSidebar,
    createWorkspace: () => createWorkspace(targetMachineId),
    createTab: () => createTab(targetMachineId),
    closeActiveTab,
    closeActiveWorkspace,
    splitActivePane: activePaneForSplit
      ? (direction) => splitPane(activePaneForSplit.id, direction)
      : null,
    focusPaneRelative,
    activateWorkspaceRelative,
    activateTabRelative,
    activateWorkspaceAtDigit: state && displayOrderedWorkspaces.length > 0
      ? (digit) => activateWorkspaceAt(digit === 9 ? displayOrderedWorkspaces.length - 1 : digit - 1)
      : null,
    activateTabAtDigit: activeWorkspace
      ? (digit) => activateTabAt(digit === 9 ? activeWorkspace.tabs.length - 1 : digit - 1)
      : null,
    jumpLatestUnread,
  });

  const enableBrowserNotifications = async () => {
    if (!("Notification" in window) || Notification.permission !== "default") return;
    await Notification.requestPermission();
  };

  const markWorkspaceRead = async () => {
    if (!activeWorkspace) return;
    await runPending(`workspace:${activeWorkspace.id}:mark-read`, "Marking notifications read...", async () => {
      await refresh(await api.markWorkspaceNotificationsRead(activeWorkspace.id));
    });
  };

  const requestStream = useCallback(
    (machineId: string, requestId: string, ttlMs: number) => {
      const sent = sendEventSocketMessage({ type: "stream-request", machineId, requestId, ttlMs });
      if (sent) return;
      api
        .requestStream(machineId, requestId, ttlMs)
        .then((response) =>
          store.update((current) => (current ? { ...current, streams: response.streams } : current)),
        )
        .catch(() => undefined);
    },
    [sendEventSocketMessage, store],
  );

  const releaseStream = useCallback(
    (machineId: string, requestId: string) => {
      const sent = sendEventSocketMessage({ type: "stream-release", machineId, requestId });
      if (sent) return;
      api
        .releaseStream(machineId, requestId)
        .then((response) =>
          store.update((current) => (current ? { ...current, streams: response.streams } : current)),
        )
        .catch(() => undefined);
    },
    [sendEventSocketMessage, store],
  );

  const commands = useMemo<PaletteCommand[]>(() => {
    const activePane = activeTab?.panes.find((pane) => pane.id === activeTab.activePaneId);
    const activePaneMachine = activePane ? displayMachines.find((machine) => machine.id === activePane.machineId) : undefined;
    const activePaneCount = activeTab?.panes.length ?? 0;
    const workspaceUnreadCount = activeWorkspace ? unreadByWorkspaceId.get(activeWorkspace.id) ?? 0 : 0;
    const base: PaletteCommand[] = [
      {
        id: "open-settings",
        title: "Open settings",
        subtitle: "Ghostty settings, host aliases, durable session audit",
        section: "System",
        shortcut: shortcutFor("settings.open"),
        run: openSettings,
      },
      {
        id: "audit-sessions",
        title: "Open session audit",
        subtitle: "Review local tmux/screen durable sessions",
        section: "System",
        run: openSettings,
        keywords: ["tmux", "screen", "durable", "orphan", "duplicate"],
      },
      {
        id: "manage-machines",
        title: "Manage machines",
        subtitle: "Add static hosts or manage dynamic registrations",
        section: "System",
        run: openMachineManager,
        keywords: ["hosts", "registry", "ssh", "machines"],
      },
      {
        id: "open-diagnostics",
        title: "Open diagnostics",
        subtitle: "Pane drivers, restart durability, and session health",
        section: "System",
        run: openDiagnostics,
        keywords: ["doctor", "health", "driver", "restart", "reconnect"],
      },
      {
        id: "open-agent-fleet",
        title: "Open agent fleet",
        subtitle: "Runtime, host, state, elapsed time, and latest agent turn",
        section: "View",
        run: () => setAgentFleetOpen(true),
        keywords: ["agents", "delegations", "waiting", "blocked", "control plane"],
      },
      {
        id: "open-codex-tasks",
        title: "Open Codex tasks",
        subtitle: "Browse endpoint-scoped Codex task catalog",
        section: "View",
        run: () => setCodexTasksOpen(true),
        keywords: ["codex", "catalog", "threads", "task"],
      },
      {
        id: "open-activity",
        title: "Open activity",
        subtitle: "Agent events and tracked terminal runs",
        section: "View",
        run: () => setActivityOpen(true),
        keywords: ["timeline", "agent", "runs", "history"],
      },
      {
        id: "open-stream",
        title: `Open stream: ${activeStreamMachine?.name ?? activeStreamMachineId}`,
        subtitle:
          activeStream?.provider === "moonlight-gateway"
            ? activeStream.live
              ? "Moonlight gateway ready"
              : activeStream.reason
                ? "Moonlight upstream offline"
                : "Moonlight gateway offline"
            : activeStream?.live
              ? `${activeStream.viewerCount} viewers`
              : "Waiting for native-agent capture",
        section: "View",
        disabled: !canOpenStream,
        run: () => setStreamOpen(true),
        keywords: ["screen", "display", "webrtc", "pixels", "moonlight", "sunshine"],
      },
      {
        id: "rename-workspace",
        title: "Rename current workspace",
        subtitle: "Set a custom workspace name",
        section: "Actions",
        disabled: !activeWorkspace,
        run: () => {
          if (activeWorkspace) setRenameWorkspaceDialog({ id: activeWorkspace.id, title: activeWorkspace.name });
        },
        keywords: ["name", "title", "sidebar", "agent"],
      },
      {
        id: "automatic-workspace-name",
        title: "Use automatic workspace name",
        subtitle: activeWorkspace
          ? `Current: ${displayTitle(activeWorkspace.name)} — ${automaticNameStatus(activeWorkspace.nameSource)}`
          : "No active workspace",
        section: "Actions",
        disabled: !activeWorkspace,
        run: () => { if (activeWorkspace) void useAutomaticWorkspaceName(activeWorkspace.id); },
        keywords: ["name", "title", "reset", "native"],
      },
      {
        id: "automatic-tab-name",
        title: "Use automatic tab name",
        subtitle: activeTab
          ? `Current: ${displayTitle(activeTab.title)} — ${automaticNameStatus(activeTab.titleSource)}`
          : "No active tab",
        section: "Actions",
        disabled: !activeWorkspace || !activeTab,
        run: () => { if (activeWorkspace && activeTab) void useAutomaticTabName(activeWorkspace.id, activeTab.id); },
        keywords: ["name", "title", "reset", "native"],
      },
      {
        id: "rename-tab",
        title: "Rename current tab",
        subtitle: "Set a custom tab name",
        section: "Actions",
        disabled: !activeWorkspace || !activeTab,
        run: () => {
          if (activeWorkspace && activeTab) setRenameTabDialog({ workspaceId: activeWorkspace.id, tabId: activeTab.id, title: activeTab.title });
        },
        keywords: ["name", "title", "pin", "manual"],
      },
      {
        id: "copy-link",
        title: "Copy active session link",
        subtitle: "Copy a direct link to this tab",
        section: "Actions",
        disabled: !activeWorkspace || !activeTab,
        run: copyActiveLink,
        keywords: ["url", "share", "link"],
      },
      {
        id: "copy-wmux-buffer",
        title: "Copy wmux clipboard buffer",
        subtitle: clipboardState.item
          ? `${formatBytes(utf8ByteLength(clipboardState.item.text))}${clipboardState.status === "blocked" ? " — browser blocked auto-copy" : " from wmux-copy"}`
          : "No active wmux-copy buffer",
        section: "Actions",
        disabled: !clipboardState.item,
        run: copyWmuxClipboard,
        keywords: ["clipboard", "copy", "wclip", "pipe"],
      },
      {
        id: "toggle-sidebar",
        title: sidebarCollapsed ? "Show sidebar" : "Hide sidebar",
        subtitle: "Toggle workspace and host navigation",
        section: "View",
        shortcut: shortcutFor("sidebar.toggle"),
        run: toggleSidebar,
        keywords: ["left", "navigation", "panel"],
      },
      {
        id: "mark-read",
        title: "Mark workspace notifications read",
        subtitle: `${workspaceUnreadCount} unread in current workspace`,
        section: "Actions",
        disabled: workspaceUnreadCount === 0 || !activeWorkspace,
        run: markWorkspaceRead,
        keywords: ["notification", "inbox", "unread"],
      },
      {
        id: "enable-notifications",
        title: "Enable browser notifications",
        subtitle: "Request notification permission",
        section: "System",
        disabled: !("Notification" in window) || Notification.permission !== "default",
        run: enableBrowserNotifications,
        keywords: ["alerts"],
      },
      {
        id: "new-workspace-selected",
        title: `New workspace on ${selectedMachine?.name ?? targetMachineId}`,
        subtitle: "Create a new workspace on the target host",
        section: "Create",
        shortcut: shortcutFor("workspace.new"),
        disabled: !selectedMachine?.reachable,
        run: () => createWorkspace(targetMachineId),
        keywords: ["session"],
      },
      {
        id: "new-tab-selected",
        title: `New tab on ${selectedMachine?.name ?? targetMachineId}`,
        subtitle: "Add a tab to the current workspace",
        section: "Create",
        shortcut: shortcutFor("tab.new"),
        disabled: !selectedMachine?.reachable || !activeWorkspace,
        run: () => createTab(targetMachineId),
        keywords: ["session"],
      },
      {
        id: "split-right",
        title: `Split right on ${activePaneMachine?.name ?? activePane?.machineId ?? "current host"}`,
        subtitle: "Create a pane to the right of the active pane",
        section: "Pane",
        shortcut: shortcutFor("pane.splitRight"),
        disabled: !activePane || !activePaneMachine?.reachable,
        run: () => activePane && splitPane(activePane.id, "vertical"),
        keywords: ["vertical", "pane"],
      },
      {
        id: "split-down",
        title: `Split down on ${activePaneMachine?.name ?? activePane?.machineId ?? "current host"}`,
        subtitle: "Create a pane below the active pane",
        section: "Pane",
        shortcut: shortcutFor("pane.splitDown"),
        disabled: !activePane || !activePaneMachine?.reachable,
        run: () => activePane && splitPane(activePane.id, "horizontal"),
        keywords: ["horizontal", "pane"],
      },
      {
        id: "focus-next-pane",
        title: "Focus next pane",
        section: "Pane",
        disabled: activePaneCount < 2,
        run: () => focusPaneRelative(1),
        keywords: ["navigate"],
      },
      {
        id: "focus-prev-pane",
        title: "Focus previous pane",
        section: "Pane",
        disabled: activePaneCount < 2,
        run: () => focusPaneRelative(-1),
        keywords: ["navigate"],
      },
      {
        id: "rectangular-terminal-selection",
        title: "Rectangular terminal selection",
        subtitle: "Alt/Option+drag; use Ctrl+Alt+drag when a Linux window manager reserves Alt+drag",
        section: "Terminal",
        shortcut: "Alt/Option+Drag",
        disabled: !activeWorkspace || !activeTab || !activePane,
        run: () => {
          if (!activeWorkspace || !activeTab) return;
          requestTerminalFocus(activeWorkspace.id, activeTab.id);
        },
        keywords: ["copy", "column", "block", "mouse", "drag"],
      },
      {
        id: "close-tab",
        title: "Close current tab",
        subtitle: "Close every pane in the current tab",
        section: "Close",
        shortcut: shortcutFor("tab.close"),
        disabled: !activeWorkspace || !activeTab,
        run: closeActiveTab,
      },
      {
        id: "close-workspace",
        title: "Close current workspace",
        subtitle: "Close every tab and pane in the current workspace",
        section: "Close",
        shortcut: shortcutFor("workspace.close"),
        disabled: !state || !activeWorkspace,
        run: closeActiveWorkspace,
      },
      {
        id: "latest-unread",
        title: "Jump to latest unread",
        subtitle: `${unreadNotifications.length} unread notifications`,
        section: "Navigate",
        shortcut: shortcutFor("notification.latestUnread"),
        disabled: unreadNotifications.length === 0,
        run: jumpLatestUnread,
        keywords: ["notification"],
      },
    ];

    const hostCommands = displayMachines.flatMap((machine): PaletteCommand[] => [
      {
        id: `inspect-host:${machine.id}`, title: `Inspect host: ${machine.name}`,
        subtitle: `${machine.host ?? machine.id} / ${machine.reachable ? "online" : "offline"}`,
        section: "Hosts", keywords: [machine.id, machine.host ?? ""],
        run: () => setInspectedHostId(machine.id),
      },
      {
        id: `target-host:${machine.id}`,
        title: `Set target host: ${machine.name}`,
        subtitle: machine.reachable ? machine.kind : machine.reason ?? "Offline",
        section: "Hosts",
        disabled: !machine.reachable,
        run: () => setNewMachineId(machine.id),
        keywords: [machine.id, machine.host ?? ""],
      },
      {
        id: `workspace-host:${machine.id}`,
        title: `New workspace on ${machine.name}`,
        subtitle: machine.reachable ? machine.kind : machine.reason ?? "Offline",
        section: "Hosts",
        disabled: !machine.reachable,
        run: () => createWorkspace(machine.id),
        keywords: [machine.id, machine.host ?? ""],
      },
    ]);

    const workspaceCommands =
      state?.workspaces.flatMap((workspace): PaletteCommand[] => {
        const presentationMachineId = workspacePresentationMachineId(workspace);
        const host = displayWorkspaceHost(
          machineFor(displayMachines, presentationMachineId),
          machineFor(machines, presentationMachineId),
          presentationMachineId,
        );
        const activeWorkspaceTab = workspace.tabs.find((tab) => tab.id === workspace.activeTabId) ?? workspace.tabs[0];
        const workspaceCommand: PaletteCommand[] = activeWorkspaceTab
          ? [
              {
                id: `workspace:${workspace.id}`,
                title: `Open workspace: ${workspace.name}`,
                subtitle: host,
                section: "Workspaces",
                run: () => {
                  resumeHibernatedPaneForExplicitActivation(workspace.id, activeWorkspaceTab.id);
                  activateWorkspaceTab(workspace.id, activeWorkspaceTab.id);
                },
                keywords: [host, workspace.descriptor ?? ""],
              },
            ]
          : [];
        const tabCommands = workspace.tabs.map((tab): PaletteCommand => ({
          id: `tab:${workspace.id}:${tab.id}`,
          title: `Open tab: ${tab.title}`,
          subtitle: workspace.name,
          section: "Tabs",
          run: () => {
            resumeHibernatedPaneForExplicitActivation(workspace.id, tab.id);
            activateWorkspaceTab(workspace.id, tab.id);
          },
          keywords: [host],
        }));
        return [...workspaceCommand, ...tabCommands];
      }) ?? [];

    for (const direction of ["left", "right", "up", "down"] as PaneDirection[]) {
      const next = activeTab ? directionalPane(activeTab.layout, activeTab.activePaneId, direction) : undefined;
      base.push({ id: `focus-pane-${direction}`, title: `Focus pane ${direction}`, section: "Navigate", disabled: !next,
        run: () => { if (next && activeTab) void activatePaneInTab(activeTab.id, next); } });
    }
    base.push({
      id: "pane-zoom", title: zoomedTabId === activeTab?.id ? "Restore split layout" : "Zoom active pane",
      section: "Pane", disabled: !activeTab || activeTab.panes.length < 2,
      run: () => setZoomedTabId(zoomedTabId === activeTab?.id ? null : activeTab?.id ?? null),
      keywords: ["maximize", "restore", "zoom"],
    });
    const orderedBase = mobileViewport.isMobile
      ? [...base].sort((first, second) => mobileCommandSectionPriority(first.section) - mobileCommandSectionPriority(second.section))
      : base;
    const sessions = state ? buildSessionRows(state, displayMachines) : [];
    const openSession = (row: AgentFleetRow) => {
      resumeHibernatedPaneForExplicitActivation(row.workspaceId, row.tabId, row.paneId);
      activateWorkspaceTab(row.workspaceId, row.tabId);
      void activatePaneInTab(row.tabId, row.paneId);
    };
    const sessionCommands: PaletteCommand[] = sessions.map((row) => ({
      id: `session:${row.id}`,
      title: `Open session: ${row.title}`,
      subtitle: `${row.workspaceName} / ${row.machineName} / [${row.state.toUpperCase()}] / ${row.source}`,
      section: "Sessions", disabled: !row.available,
      keywords: [row.runtime, row.cwd ?? "", row.machineName],
      filters: { host: [row.machineId, row.machineName], state: [row.state, row.attentionReason ?? ""], runtime: [row.runtime] },
      run: () => openSession(row),
    }));
    const attention = sessions.filter((row) => row.available && (row.attentionReason || row.state === "waiting"));
    const completions = sessions.filter((row) => row.available && row.state === "completed" && row.unread);
    for (const [id, title, candidates] of [
      ["next-attention", "Next session needing attention", attention],
      ["next-completion", "Next unseen completion", completions],
    ] as const) {
      const next = candidates[(candidates.findIndex((row) => row.paneId === activeTab?.activePaneId) + 1) % candidates.length];
      sessionCommands.unshift({ id, title, section: "Navigate", disabled: !next, run: () => { if (next) openSession(next); } });
    }
    return [...orderedBase, ...sessionCommands, ...hostCommands, ...workspaceCommands];
  }, [
    zoomedTabId,
    activeTab,
    activeWorkspace,
    clipboardState,
    copyWmuxClipboard,
    useAutomaticWorkspaceName,
    useAutomaticTabName,
    requestTerminalFocus,
    resumeHibernatedPaneForExplicitActivation,
    displayMachines,
    machines,
    targetMachineId,
    openSettings,
    openMachineManager,
    openDiagnostics,
    activeStream,
    activeStreamMachine,
    activeStreamMachineId,
    canOpenStream,
    selectedMachine,
    sidebarCollapsed,
    state,
    unreadByWorkspaceId,
    unreadNotifications.length,
    shortcutFor,
    mobileViewport.isMobile,
  ]);

  if (!state && loadError && !authRequired) {
    return (
      <div className="load-state" role="status" aria-live="polite">
        <div className="load-state-card">
          <strong>Reconnecting to wmux</strong>
          <span>The network may still be waking up. Retrying automatically.</span>
          <small>{loadError}</small>
          <button type="button" onClick={() => void loadBootstrap()}>Retry now</button>
        </div>
      </div>
    );
  }
  const appClassName = [
    "app-shell",
    agentFleetOpen && fleetDocked && !mobileViewport.isMobile ? "fleet-docked" : "",
    sidebarCollapsed ? "sidebar-collapsed" : "",
    "open-tui-mode",
    mobileViewport.isMobile ? "mobile-viewport" : "",
    mobileViewport.keyboardOpen ? "mobile-keyboard-open" : "",
  ]
    .filter(Boolean)
    .join(" ");

  // The shell mounts as soon as state is available so terminals attach while
  // the boot overlay still covers the screen. RetroBootScreen must keep a
  // stable position in this fragment; remounting it would restart the boot
  // sequence with a fresh profile mid-transition.
  return (
    <>
    {state && !authRequired ? (
    <ColorSchemeProvider id={settings.colorScheme}>
    <main
      className={appClassName}
      style={appStyle}
      aria-busy={pendingActions.length > 0}
      aria-hidden={!bootComplete || undefined}
    >
      <Toasts toasts={toasts} dismissToast={dismissToast} />
      {pendingActions.length > 0 ? (
        <div className="mutation-status" role="status" aria-live="polite">
          <span aria-hidden="true">[BUSY]</span>
          <span>{pendingActions[pendingActions.length - 1].label}</span>
          {pendingActions.length > 1 ? <span className="mutation-status-count">+{pendingActions.length - 1}</span> : null}
        </div>
      ) : null}
      {!mobileViewport.isMobile ? (
        <OpenTuiSidebar
          targetMachineId={targetMachineId}
          targetMachineName={selectedMachine ? versionedMachineName(selectedMachine) : targetMachineId}
          targetMachineReachable={Boolean(selectedMachine?.reachable)}
          workspaces={openTuiWorkspaces}
          machines={openTuiMachines}
          groupSidebarSessionsByHost={settings.groupSidebarSessionsByHost}
          onTargetMachineChange={setNewMachineId}
          onCreateWorkspace={() => createWorkspace(targetMachineId)}
          onActivateWorkspace={activateWorkspaceFromChrome}
          onReorderWorkspace={reorderWorkspace}
          onToggleWorkspace={toggleWorkspaceCollapsed}
          onToggleFavoriteWorkspace={toggleFavoriteWorkspace}
          onRenameWorkspace={renameWorkspace}
          onUseAutomaticWorkspaceName={useAutomaticWorkspaceName}
          onHibernateWorkspace={hibernateWorkspace}
          onResumeWorkspace={resumeWorkspace}
          onRequestCloseWorkspace={requestCloseWorkspace}
          onRequestCloseWorkspaceGroup={closeWorkspaceGroup}
          movesDisabled={openTuiWorkspaceTree.movesDisabled}
          allWorkspaces={state.workspaces}
        />
      ) : (
        <OpenTuiSidebar
          containerRef={mobileSidebarRef}
          className="mobile-open-tui-sidebar"
          ariaHidden={sidebarCollapsed}
          targetMachineId={targetMachineId}
          targetMachineName={selectedMachine ? versionedMachineName(selectedMachine) : targetMachineId}
          targetMachineReachable={Boolean(selectedMachine?.reachable)}
          workspaces={openTuiWorkspaces}
          machines={openTuiMachines}
          groupSidebarSessionsByHost={settings.groupSidebarSessionsByHost}
          onTargetMachineChange={setNewMachineId}
          onCreateWorkspace={() => createWorkspace(targetMachineId)}
          onActivateWorkspace={activateWorkspaceFromChrome}
          onReorderWorkspace={reorderWorkspace}
          onToggleWorkspace={toggleWorkspaceCollapsed}
          movesDisabled={openTuiWorkspaceTree.movesDisabled}
          pointerReorderDisabled
          workspaceActions
          onRequestCloseWorkspace={requestCloseWorkspace}
          allWorkspaces={state.workspaces}
        >
          {activeWorkspace ? (
            <nav
              className="mobile-session-navigation"
              aria-label={`Sessions in ${activeWorkspace.name}`}
            >
              <div className="mobile-session-navigation-header">
                <span>Sessions</span>
                <button
                  type="button"
                  title={`New tab on ${selectedMachine?.name ?? targetMachineId}`}
                  aria-label={`New tab on ${selectedMachine?.name ?? targetMachineId}`}
                  disabled={!selectedMachine?.reachable}
                  onClick={() => createTab(targetMachineId)}
                >
                  [+]
                </button>
              </div>
              <div className="mobile-tab-navigation">
                {activeWorkspace.tabs.map((tab) => (
                  <a
                    key={tab.id}
                    href={workspaceTabPath(activeWorkspace.id, tab.id)}
                    className={tab.id === activeTab?.id ? "active" : ""}
                    aria-current={tab.id === activeTab?.id ? "page" : undefined}
                    onClick={(event) => activateWorkspaceLink(
                      event,
                      activeWorkspace.id,
                      tab.id,
                    )}
                  >
                    <span aria-hidden="true">[T]</span>
                    <span title={tab.title} aria-label={tab.title}>{displayTitle(tab.title)}</span>
                    {(unreadByTabId.get(tab.id) ?? 0) > 0 ? (
                      <span className="badge">{unreadByTabId.get(tab.id)}</span>
                    ) : null}
                  </a>
                ))}
              </div>
              {activeTab && activeTab.panes.length > 1 ? (
                <div
                  className="mobile-pane-navigation"
                  aria-label={`Panes in ${activeTab.title}`}
                >
                  <span className="mobile-pane-navigation-label">Panes</span>
                  {activeTab.panes.map((pane, index) => {
                    const paneMachine = machineFor(displayMachines, pane.machineId);
                    const paneActive = pane.id === activePane?.id;
                    return (
                      <button
                        key={pane.id}
                        type="button"
                        className={paneActive ? "active" : ""}
                        aria-pressed={paneActive}
                        onClick={() => {
                          activatePaneInTab(activeTab.id, pane.id);
                          collapseSidebar();
                          if (mobileSurfaceMode === "terminal") {
                            requestTerminalFocus(
                              activeWorkspace.id,
                              activeTab.id,
                            );
                          }
                        }}
                      >
                        <span>Pane {index + 1}</span>
                        <strong>{pane.title}</strong>
                        <small>{paneMachine?.name ?? pane.machineId}</small>
                        {(unreadByPaneId.get(pane.id) ?? 0) > 0 ? (
                          <span className="badge">{unreadByPaneId.get(pane.id)}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </nav>
          ) : null}
        </OpenTuiSidebar>
      )}
      <div
        className="sidebar-resizer"
        role="separator"
        aria-label={sidebarCollapsed ? "Show sidebar" : "Resize sidebar"}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={maxSidebarWidth}
        aria-valuenow={sidebarCollapsed ? 0 : sidebarWidth}
        tabIndex={0}
        onPointerDown={startSidebarResize}
        onKeyDown={onSidebarResizerKeyDown}
        onDoubleClick={toggleSidebar}
      >
        <button
          type="button"
          className="sidebar-collapse-button"
          title={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
          aria-label={sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
          aria-expanded={!sidebarCollapsed}
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          onClick={toggleSidebar}
        >
          {sidebarCollapsed ? <PanelLeftOpen size={14} /> : <PanelLeftClose size={14} />}
        </button>
        <GripVertical size={13} className="sidebar-resize-icon" aria-hidden="true" />
      </div>
      {mobileViewport.isMobile ? (
        <>
          {!sidebarCollapsed ? (
            <>
              <button
                type="button"
                className="mobile-sidebar-backdrop"
                aria-label="Close navigation"
                onClick={collapseSidebar}
              />
              <button
                ref={mobileSidebarCloseRef}
                type="button"
                className="mobile-sidebar-close"
                title="Close navigation"
                aria-label="Close navigation"
                aria-controls="wmux-sidebar"
                onClick={collapseSidebar}
              >
                <X size={20} />
              </button>
            </>
          ) : null}
        </>
      ) : null}
      <section className={`workspace ${showMobileModeBar ? "mobile-workspace mobile-open-tui" : ""} ${showMobileAgentSurface ? "mobile-agent-active" : ""}`}>
        {showMobileModeBar ? (
          <OpenTuiMobileChrome
            workspaceName={activeWorkspace?.name ?? "wmux"}
            subtitle={mobileHeaderSubtitle}
            status={mobileHeaderStatus}
            statusLabel={mobileHeaderStatusLabel}
            versionStatus={mobileHeaderVersion?.status}
            versionLabel={mobileHeaderVersion?.label}
            versionDetail={mobileHeaderVersion?.detail}
            serviceConnection={serviceConnection}
            surfaceMode={mobileSurfaceMode}
            navigationOpen={!sidebarCollapsed}
            onToggleNavigation={toggleMobileNavigation}
            onSurfaceModeChange={setMobileSurfaceMode}
          />
        ) : null}
        {!showMobileModeBar ? (
          <OpenTuiTopbar
            tabs={
              activeWorkspace?.tabs.map((tab) => ({
                id: tab.id,
                href: workspaceTabPath(activeWorkspace.id, tab.id),
                title: tab.title,
                displayTitle: displayTitle(tab.title),
                active: tab.id === activeTab?.id,
                unreadCount: unreadByTabId.get(tab.id) ?? 0,
              })) ?? []
            }
            serviceConnection={serviceConnection}
            targetLabel={selectedMachine?.name ?? targetMachineId}
            canCreate={Boolean(selectedMachine?.reachable)}
            canCopyLink={Boolean(activeWorkspace && activeTab)}
            canCopyClipboard={Boolean(clipboardState.item)}
            clipboardAttention={clipboardState.status === "blocked"}
            clipboardTitle={
              clipboardState.item
                ? `${clipboardState.status === "blocked" ? "Click to copy wmux clipboard buffer" : "Copy wmux clipboard buffer"} (${formatBytes(utf8ByteLength(clipboardState.item.text))})`
                : undefined
            }
            canOpenStream={canOpenStream}
            streamLive={Boolean(activeStream?.live)}
            streamViewerCount={activeStream?.viewerCount ?? 0}
            unreadNotifications={unreadNotifications.length}
            canMarkRead={Boolean(activeWorkspace && (unreadByWorkspaceId.get(activeWorkspace.id) ?? 0) > 0)}
            canEnableNotifications={"Notification" in window && Notification.permission === "default"}
            activityOpen={activityOpen}
            onActivateTab={activateTabFromChrome}
            onCreate={() => (activeWorkspace ? createTab(targetMachineId) : createWorkspace(targetMachineId))}
            onOpenCommandPalette={openCommandPalette}
            onOpenSettings={openSettings}
            onToggleActivity={() => setActivityOpen((value) => !value)}
            onOpenStream={() => setStreamOpen(true)}
            onCopyLink={copyActiveLink}
            onCopyClipboard={copyWmuxClipboard}
            onEnableNotifications={enableBrowserNotifications}
            onMarkRead={markWorkspaceRead}
          />
        ) : null}
        {showScopedCredentialBanner ? (
          <div
            className={`scoped-credential-banner is-${scopedCredentialWarning.level}`}
            role={scopedCredentialWarning.level === "warning" ? "status" : "alert"}
          >
            <AlertTriangle size={14} className="scoped-credential-banner-icon" aria-hidden="true" />
            <div className="scoped-credential-banner-copy">
              <strong className="scoped-credential-banner-headline">
                {scopedCredentialWarning.headline}
              </strong>
              <span className="scoped-credential-banner-detail">
                {scopedCredentialWarning.detail}
              </span>
            </div>
            <div className="scoped-credential-banner-actions">
              <button
                type="button"
                className="scoped-credential-banner-action"
                onClick={openSettings}
              >
                Open Settings
              </button>
              <button
                type="button"
                className="scoped-credential-banner-dismiss"
                aria-label="Dismiss credential warning"
                title="Dismiss"
                onClick={() => setDismissedCredentialWarningSig(scopedCredentialWarning.signature)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : null}
        {!showMobileModeBar && activeAgentInputRequests.length > 0 ? (
          <AgentInputRequestShelf
            requests={activeAgentInputRequests}
            onOpenTerminal={() => {
              if (activeWorkspace && activeTab) requestTerminalFocus(activeWorkspace.id, activeTab.id);
            }}
          />
        ) : null}
        {showMobileAgentSurface ? (
          <MobileAgentSurface
            state={state}
            machines={displayMachines}
            workspace={activeWorkspace}
            tab={activeTab}
            pane={activePane}
            onSendInput={sendPaneInput}
            onUploadAttachment={async (paneId, attachment) => (await api.uploadPaneAttachment(paneId, attachment)).attachment}
            onFollowUp={async (sessionId, request) => {
              const result = await api.createAgentFollowUp(sessionId, request);
              await refresh(result.state);
            }}
            onFocusTerminal={() => {
              if (activeWorkspace && activeTab) requestTerminalFocus(activeWorkspace.id, activeTab.id);
              setMobileSurfaceMode("terminal");
            }}
            onOpenActions={openCommandPalette}
          />
        ) : activeTab ? (
          <div
            ref={workspaceStageRef}
            className={`workspace-stage${activePreview ? " has-preview-panel" : ""}${previewResizing ? " preview-resizing" : ""}`}
            style={{ "--wmux-preview-width": `${previewPanelWidth}px` } as CSSProperties}
          >
            <div className="layout-cache">
              <Suspense fallback={null}>
              {mountedTabViews.map((view) => {
                const isActive = view.key === activeTabKey;
                return (
                  <div
                    key={view.key}
                    className={`layout-cache-item ${isActive ? "active" : "hidden"}`}
                    aria-hidden={!isActive}
                  >
                    <LayoutView
                      zoomed={zoomedTabId === view.tab.id}
                      tab={view.tab}
                      viewActive={isActive}
                      inactiveTabStreaming={settings.inactiveTabStreaming}
                      tuiFrameRate={settings.tuiFrameRate}
                      terminalScrollMode={settings.terminalScrollMode}
                      singleClickInternalLinks={settings.singleClickInternalLinks}
                      keybindings={keybindings}
                      appleKeybindings={appleKeybindings}
                      machines={displayMachines}
                      terminalFontFamily={state?.terminalFontFamily ?? DEFAULT_TERMINAL_FONT_FAMILY}
                      terminalFontSize={settings.terminalFontSize}
                      terminalScrollbackRows={persistedSettings.terminalScrollbackRows}
                      unreadByPaneId={unreadByPaneId}
                      mediaByPaneId={mediaByPaneId}
                      focusActivePaneSignal={terminalFocusRequest?.key === view.key ? terminalFocusRequest.token : 0}
                      onActivatePane={activatePaneInTab}
                      onBell={recordPaneBell}
                      onSplit={splitPaneInTab}
                      onResizeSplit={resizeSplitInTab}
                      onClosePane={requestClosePaneInTab}
                      onDismissMedia={dismissMedia}
                      onOpenLink={handleOpenTerminalLink}
                      onResumePaneAgy={triggerAutoResumePane}
                      runsByPaneId={latestRunByPaneId}
                      pendingPaneLabels={pendingPaneLabels}
                    />
                  </div>
                );
              })}
              </Suspense>
            </div>
            {activePreview ? (
              <>
                <div
                  className="preview-panel-resizer"
                  role="separator"
                  aria-label="Resize side panel"
                  aria-orientation="vertical"
                  aria-valuemin={MIN_PREVIEW_PANEL_WIDTH}
                  aria-valuenow={previewPanelWidth}
                  tabIndex={0}
                  title="Drag to resize side panel (double-click to reset)"
                  draggable={false}
                  onDragStart={(event) => event.preventDefault()}
                  onPointerDown={startPreviewResize}
                  onPointerMove={movePreviewResize}
                  onPointerUp={endPreviewResize}
                  onPointerCancel={endPreviewResize}
                  onLostPointerCapture={endPreviewResize}
                  onKeyDown={onPreviewResizerKeyDown}
                  onDoubleClick={resetPreviewWidth}
                >
                  <GripVertical size={13} className="preview-panel-resize-icon" aria-hidden="true" />
                </div>
                <PreviewSidePanel
                  entry={activePreview}
                  draggingResize={previewResizing}
                  canInsertToPane={Boolean(activePane)}
                  onReload={handleReloadActivePreview}
                  onClose={handleCloseActivePreview}
                  onOpenExternal={handleOpenPreviewExternal}
                  onCopyText={handleCopyPreviewText}
                  onOpenLink={handleOpenPreviewPanelLink}
                  onInsertAnnotatedImage={handleInsertAnnotatedImage}
                />
              </>
            ) : null}
          </div>
        ) : (
          <EmptyWorkspaceView
            machines={displayMachines}
            targetId={targetMachineId}
            onTarget={setNewMachineId}
            onCreate={() => createWorkspace(targetMachineId)}
            onNavigate={openCommandPalette}
            onManage={openMachineManager}
          />
        )}
      </section>
      {activityOpen ? (
        !mobileViewport.isMobile ? (
          <OpenTuiActivityPanel
            rows={openTuiActivityRows}
            onClose={() => setActivityOpen(false)}
          />
        ) : (
          <ActivityPanel
            state={state}
            machines={displayMachines}
            onClose={() => setActivityOpen(false)}
          />
        )
      ) : null}
      {mobileViewport.isMobile && pendingMobileClose ? (
        <MobileCloseDialog request={pendingMobileClose} onCancel={dismissMobileClose} />
      ) : null}
      {streamOpen ? (
        <ScreenStreamViewer
          machine={activeStreamMachine}
          stream={activeStream}
          onRequest={requestStream}
          onRelease={releaseStream}
          onClose={() => setStreamOpen(false)}
        />
      ) : null}
      {diagnosticsOpen ? (
        <DiagnosticsModal
          report={doctorReport}
          loading={doctorLoading}
          error={doctorError}
          onRefresh={() => void refreshDiagnostics()}
          onClose={() => setDiagnosticsOpen(false)}
        />
      ) : null}
      {agentFleetOpen ? (
        <AgentFleet
          docked={fleetDocked && !mobileViewport.isMobile}
          onToggleDock={!mobileViewport.isMobile ? () => setFleetDocked((value) => !value) : undefined}
          state={state}
          machines={displayMachines}
          codexReport={doctorReport?.codex}
          codexLoading={doctorLoading}
          onRefreshCodex={() => void refreshDiagnostics()}
          onClose={() => setAgentFleetOpen(false)}
          onOpenSession={(row: AgentFleetRow) => {
            if (!fleetDocked || mobileViewport.isMobile) setAgentFleetOpen(false);
            resumeHibernatedPaneForExplicitActivation(row.workspaceId, row.tabId, row.paneId);
            activateWorkspaceTab(row.workspaceId, row.tabId);
            void activatePaneInTab(row.tabId, row.paneId);
          }}
        />
      ) : null}
      {displayMachines.find((machine) => machine.id === inspectedHostId) ? (
        <HostInspector machine={displayMachines.find((machine) => machine.id === inspectedHostId)!} sessions={sessionRows}
          onClose={() => setInspectedHostId(null)}
          onManage={() => { setInspectedHostId(null); openMachineManager(); }}
          onCreate={() => { if (inspectedHostId) void createWorkspace(inspectedHostId); setInspectedHostId(null); }} />
      ) : null}
      {settingsOpen ? (
        <SettingsModal
          machines={machines}
          settings={persistedSettings}
          keybindings={keybindings}
          appleKeybindings={appleKeybindings}
          defaults={settingsDefaults}
          bootstrapScopedCredentials={state?.scopedCredentials}
          onPreview={setPreviewSettings}
          onSave={updateSettings}
          onCancel={cancelSettings}
          onManageMachines={openMachineManager}
        />
      ) : null}
      {machineManagerOpen ? (
        <MachineManagerModal
          onClose={() => setMachineManagerOpen(false)}
          onState={refresh}
        />
      ) : null}
      {renameWorkspaceDialog ? (
        <TitleRenameDialog
          kind="workspace"
          entityId={renameWorkspaceDialog.id}
          title={renameWorkspaceDialog.title}
          ownership={automaticNameStatus(state.workspaces.find((workspace) => workspace.id === renameWorkspaceDialog.id)?.nameSource)}
          onRename={renameWorkspace}
          onUseAutomaticName={useAutomaticWorkspaceName}
          onClose={() => setRenameWorkspaceDialog(null)}
        />
      ) : null}
      {renameTabDialog ? (
        <TitleRenameDialog
          kind="tab"
          entityId={renameTabDialog.tabId}
          title={renameTabDialog.title}
          ownership={automaticNameStatus(state.workspaces.find((workspace) => workspace.id === renameTabDialog.workspaceId)?.tabs.find((tab) => tab.id === renameTabDialog.tabId)?.titleSource)}
          onRename={(tabId, title) => renameTab(renameTabDialog.workspaceId, tabId, title)}
          onUseAutomaticName={(tabId) => useAutomaticTabName(renameTabDialog.workspaceId, tabId)}
          onClose={() => setRenameTabDialog(null)}
        />
      ) : null}
      {commandPaletteOpen ? (
        !mobileViewport.isMobile ? (
          <OpenTuiCommandPalette
            commands={commands}
            query={commandPaletteQuery}
            onQueryChange={setCommandPaletteQuery}
            onClose={() => setCommandPaletteOpen(false)}
          />
        ) : (
          <CommandPalette
            commands={commands}
            query={commandPaletteQuery}
            onQueryChange={setCommandPaletteQuery}
            onClose={() => setCommandPaletteOpen(false)}
            autoFocus={!mobileViewport.isMobile}
          />
        )
      ) : null}
      {codexTasksOpen ? (
        <CodexTasksModal
          workspaces={state.workspaces}
          onClose={() => setCodexTasksOpen(false)}
          onOpenTarget={(target) => {
            resumeHibernatedPaneForExplicitActivation(target.workspaceId, target.tabId, target.paneId);
            activateWorkspaceTab(target.workspaceId, target.tabId);
            void activatePaneInTab(target.tabId, target.paneId);
            setCodexTasksOpen(false);
          }}
        />
      ) : null}
    </main>
    </ColorSchemeProvider>
    ) : null}
    {!state || !bootComplete || authRequired ? (
      <RetroBootScreen
        authRequired={authRequired}
        isMobile={mobileViewport.isMobile}
        ready={Boolean(state) && !authRequired}
        onAuthenticated={() => void loadBootstrap()}
        onComplete={finishBoot}
      />
    ) : null}
    </>
  );
}

const settleMobileViewportAfterNavigation = (): void => {
  const sync = () => {
    window.scrollTo(0, 0);
    window.dispatchEvent(new Event("resize"));
  };
  window.requestAnimationFrame(sync);
  window.setTimeout(sync, 120);
  window.setTimeout(sync, 320);
};

const paneHasAgentContext = (pane: { title?: string } | undefined, event: AgentActivity | undefined): boolean => {
  if (/\b(codex|claude|prime[ -]agent)\b/i.test(pane?.title ?? "")) return true;
  if (!event) return false;
  const ageMs = Date.now() - Date.parse(event.createdAt);
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 12 * 60 * 60 * 1000;
};

const mobileCommandSectionPriority = (section: string): number => ({
  Pane: 0,
  Create: 1,
  Actions: 2,
  Navigate: 3,
  View: 4,
  System: 5,
  Close: 6,
}[section] ?? 5);

const machineFor = (machines: MachineStatus[], machineId: string): MachineStatus | undefined =>
  machines.find((machine) => machine.id === machineId);

const withMachineAlias = (machine: MachineStatus, settings: WmuxSettings): MachineStatus => {
  const alias = cleanAlias(settings.machineAliases[machine.id] ?? "");
  return alias ? { ...machine, name: alias } : machine;
};

const compactRuntimeVersion = (version: string): string =>
  /^[0-9a-f]{12,}$/i.test(version) ? version.slice(0, 8) : version;

const versionedMachineName = (machine: MachineStatus): string =>
  `${machine.name}@${compactRuntimeVersion(machine.releaseVersion)}`;

const displayWorkspaceDescriptor = (
  descriptor: string | undefined,
  displayMachine: MachineStatus | undefined,
  sourceMachine: MachineStatus | undefined,
  machineId: string,
  affinityMachineId = machineId,
): string => {
  const raw = descriptor?.trim();
  if (!raw) return displayMachine?.name ?? machineId;
  if (raw === machineId || raw === affinityMachineId || raw === sourceMachine?.name || raw === displayMachine?.id) {
    return displayMachine?.name ?? raw;
  }
  return raw;
};

const displayWorkspaceHost = (
  displayMachine: MachineStatus | undefined,
  sourceMachine: MachineStatus | undefined,
  machineId: string,
): string => displayMachine
  ? versionedMachineName(displayMachine)
  : sourceMachine
    ? versionedMachineName(sourceMachine)
    : machineId;

const compactWorkspaceDescription = (value: string | undefined, limit: number): string => {
  const cleaned = stripMarkdown(value ?? "");
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, Math.max(0, limit - 1)).trimEnd()}...`;
};

const stripMarkdown = (value: string): string =>
  value
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^[\s>*+-]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

const workspaceAgentName = (event: AgentActivity): string => event.agent.trim();

const workspaceAgentStatusLabel = (event: AgentActivity): string => `${event.agent} ${event.status}`.trim();

const workspaceAgentSummary = (event: AgentActivity | undefined): string => {
  if (!event?.summary) return "";
  const summary = event.summary.trim();
  return summary.toLowerCase() === workspaceAgentStatusLabel(event).toLowerCase() ? "" : summary;
};

const dedupeAgentDescriptor = (descriptor: string, agentStatusLabel: string | undefined): string => {
  const cleaned = descriptor.trim();
  if (!agentStatusLabel) return cleaned;
  return cleaned.toLowerCase() === agentStatusLabel.trim().toLowerCase() ? "" : cleaned;
};

const latestRunByPane = (runs: TerminalRun[]): Map<string, TerminalRun> => {
  const latest = new Map<string, TerminalRun>();
  for (const run of runs) {
    if (!latest.has(run.paneId)) latest.set(run.paneId, run);
  }
  return latest;
};

const workspaceHasHibernatedAgy = (workspace: Workspace): boolean =>
  workspace.tabs.some((tab) => tab.panes.some((pane) => Boolean(pane.hibernatedAgy)));

const effectiveWorkspaceAgentStatus = (
  workspace: Workspace,
  baseStatus: WorkspaceAgentStatus | undefined,
): WorkspaceAgentStatus | undefined => {
  if (
    workspaceHasHibernatedAgy(workspace)
    && (!baseStatus || baseStatus === "completed" || baseStatus === "updated" || baseStatus === "stale")
  ) {
    return "hibernated";
  }
  return baseStatus;
};

const describeHibernateRefusal = (reason?: string, detail?: string): string => {
  if (detail) return detail;
  switch (reason) {
    case "already_hibernated": return "session is already sleeping";
    case "non_local_machine": return "only local agy sessions can be hibernated";
    case "no_tmux_session": return "no durable tmux session found for this pane";
    case "no_agy_process": return "no running agy process in this pane";
    case "agent_busy": return "agy is currently working or waiting for input";
    case "agent_scheduled": return "agy has an active scheduled task";
    case "active_child_pty": return "agy has a command running in a child PTY";
    case "missing_conversation_id": return "could not verify a resumable conversation ID";
    case "conversation_not_found": return "conversation files were not found on disk";
    case "db_busy": return "agy still has active work or subagents";
    case "active_background_task": return "agy has an active background task";
    case "db_unavailable": return "could not confirm that agy is idle";
    case "process_changed": return "the agy process changed; try again";
    case "resume_in_progress": return "a resume is already in progress";
    default: return reason || "session is not eligible";
  }
};

const workspaceAgentStatusClass = (
  status: string,
  heartbeatActive = false,
): WorkspaceAgentStatus => {
  const lifecycle = agentLifecycleStatus(status);
  return heartbeatActive && ["completed", "updated"].includes(lifecycle)
    ? "heartbeat"
    : lifecycle;
};

const openTuiActivityStatus = (status: string): OpenTuiActivityRow["status"] => {
  const normalized = status.toLowerCase();
  if (["failed", "error", "cancelled", "stopped"].includes(normalized)) return "failed";
  if (["completed", "done", "success"].includes(normalized)) return "completed";
  if (normalized === "waiting") return "waiting";
  if (["running", "started", "working"].includes(normalized)) return "running";
  return "updated";
};

const machineStatusDetail = (machine: MachineStatus): string => {
  const endpoint = machine.endpoint ?? machine.host ?? machine.kind;
  const checked = machine.checkedAt ? `checked ${formatRelativeTime(machine.checkedAt)}` : "";
  const helpers = machine.helperBundleVersion ? `helpers ${machine.helperBundleVersion.slice(0, 8)}` : "";
  return [machine.reachable ? endpoint : machine.reason ?? endpoint, helpers, machine.backendDetail, checked]
    .filter(Boolean)
    .join(" / ");
};

const formatRelativeTime = (iso: string): string => {
  const elapsedMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(elapsedMs)) return "";
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
};

const formatDuration = (startedAt: string, completedAt: string): string => {
  const elapsedMs = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return "unknown";
  if (elapsedMs < 1000) return `${elapsedMs}ms`;
  return `${(elapsedMs / 1000).toFixed(elapsedMs < 10_000 ? 1 : 0)}s`;
};

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).length;

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
};


const mountedTabViewKey = (workspaceId: string, tabId: string): string => `${workspaceId}:${tabId}`;

const sameStringList = (first: string[], second: string[]): boolean =>
  first.length === second.length && first.every((value, index) => value === second[index]);

const describeActionError = (error: unknown): string => {
  if (error instanceof UnauthorizedError) return "access token rejected — reopen the URL with ?token=…";
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 160 ? `${message.slice(0, 157)}…` : message;
};

const activateRouteTarget = (payload: BootstrapPayload): BootstrapPayload =>
  applyClientViewToState(
    payload,
    parseRouteTarget(window.location.pathname),
    loadActiveTabSelections(),
    loadActivePaneSelections(),
  );

const countUnreadBy = (
  notifications: TerminalNotification[],
  field: "paneId" | "tabId" | "workspaceId",
): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const notification of notifications) {
    if (notification.read) continue;
    counts.set(notification[field], (counts.get(notification[field]) ?? 0) + 1);
  }
  return counts;
};

const latestUnreadByWorkspace = (notifications: TerminalNotification[]): Map<string, TerminalNotification> => {
  const latest = new Map<string, TerminalNotification>();
  for (const notification of notifications) {
    if (notification.read || latest.has(notification.workspaceId)) continue;
    latest.set(notification.workspaceId, notification);
  }
  return latest;
};

const bellWorkspaces = (payload: BootstrapPayload | null, paneIds: Set<string>): Set<string> => {
  const workspaceIds = new Set<string>();
  if (!payload || paneIds.size === 0) return workspaceIds;
  for (const workspace of payload.workspaces) {
    for (const tab of workspace.tabs) {
      if (tab.panes.some((pane) => paneIds.has(pane.id))) {
        workspaceIds.add(workspace.id);
        break;
      }
    }
  }
  return workspaceIds;
};

const findPaneContextInState = (payload: BootstrapPayload, paneId: string) => {
  for (const workspace of payload.workspaces) {
    for (const tab of workspace.tabs) {
      const pane = tab.panes.find((candidate) => candidate.id === paneId);
      if (pane) return { workspace, tab, pane };
    }
  }
  return null;
};

const groupMediaByPane = (items: TerminalMedia[]): Map<string, TerminalMedia[]> => {
  const grouped = new Map<string, TerminalMedia[]>();
  for (const item of items) {
    grouped.set(item.paneId, [...(grouped.get(item.paneId) ?? []), item]);
  }
  return grouped;
};

const modulo = (value: number, length: number): number => ((value % length) + length) % length;

const flattenPaneIds = (node: LayoutNode): string[] => {
  if (node.type === "pane") return [node.paneId];
  return [...flattenPaneIds(node.first), ...flattenPaneIds(node.second)];
};
