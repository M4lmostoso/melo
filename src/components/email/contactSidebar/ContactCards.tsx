import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { ChevronDown, ChevronRight, Search } from "lucide-react";
import { t } from "@/i18n";
import { getSetting, setSetting } from "@/services/db/settings";
import type { ContactAttachment, SameDomainContact } from "@/services/db/contacts";
import { formatRelativeDate } from "@/utils/date";
import { formatFileSize } from "@/utils/fileTypeHelpers";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { CARD_SURFACE } from "@/constants/uiStyle";

export type ContactCardId = "notes" | "threads" | "domain" | "files";
type OpenCard = ContactCardId | "none";

const SETTING_KEY = "contact_sidebar_open_card";
const VALID: readonly string[] = ["notes", "threads", "domain", "files", "none"];

export interface ContactCardsProps {
  email: string;
  domain: string | null;
  hasContactRow: boolean;
  notes: string;
  onNotesChange(v: string): void;
  onNotesBlur(): void;
  threads: { thread_id: string; subject: string | null; last_message_at: number | null }[];
  onThreadClick(id: string): void;
  colleagues: SameDomainContact[];
  onSelectColleague(c: SameDomainContact): void;
  attachments: ContactAttachment[];
  onSearchAttachments(q: string): Promise<ContactAttachment[]>;
  onPreviewAttachment(a: ContactAttachment): void;
}

const SEARCH_INPUT =
  "w-full text-xs bg-bg-primary border border-border-primary rounded-md px-2 py-1 mb-1.5 text-text-secondary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent";

/**
 * Layout: rendered as a fragment so every piece is a direct flex child of the
 * sidebar root (`h-full flex flex-col overflow-y-auto`). Nothing here clips:
 * the open body is `flex-1 overflow-y-auto` plus a per-card min-height
 * (`MIN_H`: notes 11rem, threads 12.5rem, search cards 14rem) — it grows into
 * the leftover height, and when the content above is tall its min-height keeps
 * four full rows visible so the root (not the body) scrolls.
 */
export function ContactCards(props: ContactCardsProps) {
  const {
    domain, hasContactRow, notes, onNotesChange, onNotesBlur, threads, onThreadClick,
    colleagues, onSelectColleague, attachments, onSearchAttachments, onPreviewAttachment,
  } = props;

  const [open, setOpen] = useState<OpenCard>("threads");
  const userChoseRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getSetting(SETTING_KEY).then((v) => {
      if (cancelled || userChoseRef.current) return;
      if (v && VALID.includes(v)) setOpen(v as OpenCard);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const showNotes = hasContactRow;
  const showDomain = !!domain && colleagues.length > 0;
  // A stored card that is not visible behaves as "threads" (stored value untouched).
  const effective: OpenCard =
    (open === "notes" && !showNotes) || (open === "domain" && !showDomain) ? "threads" : open;

  const toggle = useCallback((id: ContactCardId) => {
    userChoseRef.current = true;
    const next: OpenCard = effective === id ? "none" : id;
    setOpen(next);
    void setSetting(SETTING_KEY, next);
  }, [effective]);

  // Colleagues search (client-side)
  const [colleagueQuery, setColleagueQuery] = useState("");
  const filteredColleagues = useMemo(() => {
    const q = colleagueQuery.trim().toLowerCase();
    if (!q) return colleagues;
    return colleagues.filter((c) =>
      (c.display_name ?? "").toLowerCase().includes(q) || c.email.toLowerCase().includes(q));
  }, [colleagues, colleagueQuery]);

  // Files search (debounced, latest wins)
  const [fileQuery, setFileQuery] = useState("");
  const [fileResults, setFileResults] = useState<ContactAttachment[] | null>(null);
  const searchSeq = useRef(0);
  useEffect(() => {
    const q = fileQuery.trim();
    const seq = ++searchSeq.current;
    if (!q) { setFileResults(null); return; }
    const timer = setTimeout(() => {
      onSearchAttachments(q).then((res) => {
        if (seq === searchSeq.current) setFileResults(res);
      }).catch(() => {
        if (seq === searchSeq.current) setFileResults([]);
      });
    }, 200);
    return () => clearTimeout(timer);
  }, [fileQuery, onSearchAttachments]);
  const shownFiles = fileQuery.trim() ? (fileResults ?? []) : attachments;


  const header = (id: ContactCardId, label: string, count?: number) => {
    const isOpen = effective === id;
    return (
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => toggle(id)}
        className="shrink-0 flex items-center gap-1 px-4 py-2 text-left text-xs font-semibold uppercase tracking-wider text-text-tertiary hover:text-text-secondary border-t border-border-primary cards:border-t-0 transition-colors"
      >
        {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="min-w-0 text-left break-words">{label}</span>
        {count != null && count > 0 && (
          <span className="ml-auto font-normal normal-case tracking-normal">{count}</span>
        )}
      </button>
    );
  };

  // Tailwind v4 is border-box, so the body's pb-3 (0.75rem) comes out of the
  // min-height. Rows (px-2 py-1.5, text-xs unitless line-height, 0.625rem
  // sub-line ~0.833rem): colleague/file row ~2.583rem, conversation row
  // ~2.71rem, gap 0.25rem.
  //  - threads: 4 x 2.71 + 3 x 0.25 = 11.58 + pb 0.75 = 12.33 -> 12.5rem
  //  - search cards: 4 x 2.583 + 3 x 0.25 = 11.08 + input 2rem (1rem line +
  //    0.5 py-1 + 0.125 border + 0.375 mb) + pb 0.75 = 13.83 -> 14rem
  //  - notes: free text, 11rem
  // Search-card bodies pin the input and only scroll the list.
  const MIN_H = { notes: "min-h-[11rem]", threads: "min-h-[12.5rem]", search: "min-h-[14rem]" } as const;
  const body = (children: React.ReactNode, kind: keyof typeof MIN_H = "notes") => (
    <div
      data-testid="contact-card-body"
      className={`flex-1 px-4 pb-3 flex flex-col ${MIN_H[kind]} ${
        kind === "search" ? "overflow-hidden" : "overflow-y-auto"
      }`}
    >
      {children}
    </div>
  );
  const list = (children: React.ReactNode) => (
    <div data-testid="contact-card-list" className="flex-1 min-h-0 overflow-y-auto">{children}</div>
  );

  // Each section is its own card in the cards UI style; in classic the wrapper
  // only carries layout (the open section grows, the closed ones keep their size).
  const card = (id: ContactCardId, children: React.ReactNode) => (
    <div
      data-testid={`contact-card-${id}`}
      className={`flex flex-col ${effective === id ? "flex-1" : "shrink-0"} ${CARD_SURFACE} cards:bg-bg-primary`}
    >
      {children}
    </div>
  );

  const nothing = (
    <div className="text-xs text-text-tertiary py-2">{t("email.contactSidebar.nothingYet")}</div>
  );

  return (
    <>
      {effective === "none" && <div data-testid="contact-cards-spacer" data-cards-spacer className="flex-1 cards:hidden" />}

      {showNotes && card("notes", <>
      {header("notes", t("email.contactSidebar.notes"))}
      {effective === "notes" && body(
        <textarea
          value={notes}
          onChange={(e) => onNotesChange(e.target.value)}
          onBlur={onNotesBlur}
          placeholder={t("email.contactSidebar.addNote")}
          className="flex-1 min-h-0 w-full text-xs bg-bg-primary border border-border-primary rounded-md px-2 py-1.5 text-text-secondary placeholder:text-text-tertiary focus:outline-none focus:ring-1 focus:ring-accent resize-none"
        />,
      )}
      </>)}

      {card("threads", <>
      {header("threads", t("email.contactSidebar.recentConversations"), threads.length)}
      {effective === "threads" && body(
        threads.length === 0 ? nothing : (
          <div className="space-y-1">
            {threads.map((thread) => (
              <button
                key={thread.thread_id}
                onClick={() => onThreadClick(thread.thread_id)}
                className="w-full text-left px-2 py-1.5 text-xs rounded hover:bg-bg-hover transition-colors group"
              >
                <div className="text-text-secondary group-hover:text-text-primary truncate">
                  {thread.subject ?? t("common.noSubject")}
                </div>
                {thread.last_message_at && (
                  <div className="text-text-tertiary text-[0.625rem] mt-0.5">
                    {formatRelativeDate(thread.last_message_at)}
                  </div>
                )}
              </button>
            ))}
          </div>
        ),
        "threads",
      )}
      </>)}

      {showDomain && card("domain", <>
      {header("domain", t("email.contactSidebar.othersAt", { domain: domain! }), colleagues.length)}
      {effective === "domain" && body(
        <>
          <div className="relative shrink-0">
            <Search size={11} className="absolute left-2 top-1.5 text-text-tertiary" />
            <input
              type="text"
              value={colleagueQuery}
              onChange={(e) => setColleagueQuery(e.target.value)}
              placeholder={t("email.contactSidebar.searchColleagues")}
              className={`${SEARCH_INPUT} pl-6`}
            />
          </div>
          {list(
          <div className="space-y-1">
            {filteredColleagues.map((c) => (
              <button
                key={c.email}
                onClick={() => onSelectColleague(c)}
                className="w-full text-left flex items-center gap-2 px-2 py-1.5 text-xs rounded hover:bg-bg-hover transition-colors"
              >
                {c.avatar_url ? (
                  <img src={c.avatar_url} alt="" className="w-5 h-5 rounded-full shrink-0" />
                ) : (
                  <div className="w-5 h-5 rounded-full bg-accent/20 text-accent flex items-center justify-center text-[0.5rem] font-semibold shrink-0">
                    {(c.display_name?.[0] ?? c.email[0] ?? "?").toUpperCase()}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-text-secondary truncate">
                    {c.display_name ?? c.email.split("@")[0]}
                  </div>
                  <div className="text-text-tertiary text-[0.625rem] truncate">{c.email}</div>
                </div>
              </button>
            ))}
          </div>
          )}
        </>,
        "search",
      )}
      </>)}

      {card("files", <>
      {header("files", t("email.contactSidebar.sharedFiles"), attachments.length)}
      {effective === "files" && body(
        <>
          <input
            type="text"
            value={fileQuery}
            onChange={(e) => setFileQuery(e.target.value)}
            placeholder={t("email.contactSidebar.searchFiles")}
            className={`${SEARCH_INPUT} shrink-0`}
          />
          {list(shownFiles.length === 0 ? nothing : (
            <div className="space-y-1">
              {shownFiles.map((att) => (
                <button
                  key={att.id}
                  onClick={() => onPreviewAttachment(att)}
                  className="w-full text-left flex items-center gap-2 px-2 py-1.5 text-xs rounded hover:bg-bg-hover transition-colors"
                >
                  <FileTypeIcon mimeType={att.mime_type} filename={att.filename} size={18} />
                  <div className="min-w-0 flex-1">
                    <div className="text-text-secondary truncate">{att.filename}</div>
                    <div className="text-text-tertiary text-[0.625rem]">
                      {att.size != null && formatFileSize(att.size)}
                      {att.size != null && " · "}
                      {formatRelativeDate(att.date)}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          ))}
        </>,
        "search",
      )}
      </>)}
    </>
  );
}
