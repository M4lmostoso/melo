import { useState, useEffect, useRef } from "react";
import type { Editor } from "@tiptap/react";
import { Wand2, Sparkles, ArrowDown, Briefcase, Send, User, Bot } from "lucide-react";
import { t } from "@/i18n";
import { isAiAvailable } from "@/services/ai/aiService";
import {
  composeFromPrompt,
  generateReply,
  modifyEmailContent,
  generateComposerFeedback,
  transformText,
  type TransformType,
} from "@/services/ai/aiService";
import type { ConversationMessage } from "@/services/ai/types";
import { useComposerStore } from "@/stores/composerStore";
import { stripSignatureEcho } from "@/utils/stripSignatureEcho";
import { reseedUserRangesFromHtml } from "./spellcheck/SpellCheckExtension";

interface AiMessage {
  role: "user" | "assistant";
  content: string;
  timestamp: number;
  /** True only for messages that contain actual email content the user can insert */
  insertable?: boolean;
}

interface AiAssistPanelProps {
  editor: Editor | null;
  isReplyMode: boolean;
  threadMessages?: string[];
  senderPastReplies?: string[];
}

// Keywords meaning "clear everything and start fresh" — used when body is NOT empty
const CLEAR_KEYWORDS = [
  "delete all",
  "clear all",
  "start over",
  "start from scratch",
  "rewrite all",
  "rewrite everything",
  "from scratch",
  "cancella tutto",
  "elimina tutto",
  "ricomincia",
  "ricomincia da capo",
  "rifai tutto",
  "riscrivi tutto",
  "scrivi da zero",
  "riparti da zero",
];

// Language keywords that indicate explicit language request
const LANGUAGE_KEYWORDS = [
  "in italian",
  "in italiano",
  "in english",
  "in inglese",
  "in french",
  "in francese",
  "in spanish",
  "in spagnolo",
  "in german",
  "in tedesco",
  "in portuguese",
  "in portoghese",
  "in chinese",
  "in cinese",
  "in japanese",
  "in giapponese",
];

const isBodyEmpty = (editor: Editor | null): boolean => {
  if (!editor) return true;
  const html = editor.getHTML();
  return !html || html === "<p></p>" || html === "<p> </p>" || editor.getText().trim() === "";
};

export function AiAssistPanel({ editor, isReplyMode, threadMessages, senderPastReplies }: AiAssistPanelProps) {
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const setBodyHtml = useComposerStore((s) => s.setBodyHtml);
  // The composer appends this below the body on send: the AI must not write it again.
  const signatureHtml = useComposerStore((s) => s.signatureHtml);
  const sigOpts = { signatureAppended: !!signatureHtml };

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  };

  useEffect(() => {
    isAiAvailable().then(setAvailable);
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  if (available === null) {
    return (
      <div className="flex items-center justify-center h-full">
        <Sparkles className="animate-pulse text-accent" size={20} />
      </div>
    );
  }
  if (!available) {
    return (
      <div className="flex items-center justify-center h-full p-4 text-center">
        <p className="text-xs text-text-tertiary">{t("composer.aiAssist.notAvailable")}</p>
      </div>
    );
  }

  const applyToEditor = (html: string) => {
    if (!editor) return;
    const cleaned = stripSignatureEcho(html.replace(/^```html\s*/i, "").replace(/```$/gm, "").trim(), signatureHtml);
    editor.chain().focus().setContent(cleaned).run();
    // A reopened draft checks only the user's part: re-seed it from the rewrite.
    reseedUserRangesFromHtml(editor, cleaned);
    setBodyHtml(editor.getHTML());
    const el = editor.view.dom as HTMLElement;
    el.classList.add("ai-inserting");
    setTimeout(() => el.classList.remove("ai-inserting"), 900);
  };

  const addAiMessage = (content: string, insertable = false) => {
    setMessages((prev) => [
      ...prev,
      { role: "assistant", content, timestamp: Date.now(), insertable },
    ]);
  };

  /** After the AI wrote the body, tell the user what it changed — not a critique of its own version. */
  const addAiFeedback = (draft: string, request: string, previousDraftHtml?: string, fromToolbar = false) => {
    generateComposerFeedback(draft, { request, previousDraftHtml, fromToolbar })
      .then((msg) => addAiMessage(msg, false))
      .catch(() => {/* silently skip feedback if AI call fails */});
  };

  const isClearRequest = (text: string): boolean => {
    const lower = text.toLowerCase();
    return CLEAR_KEYWORDS.some((kw) => lower.includes(kw));
  };

  const wantsDifferentLanguage = (text: string): boolean => {
    const lower = text.toLowerCase();
    return LANGUAGE_KEYWORDS.some((kw) => lower.includes(kw));
  };

  const buildHistory = (): ConversationMessage[] =>
    messages.map((m) => ({ role: m.role, content: m.content }));

  const handleSend = async () => {
    if (!prompt.trim() || loading) return;

    const userPrompt = prompt.trim();
    const bodyEmpty = isBodyEmpty(editor);
    const skipLanguage = wantsDifferentLanguage(userPrompt);
    const history = buildHistory();

    setMessages((prev) => [
      ...prev,
      { role: "user", content: userPrompt, timestamp: Date.now() },
    ]);
    setLoading(true);
    setError(null);
    setPrompt("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";

    try {
      // Each path lets the model decide: an explicit request to write/change goes to the
      // body, an opinion or a question stays in the chat (and may propose an edit).
      if (!bodyEmpty && !isClearRequest(userPrompt)) {
        const previousHtml = editor!.getHTML();
        const res = await modifyEmailContent(previousHtml, userPrompt, history, sigOpts);
        if (res.target === "email") {
          applyToEditor(res.content);
          addAiFeedback(res.content, userPrompt, previousHtml);
        } else {
          // Never insertable: "Insert" replaces the whole body with this opinion.
          addAiMessage(res.content, false);
        }
      } else if (isReplyMode && threadMessages?.length) {
        const previousHtml = bodyEmpty ? undefined : editor?.getHTML();
        const res = await generateReply(threadMessages, userPrompt, senderPastReplies, history, sigOpts);
        if (res.target === "email") {
          applyToEditor(res.content);
          addAiFeedback(res.content, userPrompt, previousHtml);
        } else {
          addAiMessage(res.content, false);
        }
      } else if (bodyEmpty) {
        const composed = await composeFromPrompt(userPrompt, { skipLanguage, conversationHistory: history, ...sigOpts });
        if (composed.target === "email") {
          applyToEditor(composed.content);
          addAiFeedback(composed.content, userPrompt);
        } else {
          addAiMessage(composed.content, true);
        }
      } else {
        // Explicit "start over": always rewrite the body.
        const previousHtml = editor!.getHTML();
        const result = (await composeFromPrompt(userPrompt, { skipLanguage, conversationHistory: history, ...sigOpts })).content;
        applyToEditor(result);
        addAiFeedback(result, userPrompt, previousHtml);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI generation failed");
    } finally {
      setLoading(false);
    }
  };

  const TRANSFORM_DESCRIPTIONS: Record<TransformType, string> = {
    improve: "Improved the email's clarity, flow, and phrasing while preserving its meaning and length",
    shorten: "Made the email more concise by removing redundancies and keeping only the essential points",
    formalize: "Rewrote the email in a more formal, professional tone",
  };

  const handleTransform = async (type: TransformType) => {
    if (!editor || loading) return;
    if (isBodyEmpty(editor)) return;

    setLoading(true);
    setError(null);

    try {
      const previousHtml = editor.getHTML();
      const result = await transformText(previousHtml, type, sigOpts);
      applyToEditor(result);
      addAiFeedback(result, TRANSFORM_DESCRIPTIONS[type], previousHtml, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI transform failed");
    } finally {
      setLoading(false);
    }
  };

  const insertSuggestionToBody = (content: string) => {
    applyToEditor(content);
    setMessages((prev) => prev.filter((m) => m.content !== content));
  };

  const bodyHasContent = !isBodyEmpty(editor);

  return (
    <div className="flex flex-col h-full w-full overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border-secondary flex-shrink-0">
        <Sparkles size={14} className="text-accent" />
        <span className="text-sm font-medium text-text-primary">{t("composer.aiAssist.title")}</span>
      </div>

      {/* Chat Messages */}
      <div className="flex-1 overflow-y-auto min-h-0 p-3 space-y-3">
        {messages.length === 0 && (
          <div className="text-center py-8">
            <p className="text-xs text-text-tertiary mb-3">
              {bodyHasContent
                ? t("composer.aiAssist.emptyStateWithContent")
                : t("composer.aiAssist.emptyStateEmpty")}
            </p>
            {!bodyHasContent && (
              <div className="text-xs text-text-tertiary space-y-1">
                <p>• "Write a professional email about..."</p>
                <p>• "Suggest an opener for..."</p>
                <p>• "Improve this text" (with text selected)</p>
              </div>
            )}
            {bodyHasContent && (
              <div className="text-xs text-text-tertiary space-y-1">
                <p>• "Add a closing paragraph"</p>
                <p>• "Make it more formal"</p>
                <p>• "Add details about delivery time"</p>
              </div>
            )}
          </div>
        )}

        {messages.map((msg, idx) => (
          <div
            key={idx}
            className={`flex gap-2 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
          >
            {msg.role === "assistant" && (
              <Bot size={14} className="mt-1 text-accent flex-shrink-0" />
            )}
            <div
              className={`max-w-[85%] px-3 py-2 rounded-lg text-xs ${
                msg.role === "user"
                  ? "bg-accent text-white"
                  : "bg-bg-tertiary text-text-primary"
              }`}
            >
              <p className="whitespace-pre-wrap">{msg.content}</p>
              {msg.role === "assistant" && msg.insertable && (
                <button
                  onClick={() => insertSuggestionToBody(msg.content)}
                  className="mt-2 text-accent hover:underline text-xs flex items-center gap-1"
                >
                  <Send size={10} /> {t("composer.aiAssist.insertToEmail")}
                </button>
              )}
            </div>
            {msg.role === "user" && (
              <User size={14} className="mt-1 text-text-tertiary flex-shrink-0" />
            )}
          </div>
        ))}

        {loading && (
          <div className="flex gap-2 justify-start">
            <Bot size={14} className="mt-1 text-accent" />
            <div className="px-3 py-2 rounded-lg bg-bg-tertiary">
              <div className="flex gap-1">
                <span className="w-2 h-2 bg-accent rounded-full animate-bounce" style={{ animationDelay: "0ms" }} />
                <span className="w-2 h-2 bg-accent rounded-full animate-bounce" style={{ animationDelay: "150ms" }} />
                <span className="w-2 h-2 bg-accent rounded-full animate-bounce" style={{ animationDelay: "300ms" }} />
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Error */}
      {error && (
        <div className="px-3 py-1 flex-shrink-0">
          <p className="text-xs text-danger">{error}</p>
        </div>
      )}

      {/* Quick Actions */}
      {bodyHasContent && (
        <div className="px-3 py-2 border-t border-border-secondary flex-shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs text-text-tertiary">{t("composer.aiAssist.transform")}</span>
            <QuickAction
              icon={<Wand2 size={11} />}
              label={t("composer.aiAssist.improve")}
              onClick={() => handleTransform("improve")}
              disabled={loading}
            />
            <QuickAction
              icon={<ArrowDown size={11} />}
              label={t("composer.aiAssist.shorter")}
              onClick={() => handleTransform("shorten")}
              disabled={loading}
            />
            <QuickAction
              icon={<Briefcase size={11} />}
              label={t("composer.aiAssist.formal")}
              onClick={() => handleTransform("formalize")}
              disabled={loading}
            />
          </div>
        </div>
      )}

      {/* Input */}
      <div className="p-3 border-t border-border-secondary flex-shrink-0">
        <div className="flex items-end gap-2">
          <textarea
            ref={textareaRef}
            rows={1}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              resizeTextarea();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
            placeholder={
              bodyHasContent
                ? t("composer.aiAssist.promptPlaceholderModify")
                : isReplyMode
                  ? t("composer.aiAssist.promptPlaceholderReply")
                  : t("composer.aiAssist.promptPlaceholderCompose")
            }
            className="flex-1 px-3 py-2 text-sm bg-bg-tertiary border border-border-primary rounded-lg outline-none focus:border-accent text-text-primary placeholder:text-text-tertiary resize-none overflow-y-auto leading-5"
            disabled={loading}
          />
          <button
            onClick={handleSend}
            disabled={loading || !prompt.trim()}
            className="p-2 bg-accent text-white rounded-lg hover:bg-accent-hover transition-colors disabled:opacity-50 flex-shrink-0"
          >
            <Send size={16} />
          </button>
        </div>
        <p className="mt-1 text-[10px] text-text-tertiary">{t("composer.aiAssist.newlineHint")}</p>
      </div>
    </div>
  );
}

function QuickAction({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="flex items-center gap-1 px-2 py-1 text-xs text-text-secondary hover:text-text-primary bg-bg-hover rounded border border-border-primary transition-colors disabled:opacity-50"
    >
      {icon}
      {label}
    </button>
  );
}
