import type {
  FoodCatalogueDto,
  FoodCategoryDto,
  FoodLineDto,
  FoodMenuDto,
  FoodOptionDto,
  FoodSelection,
  MassageAdminItemDto,
  MassageLineDto,
  MassageSelection,
  IncludedMealDto,
  NightPriceDto,
  StayPromotionDto,
  QuoteDto,
  ExtraBedLineDto,
  PetLineDto,
  QuoteItemDto,
  TarpLineDto,
} from "../../shared/booking-types.ts";
import type { PromotionBriefDto } from "../../shared/accommodation-types.ts";
import { promotionSaving } from "../repositories/promotion.repository.ts";
import { MAX_STAYS_PER_BOOKING } from "../../shared/booking-types.ts";
import { depositFor, payLaterOfNights } from "../../shared/booking-rules.ts";
import { DEFAULT_TIMEZONE, addDays, dayOfWeek, localDateTimeIn, todayIn } from "../../shared/dates.ts";
import { servedAt } from "../../shared/food-served.ts";
import { ConflictError, HttpError, NotFoundError, ValidationError } from "../http/errors.ts";
import type { AccommodationRepository, UnitRow } from "../repositories/accommodation.repository.ts";
import type { ExtraBedRepository, ExtraBedSettingsRow } from "../repositories/extra-bed.repository.ts";
import type { PetRepository, PetSettingsRow } from "../repositories/pet.repository.ts";
import type { CampingSettingsRow, InventoryRepository } from "../repositories/inventory.repository.ts";
import type {
  BookingSettingsRow,
  FoodCategoryRow,
  FoodOptionRow,
  IncludedMealRow,
  NamedTranslationRow,
  PricingRepository,
  PricingRuleRow,
} from "../repositories/pricing.repository.ts";
import type { Clock } from "./auth-context.ts";
import { massageName, type MassageRepository } from "../repositories/massage.repository.ts";
import type { ImageResolver } from "../media/image-resolver.ts";
import { publicMediaUrl } from "./media-url.ts";
import { pickTranslation } from "./accommodation.service.ts";
import type { AvailabilityService } from "./availability.service.ts";
import type { AppFeeTerms } from "./credit.service.ts";
import type { AppFeeDto } from "../../shared/credit-types.ts";

/** One stay of the request, with its own guests (the parser fills them in for a legacy single `stay`). */
export type StayInput =
  | { kind: "UNIT"; unitId: string; adults: number; children: number; extraBeds?: number; pets?: number }
  | { kind: "CAMPING"; tents: number; tarp: boolean; adults: number; children: number };

export interface QuoteInput {
  checkIn: string;
  checkOut: string;
  /** All guests: the sum of the stays' guests. */
  adults: number;
  children: number;
  /** One or more stays on the same dates (same check-in / check-out for all). */
  stays: StayInput[];
  /** The request used the single `stay` field (older pages): errors keep their old keys (guests, tents …). */
  legacy?: boolean;
  food: FoodSelection[];
  massages?: MassageSelection[];
  lang: string;
  /**
   * Adding stays to a booking (migration 0064): its stay units and the app fee it already has, so a once-per-booking fee
   * is charged only for what is missing. Set by the server from the booking itself when the stays are really added.
   */
  joining?: { stays: number; feeSatang: number };
}

/**
 * App fee (migrations 0027 / 0064): per house / VIP tent / own tent; or, when Center turned it on for this site, once for
 * a booking with several stays (`units` 1 + `perBooking`; joining a booking, only what its fee is still missing).
 */
export function appFeeFor(terms: AppFeeTerms | null, units: number, joining?: { stays: number; feeSatang: number }): AppFeeDto | null {
  if (!terms || units <= 0) return null;
  const flat = terms.perBookingSatang;
  if (flat !== null && units + (joining?.stays ?? 0) >= 2) {
    return { units: 1, perUnitSatang: flat, totalSatang: Math.max(0, flat - (joining?.feeSatang ?? 0)), perBooking: true, perBookingSatang: flat };
  }
  return { units, perUnitSatang: terms.perUnitSatang, totalSatang: units * terms.perUnitSatang, ...(flat !== null ? { perBookingSatang: flat } : {}) };
}

export interface PreparedFoodLine {
  dto: FoodLineDto;
  option: FoodOptionRow;
  category: FoodCategoryRow;
  childPriceSatang: number | null;
  /** Portions taken from the daily kitchen capacity (0 for included meals). */
  capacityQuantity: number;
  /** Persons the kitchen prepares for. */
  persons: number;
  /** Included meal: index of the stay it comes with (in PreparedBooking.stays). */
  stayIndex?: number;
}

export interface PreparedIncludedMeal {
  meal: IncludedMealRow;
  option: FoodOptionRow | null;
  dto: IncludedMealDto;
}

/** One stay of the booking, priced. */
export interface PreparedStay {
  item: QuoteItemDto;
  /** The house / VIP tent; null for own-tent camping. */
  unit: UnitRow | null;
  /** Own-tent camping: tents taken each night. */
  tents: number;
  /** Tarp area of the camping stay. */
  tarp: TarpLineDto | null;
  /** Extra beds of a house / VIP tent (migration 0043). */
  extraBeds: ExtraBedLineDto | null;
  /** Pets of a house / VIP tent (migration 0044). */
  pets: PetLineDto | null;
  /** Meals that come with this stay. */
  included: PreparedIncludedMeal[];
  /** The price rules of this stay's nights (promotions: migration 0055). */
  rules: PricingRuleRow[];
}

/** Everything booking creation needs — computed once, from D1, on the server. */
export interface PreparedBooking {
  quote: QuoteDto;
  nights: string[];
  stays: PreparedStay[];
  camping: CampingSettingsRow | null;
  /** Tarp area add-on (the camping stay's, if any). */
  tarp: TarpLineDto | null;
  /** Included lines (with `stayIndex`) then extra food. */
  foodLines: PreparedFoodLine[];
  settings: BookingSettingsRow;
}

const SPECIFICITY: Record<PricingRuleRow["target_type"], number> = { UNIT: 2, UNIT_TYPE: 1, CAMPING: 0 };
export const MAX_FOOD_LINES = 60;
export const MAX_GUESTS_PER_BOOKING = 50;

/**
 * The price engine. The browser never supplies a price: every amount here comes
 * from D1 (unit base price, pricing rules, camping settings, food menu).
 */
export class QuoteService {
  constructor(
    private readonly pricing: PricingRepository,
    private readonly units: AccommodationRepository,
    private readonly inventory: InventoryRepository,
    private readonly availability: AvailabilityService,
    private readonly clock: Clock,
    /** Responsive dish photos (Phase 12). */
    private readonly images: ImageResolver | null = null,
    private readonly mediaBaseUrl: string | undefined = undefined,
    /** App-usage fee terms (migration 0027); null / absent = no fee. */
    private readonly appFeeTerms: (() => Promise<AppFeeTerms | null>) | null = null,
    /** Extra beds option (migration 0043); null = never offered. */
    private readonly extraBedRepo: ExtraBedRepository | null = null,
    /** Pets option (migration 0044); null = never offered. */
    private readonly petRepo: PetRepository | null = null,
    /** Health massage (migration 0050); null = never offered. */
    private readonly massageRepo: MassageRepository | null = null,
  ) {}

  /** The massage menu while offered (active treatments with at least one length); null = not offered. */
  async massageMenu(): Promise<MassageAdminItemDto[] | null> {
    if (!this.massageRepo) return null;
    const s = await this.massageRepo.settings();
    if (s.is_enabled !== 1) return null;
    const items = (await this.massageRepo.menu()).filter((i) => i.active && i.options.length > 0);
    return items.length ? items : null;
  }

  /** Massage lines of a request, priced from D1 (refused when massage is off or a length is not on the menu). */
  private async massageLines(selection: MassageSelection[] | undefined, lang: string): Promise<MassageLineDto[]> {
    if (!selection?.length) return [];
    const menu = await this.massageMenu();
    if (!menu) throw new ConflictError("Massage is not offered", "MASSAGE_UNAVAILABLE");
    const lines: MassageLineDto[] = [];
    for (const [i, sel] of selection.entries()) {
      const item = menu.find((m) => m.options.some((o) => o.id === sel.optionId));
      const option = item?.options.find((o) => o.id === sel.optionId);
      if (!item || !option) throw new ValidationError({ [`massages.${i}.optionId`]: "UNKNOWN_OPTION" });
      if (lines.some((l) => l.optionId === option.id)) throw new ValidationError({ [`massages.${i}.optionId`]: "DUPLICATE" });
      lines.push({
        optionId: option.id, name: massageName(item, lang), minutes: option.minutes, priceSatang: option.priceSatang,
        quantity: sel.quantity, subtotalSatang: option.priceSatang * sel.quantity,
      });
    }
    return lines;
  }

  /** The pets option as the owner set it (off when there is no repository or before migration 0044). */
  async petSettings(): Promise<PetSettingsRow | null> {
    if (!this.petRepo) return null;
    const row = await this.petRepo.settings();
    return row.is_enabled === 1 ? row : null;
  }

  /** The extra beds option as the owner set it (off when there is no repository or before migration 0043). */
  async extraBedSettings(): Promise<ExtraBedSettingsRow | null> {
    if (!this.extraBedRepo) return null;
    const row = await this.extraBedRepo.settings();
    return row.is_enabled === 1 ? row : null;
  }

  /** Dish → public DTO (shared by the stay catalogue and the public menu). */
  private async optionDtos(menu: Awaited<ReturnType<QuoteService["menu"]>>): Promise<Map<string, FoodOptionDto>> {
    const ids = menu.options.map((o) => o.image_asset_id);
    const [renditions, alts] = this.images
      ? await Promise.all([this.images.renditions(ids), this.images.altTexts(ids, menu.lang)])
      : [new Map(), new Map<string, string>()];
    return new Map(menu.options.map((o) => {
      const name = menu.optionName(o.id) ?? o.code;
      const url = publicMediaUrl(o.image_key, this.mediaBaseUrl);
      return [o.id, {
        id: o.id,
        code: o.code,
        name,
        description: menu.optionText(o.id, "description"),
        allergens: menu.optionText(o.id, "allergens"),
        pricingType: o.pricing_type,
        priceSatang: o.price_satang,
        childPricing: o.child_pricing,
        childPriceSatang: childUnitPrice(o),
        personsPerSet: o.persons_per_set,
        minQuantity: o.min_quantity,
        maxQuantity: o.max_quantity,
        image: url ? {
          // The photo's own alt text (Media texts), else the dish name.
          url, alt: alts.get(o.image_asset_id!) ?? name, width: o.image_width ?? null, height: o.image_height ?? null,
          srcset: this.images?.srcset(renditions.get(o.image_asset_id!), { key: o.image_key, width: o.image_width }) ?? null,
        } : null,
        // Only when the dish has its own (migration 0066): the page then says so at the dish.
        ...(o.service_time != null ? { serviceTime: o.service_time } : {}),
        ...(o.service_day_offset != null ? { serviceDayOffset: o.service_day_offset } : {}),
      }];
    }));
  }

  /** Public menu without dates (home "food preview"). */
  async publicMenu(lang: string): Promise<FoodMenuDto> {
    const menu = await this.menu(lang);
    const options = await this.optionDtos(menu);
    return {
      categories: menu.categories
        .map((c) => ({
          id: c.id, code: c.code, name: menu.categoryName(c.id) ?? c.code, description: menu.categoryDescription(c.id), serviceTime: c.service_time,
          options: menu.options.filter((o) => o.food_category_id === c.id).map((o) => options.get(o.id)!),
        }))
        .filter((c) => c.options.length > 0),
    };
  }

  async timezone(): Promise<string> {
    return (await this.inventory.siteTimezone()) ?? DEFAULT_TIMEZONE;
  }

  async prepare(input: QuoteInput): Promise<PreparedBooking> {
    const settings = await this.pricing.bookingSettings();
    const nights = await this.availability.validateStay(input.checkIn, input.checkOut, {
      maxNights: settings.max_nights,
      maxAdvanceDays: settings.max_advance_days,
    });
    if (!input.stays.length) throw new ValidationError({ stays: "REQUIRED" });
    if (input.stays.length > MAX_STAYS_PER_BOOKING) throw new ValidationError({ stays: "TOO_MANY_STAYS" });
    // Each house / VIP tent once; camping once (its tents and tarp area are counted in it).
    const units = input.stays.flatMap((s, i) => (s.kind === "UNIT" ? [[s.unitId, i] as const] : []));
    const seen = new Map<string, number>();
    for (const [unitId, i] of units) {
      if (seen.has(unitId)) throw new ValidationError({ [`stays.${i}.unitId`]: "DUPLICATE" });
      seen.set(unitId, i);
    }
    if (input.stays.filter((s) => s.kind === "CAMPING").length > 1) throw new ValidationError({ stays: "ONE_CAMPING" });
    if (input.adults < 1) throw new ValidationError({ adults: "OUT_OF_RANGE" });

    const several = input.stays.length > 1;
    const lastNight = nights[nights.length - 1]!;
    let camping: CampingSettingsRow | null = null;
    const stays: PreparedStay[] = [];
    for (const [i, stay] of input.stays.entries()) {
      const key = (k: string) => (input.legacy ? k : `stays.${i}.${k}`);
      const guests = stay.adults + stay.children;
      if (guests < 1) throw new ValidationError({ [key("guests")]: "REQUIRED" });

      if (stay.kind === "UNIT") {
        const unit = await this.units.findUnit(stay.unitId);
        if (!unit || unit.status !== "ACTIVE") throw new NotFoundError("Accommodation not found", "ACCOMMODATION_NOT_FOUND");
        const errors: Record<string, string> = {};
        if (guests > unit.max_guests) errors[key("guests")] = "EXCEEDS_MAX_GUESTS";
        if (unit.max_adults !== null && stay.adults > unit.max_adults) errors[key("adults")] = "EXCEEDS_MAX_ADULTS";
        if (Object.keys(errors).length) throw new ValidationError(errors);
        const locks = await this.inventory.nightLocks(input.checkIn, input.checkOut, unit.id);
        // Which one, when the booking holds several stays.
        if (locks.length) throw new HttpError(409, "UNIT_UNAVAILABLE", "This accommodation is not available for the selected dates", { unitId: unit.id });

        const rules = await this.pricing.activeRules({ unitId: unit.id, unitType: unit.unit_type }, nights[0]!, lastNight);
        const nightly = nights.map((date) => nightPriceDto(rules, date, unit.base_price_satang));
        const promotions = stayPromotions(rules, nightly, 1);
        const promoOf = (date: string) => promotions.find((pr) => pr.dates!.includes(date)) ?? null;
        const names = Object.fromEntries((await this.units.translations([unit.id])).map((t) => [t.language_code, t.name]));
        const subtotalSatang = sum(nightly);
        // Extra beds (migration 0043): beds × price per bed per night, part of this stay (and of its deposit).
        let extraBeds: ExtraBedLineDto | null = null;
        if (stay.extraBeds) {
          const offer = await this.extraBedSettings();
          if (!offer || (await this.extraBedRepo!.offUnits()).includes(unit.id)) throw new ConflictError("Extra beds are not offered", "EXTRA_BED_UNAVAILABLE");
          if (stay.extraBeds > offer.max_per_unit) throw new ValidationError({ [key("extraBeds")]: "EXTRA_BEDS_TOO_MANY" });
          // Promotion (migration 0055): nights whose rule gives free extra beds are not charged.
          const freeNights = nights.filter((d) => promoOf(d)?.freeExtraBed).length;
          const charged = nights.length - freeNights;
          extraBeds = charged > 0
            ? { quantity: stay.extraBeds, pricePerNightSatang: offer.price_per_night_satang, nights: charged,
              subtotalSatang: stay.extraBeds * offer.price_per_night_satang * charged, ...(freeNights ? { freeNights } : {}) }
            : { quantity: stay.extraBeds, pricePerNightSatang: 0, nights: nights.length, subtotalSatang: 0, freeNights };
          for (const d of nights) {
            const pr = promoOf(d);
            if (pr?.freeExtraBed) pr.extraBedFreeSatang += stay.extraBeds * offer.price_per_night_satang;
          }
        }
        // Pets (migration 0044): pets × price × (nights, or once per stay), part of this stay (and of its deposit).
        let pets: PetLineDto | null = null;
        if (stay.pets) {
          const offer = await this.petSettings();
          if (!offer) throw new ConflictError("Pets are not allowed", "PET_UNAVAILABLE");
          if (stay.pets > offer.max_per_unit) throw new ValidationError({ [key("pets")]: "PETS_TOO_MANY" });
          // Promotion (migration 0055): free on the nights whose rule says so (per stay: when the first night's does).
          const freeDates = offer.charge_per === "STAY" ? (promoOf(nights[0]!)?.freePets ? [nights[0]!] : []) : nights.filter((d) => promoOf(d)?.freePets);
          const units = offer.charge_per === "STAY" ? 1 : nights.length;
          const chargedUnits = units - freeDates.length;
          pets = chargedUnits > 0
            ? { quantity: stay.pets, priceSatang: offer.price_satang, chargePer: offer.charge_per, chargedUnits,
              maxWeightKg: offer.max_weight_kg, subtotalSatang: stay.pets * offer.price_satang * chargedUnits, ...(freeDates.length ? { freeUnits: freeDates.length } : {}) }
            : { quantity: stay.pets, priceSatang: 0, chargePer: offer.charge_per, chargedUnits: units, maxWeightKg: offer.max_weight_kg, subtotalSatang: 0, freeUnits: units };
          for (const d of freeDates) promoOf(d)!.petsFreeSatang += stay.pets * offer.price_satang;
        }
        stays.push({
          item: {
            type: unit.unit_type,
            unitId: unit.id,
            slug: unit.slug,
            name: pickTranslation(names, input.lang) ?? unit.unit_code,
            quantity: 1,
            pricingType: "PER_UNIT_NIGHT",
            nightly,
            subtotalSatang,
            adults: stay.adults,
            children: stay.children,
            // Deposit plan of this house / VIP tent (migration 0025): half of its stay (with its extra beds) left for check-in.
            // A price rule may set its own pay-now percentage for its nights (migration 0049).
            payLaterSatang: payLaterOfNights(unit.payment_mode ?? "FULL", nightPayNow(rules, nightly), 1,
              (extraBeds?.subtotalSatang ?? 0) + (pets?.subtotalSatang ?? 0)),
            ...(extraBeds ? { extraBeds } : {}),
            ...(pets ? { pets } : {}),
            ...(promotions.length ? { promotions } : {}),
          },
          rules,
          unit,
          tents: 0,
          tarp: null,
          extraBeds,
          pets,
          included: [],
        });
      } else {
        camping = await this.inventory.campingSettings();
        if (!camping || camping.is_enabled !== 1) throw new NotFoundError("Camping is not available", "CAMPING_UNAVAILABLE");
        const tents = stay.tents;
        const errors: Record<string, string> = {};
        if (!Number.isInteger(tents) || tents < 1 || tents > settings.max_tents_per_booking) errors[key("tents")] = "OUT_OF_RANGE";
        else if (camping.max_guests_per_tent !== null && guests > tents * camping.max_guests_per_tent) errors[key("guests")] = "TOO_MANY_PER_TENT";
        // Camping is priced per adult: someone has to be an adult.
        if (stay.adults < 1) errors[key("adults")] = "OUT_OF_RANGE";
        if (Object.keys(errors).length) throw new ValidationError(errors);
        const capacity = await this.availability.campingNights(nights);
        if (capacity.some((n) => n.remaining < tents)) throw new ConflictError("Not enough camping space for these nights", "CAMPING_FULL");

        const rules = await this.pricing.activeRules("CAMPING", nights[0]!, lastNight);
        const nightly = nights.map((date) => nightPriceDto(rules, date, camping!.price_per_adult_night_satang));
        const promotions = stayPromotions(rules, nightly, stay.adults);
        const names = Object.fromEntries((await this.inventory.campingTranslations()).map((t) => [t.language_code, t.name]));

        // Tarp area: one per booking, a fixed price per night, its own nightly limit.
        let tarp: TarpLineDto | null = null;
        if (stay.tarp) {
          if (camping.tarp_enabled !== 1) throw new ConflictError("The tarp area option is not offered", "TARP_UNAVAILABLE");
          const areas = await this.availability.tarpNights(nights);
          if (areas.some((n) => n.remaining < 1)) throw new ConflictError("No tarp area left for these nights", "TARP_FULL");
          tarp = {
            quantity: 1,
            pricePerNightSatang: camping.tarp_price_per_night_satang,
            nights: nights.length,
            subtotalSatang: camping.tarp_price_per_night_satang * nights.length,
          };
        }
        // Per adult per night; children under the free age stay free (spec §14).
        const subtotalSatang = sum(nightly) * stay.adults;
        stays.push({
          item: {
            type: "OWN_TENT",
            unitId: null,
            slug: null,
            name: pickTranslation(names, input.lang) ?? "Camping",
            quantity: tents,
            pricingType: "PER_ADULT_NIGHT",
            nightly,
            subtotalSatang,
            adults: stay.adults,
            children: stay.children,
            // The tarp area is part of the camping stay (and of its deposit).
            payLaterSatang: payLaterOfNights(camping.payment_mode ?? "FULL", nightPayNow(rules, nightly), stay.adults, tarp?.subtotalSatang ?? 0),
            ...(promotions.length ? { promotions } : {}),
          },
          rules,
          unit: null,
          tents,
          tarp,
          extraBeds: null,
          pets: null,
          included: [],
        });
      }
    }

    const menu = await this.menu(input.lang);
    const includedLines: PreparedFoodLine[] = [];
    for (const [i, stay] of stays.entries()) {
      const target = stay.unit ? { unitId: stay.unit.id, unitType: stay.unit.unit_type } : ("CAMPING" as const);
      const included = this.includedMeals(await this.pricing.includedMeals(target), menu, nights, stay.item, several ? stay.item.name : null);
      stay.included = included.meals;
      includedLines.push(...included.lines.map((l) => ({ ...l, stayIndex: i })));
    }
    const extra = await this.extraFood(input, nights, menu);
    applyFoodPromotions(extra, stays, nights);

    const foodLines = [...includedLines, ...extra];
    const tarp = stays.find((st) => st.tarp)?.tarp ?? null;
    const accommodationSubtotalSatang = stays.reduce(
      (acc, st) => acc + st.item.subtotalSatang + (st.tarp?.subtotalSatang ?? 0) + (st.extraBeds?.subtotalSatang ?? 0) + (st.pets?.subtotalSatang ?? 0), 0);
    const foodSubtotalSatang = foodLines.reduce((acc, l) => acc + l.dto.subtotalSatang, 0);
    // Health massage (migration 0050): paid in full now, like food.
    const massages = await this.massageLines(input.massages, input.lang);
    const massageSubtotalSatang = massages.reduce((acc, l) => acc + l.subtotalSatang, 0);
    const items = stays.map((st) => st.item);
    // App fee (migration 0027): per house / VIP tent / own tent, on the guest's bill; paid now (part of any deposit).
    const terms = this.appFeeTerms ? await this.appFeeTerms().catch(() => null) : null;
    const feeUnits = items.reduce((acc, it) => acc + it.quantity, 0);
    const appFee = appFeeFor(terms, feeUnits, input.joining);
    const totalSatang = accommodationSubtotalSatang + foodSubtotalSatang + massageSubtotalSatang + (appFee?.totalSatang ?? 0);
    return {
      quote: {
        checkIn: input.checkIn,
        checkOut: input.checkOut,
        nights: nights.length,
        adults: input.adults,
        children: input.children,
        items,
        item: items[0]!,
        tarp,
        includedMeals: stays.flatMap((st) => st.included.map((m) => m.dto)),
        food: foodLines.map((l) => l.dto),
        ...(massages.length ? { massages, massageSubtotalSatang } : {}),
        accommodationSubtotalSatang,
        foodSubtotalSatang,
        discountSatang: 0,
        ...(() => {
          const saved = items.reduce((acc, it) => acc + (it.promotions ?? []).reduce((a, p) => a + promotionSaving(p), 0), 0);
          return saved > 0 ? { promotionSavingsSatang: saved } : {};
        })(),
        totalSatang,
        currency: "THB",
        // Deposit plan (migration 0025), per stay: what each DEPOSIT_50 stay leaves for check-in; food is paid now.
        depositSatang: depositFor(totalSatang, items.reduce((acc, it) => acc + it.payLaterSatang, 0)),
        appFee,
        bookingUnavailable: appFee !== null && terms!.availableCredits * 100 < appFee.totalSatang,
      },
      nights,
      stays,
      camping,
      tarp,
      foodLines,
      settings,
    };
  }

  // ================================================================ food

  /** Food menu for a stay: which dates each category serves, deadlines, remaining capacity. */
  async catalogue(checkIn: string, checkOut: string, lang: string): Promise<FoodCatalogueDto> {
    const settings = await this.pricing.bookingSettings();
    const nights = await this.availability.validateStay(checkIn, checkOut, {
      maxNights: settings.max_nights,
      maxAdvanceDays: settings.max_advance_days,
    });
    const menu = await this.menu(lang);
    const serviceDates = [...new Set(menu.categories.flatMap((c) => this.serviceDates(c, nights)))].sort();
    const capacity = serviceDates.length ? await this.pricing.foodCapacity(serviceDates[0]!, serviceDates[serviceDates.length - 1]!) : [];
    const deadline = await this.deadlineChecker();
    const optionDtos = await this.optionDtos(menu);
    const categories: FoodCategoryDto[] = menu.categories
      .map((c) => ({
        id: c.id,
        code: c.code,
        name: menu.categoryName(c.id) ?? c.code,
        description: menu.categoryDescription(c.id),
        serviceTime: c.service_time,
        serviceDayOffset: c.service_day_offset,
        dates: this.serviceDates(c, nights).map((date) => ({
          date,
          orderable: deadline(c, date),
          remaining: remainingFor(c, date, capacity),
        })),
        options: menu.options
          .filter((o) => o.food_category_id === c.id)
          .map((o) => optionDtos.get(o.id)!),
      }))
      .filter((c) => c.options.length > 0);
    const [beds, pet, bedsOff, massage] = await Promise.all([this.extraBedSettings(), this.petSettings(), this.extraBedRepo?.offUnits() ?? [], this.massageMenu()]);
    return {
      checkIn, checkOut, categories,
      massage: massage ? {
        items: massage.map((m) => {
          const name = massageName(m, lang);
          const sub = lang === "th" ? m.nameEn : m.nameTh;
          return { id: m.id, name, subName: sub && sub !== name ? sub : null, options: m.options };
        }),
      } : null,
      extraBed: beds ? { pricePerNightSatang: beds.price_per_night_satang, maxPerUnit: beds.max_per_unit, ...(bedsOff.length ? { offUnitIds: bedsOff } : {}) } : null,
      pet: pet ? { priceSatang: pet.price_satang, chargePer: pet.charge_per, maxWeightKg: pet.max_weight_kg, maxPerUnit: pet.max_per_unit } : null,
    };
  }

  /** Night n is served on n + offset (breakfast the morning after). */
  private serviceDates(category: FoodCategoryRow, nights: string[]): string[] {
    return nights.map((n) => addDays(n, category.service_day_offset));
  }

  private async deadlineChecker(): Promise<(c: FoodCategoryRow, serviceDate: string) => boolean> {
    const tz = await this.timezone();
    const now = this.clock();
    const today = todayIn(tz, now);
    const localNow = localDateTimeIn(tz, now);
    return (c, serviceDate) => {
      if (serviceDate < today) return false;
      if (c.deadline_type === "DAYS_BEFORE") return today <= addDays(serviceDate, -(c.deadline_days_before ?? 0));
      if (c.deadline_type === "PREVIOUS_DAY_TIME") return localNow < `${addDays(serviceDate, -1)}T${c.deadline_time ?? "00:00"}`;
      return true;
    };
  }

  private async menu(lang: string) {
    const [categories, options, catT, optT] = await Promise.all([
      this.pricing.activeFoodCategories(),
      this.pricing.activeFoodOptions(),
      this.pricing.foodCategoryTranslations(),
      this.pricing.foodOptionTranslations(),
    ]);
    const byId = (rows: NamedTranslationRow[]) => {
      const map = new Map<string, Record<string, NamedTranslationRow>>();
      for (const r of rows) map.set(r.id, { ...map.get(r.id), [r.language_code]: r });
      return map;
    };
    const catMap = byId(catT);
    const optMap = byId(optT);
    return {
      lang,
      categories,
      options,
      categoryName: (id: string) => pickTranslation(catMap.get(id) ?? {}, lang)?.name,
      categoryDescription: (id: string) => pickTranslation(catMap.get(id) ?? {}, lang)?.description ?? null,
      optionName: (id: string) => pickTranslation(optMap.get(id) ?? {}, lang)?.name,
      optionText: (id: string, key: "description" | "allergens") => pickTranslation(optMap.get(id) ?? {}, lang)?.[key] ?? null,
    };
  }

  /**
   * Included meals: one zero-priced line per service date, adults first.
   * They never consume kitchen capacity or order deadlines — they come with the room.
   */
  private includedMeals(rows: IncludedMealRow[], menu: Awaited<ReturnType<QuoteService["menu"]>>, nights: string[],
    input: { adults: number; children: number }, stayName: string | null) {
    const meals: PreparedIncludedMeal[] = [];
    const lines: PreparedFoodLine[] = [];
    const guests = input.adults + input.children;
    for (const meal of rows) {
      const category = menu.categories.find((c) => c.id === meal.food_category_id);
      if (!category) continue;
      const option = meal.food_option_id
        ? menu.options.find((o) => o.id === meal.food_option_id) ?? null
        : menu.options.find((o) => o.food_category_id === category.id) ?? null;
      const persons = Math.min(meal.persons_per_night, guests);
      meals.push({
        meal,
        option,
        dto: {
          categoryCode: category.code,
          name: (option ? menu.optionName(option.id) : undefined) ?? menu.categoryName(category.id) ?? category.code,
          personsPerNight: persons,
          nights: nights.length,
          ...(stayName ? { stayName } : {}),
        },
      });
      if (!option) continue;
      const adults = Math.min(persons, input.adults);
      const children = persons - adults;
      // A set dish (e.g. a grill set for 3) comes as whole sets: 2 guests → 1 set, not "× 2".
      const quantity = includedQuantity(option, persons);
      for (const serviceDate of this.serviceDates(category, nights)) {
        lines.push({
          dto: {
            optionId: option.id,
            categoryCode: category.code,
            name: menu.optionName(option.id) ?? option.code,
            serviceDate,
            ...servedFields(serviceDate, category, option),
            pricingType: option.pricing_type,
            adults,
            children,
            quantity,
            includedQuantity: quantity,
            unitPriceSatang: option.price_satang,
            subtotalSatang: 0,
          },
          option,
          category,
          childPriceSatang: childUnitPrice(option),
          capacityQuantity: 0,
          persons,
        });
      }
    }
    return { meals, lines };
  }

  private async extraFood(input: QuoteInput, nights: string[], menu: Awaited<ReturnType<QuoteService["menu"]>>): Promise<PreparedFoodLine[]> {
    if (!input.food.length) return [];
    if (input.food.length > MAX_FOOD_LINES) throw new ValidationError({ food: "TOO_MANY" });
    const deadline = await this.deadlineChecker();
    const errors: Record<string, string> = {};
    const seen = new Set<string>();
    const lines: PreparedFoodLine[] = [];

    input.food.forEach((sel, i) => {
      const key = `food.${i}`;
      const option = menu.options.find((o) => o.id === sel.optionId);
      const category = option && menu.categories.find((c) => c.id === option.food_category_id);
      if (!option || !category) {
        errors[key] = "OPTION_UNAVAILABLE";
        return;
      }
      if (!this.serviceDates(category, nights).includes(sel.serviceDate)) {
        errors[key] = "DATE_OUTSIDE_STAY";
        return;
      }
      if (!deadline(category, sel.serviceDate)) {
        errors[key] = "DEADLINE_PASSED";
        return;
      }
      const dup = `${option.id}|${sel.serviceDate}`;
      if (seen.has(dup)) {
        errors[key] = "DUPLICATE";
        return;
      }
      seen.add(dup);

      let adults = 0;
      let children = 0;
      let quantity: number;
      let subtotal: number;
      const childPrice = childUnitPrice(option);
      if (option.pricing_type === "PER_PERSON") {
        adults = sel.adults ?? 0;
        children = sel.children ?? 0;
        if (adults > input.adults || children > input.children) {
          errors[key] = "MORE_THAN_GUESTS";
          return;
        }
        quantity = adults + children;
        subtotal = adults * option.price_satang + children * (childPrice ?? option.price_satang);
      } else {
        quantity = sel.quantity ?? 0;
        subtotal = quantity * option.price_satang;
      }
      if (quantity < 1 || quantity < option.min_quantity || (option.max_quantity !== null && quantity > option.max_quantity)) {
        errors[key] = "QUANTITY_OUT_OF_RANGE";
        return;
      }
      lines.push({
        dto: {
          optionId: option.id,
          categoryCode: category.code,
          name: menu.optionName(option.id) ?? option.code,
          serviceDate: sel.serviceDate,
          ...servedFields(sel.serviceDate, category, option),
          pricingType: option.pricing_type,
          adults,
          children,
          quantity,
          includedQuantity: 0,
          unitPriceSatang: option.price_satang,
          subtotalSatang: subtotal,
        },
        option,
        category,
        childPriceSatang: childPrice,
        capacityQuantity: category.default_daily_capacity === null ? 0 : quantity,
        persons: option.pricing_type === "PER_PERSON" ? quantity : option.pricing_type === "PER_SET" ? quantity * (option.persons_per_set ?? 1) : 0,
      });
    });
    if (Object.keys(errors).length) throw new ValidationError(errors);

    // Early, friendly capacity check. The authoritative check is the CHECK constraint in the booking batch.
    const needed = new Map<string, { category: FoodCategoryRow; date: string; qty: number }>();
    for (const l of lines) {
      if (!l.capacityQuantity) continue;
      const k = `${l.category.id}|${l.dto.serviceDate}`;
      const cur = needed.get(k) ?? { category: l.category, date: l.dto.serviceDate, qty: 0 };
      cur.qty += l.capacityQuantity;
      needed.set(k, cur);
    }
    if (needed.size) {
      const dates = [...needed.values()].map((n) => n.date).sort();
      const capacity = await this.pricing.foodCapacity(dates[0]!, dates[dates.length - 1]!);
      for (const n of needed.values()) {
        const remaining = remainingFor(n.category, n.date, capacity);
        if (remaining !== null && n.qty > remaining) {
          throw new ConflictError("Not enough portions left for this meal", "FOOD_CAPACITY_EXCEEDED");
        }
      }
    }
    return lines;
  }
}

/** The rule that prices a night: highest priority wins; ties go to the more specific rule (unit > unit type), then the newest. */
export function winningRule(rules: PricingRuleRow[], date: string): PricingRuleRow | null {
  const dow = String(dayOfWeek(date));
  const matching = rules.filter((r) => r.date_from <= date && r.date_to >= date && r.days_of_week.includes(dow));
  matching.sort((a, b) =>
    b.priority - a.priority
    || SPECIFICITY[b.target_type] - SPECIFICITY[a.target_type]
    || b.updated_at.localeCompare(a.updated_at)
    || a.id.localeCompare(b.id));
  return matching[0] ?? null;
}

/** A rule's price after its promotion discount (migration 0055): percent rounded to whole baht, amount never below 0. */
export function discountedPrice(rule: Pick<PricingRuleRow, "price_satang" | "discount_kind" | "discount_value">): number {
  const v = rule.discount_value ?? 0;
  if (rule.discount_kind === "PERCENT" && v > 0) return Math.round((rule.price_satang * (100 - Math.min(v, 100))) / 100 / 100) * 100;
  if (rule.discount_kind === "AMOUNT" && v > 0) return Math.max(0, rule.price_satang - v);
  return rule.price_satang;
}

export function nightPrice(rules: PricingRuleRow[], date: string, base: number): number {
  const rule = winningRule(rules, date);
  return rule ? discountedPrice(rule) : base;
}

/** Night price with the rule's price before the discount, when there is one (for the crossed-out price). */
export function nightPriceDto(rules: PricingRuleRow[], date: string, base: number): NightPriceDto {
  const rule = winningRule(rules, date);
  if (!rule) return { date, priceSatang: base };
  const price = discountedPrice(rule);
  return price < rule.price_satang ? { date, priceSatang: price, listPriceSatang: rule.price_satang } : { date, priceSatang: price };
}

/** Whether a rule is a promotion (migration 0055): anything a guest gets or reads beyond the price. */
export function isPromotion(r: PricingRuleRow): boolean {
  return !!(r.discount_kind || r.free_extra_bed === 1 || r.free_pets === 1 || r.promo_text || r.free_food_ids?.length || r.perks?.length);
}

/** The promotions of a stay's nights, one per rule, with what the room discount saves (benefits added later). */
export function stayPromotions(rules: PricingRuleRow[], nightly: NightPriceDto[], factor: number): StayPromotionDto[] {
  const out = new Map<string, StayPromotionDto>();
  for (const n of nightly) {
    const r = winningRule(rules, n.date);
    if (!r || !isPromotion(r)) continue;
    const p: StayPromotionDto = out.get(r.id) ?? {
      ruleId: r.id, text: r.promo_text ?? null, roomDiscountSatang: 0, extraBedFreeSatang: 0, petsFreeSatang: 0, foodFreeSatang: 0,
      discount: r.discount_kind ? { kind: r.discount_kind, value: r.discount_value ?? 0 } : null,
      freeExtraBed: r.free_extra_bed === 1, freePets: r.free_pets === 1, freeFoodOptionIds: r.free_food_ids ?? [], dates: [] as string[],
      ...(r.perks?.length ? { perks: r.perks } : {}),
    };
    p.roomDiscountSatang += ((n.listPriceSatang ?? n.priceSatang) - n.priceSatang) * factor;
    p.dates!.push(n.date);
    out.set(r.id, p);
  }
  return [...out.values()];
}

/** Pay-now percentage of each night (the winning rule's, migration 0049), next to its price. */
function nightPayNow(rules: PricingRuleRow[], nightly: { date: string; priceSatang: number }[]): { priceSatang: number; payNowPercent: number | null }[] {
  return nightly.map((n) => ({ priceSatang: n.priceSatang, payNowPercent: winningRule(rules, n.date)?.pay_now_percent ?? null }));
}

/** Price per child portion; null when children pay the adult price. */
export function childUnitPrice(o: Pick<FoodOptionRow, "child_pricing" | "price_satang" | "child_price_satang">): number | null {
  switch (o.child_pricing) {
    case "FREE": return 0;
    case "HALF": return Math.round(o.price_satang / 2);
    case "SPECIAL_PRICE": return o.child_price_satang ?? o.price_satang;
    default: return null;
  }
}

function remainingFor(c: FoodCategoryRow, date: string, rows: { food_category_id: string; service_date: string; max_quantity: number; used_quantity: number }[]): number | null {
  if (c.default_daily_capacity === null) return null; // unlimited
  const row = rows.find((r) => r.food_category_id === c.id && r.service_date === date);
  if (row) return Math.max(0, row.max_quantity - row.used_quantity);
  return c.default_daily_capacity;
}

function sum(nightly: NightPriceDto[]): number {
  return nightly.reduce((acc, n) => acc + n.priceSatang, 0);
}

/**
 * Free food of promotions (migration 0055): a food line on date D is free when a stay's night D or D − 1 (breakfast the
 * morning after) is priced by a rule that lists the option — for at most the guests of those stays (per person) or
 * one portion / set per stay. The free part is left out of the line's price (promoFreeQuantity says how many).
 */
export function applyFoodPromotions(lines: PreparedFoodLine[], stays: PreparedStay[], nights: string[]): void {
  const prev = (d: string) => nights[nights.indexOf(d) - 1] ?? null;
  for (const line of lines) {
    const d = line.dto.serviceDate;
    const covering: { stay: PreparedStay; promo: StayPromotionDto }[] = [];
    for (const stay of stays) {
      for (const date of [d, nights.includes(d) ? prev(d) : nights[nights.length - 1]!]) {
        if (!date || !nights.includes(date)) continue;
        const r = winningRule(stay.rules, date);
        if (!r?.free_food_ids?.includes(line.option.id)) continue;
        const promo = stay.item.promotions?.find((p) => p.ruleId === r.id);
        if (promo) { covering.push({ stay, promo }); break; }
      }
    }
    if (!covering.length) continue;
    const dto = line.dto;
    let freeQty: number;
    let freeAmount: number;
    if (dto.pricingType === "PER_PERSON") {
      const guests = covering.reduce((acc, c) => acc + c.stay.item.adults + c.stay.item.children, 0);
      const freeAdults = Math.min(dto.adults, guests);
      const freeChildren = Math.min(dto.children, guests - freeAdults);
      freeQty = freeAdults + freeChildren;
      freeAmount = freeAdults * dto.unitPriceSatang + freeChildren * (line.childPriceSatang ?? dto.unitPriceSatang);
    } else {
      freeQty = Math.min(dto.quantity, covering.length);
      freeAmount = freeQty * dto.unitPriceSatang;
    }
    freeAmount = Math.min(freeAmount, dto.subtotalSatang);
    if (freeQty < 1 || freeAmount <= 0) continue;
    // Not counted as "included" (that marks the stay's own meals); the line stays an extra, at a lower price.
    dto.subtotalSatang -= freeAmount;
    dto.promoFreeQuantity = freeQty;
    covering[0]!.promo.foodFreeSatang += freeAmount;
  }
}

/** The promotions of the given nights as guests see them, one per rule (in night order). */
export function promotionBriefs(rules: PricingRuleRow[], nights: string[]): PromotionBriefDto[] {
  const out = new Map<string, PromotionBriefDto>();
  for (const date of nights) {
    const r = winningRule(rules, date);
    if (!r || !isPromotion(r)) continue;
    const have = out.get(r.id);
    if (have) { have.dateTo = date; continue; }
    out.set(r.id, {
      text: r.promo_text ?? null, discount: r.discount_kind ? { kind: r.discount_kind, value: r.discount_value ?? 0 } : null,
      freeExtraBed: r.free_extra_bed === 1, freePets: r.free_pets === 1, freeFoodOptionIds: r.free_food_ids ?? [], dateFrom: date, dateTo: date,
      ...(r.free_foods?.length ? { freeFoods: r.free_foods } : {}),
      ...(r.perks?.length ? { perks: r.perks } : {}),
    });
  }
  return [...out.values()];
}

/** Night prices + crossed-out prices + promotions of a search (availability). */
export function searchPrices(rules: PricingRuleRow[], nights: string[], base: number) {
  const dtos = nights.map((d) => nightPriceDto(rules, d, base));
  const promotions = promotionBriefs(rules, nights);
  return {
    prices: dtos.map((d) => d.priceSatang),
    ...(dtos.some((d) => d.listPriceSatang !== undefined) ? { list: dtos.map((d) => d.listPriceSatang ?? d.priceSatang) } : {}),
    ...(promotions.length ? { promotions } : {}),
  };
}

/** The day / time a dish is really served, for a line DTO (migration 0066). */
function servedFields(serviceDate: string, category: FoodCategoryRow, option: FoodOptionRow): { servedDate: string; servedTime: string | null } {
  const at = servedAt(serviceDate, { time: category.service_time, dayOffset: category.service_day_offset },
    { time: option.service_time ?? null, dayOffset: option.service_day_offset ?? null });
  return { servedDate: at.date, servedTime: at.time };
}

/** How many of a dish come with the stay: persons for per-person dishes, whole sets for set dishes. */
export function includedQuantity(option: { pricing_type: string; persons_per_set: number | null }, persons: number): number {
  if (option.pricing_type !== "PER_SET") return persons;
  const perSet = option.persons_per_set && option.persons_per_set > 0 ? option.persons_per_set : persons;
  return Math.max(1, Math.ceil(persons / perSet));
}
