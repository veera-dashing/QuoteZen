'use client';

import { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import SearchSelect from '@/components/SearchSelect';
import { optionsFor, parseRange, useOptionLists } from '@/lib/option-lists';

/**
 * Feedback #72 — Fast Entry (Screen Select). When the screen type is already known (e.g. a repeat
 * customer), enter just a few fields, get a short list of matching screens and add one. The screen is
 * added straight to the quote and opened for editing, so freight, metalwork / brackets and installation
 * are still completed in their own sections.
 */

interface Row { id: string; name?: string; model?: string; category?: string | null; sizeInch?: string | number | null; pixelPitchH?: string | number | null; ratioLabel?: string }
interface LedOption {
  productId: string; model: string; rotated: boolean; manufacturerName: string | null;
  widthMm: number; heightMm: number; pixelPitchMm: number; cutCabinetSuggested: boolean; ratioLabel: string | null;
  suggestedControllerId?: string | null; controllerCount?: number;
}
interface LcdOption { tier: string; label: string; displayId: string; model: string; brand: string | null; sizeIn: number | null; sellAud: string }

const yesNoAny = [{ value: 'any', label: 'Any' }, { value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }];
const COMMON_RATIOS = ['16:9', '9:16', '4:3', '3:4', '1:1'];
const DISPLAY_CATEGORY = /indoor|outdoor|screen|video wall|touch|stretch|smartv|videri|redback|high bright|all in one/i;
const ratioValue = (label: string): number | null => {
  const m = /(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/.exec(label);
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : null;
};
const sizeOf = (r: Row): number | null => {
  const n = Number(r.sizeInch);
  if (Number.isFinite(n) && n > 0) return n;
  const m = /(\d{1,3}(?:\.\d)?)\s*(?:"|''|\s*inch\b)/i.exec(r.model ?? '');
  return m ? Number(m[1]) : null;
};
const money = (v: string | number | null | undefined) =>
  v == null || v === '' ? '—' : `$${Math.round(Number(v)).toLocaleString()}`;

export default function FastEntry({
  quoteId,
  onAdded,
}: {
  quoteId: string;
  /** Called with the new screen so the page can reload and open it for editing. */
  onAdded: (type: 'LED' | 'LCD', id: string) => Promise<void> | void;
}) {
  const lists = useOptionLists();
  const [open, setOpen] = useState(true);
  const [kind, setKind] = useState<'LED' | 'LCD'>('LED');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [qty, setQty] = useState('1');

  // ── LED ──
  const [w, setW] = useState('');
  const [h, setH] = useState('');
  const [pitchFrom, setPitchFrom] = useState('');
  const [pitchTo, setPitchTo] = useState('');
  const [transparent, setTransparent] = useState('any');
  const [cut, setCut] = useState<'allow' | 'exclude'>('allow');
  const [ratioId, setRatioId] = useState('');
  const [ledBright, setLedBright] = useState('');
  const [serviceType, setServiceType] = useState('either');
  const [moduleType, setModuleType] = useState('any');
  const [manufacturerId, setManufacturerId] = useState('');
  const [ledResults, setLedResults] = useState<LedOption[] | null>(null);
  const [ledReasons, setLedReasons] = useState<string[]>([]);
  const [prices, setPrices] = useState<Record<string, string | null>>({});

  // ── LCD ──
  const [size, setSize] = useState('');
  const [lcdBright, setLcdBright] = useState('');
  const [directSun, setDirectSun] = useState('no');
  const [runTime, setRunTime] = useState('');
  const [brand, setBrand] = useState('');
  const [lcdResults, setLcdResults] = useState<LcdOption[] | null>(null);
  const [lcdReasons, setLcdReasons] = useState<string[]>([]);

  // Catalogue lists for the pickers.
  const [pitches, setPitches] = useState<number[]>([]);
  const [manufacturers, setManufacturers] = useState<Row[]>([]);
  const [ratios, setRatios] = useState<Row[]>([]);
  const [sizes, setSizes] = useState<number[]>([]);
  useEffect(() => {
    api<{ rows: Row[] }>('/admin/led-products?take=500&activeOnly=true')
      .then((r) => setPitches([...new Set(r.rows.map((p) => Number(p.pixelPitchH)).filter((n) => n > 0))].sort((a, b) => a - b)))
      .catch(() => setPitches([]));
    api<{ rows: Row[] }>('/admin/manufacturers?take=200&activeOnly=true').then((r) => setManufacturers(r.rows)).catch(() => undefined);
    api<{ rows: Row[] }>('/admin/screen-ratios?take=200&activeOnly=true').then((r) => setRatios(r.rows)).catch(() => undefined);
    api<{ rows: Row[] }>('/admin/display-catalog?take=500&activeOnly=true')
      .then((r) =>
        setSizes(
          [...new Set(r.rows.filter((d) => DISPLAY_CATEGORY.test(d.category ?? '')).map(sizeOf).filter((n): n is number => n != null && n > 0))].sort(
            (a, b) => a - b,
          ),
        ),
      )
      .catch(() => undefined);
  }, []);

  // Required ratio: the most common first, then the rest by shape (narrowest first).
  const ratioOptions = useMemo(() => {
    const common = COMMON_RATIOS.map((l) => ratios.find((r) => r.ratioLabel === l)).filter((r): r is Row => !!r);
    const rest = ratios
      .filter((r) => !COMMON_RATIOS.includes(r.ratioLabel ?? ''))
      .sort((a, b) => (ratioValue(a.ratioLabel ?? '') ?? 0) - (ratioValue(b.ratioLabel ?? '') ?? 0));
    return [...common, ...rest].map((r) => ({ value: r.id, label: r.ratioLabel ?? '' }));
  }, [ratios]);
  const requiredRatio = ratioValue(ratios.find((r) => r.id === ratioId)?.ratioLabel ?? '');
  const currentRatio = Number(w) > 0 && Number(h) > 0 ? Number(w) / Number(h) : null;
  const ratioOff = requiredRatio && currentRatio ? Math.abs(currentRatio / requiredRatio - 1) > 0.03 : false;
  const ratioFix = requiredRatio && currentRatio
    ? [
        { w: Math.round(Number(w)), h: Math.round(Number(w) / requiredRatio) },
        { w: Math.round(Number(h) * requiredRatio), h: Math.round(Number(h)) },
      ]
    : [];

  const ledRequirements = () => {
    const br = parseRange(ledBright);
    return {
      serviceType,
      moduleType,
      allowCutCabinets: cut === 'allow',
      ...(requiredRatio ? { requiredRatio } : {}),
      ...(pitchFrom ? { pitchMinMm: Number(pitchFrom) } : {}),
      ...(pitchTo ? { pitchMaxMm: Number(pitchTo) } : {}),
      ...(br.min != null ? { brightnessMin: br.min } : {}),
      ...(br.max != null ? { brightnessMax: br.max } : {}),
      ...(manufacturerId ? { manufacturerId: Number(manufacturerId) } : {}),
      ...(transparent !== 'any' ? { transparent: transparent === 'yes' } : {}),
    };
  };
  const qtyNum = Math.max(1, Math.floor(Number(qty) || 1));

  const findLed = async () => {
    setErr(null);
    setLedResults(null);
    if (!(Number(w) > 0) || !(Number(h) > 0)) { setErr('Enter the width and height.'); return; }
    setBusy(true);
    try {
      const res = await api<{ options: LedOption[]; reasons: string[] }>(`/quotes/${quoteId}/screens/configure`, {
        method: 'POST',
        body: JSON.stringify({ desiredWidthMm: Number(w), desiredHeightMm: Number(h), allowRotation: true, ...ledRequirements() }),
      });
      const top = res.options.slice(0, 6);
      setLedResults(top);
      setLedReasons(res.reasons ?? []);
      setPrices({});
      if (top.length > 0) {
        // Installed price per option, with only what is known so far (freight / install added later).
        const pr = await api<{ prices: Array<{ productId: string; rotated: boolean; unitSell: string | null }> }>(
          `/quotes/${quoteId}/screens/candidate-prices`,
          {
            method: 'POST',
            body: JSON.stringify({
              screen: { desiredWidthMm: Number(w), desiredHeightMm: Number(h), qty: qtyNum, serviceType, moduleType },
              candidates: top.map((o) => ({
                productId: Number(o.productId),
                rotated: o.rotated,
                ...(o.suggestedControllerId ? { controllerId: Number(o.suggestedControllerId), controllerCount: Math.max(1, o.controllerCount ?? 1) } : {}),
              })),
            }),
          },
        ).catch(() => ({ prices: [] }));
        setPrices(Object.fromEntries(pr.prices.map((p) => [`${p.productId}:${p.rotated ? 1 : 0}`, p.unitSell])));
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Search failed');
    } finally {
      setBusy(false);
    }
  };

  const addLed = async (o: LedOption) => {
    setBusy(true);
    setErr(null);
    try {
      const created = await api<{ id: string }>(`/quotes/${quoteId}/led-screens`, {
        method: 'POST',
        body: JSON.stringify({
          ledProductId: Number(o.productId),
          desiredWidthMm: Number(w),
          desiredHeightMm: Number(h),
          rotateCabinets: o.rotated,
          qty: qtyNum,
          serviceType,
          moduleType,
          allowCutCabinets: cut === 'allow',
          ...(ratioId ? { aspectRatioId: Number(ratioId) } : {}),
          components: o.suggestedControllerId
            ? [{ componentType: 'controller', controllerId: Number(o.suggestedControllerId), qty: Math.max(1, o.controllerCount ?? 1) }]
            : [],
        }),
      });
      setLedResults(null);
      await onAdded('LED', String(created.id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add the screen');
    } finally {
      setBusy(false);
    }
  };

  const findLcd = async () => {
    setErr(null);
    setLcdResults(null);
    setBusy(true);
    try {
      const br = parseRange(lcdBright);
      const res = await api<{ options: LcdOption[]; reasons: string[] }>(`/quotes/${quoteId}/lcd-options`, {
        method: 'POST',
        body: JSON.stringify({
          ...(size ? { targetSizeIn: Number(size) } : {}),
          sunExposure: directSun === 'yes' ? 'Direct' : 'None',
          ...(brand ? { preferredBrand: brand } : {}),
          ...(br.min != null ? { brightnessMin: br.min } : {}),
          ...(br.max != null ? { brightnessMax: br.max } : {}),
        }),
      });
      setLcdResults(res.options);
      setLcdReasons(res.reasons ?? []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Search failed');
    } finally {
      setBusy(false);
    }
  };

  const addLcd = async (o: LcdOption) => {
    setBusy(true);
    setErr(null);
    try {
      const br = parseRange(lcdBright);
      const created = await api<{ id: string }>(`/quotes/${quoteId}/lcd-screens`, {
        method: 'POST',
        body: JSON.stringify({
          displayId: Number(o.displayId),
          sunExposure: directSun === 'yes' ? 'Direct' : 'None',
          ...(runTime ? { dutyCycle: runTime } : {}),
          ...(brand ? { preferredBrand: brand } : {}),
          ...(br.min != null ? { brightnessNits: br.min } : {}),
          items: [{ itemType: 'display', displayId: Number(o.displayId), description: o.model, qty: qtyNum }],
        }),
      });
      setLcdResults(null);
      await onAdded('LCD', String(created.id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not add the display');
    } finally {
      setBusy(false);
    }
  };

  const pitchOpts = (from?: number) =>
    pitches.filter((p) => from == null || p > from).map((p) => ({ value: String(p), label: `${p} mm` }));

  return (
    <div className="card">
      <div className="topbar">
        <h3 style={{ margin: 0 }} data-section="Fast Entry">Fast Entry (screen select)</h3>
        <div style={{ display: 'flex', gap: 8 }}>
          {open && (
            <>
              <button className={kind === 'LED' ? 'primary' : 'ghost'} onClick={() => setKind('LED')}>LED</button>
              <button className={kind === 'LCD' ? 'primary' : 'ghost'} onClick={() => setKind('LCD')}>LCD</button>
            </>
          )}
          <button className="ghost" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button>
        </div>
      </div>
      {open && (
        <>
          <p className="muted" style={{ marginTop: 4 }}>
            Already know the screen? Enter a few details, pick from the short list, and it is added to the quote and opened
            so you can finish freight, metalwork and installation below.
          </p>

          {kind === 'LED' ? (
            <div className="grid3">
              <div><label>Width (mm) *</label><input type="number" min={0} value={w} onChange={(e) => setW(e.target.value)} /></div>
              <div><label>Height (mm) *</label><input type="number" min={0} value={h} onChange={(e) => setH(e.target.value)} /></div>
              <div><label>Quantity</label><input type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} /></div>
              <div>
                <label>Pixel pitch from</label>
                <SearchSelect value={pitchFrom} onChange={(v) => { setPitchFrom(v); if (pitchTo && Number(pitchTo) <= Number(v)) setPitchTo(''); }} allowEmpty placeholder="Any" options={pitchOpts()} />
              </div>
              <div>
                <label>Pixel pitch to</label>
                <SearchSelect value={pitchTo} onChange={setPitchTo} allowEmpty placeholder="Any" options={pitchOpts(pitchFrom ? Number(pitchFrom) : undefined)} />
              </div>
              <div>
                <label>Brightness</label>
                <SearchSelect value={ledBright} onChange={setLedBright} allowEmpty placeholder="Any" options={optionsFor(lists, 'led_brightness', [])} />
              </div>
              <div>
                <label>Required ratio</label>
                <SearchSelect value={ratioId} onChange={setRatioId} allowEmpty placeholder="Any ratio" options={ratioOptions} />
                {ratioOff && (
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--warn, #b45309)' }}>
                    {Number(w)}×{Number(h)} is not within ±3% of this ratio. Closest sizes:{' '}
                    {ratioFix.map((s, i) => (
                      <button key={i} type="button" className="ghost" style={{ fontSize: 12, padding: '1px 6px', marginLeft: 4 }}
                        onClick={() => { setW(String(s.w)); setH(String(s.h)); }}>
                        {s.w}×{s.h}
                      </button>
                    ))}
                  </p>
                )}
              </div>
              <div>
                <label>Cut cabinets</label>
                <SearchSelect value={cut} onChange={(v) => setCut(v === 'exclude' ? 'exclude' : 'allow')}
                  options={[{ value: 'allow', label: 'Allow' }, { value: 'exclude', label: 'No (whole cabinets only)' }]} />
              </div>
              <div>
                <label>Transparent</label>
                <SearchSelect value={transparent} onChange={(v) => setTransparent(v || 'any')} options={yesNoAny} />
              </div>
              <div>
                <label>Service type</label>
                <SearchSelect value={serviceType} onChange={(v) => setServiceType(v || 'either')}
                  options={optionsFor(lists, 'service_type', [{ value: 'either', label: 'Either' }, { value: 'front', label: 'Front' }, { value: 'rear', label: 'Rear' }])} />
              </div>
              <div>
                <label>Module type</label>
                <SearchSelect value={moduleType} onChange={(v) => setModuleType(v || 'any')}
                  options={optionsFor(lists, 'module_type', [{ value: 'any', label: 'Any' }, { value: 'smd', label: 'Standard (SMD)' }, { value: 'gob', label: 'GOB' }, { value: 'cob', label: 'COB' }, { value: 'transparent', label: 'Transparent' }])
                    .filter((o) => ['any', 'smd', 'gob', 'cob', 'transparent'].includes(o.value))} />
              </div>
              <div>
                <label>Manufacturer</label>
                <SearchSelect value={manufacturerId} onChange={setManufacturerId} allowEmpty placeholder="Any"
                  options={manufacturers.map((m) => ({ value: String(m.id), label: m.name ?? '' }))} />
              </div>
            </div>
          ) : (
            <div className="grid3">
              <div>
                <label>Size</label>
                <SearchSelect value={size} onChange={setSize} allowEmpty placeholder="Any size" options={sizes.map((n) => ({ value: String(n), label: `${n}"` }))} />
              </div>
              <div>
                <label>Brightness</label>
                <SearchSelect value={lcdBright} onChange={setLcdBright} allowEmpty placeholder="Any" options={optionsFor(lists, 'lcd_brightness', [])} />
              </div>
              <div>
                <label>Direct sun</label>
                <SearchSelect value={directSun} onChange={(v) => setDirectSun(v || 'no')} options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} />
              </div>
              <div>
                <label>Run time</label>
                <SearchSelect value={runTime} onChange={setRunTime} allowEmpty placeholder="—" options={optionsFor(lists, 'run_time', [])} />
              </div>
              <div>
                <label>Brand</label>
                <SearchSelect value={brand} onChange={setBrand} allowEmpty placeholder="Any brand" options={optionsFor(lists, 'lcd_brand', [])} />
              </div>
              <div><label>Quantity</label><input type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} /></div>
            </div>
          )}

          <div style={{ marginTop: 10, display: 'flex', gap: 8, alignItems: 'center' }}>
            <button className="primary" disabled={busy} onClick={() => void (kind === 'LED' ? findLed() : findLcd())}>
              {busy ? 'Searching…' : kind === 'LED' ? 'Find screens' : 'Find displays'}
            </button>
            {err && <span className="error">{err}</span>}
          </div>

          {kind === 'LED' && ledResults && (
            <div className="table-wrap" style={{ marginTop: 10 }}>
              {ledResults.length === 0 ? (
                <p className="muted">No screen matches. {ledReasons.join(' ')}</p>
              ) : (
                <table>
                  <thead>
                    <tr><th>Screen</th><th>Manufacturer</th><th className="cell-num">Pitch</th><th>Built size</th><th>Ratio</th><th>Cut?</th><th className="cell-num" title="Per screen with what is known so far — freight, metalwork and installation are added in the next steps">Price so far</th><th /></tr>
                  </thead>
                  <tbody>
                    {ledResults.map((o) => (
                      <tr key={`${o.productId}-${o.rotated ? 1 : 0}`}>
                        <td>{o.model}{o.rotated ? ' (rotated)' : ''}</td>
                        <td>{o.manufacturerName ?? '—'}</td>
                        <td className="cell-num">{o.pixelPitchMm} mm</td>
                        <td>{o.widthMm}×{o.heightMm} mm</td>
                        <td>{o.ratioLabel ?? '—'}</td>
                        <td>{o.cutCabinetSuggested ? 'yes' : '—'}</td>
                        <td className="cell-num">{money(prices[`${o.productId}:${o.rotated ? 1 : 0}`])}</td>
                        <td><button className="primary" disabled={busy} onClick={() => void addLed(o)}>Add</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {kind === 'LCD' && lcdResults && (
            <div className="table-wrap" style={{ marginTop: 10 }}>
              {lcdResults.length === 0 ? (
                <p className="muted">No display matches. {lcdReasons.join(' ')}</p>
              ) : (
                <table>
                  <thead><tr><th>Option</th><th>Display</th><th>Brand</th><th className="cell-num">Size</th><th className="cell-num">Display sell</th><th /></tr></thead>
                  <tbody>
                    {lcdResults.map((o) => (
                      <tr key={`${o.tier}-${o.displayId}`}>
                        <td className="muted">{o.label}</td>
                        <td>{o.model}</td>
                        <td>{o.brand ?? '—'}</td>
                        <td className="cell-num">{o.sizeIn != null ? `${o.sizeIn}"` : '—'}</td>
                        <td className="cell-num">{money(o.sellAud)}</td>
                        <td><button className="primary" disabled={busy} onClick={() => void addLcd(o)}>Add</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
