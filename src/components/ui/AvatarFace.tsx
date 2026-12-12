import { useState } from "react";
import { useContactsStore } from "@/stores/contactsStore";
import {
  resolveSenderAvatar,
  hasAvatarFailed,
  markAvatarFailed,
} from "@/services/contacts/senderAvatars";

/** The picture to show for `email`, or null (show the initial). */
export function useSenderAvatarUrl(email: string | null | undefined): string | null {
  const ownAvatars = useContactsStore((s) => s.ownAvatars);
  const contactAvatars = useContactsStore((s) => s.contactAvatars);
  const gravatarEnabled = useContactsStore((s) => s.gravatarEnabled);
  const url = resolveSenderAvatar(email, { ownAvatars, contactAvatars, gravatarEnabled });
  return url && !hasAvatarFailed(url) ? url : null;
}

/**
 * The inside of a round avatar: the sender's picture when there is one,
 * otherwise their initial. A picture that fails to load (a Gravatar miss, a
 * dead link) falls back to the initial and is not requested again this session.
 * The caller keeps the round box, its size and colours.
 */
export function AvatarFace({
  email,
  initial,
  className = "",
}: {
  email: string | null | undefined;
  initial: string;
  /** Applied to both the picture and the initial (e.g. "group-hover:hidden"). */
  className?: string;
}) {
  const url = useSenderAvatarUrl(email);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  if (url && url !== failedUrl) {
    return (
      <img
        key={url}
        src={url}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        className={`w-full h-full rounded-full object-cover ${className}`}
        onError={() => {
          markAvatarFailed(url);
          setFailedUrl(url);
        }}
      />
    );
  }
  return <span className={className}>{initial}</span>;
}
