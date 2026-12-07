import type { LocaleCode } from "./i18n/locales.ts";

/**
 * E-mail notifications, sent from the shop's Zoho Mail mailbox (Cloudflare Secrets ZOHO_CLIENT_ID,
 * ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN) or through Resend (RESEND_API_KEY).
 */
export const EMAIL_PROVIDERS = ["ZOHO", "RESEND"] as const;
export type EmailProviderName = (typeof EMAIL_PROVIDERS)[number];

export const EMAIL_TYPES = [
  "NEW_BOOKING", // staff: a guest booked
  "STAYS_ADDED", // staff: before paying, a guest added stays to their booking (same Booking ID, new total)
  "BOOKING_MOVE", // staff: a guest moves the stay (asked / slip sent / moved / turned down / failed)
  "PAYMENT_REVIEW", // staff: a payment waits for review (manual mode, or the automatic check did not pass)
  "PAYMENT_CONFIRMED", // staff: a booking is paid and confirmed
  "GUEST_BOOKING_CREATED", // guest: booking received + how and until when to pay
  "GUEST_STAYS_ADDED", // guest: stays added to the booking + the new amount and until when to pay
  "GUEST_CONFIRMED", // guest: payment received, booking confirmed
  "GUEST_PAYMENT_REJECTED", // guest: payment not accepted (reason) — pay again
  "GUEST_CANCELLED", // guest: booking cancelled (reason)
  "GUEST_BOOKING_CODE", // guest: asked for their Booking ID again ("forgot Booking ID" on the lookup page)
  "TEST", // staff: test message from the admin
  "CREDIT_LOW", // back-office users: app-usage credits below the low threshold (once a day)
  "CREDIT_EMPTY", // back-office users: not enough credit for one unit — online booking closed (twice a day)
  "CREDIT_TOPUP_REQUEST", // Super Admin: a top-up waits for approval
  "CREDIT_TOPUP_RESULT", // the user who asked: top-up approved / rejected
  "MARKETING_REPORT", // people who may read reports (own e-mail / own LINE): the automatic marketing report is ready
  "OTA_BOOKING", // staff: a booking / nights came in or went from an OTA (iCal calendar or Channex)
] as const;
export type EmailType = (typeof EMAIL_TYPES)[number];

export const EMAIL_STATUSES = ["PENDING", "SENT", "FAILED", "CANCELLED"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export interface EmailSettingsDto {
  enabled: boolean;
  /** Guests with an e-mail address get their booking e-mails. */
  guestEnabled: boolean;
  fromName: string | null;
  /** Zoho: an address of the Zoho mailbox; Resend: on a domain verified in Resend (e.g. booking@your-domain). */
  fromEmail: string | null;
  replyTo: string | null;
  /** Provider secrets present? Their values are never returned. */
  providerConfigured: boolean;
  /** Which provider sends: the chosen one, or (no choice) Zoho Mail when its secrets are set, else Resend; null = none. */
  provider: EmailProviderName | null;
  /** The provider chosen in Admin (migration 0067); null = automatic. */
  providerChoice: EmailProviderName | null;
  /** Providers whose Cloudflare Secrets are set. */
  available: EmailProviderName[];
  updatedAt: string;
}

export interface EmailSettingsInput {
  /** null = automatic. */
  provider?: EmailProviderName | null;
  enabled: boolean;
  guestEnabled: boolean;
  fromName: string | null;
  fromEmail: string | null;
  replyTo: string | null;
}

export interface EmailRecipientDto {
  id: string;
  email: string;
  name: string;
  language: LocaleCode;
  notifyBooking: boolean;
  notifyPayment: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface EmailRecipientInput {
  email: string;
  name: string;
  language: LocaleCode;
  notifyBooking: boolean;
  notifyPayment: boolean;
  active?: boolean;
}

export interface EmailLogDto {
  id: string;
  type: EmailType;
  status: EmailStatus;
  audience: "STAFF" | "GUEST";
  /** Staff recipient name; never the guest's address. */
  recipientName: string | null;
  bookingCode: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
}
