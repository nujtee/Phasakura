import { ResendClient } from "./resend.ts";
import type { EmailProviderName } from "../../shared/email-types.ts";
import type { EmailSender, FetchLike } from "./sender.ts";
import { ZohoMailClient, zohoRegion } from "./zoho.ts";

export interface EmailProviderEnv {
  ZOHO_CLIENT_ID?: string;
  ZOHO_CLIENT_SECRET?: string;
  ZOHO_REFRESH_TOKEN?: string;
  ZOHO_REGION?: string;
  RESEND_API_KEY?: string;
}

/** All three Zoho secrets present? (A partial set is treated as not configured.) */
export function zohoConfigured(env: EmailProviderEnv): boolean {
  return !!(env.ZOHO_CLIENT_ID?.trim() && env.ZOHO_CLIENT_SECRET?.trim() && env.ZOHO_REFRESH_TOKEN?.trim());
}

export type EmailProviders = { ZOHO: EmailSender | null; RESEND: EmailSender | null };

/** Every provider whose Cloudflare Secrets are set (null = not set up). */
export function createEmailSenders(env: EmailProviderEnv, fetchImpl?: FetchLike): EmailProviders {
  let zoho: EmailSender | null = null;
  if (zohoConfigured(env)) {
    const region = zohoRegion(env.ZOHO_REGION);
    zoho = region
      ? new ZohoMailClient(env.ZOHO_CLIENT_ID!.trim(), env.ZOHO_CLIENT_SECRET!.trim(), env.ZOHO_REFRESH_TOKEN!.trim(), region, fetchImpl)
      // A typo in ZOHO_REGION must not send the secrets to a guessed server: every send fails, visibly, in the log.
      : { provider: "ZOHO", send: async () => ({ ok: false, retryable: false, error: "ZOHO_REGION_INVALID", retryAfterSeconds: null }) };
  }
  const key = env.RESEND_API_KEY?.trim();
  return { ZOHO: zoho, RESEND: key ? new ResendClient(key, fetchImpl) : null };
}

/**
 * The provider that sends: the one chosen in Admin (migration 0067) when its secrets are set; with no choice,
 * Zoho Mail when its secrets are set, else Resend. A choice whose secrets are gone sends nothing (it is not
 * silently swapped for the other provider, which may send from another domain).
 */
export function pickEmailSender(senders: EmailProviders, choice: EmailProviderName | null): EmailSender | null {
  if (choice) return senders[choice];
  return senders.ZOHO ?? senders.RESEND;
}

/** The provider from Cloudflare Secrets with no choice made: Zoho Mail when its three secrets are set, otherwise Resend. */
export function createEmailSender(env: EmailProviderEnv, fetchImpl?: FetchLike): EmailSender | null {
  return pickEmailSender(createEmailSenders(env, fetchImpl), null);
}
