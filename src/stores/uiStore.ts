import { create } from "zustand";
import { getSetting, setSetting } from "@/services/db/settings";
import { DEFAULT_COLOR_THEME, type ColorThemeId } from "@/constants/themes";
import type { FontFamilyId } from "@/constants/fonts";
import type { DbScheduledEmail } from "@/services/db/scheduledEmails";
import type { AiFailureState } from "@/services/ai/failureMonitor";

type Theme = "light" | "dark" | "system";
type ReadingPanePosition = "right" | "bottom" | "hidden";
type ReadFilter = "all" | "read" | "unread";
/** Tauri event carrying the new `signatureWhiteTransparent` value to every open window. */
export const SIGNATURE_W2A_EVENT = "melo-signature-w2a-changed";
/** Tauri event carrying the new `spellcheckEnabled` to the other windows. */
export const SPELLCHECK_EVENT = "melo-spellcheck-changed";

export type EmailDensity = "compact" | "default" | "spacious";
export type DefaultReplyMode = "reply" | "replyAll";
export type MarkAsReadBehavior = "instant" | "2s" | "manual";
export type FontScale = "small" | "default" | "large" | "xlarge";
export type BackgroundMode = "flat" | "aurora" | "spotlight";
/** Visual style, independent of the accent: "cards" = floating panels + card rows. */
export type UiStyle = "classic" | "cards";

export function isUiStyle(v: unknown): v is UiStyle {
  return v === "classic" || v === "cards";
}
export type ComposerFontFamily = FontFamilyId;
export type AppFontFamily = FontFamilyId;
export type ComposerFontSize =
  | "10px"
  | "12px"
  | "14px"
  | "16px"
  | "18px"
  | "20px"
  | "24px";
export type InboxViewMode = "unified" | "split";
/** How the search bar orders its results. */
export type SearchSort = "relevance" | "date";
export type AccountSyncPhase = "idle" | "syncing" | "error";
export interface AccountSyncState {
  phase: AccountSyncPhase;
  error?: string;
  /** Epoch ms of the last sync that completed without error. */
  lastSyncedAt?: number;
  /**
   * Set by the watchdog when an account hasn't completed a successful sync for
   * far longer than the normal cadence — i.e. it looks silently stuck.
   */
  isStale?: boolean;
  /**
   * Messages the server listed but refused to serve during the last sync
   * (e.g. DavMail body stalls). Non-zero = mailbox not fully mirrored; surfaced
   * as a visible warning so incompleteness is never silent.
   */
  unfetchableCount?: number;
  /**
   * The OAuth refresh token was rejected (invalid_grant — revoked/expired).
   * Sync is dead until the user re-authorizes; surfaced as a prominent banner
   * instead of letting mail silently stop arriving.
   */
  needsReauth?: boolean;
}

export interface SidebarNavItem {
  id: string;
  visible: boolean;
}

interface UIState {
  theme: Theme;
  sidebarCollapsed: boolean;
  contactSidebarVisible: boolean;
  /** When set, the contact sidebar shows this specific contact instead of the
   *  thread's primary sender. Cleared when the sidebar is toggled via the action
   *  bar or when the open thread changes. */
  contactSidebarTarget: { email: string; name: string | null } | null;
  readingPanePosition: ReadingPanePosition;
  readFilter: ReadFilter;
  searchSort: SearchSort;
  emailListWidth: number;
  emailDensity: EmailDensity;
  defaultReplyMode: DefaultReplyMode;
  markAsReadBehavior: MarkAsReadBehavior;
  fontScale: FontScale;
  appFontFamily: AppFontFamily;
  colorTheme: ColorThemeId;
  sendAndArchive: boolean;
  /** Dark theme: make the white of signature images transparent (display only). */
  signatureWhiteTransparent: boolean;
  /** Underline misspelled words in the editors (`spellcheck_enabled`, default on). */
  spellcheckEnabled: boolean;
  /** Show the thread's user labels as chips in the thread list. */
  showThreadLabels: boolean;
  composerFontFamily: ComposerFontFamily;
  composerFontSize: ComposerFontSize;
  inboxViewMode: InboxViewMode;
  taskSidebarVisible: boolean;
  sidebarNavConfig: SidebarNavItem[] | null;
  backgroundMode: BackgroundMode;
  uiStyle: UiStyle;
  isOnline: boolean;
  /** Set by ai/failureMonitor after repeated AI failures while online (banner). */
  aiFailure: AiFailureState | null;
  pendingOpsCount: number;
  isSyncingFolder: string | null;
  accountSyncStatuses: Record<string, AccountSyncState>;
  setTheme: (theme: Theme) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  toggleContactSidebar: () => void;
  setContactSidebarVisible: (visible: boolean) => void;
  /** Open the contact sidebar focused on a specific contact (e.g. clicked in a
   *  message header). */
  openContactSidebar: (email: string, name: string | null) => void;
  setContactSidebarTarget: (target: { email: string; name: string | null } | null) => void;
  setReadingPanePosition: (position: ReadingPanePosition) => void;
  setReadFilter: (filter: ReadFilter) => void;
  setSearchSort: (sort: SearchSort) => void;
  setEmailListWidth: (width: number) => void;
  setEmailDensity: (density: EmailDensity) => void;
  setDefaultReplyMode: (mode: DefaultReplyMode) => void;
  setMarkAsReadBehavior: (behavior: MarkAsReadBehavior) => void;
  setFontScale: (scale: FontScale) => void;
  setAppFontFamily: (family: AppFontFamily) => void;
  setColorTheme: (theme: ColorThemeId) => void;
  setSendAndArchive: (enabled: boolean) => void;
  setSignatureWhiteTransparent: (enabled: boolean) => void;
  setSpellcheckEnabled: (enabled: boolean) => void;
  setShowThreadLabels: (enabled: boolean) => void;
  setComposerFontFamily: (family: ComposerFontFamily) => void;
  setComposerFontSize: (size: ComposerFontSize) => void;
  setInboxViewMode: (mode: InboxViewMode) => void;
  toggleTaskSidebar: () => void;
  setTaskSidebarVisible: (visible: boolean) => void;
  setSidebarNavConfig: (config: SidebarNavItem[]) => void;
  restoreSidebarNavConfig: (config: SidebarNavItem[]) => void;
  setBackgroundMode: (mode: BackgroundMode) => void;
  setUiStyle: (style: UiStyle) => void;
  setOnline: (online: boolean) => void;
  setAiFailure: (failure: AiFailureState | null) => void;
  setPendingOpsCount: (count: number) => void;
  setSyncingFolder: (folder: string | null) => void;
  setAccountSyncPhase: (accountId: string, phase: AccountSyncPhase, error?: string) => void;
  setAccountSyncHealth: (accountId: string, health: { lastSyncedAt?: number; unfetchableCount?: number; isStale?: boolean; needsReauth?: boolean }) => void;
  selectedScheduledEmail: DbScheduledEmail | null;
  setSelectedScheduledEmail: (email: DbScheduledEmail | null) => void;
}

export const useUIStore = create<UIState>((set) => ({
  theme: "system",
  sidebarCollapsed: false,
  contactSidebarVisible: true,
  contactSidebarTarget: null,
  readingPanePosition: "right",
  readFilter: "all",
  searchSort: "date",
  emailListWidth: 320,
  emailDensity: "default",
  defaultReplyMode: "reply",
  markAsReadBehavior: "instant",
  fontScale: "default",
  appFontFamily: "system",
  colorTheme: DEFAULT_COLOR_THEME,
  sendAndArchive: false,
  signatureWhiteTransparent: false,
  spellcheckEnabled: true,
  showThreadLabels: true,
  composerFontFamily: "system",
  composerFontSize: "14px",
  inboxViewMode: "unified",
  taskSidebarVisible: false,
  sidebarNavConfig: null,
  backgroundMode: "flat",
  uiStyle: "classic",
  isOnline: true,
  aiFailure: null,
  pendingOpsCount: 0,
  isSyncingFolder: null,
  accountSyncStatuses: {},
  selectedScheduledEmail: null,

  setTheme: (theme) => set({ theme }),
  toggleSidebar: () =>
    set((state) => {
      const collapsed = !state.sidebarCollapsed;
      setSetting("sidebar_collapsed", String(collapsed)).catch(() => {});
      return { sidebarCollapsed: collapsed };
    }),
  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  toggleContactSidebar: () =>
    set((state) => {
      const visible = !state.contactSidebarVisible;
      setSetting("contact_sidebar_visible", String(visible)).catch(() => {});
      // Toggling via the action bar always shows the thread's primary sender.
      return { contactSidebarVisible: visible, contactSidebarTarget: null };
    }),
  setContactSidebarVisible: (contactSidebarVisible) =>
    set({ contactSidebarVisible }),
  openContactSidebar: (email, name) =>
    set(() => {
      setSetting("contact_sidebar_visible", "true").catch(() => {});
      return { contactSidebarVisible: true, contactSidebarTarget: { email, name } };
    }),
  setContactSidebarTarget: (contactSidebarTarget) => set({ contactSidebarTarget }),
  setReadingPanePosition: (readingPanePosition) => {
    setSetting("reading_pane_position", readingPanePosition).catch(() => {});
    set({ readingPanePosition });
  },
  setReadFilter: (readFilter) => {
    setSetting("read_filter", readFilter).catch(() => {});
    set({ readFilter });
  },
  setSearchSort: (searchSort) => {
    setSetting("search_sort", searchSort).catch(() => {});
    set({ searchSort });
  },
  setEmailListWidth: (emailListWidth) => {
    setSetting("email_list_width", String(emailListWidth)).catch(() => {});
    set({ emailListWidth });
  },
  setEmailDensity: (emailDensity) => {
    setSetting("email_density", emailDensity).catch(() => {});
    set({ emailDensity });
  },
  setDefaultReplyMode: (defaultReplyMode) => {
    setSetting("default_reply_mode", defaultReplyMode).catch(() => {});
    set({ defaultReplyMode });
  },
  setMarkAsReadBehavior: (markAsReadBehavior) => {
    setSetting("mark_as_read_behavior", markAsReadBehavior).catch(() => {});
    set({ markAsReadBehavior });
  },
  setFontScale: (fontScale) => {
    setSetting("font_size", fontScale).catch(() => {});
    set({ fontScale });
  },
  setAppFontFamily: (appFontFamily) => {
    setSetting("app_font_family", appFontFamily).catch(() => {});
    set({ appFontFamily });
  },
  setColorTheme: (colorTheme) => {
    setSetting("color_theme", colorTheme).catch(() => {});
    set({ colorTheme });
  },
  setSendAndArchive: (sendAndArchive) => {
    setSetting("send_and_archive", String(sendAndArchive)).catch(() => {});
    set({ sendAndArchive });
  },
  setSignatureWhiteTransparent: (signatureWhiteTransparent) => {
    setSetting("signature_white_transparent", String(signatureWhiteTransparent)).catch(() => {});
    set({ signatureWhiteTransparent });
    // Thread/composer/preview windows are separate webviews with their own store.
    import("@tauri-apps/api/event")
      .then(({ emit }) => emit(SIGNATURE_W2A_EVENT, signatureWhiteTransparent))
      .catch(() => {
        // Non-Tauri context (tests / browser dev): nothing else to notify.
      });
  },
  setSpellcheckEnabled: (spellcheckEnabled) => {
    setSetting("spellcheck_enabled", String(spellcheckEnabled)).catch(() => {});
    set({ spellcheckEnabled });
    // Open composer/thread windows are separate webviews with their own store.
    import("@tauri-apps/api/event")
      .then(({ emit }) => emit(SPELLCHECK_EVENT, spellcheckEnabled))
      .catch(() => {
        // Non-Tauri context (tests / browser dev): nothing else to notify.
      });
  },
  setShowThreadLabels: (showThreadLabels) => {
    setSetting("show_thread_labels", String(showThreadLabels)).catch(() => {});
    set({ showThreadLabels });
  },
  setComposerFontFamily: (composerFontFamily) => {
    setSetting("composer_font_family", composerFontFamily).catch(() => {});
    set({ composerFontFamily });
  },
  setComposerFontSize: (composerFontSize) => {
    setSetting("composer_font_size", composerFontSize).catch(() => {});
    set({ composerFontSize });
  },
  setInboxViewMode: (inboxViewMode) => {
    setSetting("inbox_view_mode", inboxViewMode).catch(() => {});
    set({ inboxViewMode });
  },
  toggleTaskSidebar: () =>
    set((state) => {
      const visible = !state.taskSidebarVisible;
      setSetting("task_sidebar_visible", String(visible)).catch(() => {});
      return { taskSidebarVisible: visible };
    }),
  setTaskSidebarVisible: (taskSidebarVisible) => set({ taskSidebarVisible }),
  setSidebarNavConfig: (sidebarNavConfig) => {
    setSetting("sidebar_nav_config", JSON.stringify(sidebarNavConfig)).catch(
      () => {},
    );
    set({ sidebarNavConfig });
  },
  restoreSidebarNavConfig: (sidebarNavConfig) => set({ sidebarNavConfig }),
  setBackgroundMode: (backgroundMode) => {
    setSetting("background_mode", backgroundMode).catch(() => {});
    set({ backgroundMode });
  },
  setUiStyle: (uiStyle) => {
    setSetting("ui_style", uiStyle).catch(() => {});
    set({ uiStyle });
  },
  setOnline: (isOnline) => set({ isOnline }),
  setAiFailure: (aiFailure) => set({ aiFailure }),
  setPendingOpsCount: (pendingOpsCount) => set({ pendingOpsCount }),
  setSyncingFolder: (isSyncingFolder) => set({ isSyncingFolder }),
  setSelectedScheduledEmail: (selectedScheduledEmail) => set({ selectedScheduledEmail }),
  setAccountSyncPhase: (accountId, phase, error) =>
    set((state) => ({
      accountSyncStatuses: {
        ...state.accountSyncStatuses,
        // Preserve health fields (lastSyncedAt / unfetchableCount) across phase changes.
        [accountId]: { ...state.accountSyncStatuses[accountId], phase, error },
      },
    })),
  setAccountSyncHealth: (accountId, health) =>
    set((state) => ({
      accountSyncStatuses: {
        ...state.accountSyncStatuses,
        [accountId]: {
          phase: state.accountSyncStatuses[accountId]?.phase ?? "idle",
          ...state.accountSyncStatuses[accountId],
          ...health,
        },
      },
    })),
}));

/** Restore `spellcheck_enabled` into the store at window startup (default on: absent = on). */
export async function restoreSpellcheckSetting(): Promise<void> {
  const saved = await getSetting("spellcheck_enabled");
  useUIStore.setState({ spellcheckEnabled: saved !== "false" });
}
