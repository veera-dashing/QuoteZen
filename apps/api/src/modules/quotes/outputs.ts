import {
  buildLcdOrderList,
  describeLcdScreen,
  describeLedScreen,
  genericDisplayDescription,
  resolveScreenRatio,
  type ScreenRatioRow,
} from '@quotezen/calc';
import { prisma } from '@quotezen/db';
import type { QuoteWithChildren } from './repository.js';
import { elementAdjustments } from './service.js';

/** Load the screen-ratio lookup so descriptions can use the named ratio (e.g. 9:16) not raw gcd. */
export const loadRatios = async (): Promise<ScreenRatioRow[]> =>
  (await prisma.screenRatio.findMany()).map((r) => ({
    minValue: Number(r.minValue),
    maxValue: Number(r.maxValue),
    ratioLabel: r.ratioLabel,
  }));

/**
 * Quote outputs (P1-18): auto descriptions, procurement BOM/PI, solution summary, PM handoff.
 * All derived deterministically from the committed quote so the narrative matches the configuration
 * (BR-093). Raw cost is gated by `showCost` (BR-081).
 */

export const DEFAULT_ASSUMPTIONS = [
  'Pricing is based on the screen configuration and site information available at the time of quoting.',
  'Site is ready for installation (power and data provided by others to the agreed locations).',
  'Installation during standard business hours unless otherwise stated.',
  'Spares are included at the configured percentage of the LED supply.',
];

export const DEFAULT_EXCLUSIONS = [
  'Engineering certification unless explicitly listed.',
  'Traffic management, barricading and permits.',
  'Builders works, structural reinforcement and making good.',
  'Content creation and ongoing content management.',
];

export const DEFAULT_TERMS = [
  'All prices are ex-GST and in the quoted currency.',
  'Quote valid for 14 days from the issue date.',
  'Equipment prices are firm for the described solution; changes may affect price.',
  'Warranty is as stated per screen; onsite support subject to a support agreement.',
];

const dec = (v: { toString(): string } | null | undefined): string => (v ? v.toString() : '0');

/** Reduce a width:height to a simple ratio label via GCD (e.g. 1920×1080 → "16:9"). */
const aspectRatioLabel = (w?: number | null, h?: number | null): string | null => {
  if (!w || !h) return null;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const g = gcd(w, h) || 1;
  return `${Math.round(w / g)}:${Math.round(h / g)}`;
};

export interface ScreenDescription {
  screenId: string;
  type: 'led' | 'lcd';
  description: string;
  /** Install methodology — the workbook Summary's "Services Description" (column C); null when unset. */
  servicesDescription: string | null;
}

/**
 * The workbook Summary "Services Description" (column C = the screen tab's C2 = Install Method & " " &
 * Service description suffix). Our install-method catalogue holds short names ("Wall Mount"), so the
 * sentence is framed around it. Null when the screen has no install method and no suffix.
 */
export const servicesDescription = (installMethod: string | null | undefined, suffix?: string | null): string | null => {
  const method = installMethod?.trim();
  const extra = suffix?.trim();
  if (!method && !extra) return null;
  const base = method ? `Service estimate based on install (by Seen Technology): ${method}` : 'Service estimate';
  return extra ? `${base} ${extra}` : base;
};

export const buildDescriptions = (
  quote: QuoteWithChildren,
  ratios?: readonly ScreenRatioRow[],
): ScreenDescription[] => {
  const ratioFor = (w?: number | null, h?: number | null): string | null =>
    (ratios && w && h ? resolveScreenRatio(w, h, ratios) : null) ?? aspectRatioLabel(w, h);
  const out: ScreenDescription[] = [];
  for (const s of quote.ledScreens) {
    out.push({
      screenId: s.id.toString(),
      type: 'led',
      description: describeLedScreen({
        productModel: s.ledProduct?.model ?? s.screenName,
        widthMm: s.desiredWidthMm != null ? Number(s.desiredWidthMm) : null,
        heightMm: s.desiredHeightMm != null ? Number(s.desiredHeightMm) : null,
        ratioLabel: ratioFor(
          s.desiredWidthMm != null ? Number(s.desiredWidthMm) : null,
          s.desiredHeightMm != null ? Number(s.desiredHeightMm) : null,
        ),
        pixelPitchMm: s.ledProduct?.pixelPitchH ? Number(s.ledProduct.pixelPitchH) : null,
        resolutionWpx: s.resolutionWpx,
        resolutionHpx: s.resolutionHpx,
        serviceAccess: s.serviceAccess ?? s.ledProduct?.serviceAccess ?? null,
        warrantyName: s.warranty?.name ?? null,
        locationName: quote.location?.name ?? null,
        qty: s.qty,
        // AA4 — coating + high-resolution surfaced in the narrative when set.
        coatingName: s.coating?.name ?? null,
        highResolution: s.highResolution ?? null,
      }),
      servicesDescription: servicesDescription(s.installMethod?.name, s.serviceDescriptionSuffix),
    });
  }
  for (const s of quote.lcdScreens) {
    out.push({
      screenId: s.id.toString(),
      type: 'lcd',
      description: describeLcdScreen({
        // Feedback #60 — the client sees a generic description (size, resolution, brightness, hours),
        // not the model number; the model stays on the order list / BOM / PM handoff.
        model: lcdClientHead(s),
        warrantyName: s.warranty?.name ?? null,
        locationName: quote.location?.name ?? null,
        orientation: (s.orientation as 'L' | 'P' | null) ?? null,
        externalMediaplayers: lcdExternalMediaplayers(s),
        componentDescriptions: lcdComponentDescriptions(s),
      }),
      servicesDescription: servicesDescription(s.installMethod?.name),
    });
  }
  return out;
};

type LcdScreen = QuoteWithChildren['lcdScreens'][number];

/**
 * Feedback #59 — the metalwork on an LED screen, for the quote PDF: the PRICED frame / back cover /
 * trim lines of its cost breakdown (the `frame_trim` bucket, minus GOB, which is coating not
 * metalwork, and minus the $0 "(none)" rows), plus the free-text frame / housing note.
 * e.g. "Frame — Aluminium box frame, Back cover, Trim — Black powder-coat; client to supply wall fixing".
 * Null when the screen has no metalwork.
 */
export const ledMetalworkSummary = (s: QuoteWithChildren['ledScreens'][number]): string | null => {
  const parts = s.costBreakdown
    .filter((l) => l.category === 'frame_trim' && !/^GOB/i.test(l.lineLabel) && Number(l.sell ?? 0) > 0)
    // Frame names in the catalogue can carry client names ("… (Johnny Bigg)"), so the client PDF says
    // just "Frame" until generic frame descriptions exist (#62).
    .map((l) => (/^Frame\b/i.test(l.lineLabel) ? 'Frame' : l.lineLabel));
  const note = s.frameNote?.trim();
  const items = parts.join(', ');
  if (!items && !note) return null;
  return [items, note].filter(Boolean).join('; ');
};

/** The screen's main display: the screen-level link, else its first display line. */
const lcdMainDisplay = (s: LcdScreen) =>
  s.display ?? s.items.find((i) => i.itemType === 'display' && Number(i.qty) > 0 && i.display)?.display ?? null;

/** Feedback #60 — generic display wording for the client text; falls back to the model / screen name. */
const lcdClientHead = (s: LcdScreen): string | null | undefined => {
  const disp = lcdMainDisplay(s);
  return (disp ? genericDisplayDescription({ ...disp, sizeInch: disp.sizeInch?.toString() }) : null) ?? disp?.model ?? s.screenName;
};

/** Item description or its catalog model, for LCD narrative building. */
const lcdItemLabel = (i: LcdScreen['items'][number]): string =>
  (i.description ?? i.display?.model ?? '').trim();

/** External `mediaplayer` item descriptions (qty>0) — empty → the in-built SeenCMP mediaplayer (tab B2). */
const lcdExternalMediaplayers = (s: LcdScreen): string[] =>
  s.items
    .filter((i) => i.itemType === 'mediaplayer' && Number(i.qty) > 0)
    .map(lcdItemLabel)
    .filter((d) => d.length > 0);

/**
 * Feedback #61 — in the CLIENT text a bracket shows its catalogue description (e.g. "Flat Wall
 * Bracket"), maintained in Reference data → Display catalog, instead of its model; brackets with no
 * description yet keep the model. The order list / BOM still use the model.
 */
const lcdClientItemLabel = (i: LcdScreen['items'][number]): string =>
  (i.itemType === 'bracket' && i.display?.description?.trim()) || lcdItemLabel(i);

/** Bracket + install item descriptions worth surfacing in the LCD description (tab B2). */
const lcdComponentDescriptions = (s: LcdScreen): string[] =>
  s.items
    .filter((i) => (i.itemType === 'bracket' || i.itemType === 'install') && Number(i.qty) > 0)
    .map(lcdClientItemLabel)
    .filter((d) => d.length > 0);

/** Order list (tab B56): "N x <display>, N x <bracket>, …" from the screen's display + bracket items. */
export const lcdOrderList = (s: LcdScreen): string =>
  buildLcdOrderList(
    s.items
      .filter((i) => i.itemType === 'display' || i.itemType === 'bracket')
      .map((i) => ({ name: lcdItemLabel(i), qty: Number(i.qty) })),
  );

export interface BomComponent {
  type: string;
  name: string;
  qty: number;
  unitCost: string | null;
  unitSell: string | null;
}
export interface BomScreen {
  screenId: string;
  description: string;
  components: BomComponent[];
  costLines: Array<{ label: string; category: string | null; cost: string | null; sell: string | null }>;
  /** Feedback #44 — fixed $ price adjustments per element (per unit), e.g. { frame: -500 }. */
  adjustments: Record<string, number>;
}

const componentName = (c: QuoteWithChildren['ledScreens'][number]['components'][number]): string =>
  c.controller?.name ??
  c.mediaplayer?.name ??
  c.ledPeripheral?.name ??
  c.peripheral?.name ??
  c.componentType;

/** Procurement-ready BOM/PI (P1-18.3): every auto-included item per screen. */
export const buildBom = (
  quote: QuoteWithChildren,
  showCost: boolean,
  ratios?: readonly ScreenRatioRow[],
): BomScreen[] => {
  const descriptions = new Map(buildDescriptions(quote, ratios).map((d) => [`${d.type}:${d.screenId}`, d.description]));
  return quote.ledScreens.map((s) => ({
    screenId: s.id.toString(),
    description: descriptions.get(`led:${s.id.toString()}`) ?? (s.screenName ?? 'LED screen'),
    components: [
      ...(s.ledProduct ? [{ type: 'led_panel', name: s.ledProduct.model, qty: s.qty, unitCost: null, unitSell: null }] : []),
      ...(s.frame ? [{ type: 'frame', name: s.frame.name, qty: 1, unitCost: showCost ? dec(s.frame.price) : null, unitSell: null }] : []),
      ...(s.gob ? [{ type: 'gob', name: s.gob.name, qty: 1, unitCost: null, unitSell: null }] : []),
      ...s.components.map((c) => ({
        type: c.componentType,
        name: componentName(c),
        qty: c.qty,
        unitCost: showCost ? dec(c.unitCostSnapshot) : null,
        unitSell: dec(c.unitSellSnapshot),
      })),
    ],
    costLines: s.costBreakdown.map((l) => ({
      label: l.lineLabel,
      category: l.category,
      cost: showCost ? dec(l.cost) : null,
      sell: dec(l.sell),
    })),
    adjustments: elementAdjustments(s),
  }));
};

/** Internal "what was quoted and why" (P1-18.4). */
export const buildSolutionSummary = (quote: QuoteWithChildren, showCost: boolean) => ({
  jobReference: quote.jobReference,
  client: quote.client?.name ?? null,
  location: quote.location?.name ?? null,
  currency: quote.currency?.code ?? 'AUD',
  screens: quote.ledScreens.map((s) => ({
    name: s.screenName,
    product: s.ledProduct?.model ?? null,
    dimensionsMm: s.desiredWidthMm && s.desiredHeightMm ? `${s.desiredWidthMm} x ${s.desiredHeightMm}` : null,
    resolution: s.resolutionWpx && s.resolutionHpx ? `${s.resolutionWpx} x ${s.resolutionHpx}px` : null,
    weightKg: dec(s.weightKg),
    labourHours: dec(s.labourHours),
    installMethod: s.installMethod?.name ?? null,
    priceTotal: dec(s.priceTotal),
    costTotal: showCost ? dec(s.priceScreenMediaplayer) : null,
    priceAdjustments: elementAdjustments(s), // #44 — per unit, on top of priceTotal
  })),
  lcdScreens: quote.lcdScreens.map((s) => ({
    name: s.screenName,
    display: s.display?.model ?? null,
    orientation: s.orientation ?? null,
    installMethod: s.installMethod?.name ?? null,
    priceTotal: dec(s.priceTotal),
    costTotal: showCost ? dec(s.priceScreenMediaplayer) : null,
    priceAdjustments: elementAdjustments(s), // #44 — whole screen, on top of priceTotal
    // Order list (tab B56): what to procure for this display.
    orderList: lcdOrderList(s),
  })),
  totals: {
    equipment: dec(quote.totalEquipment),
    services: dec(quote.totalServices),
    recurring: dec(quote.totalRecurring),
    grandTotal: dec(quote.grandTotal),
  },
  // Software & hardware dependencies (AA5): quote-level dependency intake; omitted when none captured.
  dependencies: buildDependencies(quote),
  assumptions: DEFAULT_ASSUMPTIONS,
  exclusions: DEFAULT_EXCLUSIONS,
});

/** Risk severity ordering for grouped/sorted display (high → low). T4. */
const SEVERITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

/** Manual risks sorted by severity (high first), then capture order. Shared by the PDF + PM handoff. */
export const sortedRisks = (quote: QuoteWithChildren) =>
  [...quote.risks].sort(
    (a, b) => (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || a.seq - b.seq,
  );

/**
 * AA5 — the shared-device ratio for one screen, phrased as it was when this lived on the quote
 * (e.g. "1 player per 4 screens"). Null unless BOTH halves are captured — half a ratio says nothing.
 */
const sharedDeviceRatio = (players: number | null, screens: number | null): string | null =>
  players != null && screens != null
    ? `${players} player${players === 1 ? '' : 's'} per ${screens} screen${screens === 1 ? '' : 's'}`
    : null;

/** Feedback #37 — "50 mm" when the same on all sides, else "top 50 / bottom 0 / left 20 / right 20 mm". */
const spaceAround = (s: {
  spaceAroundScreenMm: number | null; spaceTopMm: number | null; spaceBottomMm: number | null;
  spaceLeftMm: number | null; spaceRightMm: number | null;
}): string | null => {
  const sides: [string, number | null][] = [['top', s.spaceTopMm], ['bottom', s.spaceBottomMm], ['left', s.spaceLeftMm], ['right', s.spaceRightMm]];
  const set = sides.filter(([, v]) => v != null);
  if (set.length > 0) return `${set.map(([k, v]) => `${k} ${v}`).join(' / ')} mm`;
  return s.spaceAroundScreenMm != null ? `${s.spaceAroundScreenMm} mm` : null;
};

/**
 * Site context (AA1): the one-per-quote intake/PI fields from the workshop intake questionnaire.
 * Defensive — only the fields that are set are surfaced (nulls omitted). Returns `null` when none
 * of them are populated, so the PM handoff can omit the section entirely.
 */
const buildSiteContext = (quote: QuoteWithChildren): Record<string, string> | null => {
  const ctx: Record<string, string> = {};
  if (quote.endCustomer) ctx.endCustomer = quote.endCustomer;
  if (quote.siteAddress) ctx.siteAddress = quote.siteAddress;
  // Feedback #6 — airside / landside now lives on each screen; the quote value is kept for old quotes only.
  if (quote.airsideLandside && ![...quote.ledScreens, ...quote.lcdScreens].some((s) => s.airsideLandside)) ctx.airsideLandside = quote.airsideLandside;
  if (quote.powerDataAvailable) ctx.powerDataAvailable = quote.powerDataAvailable;
  if (quote.windowFacing != null) ctx.windowFacing = quote.windowFacing ? 'Yes' : 'No';
  // Intake form v2 — account exec.
  if (quote.accountExec) ctx.accountExec = quote.accountExec;
  return Object.keys(ctx).length > 0 ? ctx : null;
};

/**
 * Software & hardware dependencies (AA5): quote-level intake/dependency fields (Group E).
 * Descriptive only (no pricing impact). Defensive — only set fields are surfaced (nulls omitted).
 * Returns `null` when none are populated so consumers can omit the section entirely.
 */
const buildDependencies = (quote: QuoteWithChildren): Record<string, string> | null => {
  const dep: Record<string, string> = {};
  if (quote.mediaPlayerSupply) dep.mediaPlayerSupply = quote.mediaPlayerSupply;
  if (quote.storeSizeSqm != null) dep.storeSizeSqm = `${dec(quote.storeSizeSqm)} m²`;
  if (quote.customContentCuration != null)
    dep.customContentCuration = quote.customContentCuration ? 'Yes' : 'No';
  if (quote.pcRequired != null) dep.pcRequired = quote.pcRequired ? 'Yes' : 'No';
  if (quote.hardDriveRequired != null) dep.hardDriveRequired = quote.hardDriveRequired ? 'Yes' : 'No';
  return Object.keys(dep).length > 0 ? dep : null;
};

/**
 * Custom-metalwork PM alert (AA7 — rule #23): when the quote involves custom metalwork (a real custom
 * engineering option on any LED screen, and/or a manufactured/metalwork item), surface the lead-time
 * note for the PM. Null-safe: no metalwork → `null` (the section is omitted). Mirrors the detection in
 * engine-alerts.ts so the handoff note and the validation advisory stay in lockstep.
 */
const buildCustomMetalworkNote = (quote: QuoteWithChildren): string | null => {
  const engScreens = quote.ledScreens.filter(
    (s) => s.engineering != null && !/no engineering/i.test(s.engineering.name),
  );
  const hasManufactured = quote.manufacturedItems.length > 0;
  if (engScreens.length === 0 && !hasManufactured) return null;
  const sources: string[] = [];
  if (engScreens.length > 0) {
    const names = [...new Set(engScreens.map((s) => s.engineering!.name))];
    sources.push(`custom engineering (${names.join(', ')})`);
  }
  if (hasManufactured) sources.push(`${quote.manufacturedItems.length} manufactured item(s)`);
  return `Custom metalwork carries a 3–4 week lead time — PM to confirm the schedule. Detected: ${sources.join(' + ')}.`;
};

/**
 * Commercial intake (AA6a): price sensitivity, indicative budget, tenure, and the client "must haves".
 * Descriptive/advisory only (no pricing impact). Defensive — only set fields surface. Returns `null`
 * when none are populated so consumers can omit the section entirely.
 */
const buildCommercial = (quote: QuoteWithChildren): Record<string, string> | null => {
  const c: Record<string, string> = {};
  if (quote.priceSensitivity) c.priceSensitivity = quote.priceSensitivity;
  if (quote.budgetAud != null) c.budgetAud = dec(quote.budgetAud);
  if (quote.tenureMonths != null) c.tenureMonths = `${quote.tenureMonths} month${quote.tenureMonths === 1 ? '' : 's'}`;
  if (quote.clientMustHaves) c.clientMustHaves = quote.clientMustHaves;
  // #12 — the question is hidden in the form, so only a real Yes is shown.
  if (quote.needsSolutionsEngineer) c.needsSolutionsEngineer = 'Yes';
  return Object.keys(c).length > 0 ? c : null;
};

/** PM handoff (P1-18.5): execution-focused subset of the approved quote. */
export const buildPmHandoff = (quote: QuoteWithChildren) => ({
  jobReference: quote.jobReference,
  client: quote.client?.name ?? null,
  location: quote.location?.name ?? null,
  status: quote.status,
  // Site context (AA1): intake/PI site details; omitted when none are captured.
  siteContext: buildSiteContext(quote),
  // Software & hardware dependencies (AA5): quote-level dependency intake; omitted when none captured.
  dependencies: buildDependencies(quote),
  // Commercial intake (AA6a): price sensitivity, budget, tenure, client must-haves; omitted when none.
  commercial: buildCommercial(quote),
  // Custom-metalwork lead-time PM alert (AA7 — rule #23): null when no custom metalwork is involved.
  customMetalworkNote: buildCustomMetalworkNote(quote),
  // Assumptions & risks register (T4): assumptions reuse terms (kind=assumption); risks are manual.
  assumptions: quote.terms.filter((t) => t.kind === 'assumption').map((t) => t.text),
  risks: sortedRisks(quote).map((r) => ({
    category: r.category,
    severity: r.severity,
    description: r.description,
    mitigation: r.mitigation,
  })),
  screens: quote.ledScreens.map((s) => ({
    name: s.screenName,
    product: s.ledProduct?.model ?? null,
    dimensionsMm: s.desiredWidthMm && s.desiredHeightMm ? `${s.desiredWidthMm} x ${s.desiredHeightMm}` : null,
    weightKg: dec(s.weightKg),
    powerMaxW: s.powerMaxW,
    labourHours: dec(s.labourHours),
    installMethod: s.installMethod?.name ?? null,
    serviceAccess: s.serviceAccess ?? null,
    // Feedback #46 — the service type the screen was chosen for (front / rear / either).
    serviceType: s.serviceType ?? null,
    // AA1 — recess/cavity depth (mm); omitted (null) when not captured.
    recessDepthMm: s.recessDepthMm ?? null,
    // AA1 — sun exposure at this screen's position; omitted (null) when not captured.
    sunExposure: s.sunExposure ?? null,
    // AA1 — what this screen mounts to; omitted (null) when not captured.
    wallSubstrate: s.wallSubstrate ?? null,
    // AA1 / intake-v2 / AA5 — per-screen controller location, surrounding space, and shared-device ratio.
    controllerLocation: s.controllerLocation ?? null,
    spaceAroundScreenMm: spaceAround(s),
    // Feedback #6 — airside / landside is per screen.
    airsideLandside: s.airsideLandside ?? null,
    sharedDeviceRatio: sharedDeviceRatio(s.sharedDevicePlayers, s.sharedDeviceScreens),
    // AA2 — content authoring + flatness notes (null/false when not captured).
    contentRatio: s.contentRatio ?? null,
    contentSupplier: s.contentSupplier ?? null,
    flatnessRequired: s.flatnessRequired ?? null,
    componentsToProcure: s.components.map((c) => ({ name: componentName(c), qty: c.qty })),
  })),
  lcdScreens: quote.lcdScreens.map((s) => ({
    name: s.screenName,
    display: s.display?.model ?? null,
    orientation: s.orientation ?? null,
    // AA1 — recess/cavity depth (mm); omitted (null) when not captured.
    recessDepthMm: s.recessDepthMm ?? null,
    // AA1 — sun exposure at this screen's position; omitted (null) when not captured.
    sunExposure: s.sunExposure ?? null,
    // AA1 — what this screen mounts to; omitted (null) when not captured.
    wallSubstrate: s.wallSubstrate ?? null,
    // AA1 / intake-v2 / AA5 — per-screen controller location, surrounding space, and shared-device ratio.
    controllerLocation: s.controllerLocation ?? null,
    spaceAroundScreenMm: spaceAround(s),
    // Feedback #6 — airside / landside is per screen.
    airsideLandside: s.airsideLandside ?? null,
    sharedDeviceRatio: sharedDeviceRatio(s.sharedDevicePlayers, s.sharedDeviceScreens),
    // AA3a — site/requirement fields (defensive: null when not captured).
    requiresAndroid: s.requiresAndroid ?? null,
    maxDepthMm: s.maxDepthMm ?? null,
    needsPc: s.needsPc ?? null,
    needsHardDrive: s.needsHardDrive ?? null,
    // Order list (tab B56): the display + brackets the PM procures for this screen.
    orderList: lcdOrderList(s),
  })),
});
