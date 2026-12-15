import { Prisma, prisma } from '@quotezen/db';
import {
  coatingCost,
  composeScreenTotals,
  configConfidence,
  configureScreen,
  DEFAULT_OUTDOOR_BRIGHTNESS_NITS,
  deriveAutoAnswers,
  installHoursBreakdown,
  STANDARD_OVERHEAD_ITEMS,
  MEDIAPLAYER_CONFIG_COST_AUD,
  evaluateSelectionTree,
  fixedLine,
  freightWeightKg,
  shippingBoxKg,
  trimCostAud,
  highResUplift,
  ledInstall,
  ledSpec,
  ledSupply,
  markupLine,
  packagingCost,
  priceSectionsAtMargin,
  receiverCardCost,
  selectController,
  controllerPortsNeeded,
  lcdBrandOf,
  lcdSizeOf,
  lcdTierEligible,
  selectLcdTiers,
  selectTiers,
  sparesCost,
  type ConfigOption,
  type ConfigProduct,
  type LcdCandidate,
  type LcdDisplayType,
  type PricedLine,
  type TreeConstraints,
  matchesModuleType,
  matchesServiceType,
  serviceWantOf,
  withinRange,
  ratioWithin,
  type ModuleType,
  type ServiceType,
} from '@quotezen/calc';
import { applyMargin, d, mul, round } from '@quotezen/shared';
import type { LcdScreenInput, LedCandidatePriceInput, LedIntakeInput, LedScreenInput, UpdateLedScreenInput } from '@quotezen/shared';
import { AppError, notFound } from '../../errors.js';
import { recordAudit } from '../../services/audit.js';
import { loadPricingConfig, loadPricingContext } from '../../lib/pricing-config.js';
import { getQuote, recomputeQuote } from './service.js';
import { gobOptionProtects } from './gob.js';

const dec = (v: { toString(): string } | null | undefined): string => (v ? v.toString() : '0');

/**
 * Price and persist an LED screen on a quote. Geometry + supply cost come from the LED product via
 * packages/calc; components/frame/GOB are looked up from their catalogs and marked up. Services
 * (install/labour) are left at 0 for now — see CLAUDE.md (LED install breakdown is the next calc
 * increment); the value is explicit, not hidden.
 */
/** A config option annotated with its size-tolerance band (U2). */
export type ConfigOptionWithBand = ConfigOption & {
  /**
   * The controller this build needs, chosen from the catalogue by pixel count (the smallest unit
   * whose capacity covers the screen). Advisory: the wizard pre-fills it on Select and the estimator
   * can change or remove it. Null when no single controller covers the screen — `controllerCount`
   * then says how many of the largest are needed, and `controllerNote` explains.
   */
  suggestedControllerId: string | null;
  /** How many controllers this build needs (1 for a normal single-controller fit). */
  controllerCount: number;
  /** Set when there is no clean single-controller fit — surfaced to the user verbatim. */
  controllerNote: string | null;
  /** Smallest band (%) whose |sizeDeltaPct| ≤ band; 0 for an exact fit. Always within an allowed band. */
  toleranceBand: number;
  /** Always true on returned options — out-of-band candidates are excluded from the result. */
  withinTolerance: boolean;
  /** U8: deterministic 0–100 confidence score for this configuration (fill/ratio/size heuristic). */
  confidence: number;
};

/** Result of {@link configureForQuote} — ranked options carrying manufacturer/lead-time + band data. */
export interface ConfigureResult {
  options: ConfigOptionWithBand[];
  reasons: string[];
  /** The size-tolerance bands (%) applied, ascending — sourced from the `size_tolerance_bands` setting. */
  toleranceBands: number[];
  /** Phase 1: Selection Tree evaluated constraints (if intake provided). */
  treeConstraints?: TreeConstraints;
  /** Active engineering caveats and warnings (c66-c76). */
  caveats?: string[];
  /** Primary recommendation narrative text from the tree evaluator. */
  primaryRecommendationText?: string;
}

/**
 * Size-tolerance bands (U2). Admin-editable via the `size_tolerance_bands` setting (stored as a CSV in
 * `settings.value_text`, e.g. "5,10,25"). An option is "in band" if its absolute size deviation vs the
 * opening (|sizeDeltaPct|) is within one of the bands; its `toleranceBand` is the SMALLEST such band.
 * Options whose deviation exceeds the LARGEST band are excluded (the count is noted in `reasons`).
 * Exact / on-band fits are always kept (band 0 / the matching band).
 */
const DEFAULT_TOLERANCE_BANDS = [5, 10, 25];

/** Read a numeric setting by key (fallback when unset). Mirrors the local reads used elsewhere. */
const settingNum = async (key: string, fallback: number): Promise<number> => {
  const s = await prisma.setting.findUnique({ where: { key } });
  return s?.value != null ? Number(s.value) : fallback;
};

/**
 * Z3 — Lead-time buffer (days, default 3): added to every configured option's manufacturer lead time
 * so the QUOTED lead time already includes Seen's build/handling buffer. Read from the live
 * `lead_time_buffer_days` setting (the calc engine stays pure — the buffer is applied in this API
 * layer where the settings are read). When an option has no manufacturer lead time (`null`), it is
 * left null (we can't buffer an unknown base) — consistent across configure + options.
 */
const loadLeadTimeBuffer = async (): Promise<number> => settingNum('lead_time_buffer_days', 3);

/** Add the lead-time buffer to an option's manufacturer lead time (null stays null). */
const applyLeadTimeBuffer = <T extends { leadTimeDays: number | null }>(opt: T, buffer: number): T =>
  opt.leadTimeDays != null ? { ...opt, leadTimeDays: opt.leadTimeDays + buffer } : opt;

/** Read + parse the `size_tolerance_bands` setting (CSV → sorted ascending positive numbers). */
const loadToleranceBands = async (): Promise<number[]> => {
  const s = await prisma.setting.findUnique({ where: { key: 'size_tolerance_bands' } });
  const parsed = (s?.valueText ?? '')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  const bands = parsed.length > 0 ? parsed : DEFAULT_TOLERANCE_BANDS;
  return [...new Set(bands)].sort((a, b) => a - b);
};

/**
 * Read the `outdoor_brightness_nits` setting (W0) — the brightness at/above which an LED product with
 * no explicit `environment` is treated as outdoor by the config engine. Falls back to the calc default.
 */
const loadOutdoorBrightnessNits = async (): Promise<number> => {
  const s = await prisma.setting.findUnique({ where: { key: 'outdoor_brightness_nits' } });
  const n = s?.value != null ? Number(s.value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_OUTDOOR_BRIGHTNESS_NITS;
};

/** The smallest band whose value ≥ |deviation%|, or null when the deviation exceeds the largest band. */
const bandFor = (sizeDeltaPct: number, bands: readonly number[]): number | null => {
  const abs = Math.abs(sizeDeltaPct);
  if (abs === 0) return 0;
  for (const b of bands) if (abs <= b) return b;
  return null;
};

/**
 * Run the catalogue-iteration config engine (P1-13) over the live LED catalogue for a desired
 * opening, returning ranked valid configurations the estimator can pick from.
 *
 * U2: options are ordered by **manufacturer priority first** (best-fit within each manufacturer), and
 * each carries its manufacturer name + lead time. Options whose size deviation exceeds the largest
 * admin-configured tolerance band are excluded ("show as options only within the allowed bands").
 */
/** Inputs to the config engine over a quote's opening (W0 adds optional environment + viewing distance; Phase 1 adds intake). */
export interface ConfigureInput {
  desiredWidthMm: number;
  desiredHeightMm: number;
  allowRotation?: boolean;
  /** W0: restrict to indoor/outdoor-suitable products (by product env or brightness fallback). */
  environment?: 'indoor' | 'outdoor';
  /** W0: approximate viewing distance (m); excludes products coarser than ≈1mm-per-metre. */
  viewingDistanceM?: number;
  /** Phase 1: Guided Selection Tree questionnaire inputs. */
  intake?: LedIntakeInput;
  /**
   * Drop the client's allowed-ratios restriction for THIS search only (AA2). The client record still
   * says what they normally accept; this is the per-job escape hatch for a one-off opening. The
   * resulting screen still raises the advisory `RATIO_NOT_ALLOWED` finding, so the deviation is
   * recorded rather than hidden.
   */
  ignoreClientRatios?: boolean;
  // ── New-flow screen requirements (feedback 01/12) — all optional; absent → unchanged behaviour ──
  /** #46 — Front, Rear or Either service. */
  serviceType?: ServiceType | string;
  /** #22 / #34 — Standard (SMD), GOB or COB, chosen by hand. */
  moduleType?: ModuleType;
  /** #26 / #50 — false drops builds that need cabinets cut to fit. */
  allowCutCabinets?: boolean;
  /** #16 — required aspect ratio (width ÷ height); builds must land within ±3% of it. */
  requiredRatio?: number;
  /** #30 — one shared controller drives this many screens, so it must cover all their pixels / ports. */
  controllerScreens?: number;
  /** #72 Fast Entry — pixel pitch range (mm), brightness range (nits), manufacturer, transparent Y/N. */
  pitchMinMm?: number;
  pitchMaxMm?: number;
  brightnessMin?: number;
  brightnessMax?: number;
  manufacturerId?: number;
  transparent?: boolean;
}

export const configureForQuote = async (
  quoteId: bigint,
  input: ConfigureInput,
): Promise<ConfigureResult> => {
  const quote = await getQuote(quoteId);
  // AA2 — per-customer allowed aspect ratios (CSV on the client); empty → no ratio restriction.
  // `ignoreClientRatios` waives it for this one search (the per-job override).
  const allowedRatios = input.ignoreClientRatios
    ? []
    : (quote.client?.allowedRatios ?? '')
        .split(',')
        .map((r) => r.trim())
        .filter((r) => r.length > 0);
  const [controllers, products, ratios, toleranceBands, outdoorThreshold, leadTimeBuffer] = await Promise.all([
    // Auto-select the controller by pixel count (the workbook behaviour): loaded once per search.
    prisma.controller.findMany({ where: { deprecated: false } }),
    prisma.ledProduct.findMany({
      // P1-11.4: deprecated LED products are retained for old quotes but excluded from NEW configs.
      where: { deprecated: false, minCabinetWMm: { not: null }, minCabinetHMm: { not: null }, pixelPitchH: { not: null } },
      include: { manufacturer: true },
    }),
    prisma.screenRatio.findMany(),
    loadToleranceBands(),
    loadOutdoorBrightnessNits(),
    loadLeadTimeBuffer(),
  ]);
  // New-flow requirements that are properties of the PRODUCT: service type and module type.
  const wantService = input.serviceType ?? 'either';
  const wantModule = input.moduleType ?? 'any';
  const eligible = products.filter(
    (p) =>
      matchesServiceType(p.serviceAccess, wantService) &&
      matchesModuleType(p, wantModule) &&
      // #72 Fast Entry narrowing (each absent → no effect).
      withinRange(p.pixelPitchH != null ? Number(p.pixelPitchH) : null, input.pitchMinMm, input.pitchMaxMm) &&
      withinRange(p.brightnessNits, input.brightnessMin, input.brightnessMax) &&
      (input.manufacturerId == null || p.manufacturerId === BigInt(input.manufacturerId)) &&
      (input.transparent == null || p.isTransparent === input.transparent),
  );
  const requirementReasons: string[] = [];
  if (eligible.length < products.length) {
    const what = [
      serviceWantOf(wantService) !== 'either' ? `${wantService} service` : null,
      wantModule !== 'any' ? `${wantModule.toUpperCase()} modules` : null,
      input.pitchMinMm != null || input.pitchMaxMm != null ? 'in the pixel pitch range' : null,
      input.brightnessMin != null || input.brightnessMax != null ? 'in the brightness range' : null,
      input.manufacturerId != null ? 'from the chosen manufacturer' : null,
      input.transparent != null ? (input.transparent ? 'transparent' : 'non-transparent') : null,
    ].filter(Boolean).join(', ');
    requirementReasons.push(`${products.length - eligible.length} product(s) excluded — not ${what}.`);
  }
  const cfgProducts: ConfigProduct[] = eligible.map((p) => ({
    id: p.id.toString(),
    model: p.model,
    vendor: p.vendor,
    // Cabinet sizes are DECIMAL (a real cabinet can be 337.5mm); the pure config engine takes
    // plain numbers, so convert here rather than letting a Decimal object into the geometry maths.
    minCabinetWMm: p.minCabinetWMm != null ? Number(p.minCabinetWMm) : 0,
    minCabinetHMm: p.minCabinetHMm != null ? Number(p.minCabinetHMm) : 0,
    pixelPitchHmm: Number(p.pixelPitchH ?? 0),
    pixelPitchVmm: Number(p.pixelPitchV ?? p.pixelPitchH ?? 0),
    category: p.serviceCategory,
    serviceAccess: p.serviceAccess,
    brightnessNits: p.brightnessNits,
    // W0: indoor/outdoor suitability (null → the engine falls back to the brightness heuristic).
    environment: p.environment === 'indoor' || p.environment === 'outdoor' ? p.environment : null,
    costPerSqmUsd: p.costPerSqmUsd ? Number(p.costPerSqmUsd) : null,
    kgPerSqm: p.kgPerSqm ? Number(p.kgPerSqm) : null,
    isTransparent: p.isTransparent,
    cabinetType: p.cabinetType,
    supportsCurved: p.supportsCurved,
    mechanicalOptions: p.mechanicalOptions,
    // U2: manufacturer priority/name/lead-time from the joined relation (high default when unlinked).
    manufacturerPriority: p.manufacturer?.priority ?? null,
    manufacturerName: p.manufacturer?.name ?? null,
    leadTimeDays: p.manufacturer?.leadTimeDays ?? null,
    // Per-model recommendation priority (admin-set) — secondary ranking key within a manufacturer.
    modelPriority: p.priority ?? null,
  }));
  const ratioRows = ratios.map((r) => ({
    minValue: Number(r.minValue),
    maxValue: Number(r.maxValue),
    ratioLabel: r.ratioLabel,
  }));

  const treeConstraints = input.intake
    ? evaluateSelectionTree(
        deriveAutoAnswers(
          {
            widthMm: input.desiredWidthMm,
            heightMm: input.desiredHeightMm,
            outdoorLocation: input.intake.outdoorLocation,
          },
          input.intake,
        ),
        { fixDefects: true },
      )
    : undefined;

  const resolvedEnv =
    input.environment ??
    (input.intake?.environment ? (input.intake.environment.toLowerCase() as 'indoor' | 'outdoor') : undefined);

  const ranked = configureScreen(cfgProducts, {
    desiredWidthMm: input.desiredWidthMm,
    desiredHeightMm: input.desiredHeightMm,
    allowRotation: input.allowRotation ?? true,
    ratios: ratioRows,
    // W0: thread the environment + viewing-distance filters + the outdoor-brightness threshold.
    environment: resolvedEnv,
    viewingDistanceM: input.viewingDistanceM,
    outdoorBrightnessNits: outdoorThreshold,
    // AA2: restrict offered configs to the client's allowed ratios (empty → no restriction).
    allowedRatios,
    treeConstraints,
  });

  // The pure selector takes a minimal spec; map the catalogue rows once rather than per option.
  const controllerSpecs = controllers
    .filter((c) => c.maxPixels != null)
    .map((c) => ({
      id: c.id.toString(),
      name: c.name,
      maxPixels: Number(c.maxPixels),
      cost: Number(c.price),
      maxPorts: c.maxPorts,
      type: c.type,
    }));

  // New-flow requirements that are properties of the BUILD: cut cabinets and the required ratio.
  let built = ranked.options;
  // Feedback #26 / #50 — "whole cabinets only": every build here is already whole cabinets (the fit,
  // slightly-smaller and slightly-larger sizes), so none is removed; only the "cut a cabinet to hit the
  // exact size" suggestion is switched off. (Filtering on that flag removed exactly the smaller / larger
  // whole-cabinet builds #50 asked to keep.)
  if (input.allowCutCabinets === false) {
    built = built.map((o) => (o.cutCabinetSuggested ? { ...o, cutCabinetSuggested: false } : o));
  }
  if (input.requiredRatio && input.requiredRatio > 0) {
    const before = built.length;
    built = built.filter((o) => ratioWithin(o.widthMm, o.heightMm, input.requiredRatio!));
    if (built.length < before) requirementReasons.push(`${before - built.length} option(s) excluded — outside ±3% of the required aspect ratio.`);
  }

  // U2: annotate with tolerance band; drop options beyond the largest band (noting how many).
  const within: ConfigOptionWithBand[] = [];
  let excluded = 0;
  for (const o of built) {
    const band = bandFor(Number(o.sizeDeltaPct), toleranceBands);
    if (band === null) {
      excluded += 1;
      continue;
    }
    // Z3 — the quoted lead time = manufacturer lead time + the admin-set buffer (null stays null).
    const buffered = applyLeadTimeBuffer(o, leadTimeBuffer);
    // Controller auto-selection, as the workbook does it (`(LED 1)` B270 / H248): count the ports the
    // build needs (WALL products: one per metre of width), then take the smallest "Standard" unit
    // (MCTRL300 → MCTRL700) with enough pixels AND ports; other types only when no Standard fits.
    // Pure + deterministic (packages/calc), so the same option always yields the same pick.
    const pixels = buffered.resolutionWpx * buffered.resolutionHpx;
    const sharedBy = Math.max(1, input.controllerScreens ?? 1); // #30 — one controller for N screens
    const pick = selectController(pixels * sharedBy, controllerSpecs, {
      portsNeeded: controllerPortsNeeded({ model: buffered.model, widthMm: buffered.widthMm, pixels }) * sharedBy,
      preferType: 'Standard',
    });
    within.push({
      ...buffered,
      suggestedControllerId: pick.controller ? String(pick.controller.id) : null,
      controllerCount: pick.multiControllerCount,
      controllerNote: pick.reason,
      toleranceBand: band,
      withinTolerance: true,
      confidence: configConfidence(buffered),
    });
  }
  const reasons = [...ranked.reasons, ...requirementReasons];
  if (excluded > 0) {
    const max = toleranceBands[toleranceBands.length - 1]!;
    reasons.push(`${excluded} option(s) excluded for exceeding the largest size-tolerance band (±${max}%).`);
  }
  return {
    options: within,
    reasons,
    toleranceBands,
    treeConstraints: ranked.treeConstraints,
    caveats: ranked.caveats,
    primaryRecommendationText: ranked.primaryRecommendationText,
  };
};

/**
 * Good / Better / Best — three priced, tiered options for an opening (T2; Workshop "Capability 6",
 * FR-057 "recommend alternative products", FR-067 "compare alternative configurations").
 *
 * Deterministic & idempotent — no persistence. Pipeline:
 *  1. run the (deterministic) config engine over the live LED catalogue → ranked valid configs;
 *  2. {@link selectTiers} (pure) picks value (cheapest supply) / recommended (best fit) /
 *     premium (finest pitch) over distinct products where possible, each with a static rationale;
 *  3. price each pick at the **supply level** with the live PricingConfig + FX.
 *
 * SCOPE NOTE: the priced figure is the LED **supply** line only (area × cost/sqm × FX × LED markup),
 * matching the workbook's headline material figure for a screen. Components / frame / GOB / install
 * are intentionally NOT included here — they are per-screen selections made when the screen is added,
 * not part of a like-for-like product comparison. The figure lets the estimator compare the three
 * products' build cost/price; the full price is computed when the screen is added via addLedScreen.
 */
export interface TierOption {
  tier: 'value' | 'recommended' | 'premium';
  label: string;
  rationale: string;
  productId: string;
  model: string;
  vendor?: string | null;
  rotated: boolean;
  widthMm: number;
  heightMm: number;
  cabinetsWide: number;
  cabinetsHigh: number;
  cabinetCount: number;
  resolutionWpx: number;
  resolutionHpx: number;
  ratioLabel: string | null;
  fillPercent: string;
  cutCabinetSuggested: boolean;
  /** W0: horizontal pixel pitch (mm) of the picked product. */
  pixelPitchMm: number;
  /** W0: fine-pitch (<2.5mm) → a GOB coating is recommended. Advisory only. */
  gobRecommended: boolean;
  /** U8: deterministic 0–100 confidence score for this configuration. */
  confidence: number;
  // T3: over/under sizing + aspect-ratio guardrail (guidance, carried through from the config engine).
  sizeMode: 'under' | 'exact' | 'over';
  deltaWidthMm: number;
  deltaHeightMm: number;
  sizeDeltaPct: string;
  ratioPreferred: boolean;
  ratioGuidance: string | null;
  // U2: manufacturer ordering + lead time + size-tolerance band (carried through from configureForQuote).
  manufacturerName: string | null;
  leadTimeDays: number | null;
  /** Per-model recommendation priority (admin-set) — carried through for display/transparency. */
  modelPriority: number;
  toleranceBand: number;
  /** Supply cost (AUD) — masked (null) for non-admin callers (BR-081). */
  supplyCostAud: string | null;
  /** Supply sell price (AUD) — always visible. */
  supplySellAud: string;
  /** Margin on the supply figure (0..1) — admin-only (cost-derived). */
  margin: string | null;
}

/**
 * AA6a — the client's/quote's commercial recommendation hints, returned alongside G/B/B tiers so the
 * web can (a) show a "Client typically selects…" caption on the recommended tier and (b) emphasise the
 * tier matching the quote's price sensitivity. Advisory/labelling only — it does NOT reorder or reprice.
 * `emphasisTier` maps price sensitivity → the tier to highlight (budget→value, premium→premium,
 * balanced→recommended; null when unset).
 */
export interface CommercialHints {
  typicalSelectionNote: string | null;
  priceSensitivity: 'budget' | 'balanced' | 'premium' | null;
  emphasisTier: 'value' | 'recommended' | 'premium' | null;
}

const SENSITIVITY_TO_TIER: Record<string, CommercialHints['emphasisTier']> = {
  budget: 'value',
  balanced: 'recommended',
  premium: 'premium',
};

/** Build the commercial recommendation hints from a loaded quote (client note + quote sensitivity). */
export const commercialHintsOf = (quote: Awaited<ReturnType<typeof getQuote>>): CommercialHints => {
  const sensitivity = (quote.priceSensitivity as CommercialHints['priceSensitivity']) ?? null;
  return {
    typicalSelectionNote: quote.client?.typicalSelectionNote ?? null,
    priceSensitivity: sensitivity,
    emphasisTier: sensitivity ? (SENSITIVITY_TO_TIER[sensitivity] ?? null) : null,
  };
};

export const optionsForQuote = async (
  quoteId: bigint,
  input: ConfigureInput,
  showCost: boolean,
): Promise<{
  options: TierOption[];
  reasons: string[];
  distinctProducts: number;
  commercialHints: CommercialHints;
  treeConstraints?: unknown;
  caveats?: string[];
  primaryRecommendationText?: string;
}> => {
  const quote = await getQuote(quoteId);
  const commercialHints = commercialHintsOf(quote);
  const ranked = await configureForQuote(quoteId, input);
  if (ranked.options.length === 0) {
    return { options: [], reasons: ranked.reasons, distinctProducts: 0, commercialHints };
  }

  // Lookups for the pure tier selector (keyed by productId — the config engine stringifies ids).
  const productIds = new Set(ranked.options.map((o) => String(o.productId)));
  const products = await prisma.ledProduct.findMany({
    where: { id: { in: [...productIds].map((id) => BigInt(id)) } },
  });
  const productById = new Map(products.map((p) => [p.id.toString(), p]));
  const costPerSqm = new Map<string, number>();
  const pixelPitchMm = new Map<string, number>();
  const brightnessNits = new Map<string, number>();
  for (const p of products) {
    const id = p.id.toString();
    if (p.costPerSqmUsd != null) costPerSqm.set(id, Number(p.costPerSqmUsd));
    if (p.pixelPitchH != null) pixelPitchMm.set(id, Number(p.pixelPitchH));
    if (p.brightnessNits != null) brightnessNits.set(id, p.brightnessNits);
  }

  const selection = selectTiers(ranked.options, { costPerSqm, pixelPitchMm, brightnessNits });

  // Price each pick at the supply level with the live config (single FX hard-stop check).
  const { config, dbRateCodes } = await loadPricingContext();
  const priceSupply = (o: ConfigOption): { cost: number; sell: number } => {
    const product = productById.get(String(o.productId));
    if (!product?.costPerSqmUsd || !product.pixelPitchH || !product.pixelPitchV) return { cost: 0, sell: 0 };
    if (!dbRateCodes.has('USD')) {
      throw new AppError('bad_request', 'No exchange rate configured for USD — set the USD rate before pricing options');
    }
    const spec = ledSpec({
      desiredWidthMm: input.desiredWidthMm,
      desiredHeightMm: input.desiredHeightMm,
      cabinetWidthMm: product.minCabinetWMm != null ? Number(product.minCabinetWMm) : 0,
      cabinetHeightMm: product.minCabinetHMm != null ? Number(product.minCabinetHMm) : 0,
      rotate: o.rotated,
      pixelPitchHmm: Number(product.pixelPitchH),
      pixelPitchVmm: Number(product.pixelPitchV),
      kgPerSqm: Number(product.kgPerSqm ?? 0),
    });
    const supply = ledSupply({ areaSqm: spec.areaSqm, costPerSqmUsd: Number(product.costPerSqmUsd) }, config);
    return { cost: supply.costAud.toNumber(), sell: supply.sellAud.toNumber() };
  };

  const options: TierOption[] = selection.picks.map((pick) => {
    const o = pick.option as ConfigOptionWithBand;
    const { cost, sell } = priceSupply(o);
    const margin = sell > 0 ? (sell - cost) / sell : 0;
    return {
      tier: pick.tier,
      label: pick.label,
      rationale: pick.rationale,
      productId: String(o.productId),
      model: o.model,
      vendor: o.vendor,
      rotated: o.rotated,
      widthMm: o.widthMm,
      heightMm: o.heightMm,
      cabinetsWide: o.cabinetsWide,
      cabinetsHigh: o.cabinetsHigh,
      cabinetCount: o.cabinetCount,
      resolutionWpx: o.resolutionWpx,
      resolutionHpx: o.resolutionHpx,
      ratioLabel: o.ratioLabel,
      fillPercent: o.fillPercent.toString(),
      cutCabinetSuggested: o.cutCabinetSuggested,
      pixelPitchMm: o.pixelPitchMm,
      gobRecommended: o.gobRecommended,
      confidence: o.confidence,
      sizeMode: o.sizeMode,
      deltaWidthMm: o.deltaWidthMm,
      deltaHeightMm: o.deltaHeightMm,
      sizeDeltaPct: o.sizeDeltaPct.toString(),
      ratioPreferred: o.ratioPreferred,
      ratioGuidance: o.ratioGuidance,
      manufacturerName: o.manufacturerName,
      leadTimeDays: o.leadTimeDays,
      modelPriority: o.modelPriority,
      toleranceBand: o.toleranceBand,
      supplyCostAud: showCost ? round(cost).toString() : null,
      supplySellAud: round(sell).toString(),
      margin: showCost ? round(margin, 4).toString() : null,
    };
  });

  return {
    options,
    reasons: ranked.reasons,
    distinctProducts: selection.distinctProducts,
    commercialHints,
    treeConstraints: ranked.treeConstraints,
    caveats: ranked.caveats,
    primaryRecommendationText: ranked.primaryRecommendationText,
  };
};

/**
 * LCD Good / Better / Best (Block AA3b — workshop rule #15 / gap 64: "we recommend the Philips, but
 * here's a cheaper option"). The LCD analogue of {@link optionsForQuote}: LCD is fixed-size hardware
 * (no config engine), so this loads active display/screen catalogue rows, maps them to candidates,
 * and runs the pure {@link selectLcdTiers} — no DB writes, deterministic. Cost + margin are masked
 * (null) for non-admin callers (BR-081), mirroring {@link optionsForQuote}'s `showCost` gating.
 */
export interface LcdTierOption {
  tier: 'value' | 'recommended' | 'premium';
  label: string;
  rationale: string;
  displayId: string;
  model: string;
  brand: string | null;
  sizeIn: number | null;
  /** Sell price (AUD) — always visible. */
  sellAud: string;
  /** Supply cost (AUD) — masked (null) for non-admin callers (BR-081). */
  costAud: string | null;
  /** Margin on the sell figure (0..1) — admin-only (cost-derived). */
  margin: string | null;
}

export const lcdOptionsForQuote = async (
  quoteId: bigint,
  input: {
    targetSizeIn?: number | null;
    /** Legacy: a display_catalog category substring; when set it replaces the type/sun rules. */
    category?: string | null;
    displayType?: LcdDisplayType | null;
    /** The screen's sun exposure (None / Indirect / Direct) — picks indoor vs high-bright vs outdoor. */
    sunExposure?: string | null;
    /** The screen's brand preference (Samsung / Philips / Hisense / LG / Other). */
    preferredBrand?: string | null;
    /** #72 Fast Entry — brightness range (nits). */
    brightnessMin?: number | null;
    brightnessMax?: number | null;
  },
  showCost: boolean,
): Promise<{ options: LcdTierOption[]; reasons: string[]; distinctProducts: number; commercialHints: CommercialHints }> => {
  // AA6a — surface the client's typical-selection note + the quote's price sensitivity for tier labelling.
  const quote = await getQuote(quoteId);
  const commercialHints = commercialHintsOf(quote);
  const rows = await prisma.displayCatalog.findMany({
    where: { deprecated: false },
    orderBy: { id: 'asc' },
  });
  const wanted = input.category?.toLowerCase().trim();
  const reasons: string[] = [];
  const eligible: LcdCandidate[] = rows
    .filter((r) =>
      wanted
        ? (r.category ?? '').toLowerCase().includes(wanted)
        : lcdTierEligible(r.category, r.model, { displayType: input.displayType, sunExposure: input.sunExposure }),
    )
    .map((r) => ({
      id: r.id.toString(),
      model: r.model,
      // display_catalog.brand / size_inch are often empty — fall back to the model name.
      brand: lcdBrandOf(r.brand, r.model),
      sizeIn: lcdSizeOf(r.sizeInch != null ? Number(r.sizeInch) : null, r.model),
      costAud: Number(r.totalCost ?? r.usd ?? 0),
      sellAud: Number(r.sell ?? 0),
      category: r.category ?? null,
    }))
    // A tier must be a real screen with a size and a sell price (drops mounts, licences, lenses…).
    .filter((c) => c.sellAud > 0 && c.sizeIn != null)
    // #72 — brightness range. The catalogue has no brightness column: use the nits figure in the model /
    // description when there is one; 1,500+ nits also means a high-bright display.
    .filter((c) => {
      const row = rows.find((r) => r.id.toString() === c.id);
      const m = /(\d{3,4})\s*(?:cd\/m|nit)/i.exec(`${row?.model ?? ''} ${row?.description ?? ''}`);
      const nits = m ? Number(m[1]) : null;
      if (nits != null) return withinRange(nits, input.brightnessMin, input.brightnessMax);
      if ((input.brightnessMin ?? 0) >= 1500) return (c.category ?? '').toLowerCase().includes('high bright');
      return true;
    });

  // Brand preference: only that brand ("Other" = anything but the big four); fall back to all brands.
  const BIG_FOUR = ['samsung', 'philips', 'hisense', 'lg'];
  const pref = input.preferredBrand?.trim().toLowerCase();
  let candidates = eligible;
  if (pref) {
    const byBrand = eligible.filter((c) => {
      const b = (c.brand ?? '').toLowerCase();
      return pref === 'other' ? !BIG_FOUR.includes(b) : b === pref;
    });
    if (byBrand.length > 0) candidates = byBrand;
    else if (eligible.length > 0) reasons.push(`No ${input.preferredBrand} displays match — showing all brands.`);
  }

  if (candidates.length === 0) {
    reasons.push(
      wanted
        ? `No active displays in category matching "${input.category}" with a sell price.`
        : 'No active displays of this type / sun exposure with a size and a sell price in the catalogue.',
    );
    return { options: [], reasons, distinctProducts: 0, commercialHints };
  }
  if (input.targetSizeIn == null) reasons.push('Enter a target size to compare screens of the same size.');

  const selection = selectLcdTiers(candidates, {
    targetSizeIn: input.targetSizeIn ?? null,
    preferredBrand: input.preferredBrand && input.preferredBrand.toLowerCase() !== 'other' ? input.preferredBrand : null,
  });
  const options: LcdTierOption[] = selection.picks.map((pick) => {
    const c = pick.candidate;
    const margin = c.sellAud > 0 ? (c.sellAud - c.costAud) / c.sellAud : 0;
    return {
      tier: pick.tier,
      label: pick.label,
      rationale: pick.rationale,
      displayId: c.id,
      model: c.model,
      brand: c.brand,
      sizeIn: c.sizeIn,
      sellAud: round(c.sellAud).toString(),
      costAud: showCost ? round(c.costAud).toString() : null,
      margin: showCost ? round(margin, 4).toString() : null,
    };
  });

  const has = (t: LcdTierOption['tier']) => options.some((o) => o.tier === t);
  if (options.length === 1) reasons.push('No cheaper or dearer alternative to the recommended display at this size.');
  else if (!has('value')) reasons.push('Nothing cheaper than the recommended display at this size.');
  else if (!has('premium')) reasons.push('Nothing dearer than the recommended display at this size.');
  return { options, reasons, distinctProducts: selection.distinctProducts, commercialHints };
};

/**
 * Hourly labour uplift for a quote's site. A postcode-specific row in `regional_uplifts` (active, and
 * matching the quote's `sitePostcode`) REPLACES the location's `hourly_uplift`; otherwise the location's
 * value is used (0 with no location). With the table empty this is a strict no-op.
 */
export const resolveHourlyUplift = async (quote: {
  sitePostcode?: string | null;
  location?: { hourlyUplift: unknown } | null;
}): Promise<{ rate: number; regionLabel: string | null }> => {
  const postcode = quote.sitePostcode?.trim();
  if (postcode) {
    const row = await prisma.regionalUplift.findFirst({ where: { postcode, deprecated: false } });
    if (row) {
      const where = [row.locality, row.state].filter(Boolean).join(' ');
      return { rate: Number(row.hourlyUplift), regionLabel: where ? `${where} ${postcode}` : postcode };
    }
  }
  return { rate: quote.location ? Number(quote.location.hourlyUplift) : 0, regionLabel: null };
};

/**
 * AA6b — resolve the best-matching freight override for a LED screen (workshop rule #18). Loads the
 * ACTIVE (non-deprecated) `freight_overrides` once and picks the most-specific match:
 *   • `locationId` null OR == the quote's location, AND `manufacturerId` null OR == the product's mfr;
 *   • specificity = (locationId set ? 1 : 0) + (manufacturerId set ? 1 : 0) — both-set beats one-set
 *     beats none; ties broken by lowest id for determinism.
 * Returns `null` when nothing matches — with the table empty (the default), this is a strict no-op and
 * the weight-based freight path is used unchanged.
 */
const resolveFreightOverride = async (
  quoteLocationId: bigint | null,
  productManufacturerId: bigint | null,
): Promise<{ ratePerScreenAud: number; note: string | null; locationId: bigint | null } | null> => {
  const rows = await prisma.freightOverride.findMany({ where: { deprecated: false } });
  if (rows.length === 0) return null; // fast path: no overrides configured → strict no-op
  const matches = rows.filter(
    (r) =>
      (r.locationId === null || (quoteLocationId !== null && r.locationId === quoteLocationId)) &&
      (r.manufacturerId === null || (productManufacturerId !== null && r.manufacturerId === productManufacturerId)),
  );
  if (matches.length === 0) return null;
  const specificity = (r: (typeof matches)[number]): number =>
    (r.locationId !== null ? 1 : 0) + (r.manufacturerId !== null ? 1 : 0);
  matches.sort((a, b) => {
    const s = specificity(b) - specificity(a);
    if (s !== 0) return s;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; // lowest id wins on a tie (deterministic)
  });
  const best = matches[0]!;
  return { ratePerScreenAud: Number(best.ratePerScreenAud), note: best.note, locationId: best.locationId };
};

/**
 * A $0 placeholder row, so a screen's cost breakdown lists every row the workbook's `(LED 1)` costing
 * block has (packaging, GOB, back cover, access equipment…) even when it doesn't apply. Zero lines
 * add nothing to any section, so totals and the quoted price are unaffected.
 */
const zeroLine = (label: string, bucket: PricedLine['bucket']): PricedLine => fixedLine(label, bucket, 0, 0);

interface LedScreenPricing {
  spec: ReturnType<typeof ledSpec> | null;
  lines: PricedLine[];
  compRows: Array<{
    componentType: string;
    controllerId?: bigint;
    ledPeripheralId?: bigint;
    mediaplayerId?: bigint;
    peripheralId?: bigint;
    qty: number;
    unitCostSnapshot: string;
    unitSellSnapshot: string;
  }>;
  labourHours: number;
  freightKg: number | null;
  totals: ReturnType<typeof composeScreenTotals>;
  /** Per-unit screen sell (the quote rollup multiplies by screen qty). */
  unitSell: ReturnType<typeof round>;
  product: Awaited<ReturnType<typeof prisma.ledProduct.findUnique>>;
}

/**
 * Price an LED screen from its inputs (U0). Pure of persistence — returns the priced lines, spec,
 * component rows, labour/freight + totals. Shared by {@link addLedScreen} (initial add) and
 * {@link updateLedScreen} (secondary-options edit) so the two can never price differently.
 */
const computeLedScreenPricing = async (
  quote: Awaited<ReturnType<typeof getQuote>>,
  input: LedScreenInput,
): Promise<LedScreenPricing> => {
  const { config, dbRateCodes } = await loadPricingContext();

  // Fix B — per-client LED margin (RefData!F13): twelve named clients use 30% instead of 33%.
  // `clients.defaultMargin` carries the override; null → use the global config rate.
  const clientDefaultMargin = quote.client?.defaultMargin ? Number(quote.client.defaultMargin) : null;
  const ledMargin = clientDefaultMargin ?? config.markups.ledMargin;

  // Fix A — no-GOB spares pct: workbook row 252: IF(GOB="NO GOB", 15%, 10%).
  // Read admin-settable `no_gob_spares_pct` (default 0.15); GOB-present uses `config.addOns.sparesPct` (10%).
  const noGobSparesPct = await settingNum('no_gob_spares_pct', 0.15);

  const product = input.ledProductId
    ? await prisma.ledProduct.findUnique({ where: { id: BigInt(input.ledProductId) } })
    : null;
  // GOB already in the product's base price (catalogue flag `gob_included`): the screen IS GOB-protected,
  // so it takes the GOB spares rate, and no separate GOB or protective-coating cost is ever added on top.
  const gobIncluded = product?.gobIncluded === true;

  const lines: PricedLine[] = [];
  let spec: ReturnType<typeof ledSpec> | null = null;

  if (
    product &&
    input.desiredWidthMm &&
    input.desiredHeightMm &&
    product.minCabinetWMm &&
    product.minCabinetHMm &&
    product.pixelPitchH &&
    product.pixelPitchV
  ) {
    spec = ledSpec({
      desiredWidthMm: input.desiredWidthMm,
      desiredHeightMm: input.desiredHeightMm,
      cabinetWidthMm: Number(product.minCabinetWMm),
      cabinetHeightMm: Number(product.minCabinetHMm),
      rotate: input.rotateCabinets,
      pixelPitchHmm: Number(product.pixelPitchH),
      pixelPitchVmm: Number(product.pixelPitchV),
      kgPerSqm: Number(product.kgPerSqm ?? 0),
      powerAvgWPerSqm: product.powerAvgW ? Number(product.powerAvgW) : undefined,
      powerMaxWPerSqm: product.powerMaxW ? Number(product.powerMaxW) : undefined,
    });
    if (product.costPerSqmUsd) {
      // FX hard-stop (P1-07.5): the LED supply cost is quoted in USD and converted to AUD. The USD
      // rate must come from the live exchange_rates table — never silently fall back to a stale
      // workbook number. If the DB has no USD rate, stop and name the currency.
      if (!dbRateCodes.has('USD')) {
        throw new AppError('bad_request', 'No exchange rate configured for USD — set the USD rate before pricing this screen');
      }
      const supply = ledSupply({ areaSqm: spec.areaSqm, costPerSqmUsd: Number(product.costPerSqmUsd) }, config);
      lines.push({
        label: `LED supply — ${product.model}`,
        bucket: 'screen_mediaplayer',
        qty: 1,
        costAud: supply.costAud,
        sellAud: supply.sellAud,
      });

      // Fix A — GOB cost computed BEFORE spares so it can be included in the spares base.
      // Workbook row 258: GOB rate × (1 + sparesPct) — equivalent to spares on supply+GOB.
      // GOB line (metalwork markup) is pushed after spares to keep the order: supply → spares → GOB.
      let gobCostAud = round(0);
      const gobRow = input.gobId ? await prisma.gobOption.findUnique({ where: { id: BigInt(input.gobId) } }) : null;
      if (gobRow && !gobIncluded && Number(gobRow.price) > 0) {
        gobCostAud = round(Number(gobRow.price) * spec.areaSqm.toNumber());
      }

      // Fix A — spares rate: 15% when no GOB, 10% (config.addOns.sparesPct) when GOB present.
      // Base includes gobCostAud so the workbook's row-258 grossing is preserved without changing the GOB line.
      // "GOB present" = the product includes GOB, or a GOB option OTHER than "No GOB" is chosen (gob.ts).
      const gobPresent = gobIncluded || gobOptionProtects(gobRow);
      const sparesRate = gobPresent ? config.addOns.sparesPct : noGobSparesPct;
      const spares = sparesCost(supply.costAud.plus(gobCostAud), config, sparesRate);
      lines.push({
        label: 'Spares',
        bucket: 'screen_mediaplayer',
        qty: 1,
        costAud: spares.costAud,
        sellAud: spares.sellAud,
      });
      // Packaging + receiver cards (config-driven). Shown even at $0, like the sheet's rows 259 / 261.
      const packaging = packagingCost(supply.costAud, config);
      lines.push({ label: 'Packaging', bucket: 'screen_mediaplayer', qty: 1, costAud: packaging.costAud, sellAud: packaging.sellAud });
      const receivers = receiverCardCost(spec.cabinetCount, config);
      lines.push({ label: 'Receiver cards', bucket: 'screen_mediaplayer', qty: 1, costAud: receivers.costAud, sellAud: receivers.sellAud });
      // AA4 — high-resolution supply upgrade: a fractional uplift on the supply cost, from the
      // `high_res_uplift_pct` setting (0 by default). Only priced when the screen opted in AND the
      // rate is > 0; otherwise a "(not selected)" $0 row, so the sheet's full row list is visible.
      let hiresAdded = false;
      if (input.highResolution) {
        const upliftPct = await settingNum('high_res_uplift_pct', 0);
        if (upliftPct > 0) {
          const hires = highResUplift(supply.costAud, upliftPct, config);
          if (hires.costAud.greaterThan(0)) {
            lines.push({ label: 'High-resolution upgrade', bucket: 'screen_mediaplayer', qty: 1, costAud: hires.costAud, sellAud: hires.sellAud });
            hiresAdded = true;
          }
        }
      }
      if (!hiresAdded) lines.push(zeroLine('High-resolution upgrade (not selected)', 'screen_mediaplayer'));
    }
    // AA4 — protective / gold coating: priced by screen area (cost/sqm × area), sold at the LED
    // markup. Uses the same area the supply calc uses (spec.areaSqm). None / 0-cost → a "(none)" $0 row.
    let coatingAdded = false;
    if (gobIncluded) {
      lines.push(zeroLine('Coating — included (GOB in product price)', 'screen_mediaplayer'));
      coatingAdded = true;
    } else if (input.coatingId) {
      const coating = await prisma.coatingOption.findUnique({ where: { id: BigInt(input.coatingId) } });
      if (coating && Number(coating.costPerSqm) > 0) {
        const c = coatingCost(spec.areaSqm, Number(coating.costPerSqm), config);
        if (c.costAud.greaterThan(0)) {
          lines.push({ label: `Coating — ${coating.name}`, bucket: 'screen_mediaplayer', qty: 1, costAud: c.costAud, sellAud: c.sellAud });
          coatingAdded = true;
        }
      }
    }
    if (!coatingAdded) lines.push(zeroLine('Coating (none)', 'screen_mediaplayer'));
  }

  // Components from their catalogs, with per-category markup/margin.
  const compRows: Array<{
    componentType: string;
    controllerId?: bigint;
    ledPeripheralId?: bigint;
    mediaplayerId?: bigint;
    peripheralId?: bigint;
    qty: number;
    unitCostSnapshot: string;
    unitSellSnapshot: string;
  }> = [];

  for (const c of input.components ?? []) {
    let cost = 0;
    let sell = 0;
    let label: string = c.componentType;
    if (c.controllerId) {
      const row = await prisma.controller.findUnique({ where: { id: BigInt(c.controllerId) } });
      cost = Number(row?.price ?? 0);
      sell = applyMargin(cost, ledMargin).toNumber();
      label = `Controller — ${row?.name ?? ''}`;
    } else if (c.ledPeripheralId) {
      const row = await prisma.ledPeripheral.findUnique({ where: { id: BigInt(c.ledPeripheralId) } });
      cost = Number(row?.price ?? 0);
      sell = applyMargin(cost, ledMargin).toNumber();
      label = `LED peripheral — ${row?.name ?? ''}`;
    } else if (c.mediaplayerId) {
      const row = await prisma.mediaplayer.findUnique({ where: { id: BigInt(c.mediaplayerId) } });
      cost = Number(row?.cost ?? 0);
      // Fix B — per-client LED margin: use the resolved `ledMargin` (client override or global).
      sell = applyMargin(cost, ledMargin).toNumber();
      label = `Mediaplayer — ${row?.name ?? ''}`;
    } else if (c.peripheralId) {
      const row = await prisma.peripheral.findUnique({ where: { id: BigInt(c.peripheralId) } });
      cost = Number(row?.cost ?? 0);
      sell = applyMargin(cost, ledMargin).toNumber();
      label = `Peripheral — ${row?.name ?? ''}`;
    }
    // Shared controller: ONE sender drives every unit of this screen row. The quote rollup multiplies
    // a screen's per-unit sell by its qty, so to charge the controller ONCE we divide its per-unit
    // share by that qty — qty × (price / qty) lands back on a single controller. Only the controller
    // is shared; mediaplayers and peripherals stay per unit.
    const screenQty = input.qty ?? 1;
    const sharedController =
      !!input.sharedController && c.componentType === 'controller' && screenQty > 1;
    const shareDivisor = sharedController ? screenQty : 1;
    const lineLabel = sharedController ? `${label} (shared across ${screenQty} screens)` : label;
    lines.push({
      label: lineLabel,
      bucket: 'screen_mediaplayer',
      qty: c.qty,
      costAud: round((cost * c.qty) / shareDivisor),
      sellAud: round((sell * c.qty) / shareDivisor),
    });
    compRows.push({
      componentType: c.componentType,
      controllerId: c.controllerId ? BigInt(c.controllerId) : undefined,
      ledPeripheralId: c.ledPeripheralId ? BigInt(c.ledPeripheralId) : undefined,
      mediaplayerId: c.mediaplayerId ? BigInt(c.mediaplayerId) : undefined,
      peripheralId: c.peripheralId ? BigInt(c.peripheralId) : undefined,
      qty: c.qty,
      unitCostSnapshot: String(round(cost)),
      unitSellSnapshot: String(round(sell)),
    });
  }
  // The sheet always lists a controller and a mediaplayer row (rows 270 / 273); show "(none)" at $0.
  if (!compRows.some((c) => c.componentType === 'controller')) lines.push(zeroLine('Controller (none)', 'screen_mediaplayer'));
  if (!compRows.some((c) => c.componentType === 'mediaplayer')) lines.push(zeroLine('Mediaplayer (none)', 'screen_mediaplayer'));

  // Frame (metalwork markup). GOB is now computed before spares (Fix A) but its line is pushed here,
  // alongside the frame, to keep the frame_trim bucket together in the output. Every row of the
  // sheet's frame block (rows 290–292 + GOB) is listed — "(none)" / $0 when it doesn't apply.
  const frameRow = input.frameId ? await prisma.frame.findUnique({ where: { id: BigInt(input.frameId) } }) : null;
  if (frameRow) {
    // Workbook `(LED 1)` rows 290–291: the frame is always charged, its back cover only when
    // "Back Cover" = Yes (H291 = IF(C26="Yes",1,0)) — each on its own line, as in the sheet.
    lines.push(markupLine(`Frame — ${frameRow.name}`, 'frame_trim', Number(frameRow.price), config.markups.metalwork));
  } else {
    lines.push(zeroLine('Frame (none)', 'frame_trim'));
  }
  const backCoverCost = frameRow && input.backCover ? Number(frameRow.backcoverCost) : 0;
  lines.push(
    backCoverCost > 0
      ? markupLine('Back cover', 'frame_trim', backCoverCost, config.markups.metalwork)
      : zeroLine(input.backCover ? 'Back cover (none for this frame)' : 'Back cover (not selected)', 'frame_trim'),
  );
  // Trim (workbook row 292): width rate × width (m) + height rate × height (m), on the built size.
  // e.g. "Trim (Sides Only)" = $0/m × width + $60/m × height. Metalwork markup, like the frame.
  let trimAdded = false;
  if (input.trimId) {
    const trim = await prisma.trimOption.findUnique({ where: { id: BigInt(input.trimId) } });
    const widthM = (spec?.widthMm ?? input.desiredWidthMm ?? 0) / 1000;
    const heightM = (spec?.heightMm ?? input.desiredHeightMm ?? 0) / 1000;
    if (trim) {
      const trimCost = trimCostAud(Number(trim.widthMultiplier), Number(trim.heightMultiplier), widthM, heightM);
      if (trimCost > 0) {
        lines.push(markupLine(`Trim — ${trim.name}`, 'frame_trim', trimCost, config.markups.metalwork));
        trimAdded = true;
      }
    }
  }
  if (!trimAdded) lines.push(zeroLine('Trim (none)', 'frame_trim'));
  // GOB line (metalwork markup): cost was computed above in the supply block (Fix A). Push it here so
  // the frame_trim bucket stays contiguous. No GOB → a "(none)" $0 row (the sheet's row 266).
  let gobAdded = false;
  if (gobIncluded) {
    lines.push(zeroLine('GOB — included in product price', 'frame_trim'));
    gobAdded = true;
  } else if (input.gobId && spec) {
    const gob = await prisma.gobOption.findUnique({ where: { id: BigInt(input.gobId) } });
    if (gob) {
      const gobLineCost = Number(gob.price) * spec.areaSqm.toNumber();
      if (gobLineCost > 0) {
        lines.push(markupLine(`GOB — ${gob.name}`, 'frame_trim', gobLineCost, config.markups.metalwork));
        gobAdded = true;
      }
    }
  }
  if (!gobAdded) lines.push(zeroLine('GOB (none)', 'frame_trim'));

  // Install / labour + freight (services bucket).
  let labourHours = 0;
  let freightKg: number | null = null;
  if (spec) {
    const area = spec.areaSqm.toNumber();
    const [frame, hangingBar, access, engineering, freightOpt, installMethod] = await Promise.all([
      input.frameId ? prisma.frame.findUnique({ where: { id: BigInt(input.frameId) } }) : null,
      input.hangingBarId ? prisma.hangingBarOption.findUnique({ where: { id: BigInt(input.hangingBarId) } }) : null,
      input.accessEquipmentId ? prisma.accessEquipment.findUnique({ where: { id: BigInt(input.accessEquipmentId) } }) : null,
      input.engineeringId ? prisma.engineeringOption.findUnique({ where: { id: BigInt(input.engineeringId) } }) : null,
      input.freightOptionId ? prisma.freightOption.findUnique({ where: { id: BigInt(input.freightOptionId) } }) : null,
      input.installMethodId ? prisma.installMethod.findUnique({ where: { id: BigInt(input.installMethodId) } }) : null,
    ]);
    // Use standard cabinet dimensions (cols E & F) if available, falling back to minCabinetWMm/HMm.
    // If rotateCabinets is true, cabinet width and height swap units (as in Excel: C14 = IF(C13="Y", F5, E5)).
    const standardCabW = Number(product?.cabinetWMm ?? product?.minCabinetWMm ?? 0);
    const standardCabH = Number(product?.cabinetHMm ?? product?.minCabinetHMm ?? 0);
    const effCabW = input.rotateCabinets ? standardCabH : standardCabW;
    const effCabH = input.rotateCabinets ? standardCabW : standardCabH;
    const cabinetsW = effCabW > 0 ? Math.ceil(spec.widthMm / effCabW) : spec.cabinetsWide;
    const cabinetsH = effCabH > 0 ? Math.ceil(spec.heightMm / effCabH) : spec.cabinetsHigh;

    if (product?.kgPerSqm) {
      const vol = Number(product.volumetricModifier ?? 1);
      const actualKg = area * Number(product.kgPerSqm);
      const shipDepthCm = Number(product.shipDepthMm ?? 0); // the workbook's "Ship Depth" column (cm/cabinet)
      freightKg =
        shipDepthCm > 0 && effCabW > 0 && effCabH > 0
          ? // Workbook packed-box volumetric weight vs actual × modifier, whichever is greater.
            shippingBoxKg({
              cabinetWMm: effCabW,
              cabinetHMm: effCabH,
              cabinetsWide: cabinetsW,
              cabinetsHigh: cabinetsH,
              screenHeightMm: spec.heightMm,
              shipDepthCm,
              actualKg,
              volumetricModifier: vol,
            })
          : round(freightWeightKg(actualKg, vol)).toNumber(); // no ship depth → MAX(volumetric, actual)
    }
    // Freight hard-stop (P1-16.9): if a freight option was explicitly selected it MUST carry a rate —
    // a missing/zero rate is a misconfiguration, not a free shipment. Name the option and stop rather
    // than silently pricing freight at 0.
    if (freightOpt && !(Number(freightOpt.rate) > 0)) {
      throw new AppError('bad_request', `Freight option "${freightOpt.name}" has no rate configured`);
    }
    const intlFreightAud = freightOpt && freightKg ? freightKg * Number(freightOpt.rate) : 0;
    // Local Delivery Freight: MAX(freightMultiplier * intlFreight, freightMin)
    const localMultiplier = quote.location ? Number(quote.location.freightMultiplier ?? 0.1) : 0;
    const localMin = quote.location ? Number(quote.location.freightMin ?? 0) : 0;
    const localFreightAud = intlFreightAud > 0 && quote.location ? Math.max(intlFreightAud * localMultiplier, localMin) : 0;
    const freightCostAud = intlFreightAud + localFreightAud;

    // AA6b — region/product freight override: if a row matches (quote location, product manufacturer)
    // the freight component becomes a FLAT per-screen rate, replacing the weight-based figure. With no
    // override rows (the default) this is `null` → the existing freight path is used, byte-for-byte.
    const freightOverride = await resolveFreightOverride(quote.location?.id ?? null, product?.manufacturerId ?? null);

    const baseHours = installMethod?.defaultHours ? Number(installMethod.defaultHours) : 4;
    const isIT = product?.model?.startsWith('IT') || false;

    // A user-set figure REPLACES the estimate outright (it is the installer's own number, not an
    // adjustment to ours). Null/absent → derive it as before.
    const hours = installHoursBreakdown({
      areaSqm: area,
      cabinetsW,
      cabinetsH,
      cabinetWMm: effCabW,
      cabinetHMm: effCabH,
      isITProduct: isIT,
      baseHours,
      frameInstallHours: frame ? Number(frame.installHours) : 0,
      hanging: hangingBar ? Number(hangingBar.widthMultiplier) > 0 : false,
    });
    labourHours = input.labourHoursOverride ?? hours.total;

    const hasMediaplayer = compRows.some((c) => c.componentType === 'mediaplayer');
    // Standard overhead: default 595 ($240 PM = 2 h × $120, $80 design/prep, $80 screen config, $30 consumables,
    // $60 rubbish, $75 warehouse, $30 controller courier) + $45 if mediaplayer configured.
    // Admin-overridable via the `standard_overhead` setting.
    const baseOverhead = config.freight.standardOverheadAud ?? 595;
    const overheadCostAud = baseOverhead + (hasMediaplayer ? MEDIAPLAYER_CONFIG_COST_AUD : 0);

    // The install method's own hourly rate wins (as on LCD), else the standard install rate.
    const labourRate =
      installMethod?.hourlyRateCost != null ? Number(installMethod.hourlyRateCost) : (config.freight.installLabour ?? 95);
    const { rate: hourlyUplift, regionLabel } = await resolveHourlyUplift(quote);
    const install = ledInstall(
      {
        labourHours,
        labourRate,
        locationHourlyUplift: hourlyUplift,
        overheadCostAud,
        accessEquipmentDayRate: access ? Number(access.dayRate) : 0,
        // The override (flat per-screen) replaces the weight-based freight inside the marked-up total.
        freightCostAud,
        freightOverridePerScreenAud: freightOverride ? freightOverride.ratePerScreenAud : undefined,
        engineeringPrice: engineering ? Number(engineering.price) : 0,
      },
      config,
    );

    // Itemise the install section the way `(LED 1)` lists it (rows 304–327) instead of one combined
    // line. Every item stays in the services bucket, so the section's cost — and therefore its quoted
    // price (cost at the LED margin, rounded to $10) — is exactly `install.costAud`, unchanged.
    const svc: Array<{ label: string; cost: number }> = [];
    // Every row of the sheet's install block is listed, at $0 when it doesn't apply (like the sheet).
    const add = (label: string, cost: number) => {
      svc.push({ label, cost: round(cost).toNumber() });
    };
    // Standard overhead, as the sheet's rows. An admin `standard_overhead` setting that differs from
    // the itemised default is shown as its own adjustment so the lines still total the overhead
    // (only when there IS a difference — it is not a workbook row).
    for (const item of STANDARD_OVERHEAD_ITEMS) add(item.label, item.costAud);
    const itemisedDefault = STANDARD_OVERHEAD_ITEMS.reduce((s, i) => s + i.costAud, 0);
    if (baseOverhead !== itemisedDefault) add('Standard overhead adjustment (setting)', baseOverhead - itemisedDefault);
    add(hasMediaplayer ? 'Mediaplayer configuration' : 'Mediaplayer configuration (no mediaplayer)', hasMediaplayer ? MEDIAPLAYER_CONFIG_COST_AUD : 0);
    // Freight: the flat override replaces the weight-based freight + local delivery.
    if (freightOverride) {
      add(`Freight override — ${freightOverride.note ?? quote.location?.name ?? 'per screen'}`, freightOverride.ratePerScreenAud);
    } else if (intlFreightAud > 0 && freightOpt) {
      add(`${freightOpt.name} (${freightKg} kg × $${Number(freightOpt.rate)})`, intlFreightAud);
      add('Local delivery', localFreightAud);
    } else {
      add('Freight (none selected)', 0);
      add('Local delivery', 0);
    }
    add(access ? `Access equipment — ${access.name}` : 'Access equipment (none)', access ? Number(access.dayRate) : 0);
    // Installer labour (rows 323–327). A manual override replaces the estimate as a single line.
    if (input.labourHoursOverride != null) {
      add(`Install labour (${labourHours} h × $${labourRate}, set manually)`, labourHours * labourRate);
    } else {
      add(`Install base cost (${hours.base} h × $${labourRate})`, hours.base * labourRate);
      add(`Install size-driven hours (${hours.size} h × $${labourRate})`, hours.size * labourRate);
      add(`Frame install (${hours.frame} h × $${labourRate})`, hours.frame * labourRate);
      add(`Hanging install uplift (${hours.hanging} h × $${labourRate})`, hours.hanging * labourRate);
    }
    add(
      regionLabel
        ? `Regional hourly uplift — ${regionLabel} (${labourHours} h × $${hourlyUplift})`
        : `Location hourly uplift (${labourHours} h × $${hourlyUplift})`,
      labourHours * hourlyUplift,
    );
    add(engineering ? `Engineering — ${engineering.name}` : 'Engineering (none)', engineering ? Number(engineering.price) : 0);

    // Safety net: the itemised lines must total the install cost to the cent. Any rounding residual
    // lands on the largest line (normally none — each item is a whole-cent amount).
    if (svc.length === 0) svc.push({ label: 'Install', cost: 0 });
    const residual = install.costAud.minus(svc.reduce((s, l) => s + l.cost, 0));
    if (!residual.isZero()) {
      const biggest = svc.reduce((b, l, i) => (l.cost > svc[b]!.cost ? i : b), 0);
      svc[biggest]!.cost = round(d(svc[biggest]!.cost).plus(residual)).toNumber();
    }
    // Sells here are reference values only — priceSectionsAtMargin below re-prices the section.
    for (const l of svc) lines.push(fixedLine(l.label, 'services', l.cost, round(mul(l.cost, config.markups.service))));
  }

  // The workbook quotes each section (supply, frame & trim, install) at the LED margin on its total
  // cost, rounded to $10 — not the per-line markups above, which are only its reference rows.
  const pricedLines = priceSectionsAtMargin(lines, ledMargin);
  const totals = composeScreenTotals(pricedLines);
  // priceTotal is the per-unit screen price; the quote rollup multiplies by qty (P1-14.2).
  const unitSell = round(totals.totalSell);

  return { spec, lines: pricedLines, compRows, labourHours, freightKg, totals, unitSell, product };
};

/** One candidate's installed price (per screen and for the row's qty), or why it couldn't be priced. */
export interface CandidatePrice {
  productId: string;
  rotated: boolean;
  unitSell: string | null;
  totalSell: string | null;
  error: string | null;
}

/**
 * New flow, "Choose the screen" (feedback #27): the full installed sell of each candidate build, using
 * the SAME pricing as adding the screen (computeLedScreenPricing) with everything already chosen —
 * freight, metalwork, installation, extras. Read-only: nothing is saved. Each candidate gets its own
 * product, rotation and pixel-count controller (as picking it in the form would); a COB panel drops
 * a chosen coating, as the form does. A candidate that fails to price reports its error and does not
 * fail the rest. Priced a few at a time to keep the DB load bounded.
 */
export const priceLedCandidates = async (
  quoteId: bigint,
  body: LedCandidatePriceInput,
): Promise<{ prices: CandidatePrice[] }> => {
  const quote = await getQuote(quoteId);
  const qty = body.screen.qty ?? 1;
  const candidateProducts = await prisma.ledProduct.findMany({
    where: { id: { in: body.candidates.map((c) => BigInt(c.productId)) } },
    select: { id: true, isCob: true, gobIncluded: true },
  });
  const cobIds = new Set(candidateProducts.filter((p) => p.isCob).map((p) => p.id.toString()));
  // Feedback #22 — Module type "GOB" on a standard SMD panel adds the protective coating when the panel
  // is picked, so price those candidates WITH it (otherwise the price jumps on Select).
  const smdIds = new Set(candidateProducts.filter((p) => !p.isCob && !p.gobIncluded).map((p) => p.id.toString()));
  const gobCoating =
    body.screen.moduleType === 'gob' && body.screen.coatingId == null
      ? await prisma.coatingOption.findFirst({
          where: { name: { equals: 'Protective coating', mode: 'insensitive' }, deprecated: false },
          select: { id: true },
        })
      : null;
  const otherComponents = body.screen.components.filter((c) => c.componentType !== 'controller');

  const priceOne = async (c: LedCandidatePriceInput['candidates'][number]): Promise<CandidatePrice> => {
    const base = { productId: String(c.productId), rotated: c.rotated };
    const input: LedScreenInput = {
      ...body.screen,
      ledProductId: c.productId,
      rotateCabinets: c.rotated,
      components: c.controllerId
        ? [{ componentType: 'controller', controllerId: c.controllerId, qty: c.controllerCount ?? 1 }, ...otherComponents]
        : otherComponents,
      ...(cobIds.has(base.productId) ? { coatingId: undefined } : {}),
      ...(gobCoating && smdIds.has(base.productId) ? { coatingId: Number(gobCoating.id) } : {}),
    };
    try {
      const { unitSell } = await computeLedScreenPricing(quote, input);
      return { ...base, unitSell: unitSell.toString(), totalSell: unitSell.times(qty).toString(), error: null };
    } catch (e) {
      return { ...base, unitSell: null, totalSell: null, error: e instanceof Error ? e.message : 'Could not price' };
    }
  };

  const prices: CandidatePrice[] = new Array(body.candidates.length);
  let next = 0;
  const worker = async () => {
    while (next < body.candidates.length) {
      const i = next++;
      prices[i] = await priceOne(body.candidates[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, body.candidates.length) }, worker));
  return { prices };
};

export const addLedScreen = async (userId: bigint, quoteId: bigint, input: LedScreenInput) => {
  const quote = await getQuote(quoteId); // 404s if the quote is missing
  const qty = input.qty ?? 1;

  const { spec, lines, compRows, labourHours, freightKg, totals, unitSell, product } =
    await computeLedScreenPricing(quote, input);

  const screen = await prisma.$transaction(async (tx) => {
    const maxOrder = await tx.quoteLedScreen.aggregate({
      where: { quoteId },
      _max: { sortOrder: true },
    });
    const sortOrder = (maxOrder._max.sortOrder ?? -1) + 1;
    const created = await tx.quoteLedScreen.create({
      data: {
        quoteId,
        screenName: input.screenName ?? null,
        ledProductId: input.ledProductId ? BigInt(input.ledProductId) : null,
        qty,
        sortOrder,
        desiredWidthMm: input.desiredWidthMm ?? null,
        desiredHeightMm: input.desiredHeightMm ?? null,
        rotateCabinets: input.rotateCabinets,
        recessDepthMm: input.recessDepthMm ?? null,
        sunExposure: input.sunExposure ?? null,
        wallSubstrate: input.wallSubstrate ?? null,
        controllerLocation: input.controllerLocation ?? null,
        spaceAroundScreenMm: input.spaceAroundScreenMm ?? null,
        spaceTopMm: input.spaceTopMm ?? null,
        spaceBottomMm: input.spaceBottomMm ?? null,
        spaceLeftMm: input.spaceLeftMm ?? null,
        spaceRightMm: input.spaceRightMm ?? null,
        airsideLandside: input.airsideLandside ?? null,
        serviceType: input.serviceType ?? null,
        moduleType: input.moduleType ?? null,
        allowCutCabinets: input.allowCutCabinets ?? null,
        sharedDevicePlayers: input.sharedDevicePlayers ?? null,
        sharedDeviceScreens: input.sharedDeviceScreens ?? null,
        orientation: input.orientation ?? null,
        aspectRatioId: input.aspectRatioId ? BigInt(input.aspectRatioId) : null,
        backCover: input.backCover,
        frameNote: input.frameNote ?? null,
        serviceDescriptionSuffix: input.serviceDescriptionSuffix ?? null,
        contentRatio: input.contentRatio ?? null,
        contentSupplier: input.contentSupplier ?? null,
        flatnessRequired: input.flatnessRequired ?? null,
        gobId: input.gobId ? BigInt(input.gobId) : null,
        coatingId: input.coatingId ? BigInt(input.coatingId) : null,
        highResolution: input.highResolution ?? null,
        frameId: input.frameId ? BigInt(input.frameId) : null,
        trimId: input.trimId ? BigInt(input.trimId) : null,
        hangingBarId: input.hangingBarId ? BigInt(input.hangingBarId) : null,
        engineeringId: input.engineeringId ? BigInt(input.engineeringId) : null,
        installMethodId: input.installMethodId ? BigInt(input.installMethodId) : null,
        freightOptionId: input.freightOptionId ? BigInt(input.freightOptionId) : null,
        warrantyId: input.warrantyId ? BigInt(input.warrantyId) : null,
        serviceHoursId: input.serviceHoursId ? BigInt(input.serviceHoursId) : null,
        accessEquipmentId: input.accessEquipmentId ? BigInt(input.accessEquipmentId) : null,
        marginOverride: input.marginOverride ?? null,
        intakeAnswers: input.intakeAnswers ? (input.intakeAnswers as any) : undefined,
        resolutionWpx: spec?.resolutionWpx ?? null,
        resolutionHpx: spec?.resolutionHpx ?? null,
        totalPixels: spec ? BigInt(spec.totalPixels) : null,
        weightKg: spec ? spec.weightKg.toString() : null,
        powerAvgW: spec?.powerAvgW ? Math.round(spec.powerAvgW.toNumber()) : null,
        powerMaxW: spec?.powerMaxW ? Math.round(spec.powerMaxW.toNumber()) : null,
        cabinetDepthMm: product?.cabinetDepthMm ?? null,
        labourHours: labourHours ? labourHours.toString() : null,
        labourHoursOverride: input.labourHoursOverride != null ? String(input.labourHoursOverride) : null,
        sharedController: !!input.sharedController,
        freightKg: freightKg !== null ? freightKg.toString() : null,
        priceScreenMediaplayer: totals.screenMediaplayerSell.toString(),
        priceFrameTrim: totals.frameTrimSell.toString(),
        priceServices: totals.servicesSell.toString(),
        priceTotal: unitSell.toString(),
        components: {
          create: compRows.map((r) => ({
            componentType: r.componentType as never,
            controllerId: r.controllerId ?? null,
            ledPeripheralId: r.ledPeripheralId ?? null,
            mediaplayerId: r.mediaplayerId ?? null,
            peripheralId: r.peripheralId ?? null,
            qty: r.qty,
            unitCostSnapshot: r.unitCostSnapshot,
            unitSellSnapshot: r.unitSellSnapshot,
          })),
        },
        costBreakdown: {
          create: lines.map((l) => ({
            lineLabel: l.label,
            category: l.bucket,
            cost: l.costAud.toString(),
            sell: l.sellAud.toString(),
          })),
        },
      },
      include: { components: true, costBreakdown: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'create',
      entityTable: 'quote_led_screens',
      entityId: created.id,
      changes: [{ field: 'price_total', oldValue: null, newValue: created.priceTotal }],
    });
    return created;
  });

  await recomputeQuote(userId, quoteId);
  return screen;
};

export const deleteLedScreen = async (userId: bigint, quoteId: bigint, screenId: bigint) => {
  const screen = await prisma.quoteLedScreen.findFirst({ where: { id: screenId, quoteId } });
  if (!screen) throw notFound('LED screen', screenId.toString());
  await prisma.$transaction(async (tx) => {
    await tx.quoteLedScreen.delete({ where: { id: screenId } });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'delete',
      entityTable: 'quote_led_screens',
      entityId: screenId,
    });
  });

  await recomputeQuote(userId, quoteId);
};

/**
 * Deep-copy an LED screen (all input FKs + computed/snapshot columns) plus its components and
 * cost-breakdown children, placed at the end of the quote's order, named "<name> (copy)" (P1-14.1).
 */
export const duplicateLedScreen = async (userId: bigint, quoteId: bigint, screenId: bigint) => {
  const source = await prisma.quoteLedScreen.findFirst({
    where: { id: screenId, quoteId },
    include: { components: true, costBreakdown: true },
  });
  if (!source) throw notFound('LED screen', screenId.toString());

  const copy = await prisma.$transaction(async (tx) => {
    const maxOrder = await tx.quoteLedScreen.aggregate({ where: { quoteId }, _max: { sortOrder: true } });
    const created = await tx.quoteLedScreen.create({
      data: {
        quoteId,
        seq: source.seq,
        sortOrder: (maxOrder._max.sortOrder ?? -1) + 1,
        screenName: `${source.screenName ?? 'LED screen'} (copy)`,
        ledProductId: source.ledProductId,
        qty: source.qty,
        desiredWidthMm: source.desiredWidthMm,
        desiredHeightMm: source.desiredHeightMm,
        rotateCabinets: source.rotateCabinets,
        orientation: source.orientation,
        aspectRatioId: source.aspectRatioId,
        backCover: source.backCover,
        frameNote: source.frameNote,
        serviceDescriptionSuffix: source.serviceDescriptionSuffix,
        contentRatio: source.contentRatio,
        contentSupplier: source.contentSupplier,
        flatnessRequired: source.flatnessRequired,
        gobId: source.gobId,
        coatingId: source.coatingId,
        highResolution: source.highResolution,
        frameId: source.frameId,
        trimId: source.trimId,
        hangingBarId: source.hangingBarId,
        engineeringId: source.engineeringId,
        installMethodId: source.installMethodId,
        freightOptionId: source.freightOptionId,
        warrantyId: source.warrantyId,
        serviceHoursId: source.serviceHoursId,
        accessEquipmentId: source.accessEquipmentId,
        marginOverride: source.marginOverride,
        resolutionWpx: source.resolutionWpx,
        resolutionHpx: source.resolutionHpx,
        totalPixels: source.totalPixels,
        weightKg: source.weightKg,
        powerAvgW: source.powerAvgW,
        powerMaxW: source.powerMaxW,
        heatAvgBtu: source.heatAvgBtu,
        heatMaxBtu: source.heatMaxBtu,
        cabinetDepthMm: source.cabinetDepthMm,
        recessSize: source.recessSize,
        recessDepthMm: source.recessDepthMm,
        sunExposure: source.sunExposure,
        wallSubstrate: source.wallSubstrate,
        controllerLocation: source.controllerLocation,
        spaceAroundScreenMm: source.spaceAroundScreenMm,
        spaceTopMm: source.spaceTopMm,
        spaceBottomMm: source.spaceBottomMm,
        spaceLeftMm: source.spaceLeftMm,
        spaceRightMm: source.spaceRightMm,
        airsideLandside: source.airsideLandside,
        serviceType: source.serviceType,
        moduleType: source.moduleType,
        allowCutCabinets: source.allowCutCabinets,
        // Feedback #44 — the copy keeps the element price adjustments.
        elementAdjustments: source.elementAdjustments ?? Prisma.DbNull,
        sharedDevicePlayers: source.sharedDevicePlayers,
        sharedDeviceScreens: source.sharedDeviceScreens,
        freightKg: source.freightKg,
        labourHours: source.labourHours,
        spareModulesPct: source.spareModulesPct,
        spareHubCard: source.spareHubCard,
        sparePowerSupply: source.sparePowerSupply,
        powerSupplySpec: source.powerSupplySpec,
        cabinetSizes: source.cabinetSizes,
        protectivePackage: source.protectivePackage,
        gobCoatingNote: source.gobCoatingNote,
        bracketsNote: source.bracketsNote,
        controllerSeenRef: source.controllerSeenRef,
        ledSize: source.ledSize,
        dataSpec: source.dataSpec,
        serviceAccess: source.serviceAccess,
        physicalInstall: source.physicalInstall,
        powerAndData: source.powerAndData,
        estimatedCost: source.estimatedCost,
        actualCost: source.actualCost,
        priceScreenMediaplayer: source.priceScreenMediaplayer,
        priceFrameTrim: source.priceFrameTrim,
        priceServices: source.priceServices,
        priceTotal: source.priceTotal,
        // Feedback #67 — these were not copied, so a duplicated screen lost its questionnaire answers,
        // its labour-hours override and its shared-controller flag.
        intakeAnswers: source.intakeAnswers ?? undefined,
        labourHoursOverride: source.labourHoursOverride,
        sharedController: source.sharedController,
        components: {
          create: source.components.map((c) => ({
            componentType: c.componentType,
            controllerId: c.controllerId,
            ledPeripheralId: c.ledPeripheralId,
            mediaplayerId: c.mediaplayerId,
            peripheralId: c.peripheralId,
            qty: c.qty,
            unitCostSnapshot: c.unitCostSnapshot,
            unitSellSnapshot: c.unitSellSnapshot,
          })),
        },
        costBreakdown: {
          create: source.costBreakdown.map((l) => ({
            lineLabel: l.lineLabel,
            category: l.category,
            cost: l.cost,
            sell: l.sell,
            discountPct: l.discountPct, // the copy keeps per-line discounts (#67)
          })),
        },
      },
      include: { components: true, costBreakdown: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'create',
      entityTable: 'quote_led_screens',
      entityId: created.id,
      changes: [{ field: 'duplicated_from', oldValue: null, newValue: screenId.toString() }],
    });
    return created;
  });
  return copy;
};

/**
 * Feedback #67 — clone an LCD screen: a deep copy of the screen row and its items (display, media
 * player, brackets, services, manual lines — with their prices and per-line discounts), placed last,
 * named "<name> (copy)". Every column is copied, so a field added to the table later is not lost.
 * The caller recomputes the quote rollup.
 */
export const duplicateLcdScreen = async (userId: bigint, quoteId: bigint, screenId: bigint) => {
  const source = await prisma.quoteLcdScreen.findFirst({ where: { id: screenId, quoteId }, include: { items: true } });
  if (!source) throw notFound('LCD screen', screenId.toString());
  const { id: _id, quoteId: _quoteId, items, sortOrder: _sortOrder, screenName, elementAdjustments, ...columns } = source;
  return prisma.$transaction(async (tx) => {
    const maxOrder = await tx.quoteLcdScreen.aggregate({ where: { quoteId }, _max: { sortOrder: true } });
    const created = await tx.quoteLcdScreen.create({
      data: {
        ...columns,
        elementAdjustments: elementAdjustments ?? Prisma.DbNull, // #44 — JSON null needs DbNull
        quoteId,
        sortOrder: (maxOrder._max.sortOrder ?? -1) + 1,
        screenName: `${screenName ?? 'LCD screen'} (copy)`,
        items: { create: items.map(({ id: _itemId, quoteLcdScreenId: _parent, ...item }) => item) },
      },
      include: { items: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'create',
      entityTable: 'quote_lcd_screens',
      entityId: created.id,
      changes: [{ field: 'duplicated_from', oldValue: null, newValue: screenId.toString() }],
    });
    return created;
  });
};

/** Set LED screen order from a full list of ids (index → sortOrder). All ids must belong to the quote. */
export const reorderLedScreens = async (userId: bigint, quoteId: bigint, orderedIds: number[]) => {
  const owned = await prisma.quoteLedScreen.findMany({ where: { quoteId }, select: { id: true } });
  const ownedIds = new Set(owned.map((s) => s.id.toString()));
  const ids = orderedIds.map((n) => BigInt(n));
  if (ids.length !== ownedIds.size || ids.some((id) => !ownedIds.has(id.toString()))) {
    throw new AppError('bad_request', 'orderedIds must list exactly the screens belonging to this quote');
  }
  await prisma.$transaction(async (tx) => {
    for (let i = 0; i < ids.length; i++) {
      await tx.quoteLedScreen.update({ where: { id: ids[i]! }, data: { sortOrder: i } });
    }
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'update',
      entityTable: 'quote_led_screens',
      entityId: quoteId,
      changes: [{ field: 'sort_order', oldValue: null, newValue: orderedIds.join(',') }],
    });
  });
};

/** Update a single LED screen's quantity (positive int enforced by the schema), then recompute. */
export const setLedScreenQty = async (userId: bigint, quoteId: bigint, screenId: bigint, qty: number) => {
  const screen = await prisma.quoteLedScreen.findFirst({ where: { id: screenId, quoteId } });
  if (!screen) throw notFound('LED screen', screenId.toString());
  await prisma.$transaction(async (tx) => {
    await tx.quoteLedScreen.update({ where: { id: screenId }, data: { qty } });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'update',
      entityTable: 'quote_led_screens',
      entityId: screenId,
      changes: [{ field: 'qty', oldValue: String(screen.qty), newValue: String(qty) }],
    });
  });
  // Feedback #30 — a shared controller is split across the screen qty when the screen is priced, so a
  // qty change must re-price it (otherwise raising the qty charges one controller per screen).
  if (screen.sharedController && screen.qty !== qty) await updateLedScreen(userId, quoteId, screenId, {});
};

/**
 * Patch an existing LED screen's secondary options/services (U0) — frame, trim, GOB, hanging bar,
 * engineering, install method, freight, warranty, service hours, access equipment, back cover, notes
 * and margin override. The product + geometry + components are NOT touched (they are finalised at
 * add time). RE-PRICES the screen via the shared {@link computeLedScreenPricing} (so the price stays
 * correct), replaces the cost breakdown, recomputes the quote, and audits the change.
 *
 * This powers the LED "two-form" flow: finalise the screen (product + geometry), then edit
 * trim/frame/etc. on the finalised screen.
 */
export const updateLedScreen = async (
  userId: bigint,
  quoteId: bigint,
  screenId: bigint,
  input: UpdateLedScreenInput,
) => {
  const quote = await getQuote(quoteId); // 404s if the quote is missing
  const screen = await prisma.quoteLedScreen.findFirst({
    where: { id: screenId, quoteId },
    include: { components: true, costBreakdown: true },
  });
  if (!screen) throw notFound('LED screen', screenId.toString());
  const keptDiscounts = new Map(
    screen.costBreakdown.filter((l) => l.discountPct != null).map((l) => [l.lineLabel, l.discountPct]),
  );

  // Reconstruct the screen's existing product/geometry/component inputs, then overlay the patch.
  // `null` in the patch clears a FK/note; `undefined` (omitted) keeps the current value.
  const opt = <T,>(patch: T | null | undefined, current: T | null): T | undefined => {
    if (patch === undefined) return current ?? undefined; // unchanged
    return patch ?? undefined; // null → cleared
  };
  const num = (v: bigint | null): number | undefined => (v != null ? Number(v) : undefined);

  const pricingInput: LedScreenInput = {
    screenName: screen.screenName ?? undefined,
    ledProductId: num(screen.ledProductId),
    qty: screen.qty,
    desiredWidthMm: screen.desiredWidthMm != null ? Number(screen.desiredWidthMm) : undefined,
    desiredHeightMm: screen.desiredHeightMm != null ? Number(screen.desiredHeightMm) : undefined,
    rotateCabinets: screen.rotateCabinets,
    orientation: (screen.orientation as LedScreenInput['orientation']) ?? undefined,
    aspectRatioId: num(screen.aspectRatioId),
    backCover: input.backCover ?? screen.backCover,
    frameNote: opt(input.frameNote, screen.frameNote),
    serviceDescriptionSuffix: opt(input.serviceDescriptionSuffix, screen.serviceDescriptionSuffix),
    gobId: opt(input.gobId, num(screen.gobId) ?? null),
    coatingId: opt(input.coatingId, num(screen.coatingId) ?? null),
    highResolution:
      input.highResolution === undefined
        ? (screen.highResolution ?? undefined)
        : (input.highResolution ?? undefined),
    frameId: opt(input.frameId, num(screen.frameId) ?? null),
    trimId: opt(input.trimId, num(screen.trimId) ?? null),
    hangingBarId: opt(input.hangingBarId, num(screen.hangingBarId) ?? null),
    engineeringId: opt(input.engineeringId, num(screen.engineeringId) ?? null),
    installMethodId: opt(input.installMethodId, num(screen.installMethodId) ?? null),
    freightOptionId: opt(input.freightOptionId, num(screen.freightOptionId) ?? null),
    warrantyId: opt(input.warrantyId, num(screen.warrantyId) ?? null),
    serviceHoursId: opt(input.serviceHoursId, num(screen.serviceHoursId) ?? null),
    accessEquipmentId: opt(input.accessEquipmentId, num(screen.accessEquipmentId) ?? null),
    sharedController: input.sharedController === undefined ? screen.sharedController : !!input.sharedController,
    // The stored OVERRIDE (not the computed labourHours) is what carries forward on a re-edit.
    labourHoursOverride: opt(
      input.labourHoursOverride,
      screen.labourHoursOverride != null ? Number(screen.labourHoursOverride) : null,
    ),
    marginOverride:
      input.marginOverride === undefined
        ? (screen.marginOverride != null ? Number(screen.marginOverride) : undefined)
        : (input.marginOverride ?? undefined),
    components: screen.components.map((c) => ({
      componentType: c.componentType as LedScreenInput['components'][number]['componentType'],
      controllerId: num(c.controllerId),
      ledPeripheralId: num(c.ledPeripheralId),
      mediaplayerId: num(c.mediaplayerId),
      peripheralId: num(c.peripheralId),
      qty: c.qty,
    })),
  };

  const { lines, labourHours, freightKg, totals, unitSell, product } =
    await computeLedScreenPricing(quote, pricingInput);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.quoteLedScreen.update({
      where: { id: screenId },
      data: {
        backCover: pricingInput.backCover,
        frameNote: pricingInput.frameNote ?? null,
        serviceDescriptionSuffix: pricingInput.serviceDescriptionSuffix ?? null,
        gobId: pricingInput.gobId ? BigInt(pricingInput.gobId) : null,
        coatingId: pricingInput.coatingId ? BigInt(pricingInput.coatingId) : null,
        highResolution: pricingInput.highResolution ?? null,
        frameId: pricingInput.frameId ? BigInt(pricingInput.frameId) : null,
        trimId: pricingInput.trimId ? BigInt(pricingInput.trimId) : null,
        hangingBarId: pricingInput.hangingBarId ? BigInt(pricingInput.hangingBarId) : null,
        engineeringId: pricingInput.engineeringId ? BigInt(pricingInput.engineeringId) : null,
        installMethodId: pricingInput.installMethodId ? BigInt(pricingInput.installMethodId) : null,
        freightOptionId: pricingInput.freightOptionId ? BigInt(pricingInput.freightOptionId) : null,
        warrantyId: pricingInput.warrantyId ? BigInt(pricingInput.warrantyId) : null,
        serviceHoursId: pricingInput.serviceHoursId ? BigInt(pricingInput.serviceHoursId) : null,
        accessEquipmentId: pricingInput.accessEquipmentId ? BigInt(pricingInput.accessEquipmentId) : null,
        marginOverride: pricingInput.marginOverride ?? null,
        cabinetDepthMm: product?.cabinetDepthMm ?? null,
        labourHours: labourHours ? labourHours.toString() : null,
        // The merged values: a PATCH that omits these must not clear them.
        labourHoursOverride: pricingInput.labourHoursOverride != null ? String(pricingInput.labourHoursOverride) : null,
        sharedController: !!pricingInput.sharedController,
        freightKg: freightKg !== null ? freightKg.toString() : null,
        priceScreenMediaplayer: totals.screenMediaplayerSell.toString(),
        priceFrameTrim: totals.frameTrimSell.toString(),
        priceServices: totals.servicesSell.toString(),
        priceTotal: unitSell.toString(),
        // Re-derive the cost breakdown (the priced lines drive the itemised view + margin). A line that
        // still exists (same label) keeps its per-line discount.
        costBreakdown: {
          deleteMany: {},
          create: lines.map((l) => ({
            lineLabel: l.label,
            category: l.bucket,
            cost: l.costAud.toString(),
            sell: l.sellAud.toString(),
            discountPct: keptDiscounts.get(l.label) ?? null,
          })),
        },
      },
      include: { components: true, costBreakdown: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'update',
      entityTable: 'quote_led_screens',
      entityId: screenId,
      changes: [{ field: 'price_total', oldValue: dec(screen.priceTotal), newValue: row.priceTotal }],
    });
    return row;
  });

  // Re-roll the quote totals so the new screen price flows into the grand total.
  await recomputeQuote(userId, quoteId);
  return updated;
};

/**
 * Full re-edit of an existing LED screen (V3) — the whole add form, pre-filled. UNLIKE the
 * options-only PATCH ({@link updateLedScreen}), this replaces EVERY input: product, geometry,
 * orientation/aspect, back cover / notes, all option FKs, AND the component list. It re-prices via
 * the SAME {@link computeLedScreenPricing} path as {@link addLedScreen} (never a forked formula),
 * replaces the components and the cost breakdown, recomputes the quote and audits.
 *
 * Preserved: the row's `id`, `sortOrder`, and `qty` (qty stays the current value unless the input
 * supplies one). Note: replacing the cost breakdown clears any V2 per-line discounts on the old
 * lines — expected on a full re-edit (fresh lines have no discount to inherit).
 */
export const updateLedScreenFull = async (
  userId: bigint,
  quoteId: bigint,
  screenId: bigint,
  input: LedScreenInput,
) => {
  const quote = await getQuote(quoteId); // 404s if the quote is missing
  const screen = await prisma.quoteLedScreen.findFirst({ where: { id: screenId, quoteId } });
  if (!screen) throw notFound('LED screen', screenId.toString());

  // qty is PRESERVED across a full re-edit — it has its own dedicated endpoint (PATCH …/qty), and the
  // add schema defaults qty to 1, so we can't distinguish "omitted" from "1". Keep the current qty so
  // a re-edit never silently resets it (spec: id/sortOrder/qty preserved). Pricing is per-unit anyway.
  const qty = screen.qty;
  const pricingInput: LedScreenInput = { ...input, qty };

  const { spec, lines, compRows, labourHours, freightKg, totals, unitSell, product } =
    await computeLedScreenPricing(quote, pricingInput);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.quoteLedScreen.update({
      where: { id: screenId },
      data: {
        // sortOrder + id are untouched (not in `data`); qty preserved (or overridden by input).
        screenName: input.screenName ?? null,
        ledProductId: input.ledProductId ? BigInt(input.ledProductId) : null,
        qty,
        desiredWidthMm: input.desiredWidthMm ?? null,
        desiredHeightMm: input.desiredHeightMm ?? null,
        rotateCabinets: input.rotateCabinets,
        recessDepthMm: input.recessDepthMm ?? null,
        sunExposure: input.sunExposure ?? null,
        wallSubstrate: input.wallSubstrate ?? null,
        controllerLocation: input.controllerLocation ?? null,
        spaceAroundScreenMm: input.spaceAroundScreenMm ?? null,
        spaceTopMm: input.spaceTopMm ?? null,
        spaceBottomMm: input.spaceBottomMm ?? null,
        spaceLeftMm: input.spaceLeftMm ?? null,
        spaceRightMm: input.spaceRightMm ?? null,
        airsideLandside: input.airsideLandside ?? null,
        serviceType: input.serviceType ?? null,
        moduleType: input.moduleType ?? null,
        allowCutCabinets: input.allowCutCabinets ?? null,
        sharedDevicePlayers: input.sharedDevicePlayers ?? null,
        sharedDeviceScreens: input.sharedDeviceScreens ?? null,
        orientation: input.orientation ?? null,
        aspectRatioId: input.aspectRatioId ? BigInt(input.aspectRatioId) : null,
        backCover: input.backCover,
        frameNote: input.frameNote ?? null,
        serviceDescriptionSuffix: input.serviceDescriptionSuffix ?? null,
        contentRatio: input.contentRatio ?? null,
        contentSupplier: input.contentSupplier ?? null,
        flatnessRequired: input.flatnessRequired ?? null,
        gobId: input.gobId ? BigInt(input.gobId) : null,
        coatingId: input.coatingId ? BigInt(input.coatingId) : null,
        highResolution: input.highResolution ?? null,
        frameId: input.frameId ? BigInt(input.frameId) : null,
        trimId: input.trimId ? BigInt(input.trimId) : null,
        hangingBarId: input.hangingBarId ? BigInt(input.hangingBarId) : null,
        engineeringId: input.engineeringId ? BigInt(input.engineeringId) : null,
        installMethodId: input.installMethodId ? BigInt(input.installMethodId) : null,
        freightOptionId: input.freightOptionId ? BigInt(input.freightOptionId) : null,
        warrantyId: input.warrantyId ? BigInt(input.warrantyId) : null,
        serviceHoursId: input.serviceHoursId ? BigInt(input.serviceHoursId) : null,
        accessEquipmentId: input.accessEquipmentId ? BigInt(input.accessEquipmentId) : null,
        marginOverride: input.marginOverride ?? null,
        resolutionWpx: spec?.resolutionWpx ?? null,
        resolutionHpx: spec?.resolutionHpx ?? null,
        totalPixels: spec ? BigInt(spec.totalPixels) : null,
        weightKg: spec ? spec.weightKg.toString() : null,
        powerAvgW: spec?.powerAvgW ? Math.round(spec.powerAvgW.toNumber()) : null,
        powerMaxW: spec?.powerMaxW ? Math.round(spec.powerMaxW.toNumber()) : null,
        cabinetDepthMm: product?.cabinetDepthMm ?? null,
        labourHours: labourHours ? labourHours.toString() : null,
        labourHoursOverride: input.labourHoursOverride != null ? String(input.labourHoursOverride) : null,
        sharedController: !!input.sharedController,
        freightKg: freightKg !== null ? freightKg.toString() : null,
        priceScreenMediaplayer: totals.screenMediaplayerSell.toString(),
        priceFrameTrim: totals.frameTrimSell.toString(),
        priceServices: totals.servicesSell.toString(),
        priceTotal: unitSell.toString(),
        // Replace the component list wholesale (V3 = full re-edit).
        components: {
          deleteMany: {},
          create: compRows.map((r) => ({
            componentType: r.componentType as never,
            controllerId: r.controllerId ?? null,
            ledPeripheralId: r.ledPeripheralId ?? null,
            mediaplayerId: r.mediaplayerId ?? null,
            peripheralId: r.peripheralId ?? null,
            qty: r.qty,
            unitCostSnapshot: r.unitCostSnapshot,
            unitSellSnapshot: r.unitSellSnapshot,
          })),
        },
        // Replace the cost breakdown (clears any old per-line discounts — expected on full re-edit).
        costBreakdown: {
          deleteMany: {},
          create: lines.map((l) => ({
            lineLabel: l.label,
            category: l.bucket,
            cost: l.costAud.toString(),
            sell: l.sellAud.toString(),
          })),
        },
      },
      include: { components: true, costBreakdown: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'update',
      entityTable: 'quote_led_screens',
      entityId: screenId,
      changes: [{ field: 'price_total', oldValue: dec(screen.priceTotal), newValue: row.priceTotal }],
    });
    return row;
  });

  await recomputeQuote(userId, quoteId);
  return updated;
};

/**
 * Resolve every LCD line to its authoritative point-in-time cost/sell and compute the section
 * subtotals + grossed-up screen total — the SINGLE pricing path shared by {@link addLcdScreen} and
 * {@link updateLcdScreen} so create + re-edit price identically (catalog-cost resolution + fixed
 * margin gross-up + out-of-hours labour uplift + subtotals + G54 rounding).
 */
type LcdResolvedLine = {
  displayId?: bigint;
  itemType: LcdScreenInput['items'][number]['itemType'];
  description: string | null;
  qty: number;
  unitCost: number;
  unitSell: number;
};
interface LcdPricing {
  resolved: LcdResolvedLine[];
  priceScreenMediaplayer: number;
  priceBracketShroud: number;
  priceServices: number;
  priceTotal: number;
}

const computeLcdScreenPricing = async (
  input: LcdScreenInput,
  locationHourlyUplift: number,
): Promise<LcdPricing> => {
  const config = await loadPricingConfig();
  const margin = config.markups.lcdMargin;

  // Out-of-hours? Service Hours is a lookup; the workbook keys off the literal "Business Hours".
  const serviceHours = input.serviceHoursId
    ? await prisma.serviceHoursOption.findUnique({ where: { id: BigInt(input.serviceHoursId) } })
    : null;
  const outOfHours = !!serviceHours && serviceHours.name !== 'Business Hours';
  const settingNum = async (key: string, fallback: number): Promise<number> => {
    const s = await prisma.setting.findUnique({ where: { key } });
    return s ? Number(s.value) : fallback;
  };
  const installHourlyCost = await settingNum('install_hourly_cost', 95);
  const oohRateCost = await settingNum('out_of_hours_rate_cost', 50);
  const oohRateSell = await settingNum('out_of_hours_rate_sell', 80);
  const standardWarrantyYears = await settingNum('standard_warranty_years', 3);
  // Manual-row list Sell = Cost × service markup ('Reference Data'!F16 = 1.65). Catalog rows use the
  // LCDRef list Sell (display_catalog.sell) instead — see the per-line resolution below.
  const serviceMarkup = await settingNum('service_markup', 1.65);

  // X2: strip prior server-generated lines BEFORE resolving so create AND re-edit regenerate cleanly
  // (no duplication). Dropped: any warranty line (all warranty lines are auto), the auto install-method
  // labour line ("Installation — …") and the Out-of-Hours uplift line. This also fixes a latent re-edit
  // double-count of the OOH line — it is regenerated below after this strip.
  const items = input.items.filter((i) => {
    if (i.itemType === 'warranty') return false;
    if (i.itemType === 'install') {
      const d = i.description ?? '';
      if (d.startsWith('Installation — ')) return false;
      if (/^Out of Hours uplift/i.test(d)) return false;
      if (d.startsWith('Location travel uplift')) return false;
    }
    return true;
  });

  const resolved: LcdResolvedLine[] = [];
  for (const i of items) {
    const qty = Number(i.qty ?? 1);
    let cost = Number(i.unitCost ?? 0);
    // Faithful to the (LCD 1) tab: the item breakdown shows the LIST Sell per line (col D), NOT a
    // margin gross-up. For a catalog row that is `display_catalog.sell`; for a manual row it is the
    // client-sent price, else Cost × service markup (tab D=C*'Reference Data'!F16, F16=1.65). Note the
    // line sells are REFERENCE — they do NOT sum to the headline total, which is the fixed-margin total
    // computed below (tab G54). See CLAUDE.md.
    let sell: number | null = i.unitSell !== undefined ? Number(i.unitSell) : null;
    let description = i.description ?? null;
    if (i.displayId) {
      const row = await prisma.displayCatalog.findUnique({ where: { id: BigInt(i.displayId) } });
      if (row) {
        cost = Number(row.totalCost ?? row.usd ?? 0);
        // Catalog line: list Sell from LCDRef; fall back to the margin gross-up only if `sell` is null.
        sell = row.sell != null ? Number(row.sell) : null;
        if (!description) description = row.model;
      }
    }
    const unitSell =
      sell !== null
        ? sell
        : i.displayId
          ? round(applyMargin(cost, margin)).toNumber() // catalog w/ no list sell → fixed-margin fallback
          : round(cost * serviceMarkup).toNumber(); // manual row → Cost × service markup (1.65)
    resolved.push({
      displayId: i.displayId ? BigInt(i.displayId) : undefined,
      itemType: i.itemType,
      description,
      qty,
      unitCost: round(cost).toNumber(),
      unitSell: round(unitSell).toNumber(),
    });
  }

  // FEATURE 2 (tab F23 = SUM(F9:F11)): a "Media Player Configuration" install/labour line's qty is
  // auto-set to the number of mediaplayers on the screen (0 if none). Done before totals so cost +
  // priceTotal reflect the corrected qty.
  const mediaplayerCount = resolved
    .filter((r) => r.itemType === 'mediaplayer')
    .reduce((acc, r) => acc + r.qty, 0);
  for (const r of resolved) {
    if (
      (r.itemType === 'install' || r.itemType === 'labour') &&
      /media\s*player configuration/i.test(r.description ?? '')
    ) {
      r.qty = mediaplayerCount;
    }
  }

  // X2: install-method labour line — pushed BEFORE the OOH block so it feeds the uplift hours (install
  // labour incurs the out-of-hours uplift when service hours ≠ Business Hours). rate = the method's own
  // hourly rate, else the install_hourly_cost setting ($95).
  if (input.installMethodId) {
    const method = await prisma.installMethod.findUnique({ where: { id: BigInt(input.installMethodId) } });
    const defaultHours = method ? Number(method.defaultHours) : 0;
    if (method && defaultHours > 0) {
      const rate = method.hourlyRateCost != null ? Number(method.hourlyRateCost) : installHourlyCost;
      const unitCost = round(defaultHours * rate).toNumber();
      resolved.push({
        itemType: 'install',
        description: `Installation — ${method.name} (${defaultHours} hrs @ $${rate}/hr)`,
        qty: 1,
        unitCost,
        unitSell: round(applyMargin(unitCost, margin)).toNumber(),
      });
    }
  }

  // FEATURE 3 (tab row 30): location-driven travel/labour uplift. Total install hours (K40) = Σ over
  // install lines of cost/(site-attendance ? 135 : 95); a site-attendance line is identified by its
  // description. The location's hourly uplift ($/hr, from locations.hourly_uplift) is charged over
  // those hours, marked up by the service markup. This line carries NO install hours of its own, so it
  // must be pushed AFTER the K40 tally and it must never feed the OOH calc (the OOH filter divides by
  // installHourlyCost — including this line would recursively inflate the uplift), hence the guard below.
  {
    const totalInstallHours = resolved
      .filter((r) => r.itemType === 'install')
      .reduce((acc, r) => {
        const isSiteAttendance = /site attendance/i.test(r.description ?? '');
        const perHourCost = isSiteAttendance ? 135 : installHourlyCost;
        return perHourCost > 0 ? acc + (r.unitCost * r.qty) / perHourCost : acc;
      }, 0);
    if (locationHourlyUplift > 0 && totalInstallHours > 0) {
      const unitCost = round(locationHourlyUplift * totalInstallHours).toNumber();
      resolved.push({
        itemType: 'install',
        description: `Location travel uplift (${round(totalInstallHours).toNumber()} hrs @ $${locationHourlyUplift}/hr)`,
        qty: 1,
        unitCost,
        unitSell: round(unitCost * serviceMarkup).toNumber(),
      });
    }
  }

  if (outOfHours && installHourlyCost > 0) {
    const upliftHours = resolved
      .filter(
        (r) =>
          r.itemType === 'install' &&
          !/site attendance/i.test(r.description ?? '') &&
          !(r.description ?? '').startsWith('Location travel uplift'),
      )
      .reduce((acc, r) => acc + (r.unitCost * r.qty) / installHourlyCost, 0);
    if (upliftHours > 0) {
      resolved.push({
        itemType: 'install',
        description: `Out of Hours uplift (${round(upliftHours).toNumber()} hrs @ $${oohRateCost}/hr)`,
        qty: 1,
        unitCost: round(upliftHours * oohRateCost).toNumber(),
        unitSell: round(upliftHours * oohRateSell).toNumber(),
      });
    }
  }

  // X2: extended-warranty line — charged only for years BEYOND the standard baseline (the first N years'
  // warranty is baked into the display catalog cost). Added AFTER the OOH block so it never feeds the
  // uplift-hours calc (warranty is not install labour; the OOH filter is itemType==='install' only).
  if (input.warrantyId) {
    const warranty = await prisma.warrantyOption.findUnique({ where: { id: BigInt(input.warrantyId) } });
    if (warranty) {
      const extraYears = Math.max(0, warranty.years - standardWarrantyYears);
      const perYearCost = Number(warranty.perYearCost);
      if (extraYears > 0 && perYearCost > 0) {
        const unitCost = round(extraYears * perYearCost).toNumber();
        resolved.push({
          itemType: 'warranty',
          description: `Extended warranty (+${extraYears} yr @ $${perYearCost}/yr)`,
          qty: 1,
          unitCost,
          unitSell: round(applyMargin(unitCost, margin)).toNumber(),
        });
      }
    }
  }

  // THE HEADLINE QUOTED TOTAL is NOT the sum of line sells — it is the total COST grossed at the fixed
  // LCD margin and rounded to the nearest $10 (tab G54 = ROUND(H46/(1−I54), −1), I54 = lcd_margin). The
  // line list-sells are reference and generally do NOT equal this total — the tab reconciles via its
  // per-section analysis block (G51/G52/G53), which we mirror below.
  const grossFixed = (cost: number): number =>
    cost > 0 ? round(round(applyMargin(cost, margin).dividedBy(10), 0).toNumber() * 10).toNumber() : 0;
  const costWhere = (pred: (r: LcdResolvedLine) => boolean) =>
    round(resolved.filter(pred).reduce((a, r) => a + r.unitCost * r.qty, 0)).toNumber();
  const hardwareCost = costWhere((r) => r.itemType === 'display' || r.itemType === 'mediaplayer');
  const bracketCost = costWhere((r) => r.itemType === 'bracket');
  const servicesCost = costWhere(
    (r) =>
      r.itemType === 'install' ||
      r.itemType === 'labour' ||
      r.itemType === 'location_fee' ||
      r.itemType === 'warranty',
  );
  const totalCost = round(resolved.reduce((a, r) => a + r.unitCost * r.qty, 0)).toNumber();
  // Section subtotals = per-section fixed-margin values (tab analysis G51/G52/G53). These ≈ sum to
  // priceTotal (rounding aside), matching the tab's analysis block.
  const priceScreenMediaplayer = grossFixed(hardwareCost);
  const priceBracketShroud = grossFixed(bracketCost);
  const priceServices = grossFixed(servicesCost);
  // priceTotal = ROUND(totalCost / (1 − lcdMargin), nearest $10) — the number the customer sees (G54).
  const priceTotal = grossFixed(totalCost);

  return { resolved, priceScreenMediaplayer, priceBracketShroud, priceServices, priceTotal };
};

/**
 * Full re-edit of an existing LCD screen (V3) — replaces the screen's fields (name/orientation/
 * display/install/service-hours/warranty) AND all its line items, re-pricing via the SAME
 * {@link computeLcdScreenPricing} path as {@link addLcdScreen}. Preserves `id`/`sortOrder`.
 * Recomputes the quote + audits.
 */
export const updateLcdScreen = async (
  userId: bigint,
  quoteId: bigint,
  screenId: bigint,
  input: LcdScreenInput,
) => {
  const quote = await getQuote(quoteId);
  const screen = await prisma.quoteLcdScreen.findFirst({ where: { id: screenId, quoteId }, include: { items: true } });
  if (!screen) throw notFound('LCD screen', screenId.toString());
  // Per-line discounts survive a re-edit / re-price: matched by item type + description.
  const lcdLineKey = (t: string, desc: string | null | undefined) => `${t}:${desc ?? ''}`;
  const keptLcdDiscounts = new Map(
    screen.items.filter((i) => i.discountPct != null).map((i) => [lcdLineKey(i.itemType, i.description), i.discountPct]),
  );

  const { resolved, priceScreenMediaplayer, priceBracketShroud, priceServices, priceTotal } =
    await computeLcdScreenPricing(input, (await resolveHourlyUplift(quote)).rate);

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.quoteLcdScreen.update({
      where: { id: screenId },
      data: {
        // id + sortOrder preserved (not in `data`).
        screenName: input.screenName ?? null,
        orientation: input.orientation ?? null,
        displayId: input.displayId ? BigInt(input.displayId) : null,
        installMethodId: input.installMethodId ? BigInt(input.installMethodId) : null,
        serviceHoursId: input.serviceHoursId ? BigInt(input.serviceHoursId) : null,
        warrantyId: input.warrantyId ? BigInt(input.warrantyId) : null,
        recessDepthMm: input.recessDepthMm ?? null,
        sunExposure: input.sunExposure ?? null,
        wallSubstrate: input.wallSubstrate ?? null,
        controllerLocation: input.controllerLocation ?? null,
        spaceAroundScreenMm: input.spaceAroundScreenMm ?? null,
        spaceTopMm: input.spaceTopMm ?? null,
        spaceBottomMm: input.spaceBottomMm ?? null,
        spaceLeftMm: input.spaceLeftMm ?? null,
        spaceRightMm: input.spaceRightMm ?? null,
        airsideLandside: input.airsideLandside ?? null,
        sharedDevicePlayers: input.sharedDevicePlayers ?? null,
        sharedDeviceScreens: input.sharedDeviceScreens ?? null,
        // AA3a — site/requirement fields (descriptive; feed the selection rules, not pricing).
        requiresAndroid: input.requiresAndroid ?? null,
        maxDepthMm: input.maxDepthMm ?? null,
        needsPc: input.needsPc ?? null,
        needsHardDrive: input.needsHardDrive ?? null,
        // Intake form v2 — LCD screen-level requirement/preference fields.
        brightnessNits: input.brightnessNits ?? null,
        dutyCycle: input.dutyCycle ?? null,
        preferredBrand: input.preferredBrand ?? null,
        priceScreenMediaplayer: priceScreenMediaplayer.toString(),
        priceBracketShroud: priceBracketShroud.toString(),
        priceServices: priceServices.toString(),
        priceTotal: priceTotal.toString(),
        items: {
          deleteMany: {},
          create: resolved.map((r) => ({
            displayId: r.displayId ?? null,
            itemType: r.itemType,
            description: r.description,
            qty: r.qty,
            unitCost: r.unitCost.toString(),
            unitSell: r.unitSell.toString(),
            discountPct: keptLcdDiscounts.get(lcdLineKey(r.itemType, r.description)) ?? null,
          })),
        },
      },
      include: { items: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'update',
      entityTable: 'quote_lcd_screens',
      entityId: screenId,
      changes: [{ field: 'price_total', oldValue: dec(screen.priceTotal), newValue: row.priceTotal?.toString() ?? null }],
    });
    return row;
  });

  await recomputeQuote(userId, quoteId);
  return updated;
};

/**
 * Price and persist an LCD screen as the LCD-1 questionnaire — a set of qty-priced line items
 * across the sheet's sections (Display, Mediaplayer & Peripherals, Bracket & Shroud,
 * Configuration/Installation, Seen Labour, Location Fees). Faithful to the workbook:
 *
 * - **Catalog items** (rows carrying `displayId`) resolve their cost+sell SERVER-SIDE from
 *   `display_catalog` (authoritative point-in-time snapshot), never trusting client-sent prices.
 *   Cost = `total_cost` (LCDRef col 8); manual/fixed rows (no `displayId`) use the client-sent
 *   `unitCost`/`unitSell` (e.g. Parking 50, Travel 75).
 * - **Fixed margin** (Reference Data F12 = `lcd_margin`): the workbook derives the screen total as
 *   `G54 = ROUND(totalCost/(1−margin), -1)`. We push that margin down to each line so the per-item
 *   `unitSell = round(cost/(1−margin))` and `priceTotal = round(Σ extendedSell, -1)` — i.e. the sum
 *   of line sells equals the grossed-up total, so the quote rollup (which sums line sells) and this
 *   total never drift. A manual row that already carries a `unitSell` keeps it (an explicit price);
 *   otherwise sell is computed from cost.
 * - **Out-of-hours uplift (F31) — a labour-cost calc:** when Service Hours ≠ "Business Hours", the
 *   install labour HOURS (install-line cost ÷ `install_hourly_cost`, $95/hr; site-attendance excluded —
 *   the workbook divides it by /135 and leaves it out of SUM(K28:K29)) are charged at the out-of-hours
 *   uplift rate (`out_of_hours_rate_cost` $50/hr cost, `out_of_hours_rate_sell` $80/hr sell — LCDRef r471).
 *
 * Subtotals are persisted into `priceScreenMediaplayer` (display+mediaplayer sells),
 * `priceBracketShroud` (bracket sells) and `priceServices` (install+labour+location sells).
 */
export const addLcdScreen = async (userId: bigint, quoteId: bigint, input: LcdScreenInput) => {
  const quote = await getQuote(quoteId);
  const { resolved, priceScreenMediaplayer, priceBracketShroud, priceServices, priceTotal } =
    await computeLcdScreenPricing(input, (await resolveHourlyUplift(quote)).rate);

  const screen = await prisma.$transaction(async (tx) => {
    const maxOrder = await tx.quoteLcdScreen.aggregate({ where: { quoteId }, _max: { sortOrder: true } });
    const screen = await tx.quoteLcdScreen.create({
      data: {
        quoteId,
        sortOrder: (maxOrder._max.sortOrder ?? -1) + 1,
        screenName: input.screenName ?? null,
        orientation: input.orientation ?? null,
        displayId: input.displayId ? BigInt(input.displayId) : null,
        installMethodId: input.installMethodId ? BigInt(input.installMethodId) : null,
        serviceHoursId: input.serviceHoursId ? BigInt(input.serviceHoursId) : null,
        warrantyId: input.warrantyId ? BigInt(input.warrantyId) : null,
        recessDepthMm: input.recessDepthMm ?? null,
        sunExposure: input.sunExposure ?? null,
        wallSubstrate: input.wallSubstrate ?? null,
        controllerLocation: input.controllerLocation ?? null,
        spaceAroundScreenMm: input.spaceAroundScreenMm ?? null,
        spaceTopMm: input.spaceTopMm ?? null,
        spaceBottomMm: input.spaceBottomMm ?? null,
        spaceLeftMm: input.spaceLeftMm ?? null,
        spaceRightMm: input.spaceRightMm ?? null,
        airsideLandside: input.airsideLandside ?? null,
        sharedDevicePlayers: input.sharedDevicePlayers ?? null,
        sharedDeviceScreens: input.sharedDeviceScreens ?? null,
        // AA3a — site/requirement fields (descriptive; feed the selection rules, not pricing).
        requiresAndroid: input.requiresAndroid ?? null,
        maxDepthMm: input.maxDepthMm ?? null,
        needsPc: input.needsPc ?? null,
        needsHardDrive: input.needsHardDrive ?? null,
        // Intake form v2 — LCD screen-level requirement/preference fields.
        brightnessNits: input.brightnessNits ?? null,
        dutyCycle: input.dutyCycle ?? null,
        preferredBrand: input.preferredBrand ?? null,
        priceScreenMediaplayer: priceScreenMediaplayer.toString(),
        priceBracketShroud: priceBracketShroud.toString(),
        priceServices: priceServices.toString(),
        priceTotal: priceTotal.toString(),
        items: {
          create: resolved.map((r) => ({
            displayId: r.displayId ?? null,
            itemType: r.itemType,
            description: r.description,
            qty: r.qty,
            unitCost: r.unitCost.toString(),
            unitSell: r.unitSell.toString(),
          })),
        },
      },
      include: { items: true },
    });
    await recordAudit(tx, {
      quoteId,
      userId,
      action: 'create',
      entityTable: 'quote_lcd_screens',
      entityId: screen.id,
      changes: [{ field: 'price_total', oldValue: null, newValue: screen.priceTotal?.toString() ?? null }],
    });
    return screen;
  });

  await recomputeQuote(userId, quoteId);
  return screen;
};

/** Generic licence line. */
export const addLicence = async (
  userId: bigint,
  quoteId: bigint,
  input: { licenceComponentId?: number; screenType: 'LCD' | 'LED'; tier: 'low' | 'high'; qty: number; isInteractive: boolean },
) => {
  await getQuote(quoteId);
  const licence = await prisma.$transaction(async (tx) => {
    const licence = await tx.quoteLicence.create({
      data: {
        quoteId,
        licenceComponentId: input.licenceComponentId ? BigInt(input.licenceComponentId) : null,
        screenType: input.screenType,
        tier: input.tier,
        qty: input.qty,
        isInteractive: input.isInteractive,
      },
    });
    await recordAudit(tx, { quoteId, userId, action: 'create', entityTable: 'quote_licences', entityId: licence.id });
    return licence;
  });
  await recomputeQuote(userId, quoteId);
  return licence;
};

export const deleteLicence = async (userId: bigint, quoteId: bigint, licenceId: bigint) => {
  const licence = await prisma.quoteLicence.findFirst({ where: { id: licenceId, quoteId } });
  if (!licence) throw notFound('licence', licenceId.toString());
  await prisma.$transaction(async (tx) => {
    await tx.quoteLicence.delete({ where: { id: licenceId } });
    await recordAudit(tx, { quoteId, userId, action: 'delete', entityTable: 'quote_licences', entityId: licenceId });
  });
  await recomputeQuote(userId, quoteId);
};

export { dec };

/**
 * Feedback #2 — the site postcode / location sets the regional labour uplift, which is priced into
 * each screen when it is saved. When either changes on the quote, re-price every screen so the new
 * uplift applies (each through its normal re-edit path, which keeps per-line discounts).
 */
export const repriceScreensForSite = async (userId: bigint, quoteId: bigint): Promise<void> => {
  const quote = await getQuote(quoteId);
  for (const s of quote.ledScreens) await updateLedScreen(userId, quoteId, s.id, {});
  const num = (v: unknown): number | undefined => (v == null ? undefined : Number(v));
  const str = (v: string | null): string | undefined => v ?? undefined;
  for (const s of quote.lcdScreens) {
    await updateLcdScreen(userId, quoteId, s.id, {
      screenName: str(s.screenName),
      orientation: (s.orientation as 'P' | 'L' | null) ?? undefined,
      displayId: num(s.displayId),
      installMethodId: num(s.installMethodId),
      serviceHoursId: num(s.serviceHoursId),
      warrantyId: num(s.warrantyId),
      recessDepthMm: num(s.recessDepthMm),
      sunExposure: str(s.sunExposure),
      wallSubstrate: str(s.wallSubstrate),
      controllerLocation: str(s.controllerLocation),
      spaceAroundScreenMm: num(s.spaceAroundScreenMm),
      spaceTopMm: num(s.spaceTopMm),
      spaceBottomMm: num(s.spaceBottomMm),
      spaceLeftMm: num(s.spaceLeftMm),
      spaceRightMm: num(s.spaceRightMm),
      airsideLandside: str(s.airsideLandside),
      sharedDevicePlayers: num(s.sharedDevicePlayers),
      sharedDeviceScreens: num(s.sharedDeviceScreens),
      requiresAndroid: s.requiresAndroid ?? undefined,
      maxDepthMm: num(s.maxDepthMm),
      needsPc: s.needsPc ?? undefined,
      needsHardDrive: s.needsHardDrive ?? undefined,
      brightnessNits: num(s.brightnessNits),
      dutyCycle: str(s.dutyCycle),
      preferredBrand: str(s.preferredBrand),
      items: s.items.map((i) => ({
        displayId: num(i.displayId),
        itemType: i.itemType as LcdScreenInput['items'][number]['itemType'],
        description: str(i.description),
        qty: Number(i.qty),
        unitCost: i.unitCost != null ? i.unitCost.toString() : undefined,
        unitSell: i.unitSell != null ? i.unitSell.toString() : undefined,
      })),
    });
  }
};
