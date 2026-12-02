/**
 * LCD Good / Better / Best tiering (Block AA3b — workshop rule #15 / gap item 64:
 * "we recommend the Philips, but here's a cheaper option").
 *
 * The LED analogue is {@link selectTiers} (config.ts) — that flow runs over the "lego" LED config
 * engine (best-fit cabinets). LCD is fixed-size hardware, so there is no config engine: this simply
 * picks value/recommended/premium DISPLAY products from a candidate list at different price points.
 *
 * Pure & deterministic: given identical candidates it always returns the same picks in tier order,
 * with stable tie-breaks (size distance → preferred brand → lowest sell → model name).
 */

/** Preferred brand for the "recommended" tie-break — the workshop's "we recommend the Philips". */
export const LCD_PREFERRED_BRAND = 'Philips';

/** A candidate LCD display product (mapped from a display_catalog row). */
export interface LcdCandidate {
  id: string;
  model: string;
  brand: string | null;
  /** Panel size in inches, when known. Drives the recommended best-fit heuristic. */
  sizeIn: number | null;
  /** Supply cost (AUD). */
  costAud: number;
  /** Sell price (AUD) — drives value (cheapest) / premium (dearest). */
  sellAud: number;
  category: string | null;
}

export interface LcdTierPick {
  tier: 'value' | 'recommended' | 'premium';
  label: string;
  rationale: string;
  candidate: LcdCandidate;
}

export interface LcdTierSelection {
  picks: LcdTierPick[];
  /** Number of distinct products across the picks (≤ 3). */
  distinctProducts: number;
}

export interface LcdTierOpts {
  /**
   * Target panel size (inches). When set, ALL tiers come from the size nearest the target (a 55"
   * request compares 55" screens; a 60" request, none stocked, compares the nearest 55" / 65") —
   * like-for-like options at different price points. Candidates without a size are left out.
   */
  targetSizeIn?: number | null;
  /** Brand to favour for "recommended" (the quote's brand preference); defaults to {@link LCD_PREFERRED_BRAND}. */
  preferredBrand?: string | null;
}

/** Display brands recognised from the model name (display_catalog.brand is empty in the live data). */
const KNOWN_LCD_BRANDS = ['Philips', 'Samsung', 'Hisense', 'LG', 'EKAA', 'HCWY', 'Videri', 'Epson', 'Optoma', 'Casio', 'Sony', 'NEC', 'Sharp', 'Panasonic'];

/**
 * Brand of a display: the catalogue's brand when filled, else the first word of the model when it is
 * a known brand ("Philips 55BDL3650Q" → Philips, "Hisense MY 55GM50D" → Hisense). Null when unknown.
 */
export const lcdBrandOf = (brand: string | null | undefined, model: string): string | null => {
  if (brand && brand.trim()) return brand.trim();
  const first = model.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  return KNOWN_LCD_BRANDS.find((b) => b.toLowerCase() === first) ?? null;
};

/**
 * Panel size (inches): the catalogue's size when filled, else an inch size written in the model name
 * (`EKAA 55" 3500nit`, `Videri Canvas Spark 50"`, `Samsung SH37C 37 Inch`). Null when none — e.g.
 * projectors, lenses, mounts, licences, which are therefore never offered as a display tier.
 */
export const lcdSizeOf = (sizeIn: number | null | undefined, model: string): number | null => {
  if (sizeIn != null && Number.isFinite(sizeIn) && sizeIn > 0) return sizeIn;
  const m = /(\d{1,3}(?:\.\d)?)\s*(?:"|''|\s*inch\b)/i.exec(model);
  return m ? Number(m[1]) : null;
};

/** What kind of display the comparison is for. "standard" = ordinary indoor / high-bright / outdoor panels. */
export const LCD_DISPLAY_TYPES = ['standard', 'touch', 'video wall', 'stretch', 'all in one', 'videri'] as const;
export type LcdDisplayType = (typeof LCD_DISPLAY_TYPES)[number];

/** display_catalog categories of ordinary indoor panels (no sun). */
const INDOOR_CATEGORIES = ['philips indoor', 'philips commercial', 'other indoor', 'malaysia'];

/**
 * Can this display_catalog row be offered as a Good/Better/Best display tier?
 *
 *  - Special types (touch, video wall, stretch, all-in-one, Videri) only appear when that type is asked
 *    for, so an ordinary screen is never compared against a touch or video-wall panel.
 *  - "standard" follows the screen's sun exposure: none / not set → indoor panels; indirect → indoor
 *    + high-bright window displays; direct → high-bright and outdoor only (minus models marked
 *    "not for direct sunlight").
 *  - Projectors, lenses, mounts, licences, media players and other accessories are never a tier
 *    (their categories never match, and anything without a size is dropped by the caller).
 */
export const lcdTierEligible = (
  category: string | null | undefined,
  model: string,
  opts: { displayType?: LcdDisplayType | null; sunExposure?: string | null } = {},
): boolean => {
  const c = (category ?? '').toLowerCase();
  // Kiosks / totems / A-frames (screen + stand) and touch overlays are not a like-for-like display.
  if (/kiosk|totem|a frame|overlay/i.test(model)) return false;
  const type = opts.displayType ?? 'standard';
  if (type !== 'standard') return c.includes(type);
  const sun = (opts.sunExposure ?? '').toLowerCase();
  const indoor = INDOOR_CATEGORIES.some((m) => c.includes(m));
  const highBright = c.includes('high bright') && !c.includes('outdoor');
  const outdoor = c.includes('high bright') && c.includes('outdoor');
  if (sun === 'direct') return (highBright || outdoor) && !/not for direct sun/i.test(model);
  if (sun === 'indirect') return indoor || highBright;
  return indoor;
};

const TIER_META = {
  value: { label: 'Value (Good)', rationale: 'Lowest cost' },
  recommended: { label: 'Recommended (Better)', rationale: 'Best fit / preferred brand' },
  premium: { label: 'Premium (Best)', rationale: 'Premium' },
} as const;


/**
 * Select up to three LCD display tiers (value / recommended / premium) from a candidate list.
 *
 *  With `targetSizeIn`, every tier is picked from the size nearest the target (sized candidates only),
 *  so the comparison is like-for-like — before, value / premium were the cheapest / dearest item in
 *  the whole catalogue whatever the size (a $30 mount and a $27k projector).
 *
 *  - **recommended** = the default pick: the preferred brand (the quote's brand preference, else
 *    Philips) at the nearest size, lowest sell first. With no target size: the preferred-brand
 *    mid-priced option, else the median-priced.
 *  - **value** = the cheapest product that costs LESS than recommended ("here's a cheaper option").
 *    Left out when nothing is cheaper (a same-price alternative is not a cheaper option).
 *  - **premium** = the dearest product that costs MORE than recommended. Left out when nothing is.
 *
 * So Value is never dearer than Recommended, and Premium never cheaper. Picks are always distinct
 * products, in value / recommended / premium order; 1–3 picks depending on what exists.
 */
export const selectLcdTiers = (
  candidates: readonly LcdCandidate[],
  opts: LcdTierOpts = {},
): LcdTierSelection => {
  const preferredBrand = (opts.preferredBrand?.trim() || LCD_PREFERRED_BRAND).toLowerCase();
  const isPreferred = (c: LcdCandidate): boolean => (c.brand ?? '').toLowerCase() === preferredBrand;
  const byModel = (a: LcdCandidate, b: LcdCandidate) => a.model.localeCompare(b.model);

  // With a target size, every tier comes from the size nearest the target.
  const target = opts.targetSizeIn;
  let pool: readonly LcdCandidate[] = candidates;
  let sizeMatched = false;
  if (target != null && Number.isFinite(target) && target > 0) {
    const sized = candidates.filter((c) => c.sizeIn != null);
    if (sized.length > 0) {
      const dist = (c: LcdCandidate) => Math.abs((c.sizeIn as number) - target);
      const nearest = Math.min(...sized.map(dist));
      pool = sized.filter((c) => dist(c) <= nearest + 1e-9);
      sizeMatched = true;
    }
  }
  if (pool.length === 0) return { picks: [], distinctProducts: 0 };

  // Cheapest first; ties → preferred brand, then model.
  const bySell = [...pool].sort((a, b) => {
    if (a.sellAud !== b.sellAud) return a.sellAud - b.sellAud;
    if (isPreferred(a) !== isPreferred(b)) return isPreferred(a) ? -1 : 1;
    return byModel(a, b);
  });

  // Recommended = preferred brand (cheapest of it at this size); with no target, its mid-priced one.
  const preferred = bySell.filter(isPreferred);
  const recPool = preferred.length > 0 ? preferred : bySell;
  const recommended = sizeMatched && preferred.length > 0 ? recPool[0]! : recPool[Math.floor((recPool.length - 1) / 2)]!;

  // Value = cheapest product strictly cheaper than recommended; premium = dearest strictly dearer.
  const others = bySell.filter((c) => c.id !== recommended.id);
  const value = others.find((c) => c.sellAud < recommended.sellAud);
  const premium = [...others]
    .sort((a, b) => {
      if (a.sellAud !== b.sellAud) return b.sellAud - a.sellAud;
      const sa = a.sizeIn ?? -Infinity;
      const sb = b.sizeIn ?? -Infinity;
      if (sa !== sb) return sb - sa;
      return byModel(a, b);
    })
    .find((c) => c.sellAud > recommended.sellAud);

  const picks: LcdTierPick[] = [
    ...(value ? [{ tier: 'value' as const, ...TIER_META.value, candidate: value }] : []),
    { tier: 'recommended', ...TIER_META.recommended, candidate: recommended },
    ...(premium ? [{ tier: 'premium' as const, ...TIER_META.premium, candidate: premium }] : []),
  ];
  return { picks, distinctProducts: picks.length };
};
