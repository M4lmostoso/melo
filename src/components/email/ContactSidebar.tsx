import { useState, useEffect, useRef, useCallback } from "react";
import { X } from "lucide-react";
import { t } from "@/i18n";
import {
  getContactByEmail, getContactStats, getRecentThreadsWithContact,
  upsertContact, updateContactNotes, getAttachmentsFromContact,
  getAllContactsFromSameDomain, searchContactAttachments, getLatestAuthResult,
  toContactProfile,
  type ContactStats, type DbContact, type ContactAttachment, type SameDomainContact,
  type ContactProfile,
} from "@/services/db/contacts";
import { refreshContactProfile } from "@/services/contacts/contactProfile";
import { isVipSender, addVipSender, removeVipSender } from "@/services/db/notificationVips";
import { fetchAndCacheGravatarUrl } from "@/services/contacts/gravatar";
import { useThreadStore } from "@/stores/threadStore";
import { useComposerStore } from "@/stores/composerStore";
import { useContactsStore } from "@/stores/contactsStore";
import { useUIStore } from "@/stores/uiStore";
import { getThreadById, getThreadLabelIds } from "@/services/db/threads";
import { getAttachmentById, type DbAttachment } from "@/services/db/attachments";
import { openAttachmentPreviewWindow } from "@/services/attachments/previewWindow";
import { navigateToThread } from "@/router/navigate";
import { AttachmentPreview } from "./AttachmentList";
import { ContactHeader } from "./contactSidebar/ContactHeader";
import { ContactCards } from "./contactSidebar/ContactCards";
import { CARD_SURFACE } from "@/constants/uiStyle";

interface ContactSidebarProps {
  email: string;
  name: string | null;
  accountId: string;
  onClose: () => void;
}

export function ContactSidebar({ email, name, accountId, onClose }: ContactSidebarProps) {
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [stats, setStats] = useState<ContactStats | null>(null);
  const [recentThreads, setRecentThreads] = useState<{ thread_id: string; subject: string | null; last_message_at: number | null }[]>([]);
  const [contact, setContact] = useState<DbContact | null>(null);
  const [profile, setProfile] = useState<ContactProfile | null>(null);
  const [isVip, setIsVip] = useState(false);
  const [notes, setNotes] = useState("");
  const [attachments, setAttachments] = useState<ContactAttachment[]>([]);
  const [sameDomainContacts, setSameDomainContacts] = useState<SameDomainContact[]>([]);
  const [authResults, setAuthResults] = useState<string | null>(null);
  const [preview, setPreview] = useState<DbAttachment | null>(null);

  const loadedRef = useRef<string | null>(null);
  const notesTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleThreadClick = useCallback(async (threadId: string) => {
    const { threads, threadMap, setThreads } = useThreadStore.getState();
    if (threadMap.has(threadId)) {
      navigateToThread(threadId);
      return;
    }
    const dbThread = await getThreadById(accountId, threadId);
    if (!dbThread) return;
    const labelIds = await getThreadLabelIds(accountId, threadId);
    const mapped = {
      id: dbThread.id,
      accountId: dbThread.account_id,
      subject: dbThread.subject,
      snippet: dbThread.snippet,
      lastMessageAt: dbThread.last_message_at ?? 0,
      messageCount: dbThread.message_count,
      unreadCount: dbThread.unread_count,
      isRead: dbThread.is_read === 1,
      isStarred: dbThread.is_starred === 1,
      isPinned: dbThread.is_pinned === 1,
      isMuted: dbThread.is_muted === 1,
      hasAttachments: dbThread.has_attachments === 1,
      labelIds,
      fromName: dbThread.from_name,
      fromAddress: dbThread.from_address,
    };
    setThreads([...threads, mapped]);
    navigateToThread(threadId);
  }, [accountId]);

  useEffect(() => {
    if (!email) return;
    loadedRef.current = email;
    let cancelled = false;

    // Read the row first, THEN refresh: a refresh that finished earlier must
    // not be overwritten by the pre-refresh row.
    (async () => {
      try {
        const c = await getContactByEmail(email);
        if (cancelled) return;
        setContact(c);
        setProfile(c ? toContactProfile(c) : null);
        setNotes(c?.notes ?? "");
        if (c?.avatar_url) {
          setAvatarUrl(c.avatar_url);
        } else {
          fetchAndCacheGravatarUrl(email).then((url) => {
            if (!cancelled) setAvatarUrl(url);
          });
        }

        // Fill the profile in the background (never rejects; creates the row
        // only when it finds something to store)
        const p = await refreshContactProfile(email, name);
        if (cancelled) return;
        setProfile(p);
        const after = await getContactByEmail(email);
        if (cancelled) return;
        setContact(after);
        if (after) setNotes((prev) => prev || (after.notes ?? ""));
      } catch (err) {
        console.warn("[contact-sidebar] profile load failed:", err);
      }
    })();

    getContactStats(email).then((s) => { if (!cancelled) setStats(s); });
    getRecentThreadsWithContact(email).then((r) => { if (!cancelled) setRecentThreads(r); });
    isVipSender(accountId, email).then((v) => { if (!cancelled) setIsVip(v); });
    getAttachmentsFromContact(email).then((a) => { if (!cancelled) setAttachments(a); });
    getAllContactsFromSameDomain(email).then((c) => { if (!cancelled) setSameDomainContacts(c); });
    getLatestAuthResult(email).then((r) => { if (!cancelled) setAuthResults(r); });

    return () => { cancelled = true; };
    // name intentionally omitted: a name change must not re-run the loads
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [email, accountId]);

  // -- Event handlers --

  const handleCompose = useCallback(() => {
    useComposerStore.getState().openComposer({ mode: "new", to: [email] });
  }, [email]);

  const handleToggleVip = useCallback(async () => {
    if (isVip) {
      await removeVipSender(accountId, email);
      setIsVip(false);
    } else {
      await addVipSender(accountId, email, name ?? undefined);
      setIsVip(true);
    }
  }, [accountId, email, name, isVip]);

  const handleNotesChange = useCallback((value: string) => {
    setNotes(value);
    if (notesTimerRef.current) clearTimeout(notesTimerRef.current);
    notesTimerRef.current = setTimeout(() => {
      updateContactNotes(email, value);
    }, 1000);
  }, [email]);

  const handleNotesBlur = useCallback(() => {
    if (notesTimerRef.current) {
      clearTimeout(notesTimerRef.current);
      notesTimerRef.current = null;
    }
    updateContactNotes(email, notes);
  }, [email, notes]);

  const handleAddContact = useCallback(async () => {
    await upsertContact(email, name);
    const c = await getContactByEmail(email);
    if (loadedRef.current !== email) return;
    setContact(c);
    if (c) setProfile((prev) => prev ?? toContactProfile(c));
    if (c?.display_name) {
      useContactsStore.getState().updateContactInCache(email, c.display_name);
    }
  }, [email, name]);

  const handleSelectColleague = useCallback((c: SameDomainContact) => {
    useUIStore.getState().openContactSidebar(c.email, c.display_name);
  }, []);

  const handleSearchAttachments = useCallback(
    (q: string) => searchContactAttachments(email, q),
    [email],
  );

  const handlePreviewAttachment = useCallback(async (a: ContactAttachment) => {
    const full = await getAttachmentById(a.id);
    if (!full) return;
    if (!openAttachmentPreviewWindow(full)) setPreview(full);
  }, []);

  const handleProfileSaved = useCallback((p: ContactProfile) => {
    setProfile(p);
    useContactsStore.getState().updateContactInCache(email, p.displayName);
  }, [email]);

  // Cleanup timer on unmount
  useEffect(() => {
    return () => {
      if (notesTimerRef.current) clearTimeout(notesTimerRef.current);
    };
  }, []);

  const domain = email.split("@")[1] ?? null;

  return (
    <div className={`w-72 h-full flex flex-col border-l border-border-primary bg-bg-secondary group/contact overflow-y-auto shrink-0 cards:border-l-0 cards:bg-transparent cards:gap-2`}>
      <div data-testid="contact-sidebar-header" className={`shrink-0 p-4 pb-2 ${CARD_SURFACE} cards:bg-bg-primary cards:group-has-[>[data-cards-spacer]]/contact:flex-1`}>
        <div className="flex justify-end -mt-1 -mr-1 mb-1">
          <button
            onClick={onClose}
            title={t("email.contactSidebar.closeContactSidebar")}
            className="p-1 text-text-tertiary hover:text-text-primary hover:bg-bg-hover rounded transition-colors"
          >
            <X size={14} />
          </button>
        </div>
        <ContactHeader
          email={email}
          fallbackName={name}
          profile={profile}
          avatarUrl={avatarUrl}
          authResults={authResults}
          isVip={isVip}
          hasContactRow={!!contact}
          stats={stats}
          onToggleVip={handleToggleVip}
          onCompose={handleCompose}
          onAddContact={handleAddContact}
          onProfileSaved={handleProfileSaved}
        />
      </div>
      <ContactCards
        email={email}
        domain={domain}
        hasContactRow={!!contact}
        notes={notes}
        onNotesChange={handleNotesChange}
        onNotesBlur={handleNotesBlur}
        threads={recentThreads}
        onThreadClick={handleThreadClick}
        colleagues={sameDomainContacts}
        onSelectColleague={handleSelectColleague}
        attachments={attachments}
        onSearchAttachments={handleSearchAttachments}
        onPreviewAttachment={handlePreviewAttachment}
      />
      {preview && <AttachmentPreview attachment={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
