import type { DbAccount } from "../db/accounts";
import { ensureFreshToken } from "../oauth/oauthTokenManager";
import { buildImapConfig } from "./imapConfigBuilder";
import type { ImapConfig } from "./tauriCommands";

/**
 * ImapConfig for a command about to run: OAuth accounts need a fresh token
 * every time. Kept apart from imapConfigBuilder, which stays pure.
 */
export async function buildFreshImapConfig(account: DbAccount): Promise<ImapConfig> {
  if (account.auth_method === "oauth2") {
    const token = await ensureFreshToken(account);
    return buildImapConfig(account, token);
  }
  return buildImapConfig(account);
}
