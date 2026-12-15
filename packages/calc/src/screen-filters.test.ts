import { describe, expect, it } from 'vitest';
import {
  matchesModuleType,
  matchesServiceType,
  moduleTypeOf,
  parseRatioLabel,
  ratioWithin,
  serviceAccessKind,
  suggestRatioSizes,
  serviceWantOf,
  withinRange,
} from './screen-filters.js';

describe('service type (#46)', () => {
  it('normalises the catalogue text', () => {
    expect(serviceAccessKind('Front')).toBe('front');
    expect(serviceAccessKind('front')).toBe('front');
    expect(serviceAccessKind('IP65, Front')).toBe('front');
    expect(serviceAccessKind('rear')).toBe('rear');
    expect(serviceAccessKind('IP65, Rear')).toBe('rear');
    expect(serviceAccessKind('IP67, Dual')).toBe('both');
    expect(serviceAccessKind('IP65 Dual')).toBe('both');
    expect(serviceAccessKind('Front or Rear')).toBe('both');
    expect(serviceAccessKind('')).toBeNull();
    expect(serviceAccessKind(null)).toBeNull();
  });

  it('front / rear accept dual-service products; either accepts all', () => {
    expect(matchesServiceType('Front', 'front')).toBe(true);
    expect(matchesServiceType('Rear', 'front')).toBe(false);
    expect(matchesServiceType('IP67, Dual', 'front')).toBe(true);
    expect(matchesServiceType('Front or Rear', 'rear')).toBe(true);
    expect(matchesServiceType('Front', 'rear')).toBe(false);
    expect(matchesServiceType('Rear', 'either')).toBe(true);
  });

  it('keeps a product with unknown access rather than hiding it', () => {
    expect(matchesServiceType(null, 'front')).toBe(true);
  });
});

describe('module type (#22, #34)', () => {
  it('COB, GOB-included, else SMD', () => {
    expect(moduleTypeOf({ isCob: true, gobIncluded: false })).toBe('cob');
    expect(moduleTypeOf({ isCob: false, gobIncluded: true })).toBe('gob');
    expect(moduleTypeOf({ isCob: false, gobIncluded: false })).toBe('smd');
    expect(moduleTypeOf({})).toBe('smd');
  });

  it('filters by the chosen type; any keeps all', () => {
    const smd = { isCob: false, gobIncluded: false };
    const gob = { isCob: false, gobIncluded: true };
    expect(matchesModuleType(smd, 'smd')).toBe(true);
    expect(matchesModuleType(gob, 'smd')).toBe(false);
    expect(matchesModuleType(gob, 'gob')).toBe(true);
    expect(matchesModuleType(smd, 'cob')).toBe(false);
    expect(matchesModuleType(smd, 'gob')).toBe(true); // GOB can be added to an SMD panel (#22)
    expect(matchesModuleType({ isCob: true, gobIncluded: false }, 'gob')).toBe(false);
    expect(matchesModuleType(gob, 'any')).toBe(true);
  });
});

describe('required aspect ratio ±3% (#16)', () => {
  const r169 = 16 / 9;

  it('parses ratio labels', () => {
    expect(parseRatioLabel('16:9')).toBeCloseTo(r169, 6);
    expect(parseRatioLabel('9:16')).toBeCloseTo(9 / 16, 6);
    expect(parseRatioLabel('2:1')).toBe(2);
    expect(parseRatioLabel('Custom')).toBeNull();
  });

  it('accepts a build within 3%, rejects one outside', () => {
    expect(ratioWithin(1920, 1080, r169)).toBe(true);
    expect(ratioWithin(1920, 1110, r169)).toBe(true); // ≈ -2.7%
    expect(ratioWithin(1920, 1140, r169)).toBe(false); // ≈ -5.3%
    expect(ratioWithin(2000, 1080, r169)).toBe(false); // ≈ +4.2%
    expect(ratioWithin(0, 1080, r169)).toBe(false);
  });

  it('suggests the nearest larger and smaller opening on the ratio', () => {
    // 2000 × 1000 is 2:1 — for 16:9: keep width → 2000 × 1125 (larger), keep height → 1778 × 1000 (smaller).
    expect(suggestRatioSizes(2000, 1000, r169)).toEqual({
      larger: { widthMm: 2000, heightMm: 1125 },
      smaller: { widthMm: 1778, heightMm: 1000 },
    });
    // Too tall for 16:9 → the larger keeps the height.
    expect(suggestRatioSizes(1600, 1000, r169)).toEqual({
      larger: { widthMm: 1778, heightMm: 1000 },
      smaller: { widthMm: 1600, heightMm: 900 },
    });
    expect(suggestRatioSizes(0, 1000, r169)).toBeNull();
  });
});

describe('Fast Entry filters (#72)', () => {
  it('reads front / rear from any service-type wording', () => {
    expect(serviceWantOf('Hanging front')).toBe('front');
    expect(serviceWantOf('Rear stick')).toBe('rear');
    expect(serviceWantOf('Either')).toBe('either');
    expect(serviceWantOf('front')).toBe('front');
    expect(matchesServiceType('Rear', 'Hanging front')).toBe(false);
    expect(matchesServiceType('IP65, Dual', 'Front stick')).toBe(true);
  });

  it('transparent module type keeps only transparent panels', () => {
    expect(matchesModuleType({ isTransparent: true }, 'transparent')).toBe(true);
    expect(matchesModuleType({ isTransparent: false }, 'transparent')).toBe(false);
  });

  it('ranges: either end optional, unknown values kept', () => {
    expect(withinRange(2.5, 1.5, 3)).toBe(true);
    expect(withinRange(4, 1.5, 3)).toBe(false);
    expect(withinRange(1, 1.5, null)).toBe(false);
    expect(withinRange(null, 1.5, 3)).toBe(true);
    expect(withinRange(5000, undefined, undefined)).toBe(true);
  });
});
