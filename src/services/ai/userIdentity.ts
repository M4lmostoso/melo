import { getAccount } from "@/services/db/accounts";
import { getAliasesForAccount } from "@/services/db/sendAsAliases";

/**
 * The account address plus its send-as aliases, lowercased. Empty when the
 * lookup fails: extraction still runs, the messages are just marked "unknown".
 */
export async function getUserAddresses(accountId: string): Promise<Set<string>> {
  const addresses = new Set<string>();
  try {
    const account = await getAccount(accountId);
    if (account?.email) addresses.add(account.email.trim().toLowerCase());
  } catch {
    // fall through with what we have
  }
  try {
    for (const alias of await getAliasesForAccount(accountId)) {
      if (alias.email) addresses.add(alias.email.trim().toLowerCase());
    }
  } catch {
    // fall through with what we have
  }
  return addresses;
}
