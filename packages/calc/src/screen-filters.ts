/**
 * New-flow screen requirements (feedback 01/12): pure filters the screen finder applies before the
 * screen is chosen. No IO — the API maps catalogue rows / options onto these.
 *
 *  - Service type (#46, #72): Front, Rear or Either — or any admin-named variant ("Hanging front",
 *    "Rear stick"…), which filters as the front / rear it names.
 *  - Module type (#22, #34, #72): Standard (SMD), GOB, COB or Transparent — chosen by hand.
 *  - Pixel pitch and brightness ranges (#72 Fast Entry).
 *  - Cut cabinets (#26, #50): allow or exclude builds that need cabinets cut to fit.
 *  - Required aspect ratio (#16): a build is acceptable within ±3% of the required ratio; plus the
 *    nearest slightly-larger and slightly-smaller opening sizes that hit the ratio exactly.
 */

export type ServiceType = 'front' | 'rear' | 'either';
export type ModuleType = 'any' | 'smd' | 'gob' | 'cob' | 'transparent';
export type ServiceAccessKind = 'front' | 'rear' | 'both';

/** Seen's tolerance on an aspect ratio: it does not have to be exact (feedback #16). */
export const ASPECT_RATIO_TOLERANCE = 0.03;

/**
 * Normalise the catalogue's free-text service access ("Front", "rear", "IP65, Rear", "IP67, Dual",
 * "Front or Rear") to front / rear / both. Unknown text → null.
 */
export const serviceAccessKind = (raw: string | null | undefined): ServiceAccessKind | null => {
  const t = (raw ?? '').toLowerCase();
  if (!t.trim()) return null;
  if (/dual|both|either|front\s*(or|\/|&|and)\s*rear|rear\s*(or|\/|&|and)\s*front/.test(t)) return 'both';
  const front = /front/.test(t);
  const rear = /rear/.test(t);
  if (front && rear) return 'both';
  if (front) return 'front';
  if (rear) return 'rear';
  return null;
};

/**
 * Does a product's service access satisfy the requested service type? "Either" accepts everything;
 * a dual-service product satisfies Front and Rear. A product with unknown access is kept (shown) —
 * a data gap should not silently hide a screen.
 */
export const matchesServiceType = (raw: string | null | undefined, want: ServiceType | string): boolean => {
  const w = serviceWantOf(want);
  if (w === 'either') return true;
  const kind = serviceAccessKind(raw);
  return kind === null || kind === 'both' || kind === w;
};

/**
 * #72 — the access a chosen service type needs, from its wording: "Hanging front" / "Front stick" →
 * front, "Rear stick" → rear, "Either" / anything naming both or neither → either.
 */
export const serviceWantOf = (label: string | null | undefined): ServiceType => {
  const t = (label ?? '').toLowerCase();
  const front = /front/.test(t);
  const rear = /rear/.test(t);
  return front && !rear ? 'front' : rear && !front ? 'rear' : 'either';
};

/** A product's module type from its catalogue flags: COB panel, GOB included in the price, else SMD. */
export const moduleTypeOf = (p: { isCob?: boolean | null; gobIncluded?: boolean | null }): Exclude<ModuleType, 'any'> =>
  p.isCob ? 'cob' : p.gobIncluded ? 'gob' : 'smd';

/**
 * Does a panel suit the chosen module type? "GOB" also accepts a standard SMD panel, because GOB can be
 * added to it as the protective-coating option (the form ticks it); COB is never GOB.
 */
export const matchesModuleType = (
  p: { isCob?: boolean | null; gobIncluded?: boolean | null; isTransparent?: boolean | null },
  want: ModuleType,
): boolean => {
  if (want === 'any') return true;
  if (want === 'transparent') return !!p.isTransparent; // #72
  const kind = moduleTypeOf(p);
  return want === 'gob' ? kind === 'gob' || kind === 'smd' : kind === want;
};

/** Is a build of width × height within the tolerance of the required ratio (width ÷ height)? */
export const ratioWithin = (
  widthMm: number,
  heightMm: number,
  requiredRatio: number,
  tolerance: number = ASPECT_RATIO_TOLERANCE,
): boolean => {
  if (!(widthMm > 0) || !(heightMm > 0) || !(requiredRatio > 0)) return false;
  return Math.abs(widthMm / heightMm / requiredRatio - 1) <= tolerance + 1e-9;
};

/** Parse a ratio label such as "16:9" or "2:1" to width ÷ height. */
export const parseRatioLabel = (label: string | null | undefined): number | null => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(label ?? '');
  if (!m) return null;
  const w = Number(m[1]);
  const h = Number(m[2]);
  return w > 0 && h > 0 ? w / h : null;
};

export interface RatioSuggestion {
  widthMm: number;
  heightMm: number;
}

/**
 * The closest opening sizes that hit the required ratio exactly (feedback #16): keep the width and
 * change the height, or keep the height and change the width. One is slightly larger, the other
 * slightly smaller (by area). When the opening is already exactly on the ratio, both equal it.
 */
export const suggestRatioSizes = (
  widthMm: number,
  heightMm: number,
  requiredRatio: number,
): { larger: RatioSuggestion; smaller: RatioSuggestion } | null => {
  if (!(widthMm > 0) || !(heightMm > 0) || !(requiredRatio > 0)) return null;
  const keepWidth = { widthMm: Math.round(widthMm), heightMm: Math.round(widthMm / requiredRatio) };
  const keepHeight = { widthMm: Math.round(heightMm * requiredRatio), heightMm: Math.round(heightMm) };
  const area = (s: RatioSuggestion) => s.widthMm * s.heightMm;
  return area(keepWidth) >= area(keepHeight)
    ? { larger: keepWidth, smaller: keepHeight }
    : { larger: keepHeight, smaller: keepWidth };
};

/**
 * #72 — is a value inside an optional [min, max] range? Either end may be absent; an unknown value
 * (null) is kept, so a data gap never silently hides a product.
 */
export const withinRange = (value: number | null | undefined, min?: number | null, max?: number | null): boolean => {
  if (value == null || !Number.isFinite(value)) return true;
  if (min != null && value < min) return false;
  if (max != null && value > max) return false;
  return true;
};
