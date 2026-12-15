import { describe, expect, it } from 'vitest';
import { buildLcdOrderList, describeLcdScreen, describeLedScreen, genericDisplayDescription } from './descriptions.js';

describe('describeLedScreen', () => {
  it('builds a full deterministic description', () => {
    expect(
      describeLedScreen({
        productModel: 'OSD320 / OF1.8',
        widthMm: 1120,
        heightMm: 1920,
        ratioLabel: '9:16',
        pixelPitchMm: 1.8,
        resolutionWpx: 602,
        resolutionHpx: 1032,
        serviceAccess: 'Front',
        warrantyName: '3 year warranty',
        locationName: 'Melbourne, VIC',
      }),
    ).toBe(
      'Seen OSD320 / OF1.8 LED Screen (1120 x 1920mm, 9:16 ratio, 1.8mm pitch, 602 x 1032px (621,264px), Front service, 3 year warranty, Melbourne, VIC)',
    );
  });

  it('omits missing clauses and prefixes quantity', () => {
    expect(describeLedScreen({ productModel: 'IF2.5', qty: 3 })).toBe('3 x Seen IF2.5 LED Screen');
  });

  it('is deterministic (same input → same output)', () => {
    const p = { productModel: 'X', widthMm: 1000, heightMm: 1000 };
    expect(describeLedScreen(p)).toBe(describeLedScreen(p));
  });
});

describe('genericDisplayDescription (#60)', () => {
  it('builds a generic line from the catalogue size + spec text, with no model number', () => {
    expect(
      genericDisplayDescription({
        sizeInch: 32,
        model: 'Philips 32BDL5050D',
        description: 'Philips 32BDL5050D (400nit brightness, 4k, 726.5x425.4x65.1mm, 100 VESA, 6kg, 24/7 operation), 3 year',
      }),
    ).toBe('32" commercial display, 4K, 400 nits, 24/7 operation');
  });
  it('reads the size from the text and spots the display kind', () => {
    expect(
      genericDisplayDescription({ model: 'EKAA A Frame (x1) 43" Outdoor IP55 LCD 1800nits, Battery powered' }),
    ).toBe('43" outdoor display, 1800 nits');
    expect(
      genericDisplayDescription({ sizeInch: 46, category: 'Video Wall', model: 'Samsung VM46B-U', description: 'Samsung VM46B-U (500nit brightness, 2k, 3.5mm bezel)' }),
    ).toBe('46" video wall display, Full HD, 500 nits');
  });
  it('names high-brightness panels', () => {
    expect(
      genericDisplayDescription({ sizeInch: 55, category: 'High Bright', model: 'Philips 55BDL4002H', description: '(2500nit brightness, 2k, 24/7 operation)' }),
    ).toBe('55" high-brightness display, Full HD, 2500 nits, 24/7 operation');
  });
  it('returns null when neither size nor brightness is known (caller keeps the model)', () => {
    expect(genericDisplayDescription({ model: 'Videri Licence (12 Months)' })).toBeNull();
  });
});

describe('describeLcdScreen', () => {
  it('defaults to the in-built SeenCMP mediaplayer when no external player is supplied (tab B2)', () => {
    // Updated for the tab-B2 auto-description: the mediaplayer clause always renders (in-built default),
    // and the warranty appears in the body rather than a bare parenthetical.
    expect(describeLcdScreen({ model: 'Philips 98BDL4650D', warrantyName: '3 years', qty: 2 })).toBe(
      '2 x Philips 98BDL4650D with in-built SeenCMP mediaplayer, 3 years',
    );
  });

  it('joins external mediaplayers instead of the in-built default', () => {
    expect(
      describeLcdScreen({
        model: 'Philips 98BDL4650D',
        externalMediaplayers: ['BrightSign XT1144'],
      }),
    ).toBe('Philips 98BDL4650D with BrightSign XT1144');
  });

  it('appends an orientation suffix (Landscape / Portrait)', () => {
    expect(describeLcdScreen({ model: 'LCD', orientation: 'L' })).toBe(
      'LCD with in-built SeenCMP mediaplayer (Landscape)',
    );
    expect(describeLcdScreen({ model: 'LCD', orientation: 'P' })).toBe(
      'LCD with in-built SeenCMP mediaplayer (Portrait)',
    );
  });

  it('surfaces component descriptions and warranty in the body', () => {
    expect(
      describeLcdScreen({
        model: 'Sony BZ40',
        componentDescriptions: ['Tilt bracket'],
        warrantyName: '5 years',
        orientation: 'P',
      }),
    ).toBe('Sony BZ40 with in-built SeenCMP mediaplayer, Tilt bracket, 5 years (Portrait)');
  });

  it('is deterministic (same input → same output)', () => {
    const p = { model: 'X', externalMediaplayers: ['MP1'], orientation: 'L' as const };
    expect(describeLcdScreen(p)).toBe(describeLcdScreen(p));
  });
});

describe('buildLcdOrderList', () => {
  it('builds "N x <item>" joined, skipping zero-qty and empty entries (tab B56)', () => {
    expect(
      buildLcdOrderList([
        { name: 'Philips 98BDL4650D', qty: 2 },
        { name: 'Tilt bracket', qty: 1 },
        { name: 'Dropped', qty: 0 },
        { name: '  ', qty: 3 },
      ]),
    ).toBe('2 x Philips 98BDL4650D, 1 x Tilt bracket');
  });

  it('returns an empty string when there is nothing to order', () => {
    expect(buildLcdOrderList([])).toBe('');
  });
});
