import { describe, it, expect } from "vitest";
import { resolveSenderAvatar, isGravatarUrl, type AvatarSources } from "./senderAvatars";
import { getGravatarUrl } from "./gravatar";

const GRAV = getGravatarUrl("friend@x.it");

function sources(over: Partial<AvatarSources> = {}): AvatarSources {
  return {
    ownAvatars: { "me@work.it": "data:image/jpeg;base64,ME" },
    contactAvatars: { "friend@x.it": GRAV, "photo@x.it": "https://photos.example/p.jpg" },
    gravatarEnabled: false,
    ...over,
  };
}

describe("resolveSenderAvatar", () => {
  it("own address → the account picture, case-insensitive", () => {
    expect(resolveSenderAvatar("Me@Work.it", sources())).toBe("data:image/jpeg;base64,ME");
  });

  it("Gravatar off: no request to gravatar.com, not even a cached contact URL", () => {
    expect(resolveSenderAvatar("friend@x.it", sources())).toBeNull();
    expect(resolveSenderAvatar("stranger@x.it", sources())).toBeNull();
  });

  it("a contact picture that is not Gravatar is always shown", () => {
    expect(resolveSenderAvatar("photo@x.it", sources())).toBe("https://photos.example/p.jpg");
  });

  it("Gravatar on: stored contact picture first, then the Gravatar URL", () => {
    const on = sources({ gravatarEnabled: true });
    expect(resolveSenderAvatar("friend@x.it", on)).toBe(GRAV);
    expect(resolveSenderAvatar("stranger@x.it", on)).toBe(getGravatarUrl("stranger@x.it"));
    // Own picture still wins.
    expect(resolveSenderAvatar("me@work.it", on)).toBe("data:image/jpeg;base64,ME");
  });

  it("no address, or not an address → initial", () => {
    const on = sources({ gravatarEnabled: true });
    expect(resolveSenderAvatar(null, on)).toBeNull();
    expect(resolveSenderAvatar("Mario Rossi", on)).toBeNull();
  });

  it("recognises Gravatar URLs", () => {
    expect(isGravatarUrl(GRAV)).toBe(true);
    expect(isGravatarUrl("https://secure.gravatar.com/avatar/x")).toBe(true);
    expect(isGravatarUrl("https://lh3.googleusercontent.com/a/x")).toBe(false);
  });
});
