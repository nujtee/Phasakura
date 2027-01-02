/**
 * App-usage credits (migration 0027) — contract shared by the Worker and the admin UI.
 *
 * Every booking carries an app fee (fee per unit × houses / VIP tents / own tents) on the guest's bill; the property
 * pre-pays it as credits (1 credit = 1 baht). A booking holds its fee when made, the fee is deducted when the booking
 * is paid, and released if it expires or is cancelled unpaid. Credits never expire.
 */

export type CreditPlan = "STANDARD" | "PREMIUM";
export const CREDIT_PLANS: readonly CreditPlan[] = ["STANDARD", "PREMIUM"];
export type CreditApprovalMode = "MANUAL" | "EASYSLIP";
export type TopupStatus = "PENDING" | "APPROVED" | "REJECTED";
export type LedgerEntryType = "TOPUP" | "ADJUST_ADD" | "ADJUST_SUB" | "FEE_CAPTURE" | "PLAN_CHANGE";

/**
 * NORMAL: bookings open, enough credit · LOW: below the low threshold · EMPTY: not enough for one unit — online
 * booking is closed · OFF: the credit system is switched off (no fee, no limits).
 */
export type CreditState = "OFF" | "NORMAL" | "LOW" | "EMPTY";

/** Permissions a STANDARD plan removes from everyone but SUPER_ADMIN (Reports, Marketing, Theme). */
export const PREMIUM_ONLY_PERMISSIONS = ["reports.view", "reports.export", "marketing.view", "marketing.edit", "settings.theme"] as const;
/** Sidebar items of those permissions (shown with a lock on STANDARD). */
export const PREMIUM_ONLY_MENU_PATHS = ["reports", "ga4", "meta-pixel", "capi", "ai-marketing", "settings-theme"] as const;

/** Biggest top-up / adjustment accepted at once (credits = baht). */
export const MAX_CREDIT_AMOUNT = 10_000_000;

/** GET /api/admin/credits/summary (credits.view) — the status bar and the cards. */
export interface CreditSummaryDto {
  enabled: boolean;
  balance: number;
  held: number;
  /** balance − held: what new bookings can use. */
  available: number;
  feePerUnit: number;
  lowThreshold: number;
  state: CreditState;
  /** Units still bookable with the available credits (null when off). */
  unitsLeft: number | null;
  plan: CreditPlan;
}

/** Where top-ups are paid, and the plan minimums (GET /api/admin/credits/topup-info, credits.topup). */
export interface CreditPaymentInfoDto {
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  promptpayNumber: string | null;
  qrUrl: string | null;
  /** Minimum top-up per plan (baht); null = that plan cannot be chosen yet. */
  minimums: Record<CreditPlan, number | null>;
  /** Locked features of the STANDARD plan (sidebar paths). */
  premiumOnly: string[];
  summary: CreditSummaryDto;
}

export interface CreditTopupDto {
  id: string;
  plan: CreditPlan;
  amountRequested: number;
  amountCredited: number | null;
  status: TopupStatus;
  requestedBy: { id: string; name: string };
  verifyResult: "PASSED" | "FAILED" | "NOT_A_SLIP" | "ERROR" | null;
  /** Why the automatic check did not approve (codes: AMOUNT_MISMATCH, RECEIVER_MISMATCH, BELOW_MINIMUM …). */
  verifyReasons: string[];
  verifiedAmount: number | null;
  transactionRef: string | null;
  decidedBy: { id: string; name: string } | null;
  decidedVia: "STAFF" | "EASYSLIP" | null;
  decidedAt: string | null;
  rejectReason: string | null;
  createdAt: string;
}

export interface CreditLedgerEntryDto {
  id: string;
  type: LedgerEntryType;
  amount: number;
  balanceAfter: number;
  plan: CreditPlan | null;
  bookingCode: string | null;
  units: number | null;
  note: string | null;
  actorName: string | null;
  /** Booking fee: what was booked ("House 01 + VIP 02") and the stay dates (YYYY-MM-DD). */
  stayNames: string | null;
  checkIn: string | null;
  checkOut: string | null;
  createdAt: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** Result of POST /api/admin/credits/topups. */
export interface TopupResultDto {
  topup: CreditTopupDto;
  /** APPROVED = EasySlip approved it right away; PENDING = waiting for Super Admin. */
  outcome: "APPROVED" | "PENDING";
  summary: CreditSummaryDto;
}

/** GET / PUT /api/admin/credit-admin/settings (credits.manage). */
export interface CreditSettingsDto {
  /** Migration 0065: Theme whatever the plan — set by Center, read-only here. */
  themeUnlocked?: boolean;
  /** Migration 0064: set by Center, read-only here. */
  multiStay?: MultiStayFeeDto;
  enabled: boolean;
  feePerUnit: number;
  lowThreshold: number;
  approvalMode: CreditApprovalMode;
  standardMin: number | null;
  premiumMin: number | null;
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  promptpayNumber: string | null;
  qrAssetId: string | null;
  qrUrl: string | null;
  /** PromptPay ID the QR pays to (phone / national ID / 15-digit e-Wallet ID), when it is not the number above. */
  qrReceiver: string | null;
  notifyEmail: string | null;
  alertTime1: string;
  alertTime2: string;
  /** EasySlip key present (SLIP_VERIFICATION_API_KEY): the EASYSLIP mode can work. */
  verifierConfigured: boolean;
  /** Channels that can carry the notices right now. */
  emailReady: boolean;
  lineReady: boolean;
  updatedAt: string;
  /** Migration 0060: Center sends these settings (every site the same); here they are read-only, on / off stays. */
  managedByCenter: boolean;
  centerSyncedAt: string | null;
}

export interface CreditSettingsInput {
  enabled: boolean;
  feePerUnit: number;
  lowThreshold: number;
  approvalMode: CreditApprovalMode;
  standardMin: number | null;
  premiumMin: number | null;
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  promptpayNumber: string | null;
  qrAssetId: string | null;
  /** Optional (older clients omit it → cleared). */
  qrReceiver: string | null;
  notifyEmail: string | null;
  alertTime1: string;
  alertTime2: string;
}

/** Back-office users who get the low / empty notices, and whether their LINE is linked. */
export interface CreditRecipientDto {
  userId: string;
  name: string;
  email: string;
  roles: string[];
  lineLinked: boolean;
}

/** GET /api/admin/me/line — the signed-in user's own LINE link ("My account"). */
export interface MyLineDto {
  linked: boolean;
  linkedAt: string | null;
  /** LINE notices can reach users at all (LINE on, token + webhook secret set). */
  available: boolean;
}

/** POST /api/admin/me/line/link-code */
export interface MyLineCodeDto {
  id: string;
  code: string;
  message: string;
  expiresAt: string;
  addFriendUrl: string | null;
  url: string | null;
}

/** App fee line of a quote / booking: units × fee per unit. */
export interface AppFeeDto {
  units: number;
  perUnitSatang: number;
  totalSatang: number;
  /**
   * Migration 0064: charged once for the whole booking although it has several stays (units is then 1). In a quote,
   * perBookingSatang is that once-per-booking amount whenever the site uses it (for adding stays to a booking later).
   */
  perBooking?: boolean;
  perBookingSatang?: number;
}

/** Center's "one fee per booking with several stays" for a site (migration 0064). */
export interface MultiStayFeeDto {
  enabled: boolean;
  feeBaht: number;
}

// ------------------------------------------------------------------ credit settings from Center (migration 0060)

/** The settings Center keeps once for every site (on / off stays per site; the QR travels on its own). */
export type CenterCreditSettings = Omit<CreditSettingsInput, "enabled" | "qrAssetId">;

/** The QR picture of where top-ups are paid, as Center sends it (base64). */
export interface CenterCreditQr {
  sha256: string;
  mime: string;
  data: string;
}

/** GET /api/center/credits — what Center shows per site. */
export interface CenterCreditOverviewDto {
  /** Migration 0065 (absent before it): Theme whatever the plan. */
  themeUnlocked?: boolean;
  /** Migration 0064 (absent before it). */
  multiStay?: MultiStayFeeDto;
  managed: boolean;
  version: string | null;
  syncedAt: string | null;
  qrSha256: string | null;
  /** The QR as stored on the site (for Center to take over a site's settings once); null when none. */
  qrUrl: string | null;
  settings: CenterCreditSettings;
  status: {
    enabled: boolean;
    payeeSet: boolean;
    balance: number;
    held: number;
    available: number;
    state: CreditState;
    plan: string | null;
    verifierConfigured: boolean;
    pendingTopups: number;
  };
}
