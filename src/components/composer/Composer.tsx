import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import Image from "@tiptap/extension-image";
import { TextStyle } from "@tiptap/extension-text-style";
import { Color } from "@tiptap/extension-color";
import { FontFamily, FontSize } from "./tiptapExtensions";
import { SpellCheck } from "./spellcheck/SpellCheckExtension";
import { nativeSpellcheckAttr } from "@/services/spellcheck/spellcheckClient";
import { useSpellCheckMenu } from "./spellcheck/useSpellCheckMenu";
import { htmlToHintText } from "./spellcheck/hintText";
import { userPartBoundary } from "./spellcheck/userPart";

import { Clock, X, Pencil, Check } from "lucide-react";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { getPreSendWarnings, type PreSendWarning } from "@/services/composer/preSendCheck";
import { findUnusualAccountForNewMessage, type UnusualAccountWarning } from "@/services/composer/unusualAccountCheck";
import { AddressInput, type AddressInputHandle } from "./AddressInput";
import { EditorToolbar } from "./EditorToolbar";
import { QuoteEditor } from "./QuoteEditor";
import { AiAssistPanel } from "./AiAssistPanel";
import { AttachmentPicker } from "./AttachmentPicker";
import { ScheduleSendDialog } from "./ScheduleSendDialog";
import { SignatureSelector } from "./SignatureSelector";
import { TemplatePicker } from "./TemplatePicker";
import { FromSelector } from "./FromSelector";
import { ComposerAccountSwitcher } from "./ComposerAccountSwitcher";
import { useComposerStore } from "@/stores/composerStore";
import { useAccountStore } from "@/stores/accountStore";
import { useThreadStore } from "@/stores/threadStore";
import { useUIStore, type ComposerFontFamily } from "@/stores/uiStore";
import { FONT_FAMILY_STACKS } from "@/constants/fonts";
import {
  sendEmail,
  archiveThread,
  deleteDraft as deleteDraftAction,
  tombstoneImapDraft,
  purgeDraftFromDb,
} from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { useOutgoingStore } from "@/stores/outgoingStore";
import { applyContactNames, upsertContact } from "@/services/db/contacts";
import { getSetting } from "@/services/db/settings";
import {
  enqueueUndoSend,
  patchOperationParams,
  updateOperationStatus,
  deleteOperation,
} from "@/services/db/pendingOperations";
import { insertScheduledEmail } from "@/services/db/scheduledEmails";
import { getDefaultSignature } from "@/services/db/signatures";
import {
  getAliasesForAccount,
  mapDbAlias,
  type SendAsAlias,
} from "@/services/db/sendAsAliases";
import { getMessagesForThread } from "@/services/db/messages";
import { getSenderPastReplies } from "@/services/ai/writingStyleService";
import { resolveFromAddress } from "@/utils/resolveFromAddress";
import {
  startAutoSave,
  stopAutoSave,
  startDiscard,
  waitForSave,
  saveNow,
  getActiveDraftId,
  getServerDraftId,
  getPreTombstonedDraftId,
  killInFlightServerAppend,
  discardCurrentAccountDraft,
} from "@/services/composer/draftAutoSave";
import {
  getTemplatesForAccount,
  type DbTemplate,
} from "@/services/db/templates";
import { readFileAsBase64 } from "@/utils/fileUtils";
import { interpolateVariables } from "@/utils/templateVariables";
import { sanitizeHtml } from "@/utils/sanitize";
import { wrapSignature, listImageSrcs, markTransparentImages, W2A_FILTER_SVG } from "@/utils/signatureImages";
import { detectTransparentBackground, isKnownTransparent, isLocalImageSrc } from "@/utils/signatureAlpha";
import { t } from "@/i18n";
import { fetchForwardAttachments } from "@/services/email/forwardAttachments";
import { CARD_SURFACE } from "@/constants/uiStyle";

const COMPOSER_FONT_MAP: Record<ComposerFontFamily, string> = FONT_FAMILY_STACKS;

/**
 * Notify the rest of the app that the set of drafts changed (saved or deleted) so
 * the Drafts badge and folder list refresh. Fires a DOM event for the current window
 * and a Tauri event so the main window (a separate WebviewWindow) refreshes too.
 */
function notifyDraftChanged(): void {
  window.dispatchEvent(new Event("melo-badges-refresh"));
  import("@tauri-apps/api/event")
    .then(({ emit }) => emit("melo-draft-changed"))
    .catch(() => {
      // Non-Tauri context (tests / browser dev) — DOM event above is enough.
    });
}

/**
 * Hand the server-side draft delete (IMAP EXPUNGE / Gmail draft delete) to the main
 * window, whose JS context survives this composer window closing. Falls back to an
 * inline delete when no Tauri context is available (tests / browser dev).
 */
async function deleteDraftOnServer(payload: {
  accountId: string;
  draftId: string | null;
  threadId: string | null;
}): Promise<void> {
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit("melo-delete-draft", payload);
  } catch {
    const { deleteDraft, deleteDraftThread } = await import("@/services/emailActions");
    if (payload.draftId) {
      await deleteDraft(payload.accountId, payload.draftId, payload.threadId ?? undefined).catch(() => {});
    } else if (payload.threadId) {
      await deleteDraftThread(payload.accountId, payload.threadId).catch(() => {});
    }
  }
}

export function Composer() {
  const isOpen = useComposerStore((s) => s.isOpen);
  const mode = useComposerStore((s) => s.mode);
  const to = useComposerStore((s) => s.to);
  const cc = useComposerStore((s) => s.cc);
  const bcc = useComposerStore((s) => s.bcc);
  const subject = useComposerStore((s) => s.subject);
  const showCcBcc = useComposerStore((s) => s.showCcBcc);
  const fromEmail = useComposerStore((s) => s.fromEmail);
  const viewMode = useComposerStore((s) => s.viewMode);
  const signatureHtml = useComposerStore((s) => s.signatureHtml);
  const quotedHtml = useComposerStore((s) => s.quotedHtml);
  // Whether the quoted citation is in inline-edit mode (see QuoteEditor). Reset
  // whenever the composer closes so a fresh draft starts with a verbatim quote.
  const [editingQuote, setEditingQuote] = useState(false);
  useEffect(() => {
    if (!isOpen) setEditingQuote(false);
  }, [isOpen]);
  const isSaving = useComposerStore((s) => s.isSaving);
  const isSending = useComposerStore((s) => s.isSending);
  const lastSavedAt = useComposerStore((s) => s.lastSavedAt);
  const closeComposer = useComposerStore((s) => s.closeComposer);
  const setTo = useComposerStore((s) => s.setTo);
  const setCc = useComposerStore((s) => s.setCc);
  const setBcc = useComposerStore((s) => s.setBcc);
  const setSubject = useComposerStore((s) => s.setSubject);
  const setShowCcBcc = useComposerStore((s) => s.setShowCcBcc);
  const setFromEmail = useComposerStore((s) => s.setFromEmail);
  const addAttachment = useComposerStore((s) => s.addAttachment);
  const aiSidebarOpen = useComposerStore((s) => s.aiSidebarOpen);
  const toggleAiSidebar = useComposerStore((s) => s.toggleAiSidebar);
  const threadId = useComposerStore((s) => s.threadId);

  const activeAccountId = useAccountStore((s) => s.activeAccountId);
  const accounts = useAccountStore((s) => s.accounts);
  const defaultAccountId = useAccountStore((s) => s.defaultAccountId);
  const composerAccountId = useComposerStore((s) => s.composerAccountId);
  const setComposerAccountId = useComposerStore((s) => s.setComposerAccountId);
  // In unified/global view both composerAccountId and activeAccountId may be null for a
  // new compose. Fall back to the currently selected thread's account so the message is
  // sent from the right account.
  const selectedThreadAccountId = useThreadStore((s) => {
    if (composerAccountId || activeAccountId) return null;
    const id = s.selectedThreadId;
    return id ? (s.threadMap.get(id)?.accountId ?? null) : null;
  });

  // Last resort (unified inbox, brand-new compose, no thread context): the user's
  // chosen default account, else the first account.
  const fallbackAccountId = defaultAccountId ?? accounts[0]?.id ?? null;
  const effectiveAccountId =
    composerAccountId ?? activeAccountId ?? selectedThreadAccountId ?? fallbackAccountId;
  const activeAccount = accounts.find((a) => a.id === effectiveAccountId);
  const sendingRef = useRef(false);

  // Switching the composer to another account must first discard the draft already
  // persisted to the current account — otherwise it's orphaned on the old account
  // (server Drafts folder + local rows) and re-imported by sync as a "reproducing"
  // ghost draft. After cleanup we start a fresh draft session for the new account.
  const handleSwitchAccount = useCallback(
    async (id: string | null) => {
      if (!id || id === effectiveAccountId) return;
      await discardCurrentAccountDraft();
      const store = useComposerStore.getState();
      store.setDraftId(null);
      store.setLocalDraftId(crypto.randomUUID());
      // New compose: drop the stale thread id so the new account gets its own thread.
      // Reply/forward: keep the original thread id (it belongs to a received message).
      if (store.mode === "new") useComposerStore.setState({ threadId: null });
      setComposerAccountId(id);
    },
    [effectiveAccountId, setComposerAccountId],
  );
  const isDiscardingRef = useRef(false);
  const toInputRef = useRef<AddressInputHandle>(null);
  const ccInputRef = useRef<AddressInputHandle>(null);
  const bccInputRef = useRef<AddressInputHandle>(null);
  const subjectInputRef = useRef<HTMLInputElement>(null);
  const [showSchedule, setShowSchedule] = useState(false);
  const [showCloseDialog, setShowCloseDialog] = useState(false);
  const [preSendWarnings, setPreSendWarnings] = useState<PreSendWarning[]>([]);
  const [unusualAccountWarning, setUnusualAccountWarning] = useState<UnusualAccountWarning | null>(null);
  const pendingSendRef = useRef<(() => void) | null>(null);
  const [pendingScheduledAt, setPendingScheduledAt] = useState<number | null>(null);
  // Shown next to the Send button: a failed schedule or a message that could not be built.
  const [sendError, setSendError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [aliases, setAliases] = useState<SendAsAlias[]>([]);
  const [aiThreadMessages, setAiThreadMessages] = useState<string[]>([]);
  const [aiSenderPastReplies, setAiSenderPastReplies] = useState<string[]>([]);
  const templateShortcutsRef = useRef<DbTemplate[]>([]);
  const dragCounterRef = useRef(0);

  const composerFontFamily = useUIStore((s) => s.composerFontFamily);
  const composerFontSize = useUIStore((s) => s.composerFontSize);
  const signatureWhiteTransparent = useUIStore((s) => s.signatureWhiteTransparent);

  // Signature preview: images whose background is already transparent skip the
  // white → transparent filter (same rule as the reader, SIG_ALPHA_CLASS).
  const [sigAlphaTick, setSigAlphaTick] = useState(0);
  const signaturePreviewBase = useMemo(
    () => (signatureHtml ? sanitizeHtml(signatureHtml) : ""),
    [signatureHtml],
  );
  useEffect(() => {
    if (!signatureWhiteTransparent || !signaturePreviewBase) return;
    let cancelled = false;
    const srcs = listImageSrcs(signaturePreviewBase).filter((src) => isLocalImageSrc(src) && !isKnownTransparent(src));
    if (srcs.length === 0) return;
    Promise.all(srcs.map((src) => detectTransparentBackground(src))).then((res) => {
      if (!cancelled && res.some(Boolean)) setSigAlphaTick((n) => n + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [signaturePreviewBase, signatureWhiteTransparent]);
  const signaturePreviewHtml = useMemo(
    () => (signatureWhiteTransparent ? markTransparentImages(signaturePreviewBase, isKnownTransparent) : signaturePreviewBase),
    // sigAlphaTick: re-read the detection cache once it has answered
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signaturePreviewBase, signatureWhiteTransparent, sigAlphaTick],
  );

  const handleAddressDrop = useCallback(
    (targetFieldId: string, email: string, sourceFieldId: string) => {
      const withoutEmail = (arr: string[]) => arr.filter((a) => a !== email);
      const withEmail = (arr: string[]) => arr.includes(email) ? arr : [...arr, email];
      // Remove from source
      if (sourceFieldId === "to") setTo(withoutEmail(to));
      else if (sourceFieldId === "cc") setCc(withoutEmail(cc));
      else if (sourceFieldId === "bcc") setBcc(withoutEmail(bcc));
      // Add to target (open CC/BCC panel if needed)
      if (targetFieldId === "to") setTo(withEmail(to));
      else if (targetFieldId === "cc") { setShowCcBcc(true); setCc(withEmail(cc)); }
      else if (targetFieldId === "bcc") { setShowCcBcc(true); setBcc(withEmail(bcc)); }
    },
    [to, cc, bcc, setTo, setCc, setBcc],
  );

  // The body the editor is created with, before onUpdate normalises it in the
  // store (getHTML drops the signature / quote wrappers the spell check looks for).
  const initialBodyHtmlRef = useRef(useComposerStore.getState().bodyHtml);
  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: false },
      }),
      Placeholder.configure({
        placeholder: t("composer.placeholder"),
      }),
      Image.configure({
        inline: true,
        allowBase64: true,
      }),
      TextStyle,
      Color,
      FontFamily,
      FontSize,
      // Follows the spellcheck_enabled setting (uiStore) by default.
      SpellCheck.configure({
        getHintText: () => {
          const { mode, quotedHtml: quoted } = useComposerStore.getState();
          return mode === "new" ? null : htmlToHintText(quoted);
        },
        // A reopened draft / edited scheduled mail carries signature + quote in
        // the body: check only the user's part of it (and what is typed later).
        initialUserRangeEnd: (schema) => userPartBoundary(initialBodyHtmlRef.current, schema),
      }),
    ],
    content: useComposerStore.getState().bodyHtml,
    onUpdate: ({ editor: ed }) => {
      useComposerStore.getState().setBodyHtml(ed.getHTML());
      const templates = templateShortcutsRef.current;
      if (templates.length === 0) return;
      const text = ed.state.doc.textContent;
      for (const tmpl of templates) {
        if (!tmpl.shortcut) continue;
        if (text.endsWith(tmpl.shortcut)) {
          const { from } = ed.state.selection;
          const deleteFrom = from - tmpl.shortcut.length;
          if (deleteFrom >= 0) {
            const state = useComposerStore.getState();
            const account = useAccountStore
              .getState()
              .accounts.find(
                (a) => a.id === useAccountStore.getState().activeAccountId,
              );
            interpolateVariables(tmpl.body_html, {
              recipientEmail: state.to[0],
              senderEmail: account?.email,
              senderName: account?.displayName ?? undefined,
              subject: state.subject || undefined,
            }).then((resolved) => {
              ed.chain()
                .deleteRange({ from: deleteFrom, to: from })
                .insertContent(resolved)
                .run();
            });
            if (tmpl.subject && !state.subject) {
              setSubject(tmpl.subject);
            }
          }
          break;
        }
      }
    },
    editorProps: {
      attributes: {
        class:
          "prose prose-sm max-w-none px-4 py-3 min-h-[200px] focus:outline-none text-text-primary",
        // Melo's checker replaces the native one on macOS (no double underline);
        // elsewhere the webview's native checker stays on.
        spellcheck: nativeSpellcheckAttr(),
      },
      handleDrop: (_view, event) => {
        if (event.dataTransfer?.files?.length) return true;
        return false;
      },
    },
  });
  const { menu: spellMenu } = useSpellCheckMenu(editor);


  // Fetch thread messages and sender past replies for AI panel when composing a reply
  useEffect(() => {
    const isReply = mode === "reply" || mode === "replyAll";
    if (!isReply || !threadId || !effectiveAccountId) {
      setAiThreadMessages([]);
      setAiSenderPastReplies([]);
      return;
    }
    let cancelled = false;
    const activeAccount = accounts.find((a) => a.id === effectiveAccountId);
    const accountEmail = activeAccount?.email ?? null;

    getMessagesForThread(effectiveAccountId, threadId)
      .then(async (messages) => {
        if (cancelled) return;
        const formatted = messages.map((msg) => {
          const from = msg.from_name
            ? `${msg.from_name} <${msg.from_address}>`
            : (msg.from_address ?? "Unknown");
          const date = new Date(msg.date).toLocaleDateString("en-US", {
            month: "short",
            day: "numeric",
            year: "numeric",
          });
          const body = (msg.body_text ?? msg.snippet ?? "").trim();
          return `From: ${from}\nDate: ${date}\n\n${body}`;
        });
        if (!cancelled) setAiThreadMessages(formatted);

        // Fetch past replies to the sender for ghostwriter context
        const senderEmail = messages[messages.length - 1]?.from_address ?? null;
        if (senderEmail && accountEmail && senderEmail.toLowerCase() !== accountEmail.toLowerCase()) {
          const pastReplies = await getSenderPastReplies(effectiveAccountId, accountEmail, senderEmail);
          if (!cancelled) setAiSenderPastReplies(pastReplies);
        }
      })
      .catch(() => {
        if (!cancelled) { setAiThreadMessages([]); setAiSenderPastReplies([]); }
      });
    return () => { cancelled = true; };
  }, [mode, threadId, effectiveAccountId, accounts]);

  useEffect(() => {
    if (!isOpen || !effectiveAccountId) return;
    let cancelled = false;
    Promise.all([
      getDefaultSignature(effectiveAccountId),
      getAliasesForAccount(effectiveAccountId),
      getTemplatesForAccount(effectiveAccountId),
    ]).then(([sig, dbAliases, templates]) => {
      if (cancelled) return;
      const store = useComposerStore.getState();
      if (sig) {
        store.setSignatureHtml(sig.body_html);
        store.setSignatureId(sig.id);
      } else {
        store.setSignatureHtml("");
        store.setSignatureId(null);
      }
      const mapped = dbAliases.map(mapDbAlias);
      setAliases(mapped);
      if (!store.fromEmail || store.composerAccountId !== composerAccountId) {
        if (mapped.length > 0) {
          if (
            store.mode === "reply" ||
            store.mode === "replyAll" ||
            store.mode === "forward"
          ) {
            const resolved = resolveFromAddress(
              mapped,
              store.to.join(", "),
              store.cc.join(", "),
            );
            if (resolved) store.setFromEmail(resolved.email);
          } else {
            const defaultAlias =
              mapped.find((a) => a.isDefault) ??
              mapped.find((a) => a.isPrimary) ??
              mapped[0];
            if (defaultAlias) store.setFromEmail(defaultAlias.email);
          }
        } else {
          store.setFromEmail(null);
        }
      }
      if (store.fromEmail && !mapped.some((a) => a.email === store.fromEmail)) {
        store.setFromEmail(null);
      }
      templateShortcutsRef.current = templates.filter((t) => t.shortcut);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, effectiveAccountId, composerAccountId]);

  useEffect(() => {
    if (!isOpen || !effectiveAccountId) return;
    startAutoSave(effectiveAccountId);
    return () => {
      stopAutoSave();
    };
  }, [isOpen, effectiveAccountId]);

  // When forwarding, lazy-fetch the original message's non-inline attachments inside
  // this window so we never need to pass large base64 blobs across the window boundary.
  const forwardSourceMessageId = useComposerStore((s) => s.forwardSourceMessageId);
  const forwardFetchedRef = useRef(false);
  useEffect(() => {
    if (mode !== "forward" || !isOpen || !effectiveAccountId || !forwardSourceMessageId) return;
    if (forwardFetchedRef.current) return;
    forwardFetchedRef.current = true;
    fetchForwardAttachments(effectiveAccountId, forwardSourceMessageId)
      .then((atts) => {
        if (atts.length === 0) return;
        const store = useComposerStore.getState();
        for (const att of atts) store.addAttachment(att);
      })
      .catch((err) => console.error("[Composer] fetchForwardAttachments failed:", err));
    // NOTE: do not reset the ref on cleanup — re-running would duplicate attachments.
  }, [mode, isOpen, effectiveAccountId, forwardSourceMessageId]);

  // For any quoted compose (reply/replyAll/forward), resolve cid: inline image
  // references in the quoted HTML to base64 data URLs so they render in the composer
  // and get embedded correctly in the sent MIME message via emailBuilder.extractInlineImages.
  const setQuotedHtml = useComposerStore((s) => s.setQuotedHtml);
  const cidResolvedRef = useRef(false);
  useEffect(() => {
    const hasCid = !!quotedHtml && /\bcid:/i.test(quotedHtml);
    if (mode === "new" || !isOpen || !effectiveAccountId || !quotedHtml) return;
    if (cidResolvedRef.current) return;
    if (!hasCid) return;
    cidResolvedRef.current = true;
    (async () => {
      // Gather the message IDs whose inline images may be referenced by the quote.
      let ids: string[] = [];
      if (threadId) {
        const { getMessagesForThread } = await import("@/services/db/messages");
        ids = (await getMessagesForThread(effectiveAccountId, threadId)).map((m) => m.id);
      }
      if (forwardSourceMessageId && !ids.includes(forwardSourceMessageId)) {
        ids.push(forwardSourceMessageId);
      }
      if (ids.length === 0) return;
      const { resolveQuoteHtmlCids } = await import("@/services/email/forwardAttachments");
      const resolved = await resolveQuoteHtmlCids(effectiveAccountId, ids, quotedHtml);
      if (resolved !== quotedHtml) setQuotedHtml(resolved);
    })().catch((err) => console.error("[Composer] resolveQuoteHtmlCids failed:", err));
    // NOTE: do not reset the ref on cleanup — the resolved html re-triggers this effect.
  }, [mode, isOpen, effectiveAccountId, threadId, forwardSourceMessageId, quotedHtml, setQuotedHtml]);

  // Listen for window close event to save draft
  useEffect(() => {
    const handleSaveOnClose = async () => {
      // Only save if the composer is actually open
      if (useComposerStore.getState().isOpen) {
        await saveNow();
      }
    };

    // Import tauri-apps/api/event dynamically to avoid build errors if not in Tauri context
    import("@tauri-apps/api/event")
      .then(({ listen }) => {
        const unlisten = listen("melo-save-draft-on-close", handleSaveOnClose);
        return () => {
          unlisten.then((f) => f());
        };
      })
      .catch((err) => {
        console.warn(
          "Tauri event API not available, skipping event listener:",
          err,
        );
      });
  }, []); // Empty dependency array means this runs once on mount

  useEffect(() => {
    // Handle drag and drop for attachments
    if (!isOpen || !editor) return;
    const state = useComposerStore.getState();
    const editorContent = editor.getHTML();
    if (state.bodyHtml !== editorContent && state.bodyHtml !== "") {
      editor.commands.setContent(state.bodyHtml);
    } else if (state.bodyHtml === "" && editorContent !== "") {
      editor.commands.setContent("");
    }
  }, [isOpen, editor]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current++;
    if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current--;
    if (dragCounterRef.current === 0) setIsDragging(false);
  }, []);

  const handleDragOver = useCallback(
    (e: React.DragEvent) => e.preventDefault(),
    [],
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      const files = e.dataTransfer.files;
      // Only intercept if we have actual local files to attach
      if (files && files.length > 0) {
        e.preventDefault();
        e.stopPropagation(); // prevent document-level handler from also opening LocalFilePreview
        dragCounterRef.current = 0;
        setIsDragging(false);
        for (const file of Array.from(files)) {
          const content = await readFileAsBase64(file);
          addAttachment({
            id: crypto.randomUUID(),
            file,
            filename: file.name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            content,
          });
        }
      } else {
        // For remote images/links, let the editor (Tiptap) handle it
        dragCounterRef.current = 0;
        setIsDragging(false);
      }
    },
    [addAttachment],
  );

const getFullHtml = useCallback(() => {
    const editorHtml = editor?.getHTML() ?? "";
    const quotedHtml = useComposerStore.getState().quotedHtml;
    // Tiptap always appends a trailing <p></p>; strip it before joining with
    // the signature or quoted block so no spurious blank line appears in the sent email.
    let html = editorHtml.replace(/(<p[^>]*>\s*<\/p>\s*)+$/, "");
    if (signatureHtml) {
      html = `${html}${wrapSignature(signatureHtml)}`;
    }
    if (quotedHtml) html = `${html}${quotedHtml}`;
    return html;
  }, [editor, signatureHtml]);

  const handleSend = useCallback(async () => {
    if (!effectiveAccountId || !activeAccount || sendingRef.current) return;
    const state = useComposerStore.getState();
    if (state.to.length === 0) return;
    sendingRef.current = true;
    state.setIsSending(true);
    setSendError(null);
    // Building the message can fail (it once overflowed the stack on a 30 MB
    // forward quote). Nothing has been persisted or tombstoned yet, so release
    // the composer and say so — an uncaught throw here left sendingRef set and
    // the Send button dead, with the window stuck on "sending" for good.
    let to: string[], cc: string[], bcc: string[], html: string, raw: string;
    try {
      // Names the user stored for these contacts win over the ones the addresses
      // carried in the replied-to message's headers.
      [to, cc, bcc] = await Promise.all([
        applyContactNames(state.to),
        applyContactNames(state.cc),
        applyContactNames(state.bcc),
      ]);
      html = getFullHtml();
      const senderEmail = state.fromEmail ?? activeAccount.email;
      // fromEmail only stores the alias's bare address (composerStore has no
      // fromName field) — recover the display name from the matching alias, or
      // fall back to the account's own name for the primary address. Without
      // this the outgoing From: header is a bare address even when sending via
      // a named alias, so recipients see no display name at all.
      const senderName =
        aliases.find((a) => a.email === senderEmail)?.displayName ??
        (senderEmail === activeAccount.email ? activeAccount.displayName : null) ??
        null;
      const from = senderName ? `${senderName} <${senderEmail}>` : senderEmail;
      raw = buildRawEmail({
        from,
        to,
        cc: cc.length > 0 ? cc : undefined,
        bcc: bcc.length > 0 ? bcc : undefined,
        subject: state.subject,
        htmlBody: html,
        inReplyTo: state.inReplyToMessageId ?? undefined,
        references: state.references ?? undefined,
        threadId: state.threadId ?? undefined,
        attachments:
          state.attachments.length > 0
            ? state.attachments.map((a) => ({
                filename: a.filename,
                mimeType: a.mimeType,
                content: a.content,
              }))
            : undefined,
      });
    } catch (err) {
      console.error("[Composer] Failed to build the outgoing message:", err);
      sendingRef.current = false;
      useComposerStore.getState().setIsSending(false);
      setSendError(t("composer.sendBuildError"));
      return;
    }
    const delaySetting = await getSetting("undo_send_delay_seconds");
    const delay = parseInt(delaySetting ?? "5", 10) * 1000;

    // Stop the autosave debounce timers NOW, before the undo-send persist below.
    // For attachment-heavy mail that persist pushes many MB through the SQL
    // plugin and can take long enough for the 18s server-autosave debounce to
    // fire mid-send — APPENDing a fresh draft copy that outlives the composer
    // and resurfaces as a phantom draft next to the sent message.
    startDiscard();

    // Persist the outgoing email to SQLite BEFORE tombstoning the draft. From this
    // point on, a composer-window close / app quit / crash during the undo window can
    // never lose the message: the row is promoted to 'pending' and sent by the queue
    // processor if the timer below never fires. Non-fatal on error (test contexts
    // have no DB) — the send then proceeds exactly as before, just without the net.
    let undoOpId: string | null = null;
    try {
      undoOpId = await enqueueUndoSend(
        effectiveAccountId,
        state.threadId ?? crypto.randomUUID(),
        { rawBase64Url: raw, threadId: state.threadId ?? undefined },
        Math.round(delay / 1000),
      );
    } catch (err) {
      console.error("[Composer] Failed to persist undo-send row:", err);
    }
    state.setUndoSendOpId(undoOpId);

    // Wait for any in-flight IMAP autosave (startDiscard above set isDiscarding,
    // so stopAutoSave-style early return can't leave the new UID uncleaned).
    // Cap at 2s: if the IMAP save is still running, isDiscarding=true makes the
    // save tombstone itself on completion.
    await Promise.race([waitForSave(), new Promise<void>((r) => setTimeout(r, 2000))]);
    // If a large server APPEND outlived the 2s cap it is still uploading — this
    // window will close before its continuation can tombstone the new UID, but the
    // Rust APPEND completes regardless. Persist the copy's Message-ID to the draft
    // kill-list NOW (fast SQLite write) so the sync sweep removes the phantom draft
    // when the server copy resurfaces. No-op when nothing is in flight.
    await killInFlightServerAppend(effectiveAccountId).catch(() => {});
    // For IMAP: server UID-based ID (tracked in draftAutoSave module vars).
    // For Gmail: composerStore.draftId (the Gmail draft API ID).
    // Must be captured BEFORE closeComposer() resets the store.
    const currentDraftId = getActiveDraftId();
    // If the in-flight server APPEND (cancelled above via startDiscard) pre-tombstoned a
    // freshly-appended UID, capture it so the main window can EXPUNGE it from the server
    // Drafts folder — otherwise the draft lingers there after the send.
    const preTombstonedDraftId = getPreTombstonedDraftId();

    // Carry the draft-cleanup hints on the persisted row so a send executed by the
    // queue processor (composer died mid-undo) or retried after a failure still
    // removes the draft instead of leaving it stranded. json_patch: the raw is
    // already in the row from enqueueUndoSend — re-writing it here pushed the
    // full MIME payload (MBs with attachments) through IPC a second time.
    if (undoOpId) {
      await patchOperationParams(undoOpId, {
        cleanupDraftId: currentDraftId ?? preTombstonedDraftId ?? undefined,
        cleanupLocalDraftId: state.localDraftId ?? undefined,
      }).catch((err) => console.error("[Composer] Failed to update undo-send params:", err));
    }

    const outgoingId = crypto.randomUUID();
    useOutgoingStore.getState().addEmail({
      id: outgoingId,
      accountId: effectiveAccountId,
      to: [...to],
      cc: [...cc],
      bcc: [...bcc],
      subject: state.subject,
      bodyHtml: html,
      threadId: state.threadId,
      inReplyToMessageId: state.inReplyToMessageId,
      raw,
      status: "undo",
      createdAt: Date.now(),
      timerId: null,
    });

    state.setUndoSendDelaySeconds(Math.round(delay / 1000));
    state.setUndoSendVisible(true);
    const timer = setTimeout(() => {
      void (async () => {
        useOutgoingStore.getState().updateStatus(outgoingId, "sending");
        useComposerStore.getState().setUndoSendVisible(false);
        // Let the toast actually disappear from screen before the emit below:
        // serializing a large raw across IPC blocks this thread for seconds, and
        // a still-painted toast invites an Undo click that can no longer work.
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

        // The undo window is over: the draft is no longer the way back to this
        // mail — the persisted Outgoing row is. Drop it from Drafts NOW instead of
        // when the main window receives the hand-off below: serialising a 10 MB
        // raw across IPC takes long enough that the "sent" mail kept showing in
        // Drafts. Only with the undo row persisted (anti-loss); the main window's
        // purge at hand-off stays as the idempotent backstop.
        if (undoOpId) {
          const draftForPurge = getServerDraftId() ?? currentDraftId;
          if (draftForPurge?.startsWith("imap-")) {
            await tombstoneImapDraft(effectiveAccountId, draftForPurge).catch(() => {});
          }
          await purgeDraftFromDb(
            effectiveAccountId,
            draftForPurge ?? null,
            state.threadId ?? null,
            state.localDraftId ?? null,
          ).catch(() => {});
          notifyDraftChanged();
        }

        // Hand off the actual SMTP send to the main window via Tauri event.
        // The main window's JS context is persistent — it handles SMTP, draft
        // cleanup, archive, and contact upsert while this composer window closes.
        let handedOff = false;
        try {
          const { emit } = await import("@tauri-apps/api/event");
          await emit("melo-execute-send", {
            outgoingId,
            opId: undoOpId,
            accountId: effectiveAccountId,
            raw,
            threadId: state.threadId ?? null,
            currentDraftId: currentDraftId ?? null,
            // localDraftId: stable UUID row to clean up from SQLite after send.
            // For IMAP: the applyLocalDbUpdate deleteDraft path uses is_draft=1 query
            // on the thread to find and remove this row.
            // For Gmail: null (no local row was created).
            localDraftId: state.localDraftId ?? null,
            sendAndArchive: useUIStore.getState().sendAndArchive,
            contacts: [...to, ...cc, ...bcc],
            to: [...to],
            cc: [...cc],
            bcc: [...bcc],
            subject: state.subject,
            bodyHtml: html,
            inReplyToMessageId: state.inReplyToMessageId ?? null,
            // Re-read at fire time: the in-flight APPEND may have completed (and
            // pre-tombstoned its UID) during the undo delay, AFTER the stale
            // capture above — without the fresh read the main window would never
            // learn the UID to EXPUNGE.
            preTombstonedDraftId:
              getPreTombstonedDraftId() ?? preTombstonedDraftId ?? null,
          });
          handedOff = true;
        } catch {
          // Tauri not available (tests / browser preview) — fall back to inline send
        }

        if (handedOff) {
          // Tombstone the IMAP server draft — fast SQLite write (< 50ms) before window dies.
          // currentDraftId is the server UID-based ID for IMAP (or null/Gmail draft ID for Gmail).
          // tombstoneImapDraft is a no-op for non-IMAP IDs.
          const serverDraftId = getServerDraftId();
          if (serverDraftId) {
            await tombstoneImapDraft(effectiveAccountId, serverDraftId);
          } else if (currentDraftId && currentDraftId.startsWith("imap-")) {
            await tombstoneImapDraft(effectiveAccountId, currentDraftId);
          }
          // Main window owns the send from here — close the composer immediately.
          useOutgoingStore.getState().removeEmail(outgoingId);
          sendingRef.current = false;
          useComposerStore.getState().setIsSending(false);
          closeComposer();
        } else {
          // Fallback inline send (non-Tauri contexts only)
          void (async () => {
            try {
              const result = await sendEmail(effectiveAccountId, raw, state.threadId ?? undefined);
              if (undoOpId) {
                if (result.success) {
                  await deleteOperation(undoOpId).catch(() => {});
                } else {
                  await updateOperationStatus(undoOpId, "failed", result.error).catch(() => {});
                }
              }
              if (currentDraftId) {
                await deleteDraftAction(
                  effectiveAccountId,
                  currentDraftId,
                  state.threadId ?? undefined,
                ).catch(() => {});
              }
              if (useUIStore.getState().sendAndArchive && state.threadId) {
                await archiveThread(effectiveAccountId, state.threadId, []).catch(() => {});
              }
              for (const addr of [...to, ...cc, ...bcc])
                await upsertContact(addr, null);
            } catch (err) {
              console.error("Failed to send email:", err);
              if (undoOpId) {
                await updateOperationStatus(undoOpId, "failed", err instanceof Error ? err.message : String(err)).catch(() => {});
              }
            } finally {
              useOutgoingStore.getState().removeEmail(outgoingId);
              sendingRef.current = false;
              useComposerStore.getState().setIsSending(false);
              closeComposer();
            }
          })();
        }
      })();
    }, delay);

    useOutgoingStore.getState().updateTimerId(outgoingId, timer);
    state.setUndoSendTimer(timer);
  }, [effectiveAccountId, activeAccount, closeComposer, getFullHtml]);

  const handleSelectScheduleTime = useCallback((scheduledAt: number) => {
    setPendingScheduledAt(scheduledAt);
    setShowSchedule(false);
  }, []);

  // Gate a send behind a confirmation when the message looks incomplete
  // (no subject, or "attachment" mentioned in the body but nothing attached),
  // or — for brand-new messages only — when the sending account looks like a
  // mistake (findUnusualAccountForNewMessage). Only the user-typed body is
  // inspected for the attachment hint — quoted replies are excluded — so an
  // old "attached" quote never triggers a false warning. If nothing's amiss
  // the action runs immediately.
  const guardedSend = useCallback(
    async (action: () => void) => {
      const state = useComposerStore.getState();
      const warnings = getPreSendWarnings({
        subject: state.subject,
        attachmentCount: state.attachments.length,
        bodyText: editor?.getText() ?? "",
      });
      const unusual = await findUnusualAccountForNewMessage({
        mode: state.mode,
        to: state.to,
        currentAccountId: effectiveAccountId,
      });
      if (warnings.length > 0 || unusual) {
        pendingSendRef.current = action;
        setPreSendWarnings(warnings);
        setUnusualAccountWarning(unusual);
        return;
      }
      action();
    },
    [editor, effectiveAccountId],
  );

  const dismissPreSendWarning = useCallback(() => {
    pendingSendRef.current = null;
    setPreSendWarnings([]);
    setUnusualAccountWarning(null);
  }, []);

  const confirmPreSendWarning = useCallback(() => {
    const action = pendingSendRef.current;
    pendingSendRef.current = null;
    setPreSendWarnings([]);
    setUnusualAccountWarning(null);
    action?.();
  }, []);

  const handleConfirmSchedule = useCallback(async () => {
    if (!effectiveAccountId || !activeAccount || !pendingScheduledAt) return;
    const state = useComposerStore.getState();
    if (state.to.length === 0) return;
    if (sendingRef.current) return;
    // Mark the composer busy up-front: persisting the row (MBs of attachments through
    // the SQL plugin) and flushing the autosave can take seconds, and without this the
    // button stayed idle — the window just sat there with no sign anything happened.
    sendingRef.current = true;
    state.setIsSending(true);
    setSendError(null);
    try {
      const [to, cc, bcc] = await Promise.all([
        applyContactNames(state.to),
        applyContactNames(state.cc),
        applyContactNames(state.bcc),
      ]);
      const html = getFullHtml();
      const scheduledId = await insertScheduledEmail({
        accountId: effectiveAccountId,
        toAddresses: to.join(", "),
        ccAddresses: cc.length > 0 ? cc.join(", ") : null,
        bccAddresses: bcc.length > 0 ? bcc.join(", ") : null,
        subject: state.subject,
        bodyHtml: html,
        replyToMessageId: state.inReplyToMessageId,
        threadId: state.threadId,
        scheduledAt: pendingScheduledAt,
        signatureId: null,
      });
      if (state.attachments.length > 0) {
        const attachmentData = JSON.stringify(
          state.attachments.map((a) => ({
            filename: a.filename,
            mimeType: a.mimeType,
            content: a.content,
          })),
        );
        const { getDb } = await import("@/services/db/connection");
        const db = await getDb();
        await db.execute(
          "UPDATE scheduled_emails SET attachment_paths = $1 WHERE id = $2",
          [attachmentData, scheduledId],
        );
      }
      // Use startDiscard+waitForSave (not stopAutoSave) so any in-flight IMAP
      // saveServer() sees isDiscarding=true and pre-tombstones the new UID before
      // returning. stopAutoSave nullifies currentAccountId immediately, causing
      // getActiveDraftId() to miss the server UID and leaving the draft on IMAP.
      startDiscard();
      await Promise.race([waitForSave(), new Promise<void>((r) => setTimeout(r, 2000))]);
      // Large APPEND still uploading past the 2s cap: persist its Message-ID to
      // the kill-list before this window closes (see handleSend for rationale).
      await killInFlightServerAppend(effectiveAccountId).catch(() => {});
      const serverDraftId = getServerDraftId();
      const activeDraftId = getActiveDraftId();
      // If saveServer() was in-flight during startDiscard(), it pre-tombstoned the
      // newly APPENDed UID (local DB already cleaned) but never EXPUNGEd the server.
      // The handoff below issues the EXPUNGE so the draft doesn't linger.
      const preTombstonedId = getPreTombstonedDraftId();
      const localDraftId = useComposerStore.getState().localDraftId;
      const account = useAccountStore.getState().accounts.find((a) => a.id === effectiveAccountId);
      const isImapAccount = !!account && account.provider !== "gmail_api";

      // Same split as performDelete: the local SQLite purge runs here (fast, always
      // finishes before the window dies), while the server-side EXPUNGE/draft delete is
      // handed to the main window. Awaiting deleteDraft() inline meant an IMAP round
      // trip — on a slow/hung server (DavMail) the composer stayed open for as long as
      // the connection took, with no indication of why.
      if (serverDraftId) {
        await tombstoneImapDraft(effectiveAccountId, serverDraftId).catch(() => {});
      }
      await purgeDraftFromDb(
        effectiveAccountId,
        serverDraftId,
        state.threadId ?? null,
        localDraftId,
      ).catch(() => {});

      const serverTarget =
        serverDraftId ?? preTombstonedId ?? (!isImapAccount ? activeDraftId : null);
      if (serverTarget || (!isImapAccount && state.threadId)) {
        void deleteDraftOnServer({
          accountId: effectiveAccountId,
          draftId: serverTarget,
          threadId: state.threadId ?? null,
        });
      }
      stopAutoSave();
    } catch (err) {
      console.error("Failed to schedule email:", err);
      sendingRef.current = false;
      useComposerStore.getState().setIsSending(false);
      setSendError(t("composer.scheduleSend.error"));
      return;
    }
    notifyDraftChanged();
    setPendingScheduledAt(null);
    closeComposer();
    // Emit a Tauri event so the main window (separate WebviewWindow) can react.
    // The DOM melo-sync-done only fires within the same window context.
    import("@tauri-apps/api/event")
      .then(({ emit }) => emit("melo-scheduled-saved"))
      .catch(() => {
        // Fallback for non-Tauri contexts (tests, browser dev)
        window.dispatchEvent(new Event("melo-sync-done"));
      });
  }, [effectiveAccountId, activeAccount, pendingScheduledAt, closeComposer, getFullHtml]);

  // Delete the draft everywhere and leave no trace on the server or in SQLite.
  // The local DB is purged synchronously BEFORE the window closes (fast SQLite that
  // always finishes), which is what fixes the leftover "zombie" drafts and the stale
  // Drafts badge. The server-side EXPUNGE is handed off to the persistent main window
  // (a network round trip the closing composer window can't be trusted to complete).
  const performDelete = useCallback(async () => {
    if (isDiscardingRef.current) return;
    isDiscardingRef.current = true;

    // 1. Signal discard — cancels both debounce timers and marks isDiscarding=true.
    //    Any in-flight IMAP server save will see this flag and pre-tombstone its new UID.
    startDiscard();
    useComposerStore.getState().setIsSaving(false);

    // 2. Snapshot before closeComposer() resets the store.
    const accountId = effectiveAccountId;
    const preLocalId = useComposerStore.getState().localDraftId; // stable UUID
    const preGmailDraftId = useComposerStore.getState().draftId; // Gmail API draft ID
    const preThreadId = useComposerStore.getState().threadId;
    const account = useAccountStore.getState().accounts.find((a) => a.id === accountId);
    const isImapAccount = !!account && account.provider !== "gmail_api";

    if (!accountId) {
      closeComposer();
      stopAutoSave();
      isDiscardingRef.current = false;
      return;
    }

    try {
      // 3. Let any in-flight server APPEND finish so it self-tombstones its new UID and
      //    getServerDraftId() returns the final coordinates. Usually resolves instantly.
      await Promise.race([waitForSave(), new Promise<void>((r) => setTimeout(r, 2000))]);
      // Large APPEND still uploading past the 2s cap: persist its Message-ID to
      // the kill-list before this window closes (see handleSend for rationale).
      await killInFlightServerAppend(accountId).catch(() => {});
      const serverDraftId = getServerDraftId(); // IMAP UID-based (or null)
      // If saveServer() was in-flight and pre-tombstoned its UID (local DB already
      // cleaned) but never EXPUNGEd the server, capture it here so we still EXPUNGE.
      const preTombstonedId = getPreTombstonedDraftId();

      // 4. Tombstone the IMAP server UID so no sync can ever re-import it.
      if (serverDraftId) {
        await tombstoneImapDraft(accountId, serverDraftId).catch(() => {});
      }

      // 5. Purge the local DB synchronously — message row(s), DRAFT label, and the
      //    thread itself if it becomes empty. This clears the Drafts list + badge.
      await purgeDraftFromDb(
        accountId,
        serverDraftId,
        preThreadId,
        preLocalId,
      ).catch(() => {});

      // 6. Hand off the server-side delete to the main window (it owns the IMAP/Gmail
      //    connection and its JS context survives this window closing). For a pure-local
      //    draft (no server copy yet) there is nothing to expunge.
      const serverTarget = serverDraftId ?? preTombstonedId ?? (!isImapAccount ? preGmailDraftId : null);
      if (serverTarget || (!isImapAccount && preThreadId)) {
        void deleteDraftOnServer({
          accountId,
          draftId: serverTarget,
          threadId: preThreadId,
        });
      }
    } finally {
      // 7. Refresh badges/list, then close.
      notifyDraftChanged();
      closeComposer();
      stopAutoSave();
      isDiscardingRef.current = false;
    }
  }, [effectiveAccountId, closeComposer]);

  // True when nothing worth keeping has been entered (no recipients, subject,
  // body text, or attachments). Used to skip the save/delete prompt on close.
  const isComposerEmpty = useCallback(() => {
    const s = useComposerStore.getState();
    const hasRecipients = s.to.length > 0 || s.cc.length > 0 || s.bcc.length > 0;
    const hasSubject = s.subject.trim().length > 0;
    const hasAttachments = s.attachments.length > 0;
    const bodyText = (editor?.getText() ?? "").trim();
    return !hasRecipients && !hasSubject && !hasAttachments && bodyText.length === 0;
  }, [editor]);

  // Save the draft (local + server) and close. Must NOT call startDiscard — that
  // would abort the in-flight save. saveNow() flushes both autosave tiers.
  const performSaveAndClose = useCallback(async () => {
    if (isDiscardingRef.current) return;
    try {
      await saveNow();
    } catch (err) {
      console.error("[Composer] Save on close failed:", err);
    }
    notifyDraftChanged();
    closeComposer();
    stopAutoSave();
  }, [closeComposer]);

  // Entry point for both the footer button and the window ✕ / Cmd+W. Empty drafts
  // close immediately (deleting any auto-saved trace); otherwise prompt save/delete.
  const requestClose = useCallback(() => {
    if (isDiscardingRef.current) return;
    if (isComposerEmpty()) {
      void performDelete();
      return;
    }
    setShowCloseDialog(true);
  }, [isComposerEmpty, performDelete]);

  // The popped-out composer window intercepts its OS close (✕ / Cmd+W) and asks us
  // to run the same save/delete prompt instead of silently saving.
  useEffect(() => {
    const handler = () => requestClose();
    window.addEventListener("melo-composer-close-requested", handler);
    return () => window.removeEventListener("melo-composer-close-requested", handler);
  }, [requestClose]);

  const isFullpage = viewMode === "fullpage";
  const modeLabel =
    mode === "reply"
      ? t("composer.reply")
      : mode === "replyAll"
        ? t("composer.replyAll")
        : mode === "forward"
          ? t("composer.forward")
          : t("composer.newMessage");
  const savedLabel = isSaving
    ? t("composer.saving")
    : lastSavedAt
      ? t("composer.draftSaved")
      : null;

  // Sync native window title with subject
  useEffect(() => {
    if (!isFullpage) return;
    const title = subject.trim() || modeLabel;
    import("@tauri-apps/api/window")
      // Return the promise so a refusal lands in this catch instead of escaping as
      // an unhandled rejection — once per keystroke in the subject field.
      .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(title))
      .catch((err) => console.error("Failed to set window title", err));
  }, [subject, modeLabel, isFullpage]);

  return (
    <div
      className={`relative flex-1 bg-bg-primary flex flex-col min-h-0 ${CARD_SURFACE} ${isDragging ? "border-accent border-2 cards:border cards:ring-2 cards:ring-inset cards:ring-accent" : "border-transparent"} ${isFullpage ? "pt-7 cards:pt-0" : ""}`}
      onDragEnter={handleDragEnter}
      onDragLeave={handleDragLeave}
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {isDragging && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-accent/10 rounded-lg pointer-events-none cards:rounded-(--card-radius)">
          <span className="text-sm font-medium text-accent">
            {t("composer.dropFiles")}
          </span>
        </div>
      )}

      {/* Top Header Title (Centered next to macOS traffic lights) */}
      {isFullpage && (
        <div
          data-tauri-drag-region
          className="absolute top-0 left-0 right-0 h-10 flex items-center justify-center z-10 cursor-default cards:-top-[32px] cards:h-[32px]"
        >
          <span className="text-[12px] font-semibold text-accent truncate max-w-[50%] pointer-events-none">
            {subject.trim() || modeLabel}
          </span>
        </div>
      )}

      {/* Address fields */}
      <div className="px-3 py-2 space-y-1.5 border-b border-border-secondary shrink-0">
        <AddressInput
          ref={toInputRef}
          label={t("composer.to")}
          fieldId="to"
          addresses={to}
          onChange={setTo}
          onTabNext={() => showCcBcc ? ccInputRef.current?.focus() : subjectInputRef.current?.focus()}
          onExternalDrop={(email, src) => handleAddressDrop("to", email, src)}
        />
        {showCcBcc ? (
          <>
            <AddressInput
              ref={ccInputRef}
              label={t("composer.cc")}
              fieldId="cc"
              addresses={cc}
              onChange={setCc}
              onTabNext={() => bccInputRef.current?.focus()}
              onExternalDrop={(email, src) => handleAddressDrop("cc", email, src)}
            />
            <AddressInput
              ref={bccInputRef}
              label={t("composer.bcc")}
              fieldId="bcc"
              addresses={bcc}
              onChange={setBcc}
              onTabNext={() => subjectInputRef.current?.focus()}
              onExternalDrop={(email, src) => handleAddressDrop("bcc", email, src)}
            />
          </>
        ) : (
          <div className="flex items-center gap-2 ml-14">
            <button
              onClick={() => setShowCcBcc(true)}
              className="text-xs text-accent hover:text-accent-hover"
            >
              {t("composer.ccBcc")}
            </button>
          </div>
        )}

        {/* From line with selector */}
        <div className="flex items-center gap-2 pt-0.5">
          <span className="text-xs text-text-tertiary w-12 shrink-0">{t("composer.from")}</span>
          <div className="flex items-center gap-2">
            <FromSelector
              aliases={aliases}
              selectedEmail={fromEmail ?? activeAccount?.email ?? ""}
              onChange={(alias) => setFromEmail(alias.email)}
            />
            {accounts.length > 1 && (
              <ComposerAccountSwitcher
                accounts={accounts}
                currentAccountId={effectiveAccountId}
                onSwitch={(id) => void handleSwitchAccount(id)}
              />
            )}
          </div>
        </div>
      </div>

      {/* Subject */}
      <div className="px-3 py-1.5 border-b border-border-secondary shrink-0">
        <div className="flex items-center gap-2">
          <span className="text-xs text-text-tertiary w-12 shrink-0">Sub</span>
          <input
            ref={subjectInputRef}
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Tab") { e.preventDefault(); editor?.commands.focus(); } }}
            placeholder={t("composer.subject")}
            className="flex-1 bg-transparent text-sm text-text-primary outline-none placeholder:text-text-tertiary"
          />
        </div>
      </div>

<EditorToolbar
         editor={editor}
         onToggleAiAssist={toggleAiSidebar}
         aiAssistOpen={aiSidebarOpen}
         className="shrink-0"
       />

{/* Scrollable area — editor, signature, and quote */}
        <div className="flex-1 flex flex-row overflow-hidden min-h-0">
          <div className="flex-1 overflow-y-auto min-w-0 flex flex-col">
            <div
              style={{
                "--composer-font": COMPOSER_FONT_MAP[composerFontFamily],
                "--composer-size": composerFontSize,
              } as React.CSSProperties}
            >
              <EditorContent editor={editor} />
              {spellMenu}
            </div>
            {signatureHtml && (
              <div className="px-4 py-2 border-t border-border-secondary text-xs text-text-tertiary">
                {/* Dark theme only (`.dark .melo-w2a img` in globals.css): white → transparent, display only */}
                {signatureWhiteTransparent && (
                  <span dangerouslySetInnerHTML={{ __html: W2A_FILTER_SVG }} />
                )}
                <div
                  className={signatureWhiteTransparent ? "melo-w2a" : undefined}
                  dangerouslySetInnerHTML={{ __html: signaturePreviewHtml }}
                />
              </div>
            )}
            {quotedHtml && (
              <div className="border-t border-border-secondary">
                <div className="flex items-center justify-between px-4 py-1 text-[11px] text-text-tertiary">
                  <span>{t("composer.quotedText")}</span>
                  <button
                    type="button"
                    onClick={() => setEditingQuote((v) => !v)}
                    title={editingQuote ? t("composer.doneEditingQuote") : t("composer.editQuote")}
                    className={`flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-bg-hover transition-colors ${
                      editingQuote ? "text-accent font-medium" : "text-text-secondary"
                    }`}
                  >
                    {editingQuote ? <Check size={12} /> : <Pencil size={12} />}
                    {editingQuote ? t("composer.doneEditingQuote") : t("composer.editQuote")}
                  </button>
                </div>
                {editingQuote ? (
                  <QuoteEditor initialHtml={quotedHtml} onChange={setQuotedHtml} />
                ) : (
                  <div className="px-4 py-2 text-xs text-text-tertiary">
                    <div dangerouslySetInnerHTML={{ __html: quotedHtml }} />
                  </div>
                )}
              </div>
            )}
          </div>
         {aiSidebarOpen && (
           <div className="w-96 shrink-0 border-l border-border-secondary bg-bg-secondary overflow-hidden">
             <AiAssistPanel
               editor={editor}
               isReplyMode={mode === "reply" || mode === "replyAll"}
               threadMessages={aiThreadMessages.length > 0 ? aiThreadMessages : undefined}
               senderPastReplies={aiSenderPastReplies.length > 0 ? aiSenderPastReplies : undefined}
             />
           </div>
         )}
       </div>

      <div className="border-t border-border-secondary shrink-0">
        <AttachmentPicker
          endSlot={pendingScheduledAt ? (
            <span className="flex items-center gap-1.5 text-xs font-medium text-accent">
              <Clock size={12} className="shrink-0" />
              {t("composer.scheduledForAt", {
                date: new Date(pendingScheduledAt * 1000).toLocaleDateString(undefined, {
                  weekday: "short",
                  day: "2-digit",
                  month: "2-digit",
                  year: "numeric",
                }),
                time: new Date(pendingScheduledAt * 1000).toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                }),
              })}
            </span>
          ) : undefined}
        />
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between px-4 py-2.5 border-t border-border-primary bg-bg-secondary shrink-0 cards:rounded-b-(--card-radius)">
        <div className="flex items-center gap-3">
          {savedLabel && (
            <span
              className={`text-xs text-text-tertiary italic transition-opacity duration-200 ${isSaving ? "animate-pulse" : ""} shrink-0`}
            >
              {savedLabel}
            </span>
          )}
          <SignatureSelector />
          <TemplatePicker editor={editor} />
        </div>
        <div className="flex items-end gap-2">
          <Button
            variant="secondary"
            onClick={requestClose}
            disabled={isSending}
          >
            {t("composer.discard")}
          </Button>
          <div className="flex flex-col items-end gap-1">
            {sendError && (
              <span className="text-xs text-danger">{sendError}</span>
            )}
            <div className="flex items-center">
              <button
                onClick={() => void guardedSend(pendingScheduledAt ? handleConfirmSchedule : handleSend)}
                disabled={to.length === 0 || isSending}
                className="px-4 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-l-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSending
                  ? pendingScheduledAt
                    ? t("composer.scheduleSend.scheduling")
                    : t("composer.sending")
                  : pendingScheduledAt
                    ? t("composer.scheduleSend.submitLabel")
                    : t("composer.send")}
              </button>
              <button
                onClick={pendingScheduledAt ? () => setPendingScheduledAt(null) : () => setShowSchedule(true)}
                disabled={to.length === 0 || isSending}
                className="px-2 py-1.5 text-white bg-accent hover:bg-accent-hover border-l border-white/20 rounded-r-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                title={pendingScheduledAt ? t("composer.cancelScheduledSend") : t("composer.scheduleSend.title")}
              >
                {pendingScheduledAt ? <X size={12} /> : <Clock size={12} />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {showSchedule && (
        <ScheduleSendDialog
          onSchedule={handleSelectScheduleTime}
          onClose={() => setShowSchedule(false)}
        />
      )}

      <ConfirmDialog
        isOpen={preSendWarnings.length > 0 || unusualAccountWarning !== null}
        onClose={dismissPreSendWarning}
        onConfirm={confirmPreSendWarning}
        title={t("composer.preSend.title")}
        message={
          <ul className="list-disc pl-4 space-y-1">
            {preSendWarnings.map((w) => (
              <li key={w}>{t(`composer.preSend.${w}`)}</li>
            ))}
            {unusualAccountWarning && (
              <li key="unusualAccount">
                {t("composer.preSend.unusualAccount", {
                  domain: unusualAccountWarning.domain,
                  account:
                    accounts.find((a) => a.id === unusualAccountWarning.usualAccountId)?.label ??
                    accounts.find((a) => a.id === unusualAccountWarning.usualAccountId)?.displayName ??
                    accounts.find((a) => a.id === unusualAccountWarning.usualAccountId)?.email ??
                    "",
                })}
              </li>
            )}
          </ul>
        }
        confirmLabel={t("composer.preSend.sendAnyway")}
        cancelLabel={t("composer.preSend.goBack")}
        variant={unusualAccountWarning ? "danger" : "primary"}
      />

      <Modal
        isOpen={showCloseDialog}
        onClose={() => setShowCloseDialog(false)}
        title={t("composer.closeDialog.title")}
        width="w-96"
      >
        <div className="p-4">
          <p className="text-sm text-text-secondary mb-4">
            {t("composer.closeDialog.message")}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setShowCloseDialog(false)}>
              {t("composer.closeDialog.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                setShowCloseDialog(false);
                void performDelete();
              }}
            >
              {t("composer.closeDialog.delete")}
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setShowCloseDialog(false);
                void performSaveAndClose();
              }}
            >
              {t("composer.closeDialog.save")}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
