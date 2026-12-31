import type { FocalPoint } from "../../shared/focal-point.ts";
import type { ImageResolver, Rendition } from "../media/image-resolver.ts";
import type {
  AdminUnitDto,
  AmenityDto,
  ImageStatus,
  PublicAccommodationsDto,
  PublicImageDto,
  PublicUnitDto,
  UnitStatus,
  UnitTranslationDto,
  UnitType,
} from "../../shared/accommodation-types.ts";
import { storedDepositPercent, type PaymentMode } from "../../shared/booking-rules.ts";
import { PROMOTION_LOOKAHEAD_DAYS } from "../../shared/accommodation-types.ts";
import { addDays, DEFAULT_TIMEZONE, todayIn } from "../../shared/dates.ts";
import { PricingRepository } from "../repositories/pricing.repository.ts";
import { promotionBriefs } from "./quote.service.ts";
import { DEFAULT_LOCALE_CODE, parseLocale, type Locale, type LocaleCode } from "../../shared/i18n/locales.ts";
import type { D1DatabaseLike, D1PreparedStatementLike, R2BucketLike } from "../env.ts";
import { ConflictError, NotFoundError, ValidationError } from "../http/errors.ts";
import { withFallback } from "../repositories/schema-fallback.ts";
import { openDepositBookings } from "../repositories/deposit-bookings.ts";
import type { AccommodationRepository, UnitImageRow, UnitRow, UnitTranslationRow } from "../repositories/accommodation.repository.ts";
import type { InventoryRepository } from "../repositories/inventory.repository.ts";
import { ExtraBedRepository, type ExtraBedSettingsRow } from "../repositories/extra-bed.repository.ts";
import type { ExtraBedSettingsDto, MassageAdminItemDto, MassageSettingsDto, PetSettingsDto } from "../../shared/booking-types.ts";
import { MassageRepository } from "../repositories/massage.repository.ts";
import { PetRepository, type PetSettingsRow } from "../repositories/pet.repository.ts";
import type { MediaRepository } from "../repositories/media.repository.ts";
import { newId } from "../security/tokens.ts";
import { iso, type AuthContext, type Clock, type RequestMeta } from "./auth-context.ts";
import type { AuthorizationService } from "./authorization.service.ts";
import { groupTexts } from "./media.service.ts";
import { publicMediaUrl } from "./media-url.ts";
import type { SecurityLogService } from "./security-log.service.ts";

const MODULE = "accommodation";

export interface UnitInput {
  unitCode: string;
  unitType: UnitType;
  slug: string;
  basePriceSatang: number;
  paymentMode: PaymentMode;
  standardGuests: number;
  maxGuests: number;
  maxAdults: number | null;
  status: Exclude<UnitStatus, "DELETED">;
  sortOrder: number;
}

/** Pick the requested language, then the default language, then any. */
export function pickTranslation<T>(byLang: Partial<Record<string, T>>, lang: string): T | undefined {
  return byLang[lang] ?? byLang[DEFAULT_LOCALE_CODE] ?? Object.values(byLang)[0];
}

export class AccommodationService {
  constructor(
    private readonly db: D1DatabaseLike,
    private readonly repo: AccommodationRepository,
    private readonly inventory: InventoryRepository,
    private readonly media: MediaRepository,
    private readonly bucket: R2BucketLike,
    private readonly authz: AuthorizationService,
    private readonly log: SecurityLogService,
    private readonly mediaBaseUrl: string | undefined,
    private readonly clock: Clock,
    /** Responsive renditions (Phase 12). */
    private readonly images: ImageResolver | null = null,
  ) {}

  // ================================================================ public

  async publicList(locale: Locale): Promise<PublicAccommodationsDto> {
    const units = await this.repo.listUnits({ publicOnly: true });
    const dtos = await this.toPublic(units, locale.code);
    const camping = await this.inventory.campingSettings();
    const campingTexts = Object.fromEntries((await this.inventory.campingTranslations()).map((t) => [t.language_code, t]));
    const ct = pickTranslation(campingTexts, locale.code);
    const coverUrl = camping?.cover_key ? publicMediaUrl(camping.cover_key, this.mediaBaseUrl) : null;
    const coverRenditions = this.images && camping?.cover_asset_id ? await this.images.renditions([camping.cover_asset_id]) : null;
    const coverFocal = this.images && camping?.cover_asset_id ? (await this.images.focals([camping.cover_asset_id])).get(camping.cover_asset_id) ?? null : null;
    const coverSrcset = coverRenditions && camping?.cover_asset_id
      ? this.images!.srcset(coverRenditions.get(camping.cover_asset_id), { key: camping.cover_key, width: camping.cover_width }) : null;
    const childUnderAge = await this.childUnderAge(camping?.child_free_under_age);
    return {
      language: locale.code,
      childUnderAge,
      requireEmail: await withFallback(
        async () => ((await this.db.prepare("SELECT require_email FROM booking_settings WHERE id = 1").first<{ require_email: number }>())?.require_email ?? 1) === 1,
        async () => false,
      ),
      houses: dtos.filter((u) => u.unitType === "HOUSE"),
      vipTents: dtos.filter((u) => u.unitType === "VIP_TENT"),
      camping: {
        enabled: camping?.is_enabled === 1,
        name: ct?.name ?? null,
        description: ct?.description ?? null,
        pricePerAdultNightSatang: camping?.price_per_adult_night_satang ?? 0,
        // One child age on the whole site: the one set in booking rules wins over the camping one (migration 0057).
        childFreeUnderAge: childUnderAge,
        maxGuestsPerTent: camping?.max_guests_per_tent ?? null,
        maxTentsPerNight: camping?.max_tents_per_night ?? 0,
        cover: coverUrl ? { url: coverUrl, alt: ct?.name ?? "", caption: null, width: camping?.cover_width ?? null, height: camping?.cover_height ?? null, srcset: coverSrcset, ...(coverFocal ? { focal: coverFocal } : {}) } : null,
        tarp: camping?.tarp_enabled === 1 && camping.max_tarps_per_night > 0
          ? { pricePerNightSatang: camping.tarp_price_per_night_satang, note: ct?.tarp_note?.trim() || campingTexts[DEFAULT_LOCALE_CODE]?.tarp_note?.trim() || null } : null,
      },
    };
  }

  async publicBySlug(slug: string, locale: Locale): Promise<PublicUnitDto> {
    const unit = await this.repo.findActiveBySlug(slug);
    if (!unit) throw new NotFoundError("Accommodation not found", "ACCOMMODATION_NOT_FOUND");
    const [dto] = await this.toPublic([unit], locale.code);
    if (!dto) throw new NotFoundError("Accommodation not found", "ACCOMMODATION_NOT_FOUND");
    const [promotions, childUnderAge] = await Promise.all([
      this.upcomingPromotions(unit),
      this.inventory.campingSettings().then((c) => this.childUnderAge(c?.child_free_under_age)),
    ]);
    return { ...dto, childUnderAge, ...(promotions.length ? { promotions } : {}) };
  }

  /** The child age guests see: set in Admin booking rules (migration 0057), else the camping one, else 12. */
  private async childUnderAge(campingAge: number | undefined): Promise<number> {
    const set = await withFallback(
      async () => (await this.db.prepare("SELECT child_max_age FROM booking_settings WHERE id = 1").first<{ child_max_age: number | null }>())?.child_max_age ?? null,
      async () => null,
    );
    return set ?? campingAge ?? 12;
  }

  /** Promotions of this house / VIP tent from today on (the nights their rule prices). */
  private async upcomingPromotions(unit: UnitRow) {
    const today = todayIn((await this.inventory.siteTimezone()) ?? DEFAULT_TIMEZONE, this.clock());
    const nights = Array.from({ length: PROMOTION_LOOKAHEAD_DAYS }, (_, i) => addDays(today, i));
    const rules = await new PricingRepository(this.db).activeRules({ unitId: unit.id, unitType: unit.unit_type }, nights[0]!, nights.at(-1)!);
    return promotionBriefs(rules, nights);
  }

  private async toPublic(units: UnitRow[], lang: LocaleCode): Promise<PublicUnitDto[]> {
    const ids = units.map((u) => u.id);
    const [translations, images, links, amenities] = await Promise.all([
      this.repo.translations(ids), this.repo.images(ids, true), this.repo.unitAmenities(ids), this.repo.amenities(true),
    ]);
    const texts = groupTexts(await this.media.translationsFor(images.map((i) => i.media_asset_id)));
    const assetIds = [...images.map((i) => i.media_asset_id), ...units.map((u) => u.cover_asset_id)];
    const [renditions, focals] = this.images
      ? await Promise.all([this.images.renditions(assetIds), this.images.focals(assetIds)])
      : [new Map<string, Rendition[]>(), new Map<string, FocalPoint>()];
    const tByUnit = groupBy(translations, (t) => t.unit_id);
    const amenityById = new Map(amenities.map((a) => [a.id, a]));

    return units.flatMap((u) => {
      const t = pickTranslation(Object.fromEntries((tByUnit.get(u.id) ?? []).map((x) => [x.language_code, x])), lang);
      if (!t) return []; // never publish a unit without any name
      const toImage = (key: string, assetId: string, w: number | null, h: number | null): PublicImageDto => {
        const mt = pickTranslation(texts[assetId] ?? {}, lang);
        return {
          url: publicMediaUrl(key, this.mediaBaseUrl) ?? "", alt: mt?.altText ?? t.name, caption: mt?.caption ?? null, width: w, height: h,
          srcset: this.images?.srcset(renditions.get(assetId), { key, width: w }) ?? null,
          ...(focals.has(assetId) ? { focal: focals.get(assetId)! } : {}),
        };
      };
      const unitImages = images.filter((i) => i.unit_id === u.id);
      return [{
        id: u.id,
        slug: u.slug,
        unitCode: u.unit_code,
        unitType: u.unit_type,
        name: t.name,
        shortDescription: t.short_description,
        description: t.description,
        seoTitle: t.seo_title,
        seoDescription: t.seo_description,
        priceSatang: u.base_price_satang,
        standardGuests: u.standard_guests,
        maxGuests: u.max_guests,
        maxAdults: u.max_adults,
        cover: u.cover_key && u.cover_asset_id ? toImage(u.cover_key, u.cover_asset_id, u.cover_width, u.cover_height) : null,
        images: unitImages.map((i) => toImage(i.object_key, i.media_asset_id, i.width, i.height)),
        amenities: links
          .filter((l) => l.unit_id === u.id)
          .flatMap((l) => {
            const a = amenityById.get(l.amenity_id);
            if (!a) return [];
            const names = JSON.parse(a.names ?? "{}") as Record<string, string>;
            return [{ code: a.code, icon: a.icon, name: pickTranslation(names, lang) ?? a.code }];
          }),
      }];
    });
  }

  // ================================================================ admin reads

  async list(actor: AuthContext, type: UnitType | undefined, meta: RequestMeta): Promise<AdminUnitDto[]> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    return this.toAdmin(await this.repo.listUnits({ type }));
  }

  async get(actor: AuthContext, id: string, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    return this.getAdmin(id);
  }

  private async getAdmin(id: string): Promise<AdminUnitDto> {
    const unit = await this.repo.findUnit(id);
    if (!unit || unit.status === "DELETED") throw new NotFoundError("Accommodation not found", "ACCOMMODATION_NOT_FOUND");
    const [dto] = await this.toAdmin([unit]);
    // Open deposit bookings keep their plan whatever this unit takes today: the owner sees how many there are.
    return { ...dto!, depositBookings: await openDepositBookings(this.db, id, this.now()) };
  }

  private async toAdmin(units: UnitRow[]): Promise<AdminUnitDto[]> {
    const ids = units.map((u) => u.id);
    const [translations, images, links] = await Promise.all([
      this.repo.translations(ids), this.repo.images(ids, false), this.repo.unitAmenities(ids),
    ]);
    const texts = groupTexts(await this.media.translationsFor(images.map((i) => i.media_asset_id)));
    const focals = await this.media.focals(images.map((i) => i.media_asset_id));
    return units.map((u) => ({
      id: u.id,
      unitCode: u.unit_code,
      unitType: u.unit_type,
      slug: u.slug,
      basePriceSatang: u.base_price_satang,
      paymentMode: u.payment_mode ?? "FULL",
      standardGuests: u.standard_guests,
      maxGuests: u.max_guests,
      maxAdults: u.max_adults,
      status: u.status,
      sortOrder: u.sort_order,
      coverAssetId: u.cover_asset_id,
      coverUrl: u.cover_key ? publicMediaUrl(u.cover_key, this.mediaBaseUrl) : null,
      translations: Object.fromEntries(
        translations.filter((t) => t.unit_id === u.id).map((t) => [t.language_code, toTranslationDto(t)]),
      ),
      amenityIds: links.filter((l) => l.unit_id === u.id).map((l) => l.amenity_id),
      images: images.filter((i) => i.unit_id === u.id).map((i) => ({
        id: i.id,
        mediaAssetId: i.media_asset_id,
        url: publicMediaUrl(i.object_key, this.mediaBaseUrl) ?? "",
        width: i.width,
        height: i.height,
        sortOrder: i.sort_order,
        status: i.status,
        isCover: i.media_asset_id === u.cover_asset_id,
        focal: focals.get(i.media_asset_id) ?? null,
        texts: texts[i.media_asset_id] ?? {},
      })),
      createdAt: u.created_at,
      updatedAt: u.updated_at,
    }));
  }

  // ================================================================ admin writes

  async create(actor: AuthContext, input: UnitInput, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    await this.authz.requirePermission(actor, "pricing.edit", meta);
    if (input.status === "ACTIVE") throw new ValidationError({ status: "ADD_TRANSLATION_BEFORE_ACTIVATING" });
    await this.assertUnique(input.unitCode, input.slug, null);

    const id = newId();
    const now = this.now();
    await this.commit([
      this.repo.insertUnitStatement({ id, ...input, createdBy: actor.userId, now }),
      // A 60 / 70 % deposit (migration 0054); 50 % and full payment need no extra column.
      ...(storedDepositPercent(input.paymentMode) !== null ? [this.repo.depositPercentStatement(id, input.paymentMode)] : []),
      this.priceHistory(id, null, input.basePriceSatang, actor.userId),
      this.log.auditStatement(actor.userId, "CREATE", MODULE, id, null, input, meta),
    ]);
    return this.getAdmin(id);
  }

  async update(actor: AuthContext, id: string, patch: Partial<UnitInput>, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    if (patch.unitType && patch.unitType !== current.unitType) throw new ValidationError({ unitType: "IMMUTABLE" });

    const next = {
      unitCode: patch.unitCode ?? current.unitCode,
      slug: patch.slug ?? current.slug,
      basePriceSatang: patch.basePriceSatang ?? current.basePriceSatang,
      paymentMode: patch.paymentMode ?? current.paymentMode,
      standardGuests: patch.standardGuests ?? current.standardGuests,
      maxGuests: patch.maxGuests ?? current.maxGuests,
      maxAdults: patch.maxAdults === undefined ? current.maxAdults : patch.maxAdults,
      status: (patch.status ?? current.status) as UnitStatus,
      sortOrder: patch.sortOrder ?? current.sortOrder,
    };
    if (next.maxGuests < next.standardGuests) throw new ValidationError({ maxGuests: "LESS_THAN_STANDARD_GUESTS" });
    if (next.maxAdults !== null && next.maxAdults > next.maxGuests) throw new ValidationError({ maxAdults: "MORE_THAN_MAX_GUESTS" });
    if (next.status === "ACTIVE" && !current.translations[DEFAULT_LOCALE_CODE]?.name) {
      throw new ValidationError({ status: "ADD_TRANSLATION_BEFORE_ACTIVATING" });
    }
    // How guests pay is a money decision too: the same permission as the price.
    const priceChanged = next.basePriceSatang !== current.basePriceSatang;
    if (next.paymentMode !== current.paymentMode) await this.authz.requirePermission(actor, "pricing.edit", meta);
    if (priceChanged) await this.authz.requirePermission(actor, "pricing.edit", meta);
    await this.assertUnique(next.unitCode, next.slug, id);

    const statements: D1PreparedStatementLike[] = [
      this.repo.updateUnitStatement(id, { ...next, now: this.now() }),
      // Deposit percentage (migration 0054): written only when a 60 / 70 % deposit is set or taken away.
      ...(storedDepositPercent(next.paymentMode) !== null || storedDepositPercent(current.paymentMode) !== null
        ? [this.repo.depositPercentStatement(id, next.paymentMode)] : []),
      this.log.auditStatement(actor.userId, "UPDATE", MODULE, id, pickUnitFields(current), {
        ...next,
        // Deposit ↔ full payment: open deposit bookings keep the plan agreed at booking time (deposit frozen).
        ...(next.paymentMode !== current.paymentMode ? { keptDepositBookings: current.depositBookings } : {}),
      }, meta),
    ];
    if (priceChanged) statements.push(this.priceHistory(id, current.basePriceSatang, next.basePriceSatang, actor.userId));
    await this.commit(statements);
    return this.getAdmin(id);
  }

  async setTranslations(
    actor: AuthContext,
    id: string,
    translations: Partial<Record<LocaleCode, UnitTranslationDto | null>>,
    meta: RequestMeta,
  ): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    if (current.status === "ACTIVE" && translations[DEFAULT_LOCALE_CODE] === null) {
      throw new ValidationError({ [DEFAULT_LOCALE_CODE]: "DEFAULT_LANGUAGE_REQUIRED" });
    }
    const statements = Object.entries(translations).map(([lang, t]) =>
      t ? this.repo.upsertTranslationStatement(id, lang, t) : this.repo.deleteTranslationStatement(id, lang));
    statements.push(this.log.auditStatement(actor.userId, "UPDATE_TRANSLATIONS", MODULE, id, current.translations, translations, meta));
    await this.commit(statements);
    return this.getAdmin(id);
  }

  async setAmenities(actor: AuthContext, id: string, amenityIds: string[], meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const known = new Set((await this.repo.amenities(false)).map((a) => a.id));
    if (amenityIds.some((a) => !known.has(a))) throw new ValidationError({ amenityIds: "UNKNOWN_AMENITY" });
    await this.commit([
      ...this.repo.replaceAmenitiesStatements(id, amenityIds),
      this.log.auditStatement(actor.userId, "UPDATE_AMENITIES", MODULE, id, { amenityIds: current.amenityIds }, { amenityIds }, meta),
    ]);
    return this.getAdmin(id);
  }

  async addImage(actor: AuthContext, id: string, mediaAssetId: string, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const asset = await this.media.findById(mediaAssetId);
    if (!asset || asset.status !== "ACTIVE" || asset.bucket !== "PUBLIC" || asset.purpose !== "ACCOMMODATION" || asset.parent_asset_id) {
      throw new ValidationError({ mediaAssetId: "INVALID_IMAGE" });
    }
    if (current.images.some((i) => i.mediaAssetId === mediaAssetId)) throw new ConflictError("Image already added", "IMAGE_ALREADY_ADDED");
    const now = this.now();
    const statements = [
      this.repo.addImageStatement(newId(), id, mediaAssetId, now),
      this.log.auditStatement(actor.userId, "ADD_IMAGE", MODULE, id, null, { mediaAssetId }, meta),
    ];
    if (!current.coverAssetId) statements.push(this.repo.setCoverStatement(id, mediaAssetId, now));
    await this.commit(statements);
    return this.getAdmin(id);
  }

  async updateImage(actor: AuthContext, id: string, imageId: string, status: ImageStatus, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const image = current.images.find((i) => i.id === imageId);
    if (!image) throw new NotFoundError("Image not found", "IMAGE_NOT_FOUND");
    await this.commit([
      this.repo.setImageStatusStatement(id, imageId, status),
      this.log.auditStatement(actor.userId, "UPDATE_IMAGE", MODULE, id, { imageId, status: image.status }, { imageId, status }, meta),
    ]);
    return this.getAdmin(id);
  }

  async reorderImages(actor: AuthContext, id: string, imageIds: string[], meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const existing = current.images.map((i) => i.id);
    if (imageIds.length !== existing.length || !existing.every((x) => imageIds.includes(x))) {
      throw new ValidationError({ imageIds: "MUST_LIST_ALL_IMAGES" });
    }
    await this.commit([
      ...imageIds.map((imageId, i) => this.repo.setImageOrderStatement(id, imageId, i)),
      this.log.auditStatement(actor.userId, "REORDER_IMAGES", MODULE, id, { order: existing }, { order: imageIds }, meta),
    ]);
    return this.getAdmin(id);
  }

  async setCover(actor: AuthContext, id: string, mediaAssetId: string, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    if (!current.images.some((i) => i.mediaAssetId === mediaAssetId)) throw new ValidationError({ mediaAssetId: "NOT_A_UNIT_IMAGE" });
    await this.commit([
      this.repo.setCoverStatement(id, mediaAssetId, this.now()),
      this.log.auditStatement(actor.userId, "SET_COVER", MODULE, id, { cover: current.coverAssetId }, { cover: mediaAssetId }, meta),
    ]);
    return this.getAdmin(id);
  }

  /** Unlinks the image and retires the asset (served no more; object removed from R2). */
  async removeImage(actor: AuthContext, id: string, imageId: string, meta: RequestMeta): Promise<AdminUnitDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const image = current.images.find((i) => i.id === imageId);
    if (!image) throw new NotFoundError("Image not found", "IMAGE_NOT_FOUND");
    const objects = await this.media.objectKeys(image.mediaAssetId); // original + responsive renditions
    const now = this.now();
    const statements: D1PreparedStatementLike[] = [
      this.repo.deleteImageStatement(id, imageId),
      this.media.markDeletedStatement(image.mediaAssetId, now),
      this.log.auditStatement(actor.userId, "REMOVE_IMAGE", MODULE, id, { imageId, mediaAssetId: image.mediaAssetId }, null, meta),
    ];
    if (image.isCover) {
      const next = current.images.find((i) => i.id !== imageId);
      statements.push(this.repo.setCoverStatement(id, next?.mediaAssetId ?? null, now));
    }
    await this.commit(statements);
    for (const o of objects) if (o.bucket === "PUBLIC") await this.bucket.delete(o.object_key).catch(() => undefined);
    return this.getAdmin(id);
  }

  /** Soft delete. Refused while the unit still has upcoming bookings. */
  async remove(actor: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = await this.getAdmin(id);
    const today = todayIn((await this.inventory.siteTimezone()) ?? DEFAULT_TIMEZONE, this.clock());
    if ((await this.repo.countFutureBookedNights(id, today)) > 0) {
      throw new ConflictError("This accommodation has upcoming bookings", "UNIT_HAS_FUTURE_BOOKINGS");
    }
    await this.commit([
      this.repo.updateUnitStatement(id, { ...pickUnitFields(current), status: "DELETED", now: this.now() }),
      this.log.auditStatement(actor.userId, "DELETE", MODULE, id, { status: current.status }, { status: "DELETED" }, meta),
    ]);
  }

  // ================================================================ amenities

  async listAmenities(actor: AuthContext, meta: RequestMeta): Promise<AmenityDto[]> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    return (await this.repo.amenities(false)).map(toAmenityDto);
  }

  async createAmenity(
    actor: AuthContext,
    input: { code: string; icon: string | null; sortOrder: number; names: Partial<Record<LocaleCode, string>> },
    meta: RequestMeta,
  ): Promise<AmenityDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    if (!input.names[DEFAULT_LOCALE_CODE]) throw new ValidationError({ names: "DEFAULT_LANGUAGE_REQUIRED" });
    const id = newId();
    await this.commit([
      this.repo.insertAmenityStatement({ id, code: input.code, icon: input.icon, sortOrder: input.sortOrder }),
      ...Object.entries(input.names).flatMap(([lang, name]) => (name ? [this.repo.upsertAmenityNameStatement(id, lang, name)] : [])),
      this.log.auditStatement(actor.userId, "CREATE_AMENITY", MODULE, id, null, input, meta),
    ]);
    return toAmenityDto((await this.repo.amenities(false)).find((a) => a.id === id)!);
  }

  async updateAmenity(
    actor: AuthContext,
    id: string,
    patch: { icon?: string | null; status?: "ACTIVE" | "INACTIVE"; sortOrder?: number; names?: Partial<Record<LocaleCode, string>> },
    meta: RequestMeta,
  ): Promise<AmenityDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = (await this.repo.amenities(false)).find((a) => a.id === id);
    if (!current) throw new NotFoundError("Amenity not found", "AMENITY_NOT_FOUND");
    await this.commit([
      this.repo.updateAmenityStatement(id, {
        icon: patch.icon === undefined ? current.icon : patch.icon,
        status: patch.status ?? current.status,
        sortOrder: patch.sortOrder ?? current.sort_order,
      }),
      ...Object.entries(patch.names ?? {}).flatMap(([lang, name]) => (name ? [this.repo.upsertAmenityNameStatement(id, lang, name)] : [])),
      this.log.auditStatement(actor.userId, "UPDATE_AMENITY", MODULE, id, toAmenityDto(current), patch, meta),
    ]);
    return toAmenityDto((await this.repo.amenities(false)).find((a) => a.id === id)!);
  }

  /** Deletes an amenity: off every house / VIP tent, out of the list (kept INACTIVE for history). */
  async removeAmenity(actor: AuthContext, id: string, meta: RequestMeta): Promise<{ removed: true; units: number }> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const current = (await this.repo.amenities(false)).find((a) => a.id === id);
    if (!current || current.status !== "ACTIVE") throw new NotFoundError("Amenity not found", "AMENITY_NOT_FOUND");
    await this.commit([
      ...this.repo.removeAmenityStatements(id),
      this.log.auditStatement(actor.userId, "DELETE_AMENITY", MODULE, id, toAmenityDto(current), null, meta),
    ]);
    return { removed: true, units: current.unit_count };
  }

  // ================================================================ extra beds (migration 0043)

  async extraBedSettings(actor: AuthContext, meta: RequestMeta): Promise<ExtraBedSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    const repo = new ExtraBedRepository(this.db);
    return toExtraBedDto(await repo.settings(), await repo.offUnits());
  }

  /** On / off, price per bed per night, beds per house / VIP tent. Bookings already made keep their price. */
  /** Houses where extra beds are off: omitted = unchanged; only existing houses / VIP tents. */
  async saveExtraBedSettings(
    actor: AuthContext, input: Omit<ExtraBedSettingsDto, "updatedAt" | "offUnitIds"> & { offUnitIds?: string[] }, meta: RequestMeta,
  ): Promise<ExtraBedSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const repo = new ExtraBedRepository(this.db);
    const before = toExtraBedDto(await repo.settings(), await repo.offUnits());
    if (input.pricePerNightSatang !== before.pricePerNightSatang) await this.authz.requirePermission(actor, "pricing.edit", meta);
    const offUnitIds = input.offUnitIds === undefined ? null : [...new Set(input.offUnitIds)].sort();
    if (offUnitIds?.length) {
      const known = new Set((await this.repo.listUnits({ publicOnly: false })).filter((u) => u.unit_type === "HOUSE" || u.unit_type === "VIP_TENT").map((u) => u.id));
      const unknown = offUnitIds.filter((id) => !known.has(id));
      if (unknown.length) throw new ValidationError({ offUnitIds: "UNKNOWN_UNIT" });
    }
    const now = this.now();
    const { offUnitIds: _omit, ...settings } = input;
    await this.commit([
      repo.saveStatement({ ...settings, userId: actor.userId, now }),
      ...(offUnitIds ? repo.saveOffUnitsStatements(offUnitIds, actor.userId, now) : []),
      this.log.auditStatement(actor.userId, "UPDATE_EXTRA_BEDS", MODULE, "extra_bed_settings", before, { ...settings, offUnitIds: offUnitIds ?? before.offUnitIds }, meta),
    ]);
    return toExtraBedDto(await repo.settings(), await repo.offUnits());
  }

  // ================================================================ health massage (migration 0050)

  async massageSettings(actor: AuthContext, meta: RequestMeta): Promise<MassageSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    const repo = new MassageRepository(this.db);
    const [s, items] = await Promise.all([repo.settings(), repo.menu()]);
    return { enabled: s.is_enabled === 1, items, updatedAt: s.updated_at };
  }

  /** On / off and the whole menu (treatments, lengths, prices). Changing a price needs pricing.edit. Bookings keep theirs. */
  async saveMassageSettings(actor: AuthContext, input: { enabled: boolean; items: MassageAdminItemDto[] }, meta: RequestMeta): Promise<MassageSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const repo = new MassageRepository(this.db);
    const before = await repo.menu();
    const priceOf = (items: MassageAdminItemDto[]) => new Map(items.flatMap((i) => i.options.map((o) => [`${i.id}:${o.minutes}`, o.priceSatang] as const)));
    const was = priceOf(before);
    const now = priceOf(input.items);
    const pricesChanged = was.size !== now.size || [...now].some(([k, p]) => was.get(k) !== p);
    if (pricesChanged) await this.authz.requirePermission(actor, "pricing.edit", meta);
    if (input.enabled && !input.items.some((i) => i.active && i.options.length)) throw new ValidationError({ items: "EMPTY_MENU" });
    const at = this.now();
    await this.commit([
      ...repo.saveStatements(input.enabled, input.items, actor.userId, at),
      this.log.auditStatement(actor.userId, "UPDATE_MASSAGE", MODULE, "massage_settings", { items: before }, input, meta),
    ]);
    return this.massageSettings(actor, meta);
  }

  // ================================================================ pets (migration 0044)

  async petSettings(actor: AuthContext, meta: RequestMeta): Promise<PetSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.view", meta);
    return toPetDto(await new PetRepository(this.db).settings());
  }

  /** On / off, price (per pet per night or per stay), heaviest pet, pets per house / VIP tent. Bookings keep their price. */
  async savePetSettings(actor: AuthContext, input: Omit<PetSettingsDto, "updatedAt">, meta: RequestMeta): Promise<PetSettingsDto> {
    await this.authz.requirePermission(actor, "accommodation.edit", meta);
    const repo = new PetRepository(this.db);
    const before = toPetDto(await repo.settings());
    if (input.priceSatang !== before.priceSatang || input.chargePer !== before.chargePer) {
      await this.authz.requirePermission(actor, "pricing.edit", meta);
    }
    await this.commit([
      repo.saveStatement({ ...input, userId: actor.userId, now: this.now() }),
      this.log.auditStatement(actor.userId, "UPDATE_PETS", MODULE, "pet_settings", before, input, meta),
    ]);
    return toPetDto(await repo.settings());
  }

  // ================================================================ helpers

  private priceHistory(unitId: string, oldPrice: number | null, newPrice: number, userId: string): D1PreparedStatementLike {
    return this.db
      .prepare(
        `INSERT INTO price_history (id, entity_type, entity_id, old_price_satang, new_price_satang, changed_by, changed_at)
         VALUES (?1, 'UNIT', ?2, ?3, ?4, ?5, ?6)`,
      )
      .bind(newId(), unitId, oldPrice, newPrice, userId, this.now());
  }

  private async assertUnique(code: string, slug: string, selfId: string | null) {
    for (const row of await this.repo.findByCodeOrSlug(code, slug)) {
      if (row.id === selfId) continue;
      if (row.unit_code === code) throw new ConflictError("Unit code already in use", "UNIT_CODE_TAKEN");
      if (row.slug === slug) throw new ConflictError("Slug already in use", "SLUG_TAKEN");
    }
  }

  private async commit(statements: D1PreparedStatementLike[]) {
    try {
      await this.db.batch(statements);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/UNIQUE constraint failed: accommodation_units\.unit_code/.test(message)) throw new ConflictError("Unit code already in use", "UNIT_CODE_TAKEN");
      if (/UNIQUE constraint failed: accommodation_units\.slug/.test(message)) throw new ConflictError("Slug already in use", "SLUG_TAKEN");
      if (/UNIQUE constraint failed: amenities\.code/.test(message)) throw new ConflictError("Amenity code already in use", "AMENITY_CODE_TAKEN");
      throw error;
    }
  }

  private now(): string {
    return iso(this.clock());
  }
}

function toTranslationDto(t: UnitTranslationRow): UnitTranslationDto {
  return {
    name: t.name,
    shortDescription: t.short_description,
    description: t.description,
    seoTitle: t.seo_title,
    seoDescription: t.seo_description,
  };
}

function pickUnitFields(u: AdminUnitDto) {
  return {
    unitCode: u.unitCode, slug: u.slug, basePriceSatang: u.basePriceSatang, paymentMode: u.paymentMode, standardGuests: u.standardGuests,
    maxGuests: u.maxGuests, maxAdults: u.maxAdults, status: u.status, sortOrder: u.sortOrder,
  };
}

function toAmenityDto(a: { id: string; code: string; icon: string | null; status: "ACTIVE" | "INACTIVE"; sort_order: number; names: string | null; unit_count?: number }): AmenityDto {
  const names = JSON.parse(a.names ?? "{}") as Record<string, string>;
  return {
    id: a.id,
    code: a.code,
    icon: a.icon,
    status: a.status,
    sortOrder: a.sort_order,
    names: Object.fromEntries(Object.entries(names).filter(([k]) => parseLocale(k))),
    unitCount: a.unit_count ?? 0,
  };
}

function groupBy<T, K>(items: T[], key: (t: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) map.set(key(item), [...(map.get(key(item)) ?? []), item]);
  return map;
}

export type { UnitImageRow };

function toExtraBedDto(r: ExtraBedSettingsRow, offUnitIds: string[]): ExtraBedSettingsDto {
  return { enabled: r.is_enabled === 1, pricePerNightSatang: r.price_per_night_satang, maxPerUnit: r.max_per_unit, offUnitIds, updatedAt: r.updated_at };
}

function toPetDto(r: PetSettingsRow): PetSettingsDto {
  return {
    enabled: r.is_enabled === 1, priceSatang: r.price_satang, chargePer: r.charge_per, maxWeightKg: r.max_weight_kg,
    maxPerUnit: r.max_per_unit, updatedAt: r.updated_at,
  };
}
