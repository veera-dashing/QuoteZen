import { describe, expect, it } from 'vitest';
import { lcdBrandOf, lcdSizeOf, lcdTierEligible, selectLcdTiers, type LcdCandidate } from './lcd-tiers.js';

const mk = (over: Partial<LcdCandidate> & { id: string }): LcdCandidate => ({
  model: `M-${over.id}`,
  brand: null,
  sizeIn: null,
  costAud: 0,
  sellAud: 0,
  category: 'screen',
  ...over,
});

describe('selectLcdTiers (AA3b)', () => {
  const candidates: LcdCandidate[] = [
    mk({ id: 'a', model: 'Cheap 43', brand: 'Samsung', sizeIn: 43, costAud: 500, sellAud: 800 }),
    mk({ id: 'b', model: 'Philips 55', brand: 'Philips', sizeIn: 55, costAud: 900, sellAud: 1500 }),
    mk({ id: 'c', model: 'LG 65', brand: 'LG', sizeIn: 65, costAud: 1400, sellAud: 2400 }),
    mk({ id: 'd', model: 'Philips 75', brand: 'Philips', sizeIn: 75, costAud: 2000, sellAud: 3200 }),
  ];

  it('value = cheapest, premium = dearest', () => {
    const { picks } = selectLcdTiers(candidates);
    const value = picks.find((p) => p.tier === 'value')!;
    const premium = picks.find((p) => p.tier === 'premium')!;
    expect(value.candidate.id).toBe('a'); // 800 = cheapest sell
    expect(premium.candidate.id).toBe('d'); // 3200 = dearest sell
  });

  it('recommended = closest size to the target', () => {
    const { picks } = selectLcdTiers(candidates, { targetSizeIn: 56 });
    const rec = picks.find((p) => p.tier === 'recommended')!;
    expect(rec.candidate.id).toBe('b'); // 55 is closest to 56
    expect(rec.rationale).toBe('Best fit / preferred brand');
  });

  it('recommended prefers Philips (mid-priced) when no size data', () => {
    const noSize = candidates.map((c) => mk({ ...c, sizeIn: null }));
    const { picks } = selectLcdTiers(noSize);
    const rec = picks.find((p) => p.tier === 'recommended')!;
    // Preferred-brand candidates are b (1500) & d (3200); mid of the 2-item pool → index 0 → b.
    expect(rec.candidate.brand).toBe('Philips');
    expect(rec.candidate.id).toBe('b');
  });

  it('distinct products across the three tiers when possible', () => {
    const { picks, distinctProducts } = selectLcdTiers(candidates);
    expect(picks).toHaveLength(3);
    expect(distinctProducts).toBe(3);
    expect(new Set(picks.map((p) => p.candidate.id)).size).toBe(3);
  });

  it('returns tiers in value/recommended/premium order', () => {
    const { picks } = selectLcdTiers(candidates);
    expect(picks.map((p) => p.tier)).toEqual(['value', 'recommended', 'premium']);
  });

  it('handles a single candidate gracefully (just the recommended pick, no repeats)', () => {
    const one = [candidates[0]!];
    const { picks, distinctProducts } = selectLcdTiers(one);
    expect(picks.map((p) => p.tier)).toEqual(['recommended']);
    expect(distinctProducts).toBe(1);
    expect(picks[0]!.candidate.id).toBe('a');
  });

  it('value is never dearer than recommended, premium never cheaper (no value when Philips is cheapest)', () => {
    const cheapPhilips: LcdCandidate[] = [
      mk({ id: 'p', model: 'Philips 32BDL3511Q', brand: 'Philips', sizeIn: 32, sellAud: 670 }),
      mk({ id: 'p2', model: 'Philips 32BDL3650Q', brand: 'Philips', sizeIn: 32, sellAud: 730 }),
      mk({ id: 'h', model: 'Hisense 32DM66GE', brand: 'Hisense', sizeIn: 32, sellAud: 920 }),
    ];
    const { picks } = selectLcdTiers(cheapPhilips, { targetSizeIn: 32 });
    expect(picks.map((p) => [p.tier, p.candidate.id])).toEqual([
      ['recommended', 'p'],
      ['premium', 'h'],
    ]);
  });

  it('empty candidate list → no picks', () => {
    expect(selectLcdTiers([])).toEqual({ picks: [], distinctProducts: 0 });
  });

  it('is deterministic across repeated calls', () => {
    const a = selectLcdTiers(candidates, { targetSizeIn: 56 });
    const b = selectLcdTiers(candidates, { targetSizeIn: 56 });
    expect(a.picks.map((p) => p.candidate.id)).toEqual(b.picks.map((p) => p.candidate.id));
  });

  describe('with a target size, all three tiers are like-for-like', () => {
    // Live-data shape that broke: a $30 mount and a $27k projector won value / premium for every size.
    const live: LcdCandidate[] = [
      mk({ id: 'p55a', model: 'Philips 55BDL3650Q', brand: 'Philips', sizeIn: 55, sellAud: 1360 }),
      mk({ id: 'p55b', model: 'Philips 55BDL5050D', brand: 'Philips', sizeIn: 55, sellAud: 1710 }),
      mk({ id: 'h55', model: 'Hisense MY 55GM50D', brand: 'Hisense', sizeIn: 55, sellAud: 1060 }),
      mk({ id: 's55', model: 'Samsung QM55C', brand: 'Samsung', sizeIn: 55, sellAud: 1830 }),
      mk({ id: 'p32', model: 'Philips 32BDL3511Q', brand: 'Philips', sizeIn: 32, sellAud: 670 }),
      mk({ id: 'p98', model: 'Philips 98BDL3650Q', brand: 'Philips', sizeIn: 98, sellAud: 7620 }),
      mk({ id: 'mount', model: 'Videri Mount', sizeIn: null, sellAud: 30 }),
      mk({ id: 'proj', model: 'Epson EB-PU2216', sizeIn: null, sellAud: 27850 }),
    ];

    it('55" → cheapest / Philips / dearest 55" screens, never the mount, projector or other sizes', () => {
      const { picks, distinctProducts } = selectLcdTiers(live, { targetSizeIn: 55 });
      expect(picks.map((p) => p.candidate.id)).toEqual(['h55', 'p55a', 's55']);
      expect(picks.every((p) => p.candidate.sizeIn === 55)).toBe(true);
      expect(distinctProducts).toBe(3);
    });

    it('a size not stocked compares the nearest sizes', () => {
      const { picks } = selectLcdTiers(live, { targetSizeIn: 60 });
      expect(picks.every((p) => p.candidate.sizeIn === 55)).toBe(true);
    });

    it('a brand preference wins the recommended pick over Philips', () => {
      const { picks } = selectLcdTiers(live, { targetSizeIn: 55, preferredBrand: 'Samsung' });
      expect(picks.find((p) => p.tier === 'recommended')!.candidate.id).toBe('s55');
    });
  });
});

describe('lcdBrandOf / lcdSizeOf (catalogue brand and size are often empty)', () => {
  it('brand from the model name when the column is empty', () => {
    expect(lcdBrandOf(null, 'Philips 55BDL3650Q')).toBe('Philips');
    expect(lcdBrandOf('', 'Hisense MY 55GM50D')).toBe('Hisense');
    expect(lcdBrandOf(null, 'LG 55XS4P')).toBe('LG');
    expect(lcdBrandOf(null, '14" Screen with in-built SeenCMP')).toBeNull();
    expect(lcdBrandOf('Sony', 'Philips 55BDL')).toBe('Sony'); // a filled column wins
  });
  it('size from the model name when the column is empty', () => {
    expect(lcdSizeOf(null, 'EKAA 55" 3500nit bonded')).toBe(55);
    expect(lcdSizeOf(null, 'Videri Canvas Spark 34" (square)')).toBe(34);
    expect(lcdSizeOf(null, 'Samsung SH37C 37 Inch Stretch Display')).toBe(37);
    expect(lcdSizeOf(null, '15.6" Screen with in-built SeenCMP')).toBe(15.6);
    expect(lcdSizeOf(null, 'Videri Mount')).toBeNull();
    expect(lcdSizeOf(null, 'Epson EB-PU2216 16,000 lm Installation Projector')).toBeNull();
    expect(lcdSizeOf(65, 'Philips 55BDL')).toBe(65); // a filled column wins
  });
});

describe('lcdTierEligible (which catalogue rows can be a display tier)', () => {
  const ok = (cat: string, sun?: string, type?: 'standard' | 'touch' | 'videri', model = 'X') =>
    lcdTierEligible(cat, model, { sunExposure: sun, displayType: type });
  it('never projectors or accessories', () => {
    for (const cat of ['Projectors', 'Gobo Projectors', 'Brackets', 'Mediaplayers', 'Peripherals']) {
      expect(ok(cat)).toBe(false);
      expect(ok(cat, 'Direct')).toBe(false);
    }
  });
  it('no sun → indoor panels only', () => {
    expect(ok('Philips Indoor')).toBe(true);
    expect(ok('Other Indoor', 'None')).toBe(true);
    expect(ok('High Bright')).toBe(false);
    expect(ok('High Bright Outdoor')).toBe(false);
    expect(ok('Touch')).toBe(false);
    expect(ok('Video Wall')).toBe(false);
  });
  it('indirect sun → indoor + high-bright window displays, not outdoor', () => {
    expect(ok('Philips Indoor', 'Indirect')).toBe(true);
    expect(ok('High Bright', 'Indirect')).toBe(true);
    expect(ok('High Bright Outdoor', 'Indirect')).toBe(false);
  });
  it('direct sun → high-bright / outdoor only, minus "not for direct sunlight"', () => {
    expect(ok('Philips Indoor', 'Direct')).toBe(false);
    expect(ok('High Bright Outdoor', 'Direct')).toBe(true);
    expect(ok('High Bright', 'Direct', 'standard', 'Samsung OM55B')).toBe(true);
    expect(ok('High Bright', 'Direct', 'standard', 'Philips 55BDL4002H - Not for direct sunlight')).toBe(false);
  });
  it('special types only when asked for', () => {
    expect(ok('Touch', undefined, 'touch')).toBe(true);
    expect(ok('Philips Indoor', undefined, 'touch')).toBe(false);
    expect(ok('Videri', undefined, 'videri')).toBe(true);
  });
});
