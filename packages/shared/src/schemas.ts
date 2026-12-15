import { z } from 'zod';
import {
  CURRENCY_CODES,
  DISCOUNT_MODES,
  DISCOUNT_SCOPES,
  LED_COMPONENT_TYPES,
  LICENCE_TIERS,
  ORIENTATIONS,
  QUOTE_STATUSES,
  RISK_CATEGORIES,
  RISK_SEVERITIES,
  REVIEW_DECISIONS,
  REVIEW_STAGES,
  SCREEN_TYPES,
  THEMES,
} from './enums.js';

/** A monetary value accepted from clients: number or numeric string, normalised to a string. */
export const moneySchema = z
  .union([z.number(), z.string()])
  .refine((v) => v !== '' && !Number.isNaN(Number(v)), { message: 'must be a numeric value' })
  .transform((v) => String(v));

export const idSchema = z.coerce.number().int().positive();

/** Positive integer quantity (defaults to 1). */
export const qtySchema = z.coerce.number().int().positive().default(1);

// ─── Quote header ────────────────────────────────────────────────────────────
export const createQuoteSchema = z.object({
  jobReference: z.string().min(1).max(64),
  clientId: idSchema.optional(),
  locationId: idSchema.optional(),
  currencyCode: z.enum(CURRENCY_CODES).default('AUD'),
  resellerMarkup: z.coerce.number().min(0).max(10).default(0),
  validUntil: z.coerce.date().optional(),
  requestedShippingDate: z.coerce.date().optional(),
  /** Quote-level discount override (U0), fraction 0..1; wins over the client/system default. Not yet applied to pricing. */
  discountPct: z.coerce.number().min(0).max(1).optional(),
  /** Where the discount applies (U5): one-off upfront concession (default) vs every renewal. */
  discountScope: z.enum(DISCOUNT_SCOPES).default('one_off'),
  /** Manager justification note for the quote discount — required above the note threshold (5%). */
  discountNote: z.string().max(500).optional(),
  /** Quote-wide PI capture (U0). */
  siteAddress: z.string().max(500).optional(),
  /** Site postcode — picks a postcode-specific hourly uplift (regional_uplifts) over the location's. */
  sitePostcode: z.string().trim().max(10).optional(),
  projectNotes: z.string().max(2000).optional(),
  /** AA1 — site/context intake fields (one-per-quote site details from the intake questionnaire). */
  endCustomer: z.string().max(200).optional(),
  airsideLandside: z.string().max(20).optional(),
  powerDataAvailable: z.string().max(20).optional(),
  windowFacing: z.boolean().optional(),
  /** AA5 — software/hardware dependency intake fields (Group E). Descriptive; no pricing impact. */
  mediaPlayerSupply: z.string().max(50).optional(),
  storeSizeSqm: z.coerce.number().nonnegative().optional(),
  customContentCuration: z.boolean().optional(),
  pcRequired: z.boolean().optional(),
  hardDriveRequired: z.boolean().optional(),
  /** AA6a — commercial intake fields (Group F). Descriptive/advisory; no pricing impact. */
  priceSensitivity: z.enum(['budget', 'balanced', 'premium']).optional(),
  budgetAud: z.coerce.number().nonnegative().optional(),
  tenureMonths: z.coerce.number().int().nonnegative().optional(),
  clientMustHaves: z.string().max(2000).optional(),
  needsSolutionsEngineer: z.boolean().optional(),
  // Intake form v2 — quote-level fields from the intake questionnaire V0.2.
  /** Account exec / owner for the quote (free text). */
  accountExec: z.string().max(200).optional(),
  /** Space around the screen (mm) — determines if an articulated bracket is needed. */
  /** Viewer users this quote is shared with (they can read only quotes assigned to them). */
  viewerUserIds: z.array(idSchema).optional(),
});
export type CreateQuoteInput = z.infer<typeof createQuoteSchema>;

export const updateQuoteSchema = createQuoteSchema.partial().extend({
  // Nullable on update so the editor can *clear* a client/location (the service sets the FK to null).
  clientId: idSchema.nullish(),
  locationId: idSchema.nullish(),
  // Nullable on update so the editor can clear the discount/PI fields (U0).
  discountPct: z.coerce.number().min(0).max(1).nullish(),
  /** Discount scope (U5); optional on update. */
  discountScope: z.enum(DISCOUNT_SCOPES).optional(),
  /** Per-quote discount mode (V2): how per-line discounts fold with the quote/client discount. */
  discountMode: z.enum(DISCOUNT_MODES).optional(),
  /** Discount justification note (nullish on update so it can be cleared). */
  discountNote: z.string().max(500).nullish(),
  siteAddress: z.string().max(500).nullish(),
  sitePostcode: z.string().trim().max(10).nullish(),
  projectNotes: z.string().max(2000).nullish(),
  /** AA1 — site/context intake fields (nullish on update so they can be cleared). */
  endCustomer: z.string().max(200).nullish(),
  airsideLandside: z.string().max(20).nullish(),
  powerDataAvailable: z.string().max(20).nullish(),
  windowFacing: z.boolean().nullish(),
  /** AA5 — software/hardware dependency intake fields (nullish on update so they can be cleared). */
  mediaPlayerSupply: z.string().max(50).nullish(),
  storeSizeSqm: z.coerce.number().nonnegative().nullish(),
  customContentCuration: z.boolean().nullish(),
  pcRequired: z.boolean().nullish(),
  hardDriveRequired: z.boolean().nullish(),
  /** AA6a — commercial intake fields (nullish on update so they can be cleared). */
  priceSensitivity: z.enum(['budget', 'balanced', 'premium']).nullish(),
  budgetAud: z.coerce.number().nonnegative().nullish(),
  tenureMonths: z.coerce.number().int().nonnegative().nullish(),
  clientMustHaves: z.string().max(2000).nullish(),
  needsSolutionsEngineer: z.boolean().nullish(),
  // Intake form v2 — quote-level fields (nullish on update so they can be cleared).
  accountExec: z.string().max(200).nullish(),
  /** Optimistic-locking token from the last read; a mismatch is a 409 conflict (P1-05.2). */
  expectedVersion: z.coerce.number().int().nonnegative().optional(),
});
export type UpdateQuoteInput = z.infer<typeof updateQuoteSchema>;

export const changeStatusSchema = z.object({
  status: z.enum(QUOTE_STATUSES),
  reason: z.string().max(500).optional(),
});

/**
 * Record a two-stage review decision (T1 / BR-001). A `technical` or `commercial` reviewer either
 * approves (advancing the workflow) or rejects (kicking the quote back) with an optional comment.
 */
export const recordReviewSchema = z.object({
  stage: z.enum(REVIEW_STAGES),
  decision: z.enum(REVIEW_DECISIONS),
  comment: z.string().max(2000).optional(),
});
export type RecordReviewInput = z.infer<typeof recordReviewSchema>;

/**
 * Query for GET /quotes (the management dashboard, P1-19d.1). `?archived=true` shows the archived
 * view instead of active quotes (P1-05.1); the remaining params are optional server-side filters
 * composed alongside the per-user scope: `status` (one of QUOTE_STATUSES), `clientId`, a `q`
 * case-insensitive substring on jobReference, and a `from`/`to` createdAt date range.
 */
export const listQuotesQuerySchema = z.object({
  archived: z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .transform((v) => v === true || v === 'true')
    .optional(),
  status: z.enum(QUOTE_STATUSES).optional(),
  clientId: idSchema.optional(),
  q: z.string().trim().min(1).max(64).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
export type ListQuotesQuery = z.infer<typeof listQuotesQuerySchema>;

// ─── LED screen config (the LED-1 questionnaire) ──────────────────────────────
export const ledComponentSchema = z
  .object({
    componentType: z.enum(LED_COMPONENT_TYPES),
    controllerId: idSchema.optional(),
    ledPeripheralId: idSchema.optional(),
    mediaplayerId: idSchema.optional(),
    peripheralId: idSchema.optional(),
    qty: qtySchema,
  })
  .refine(
    (c) =>
      [c.controllerId, c.ledPeripheralId, c.mediaplayerId, c.peripheralId].filter(
        (x) => x !== undefined,
      ).length === 1,
    { message: 'exactly one component reference must be set' },
  );

export const ledIntakeSchema = z.object({
  environment: z.enum(['Indoor', 'Outdoor']).optional(),
  priority: z.enum(['Value', 'Quality']).optional(),
  use: z.enum(['Digital poster or retail display', 'Directory board', 'Information display (computer monitor)']).optional(),
  curved: z.enum(['Yes', 'No']).optional(),
  transparent: z.enum(['Yes', 'No']).optional(),
  indoorLocation: z.enum(['On a wall', 'Behind Window', 'On a fixture', 'Hanging', 'On a ceiling']).optional(),
  smallDimension: z.enum(['Yes', 'No']).optional(),
  underOneAndHalfSqm: z.enum(['Yes', 'No']).optional(),
  exact169: z.enum(['Yes', 'No']).optional(),
  doubleSided: z.enum(['Yes', 'No']).optional(),
  directSunlight: z.enum(['Yes', 'No']).optional(),
  highAmbientLight: z.enum(['Yes', 'No']).optional(),
  canSetBack: z.enum(['Yes', 'No']).optional(),
  convexCorner: z.enum(['Yes', 'No']).optional(),
  viewingIndoor: z.enum(['Less than 1 metre', '1 to 2 metres', '2 to 3 metres', 'More than 3 metres']).optional(),
  damageRisk: z.enum(['Yes', 'No']).optional(),
  outdoorLocation: z.enum(['On wall (Front Service)', 'On wall (Rear Service)', 'Freestanding (Rear Service)']).optional(),
  serviceAccess: z.enum(['Front', 'Rear']).optional(),
  viewingOutdoor: z.enum(['Up to 2 metres', '2 to 3 metres', '3 to 8 metres', '8 to 20 metres', 'More than 20 metres']).optional(),
  sizeBand: z.enum(['Less than 4 sqm', '4 to 10 sqm', 'More than 10 sqm']).optional(),
  hardToService: z.enum(['Yes', 'No']).optional(),
  highAvailability: z.enum(['Yes', 'No']).optional(),
  elevatedSun: z.enum(['Yes', 'No']).optional(),
  snowIce: z.enum(['Yes', 'No']).optional(),
  saltAir: z.enum(['Yes', 'No']).optional(),
  photogenic: z.enum(['Yes', 'No']).optional(),
});
export type LedIntakeInput = z.infer<typeof ledIntakeSchema>;

export const ledScreenSchema = z.object({
  screenName: z.string().max(120).optional(),
  ledProductId: idSchema.optional(),
  qty: qtySchema,
  // Openings are NOT whole millimetres: real cabinets can be 337.5mm, so a requested size may be
  // fractional too. Integers still pass — this only widens what is accepted.
  desiredWidthMm: z.coerce.number().positive().optional(),
  desiredHeightMm: z.coerce.number().positive().optional(),
  rotateCabinets: z.boolean().default(false),
  /** Feedback #46 / #22 / #50 — requirements the screen was chosen with (kept for re-edit; not priced). */
  // #72 — any admin-named service type ("Hanging front", "Rear stick"…); the wording decides front / rear.
  serviceType: z.string().trim().max(40).optional(),
  moduleType: z.enum(['any', 'smd', 'gob', 'cob', 'transparent']).optional(),
  allowCutCabinets: z.boolean().optional(),
  /** AA1 — recess/cavity depth in mm (site-prep detail; descriptive, not priced). */
  recessDepthMm: z.coerce.number().int().nonnegative().optional(),
  /** AA1 — sun exposure at this screen's position: None / Indirect / Direct (descriptive, not priced). */
  sunExposure: z.string().max(20).optional(),
  /** AA1 — what this screen mounts to (e.g. plasterboard, brick, concrete); drives the fixing method. */
  wallSubstrate: z.string().max(200).optional(),
  /** AA1 — where this screen's controller / media-player lives (free text). */
  controllerLocation: z.string().max(200).optional(),
  /** Space around this screen (mm) — determines whether an articulated bracket is needed. */
  spaceAroundScreenMm: z.coerce.number().int().nonnegative().optional(),
  /** Feedback #37 — space per side (mm) when the sides differ. */
  spaceTopMm: z.coerce.number().int().nonnegative().optional(),
  spaceBottomMm: z.coerce.number().int().nonnegative().optional(),
  spaceLeftMm: z.coerce.number().int().nonnegative().optional(),
  spaceRightMm: z.coerce.number().int().nonnegative().optional(),
  /** Feedback #6 — airside / landside for this screen. */
  airsideLandside: z.string().max(20).optional(),
  /** AA5 — shared-device ratio for this screen: N players per M screens. */
  sharedDevicePlayers: z.coerce.number().int().nonnegative().optional(),
  sharedDeviceScreens: z.coerce.number().int().nonnegative().optional(),
  orientation: z.enum(ORIENTATIONS).optional(),
  aspectRatioId: idSchema.optional(),
  backCover: z.boolean().default(false),
  frameNote: z.string().max(500).optional(),
  serviceDescriptionSuffix: z.string().max(500).optional(),
  // AA2 — content ratio + supplier + flatness (content ratio also feeds a validation rule).
  contentRatio: z.string().max(40).optional(),
  contentSupplier: z.string().max(120).optional(),
  flatnessRequired: z.boolean().optional(),
  gobId: idSchema.optional(),
  // AA4 — protective/gold coating (priced by area) + high-resolution supply upgrade (uplift %).
  coatingId: idSchema.optional(),
  highResolution: z.boolean().optional(),
  frameId: idSchema.optional(),
  trimId: idSchema.optional(),
  hangingBarId: idSchema.optional(),
  engineeringId: idSchema.optional(),
  installMethodId: idSchema.optional(),
  /** Manual install labour hours; omit/null to derive them from the geometry + options. */
  labourHoursOverride: z.coerce.number().nonnegative().max(2000).nullish(),
  /** One controller serves every unit of this screen row — charge it once, not per unit. */
  sharedController: z.boolean().optional(),
  freightOptionId: idSchema.optional(),
  warrantyId: idSchema.optional(),
  serviceHoursId: idSchema.optional(),
  accessEquipmentId: idSchema.optional(),
  marginOverride: z.coerce.number().min(0).max(0.99).optional(),
  intakeAnswers: z.record(z.unknown()).nullish(),
  components: z.array(ledComponentSchema).default([]),
});
export type LedScreenInput = z.infer<typeof ledScreenSchema>;

/**
 * New flow, "Choose the screen" (feedback #27): price candidate builds with everything already chosen
 * for the screen (freight, metalwork, installation, extras) — nothing is saved. Each candidate swaps
 * in its own product, rotation and pixel-count controller.
 */
export const ledCandidatePriceSchema = z.object({
  screen: ledScreenSchema,
  candidates: z
    .array(
      z.object({
        productId: idSchema,
        rotated: z.boolean().default(false),
        controllerId: idSchema.nullish(),
        controllerCount: z.coerce.number().int().positive().optional(),
      }),
    )
    .min(1)
    .max(60),
});
export type LedCandidatePriceInput = z.infer<typeof ledCandidatePriceSchema>;

/**
 * Patch an EXISTING LED screen's secondary options / services (U0). The product + geometry
 * (ledProductId, desiredWidth/HeightMm, rotateCabinets, components, orientation, aspectRatio) are
 * finalised when the screen is added and are NOT editable here — this is the "edit trim/frame/etc."
 * second form. Every field is optional; `null` clears the FK / note. Re-prices the screen.
 */
export const updateLedScreenSchema = z.object({
  gobId: idSchema.nullish(),
  coatingId: idSchema.nullish(),
  highResolution: z.boolean().nullish(),
  frameId: idSchema.nullish(),
  trimId: idSchema.nullish(),
  hangingBarId: idSchema.nullish(),
  engineeringId: idSchema.nullish(),
  installMethodId: idSchema.nullish(),
  labourHoursOverride: z.coerce.number().nonnegative().max(2000).nullish(),
  sharedController: z.boolean().nullish(),
  freightOptionId: idSchema.nullish(),
  warrantyId: idSchema.nullish(),
  serviceHoursId: idSchema.nullish(),
  accessEquipmentId: idSchema.nullish(),
  backCover: z.boolean().optional(),
  frameNote: z.string().max(500).nullish(),
  serviceDescriptionSuffix: z.string().max(500).nullish(),
  marginOverride: z.coerce.number().min(0).max(0.99).nullish(),
});
export type UpdateLedScreenInput = z.infer<typeof updateLedScreenSchema>;

// ─── LCD screen config (the LCD-1 questionnaire) ──────────────────────────────
export const lcdItemSchema = z.object({
  displayId: idSchema.optional(),
  itemType: z.enum(['display', 'mediaplayer', 'bracket', 'install', 'labour', 'location_fee', 'warranty']),
  description: z.string().max(200).optional(),
  qty: qtySchema,
  unitCost: moneySchema.optional(),
  unitSell: moneySchema.optional(),
});

export const lcdScreenSchema = z.object({
  screenName: z.string().max(120).optional(),
  orientation: z.enum(['P', 'L']).optional(),
  displayId: idSchema.optional(),
  installMethodId: idSchema.optional(),
  serviceHoursId: idSchema.optional(),
  warrantyId: idSchema.optional(),
  /** AA1 — recess/cavity depth in mm (site-prep detail; descriptive, not priced). */
  recessDepthMm: z.coerce.number().int().nonnegative().optional(),
  /** AA1 — sun exposure at this screen's position: None / Indirect / Direct (descriptive, not priced). */
  sunExposure: z.string().max(20).optional(),
  /** AA1 — what this screen mounts to (e.g. plasterboard, brick, concrete); drives the fixing method. */
  wallSubstrate: z.string().max(200).optional(),
  /** AA1 — where this screen's controller / media-player lives (free text). */
  controllerLocation: z.string().max(200).optional(),
  /** Space around this screen (mm) — determines whether an articulated bracket is needed. */
  spaceAroundScreenMm: z.coerce.number().int().nonnegative().optional(),
  /** Feedback #37 — space per side (mm) when the sides differ. */
  spaceTopMm: z.coerce.number().int().nonnegative().optional(),
  spaceBottomMm: z.coerce.number().int().nonnegative().optional(),
  spaceLeftMm: z.coerce.number().int().nonnegative().optional(),
  spaceRightMm: z.coerce.number().int().nonnegative().optional(),
  /** Feedback #6 — airside / landside for this screen. */
  airsideLandside: z.string().max(20).optional(),
  /** AA5 — shared-device ratio for this screen: N players per M screens. */
  sharedDevicePlayers: z.coerce.number().int().nonnegative().optional(),
  sharedDeviceScreens: z.coerce.number().int().nonnegative().optional(),
  // ─── AA3a — site/requirement fields feeding the LCD selection rules (all optional) ───
  requiresAndroid: z.boolean().optional(),
  maxDepthMm: z.coerce.number().int().nonnegative().optional(),
  needsPc: z.boolean().optional(),
  needsHardDrive: z.boolean().optional(),
  // Intake form v2 — LCD screen-level fields from the intake questionnaire V0.2.
  /** Minimum display brightness requirement (nits) — captured for product selection. */
  brightnessNits: z.coerce.number().int().nonnegative().optional(),
  /** Operating hours / duty cycle (e.g. "Business hours (16/7)", "24/7"). */
  dutyCycle: z.string().max(100).optional(),
  /** Brand preference for the display (e.g. Samsung, Philips, Hisense, LG). */
  preferredBrand: z.string().max(100).optional(),
  items: z.array(lcdItemSchema).default([]),
});
export type LcdScreenInput = z.infer<typeof lcdScreenSchema>;

// ─── Screen management (duplicate / reorder / per-screen qty) — P1-14 ─────────
/** Reorder screens: the full set of screen ids in their new order. */
export const reorderScreensSchema = z.object({
  orderedIds: z.array(z.coerce.number().int().positive()).min(1),
});
export type ReorderScreensInput = z.infer<typeof reorderScreensSchema>;

/** Patch a single screen's quantity (positive integer; 0/negative rejected). */
export const screenQtySchema = z.object({
  qty: z.coerce.number().int().positive(),
});
export type ScreenQtyInput = z.infer<typeof screenQtySchema>;

// ─── Manual price overrides (P1-17) ───────────────────────────────────────────
/** Override target kinds. Open-ended by design; only 'led_screen_price' is wired today. */
export const OVERRIDE_TARGET_TYPES = ['led_screen_price'] as const;
export type OverrideTargetType = (typeof OVERRIDE_TARGET_TYPES)[number];

/**
 * Set a manual override on a computed field. `value` must be a finite, non-negative number
 * (negative/NaN rejected at validation → 400). A value that lowers margin is allowed but warned.
 */
export const setOverrideSchema = z.object({
  targetType: z.enum(OVERRIDE_TARGET_TYPES).default('led_screen_price'),
  targetId: z.coerce.bigint(),
  value: z.coerce.number().refine((v) => Number.isFinite(v) && v >= 0, {
    message: 'Override value must be a finite, non-negative number',
  }),
  reason: z.string().max(500).optional(),
});
export type SetOverrideInput = z.infer<typeof setOverrideSchema>;

/**
 * Set/clear a per-line discount (V2) on a LED cost-breakdown line or an LCD item. `discountPct` is a
 * fraction 0..1 (nullable → clears the discount). Reduces that line's sell in the rollup + margin.
 */
export const lineDiscountSchema = z.object({
  discountPct: z.coerce.number().min(0).max(1).nullable(),
});
export type LineDiscountInput = z.infer<typeof lineDiscountSchema>;

/**
 * Feedback #44 — fixed $ adjustments to one element of a screen's price (e.g. metalwork −500).
 * Keys match the Review summary columns; a null or 0 value clears that element's adjustment.
 */
export const ELEMENT_KEYS = ['screen', 'freight', 'frame', 'labour', 'mediaplayer', 'other'] as const;
export type ElementKey = (typeof ELEMENT_KEYS)[number];
export const elementAdjustmentsSchema = z.object({
  adjustments: z.record(z.enum(ELEMENT_KEYS), z.number().finite().min(-10_000_000).max(10_000_000).nullable()),
});
export type ElementAdjustmentsInput = z.infer<typeof elementAdjustmentsSchema>;

// ─── Simple quote line collections (skippable wizard steps) ───────────────────
const refQty = (key: string) =>
  z.object({ [key]: idSchema, qty: qtySchema } as Record<string, z.ZodTypeAny>);

export const quoteMediaplayerSchema = refQty('mediaplayerId');
export const quotePeripheralSchema = refQty('peripheralId');
export const quoteManufacturedSchema = refQty('productId');
export const quoteAudioSchema = refQty('audioProductId');
export const quoteSoftwareSchema = refQty('softwareActivityId');

export const quoteMusicSchema = z.object({ musicServiceId: idSchema, qty: qtySchema });
export const quoteHypervsnSchema = z.object({
  hypervsnProductId: idSchema,
  qty: qtySchema,
  rateCard: z.enum(['aud', 'reseller_aud', 'nzd', 'reseller_nzd']).default('aud'),
});

// ─── Proposal text (assumptions / exclusions / T&Cs) — P1-18.2 ────────────────
/** A single proposal-text line; `kind` groups it in the PDF. */
export const TERM_KINDS = ['assumption', 'exclusion', 'term'] as const;
export type TermKind = (typeof TERM_KINDS)[number];

/** The full ordered set of proposal-text lines; seq is derived from the array index on save. */
export const quoteTermsSchema = z.object({
  terms: z.array(
    z.object({
      kind: z.enum(TERM_KINDS),
      text: z.string().min(1).max(2000),
    }),
  ),
});
export type QuoteTermsInput = z.infer<typeof quoteTermsSchema>;

// ─── Manual assumptions & risks register (T4 / FR-038–041, FR-095) ────────────
/**
 * The full ordered set of manually-captured risks; seq is derived from the array index on save.
 * Assumptions reuse the proposal-text terms (kind=assumption) — this is the risks half.
 */
export const quoteRisksSchema = z.object({
  risks: z.array(
    z.object({
      category: z.enum(RISK_CATEGORIES),
      description: z.string().min(1).max(1000),
      severity: z.enum(RISK_SEVERITIES),
      mitigation: z.string().max(1000).optional(),
    }),
  ),
});
export type QuoteRisksInput = z.infer<typeof quoteRisksSchema>;

export const quoteLicenceSchema = z.object({
  licenceComponentId: idSchema.optional(),
  screenType: z.enum(SCREEN_TYPES),
  tier: z.enum(LICENCE_TIERS),
  qty: qtySchema,
  isInteractive: z.boolean().default(false),
});

// ─── Auth ─────────────────────────────────────────────────────────────────────
export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginInput = z.infer<typeof loginSchema>;

// Self-service profile update (PATCH /auth/me) — currently just the UI theme preference.
export const updateMeSchema = z.object({
  themePreference: z.enum(THEMES),
});
export type UpdateMeInput = z.infer<typeof updateMeSchema>;
