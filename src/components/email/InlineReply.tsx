import { useState, useCallback, useEffect, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Reply, ReplyAll, Forward, Send, Maximize2, RotateCcw, X, Loader2 } from "lucide-react";
import { t } from "@/i18n";
import { useAccountStore } from "@/stores/accountStore";
import { useComposerStore } from "@/stores/composerStore";
import { useUIStore } from "@/stores/uiStore";
import { sendEmail, archiveThread } from "@/services/emailActions";
import { buildRawEmail } from "@/utils/emailBuilder";
import { buildReplyAllRecipients, buildReplyRecipients } from "@/utils/emailUtils";
import { applyContactNames, upsertContact } from "@/services/db/contacts";
import { getSetting } from "@/services/db/settings";
import { getDefaultSignature } from "@/services/db/signatures";
import {
  isAutoDraftEnabled,
  generateAutoDraft,
  regenerateAutoDraft,
  type AutoDraftMode,
} from "@/services/ai/writingStyleService";
import type { DbMessage } from "@/services/db/messages";
import type { Thread } from "@/stores/threadStore";
import { SpellCheck } from "@/components/composer/spellcheck/SpellCheckExtension";
import { nativeSpellcheckAttr } from "@/services/spellcheck/spellcheckClient";
import { useSpellCheckMenu } from "@/components/composer/spellcheck/useSpellCheckMenu";
import { htmlToHintText } from "@/components/composer/spellcheck/hintText";

type ReplyMode = "reply" | "replyAll" | "forward";

interface InlineReplyProps {
  thread: Thread;
  messages: DbMessage[];
  accountId: string;
  noReply?: boolean;
  onSent: () => void;
  /**
   * Open the full composer to forward a message. Forwarding always routes here
   * because it needs a recipient field, the quoted body, and the original
   * attachments — none of which the inline bar provides. `msg` is the message
   * to forward (the thread's last message when triggered from the inline bar).
   */
  onForward: (msg: DbMessage) => void;
}

export function InlineReply({ thread, messages, accountId, noReply, onSent, onForward }: InlineReplyProps) {
  const [mode, setMode] = useState<ReplyMode | null>(null);
  const [sending, setSending] = useState(false);
  const [signatureHtml, setSignatureHtml] = useState("");
  const [autoDraftLoading, setAutoDraftLoading] = useState(false);
  const [hasAutoDraft, setHasAutoDraft] = useState(false);
  const accounts = useAccountStore((s) => s.accounts);
  const activeAccount = accounts.find((a) => a.id === accountId);
  const openComposer = useComposerStore((s) => s.openComposer);
  const containerRef = useRef<HTMLDivElement>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoDraftAbortRef = useRef(false);

  const lastMessage = messages[messages.length - 1];
  // Read by the spell checker's language hint, once per editor instance.
  const lastMessageRef = useRef(lastMessage);
  lastMessageRef.current = lastMessage;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({ heading: false, link: { openOnClick: false } }),
      Placeholder.configure({
        placeholder: t("email.inlineReply.reply") + "...",
      }),
      SpellCheck.configure({
        getHintText: () => {
          const msg = lastMessageRef.current;
          if (!msg) return null;
          return msg.body_text?.trim() || htmlToHintText(msg.body_html) || msg.snippet?.trim() || null;
        },
      }),
    ],
    content: "",
    editorProps: {
      attributes: {
        class: "prose prose-sm max-w-none px-3 py-2 min-h-[80px] max-h-[200px] overflow-y-auto focus:outline-none text-text-primary text-sm",
        // Melo's checker replaces the native one on macOS (no double underline);
        // elsewhere the webview's native checker stays on.
        spellcheck: nativeSpellcheckAttr(),
      },
    },
  });
  const { menu: spellMenu } = useSpellCheckMenu(editor);

  const loadAutoDraft = useCallback(async (draftMode: AutoDraftMode) => {
    if (!editor) return;
    autoDraftAbortRef.current = false;
    setAutoDraftLoading(true);
    try {
      const enabled = await isAutoDraftEnabled();
      if (!enabled || autoDraftAbortRef.current) return;

      const draft = await generateAutoDraft(thread.id, accountId, messages, draftMode);
      if (autoDraftAbortRef.current || !draft) return;

      // Only set content if the editor is still empty (user hasn't typed)
      if (editor.isEmpty) {
        editor.commands.setContent(draft);
        setHasAutoDraft(true);
      }
    } catch (err) {
      console.warn("Auto-draft generation failed:", err);
    } finally {
      setAutoDraftLoading(false);
    }
  }, [editor, thread.id, accountId, messages]);

  // Forwarding needs a recipient field, the quoted body, and the original
  // attachments, so it always opens the full composer instead of the inline bar.
  const requestForward = useCallback(() => {
    if (!lastMessage) return;
    onForward(lastMessage);
  }, [lastMessage, onForward]);

  const activateMode = useCallback((newMode: ReplyMode) => {
    if (newMode === "forward") {
      requestForward();
      return;
    }
    setMode(newMode);
    setHasAutoDraft(false);
    autoDraftAbortRef.current = true; // Cancel any in-flight draft
    if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    focusTimerRef.current = setTimeout(() => editor?.commands.focus(), 50);

    // Trigger auto-draft for reply/replyAll (not forward)
    if (newMode === "reply" || newMode === "replyAll") {
      loadAutoDraft(newMode);
    }
  }, [editor, loadAutoDraft, requestForward]);

  // Load default signature
  useEffect(() => {
    getDefaultSignature(accountId).then((sig) => {
      if (sig) setSignatureHtml(sig.body_html);
    });
  }, [accountId]);

  // Listen for inline reply events from keyboard shortcuts
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as { mode: ReplyMode } | undefined;
      if (detail?.mode) {
        activateMode(detail.mode);
      }
    };
    window.addEventListener("melo-inline-reply", handler);
    return () => window.removeEventListener("melo-inline-reply", handler);
  }, [activateMode]);

  // Scroll into view when activated
  useEffect(() => {
    if (mode && containerRef.current) {
      containerRef.current.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [mode]);

  const getRecipients = useCallback((): { to: string[]; cc: string[] } => {
    if (!lastMessage) return { to: [], cc: [] };

    if (mode === "forward") return { to: [], cc: [] };

    const replyTo = lastMessage.reply_to ?? lastMessage.from_address;
    const selfEmails = accounts.map((a) => a.email);

    if (mode === "reply") {
      // Replying to a message I sent targets its original recipients, not me.
      const { to } = buildReplyRecipients({
        replyTo,
        fromAddress: lastMessage.from_address,
        toHeader: lastMessage.to_addresses,
        selfEmails,
      });
      return { to, cc: [] };
    }

    // replyAll — parse address-list headers (not a naive split) so display
    // names containing commas (e.g. "Lastname, Firstname <email>") stay intact.
    return buildReplyAllRecipients({
      replyTo,
      toHeader: lastMessage.to_addresses,
      ccHeader: lastMessage.cc_addresses,
      selfEmails,
    });
  }, [lastMessage, mode, accounts]);

  const getSubject = useCallback((): string => {
    const sub = lastMessage?.subject ?? thread.subject ?? "";
    if (mode === "forward") return sub.startsWith("Fwd:") ? sub : `Fwd: ${sub}`;
    return sub.startsWith("Re:") ? sub : `Re: ${sub}`;
  }, [lastMessage, thread.subject, mode]);

  const handleSend = useCallback(async () => {
    if (!activeAccount || !editor || sending) return;
    const recipients = getRecipients();
    if (recipients.to.length === 0 && mode !== "forward") return;

    setSending(true);
    try {
      // Stored contact names win over the ones in the replied-to headers.
      const [to, cc] = await Promise.all([
        applyContactNames(recipients.to),
        applyContactNames(recipients.cc),
      ]);
      let html = editor.getHTML();
      if (signatureHtml) {
        html += `<div class="melo-signature" style="margin-top:16px;border-top:1px solid #e5e5e5;padding-top:12px">${signatureHtml}</div>`;
      }

      const raw = buildRawEmail({
        from: activeAccount.email,
        to,
        cc: cc.length > 0 ? cc : undefined,
        subject: getSubject(),
        htmlBody: html,
        inReplyTo: lastMessage?.message_id_header ?? undefined,
        threadId: thread.id,
      });

      // Get undo send delay
      const delaySetting = await getSetting("undo_send_delay_seconds");
      const delay = parseInt(delaySetting ?? "5", 10) * 1000;

      const { setUndoSendVisible, setUndoSendTimer } = useComposerStore.getState();
      setUndoSendVisible(true);

      const timer = setTimeout(async () => {
        try {
          await sendEmail(accountId, raw, thread.id);

          // Send & archive: remove from inbox if enabled
          if (useUIStore.getState().sendAndArchive) {
            try { await archiveThread(accountId, thread.id, []); } catch { /* ignore */ }
          }

          // Update contacts frequency
          for (const addr of [...to, ...cc]) {
            await upsertContact(addr, null);
          }
        } catch (err) {
          console.error("Failed to send inline reply:", err);
        } finally {
          setUndoSendVisible(false);
        }
      }, delay);

      setUndoSendTimer(timer);

      // Reset state
      editor.commands.setContent("");
      setMode(null);
      onSent();
    } catch (err) {
      console.error("Failed to send:", err);
    } finally {
      setSending(false);
    }
  }, [activeAccount, editor, sending, getRecipients, getSubject, signatureHtml, lastMessage, thread.id, accountId, mode, onSent]);

  const handleExpandToComposer = useCallback(() => {
    if (!editor || !lastMessage) return;
    const { to, cc } = getRecipients();
    const bodyHtml = editor.getHTML();

    openComposer({
      mode: mode === "forward" ? "forward" : mode === "replyAll" ? "replyAll" : "reply",
      to,
      cc,
      subject: getSubject(),
      bodyHtml,
      threadId: thread.id,
      inReplyToMessageId: lastMessage.message_id_header ?? null,
      accountId,
      ...(mode === "forward" ? { forwardSourceMessageId: lastMessage.id } : {}),
    });

    // Reset inline state
    editor.commands.setContent("");
    setMode(null);
  }, [editor, lastMessage, getRecipients, getSubject, mode, thread.id, openComposer, accountId]);

  const handleRegenerateDraft = useCallback(async () => {
    if (!editor || !mode || mode === "forward") return;
    autoDraftAbortRef.current = false;
    setAutoDraftLoading(true);
    try {
      const draft = await regenerateAutoDraft(thread.id, accountId, messages, mode);
      if (autoDraftAbortRef.current || !draft) return;
      editor.commands.setContent(draft);
      setHasAutoDraft(true);
    } catch (err) {
      console.warn("Auto-draft regeneration failed:", err);
    } finally {
      setAutoDraftLoading(false);
    }
  }, [editor, mode, thread.id, accountId, messages]);

  const handleClearDraft = useCallback(() => {
    if (!editor) return;
    editor.commands.setContent("");
    setHasAutoDraft(false);
    editor.commands.focus();
  }, [editor]);

  // Abort auto-draft on user typing
  useEffect(() => {
    if (!editor) return;
    const onUpdate = () => {
      if (autoDraftLoading) {
        autoDraftAbortRef.current = true;
      }
    };
    editor.on("update", onUpdate);
    return () => { editor.off("update", onUpdate); };
  }, [editor, autoDraftLoading]);

  // Cleanup focus timer on unmount
  useEffect(() => {
    return () => {
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
      autoDraftAbortRef.current = true;
    };
  }, []);

  // Handle Ctrl+Enter to send, Escape to close
  useEffect(() => {
    if (!mode) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        handleSend();
      }
      if (e.key === "Escape") {
        e.preventDefault();
        editor?.commands.setContent("");
        setMode(null);
        setHasAutoDraft(false);
        autoDraftAbortRef.current = true;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [mode, handleSend, editor]);

  if (!lastMessage) return null;

  // Collapsed state — show reply buttons
  if (!mode) {
    return (
      <div ref={containerRef} className="mx-4 my-3 flex items-center gap-2">
        <button
          onClick={() => activateMode("reply")}
          disabled={noReply}
          title={noReply ? t("email.inlineReply.noReplyTooltip") : undefined}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-text-secondary"
        >
          <Reply size={14} />
          {t("email.inlineReply.reply")}
        </button>
        <button
          onClick={() => activateMode("replyAll")}
          disabled={noReply}
          title={noReply ? t("email.inlineReply.noReplyTooltip") : undefined}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent disabled:hover:text-text-secondary"
        >
          <ReplyAll size={14} />
          {t("email.inlineReply.replyAll")}
        </button>
        <button
          onClick={() => activateMode("forward")}
          className="flex items-center gap-1.5 px-4 py-2 text-xs text-text-secondary border border-border-primary rounded-lg hover:bg-bg-hover hover:text-text-primary transition-colors"
        >
          <Forward size={14} />
          {t("email.inlineReply.forward")}
        </button>
      </div>
    );
  }

  // Expanded state — editor visible
  const { to } = getRecipients();
  const modeLabel = mode === "reply" ? t("email.inlineReply.reply") : mode === "replyAll" ? t("email.inlineReply.replyAll") : t("email.inlineReply.forward");

  return (
    <div ref={containerRef} className="mx-4 my-3 border border-border-primary rounded-lg overflow-hidden bg-bg-primary cards:rounded-xl cards:shadow-(--card-shadow)">
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 bg-bg-secondary border-b border-border-secondary">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1">
            {(["reply", "replyAll", "forward"] as const).map((m) => (
              <button
                key={m}
                onClick={() => (m === "forward" ? requestForward() : setMode(m))}
                className={`px-2 py-1 text-[0.6875rem] rounded transition-colors ${
                  mode === m
                    ? "bg-accent/10 text-accent font-medium"
                    : "text-text-tertiary hover:text-text-primary"
                }`}
              >
                {m === "reply" ? t("email.inlineReply.reply") : m === "replyAll" ? t("email.inlineReply.replyAll") : t("email.inlineReply.forward")}
              </button>
            ))}
          </div>
          {to.length > 0 && (
            <span className="text-[0.6875rem] text-text-tertiary truncate max-w-[200px]">
              {t("email.inlineReply.to")} {to.join(", ")}
            </span>
          )}
        </div>
        <button
          onClick={() => setMode(null)}
          className="text-xs text-text-tertiary hover:text-text-primary transition-colors"
        >
          {t("email.inlineReply.cancel")}
        </button>
      </div>

      {/* Editor */}
      <div className="relative">
        <EditorContent editor={editor} />
        {spellMenu}
        {autoDraftLoading && (
          <div className="absolute inset-0 flex items-center justify-center bg-bg-primary/60 backdrop-blur-[1px]">
            <div className="flex items-center gap-2 text-xs text-text-secondary">
              <Loader2 size={14} className="animate-spin" />
              {t("email.inlineReply.generatingDraft")}
            </div>
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between px-3 py-2 border-t border-border-secondary bg-bg-secondary">
        <div className="flex items-center gap-1">
          <button
            onClick={handleExpandToComposer}
            title={t("email.inlineReply.expandTooltip")}
            className="flex items-center gap-1.5 px-2 py-1 text-xs text-text-tertiary hover:text-text-primary transition-colors"
          >
            <Maximize2 size={12} />
            {t("email.inlineReply.expand")}
          </button>
          {hasAutoDraft && mode !== "forward" && (
            <>
              <button
                onClick={handleRegenerateDraft}
                disabled={autoDraftLoading}
                title={t("email.inlineReply.regenerateTooltip")}
                className="flex items-center gap-1 px-2 py-1 text-xs text-text-tertiary hover:text-accent transition-colors disabled:opacity-50"
              >
                <RotateCcw size={11} />
                {t("email.inlineReply.regenerate")}
              </button>
              <button
                onClick={handleClearDraft}
                title={t("email.inlineReply.clearTooltip")}
                className="flex items-center gap-1 px-2 py-1 text-xs text-text-tertiary hover:text-danger transition-colors"
              >
                <X size={11} />
                {t("email.inlineReply.clear")}
              </button>
            </>
          )}
        </div>
        <button
          onClick={handleSend}
          disabled={sending || (to.length === 0 && mode !== "forward")}
          className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-accent hover:bg-accent-hover rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Send size={12} />
          {modeLabel}
        </button>
      </div>
    </div>
  );
}
