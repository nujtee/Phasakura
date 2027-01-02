import { ExtraBedRepository, type BookingExtraBedRow } from "../repositories/extra-bed.repository.ts";
import type { ExtraBedLineDto, GuestMoveRequestDto, GuestMoveStartDto, MoveRoomDto, MoveSettingsDto, PetLineDto } from "../../shared/booking-types.ts";
import { MoveRequestRepository, moveHold, toMoveRequestDto, type MoveRequestRow, type MoveSettingsRow } from "../repositories/move-request.repository.ts";
import { PetRepository, type BookingPetRow } from "../repositories/pet.repository.ts";
import { MassageRepository, toMassageLine } from "../repositories/massage.repository.ts";
import { PromotionRepository, promotionSaving, toStayPromotion } from "../repositories/promotion.repository.ts";
import type {
  AdminBookingDto,
  AdminBookingSummaryDto,
  BookingStatus,
  FoodLineDto,
  NightPriceDto,
  PaymentStatus,
  PublicBookingDto,
  QuoteDto,
  QuoteItemDto,
} from "../../shared/booking-types.ts";
import { BOOKING_CODE_PATTERN, isTenDigitPhone, MAX_STAYS_PER_BOOKING, maskBookingCode, maskGuestName, maskPhone, normalizeBookingCode, normalizePhone, type BookingBriefDto, type BookingFindDto, type BookingMoveOptionsDto, type BookingMoveRoomsDto, type BookingRoomChoicesDto, type MoveDayState } from "../../shared/booking-types.ts";
import type { BookingSettingsDto, StayAction } from "../../shared/dashboard-types.ts";
import type { BalanceDueDto, BalanceMethod, PaymentInstructionsDto } from "../../shared/payment-types.ts";
import { parseStays } from "../repositories/stay-sql.ts";
import { currentPaymentMode } from "../repositories/deposit-bookings.ts";
import { depositFor, balanceDue } from "../../shared/booking-rules.ts";
import { dueOnline, paidOf } from "./booking-money.ts";
import { addDays, diffDays, stayNights, todayIn } from "../../shared/dates.ts";
import { BookingMoveRepository, KITCHEN_STARTED } from "../repositories/booking-move.repository.ts";
import { assignRooms, moveDayState, nearestDays, roomsFor, stayDates, type MoveInputs, type RoomCandidate, type RoomStay } from "./booking-move.ts";
import { AccommodationRepository } from "../repositories/accommodation.repository.ts";
import { PricingRepository } from "../repositories/pricing.repository.ts";
import { pickTranslation } from "./accommodation.service.ts";
import { nightPrice } from "./quote.service.ts";
import { stayActions } from "../../shared/stay.ts";
import type { D1DatabaseLike, D1PreparedStatementLike } from "../env.ts";
import { ConflictError, HttpError, NotFoundError, TooManyRequestsError, ValidationError } from "../http/errors.ts";
import type { BookingRepository, BookingRow } from "../repositories/booking.repository.ts";
import type { PaymentRepository } from "../repositories/payment.repository.ts";
import { publicMediaUrl } from "./media-url.ts";
import { availableChannels, toPaymentDto } from "./payment.service.ts";
import { promptpayPayload } from "../../shared/promptpay.ts";
import { newId, sha256Hex } from "../security/tokens.ts";
import { addMs, iso, type AuthContext, type Clock, type RequestMeta } from "./auth-context.ts";
import type { AuthorizationService } from "./authorization.service.ts";
import type { PreparedBooking, QuoteInput, QuoteService } from "./quote.service.ts";
import type { SecurityLogService } from "./security-log.service.ts";
import type { GuestLineDto } from "../../shared/line-types.ts";
import type { AppFeeDto } from "../../shared/credit-types.ts";
import type { MoveEvent, OutboxLike } from "./marketing.service.ts";
import type { Attribution, MarketingRepository } from "../repositories/marketing.repository.ts";
import { AttributionRepository } from "../repositories/attribution.repository.ts";
import type { CampaignDto } from "../../shared/campaign.ts";

export interface CreateBookingInput extends QuoteInput {
  customer: { name: string; phone: string; email: string | null; lineId: string | null; note: string | null };
  expectedTotalSatang: number;
  idempotencyKey: string;
  /** Cookie consent + Meta browser ids at booking time (Phase 14); browser ids only with Marketing consent. */
  attribution?: Attribution | null;
  /** Where the visitor came from (migration 0052), already cleaned; stored after the booking commits. */
  campaign?: CampaignDto | null;
}

/** Abuse limits (security policy, not business configuration). */
export const BOOKING_LIMITS = {
  createPerIpPerHour: 20,
  lookupFailuresPerIp: 10,
  lookupFailuresPerCode: 5,
  lookupWindowMs: 15 * 60_000,
  codeAttempts: 5,
  expiryBatch: 50,
  /** "Forgot Booking ID" requests: per IP and per phone number in an hour; bookings e-mailed per request. */
  codeRequestsPerIpPerHour: 5,
  codeRequestsPerPhonePerHour: 3,
  codeRequestBookings: 5,
  /** Look-ups with the phone number only (status and dates, no details): per IP and per phone in an hour. */
  phoneFindsPerIpPerHour: 10,
  phoneFindsPerPhonePerHour: 10,
} as const;

function toBrief(row: BookingRow, codeGiven: boolean): BookingBriefDto {
  return {
    bookingCode: codeGiven ? row.booking_code : null,
    bookingCodeMasked: maskBookingCode(row.booking_code),
    status: row.booking_status as BookingBriefDto["status"],
    paymentStatus: row.payment_status as BookingBriefDto["paymentStatus"],
    checkIn: row.check_in,
    checkOut: row.check_out,
    guestNameMasked: maskGuestName(row.customer_name),
  };
}

const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** BK-YYYYMMDD-XXXX, date = today in the property time zone, suffix from a CSPRNG. */
export function generateBookingCode(today: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  // 256 % 36 bias is 4/256 per char — irrelevant for an identifier that also needs the phone to open.
  const suffix = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  return `BK-${today.replaceAll("-", "")}-${suffix}`;
}

export class BookingService {
  constructor(
    private readonly db: D1DatabaseLike,
    private readonly repo: BookingRepository,
    private readonly quotes: QuoteService,
    private readonly authz: AuthorizationService,
    private readonly log: SecurityLogService,
    private readonly clock: Clock,
    private readonly payments: PaymentRepository,
    private readonly mediaBaseUrl: string | undefined,
    /** LINE outbox (Phase 11): kitchen hears about cancelled food orders. */
    private readonly outbox: OutboxLike | null = null,
    /** LINE opt-in state for the guest's booking page (Phase 11). */
    private readonly lineStatus: ((row: BookingRow) => Promise<GuestLineDto>) | null = null,
    /** Marketing attribution + Conversions API Lead (Phase 14). */
    private readonly marketing: MarketingRepository | null = null,
    /** PayPal Checkout can be offered (Cloudflare Secrets present). */
    private readonly paypalReady: boolean = false,
  ) {}

  /** Extra beds snapshots (migration 0043). */
  private get extraBeds(): ExtraBedRepository {
    return new ExtraBedRepository(this.db);
  }

  /** Pets snapshots (migration 0044). */
  private get petRepo(): PetRepository {
    return new PetRepository(this.db);
  }

  /** Promotions a booking got (migration 0055). */
  private get promoRepo(): PromotionRepository {
    return new PromotionRepository(this.db);
  }

  private get massageRepo(): MassageRepository {
    return new MassageRepository(this.db);
  }

  async quote(input: QuoteInput): Promise<QuoteDto> {
    await this.expireDue();
    return (await this.quotes.prepare(input)).quote;
  }

  // ================================================================ create

  async create(input: CreateBookingInput, meta: RequestMeta): Promise<{ booking: PublicBookingDto; replayed: boolean }> {
    const phoneNormalized = normalizePhone(input.customer.phone);
    if (!phoneNormalized) throw new ValidationError({ "customer.phone": "INVALID_PHONE" });
    // Website bookings: exactly 10 digits (a Thai mobile / landline with its leading 0).
    if (!isTenDigitPhone(input.customer.phone)) throw new ValidationError({ "customer.phone": "PHONE_10_DIGITS" });
    // E-mail asked of every guest booking on the website (migration 0058, switchable in booking rules).
    if (!input.customer.email && (await this.repo.requireEmail())) throw new ValidationError({ "customer.email": "REQUIRED" });

    // Same idempotency key → same booking (double click / network retry). A different phone means a reused key.
    const replay = await this.replay(input.idempotencyKey, phoneNormalized);
    if (replay) return { booking: replay, replayed: true };

    if (meta.ip) {
      const recent = await this.log.countRecent(["BOOKING_CREATED"], 60 * 60_000, { ip: meta.ip });
      if (recent >= BOOKING_LIMITS.createPerIpPerHour) {
        await this.log.event("BOOKING_RATE_LIMITED", "WARNING", meta);
        throw new TooManyRequestsError(15 * 60);
      }
    }

    await this.expireDue();
    // Never take a booking that cannot be paid.
    if (!(await this.payments.primaryAccount())) {
      throw new ConflictError("Online booking is temporarily unavailable", "PAYMENT_NOT_CONFIGURED");
    }
    const prepared = await this.quotes.prepare(input);
    // Not enough app-usage credit for these units (migration 0027); the insert trigger refuses it too.
    if (prepared.quote.bookingUnavailable) {
      throw new ConflictError("Online booking is temporarily unavailable", "CREDIT_INSUFFICIENT");
    }
    if (prepared.quote.totalSatang !== input.expectedTotalSatang) {
      throw new HttpError(409, "PRICE_CHANGED", "The price has changed. Please review the new total.", {
        totalSatang: String(prepared.quote.totalSatang),
      });
    }

    const now = this.clock();
    const today = todayIn(await this.quotes.timezone(), now);
    for (let attempt = 0; attempt < BOOKING_LIMITS.codeAttempts; attempt++) {
      const code = generateBookingCode(today);
      const bookingId = newId();
      try {
        // Staff notices (LINE / e-mail) are queued in the same batch: only if the booking really exists.
        const notices = this.outbox?.bookingCreated ? await this.outbox.bookingCreated(bookingId, iso(now)) : [];
        await this.db.batch([...this.createStatements(prepared, input, phoneNormalized, code, bookingId, now, meta), ...notices]);
        // Source of the booking (migration 0052): best effort, after the commit — never fails the booking.
        if (input.campaign) await new AttributionRepository(this.db).save(bookingId, input.campaign, iso(now));
        const row = await this.repo.findByCode(code);
        return { booking: await this.toPublic(row!), replayed: false };
      } catch (error) {
        const message = String(error);
        if (/UNIQUE constraint failed: bookings\.booking_code/.test(message)) continue;
        if (/UNIQUE constraint failed: bookings\.idempotency_key/.test(message)) {
          const winner = await this.replay(input.idempotencyKey, phoneNormalized);
          if (winner) return { booking: winner, replayed: true };
        }
        throw mapInventoryError(error);
      }
    }
    throw new ConflictError("Could not allocate a booking number, please try again", "BOOKING_CODE_EXHAUSTED");
  }

  private async replay(key: string, phoneNormalized: string): Promise<PublicBookingDto | null> {
    const existing = await this.repo.findByIdempotencyKey(key);
    if (!existing) return null;
    if (!safeEqual(existing.customer_phone_normalized, phoneNormalized)) {
      throw new ConflictError("This request key was already used", "IDEMPOTENCY_KEY_REUSED");
    }
    return this.toPublic(existing);
  }

  /**
   * "จองเพิ่ม" before paying: the guest's new stays join their own booking — same Booking ID, guest details and dates.
   * Only while the booking waits for its first payment (no slip sent, not run out of time). The added stays are priced
   * on their own (what the guest saw), held in the same batch as the new total, deposit and app fee; the batch stops if
   * the booking changed meanwhile. `idempotencyKey` makes a double click add the stays once.
   */
  async addStays(code: string, phone: string, input: QuoteInput & { expectedTotalSatang: number; idempotencyKey: string }, meta: RequestMeta): Promise<{ booking: PublicBookingDto; replayed: boolean }> {
    const row = await this.expireIfDue(await this.guestBooking(code, phone, meta));
    const marker = `add:${input.idempotencyKey}`;
    const replayed = async () => ((await this.log.countRecent(["BOOKING_STAYS_ADDED"], 24 * 60 * 60_000, { identifier: marker })) > 0
      ? { booking: await this.toPublic((await this.repo.findById(row.id))!), replayed: true } : null);
    const again = await replayed();
    if (again) return again;

    if (row.booking_status !== "PENDING" || row.payment_status !== "UNPAID" || (await this.payments.payments(row.id)).length) {
      throw new ConflictError("Stays can be added only before the booking is paid", "BOOKING_NOT_ADDABLE");
    }
    if (input.checkIn !== row.check_in || input.checkOut !== row.check_out) {
      throw new ValidationError({ checkIn: "SAME_DATES_ONLY" }, "Added stays use the booking's dates");
    }
    const items = (await this.repo.items(row.id)).filter((i) => i.status === "ACTIVE");
    if (items.length + input.stays.length > MAX_STAYS_PER_BOOKING) throw new ValidationError({ stays: "TOO_MANY_STAYS" });
    if (input.stays.some((st) => st.kind === "CAMPING") && items.some((i) => i.item_type === "OWN_TENT")) {
      throw new ConflictError("Camping is already part of this booking", "CAMPING_ALREADY_BOOKED");
    }
    if (input.stays.some((st) => st.kind === "UNIT" && items.some((i) => i.unit_id === st.unitId))) {
      throw new ConflictError("This accommodation is already part of the booking", "UNIT_ALREADY_BOOKED");
    }

    // A once-per-booking app fee (migration 0064) counts the stays already booked and charges only what is missing.
    const prepared = await this.quotes.prepare({
      ...input, joining: { stays: items.reduce((acc, i) => acc + i.quantity, 0), feeSatang: row.app_fee_satang },
    });
    const q = prepared.quote;
    if (q.bookingUnavailable) throw new ConflictError("Online booking is temporarily unavailable", "CREDIT_INSUFFICIENT");
    if (q.totalSatang !== input.expectedTotalSatang) {
      throw new HttpError(409, "PRICE_CHANGED", "The price has changed. Please review the new total.", { totalSatang: String(q.totalSatang) });
    }

    const now = this.clock();
    const at = iso(now);
    const total = row.total_satang + q.totalSatang;
    const payLater = items.reduce((acc, i) => acc + i.pay_later_satang, 0) + q.items.reduce((acc, it) => acc + it.payLaterSatang, 0);
    const statements = [
      this.repo.addStaysGuardStatement(row.id, row.updated_at, at),
      this.repo.addStaysBookingStatement({
        id: row.id,
        adults: row.adults + q.adults,
        children: row.children + q.children,
        accommodation: row.accommodation_subtotal_satang + q.accommodationSubtotalSatang,
        food: row.food_subtotal_satang + q.foodSubtotalSatang + (q.massageSubtotalSatang ?? 0),
        appFeeSatang: row.app_fee_satang + (q.appFee?.totalSatang ?? 0),
        appFeeUnits: q.appFee?.perBooking ? Math.max(1, row.app_fee_units) : row.app_fee_units + (q.appFee?.units ?? 0),
        total,
        deposit: depositFor(total, payLater),
        now: at,
      }),
      // Added stays list after the ones already booked.
      ...this.contentStatements(prepared, row.id, now, await this.repo.foodOrdersOf(row.id), items.length + 1),
      this.log.eventStatement("BOOKING_STAYS_ADDED", "INFO", meta, { identifier: marker, details: { bookingCode: row.booking_code, stays: q.items.length } }),
      this.log.auditStatement(null, "ADD_STAYS", "bookings", row.id, { totalSatang: row.total_satang },
        { bookingCode: row.booking_code, stays: q.items.map((it) => it.name), addedSatang: q.totalSatang, totalSatang: total }, meta),
      // Staff (LINE + e-mail) and the guest (e-mail) hear about it — only if this batch really added the stays.
      ...(this.outbox?.staysAdded
        ? await this.outbox.staysAdded(row.id, input.idempotencyKey, { stays: q.items.map((it) => it.name), addedSatang: q.totalSatang, previousTotalSatang: row.total_satang }, at)
        : []),
    ];
    try {
      await this.db.batch(statements);
    } catch (error) {
      if (/BATCH_GUARD/.test(String(error))) {
        const winner = await replayed();
        if (winner) return winner;
        throw new ConflictError("The booking changed meanwhile, please check it again", "BOOKING_NOT_ADDABLE");
      }
      throw mapInventoryError(error);
    }
    return { booking: await this.toPublic((await this.repo.findById(row.id))!), replayed: false };
  }

  /**
   * What a booking holds besides its own row: stays (items, nights / tents, extra beds, pets, tarp, price snapshots,
   * promotions, included meals), massages and food. Used when the booking is made and when the guest adds stays to it
   * before paying (`existingOrders`: kitchen orders it already has, which grow instead of being created again).
   */
  private contentStatements(p: PreparedBooking, bookingId: string, now: Date, existingOrders: { id: string; food_category_id: string; service_date: string }[] = [], itemsBefore = 0): D1PreparedStatementLike[] {
    const repo = this.repo;
    const at = iso(now);
    const q = p.quote;
    const statements: D1PreparedStatementLike[] = [];
    // Health massage lines (migration 0050): snapshot; the trigger re-checks massage is on and the treatment listed.
    for (const line of q.massages ?? []) statements.push(this.massageRepo.insertStatement(newId(), bookingId, line, at));

    // One booking item per stay (houses / VIP tents / camping), in the order chosen.
    const itemIds = p.stays.map(() => newId());
    for (const [i, stay] of p.stays.entries()) {
      const item = stay.item;
      const itemId = itemIds[i]!;
      statements.push(repo.insertItemStatement({
        id: itemId, bookingId, type: item.type, unitId: item.unitId, quantity: item.quantity,
        adults: item.adults, children: item.children, payLater: item.payLaterSatang, now: iso(addMs(now, itemsBefore + i)),
      }));

      // Inventory: the database rejects the whole batch if a night or tent is gone.
      if (stay.unit) {
        for (const night of p.nights) statements.push(repo.lockNightStatement(stay.unit.id, night, bookingId, itemId, at));
        // Extra beds (migration 0043): price snapshot; the trigger re-checks the option is offered and the limit.
        if (stay.extraBeds) {
          statements.push(this.extraBeds.insertStatement({
            id: newId(), bookingId, itemId, quantity: stay.extraBeds.quantity, pricePerNight: stay.extraBeds.pricePerNightSatang,
            nights: stay.extraBeds.nights, subtotal: stay.extraBeds.subtotalSatang, now: at,
          }));
        }
        // Pets (migration 0044): price snapshot; the trigger re-checks the option is on and the limit.
        if (stay.pets) {
          statements.push(this.petRepo.insertStatement({
            id: newId(), bookingId, itemId, quantity: stay.pets.quantity, priceSatang: stay.pets.priceSatang, chargePer: stay.pets.chargePer,
            chargedUnits: stay.pets.chargedUnits, maxWeightKg: stay.pets.maxWeightKg, subtotal: stay.pets.subtotalSatang, now: at,
          }));
        }
      } else {
        for (const night of p.nights) statements.push(...repo.reserveTentsStatements(night, stay.tents, at));
        // Tarp area: its own nightly limit (CHECK) and a price snapshot; triggers re-check camping + option offered.
        if (stay.tarp) {
          for (const night of p.nights) statements.push(...repo.reserveTarpStatements(night, stay.tarp.quantity, at));
          statements.push(repo.insertTarpStatement({
            id: newId(), bookingId, quantity: stay.tarp.quantity, pricePerNight: stay.tarp.pricePerNightSatang,
            nights: stay.tarp.nights, subtotal: stay.tarp.subtotalSatang, now: at,
          }));
        }
      }

      // Immutable price snapshot (spec §17), one per stay.
      statements.push(repo.insertPriceSnapshotStatement({
        id: newId(),
        bookingId,
        itemId,
        unitId: item.unitId,
        name: item.name,
        unitType: item.type,
        price: item.nightly[0]?.priceSatang ?? 0,
        pricingType: item.pricingType,
        quantity: item.quantity,
        nights: q.nights,
        adults: item.adults,
        children: item.children,
        nightlyJson: JSON.stringify(item.nightly),
        subtotal: item.subtotalSatang,
        now: at,
      }));

      // Promotions this stay got (migration 0055): what the bill shows; the prices above already include them.
      for (const promo of (item.promotions ?? []).filter((pr) => pr.text || pr.perks?.length || promotionSaving(pr) > 0)) statements.push(this.promoRepo.insertStatement(newId(), bookingId, itemId, promo, at));

      // Included meals snapshot (spec §20).
      for (const m of stay.included) {
        statements.push(repo.insertIncludedMealStatement({
          id: newId(), bookingId, itemId, includedMealId: m.meal.id, categoryId: m.meal.food_category_id,
          optionId: m.option?.id ?? null, name: m.dto.name, persons: m.dto.personsPerNight, nights: q.nights, now: at,
        }));
      }
    }

    // Kitchen orders: one per category × service date; extra portions take daily capacity.
    const orders = new Map<string, { id: string; categoryId: string; date: string; persons: number; reserved: number; defaultMax: number | null; existing: boolean }>();
    for (const line of p.foodLines) {
      const key = `${line.category.id}|${line.dto.serviceDate}`;
      const existing = existingOrders.find((o) => o.food_category_id === line.category.id && o.service_date === line.dto.serviceDate);
      const order = orders.get(key) ?? {
        id: existing?.id ?? newId(), categoryId: line.category.id, date: line.dto.serviceDate, persons: 0, reserved: 0,
        defaultMax: line.category.default_daily_capacity, existing: !!existing,
      };
      order.persons += line.persons;
      order.reserved += line.capacityQuantity;
      orders.set(key, order);
    }
    for (const o of orders.values()) {
      if (o.reserved > 0 && o.defaultMax !== null) statements.push(...repo.reserveFoodStatements(o.categoryId, o.date, o.reserved, o.defaultMax, at));
      // Stays added to a booking: the kitchen order for that meal and day may already exist (one per booking).
      statements.push(o.existing
        ? repo.growFoodOrderStatement(o.id, o.persons, o.reserved, at)
        : repo.insertFoodOrderStatement({ id: o.id, bookingId, categoryId: o.categoryId, date: o.date, persons: o.persons, reserved: o.reserved, now: at }));
    }
    for (const line of p.foodLines) {
      const d = line.dto;
      statements.push(repo.insertFoodItemStatement({
        id: newId(), bookingId, orderId: orders.get(`${line.category.id}|${d.serviceDate}`)!.id, optionId: d.optionId,
        date: d.serviceDate, name: d.name, categoryCode: d.categoryCode, pricingType: d.pricingType, unitPrice: d.unitPriceSatang,
        childPricing: line.option.child_pricing, childPrice: line.childPriceSatang, adults: d.adults, children: d.children,
        quantity: d.quantity, included: d.includedQuantity, subtotal: d.subtotalSatang,
        itemId: line.stayIndex === undefined ? null : itemIds[line.stayIndex]!, now: at,
      }));
    }

    return statements;
  }

  private createStatements(p: PreparedBooking, input: CreateBookingInput, phoneNormalized: string, code: string, bookingId: string, now: Date, meta: RequestMeta): D1PreparedStatementLike[] {
    const repo = this.repo;
    const at = iso(now);
    const q = p.quote;
    const statements: D1PreparedStatementLike[] = [
      repo.insertBookingStatement({
        id: bookingId,
        code,
        lang: input.lang,
        checkIn: q.checkIn,
        checkOut: q.checkOut,
        nights: q.nights,
        adults: q.adults,
        children: q.children,
        name: input.customer.name,
        phone: input.customer.phone,
        phoneNormalized,
        email: input.customer.email,
        lineId: input.customer.lineId,
        note: input.customer.note,
        accommodationSubtotal: q.accommodationSubtotalSatang,
        // Health massage (migration 0050) is paid in full now like food: stored with it, told apart by booking_massages.
        foodSubtotal: q.foodSubtotalSatang + (q.massageSubtotalSatang ?? 0),
        total: q.totalSatang,
        deposit: q.depositSatang,
        appFeeUnits: q.appFee?.units ?? 0,
        appFeeSatang: q.appFee?.totalSatang ?? 0,
        currency: q.currency,
        expiresAt: iso(addMs(now, p.settings.hold_minutes * 60_000)),
        idempotencyKey: input.idempotencyKey,
        privacyAcceptedAt: at,
        now: at,
      }),
    ];

    statements.push(...this.contentStatements(p, bookingId, now));

    // No PII in logs: booking code and amount only.
    // Payment account snapshot (spec §25): later account changes never touch this booking.
    statements.push(this.payments.insertSnapshotStatement(bookingId, at));

    // Marketing (Phase 14): consent at booking time; Lead queued only with Marketing consent + CAPI on.
    if (this.marketing && input.attribution) {
      statements.push(this.marketing.attributionStatement(bookingId, input.attribution, at), this.marketing.leadStatement(bookingId, at));
    }

    statements.push(this.log.eventStatement("BOOKING_CREATED", "INFO", meta, { identifier: code }));
    statements.push(this.log.auditStatement(null, "CREATE_BOOKING", "bookings", bookingId, null,
      { bookingCode: code, stays: q.items.map((it) => it.type), checkIn: q.checkIn, checkOut: q.checkOut, totalSatang: q.totalSatang }, meta));
    return statements;
  }

  // ================================================================ lookup (Booking ID + phone)

  async lookup(bookingCode: string, phone: string, meta: RequestMeta): Promise<PublicBookingDto> {
    return this.toPublic(await this.guestBooking(bookingCode, phone, meta));
  }

  /**
   * Look-up with only ONE of Booking ID / phone. The answer shows where the booking stands (status, dates,
   * first letters of the name) and nothing that acts on it: details, payment, slips, moves and cancelling still
   * need both. Found by phone, the Booking ID stays masked. Throttled like the full look-up.
   */
  async find(bookingCode: string | null, phone: string | null, meta: RequestMeta): Promise<BookingFindDto> {
    if (bookingCode) {
      const code = normalizeBookingCode(bookingCode);
      const windowMs = BOOKING_LIMITS.lookupWindowMs;
      const valid = BOOKING_CODE_PATTERN.test(code);
      const [ipFailures, codeFailures] = await Promise.all([
        meta.ip ? this.log.countRecent(["BOOKING_LOOKUP_FAILED"], windowMs, { ip: meta.ip }) : 0,
        valid ? this.log.countRecent(["BOOKING_LOOKUP_FAILED"], windowMs, { identifier: code }) : 0,
      ]);
      if (ipFailures >= BOOKING_LIMITS.lookupFailuresPerIp || codeFailures >= BOOKING_LIMITS.lookupFailuresPerCode) {
        await this.log.event("BOOKING_LOOKUP_THROTTLED", "WARNING", meta, { identifier: valid ? code : null });
        throw new TooManyRequestsError(windowMs / 1000);
      }
      const row = valid ? await this.repo.findByCode(code) : null;
      if (!row) {
        await this.log.event("BOOKING_LOOKUP_FAILED", "WARNING", meta, { identifier: valid ? code : null });
        throw new NotFoundError("No booking matches this Booking ID", "BOOKING_NOT_FOUND");
      }
      return { by: "CODE", bookings: [toBrief(await this.expireIfDue(row), true)] };
    }
    const normalized = normalizePhone(phone ?? "");
    if (!normalized) throw new ValidationError({ phone: "INVALID_FORMAT" });
    const hour = 60 * 60_000;
    const tag = `phone:${(await sha256Hex(normalized)).slice(0, 16)}`; // the number is logged only as a hash
    const [byIp, byPhone] = await Promise.all([
      meta.ip ? this.log.countRecent(["BOOKING_FIND_PHONE"], hour, { ip: meta.ip }) : 0,
      this.log.countRecent(["BOOKING_FIND_PHONE"], hour, { identifier: tag }),
    ]);
    if (byIp >= BOOKING_LIMITS.phoneFindsPerIpPerHour || byPhone >= BOOKING_LIMITS.phoneFindsPerPhonePerHour) {
      throw new TooManyRequestsError(30 * 60);
    }
    const ids = await this.repo.activeIdsByPhone(normalized, todayIn(await this.quotes.timezone(), this.clock()), BOOKING_LIMITS.codeRequestBookings);
    await this.log.event("BOOKING_FIND_PHONE", "INFO", meta, { identifier: tag, details: { bookings: ids.length } });
    const rows = (await Promise.all(ids.map((id) => this.repo.findById(id)))).filter((r): r is BookingRow => r !== null);
    return { by: "PHONE", bookings: await Promise.all(rows.map(async (r) => toBrief(await this.expireIfDue(r), false))) };
  }

  /**
   * The guest's own booking, proven by Booking ID + phone. Shared by lookup and slip upload,
   * with the same enumeration throttle (failures per code and per IP).
   */
  async guestBooking(bookingCode: string, phone: string, meta: RequestMeta): Promise<BookingRow> {
    // Pasted codes may carry invisible characters, other dashes or look-alike letters: compare the canonical form.
    const code = normalizeBookingCode(bookingCode);
    const windowMs = BOOKING_LIMITS.lookupWindowMs;
    const [ipFailures, codeFailures] = await Promise.all([
      meta.ip ? this.log.countRecent(["BOOKING_LOOKUP_FAILED"], windowMs, { ip: meta.ip }) : 0,
      BOOKING_CODE_PATTERN.test(code) ? this.log.countRecent(["BOOKING_LOOKUP_FAILED"], windowMs, { identifier: code }) : 0,
    ]);
    if (ipFailures >= BOOKING_LIMITS.lookupFailuresPerIp || codeFailures >= BOOKING_LIMITS.lookupFailuresPerCode) {
      await this.log.event("BOOKING_LOOKUP_THROTTLED", "WARNING", meta, { identifier: BOOKING_CODE_PATTERN.test(code) ? code : null });
      throw new TooManyRequestsError(windowMs / 1000);
    }

    const phoneNormalized = normalizePhone(phone);
    const row = BOOKING_CODE_PATTERN.test(code) ? await this.repo.findByCode(code) : null;
    // One answer for "no such booking" and "wrong phone": no enumeration.
    if (!row || !phoneNormalized || !safeEqual(row.customer_phone_normalized, phoneNormalized)) {
      await this.log.event("BOOKING_LOOKUP_FAILED", "WARNING", meta, { identifier: BOOKING_CODE_PATTERN.test(code) ? code : null });
      throw new NotFoundError("No booking matches this Booking ID and phone number", "BOOKING_NOT_FOUND");
    }
    return this.expireIfDue(row);
  }

  /**
   * "Forgot Booking ID": the Booking IDs of this phone's current and upcoming bookings are e-mailed to the
   * address given on each booking — never shown on the page. The answer is the same whether or not anything
   * matched, so the page cannot be used to learn whether a number has a booking.
   */
  async requestCode(phone: string, meta: RequestMeta): Promise<void> {
    const normalized = normalizePhone(phone);
    if (!normalized) throw new ValidationError({ phone: "INVALID_FORMAT" });
    const hour = 60 * 60_000;
    // The phone is logged only as a hash.
    const tag = `phone:${(await sha256Hex(normalized)).slice(0, 16)}`;
    const [byIp, byPhone] = await Promise.all([
      meta.ip ? this.log.countRecent(["BOOKING_CODE_REQUESTED"], hour, { ip: meta.ip }) : 0,
      this.log.countRecent(["BOOKING_CODE_REQUESTED"], hour, { identifier: tag }),
    ]);
    if (byIp >= BOOKING_LIMITS.codeRequestsPerIpPerHour || byPhone >= BOOKING_LIMITS.codeRequestsPerPhonePerHour) {
      throw new TooManyRequestsError(30 * 60);
    }
    const now = this.clock();
    const at = iso(now);
    const ids = await this.repo.activeIdsByPhone(normalized, todayIn(await this.quotes.timezone(), now), BOOKING_LIMITS.codeRequestBookings);
    const mails = this.outbox?.bookingCode ? (await Promise.all(ids.map((id) => this.outbox!.bookingCode!(id, at)))).flat() : [];
    await this.db.batch([
      this.log.eventStatement("BOOKING_CODE_REQUESTED", "INFO", meta, { identifier: tag, details: { bookings: ids.length } }),
      ...mails,
    ]);
  }

  /** Re-reads a booking the guest has already proven access to. */
  async guestBookingById(id: string): Promise<BookingRow> {
    const row = await this.repo.findById(id);
    if (!row) throw new NotFoundError("Booking not found", "BOOKING_NOT_FOUND");
    return row;
  }

  /** Public view of a booking row (from snapshots). */
  publicView(row: BookingRow): Promise<PublicBookingDto> {
    return this.toPublic(row);
  }

  // ================================================================ expiry (cron + opportunistic)

  /** Expires unpaid holds past their deadline and releases their inventory. Returns how many expired. */
  async expireDue(limit: number = BOOKING_LIMITS.expiryBatch): Promise<number> {
    const now = iso(this.clock());
    const due = await this.repo.dueForExpiry(now, limit);
    let expired = 0;
    for (const b of due) {
      try {
        if (await this.expireOne(b.id, b.booking_code, b.check_in, b.check_out, now)) expired++;
      } catch (error) {
        console.error(JSON.stringify({ level: "error", message: "booking_expiry_failed", bookingCode: b.booking_code, error: String(error) }));
      }
    }
    return expired;
  }

  private async expireIfDue(row: BookingRow): Promise<BookingRow> {
    const now = iso(this.clock());
    if (row.booking_status === "PENDING" && (row.payment_status === "UNPAID" || row.payment_status === "REJECTED") && row.expires_at && row.expires_at <= now) {
      await this.expireOne(row.id, row.booking_code, row.check_in, row.check_out, now);
      return (await this.repo.findByCode(row.booking_code)) ?? row;
    }
    return row;
  }

  private async expireOne(id: string, code: string, checkIn: string, checkOut: string, now: string): Promise<boolean> {
    const results = await this.db.batch([
      this.repo.expireStatement(id, now),
      ...this.repo.releaseStatements(id, checkIn, checkOut, now),
    ]);
    const changed = (results[0]?.results.length ?? 0) > 0;
    if (changed) {
      await this.log.event("BOOKING_EXPIRED", "INFO", { ip: null, userAgent: null }, { identifier: code });
    }
    return changed;
  }

  // ================================================================ admin

  async adminList(
    actor: AuthContext,
    filter: { status?: BookingStatus; payment?: PaymentStatus; from?: string; to?: string; q?: string; before?: string; limit: number; due?: boolean },
    meta: RequestMeta,
  ): Promise<{ items: AdminBookingSummaryDto[]; nextCursor: string | null }> {
    await this.authz.requirePermission(actor, "bookings.view", meta);
    const q = filter.q?.trim();
    const rows = await this.repo.list({
      ...filter,
      q: q ? q.toUpperCase().startsWith("BK-") ? q.toUpperCase() : q : undefined,
      qPhone: q ? normalizePhone(q) : null,
      limit: filter.limit + 1,
    });
    const page = rows.slice(0, filter.limit);
    const today = todayIn(await this.quotes.timezone(), this.clock());
    return {
      items: page.map((r) => ({
        id: r.id,
        bookingCode: r.booking_code,
        status: r.booking_status as BookingStatus,
        paymentStatus: r.payment_status as PaymentStatus,
        checkIn: r.check_in,
        checkOut: r.check_out,
        nights: r.nights,
        adults: r.adults,
        children: r.children,
        itemType: r.item_type,
        itemName: r.item_name,
        quantity: r.quantity,
        stays: parseStays(r.stays_json),
        tarps: r.tarps,
        customerName: r.customer_name,
        customerPhone: r.customer_phone,
        totalSatang: r.total_satang,
        depositSatang: r.deposit_satang,
        balanceSatang: balanceDue(r.total_satang, r.paid_satang),
        expiresAt: r.expires_at,
        createdAt: r.created_at,
        stayActions: stayActions(r.booking_status, r.check_in, r.check_out, today),
      })),
      nextCursor: rows.length > filter.limit ? page[page.length - 1]!.created_at : null,
    };
  }

  async adminGet(actor: AuthContext, code: string, meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.view", meta);
    const row = await this.findOr404(code);
    return this.toAdmin(await this.expireIfDue(row));
  }

  async adminCancel(actor: AuthContext, code: string, reason: string, meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.cancel", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    if (row.booking_status !== "PENDING" && row.booking_status !== "CONFIRMED") {
      throw new ConflictError("Only pending or confirmed bookings can be cancelled", "BOOKING_NOT_CANCELLABLE");
    }
    const now = iso(this.clock());
    const results = await this.db.batch(await this.cancelStatements(row, actor.userId, reason, now));
    if (!(results[0]?.results.length)) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_NOT_CANCELLABLE");
    await this.log.auditStatement(actor.userId, "CANCEL_BOOKING", "bookings", row.id,
      { status: row.booking_status, paymentStatus: row.payment_status }, { status: "CANCELLED", reason }, meta).run();
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  /**
   * Cancels ONE stay of a booking that holds several (the booking goes on): its nights / tents / tarp area and the
   * meals that came with it are given back, and the booking's money is worked out again from the stays left —
   * accommodation, total and, on a deposit plan, the deposit (what each stay left for check-in). Money already paid
   * beyond the new total is shown as overpaid, for staff to refund (payments → refund).
   */
  async cancelStay(actor: AuthContext, code: string, itemId: string, reason: string, meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.cancel", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    if (row.booking_status !== "PENDING" && row.booking_status !== "CONFIRMED") {
      throw new ConflictError("Only pending or confirmed bookings can change", "BOOKING_NOT_CANCELLABLE");
    }
    const [items, tarp, payments, beds, pets] = await Promise.all([
      this.repo.items(row.id), this.repo.tarp(row.id), this.payments.payments(row.id), this.extraBeds.forBooking(row.id), this.petRepo.forBooking(row.id),
    ]);
    const target = items.find((i) => i.id === itemId);
    if (!target) throw new NotFoundError("This stay is not part of the booking", "STAY_NOT_FOUND");
    if (target.status !== "ACTIVE") throw new ConflictError("This stay is already cancelled", "STAY_ALREADY_CANCELLED");
    const left = items.filter((i) => i.status === "ACTIVE" && i.id !== itemId);
    if (!left.length) throw new ConflictError("This is the booking's only stay: cancel the booking instead", "LAST_STAY");
    // A payment being checked was for the old amount: settle it first.
    if (payments.some((p) => p.status === "PENDING_VERIFICATION")) {
      throw new ConflictError("A payment for this booking is being checked", "SLIP_PENDING");
    }
    const adults = row.adults - target.adults;
    const children = row.children - target.children;
    if (adults < 1) throw new ConflictError("The stays left would have no adult", "NO_ADULT_LEFT");

    const camping = target.item_type === "OWN_TENT";
    const tarpMoney = camping && tarp?.status === "ACTIVE" ? tarp.subtotal_satang : 0;
    // Its extra beds go with it (they follow the stay's status).
    const bedMoney = beds.find((e) => e.booking_item_id === itemId)?.subtotal_satang ?? 0;
    const petMoney = pets.find((e) => e.booking_item_id === itemId)?.subtotal_satang ?? 0;
    const accommodation = row.accommodation_subtotal_satang - target.snapshot_subtotal_satang - tarpMoney - bedMoney - petMoney;
    // App fee (migration 0027): an unpaid booking stops paying for the stay's units (its credit hold shrinks with it,
    // trigger); once paid the fee was earned and stays. A fee taken once for the booking (one unit, migration 0064) stays
    // too: the booking still has stays.
    const unpaid = row.booking_status === "PENDING" && row.app_fee_units > 1;
    const feeUnits = unpaid ? row.app_fee_units - target.quantity : row.app_fee_units;
    const appFeeSatang = unpaid ? Math.round(row.app_fee_satang / row.app_fee_units) * feeUnits : row.app_fee_satang;
    const total = accommodation + row.food_subtotal_satang + appFeeSatang - row.discount_satang;
    const deposit = depositFor(total, left.reduce((acc, i) => acc + i.pay_later_satang, 0));
    const now = iso(this.clock());
    const results = await this.db.batch(this.repo.cancelStayStatements({
      bookingId: row.id, itemId, readAt: row.updated_at, reason, now, checkIn: row.check_in, checkOut: row.check_out,
      tents: camping ? target.quantity : 0, tarp: tarpMoney > 0,
      booking: { accommodation, total, deposit, adults, children, appFeeSatang, appFeeUnits: feeUnits, feeChanged: unpaid },
    }));
    if (!results[0]?.results.length) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_CHANGED");
    await this.log.auditStatement(actor.userId, "CANCEL_STAY", "bookings", row.id,
      { stay: target.unit_name_snapshot, totalSatang: row.total_satang, depositSatang: row.deposit_satang },
      { bookingCode: row.booking_code, itemId, reason, totalSatang: total, depositSatang: deposit, paidSatang: paidOf(payments) }, meta).run();
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  /**
   * Cancels a PENDING / CONFIRMED booking and gives back what it held; the guest (LINE / e-mail) and the
   * kitchen are told in the same batch. The first statement RETURNs the id when the cancel happened.
   */
  async cancelStatements(row: BookingRow, actorId: string, reason: string, now: string): Promise<D1PreparedStatementLike[]> {
    return [
      this.repo.cancelStatement(row.id, actorId, reason, now),
      ...this.repo.releaseStatements(row.id, row.check_in, row.check_out, now),
      ...(this.outbox ? await this.outbox.bookingCancelled(row.id, row.booking_status === "CONFIRMED", now) : []),
    ];
  }

  /**
   * Stay lifecycle (spec §13): check-in (CONFIRMED, from the check-in date), check-out (CHECKED_IN),
   * no-show (CONFIRMED, from the check-in date). Nights stay reserved — the stay was sold.
   * The DB trigger trg_bookings_status_transition rejects any other move.
   */
  async adminStay(actor: AuthContext, code: string, action: StayAction, meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    const today = todayIn(await this.quotes.timezone(), this.clock());
    const plan = {
      "check-in": { from: "CONFIRMED", to: "CHECKED_IN", audit: "CHECK_IN", gate: "checkIn" },
      "check-out": { from: "CHECKED_IN", to: "CHECKED_OUT", audit: "CHECK_OUT", gate: "checkOut" },
      "no-show": { from: "CONFIRMED", to: "NO_SHOW", audit: "NO_SHOW", gate: "noShow" },
      // Pressed by mistake: check-in moved nothing else, so only the status goes back.
      "undo-check-in": { from: "CHECKED_IN", to: "CONFIRMED", audit: "UNDO_CHECK_IN", gate: "undoCheckIn" },
    } as const;
    const step = plan[action];
    // The same rules the admin shows its buttons by (shared/stay.ts).
    const gate = stayActions(row.booking_status, row.check_in, row.check_out, today)[step.gate];
    if (gate === null) throw new ConflictError(`Booking must be ${step.from} for this action`, "BOOKING_STATUS_INVALID");
    if (gate === "NOT_YET") throw new ConflictError("The stay has not started yet", "STAY_NOT_STARTED");
    if (gate === "ENDED") throw new ConflictError("The stay has already ended", "STAY_ENDED");
    // Deposit plan: the rest is taken at reception first (POST …/balance with checkIn), never skipped.
    if (action === "check-in" && row.deposit_satang !== null && balanceDue(row.total_satang, paidOf(await this.payments.payments(row.id))) > 0) {
      throw new ConflictError("Take the rest of the payment before check-in", "BALANCE_DUE");
    }
    const now = iso(this.clock());
    let results;
    try {
      results = await this.db.batch([
        this.repo.transitionStatement(row.id, step.from, step.to, now),
        this.log.auditStatement(actor.userId, step.audit, "bookings", row.id, { status: step.from }, { status: step.to }, meta),
      ]);
    } catch (error) {
      if (/BALANCE_DUE/.test(String(error))) throw new ConflictError("Take the rest of the payment before check-in", "BALANCE_DUE");
      throw error;
    }
    if (!(results[0]?.results.length)) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_STATUS_INVALID");
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  /**
   * The guests left early: a CHECKED_OUT booking gives back its nights from today on (room / VIP tent, own-tent
   * camping, tarp area) and the meals of those days the kitchen has not started, so they can be sold again.
   * Nights before today stay sold; money is not changed (any refund is staff's call). Once per booking.
   */
  async releaseNights(actor: AuthContext, code: string, meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.findOr404(code);
    if (row.booking_status !== "CHECKED_OUT") throw new ConflictError("Only a checked-out booking gives nights back", "BOOKING_STATUS_INVALID");
    const today = todayIn(await this.quotes.timezone(), this.clock());
    if (today >= row.check_out) throw new ConflictError("The stay has already ended", "STAY_ENDED");
    const held = await this.repo.heldFrom(row.id, today);
    if (held.released || held.nights === 0) throw new ConflictError("Nothing is held from today on", "NOTHING_TO_RELEASE");
    const now = iso(this.clock());
    const results = await this.db.batch([
      ...this.repo.releaseFromStatements(row.id, today, now),
      this.log.auditStatement(actor.userId, "RELEASE_NIGHTS", "bookings", row.id, { checkOut: row.check_out },
        { bookingCode: row.booking_code, from: today, nights: held.nights }, meta),
    ]);
    if (!results[0]?.results.length) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_CHANGED");
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  // ================================================================ admin: the rest of a deposit, at reception

  /** What a deposit booking still owes, and the account / PromptPay QR to show the guest. */
  async balance(actor: AuthContext, code: string, meta: RequestMeta): Promise<BalanceDueDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    const [payments, primary, snapshot] = await Promise.all([this.payments.payments(row.id), this.payments.primaryAccount(), this.payments.snapshot(row.id)]);
    const paidSatang = paidOf(payments);
    const balanceSatang = balanceDue(row.total_satang, paidSatang);
    const waiting = payments.find((p) => p.status === "PENDING_VERIFICATION");
    // Money taken today goes to today's primary account; the one copied at booking time if there is none.
    const account = primary ? {
      bankName: primary.bank_name, accountName: primary.account_name, accountNumber: primary.account_number,
      promptpayNumber: primary.promptpay_number, qrUrl: publicMediaUrl(primary.qr_key, this.mediaBaseUrl),
    } : snapshot ? {
      bankName: snapshot.bank_name_snapshot, accountName: snapshot.account_name_snapshot, accountNumber: snapshot.account_number_snapshot,
      promptpayNumber: snapshot.promptpay_number_snapshot, qrUrl: publicMediaUrl(snapshot.payment_qr_snapshot, this.mediaBaseUrl),
    } : null;
    return {
      bookingCode: row.booking_code, totalSatang: row.total_satang, paidSatang, balanceSatang, account,
      promptpayPayload: account?.promptpayNumber && balanceSatang > 0 ? promptpayPayload(account.promptpayNumber, balanceSatang) : null,
      pendingSlip: waiting ? { paymentId: waiting.id, amountSatang: waiting.amount_satang, submittedAt: waiting.submitted_at } : null,
    };
  }

  /**
   * Staff took the rest at reception (cash, or a PromptPay / bank transfer they saw arrive) — and, usually, check the
   * guest in. One batch: the payment is inserted only if the booking still owes exactly that amount, and the
   * database refuses the check-in of a deposit booking that is not fully paid (trigger, migration 0025).
   */
  async payBalance(
    actor: AuthContext,
    code: string,
    input: { method: BalanceMethod; reference: string | null; checkIn: boolean },
    meta: RequestMeta,
  ): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "payments.verify", meta);
    if (input.checkIn) await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    if (row.booking_status !== "CONFIRMED") throw new ConflictError("Only a confirmed booking can be paid at reception", "BOOKING_STATUS_INVALID");
    const payments = await this.payments.payments(row.id);
    const paidBefore = paidOf(payments);
    const amount = balanceDue(row.total_satang, paidBefore);
    if (amount === 0) throw new ConflictError("Nothing is due on this booking", "NOTHING_DUE");
    // The guest already transferred the rest (slip waiting): verify or reject that first, never take it twice.
    if (payments.some((p) => p.status === "PENDING_VERIFICATION")) {
      throw new ConflictError("A transfer slip for this booking waits for review", "BALANCE_SLIP_PENDING");
    }
    if (input.checkIn) {
      const gate = stayActions(row.booking_status, row.check_in, row.check_out, todayIn(await this.quotes.timezone(), this.clock())).checkIn;
      if (gate === "NOT_YET") throw new ConflictError("The stay has not started yet", "STAY_NOT_STARTED");
      if (gate === "ENDED") throw new ConflictError("The stay has already ended", "STAY_ENDED");
    }
    const now = iso(this.clock());
    const paymentId = newId();
    const results = await this.db.batch([
      this.payments.insertBalancePaymentStatement({ id: paymentId, bookingId: row.id, amount, method: input.method, reference: input.reference, by: actor.userId, now }),
      // Sees the payment above (same transaction); does nothing if the booking moved on meanwhile.
      ...(input.checkIn ? [this.repo.transitionStatement(row.id, "CONFIRMED", "CHECKED_IN", now)] : []),
      // Staff who want payment news hear that the rest came in (only if the payment above was inserted).
      ...(this.outbox?.balancePaid ? await this.outbox.balancePaid(paymentId, row.id, now) : []),
    ]);
    if (!results[0]?.results.length) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_CHANGED");
    await this.db.batch([
      this.log.auditStatement(actor.userId, "RECORD_BALANCE_PAYMENT", "payments", paymentId, { paidSatang: paidBefore },
        { bookingCode: row.booking_code, amountSatang: amount, method: input.method, reference: input.reference }, meta),
      ...(input.checkIn && results[1]?.results.length
        ? [this.log.auditStatement(actor.userId, "CHECK_IN", "bookings", row.id, { status: "CONFIRMED" }, { status: "CHECKED_IN" }, meta)] : []),
    ]);
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  async getSettings(actor: AuthContext, meta: RequestMeta): Promise<BookingSettingsDto> {
    if (!this.authz.can(actor, "bookings.view")) await this.authz.requirePermission(actor, "settings.website", meta);
    const [s, childAge, requireEmail] = await Promise.all([this.repo.settings(), this.repo.childMaxAge(), this.repo.requireEmail()]);
    return {
      holdMinutes: s?.hold_minutes ?? 60,
      maxNights: s?.max_nights ?? 30,
      maxAdvanceDays: s?.max_advance_days ?? 365,
      maxTentsPerBooking: s?.max_tents_per_booking ?? 10,
      ...(childAge !== undefined ? { childUnderAge: childAge } : {}),
      ...(requireEmail !== undefined ? { requireEmail } : {}),
      updatedAt: s?.updated_at ?? null,
    };
  }

  /** Changes apply to new bookings only; existing holds keep their deadline. */
  async saveSettings(
    actor: AuthContext,
    input: { holdMinutes: number; maxNights: number; maxAdvanceDays: number; maxTentsPerBooking: number; childUnderAge?: number | null; requireEmail?: boolean },
    meta: RequestMeta,
  ): Promise<BookingSettingsDto> {
    await this.authz.requirePermission(actor, "settings.website", meta);
    const before = await this.getSettings(actor, meta);
    await this.db.batch([
      this.repo.saveSettingsStatement(input, actor.userId, iso(this.clock())),
      // Child age (migration 0057): only when sent, so the rest saves before that migration.
      ...(input.childUnderAge !== undefined ? [this.repo.childMaxAgeStatement(input.childUnderAge)] : []),
      ...(input.requireEmail !== undefined ? [this.repo.requireEmailStatement(input.requireEmail)] : []),
      this.log.auditStatement(actor.userId, "UPDATE_BOOKING_SETTINGS", "settings", "booking_settings",
        { ...before, updatedAt: undefined }, input, meta),
    ]);
    return this.getSettings(actor, meta);
  }

  // ================================================================ admin: change the stay dates

  private get moves(): BookingMoveRepository {
    return new BookingMoveRepository(this.db);
  }

  /** A stay that may move: still to come or waiting for payment, nothing cooked yet. */
  private async movable(row: BookingRow) {
    // Staff may also move a stay already checked in (it then waits for check-in on the new day); guests move
    // only confirmed stays (guestMoveInfo blocks the rest before getting here).
    if (row.booking_status !== "PENDING" && row.booking_status !== "CONFIRMED" && row.booking_status !== "CHECKED_IN") {
      throw new ConflictError("Only bookings waiting for payment, confirmed or checked in can change dates", "BOOKING_STATUS_INVALID");
    }
    const [items, orders, tarp] = await Promise.all([this.repo.items(row.id), this.moves.foodOrders(row.id), this.repo.tarp(row.id)]);
    if (orders.some((o) => (KITCHEN_STARTED as readonly string[]).includes(o.status))) {
      throw new ConflictError("The kitchen has started on a meal of this booking", "KITCHEN_STARTED");
    }
    // Every stay still on moves together (same dates for all the stays of a booking).
    const live = items.filter((i) => i.status === "ACTIVE");
    if (!live.length) throw new ConflictError("This booking has nothing to move", "BOOKING_STATUS_INVALID");
    const units = live.filter((i) => i.unit_id).map((i): RoomStay & { bookedSatang: number; name: string } => ({
      unitId: i.unit_id!, itemId: i.id, type: i.item_type as RoomStay["type"], guests: i.adults + i.children,
      bookedSatang: i.snapshot_subtotal_satang, name: i.unit_name_snapshot,
    }));
    const tents = live.filter((i) => !i.unit_id).reduce((acc, i) => acc + i.quantity, 0);
    return { units, tents, orders: orders.filter((o) => o.status !== "CANCELLED" && o.capacity_reserved > 0), tarps: tarp?.status === "ACTIVE" ? tarp.quantity : 0 };
  }

  /** Everything the day check needs for new check-in days in [from, to), read once. */
  private async moveInputs(row: BookingRow, today: string, from: string, to: string, ownHold: string | null = null): Promise<{ inputs: MoveInputs; plan: Awaited<ReturnType<BookingService["movable"]>> }> {
    const plan = await this.movable(row);
    const until = addDays(to, row.nights);
    const own = new Set(stayNights(row.check_in, row.check_out));
    let unitTaken: Set<string> | null = null;
    let rooms: MoveInputs["rooms"] = null;
    let tents: MoveInputs["tents"] = null;
    let tarps: MoveInputs["tarps"] = null;
    if (plan.units.length) {
      // A night is taken when any of the booking's houses / VIP tents is held by someone else (or blocked).
      unitTaken = new Set((await Promise.all(plan.units.map((u) => this.moves.unitTaken(u.unitId, row.id, from, until, ownHold)))).flatMap((t) => [...t]));
      // Every bookable room of the same types, with the nights others hold: where the stay may go instead.
      const all = await this.moves.bookableRooms([...new Set(plan.units.map((u) => u.type))]);
      const taken = await this.moves.roomsTaken(all.map((r) => r.id), row.id, from, until, ownHold);
      const byUnit = new Map<string, Set<string>>();
      for (const t of taken) (byUnit.get(t.unit_id) ?? byUnit.set(t.unit_id, new Set()).get(t.unit_id)!).add(t.stay_date);
      rooms = {
        stays: plan.units,
        candidates: all.map((r, i): RoomCandidate => ({ unitId: r.id, type: r.unit_type, maxGuests: r.max_guests, rank: i, taken: byUnit.get(r.id) ?? new Set() })),
      };
    }
    if (plan.tents > 0) {
      const [settings, nights, tarpNights, heldRows] = await Promise.all([
        this.moves.campingSettings(), this.moves.campingNights(from, until),
        plan.tarps > 0 ? this.moves.tarpNights(from, until) : Promise.resolve([]),
        ownHold?.startsWith(moveHold("")) ? this.moveRequests.campingHeld(ownHold.slice(moveHold("").length)) : Promise.resolve([]),
      ]);
      // Tents / tarps a guest's move request holds count as free for that request (they are its own).
      const held = new Map(heldRows.map((r) => [r.stay_date, r]));
      const byDate = new Map(nights.map((n) => [n.stay_date, n]));
      const tarpByDate = new Map(tarpNights.map((n) => [n.stay_date, n]));
      const need = plan.tents;
      tents = {
        need,
        // A night locked from the calendar takes no tents at all (the DB refuses a rising counter there).
        free: (d) => (settings?.is_enabled !== 1 || (byDate.get(d)?.closed ?? 0) !== 0 ? 0
          : (byDate.get(d)?.max_tents ?? settings.max_tents_per_night) - (byDate.get(d)?.tents_used ?? 0) + (own.has(d) ? need : 0) + (held.get(d)?.tents ?? 0)),
      };
      if (plan.tarps > 0) {
        tarps = {
          need: plan.tarps,
          free: (d) => (tarpByDate.get(d)?.max_tarps ?? settings?.max_tarps_per_night ?? 0) - (tarpByDate.get(d)?.tarps_used ?? 0) + (own.has(d) ? plan.tarps : 0)
            + (held.get(d)?.tarps ?? 0),
        };
      }
    }
    const food = plan.orders.map((o) => ({ offset: diffDays(row.check_in, o.service_date), categoryId: o.food_category_id, need: o.capacity_reserved }));
    const offsets = food.map((f) => f.offset);
    const capacity = await this.moves.foodCapacity(
      [...new Set(food.map((f) => f.categoryId))],
      addDays(from, Math.min(0, ...offsets)), addDays(to, Math.max(0, ...offsets) + 1),
    );
    const capKey = (c: string, d: string) => `${c}|${d}`;
    const capByKey = new Map(capacity.map((c) => [capKey(c.food_category_id, c.service_date), c]));
    const ownFood = new Map(plan.orders.map((o) => [capKey(o.food_category_id, o.service_date), o.capacity_reserved]));
    const defaults = new Map(plan.orders.map((o) => [o.food_category_id, o.default_daily_capacity]));
    const foodFree = (c: string, d: string) => {
      const cap = capByKey.get(capKey(c, d));
      const max = cap ? cap.max_quantity : defaults.get(c) ?? null;
      return max === null ? Number.POSITIVE_INFINITY : max - (cap?.used_quantity ?? 0) + (ownFood.get(capKey(c, d)) ?? 0);
    };
    return { inputs: { checkIn: row.check_in, nights: row.nights, today, unitTaken, rooms, tents, tarps, food, foodFree }, plan };
  }

  /** The calendar: for each day in [from, from + days), could the stay start there (same nights)? */
  async moveOptions(actor: AuthContext, code: string, from: string, days: number, meta: RequestMeta): Promise<BookingMoveOptionsDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    const today = todayIn(await this.quotes.timezone(), this.clock());
    return this.moveDays(row, today, from, days);
  }

  /** `earliest`: days before it read as PAST (a guest moves only so many days ahead). */
  private async moveDays(row: BookingRow, today: string, from: string, days: number, earliest: string | null = null): Promise<BookingMoveOptionsDto> {
    const { inputs } = await this.moveInputs(row, today, from, addDays(from, days));
    return {
      checkIn: row.check_in, checkOut: row.check_out, nights: row.nights, today,
      days: Array.from({ length: days }, (_, i) => addDays(from, i)).map((date) => {
        const state = moveDayState(date, inputs);
        return { date, state: earliest && date < earliest && state !== "CURRENT" ? "PAST" : state };
      }),
    };
  }

  /**
   * One new check-in day: the room each house / VIP-tent stay would have (its own when free, else the smallest
   * free room of the same type that fits), the rooms to choose from with their price for those nights, and the
   * nearest days the stay fits when it does not fit this one (60 days either side).
   */
  async moveRooms(actor: AuthContext, code: string, checkIn: string, meta: RequestMeta): Promise<BookingMoveRoomsDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    const today = todayIn(await this.quotes.timezone(), this.clock());
    return this.roomsOn(row, today, checkIn);
  }

  /**
   * For stays starting on `checkIn` (the booking's number of nights): the rooms of the same type that fit each
   * stay's guests — name in the booking's language, free on every night or not (`candidates` carry the nights
   * others hold), today's price for those nights. The stay's own room first, then the free ones.
   */
  private async roomOptions(row: BookingRow, stays: (RoomStay & { bookedSatang: number; name: string })[], candidates: RoomCandidate[], checkIn: string) {
    const nights = stayDates(checkIn, row.nights);
    const accommodation = new AccommodationRepository(this.db);
    const [names, units, rules] = await Promise.all([
      accommodation.translations(candidates.map((c) => c.unitId)),
      this.moves.bookableRooms([...new Set(stays.map((u) => u.type))]),
      stays.length ? new PricingRepository(this.db).activeUnitRules(checkIn, nights.at(-1)!) : Promise.resolve([]),
    ]);
    const unitRow = new Map(units.map((u) => [u.id, u]));
    const nameOf = (id: string) => {
      const byLang = Object.fromEntries(names.filter((n) => n.unit_id === id).map((n) => [n.language_code, n.name]));
      return pickTranslation(byLang, row.language_code) ?? unitRow.get(id)?.unit_code ?? id;
    };
    const priceOf = (id: string) => {
      const u = unitRow.get(id);
      if (!u) return 0;
      const base = u.base_price_satang;
      const mine = rules.filter((r) => (r.target_type === "UNIT" && r.unit_id === id) || (r.target_type === "UNIT_TYPE" && r.unit_type === u.unit_type));
      return nights.reduce((acc, d) => acc + nightPrice(mine, d, base), 0);
    };
    return (s: RoomStay) => {
      const free = new Set(roomsFor(s, candidates, nights).map((c) => c.unitId));
      return candidates
        .filter((c) => c.type === s.type && c.maxGuests >= s.guests)
        .map((c) => ({
          unitId: c.unitId, code: unitRow.get(c.unitId)?.unit_code ?? c.unitId, name: nameOf(c.unitId), maxGuests: c.maxGuests,
          free: free.has(c.unitId), own: c.unitId === s.unitId, priceSatang: priceOf(c.unitId),
        }))
        .sort((a, b) => Number(b.own) - Number(a.own) || Number(b.free) - Number(a.free));
    };
  }

  private async roomsOn(row: BookingRow, today: string, checkIn: string, earliest: string | null = null): Promise<BookingMoveRoomsDto> {
    const span = 60;
    const { inputs, plan } = await this.moveInputs(row, today, addDays(checkIn, -span), addDays(checkIn, span + 1));
    const found = moveDayState(checkIn, inputs);
    const state: MoveDayState = earliest && checkIn < earliest && found !== "CURRENT" ? "PAST" : found;
    const assigned = inputs.rooms ? assignRooms(checkIn, row.nights, inputs.rooms.stays, inputs.rooms.candidates) : null;
    const candidates = inputs.rooms?.candidates ?? [];
    const optionsFor = await this.roomOptions(row, plan.units, candidates, checkIn);
    return {
      checkIn, checkOut: addDays(checkIn, row.nights), state,
      stays: plan.units.map((s) => ({
        itemId: s.itemId, type: s.type, unitId: s.unitId, name: s.name, guests: s.guests, bookedSatang: s.bookedSatang,
        suggested: assigned?.get(s.itemId) ?? null,
        options: optionsFor(s),
      })),
      nearest: state === "OK" || state === "OTHER_UNITS" ? []
        : nearestDays(checkIn, inputs, span, 12).filter((d) => !earliest || d.date >= earliest).slice(0, 6)
          .map((d) => ({ checkIn: d.date, checkOut: addDays(d.date, row.nights), state: d.state })),
    };
  }

  /**
   * Moves the stay to start on `checkIn` (same number of nights). One D1 batch: dates, night locks or tent / tarp
   * counters, meals and their kitchen capacity — the database refuses anything that no longer fits. The price
   * the guest booked at stays (snapshots are never re-priced).
   */
  /**
   * Checks a move of the stay to `checkIn` (same nights) and works out the room of every house / VIP-tent stay:
   * the rooms asked for (`wanted`), else its own when free, else the smallest free room of the same type.
   * `ownHold`: the booking's own move hold (a guest's request), which does not count as taken.
   */
  private async planMove(row: BookingRow, checkIn: string, today: string, wanted: { itemId: string; unitId: string }[], ownHold: string | null = null) {
    const { inputs, plan } = await this.moveInputs(row, today, checkIn, addDays(checkIn, 1), ownHold);
    const refused: Partial<Record<MoveDayState, [number, string, string]>> = {
      CURRENT: [422, "SAME_DATES", "The booking already starts on that day"],
      PAST: [422, "DATE_IN_PAST", "That day has passed"],
      TOO_FAR: [422, "DATE_TOO_FAR", "That day is too far ahead"],
      TAKEN: [409, "DATES_UNAVAILABLE", "Those nights are not free"],
      TARP_FULL: [409, "TARP_FULL", "No tarp area is left on those nights"],
      FOOD_FULL: [409, "FOOD_UNAVAILABLE", "A meal of this booking is sold out on its new day"],
    };
    const state = moveDayState(checkIn, inputs);
    // Rooms chosen by staff (or, when the booked ones are taken, the ones the system suggests) — checked here.
    const pins = new Map(wanted.map((w) => [w.itemId, w.unitId]));
    if ([...pins.keys()].some((id) => !plan.units.some((u) => u.itemId === id)) || new Set(pins.values()).size !== pins.size) {
      throw new HttpError(422, "ROOM_NOT_FREE", "Those rooms do not suit this booking");
    }
    let rooms: Map<string, string> | null = null;
    if (plan.units.length && inputs.rooms && (state === "OK" || state === "OTHER_UNITS")) {
      rooms = assignRooms(checkIn, row.nights, inputs.rooms.stays, inputs.rooms.candidates, pins);
      if (!rooms) throw new HttpError(409, "ROOM_NOT_FREE", "A room chosen is not free on those nights");
    }
    const no = refused[state];
    if (no) throw new HttpError(no[0], no[1], no[2]);
    const changes = plan.units.filter((u) => rooms && rooms.get(u.itemId) !== u.unitId);
    const newNames = new Map<string, string>();
    if (changes.length) {
      const names = await new AccommodationRepository(this.db).translations(changes.map((u) => rooms!.get(u.itemId)!));
      const codes = new Map((await this.moves.bookableRooms([...new Set(changes.map((u) => u.type))])).map((r) => [r.id, r.unit_code]));
      for (const u of changes) {
        const to = rooms!.get(u.itemId)!;
        const byLang = Object.fromEntries(names.filter((n) => n.unit_id === to).map((n) => [n.language_code, n.name]));
        newNames.set(u.itemId, pickTranslation(byLang, row.language_code) ?? codes.get(to) ?? to);
      }
    }

    return { plan, rooms, changes, newNames };
  }

  async moveDates(actor: AuthContext, code: string, checkIn: string, meta: RequestMeta, wanted: { itemId: string; unitId: string }[] = []) {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    // A guest's move waiting for its transfer / slip holds other nights: staff settle that first.
    if ((await this.moveRequests.forBooking(row.id)).some((r) => r.status === "AWAITING_PAYMENT" || r.status === "REVIEWING")) {
      throw new ConflictError("The guest asked to move this stay; settle that request first", "MOVE_REQUEST_OPEN");
    }
    const today = todayIn(await this.quotes.timezone(), this.clock());
    const { plan, rooms, changes, newNames } = await this.planMove(row, checkIn, today, wanted);
    const checkOut = addDays(checkIn, row.nights);
    const now = iso(this.clock());
    let results;
    try {
      results = await this.db.batch(this.moves.moveStatements({
        bookingId: row.id,
        from: { checkIn: row.check_in, checkOut: row.check_out },
        to: { checkIn, checkOut },
        offset: diffDays(row.check_in, checkIn),
        units: plan.units.map((u) => (newNames.has(u.itemId)
          ? { unitId: rooms!.get(u.itemId)!, itemId: u.itemId, rename: newNames.get(u.itemId)! }
          : { unitId: u.unitId, itemId: u.itemId })),
        tents: plan.tents,
        tarps: plan.tarps,
        now,
      }));
    } catch (error) {
      // Taken between the calendar and the click: the whole batch rolled back, nothing moved.
      const text = String(error);
      if (/BOOKING_ITEM_UNIT_CHANGE_INVALID/.test(text)) throw new ConflictError("That room can no longer take this stay", "ROOM_NOT_FREE");
      if (/booking_unit_nights|tents_used/.test(text)) throw new ConflictError("Those nights are not free", "DATES_UNAVAILABLE");
      if (/tarps_used/.test(text)) throw new ConflictError("No tarp area is left on those nights", "TARP_FULL");
      if (/used_quantity/.test(text)) throw new ConflictError("A meal of this booking is sold out on its new day", "FOOD_UNAVAILABLE");
      throw error;
    }
    if (!results[0]?.results.length) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_CHANGED");
    const wasIn = row.booking_status === "CHECKED_IN";
    await this.log.auditStatement(actor.userId, "MOVE_BOOKING", "bookings", row.id,
      { checkIn: row.check_in, checkOut: row.check_out, rooms: changes.map((u) => ({ itemId: u.itemId, unitId: u.unitId, name: u.name })), ...(wasIn ? { status: "CHECKED_IN" } : {}) },
      { checkIn, checkOut, rooms: changes.map((u) => ({ itemId: u.itemId, unitId: rooms!.get(u.itemId), name: newNames.get(u.itemId) })), ...(wasIn ? { status: "CONFIRMED" } : {}) }, meta).run();
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }


  // ================================================================ admin: another house / VIP tent, same dates

  /** The houses / VIP tents of a booking that may still change room (waiting for payment or confirmed), and the rooms others hold on its nights. */
  private async roomSwapInputs(row: BookingRow) {
    if (row.booking_status !== "PENDING" && row.booking_status !== "CONFIRMED") {
      throw new ConflictError("Only bookings waiting for payment or confirmed can change rooms", "BOOKING_STATUS_INVALID");
    }
    const stays = (await this.repo.items(row.id)).filter((i) => i.status === "ACTIVE" && i.unit_id)
      .map((i): RoomStay & { bookedSatang: number; name: string } => ({
        unitId: i.unit_id!, itemId: i.id, type: i.item_type as RoomStay["type"], guests: i.adults + i.children,
        bookedSatang: i.snapshot_subtotal_satang, name: i.unit_name_snapshot,
      }));
    if (!stays.length) throw new ConflictError("This booking has no house or VIP tent", "BOOKING_STATUS_INVALID");
    const all = await this.moves.bookableRooms([...new Set(stays.map((u) => u.type))]);
    const taken = await this.moves.roomsTaken(all.map((r) => r.id), row.id, row.check_in, row.check_out);
    const byUnit = new Map<string, Set<string>>();
    for (const t of taken) (byUnit.get(t.unit_id) ?? byUnit.set(t.unit_id, new Set()).get(t.unit_id)!).add(t.stay_date);
    const candidates = all.map((r, i): RoomCandidate => ({ unitId: r.id, type: r.unit_type, maxGuests: r.max_guests, rank: i, taken: byUnit.get(r.id) ?? new Set() }));
    return { stays, candidates, codes: new Map(all.map((r) => [r.id, r.unit_code])) };
  }

  /** The rooms each stay of the booking could have instead, on the dates it has (free ones can be chosen). */
  async roomChoices(actor: AuthContext, code: string, meta: RequestMeta): Promise<BookingRoomChoicesDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    const { stays, candidates } = await this.roomSwapInputs(row);
    const optionsFor = await this.roomOptions(row, stays, candidates, row.check_in);
    return {
      checkIn: row.check_in, checkOut: row.check_out,
      stays: stays.map((s) => ({ itemId: s.itemId, type: s.type, unitId: s.unitId, name: s.name, guests: s.guests, bookedSatang: s.bookedSatang, options: optionsFor(s) })),
    };
  }

  /**
   * Puts stays of the booking in other rooms of the same type, same dates (`wanted`: the room of each stay that
   * changes; stays not named keep theirs). One D1 batch: the nights of the old rooms are released and those of the
   * new ones taken — a room taken meanwhile fails the whole batch. The price the guest booked at stays.
   */
  async changeRooms(actor: AuthContext, code: string, wanted: { itemId: string; unitId: string }[], meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.expireIfDue(await this.findOr404(code));
    // A guest's move waiting for its transfer / slip names rooms of its own: staff settle that first.
    if ((await this.moveRequests.forBooking(row.id)).some((r) => r.status === "AWAITING_PAYMENT" || r.status === "REVIEWING")) {
      throw new ConflictError("The guest asked to move this stay; settle that request first", "MOVE_REQUEST_OPEN");
    }
    const { stays, candidates, codes } = await this.roomSwapInputs(row);
    const pins = new Map(wanted.map((w) => [w.itemId, w.unitId]));
    if (!pins.size || [...pins.keys()].some((id) => !stays.some((u) => u.itemId === id)) || new Set(pins.values()).size !== pins.size) {
      throw new HttpError(422, "ROOM_NOT_FREE", "Those rooms do not suit this booking");
    }
    // Stays not named keep their room: pinned to it, so the matching never moves them to make space.
    for (const s of stays) if (!pins.has(s.itemId)) pins.set(s.itemId, s.unitId);
    const rooms = assignRooms(row.check_in, row.nights, stays, candidates, pins);
    if (!rooms) throw new HttpError(409, "ROOM_NOT_FREE", "A room chosen is not free on those nights");
    const changes = stays.filter((u) => rooms.get(u.itemId) !== u.unitId);
    if (!changes.length) throw new HttpError(422, "SAME_ROOM", "The booking already has those rooms");
    const names = await new AccommodationRepository(this.db).translations(changes.map((u) => rooms.get(u.itemId)!));
    const newNames = new Map(changes.map((u) => {
      const to = rooms.get(u.itemId)!;
      const byLang = Object.fromEntries(names.filter((n) => n.unit_id === to).map((n) => [n.language_code, n.name]));
      return [u.itemId, pickTranslation(byLang, row.language_code) ?? codes.get(to) ?? to] as const;
    }));
    // The batch is tied to this timestamp: it must differ from the one the booking carries.
    const stamp = this.clock();
    const now = iso(stamp) === row.updated_at ? iso(new Date(stamp.getTime() + 1)) : iso(stamp);
    let results;
    try {
      results = await this.db.batch(this.moves.changeRoomStatements({
        bookingId: row.id, checkIn: row.check_in, checkOut: row.check_out, now,
        units: stays.map((u) => (newNames.has(u.itemId)
          ? { unitId: rooms.get(u.itemId)!, itemId: u.itemId, rename: newNames.get(u.itemId)! }
          : { unitId: u.unitId, itemId: u.itemId })),
      }));
    } catch (error) {
      // Taken between the list and the click: the whole batch rolled back, nothing changed.
      const text = String(error);
      if (/BOOKING_ITEM_UNIT_CHANGE_INVALID/.test(text)) throw new ConflictError("That room can no longer take this stay", "ROOM_NOT_FREE");
      if (/booking_unit_nights/.test(text)) throw new ConflictError("A room chosen is not free on those nights", "ROOM_NOT_FREE");
      throw error;
    }
    if (!results[0]?.results.length) throw new ConflictError("The booking changed meanwhile, please reload", "BOOKING_CHANGED");
    await this.log.auditStatement(actor.userId, "CHANGE_BOOKING_ROOM", "bookings", row.id,
      { rooms: changes.map((u) => ({ itemId: u.itemId, unitId: u.unitId, name: u.name })) },
      { rooms: changes.map((u) => ({ itemId: u.itemId, unitId: rooms.get(u.itemId), name: newNames.get(u.itemId) })) }, meta).run();
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  // ================================================================ staff correct the guest's contact details

  /**
   * Name, phone, e-mail, LINE ID of a booking (bookings.edit). The new phone is the one the guest then finds / changes
   * the booking with. Audited with what changed (the old and new values, as for any staff change of the booking).
   */
  async updateCustomer(actor: AuthContext, code: string, input: { name: string; phone: string; email: string | null; lineId: string | null },
    meta: RequestMeta): Promise<AdminBookingDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const row = await this.findOr404(code);
    const phoneNormalized = normalizePhone(input.phone);
    if (!phoneNormalized) throw new ValidationError({ phone: "INVALID_PHONE" });
    const before = { name: row.customer_name, phone: row.customer_phone, email: row.customer_email, lineId: row.customer_line_id };
    const after = { name: input.name, phone: input.phone, email: input.email, lineId: input.lineId };
    const changed = (Object.keys(after) as (keyof typeof after)[]).filter((k) => (before[k] ?? null) !== (after[k] ?? null));
    if (!changed.length) return this.toAdmin(row);
    const pick = (o: typeof before) => Object.fromEntries(changed.map((k) => [k, o[k] ?? null]));
    await this.db.batch([
      this.repo.updateCustomerStatement(row.id, { ...input, phoneNormalized }, iso(this.clock())),
      this.log.auditStatement(actor.userId, "EDIT_BOOKING_CUSTOMER", "bookings", row.id, pick(before), pick(after), meta),
    ]);
    return this.toAdmin((await this.repo.findByCode(row.booking_code))!);
  }

  // ================================================================ guest moves the stay (migration 0045)

  private get moveRequests(): MoveRequestRepository {
    return new MoveRequestRepository(this.db);
  }

  async getMoveSettings(actor: AuthContext, meta: RequestMeta): Promise<MoveSettingsDto> {
    await this.authz.requirePermission(actor, "bookings.view", meta);
    return toMoveSettingsDto(await this.moveRequests.settings());
  }

  /** On / off, fee, days before check-in, moves per booking, how long new nights are held. The fee needs pricing.edit. */
  async saveMoveSettings(actor: AuthContext, input: Omit<MoveSettingsDto, "updatedAt">, meta: RequestMeta): Promise<MoveSettingsDto> {
    await this.authz.requirePermission(actor, "bookings.edit", meta);
    const before = toMoveSettingsDto(await this.moveRequests.settings());
    if (input.feeSatang !== before.feeSatang) await this.authz.requirePermission(actor, "pricing.edit", meta);
    await this.db.batch([
      this.moveRequests.saveSettingsStatement({ ...input, userId: actor.userId, now: iso(this.clock()) }),
      this.log.auditStatement(actor.userId, "UPDATE_MOVE_SETTINGS", "settings", "move_settings", { ...before, updatedAt: undefined }, input, meta),
    ]);
    return toMoveSettingsDto(await this.moveRequests.settings());
  }

  /** Where a guest stands: may they move, until when, what it costs, and their open (or last) request. */
  private async guestMoveContext(row: BookingRow) {
    const settings = await this.moveRequests.settings();
    const today = todayIn(await this.quotes.timezone(), this.clock());
    const requests = await this.moveRequests.forBooking(row.id);
    const items = (await this.repo.items(row.id)).filter((i) => i.status === "ACTIVE");
    const earliest = addDays(today, settings.min_days_before);
    const used = requests.filter((r) => r.status === "APPROVED").length;
    let blocked: string | null = null;
    if (settings.is_enabled !== 1) blocked = "MOVE_NOT_OFFERED";
    else if (row.booking_status !== "CONFIRMED") blocked = "MOVE_NOT_CONFIRMED";
    else if (row.check_in < earliest) blocked = "MOVE_TOO_LATE";
    else if (used >= settings.max_moves) blocked = "MOVE_LIMIT";
    const open = requests.find((r) => r.status === "AWAITING_PAYMENT" || r.status === "REVIEWING") ?? null;
    return { settings, today, earliest, requests, open, items, blocked, movesLeft: Math.max(0, settings.max_moves - used) };
  }

  private async guestMoveDto(row: BookingRow, r: MoveRequestRow): Promise<GuestMoveRequestDto> {
    const waiting = r.status === "AWAITING_PAYMENT" && r.amount_satang > 0;
    return { ...toMoveRequestDto(r), paymentInstructions: waiting ? await this.instructionsFor(row.id, r.amount_satang) : null };
  }

  /** Where and how much to transfer: the account copied onto the booking (the slip check compares the receiver with it). */
  private async instructionsFor(bookingId: string, amount: number): Promise<PaymentInstructionsDto | null> {
    const [snapshot, paySettings] = await Promise.all([this.payments.snapshot(bookingId), this.payments.settings()]);
    if (!snapshot || !paySettings) return null;
    return {
      bankName: snapshot.bank_name_snapshot,
      accountName: snapshot.account_name_snapshot,
      accountNumber: snapshot.account_number_snapshot,
      promptpayNumber: snapshot.promptpay_number_snapshot,
      qrUrl: publicMediaUrl(snapshot.payment_qr_snapshot, this.mediaBaseUrl),
      amountDueSatang: amount,
      channels: availableChannels(paySettings, {
        promptpay: snapshot.promptpay_number_snapshot, accountNumber: snapshot.account_number_snapshot, qr: snapshot.payment_qr_snapshot,
      }, false),
      promptpayPayload: snapshot.promptpay_number_snapshot && amount > 0 ? promptpayPayload(snapshot.promptpay_number_snapshot, amount) : null,
    };
  }

  async guestMoveStart(code: string, phone: string, meta: RequestMeta): Promise<GuestMoveStartDto> {
    const row = await this.guestBooking(code, phone, meta);
    const c = await this.guestMoveContext(row);
    const last = c.open ?? c.requests[0] ?? null;
    return {
      bookingCode: row.booking_code, customerName: row.customer_name, checkIn: row.check_in, checkOut: row.check_out, nights: row.nights,
      stays: c.items.map((i) => ({ itemId: i.id, name: i.unit_name_snapshot })),
      feeSatang: c.settings.fee_satang, minDaysBefore: c.settings.min_days_before, movesLeft: c.movesLeft, earliest: c.earliest,
      blocked: c.open ? null : c.blocked,
      request: last ? await this.guestMoveDto(row, last) : null,
    };
  }

  private async guestMovable(code: string, phone: string, meta: RequestMeta) {
    const row = await this.guestBooking(code, phone, meta);
    const c = await this.guestMoveContext(row);
    if (c.open) throw new ConflictError("A move of this booking is already waiting", "MOVE_REQUEST_OPEN");
    if (c.blocked) throw new ConflictError("This booking cannot be moved online", c.blocked);
    return { row, c };
  }

  async guestMoveCalendar(code: string, phone: string, from: string, days: number, meta: RequestMeta): Promise<BookingMoveOptionsDto> {
    const { row, c } = await this.guestMovable(code, phone, meta);
    return this.moveDays(row, c.today, from, days, c.earliest);
  }

  async guestMoveRooms(code: string, phone: string, checkIn: string, meta: RequestMeta): Promise<BookingMoveRoomsDto> {
    const { row, c } = await this.guestMovable(code, phone, meta);
    return this.roomsOn(row, c.today, checkIn, c.earliest);
  }

  /** Price of each room for these nights (pricing rules of that room / type, else its base price). */
  private async roomPrices(unitIds: string[], checkIn: string, nights: number): Promise<Map<string, number>> {
    const dates = stayDates(checkIn, nights);
    const [units, rules] = await Promise.all([
      this.moves.bookableRooms(["HOUSE", "VIP_TENT"]),
      new PricingRepository(this.db).activeUnitRules(checkIn, dates.at(-1)!),
    ]);
    const byId = new Map(units.map((u) => [u.id, u]));
    return new Map(unitIds.map((id) => {
      const u = byId.get(id);
      if (!u) return [id, 0];
      const mine = rules.filter((r) => (r.target_type === "UNIT" && r.unit_id === id) || (r.target_type === "UNIT_TYPE" && r.unit_type === u.unit_type));
      return [id, dates.reduce((acc, d) => acc + nightPrice(mine, d, u.base_price_satang), 0)];
    }));
  }

  /**
   * The guest asks to move the stay: the new nights are held (blocks) while they transfer the fee + any higher
   * price of the new nights. Nothing about the booking changes until the slip is verified.
   */
  async guestMoveRequest(code: string, phone: string, checkIn: string, wanted: { itemId: string; unitId: string }[], meta: RequestMeta): Promise<GuestMoveRequestDto> {
    const { row, c } = await this.guestMovable(code, phone, meta);
    if (checkIn < c.earliest) throw new HttpError(422, "DATE_TOO_SOON", "That day is too close");
    const { plan, rooms, newNames } = await this.planMove(row, checkIn, c.today, wanted);
    const target = (u: (typeof plan.units)[number]) => rooms?.get(u.itemId) ?? u.unitId;
    const prices = await this.roomPrices(plan.units.map(target), checkIn, row.nights);
    const diff = Math.max(0, plan.units.reduce((acc, u) => acc + (prices.get(target(u)) ?? 0) - u.bookedSatang, 0));
    const fee = c.settings.fee_satang;
    const now = this.clock();
    const at = iso(now);
    const id = newId();
    const roomsList: MoveRoomDto[] = plan.units.map((u) => ({
      itemId: u.itemId, fromUnitId: u.unitId, fromName: u.name, toUnitId: target(u), toName: newNames.get(u.itemId) ?? u.name,
    }));
    const req: Omit<MoveRequestRow, "reason" | "decided_at" | "updated_at" | "status"> = {
      id, booking_id: row.id, from_check_in: row.check_in, from_check_out: row.check_out, to_check_in: checkIn,
      to_check_out: addDays(checkIn, row.nights), rooms_json: JSON.stringify(roomsList), fee_satang: fee, diff_satang: diff,
      amount_satang: fee + diff, expires_at: iso(addMs(now, c.settings.pay_minutes * 60_000)), created_at: at,
    };
    // Hold the new nights the booking does not already have (a move by a day keeps the nights it shares).
    const own = new Set((await this.moves.ownNights(row.id)).map((n) => `${n.unit_id}|${n.stay_date}`));
    const holds = plan.units.flatMap((u) => stayDates(checkIn, row.nights)
      .filter((d) => !own.has(`${target(u)}|${d}`))
      .map((d) => this.moveRequests.holdStatement(id, target(u), d, at)));
    // Own-tent camping: hold the tents (and tarp areas) on the new nights the booking does not already have.
    if (plan.tents > 0) {
      const ownDates = new Set(stayNights(row.check_in, row.check_out));
      for (const d of stayDates(checkIn, row.nights).filter((x) => !ownDates.has(x))) {
        holds.push(...this.moveRequests.holdCampingStatements(id, d, plan.tents, plan.tarps, at));
      }
    }
    try {
      await this.db.batch([
        this.moveRequests.insertStatement(req),
        ...holds,
        this.log.eventStatement("GUEST_MOVE_REQUESTED", "INFO", meta, { identifier: row.booking_code }),
        ...(this.outbox?.moveEvent ? await this.outbox.moveEvent(id, row.id, "REQUESTED", at) : []),
      ]);
    } catch (error) {
      const text = String(error);
      if (/ux_move_requests_open|UNIQUE constraint failed: booking_move_requests/.test(text)) throw new ConflictError("A move of this booking is already waiting", "MOVE_REQUEST_OPEN");
      if (/booking_unit_nights|tents_used/.test(text)) throw new ConflictError("Those nights are not free", "DATES_UNAVAILABLE");
      if (/tarps_used/.test(text)) throw new ConflictError("No tarp area is left on those nights", "TARP_FULL");
      throw error;
    }
    // Nothing to pay (no fee, no higher price): the stay moves now.
    if (req.amount_satang === 0) await this.settleMove(id, null);
    return this.guestMoveDto(row, (await this.moveRequests.find(id))!);
  }

  /** The booking's move waiting for a transfer / being checked, if any. */
  async openMoveRequest(bookingId: string): Promise<MoveRequestRow | null> {
    return (await this.moveRequests.forBooking(bookingId)).find((r) => r.status === "AWAITING_PAYMENT" || r.status === "REVIEWING") ?? null;
  }

  /** AWAITING_PAYMENT → REVIEWING (the slip came in, before the time ran out); RETURNING id. */
  moveReviewingStatement(requestId: string, now: string): D1PreparedStatementLike {
    return this.moveRequests.statusStatement(requestId, ["AWAITING_PAYMENT"], "REVIEWING", now, { notExpiredAt: now });
  }

  async moveEventStatements(requestId: string, bookingId: string, event: MoveEvent, now: string): Promise<D1PreparedStatementLike[]> {
    return this.outbox?.moveEvent ? this.outbox.moveEvent(requestId, bookingId, event, now) : [];
  }

  /** The guest gives up a move still waiting for the transfer: the held nights go back. */
  async guestMoveCancel(code: string, phone: string, meta: RequestMeta): Promise<GuestMoveRequestDto> {
    const row = await this.guestBooking(code, phone, meta);
    const open = (await this.moveRequests.forBooking(row.id)).find((r) => r.status === "AWAITING_PAYMENT");
    if (!open) throw new ConflictError("No move is waiting for a transfer", "MOVE_REQUEST_NOT_OPEN");
    await this.db.batch([
      this.moveRequests.statusStatement(open.id, ["AWAITING_PAYMENT"], "CANCELLED", iso(this.clock())),
      ...this.moveRequests.releaseStatements(open.id),
    ]);
    return this.guestMoveDto(row, (await this.moveRequests.find(open.id))!);
  }

  /**
   * Statements that carry out a paid move (in the batch that marks its payment verified): the held nights go back,
   * the stay moves to its new dates / rooms, the fee + higher price join the booking's money, the request is APPROVED
   * and staff hear about it. When the move no longer fits (dates gone, kitchen started, booking changed), the
   * statements mark it FAILED instead (the money received shows as overpaid, for staff to refund or settle).
   */
  async moveSettleStatements(requestId: string, decidedBy: string | null, now: string): Promise<D1PreparedStatementLike[]> {
    const r = await this.moveRequests.find(requestId);
    if (!r || (r.status !== "AWAITING_PAYMENT" && r.status !== "REVIEWING")) return [];
    const row = await this.repo.findById(r.booking_id);
    const fail = async (reason: string) => [
      this.moveRequests.statusStatement(r.id, ["AWAITING_PAYMENT", "REVIEWING"], "FAILED", now, { reason, decidedBy }),
      ...this.moveRequests.releaseStatements(r.id),
      ...(this.outbox?.moveEvent ? await this.outbox.moveEvent(r.id, r.booking_id, "FAILED", now) : []),
    ];
    if (!row || row.booking_status !== "CONFIRMED" || row.check_in !== r.from_check_in) return fail("BOOKING_CHANGED");
    const roomsList = JSON.parse(r.rooms_json) as MoveRoomDto[];
    let planned;
    try {
      const today = todayIn(await this.quotes.timezone(), this.clock());
      planned = await this.planMove(row, r.to_check_in, today, roomsList.map((x) => ({ itemId: x.itemId, unitId: x.toUnitId })), moveHold(r.id));
    } catch (error) {
      return fail(error instanceof HttpError ? error.code : "MOVE_FAILED");
    }
    const { plan, rooms, newNames } = planned;
    return [
      ...this.moveRequests.releaseStatements(r.id),
      ...this.moves.moveStatements({
        bookingId: row.id,
        from: { checkIn: row.check_in, checkOut: row.check_out },
        to: { checkIn: r.to_check_in, checkOut: r.to_check_out },
        offset: diffDays(row.check_in, r.to_check_in),
        units: plan.units.map((u) => (newNames.has(u.itemId)
          ? { unitId: rooms!.get(u.itemId)!, itemId: u.itemId, rename: newNames.get(u.itemId)! }
          : { unitId: u.unitId, itemId: u.itemId })),
        tents: plan.tents,
        tarps: plan.tarps,
        now,
      }),
      ...(r.amount_satang > 0 ? [this.moveRequests.chargeStatement(row.id, r.to_check_in, r.amount_satang, now)] : []),
      this.moveRequests.approvedStatement(r.id, row.id, r.to_check_in, now, decidedBy),
      ...(this.outbox?.moveEvent ? await this.outbox.moveEvent(r.id, row.id, "APPROVED", now) : []),
    ];
  }

  /** After the settling batch: a request still open there did not move (booking changed in between) — FAILED. */
  async moveSettleCheck(requestId: string, decidedBy: string | null): Promise<void> {
    const r = await this.moveRequests.find(requestId);
    if (!r || (r.status !== "AWAITING_PAYMENT" && r.status !== "REVIEWING")) return;
    const now = iso(this.clock());
    await this.db.batch([
      this.moveRequests.statusStatement(r.id, ["AWAITING_PAYMENT", "REVIEWING"], "FAILED", now, { reason: "BOOKING_CHANGED", decidedBy }),
      ...this.moveRequests.releaseStatements(r.id),
      ...(this.outbox?.moveEvent ? await this.outbox.moveEvent(r.id, r.booking_id, "FAILED", now) : []),
    ]);
  }

  /** Settles a move on its own (nothing to pay). */
  private async settleMove(requestId: string, decidedBy: string | null): Promise<void> {
    const now = iso(this.clock());
    try {
      await this.db.batch(await this.moveSettleStatements(requestId, decidedBy, now));
    } catch {
      // A night taken in between (the batch rolled back): the request is closed as FAILED below.
    }
    await this.moveSettleCheck(requestId, decidedBy);
  }

  /** Staff turned the move's slip down: the request ends, the held nights go back, staff hear about it. */
  async moveRejectStatements(requestId: string, reason: string, decidedBy: string, now: string): Promise<D1PreparedStatementLike[]> {
    const r = await this.moveRequests.find(requestId);
    if (!r) return [];
    return [
      this.moveRequests.statusStatement(r.id, ["REVIEWING"], "REJECTED", now, { reason, decidedBy }),
      ...this.moveRequests.releaseStatements(r.id),
      ...(this.outbox?.moveEvent ? await this.outbox.moveEvent(r.id, r.booking_id, "REJECTED", now) : []),
    ];
  }

  /** Cron: requests not paid in time (EXPIRED) or on a booking no longer confirmed (CANCELLED) release their nights. */
  async expireMoveRequests(): Promise<number> {
    const now = iso(this.clock());
    let n = 0;
    for (const r of await this.moveRequests.ended(now)) {
      const results = await this.db.batch([
        this.moveRequests.statusStatement(r.id, r.why === "EXPIRED" ? ["AWAITING_PAYMENT"] : ["AWAITING_PAYMENT", "REVIEWING"], r.why, now),
        ...this.moveRequests.releaseStatements(r.id),
      ]);
      if (results[0]?.results.length) n++;
    }
    return n;
  }

  private async findOr404(code: string): Promise<BookingRow> {
    const row = BOOKING_CODE_PATTERN.test(code) ? await this.repo.findByCode(code) : null;
    if (!row) throw new NotFoundError("Booking not found", "BOOKING_NOT_FOUND");
    return row;
  }

  // ================================================================ DTOs (from snapshots, never from current prices)

  private async toPublic(row: BookingRow): Promise<PublicBookingDto> {
    // Payment details only while the booking is still waiting for money…
    const awaitingPayment = row.booking_status === "PENDING" && (row.payment_status === "UNPAID" || row.payment_status === "REJECTED");
    // …or, on a deposit plan, while the confirmed booking still owes the rest (the guest may transfer it before the stay).
    const owing = row.booking_status === "CONFIRMED" && row.deposit_satang !== null;
    const [items, included, food, snapshot, lineUpdates, tarp, paySettings, payments] = await Promise.all([
      this.repo.items(row.id),
      this.repo.includedMeals(row.id),
      this.repo.food(row.id),
      this.payments.snapshot(row.id),
      this.lineStatus ? this.lineStatus(row) : Promise.resolve({ available: false, linked: false }),
      this.repo.tarp(row.id),
      awaitingPayment || owing ? this.payments.settings() : Promise.resolve(null),
      this.payments.payments(row.id),
    ]);
    const [bedRows, petRows, moves, massageRows, promoRows] = await Promise.all([
      this.extraBeds.forBooking(row.id), this.petRepo.forBooking(row.id), this.moveRequests.forBooking(row.id), this.massageRepo.forBooking(row.id),
      this.promoRepo.forBooking(row.id),
    ]);
    const promosOf = (itemId: string) => promoRows.filter((p) => p.booking_item_id === itemId).map(toStayPromotion);
    const promotionSavingsSatang = promoRows.reduce((acc, p) => acc + promotionSaving(toStayPromotion(p)), 0);
    const massages = massageRows.map(toMassageLine);
    const massageSubtotalSatang = massages.reduce((acc, l) => acc + l.subtotalSatang, 0);
    const beds = new Map(bedRows.map((e) => [e.booking_item_id, e]));
    const pets = new Map(petRows.map((e) => [e.booking_item_id, e]));
    const rejected = payments.filter((p) => p.status === "REJECTED").at(-1);
    const paidSatang = paidOf(payments);
    const balanceSatang = balanceDue(row.total_satang, paidSatang);
    // Asked online: the deposit on a deposit plan, else the whole total.
    const dueNow = dueOnline(row);
    // Always the account copied onto the booking: the slip check compares the receiver with it.
    const instructions = (amount: number, paypal: boolean): PaymentInstructionsDto | null => snapshot && paySettings ? {
      bankName: snapshot.bank_name_snapshot,
      accountName: snapshot.account_name_snapshot,
      accountNumber: snapshot.account_number_snapshot,
      promptpayNumber: snapshot.promptpay_number_snapshot,
      qrUrl: publicMediaUrl(snapshot.payment_qr_snapshot, this.mediaBaseUrl),
      amountDueSatang: amount,
      channels: availableChannels(paySettings, {
        promptpay: snapshot.promptpay_number_snapshot, accountNumber: snapshot.account_number_snapshot, qr: snapshot.payment_qr_snapshot,
      }, paypal),
      promptpayPayload: snapshot.promptpay_number_snapshot && amount > 0 ? promptpayPayload(snapshot.promptpay_number_snapshot, amount) : null,
    } : null;
    // Payments sent after the booking was confirmed: the rest of the deposit.
    const later = row.confirmed_at ? payments.filter((p) => p.submitted_at > row.confirmed_at!) : [];
    const reviewing = payments.some((p) => p.status === "PENDING_VERIFICATION");
    const lastLater = later.at(-1);
    // Stays in the order chosen; one cancelled alone by staff (the booking goes on) is marked so.
    const stays = items.map((i): QuoteItemDto => ({
      id: i.id,
      status: i.cancelled_at ? "CANCELLED" : "ACTIVE",
      cancelReason: i.cancel_reason,
      type: i.item_type,
      unitId: i.unit_id,
      slug: i.slug,
      name: i.unit_name_snapshot,
      quantity: i.quantity,
      pricingType: i.pricing_type,
      nightly: i.nightly_prices_json ? (JSON.parse(i.nightly_prices_json) as NightPriceDto[]) : [],
      subtotalSatang: i.snapshot_subtotal_satang,
      adults: i.adults,
      children: i.children,
      payLaterSatang: i.pay_later_satang,
      ...(beds.has(i.id) ? { extraBeds: bedLine(beds.get(i.id)!) } : {}),
      ...(pets.has(i.id) ? { pets: petLine(pets.get(i.id)!) } : {}),
      ...(promosOf(i.id).length ? { promotions: promosOf(i.id) } : {}),
    }));
    const cancelledAlone = new Set(items.filter((i) => i.cancelled_at).map((i) => i.id));
    const live = stays.filter((x) => x.status === "ACTIVE");
    const ended = row.booking_status === "CANCELLED" || row.booking_status === "EXPIRED";
    return {
      bookingCode: row.booking_code,
      status: row.booking_status as BookingStatus,
      paymentStatus: row.payment_status as PaymentStatus,
      customerName: row.customer_name,
      customerPhoneMasked: maskPhone(row.customer_phone),
      expiresAt: row.booking_status === "PENDING" ? row.expires_at : null,
      createdAt: row.created_at,
      lineUpdates,
      paymentInstructions: awaitingPayment ? instructions(dueNow, this.paypalReady) : null,
      // The rest by transfer + slip only (no PayPal): staff or the verification service check it like the deposit.
      balancePayment: owing && balanceSatang > 0 && snapshot && paySettings ? {
        instructions: reviewing ? null : instructions(balanceSatang, false),
        reviewing,
        rejectedReason: !reviewing && lastLater?.status === "REJECTED" ? lastLater.rejected_reason ?? "" : null,
      } : null,
      paymentRejectedReason: rejected?.rejected_reason ?? null,
      cancelReason: row.booking_status === "CANCELLED" ? row.cancel_reason : null,
      checkIn: row.check_in,
      checkOut: row.check_out,
      nights: row.nights,
      adults: row.adults,
      children: row.children,
      items: stays,
      item: live[0] ?? stays[0]!,
      // The tarp area belongs to the camping stay: gone with it when staff cancelled that stay alone.
      tarp: tarp && (tarp.status === "ACTIVE" || ended) ? {
        quantity: tarp.quantity, pricePerNightSatang: tarp.price_per_night_satang, nights: tarp.number_of_nights, subtotalSatang: tarp.subtotal_satang,
      } : null,
      // Meals of a stay cancelled alone went with it; with several stays, each meal says which stay it comes with.
      includedMeals: included.filter((m) => !cancelledAlone.has(m.booking_item_id)).map((m) => ({
        categoryCode: m.category_code, name: m.meal_name_snapshot, personsPerNight: m.persons_per_night_snapshot, nights: m.number_of_nights,
        ...(live.length > 1 ? { stayName: m.stay_name } : {}),
      })),
      food: food.filter((f) => ended || f.status !== "CANCELLED").map((f): FoodLineDto => ({
        optionId: f.food_option_id,
        categoryCode: f.category_code_snapshot,
        name: f.option_name_snapshot,
        serviceDate: f.service_date,
        servedDate: f.served_date,
        servedTime: f.served_time,
        pricingType: f.pricing_type_snapshot,
        adults: f.adults,
        children: f.children,
        quantity: f.quantity,
        includedQuantity: f.included_quantity,
        unitPriceSatang: f.unit_price_snapshot_satang,
        subtotalSatang: f.subtotal_satang,
      })),
      ...(massages.length ? { massages, massageSubtotalSatang } : {}),
      accommodationSubtotalSatang: row.accommodation_subtotal_satang,
      foodSubtotalSatang: row.food_subtotal_satang - massageSubtotalSatang,
      discountSatang: row.discount_satang,
      ...(promotionSavingsSatang > 0 ? { promotionSavingsSatang } : {}),
      totalSatang: row.total_satang,
      currency: row.currency,
      depositSatang: row.deposit_satang,
      appFee: appFeeOf(row, live.reduce((acc, x) => acc + x.quantity, 0)),
      paidSatang,
      balanceSatang,
      ...(moves.some((m) => m.status === "APPROVED" && m.amount_satang > 0) ? {
        moveCharges: moves.filter((m) => m.status === "APPROVED" && m.amount_satang > 0).reverse()
          .map((m) => ({ toCheckIn: m.to_check_in, feeSatang: m.fee_satang, diffSatang: m.diff_satang })),
      } : {}),
    };
  }

  private async toAdmin(row: BookingRow): Promise<AdminBookingDto> {
    const today = todayIn(await this.quotes.timezone(), this.clock());
    const [snapshot, payments, modeToday, moves] = await Promise.all([
      this.payments.snapshot(row.id), this.payments.payments(row.id),
      row.deposit_satang !== null ? currentPaymentMode(this.db, row.id) : Promise.resolve(null),
      this.moveRequests.forBooking(row.id),
    ]);
    return {
      ...(await this.toPublic(row)),
      ...(moves.length ? { moveRequests: moves.map(toMoveRequestDto) } : {}),
      // The deposit was fixed at booking time: a later switch of the stay to full payment does not change this booking.
      depositPlanKept: modeToday === "FULL",
      // A stay cancelled after payment: money received beyond the new total, for staff to refund.
      overpaidSatang: row.booking_status === "CANCELLED" || row.booking_status === "EXPIRED" ? 0 : Math.max(0, paidOf(payments) - row.total_satang),
      paymentAccount: snapshot ? {
        receivingAccountId: snapshot.receiving_account_id,
        bankName: snapshot.bank_name_snapshot,
        accountName: snapshot.account_name_snapshot,
        accountNumber: snapshot.account_number_snapshot,
        promptpayNumber: snapshot.promptpay_number_snapshot,
        qrUrl: publicMediaUrl(snapshot.payment_qr_snapshot, this.mediaBaseUrl),
        capturedAt: snapshot.captured_at,
      } : null,
      payments: payments.map(toPaymentDto),
      expiresAt: row.expires_at,
      id: row.id,
      source: row.source,
      languageCode: row.language_code,
      customerPhone: row.customer_phone,
      customerEmail: row.customer_email,
      customerLineId: row.customer_line_id,
      customerNote: row.customer_note,
      privacyAcceptedAt: row.privacy_accepted_at,
      cancelledAt: row.cancelled_at,
      cancelReason: row.cancel_reason,
      updatedAt: row.updated_at,
      stayActions: stayActions(row.booking_status, row.check_in, row.check_out, today),
      releasable: row.booking_status === "CHECKED_OUT" && today < row.check_out
        ? await this.repo.heldFrom(row.id, today).then((h) => (h.nights > 0 ? { from: today, nights: h.nights } : null))
        : null,
    };
  }
}

/** Maps database constraint failures from the booking batch to business errors. */
/**
 * App fee of a booking (migration 0027): units × per unit; null when it has none. One unit for several stays (`stays`,
 * their units) is the fee taken once for the booking (migration 0064).
 */
export function appFeeOf(row: Pick<BookingRow, "app_fee_units" | "app_fee_satang">, stays = 0): AppFeeDto | null {
  if (!row.app_fee_units || !row.app_fee_satang) return null;
  const perBooking = row.app_fee_units === 1 && stays > 1;
  return {
    units: row.app_fee_units, perUnitSatang: Math.round(row.app_fee_satang / row.app_fee_units), totalSatang: row.app_fee_satang,
    ...(perBooking ? { perBooking: true } : {}),
  };
}

export function mapInventoryError(error: unknown): unknown {
  const message = String(error);
  if (/CREDIT_INSUFFICIENT/.test(message)) {
    return new ConflictError("Online booking is temporarily unavailable", "CREDIT_INSUFFICIENT");
  }
  if (/UNIQUE constraint failed: booking_unit_nights/.test(message)) {
    return new ConflictError("This accommodation was just booked by someone else", "UNIT_UNAVAILABLE");
  }
  if (/CHECK constraint failed: .*tents_used/.test(message)) {
    return new ConflictError("Not enough camping space for these nights", "CAMPING_FULL");
  }
  if (/CHECK constraint failed: .*tarps_used/.test(message)) {
    return new ConflictError("No tarp area left for these nights", "TARP_FULL");
  }
  if (/TARP_DISABLED/.test(message)) {
    return new ConflictError("The tarp area option is not offered", "TARP_UNAVAILABLE");
  }
  // Extra beds switched off (or their limit lowered) between the price check and the booking (migration 0043).
  if (/EXTRA_BED_UNAVAILABLE/.test(message)) {
    return new ConflictError("Extra beds are not offered", "EXTRA_BED_UNAVAILABLE");
  }
  if (/PET_UNAVAILABLE/.test(message)) {
    return new ConflictError("Pets are not allowed", "PET_UNAVAILABLE");
  }
  if (/MASSAGE_UNAVAILABLE/.test(message)) {
    return new ConflictError("Massage is not offered", "MASSAGE_UNAVAILABLE");
  }
  if (/NOT NULL constraint failed: payment_account_snapshots/.test(message)) {
    return new ConflictError("Online booking is temporarily unavailable", "PAYMENT_NOT_CONFIGURED");
  }
  if (/CAMPING_DISABLED/.test(message)) {
    return new NotFoundError("Camping is not available", "CAMPING_UNAVAILABLE");
  }
  if (/UNIT_NOT_BOOKABLE/.test(message)) {
    return new NotFoundError("Accommodation not found", "ACCOMMODATION_NOT_FOUND");
  }
  if (/CHECK constraint failed: .*used_quantity/.test(message)) {
    return new ConflictError("Not enough portions left for this meal", "FOOD_CAPACITY_EXCEEDED");
  }
  return error;
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Extra beds snapshot → line (beds × price per bed per night × nights). */
function bedLine(e: BookingExtraBedRow): ExtraBedLineDto {
  return { quantity: e.quantity, pricePerNightSatang: e.price_per_night_satang, nights: e.number_of_nights, subtotalSatang: e.subtotal_satang };
}

/** Pets snapshot → line. */
function petLine(p: BookingPetRow): PetLineDto {
  return {
    quantity: p.quantity, priceSatang: p.price_satang, chargePer: p.charge_per, chargedUnits: p.charged_units,
    maxWeightKg: p.max_weight_kg, subtotalSatang: p.subtotal_satang,
  };
}

function toMoveSettingsDto(r: MoveSettingsRow): MoveSettingsDto {
  return {
    enabled: r.is_enabled === 1, feeSatang: r.fee_satang, minDaysBefore: r.min_days_before, maxMoves: r.max_moves, payMinutes: r.pay_minutes,
    updatedAt: r.updated_at,
  };
}
