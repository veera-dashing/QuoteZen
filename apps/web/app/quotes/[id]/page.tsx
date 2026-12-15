'use client';

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { createPortal } from 'react-dom';
import { api, ApiError, downloadFile, getRole, uploadFile } from '@/lib/api';
import SearchSelect from '@/components/SearchSelect';
import RecordForm from '@/components/RecordForm';
import FastEntry from '@/components/FastEntry';
import type { Row, TableDef } from '@/lib/types';
import type { LedIntakeInput } from '@quotezen/shared';
import { UnsavedGuardProvider, useFormDirty, useUnsavedGuard } from '@/components/UnsavedGuard';
import { optionsFor, useOptionLists } from '@/lib/option-lists';

interface Opt { id: string; name?: string; model?: string; sell?: string | null; totalCost?: string | null; usd?: string | null; category?: string; code?: string; brand?: string | null; years?: number; rate?: string | number | null; isCob?: boolean; gobIncluded?: boolean | null; backcoverCost?: string | null; sizeInch?: string | number | null }

/**
 * A NEW screen pre-selects the 3-year warranty. This mirrors the `standard_warranty_years` setting
 * (3) — the cover already baked into a display's catalog cost — so the default is price-neutral:
 * the LCD warranty line is only raised for years BEYOND the baseline, and LED prices nothing from it.
 * Matched on `years`, not on the option's name, so renaming the catalog row doesn't break the default.
 */
const DEFAULT_WARRANTY_YEARS = 3;

/** The catalog row a new screen should default its warranty to (undefined → leave unset). */
const defaultWarranty = (rows: readonly Opt[] | undefined): Opt | undefined =>
  rows?.find((o) => Number(o.years) === DEFAULT_WARRANTY_YEARS);

/**
 * A NEW screen gets the standard SeenCMP media player by default (qty 1) — unless the quote says the
 * client supplies their own. The user can still change or remove it. Matched by name, as the two
 * catalogues name it differently:
 *   • LED components (`mediaplayers`): "SeenCMP Mediaplayer" (not the Wide Temperature / Mini variants);
 *   • LCD items (`display_catalog`, Mediaplayers): "SeenCMP Windows Mediaplayer (F106D …)".
 */
const defaultLedMediaplayer = (rows: readonly Opt[] | undefined): Opt | undefined =>
  rows?.find((o) => (o.name ?? o.model ?? '').trim().toLowerCase() === 'seencmp mediaplayer');
const defaultLcdMediaplayer = (rows: readonly Opt[]): Opt | undefined =>
  rows.find(
    (o) =>
      (o.category ?? '').toLowerCase().includes('mediaplayer') &&
      /^seencmp windows mediaplayer\b/i.test((o.model ?? '').trim()) &&
      /f106d/i.test(o.model ?? ''),
  );
const clientSuppliesMediaplayer = (q: { mediaPlayerSupply?: string | null }): boolean =>
  (q.mediaPlayerSupply ?? '').toLowerCase().startsWith('client');
// A stored LED component row (as returned on the screen) — carries the componentType + the one FK id.
interface LedComponent {
  id: string; componentType: string; qty: number;
  controllerId?: string | null; ledPeripheralId?: string | null;
  mediaplayerId?: string | null; peripheralId?: string | null;
  // The API includes the joined catalogue row for whichever FK is set, so a component can be named
  // without re-fetching the four component catalogues.
  controller?: { name?: string | null } | null;
  ledPeripheral?: { name?: string | null } | null;
  mediaplayer?: { name?: string | null } | null;
  peripheral?: { name?: string | null } | null;
}

/** Ratio of the screen as built (from its pixel grid), snapped to a common label when close. */
const COMMON_RATIOS: Array<[string, number]> = [
  ['16:9', 16 / 9], ['9:16', 9 / 16], ['4:3', 4 / 3], ['3:4', 3 / 4], ['1:1', 1], ['16:10', 1.6], ['10:16', 0.625],
  ['21:9', 21 / 9], ['9:21', 9 / 21], ['32:9', 32 / 9], ['9:32', 9 / 32], ['2:1', 2], ['1:2', 0.5], ['3:1', 3], ['1:3', 1 / 3],
];
const builtRatioLabel = (wpx: number | null | undefined, hpx: number | null | undefined): string | null => {
  if (!wpx || !hpx) return null;
  const r = wpx / hpx;
  const near = COMMON_RATIOS.find(([, v]) => Math.abs(r - v) / v <= 0.02);
  return near ? near[0] : r >= 1 ? `${r.toFixed(2)}:1` : `1:${(1 / r).toFixed(2)}`;
};
/** Size of the screen as built (pixels × pitch); falls back to the requested opening. */
const builtSizeLabel = (s: {
  resolutionWpx: number | null; resolutionHpx: number | null;
  desiredWidthMm?: number | null; desiredHeightMm?: number | null;
  ledProduct?: { pixelPitchH?: string | number | null; pixelPitchV?: string | number | null } | null;
}): string => {
  const ph = Number(s.ledProduct?.pixelPitchH ?? 0);
  const pv = Number(s.ledProduct?.pixelPitchV ?? s.ledProduct?.pixelPitchH ?? 0);
  if (s.resolutionWpx && s.resolutionHpx && ph > 0 && pv > 0) {
    return `${Math.round(s.resolutionWpx * ph)}×${Math.round(s.resolutionHpx * pv)}mm`;
  }
  return Number(s.desiredWidthMm) > 0 && Number(s.desiredHeightMm) > 0
    ? `${Math.round(Number(s.desiredWidthMm))}×${Math.round(Number(s.desiredHeightMm))}mm (opening)`
    : '';
};

/** Human name for a stored component row, from whichever joined catalogue row is present. */
const ledComponentName = (c: LedComponent): string =>
  c.controller?.name ?? c.ledPeripheral?.name ?? c.mediaplayer?.name ?? c.peripheral?.name ?? '—';

interface LedScreen {
  id: string; screenName: string | null; qty: number;
  resolutionWpx: number | null; resolutionHpx: number | null; priceTotal: string | null;
  orientation?: string | null;
  aspectRatio?: { ratioLabel: string } | null;
  // Full-edit pre-fill (V4): the panel + geometry inputs finalised at add time.
  ledProductId?: string | null; desiredWidthMm?: number | null; desiredHeightMm?: number | null;
  rotateCabinets?: boolean; aspectRatioId?: string | null;
  labourHours?: string | number | null;         // hours actually used to price this screen
  labourHoursOverride?: string | number | null; // manual install hours; null = estimated
  sharedController?: boolean | null;            // one controller drives every unit of this row
  recessDepthMm?: number | null; // AA1 — recess/cavity depth (mm)
  sunExposure?: string | null;   // AA1 — sun exposure at this screen's position
  wallSubstrate?: string | null; // AA1 — what this screen mounts to
  controllerLocation?: string | null;  // AA1 — where this screen's controller lives
  spaceAroundScreenMm?: number | null; // space around this screen (mm)
  spaceTopMm?: number | null; spaceBottomMm?: number | null; spaceLeftMm?: number | null; spaceRightMm?: number | null; // #37
  airsideLandside?: string | null; // #6 — per screen
  serviceType?: string | null; moduleType?: string | null; allowCutCabinets?: boolean | null; // #46 / #22 / #50
  sharedDevicePlayers?: number | null; sharedDeviceScreens?: number | null; // AA5 — ratio for this screen
  // The attached LED product (model) + its manufacturer, for the "Manufacturer - Model" row label.
  ledProduct?: { model: string; isCob?: boolean | null; gobIncluded?: boolean | null; pixelPitchH?: string | number | null; brightnessNits?: number | null; manufacturer?: { name: string } | null } | null;
  components?: LedComponent[];
  intakeAnswers?: LedIntakeInput | null;
  // Secondary options/services (Form 2) — raw FK scalars + housing/notes, used to pre-fill the editor.
  gobId?: string | null; frameId?: string | null; trimId?: string | null; hangingBarId?: string | null;
  engineeringId?: string | null; installMethodId?: string | null; freightOptionId?: string | null;
  warrantyId?: string | null; serviceHoursId?: string | null; accessEquipmentId?: string | null;
  coatingId?: string | null; highResolution?: boolean | null; // AA4 — coating + high-resolution add-ons
  backCover?: boolean; frameNote?: string | null; serviceDescriptionSuffix?: string | null;
  contentRatio?: string | null; contentSupplier?: string | null; flatnessRequired?: boolean | null;
}
// A stored LCD line item (as returned on the screen), used to pre-fill the LCD edit form.
interface LcdItem {
  id: string; itemType: LcdItemType; displayId?: string | null;
  description?: string | null; qty: number; unitCost?: string | null; unitSell?: string | null;
}
interface LcdScreen {
  id: string; screenName: string | null; priceTotal: string | null;
  // The attached display (model) for the row label.
  display?: { model: string; sizeInch?: string | number | null } | null;
  // Full-edit pre-fill (V4).
  orientation?: string | null; displayId?: string | null;
  installMethodId?: string | null; serviceHoursId?: string | null; warrantyId?: string | null;
  recessDepthMm?: number | null; // AA1 — recess/cavity depth (mm)
  sunExposure?: string | null;   // AA1 — sun exposure at this screen's position
  wallSubstrate?: string | null; // AA1 — what this screen mounts to
  controllerLocation?: string | null;  // AA1 — where this screen's controller lives
  spaceAroundScreenMm?: number | null; // space around this screen (mm)
  spaceTopMm?: number | null; spaceBottomMm?: number | null; spaceLeftMm?: number | null; spaceRightMm?: number | null; // #37
  airsideLandside?: string | null; // #6 — per screen
  sharedDevicePlayers?: number | null; sharedDeviceScreens?: number | null; // AA5 — ratio for this screen
  // AA3a — site/requirement fields (selection rules).
  requiresAndroid?: boolean | null; maxDepthMm?: number | null; needsPc?: boolean | null; needsHardDrive?: boolean | null;
  // Intake form v2 — LCD screen-level requirement/preference fields.
  brightnessNits?: number | null; dutyCycle?: string | null; preferredBrand?: string | null;
  items?: LcdItem[];
}
interface Licence { id: string; screenType: string; tier: string; qty: number; isInteractive: boolean }
interface Quote {
  id: string; jobReference: string; status: string; lockVersion: number;
  clientId: string | null; locationId: string | null;
  // Resolved lookups (the API includes them) — used by the summary panel for display.
  client?: { name: string } | null; location?: { name: string } | null;
  // Uploaded quote documents (present when included) — the summary shows the count only.
  documents?: QuoteDoc[];
  // Quote-level PI / commercial fields (U1).
  requestedShippingDate?: string | null; siteAddress?: string | null; sitePostcode?: string | null; projectNotes?: string | null;
  // AA1 — site/context intake fields (one-per-quote site details).
  endCustomer?: string | null; airsideLandside?: string | null;
  powerDataAvailable?: string | null;
  windowFacing?: boolean | null;
  // AA5 — software/hardware dependency intake fields (Group E). Descriptive; no pricing impact.
  mediaPlayerSupply?: string | null;
  storeSizeSqm?: string | null; customContentCuration?: boolean | null;
  pcRequired?: boolean | null; hardDriveRequired?: boolean | null;
  // AA6a — commercial intake fields (Group F). Descriptive/advisory; no pricing impact.
  priceSensitivity?: 'budget' | 'balanced' | 'premium' | null;
  budgetAud?: string | null; tenureMonths?: number | null;
  clientMustHaves?: string | null; needsSolutionsEngineer?: boolean | null;
  // Intake form v2 — quote-level fields.
  accountExec?: string | null;
  discountPct?: string | null; // stored as a fraction 0..1
  discountNote?: string | null; // manager justification, required above 5%
  discountScope?: 'one_off' | 'recurring' | null; // U5 — upfront vs every renewal
  discountMode?: 'stack' | 'item_only' | null; // V2 — item+quote discount vs per-item only
  totalEquipment: string; totalServices: string; totalRecurring: string; grandTotal: string;
  /** Bumped by every save on the quote (incl. a screen re-edit whose price didn't change). */
  updatedAt?: string;
  currency?: { code: string } | null;
  ledScreens: LedScreen[]; lcdScreens: LcdScreen[]; licences: Licence[];
  viewers?: Array<{ user: { id: string; name: string; email: string } }>;
}
interface Risk { category: 'technical' | 'commercial' | 'delivery'; description: string; severity: 'low' | 'medium' | 'high'; mitigation: string | null; seq?: number }
interface Audit { id: string; action: string; fieldName: string | null; oldValue: string | null; newValue: string | null; changedAt: string; user?: { name: string } }
interface QuoteDoc { id: string; originalName: string; mimeType: string; sizeBytes: number; version: number; uploadedBy: { id: string; name: string } | null; createdAt: string }

// New flow (SOP V9): Customer → Job → Screens (choose the screen last) → Licence & Support → Review.
// Customer and Job are the old Details step split in two; both edit the same quote header.
const STEPS = ['Customer', 'Job', 'Screens', 'Licence & Support', 'Review'] as const;
const SCREENS_STEP = 2;

// Feedback #41 / #58 — the whole wizard shares one unsaved-changes guard (see components/UnsavedGuard).
export default function QuoteWizard() {
  return (
    <UnsavedGuardProvider>
      <QuoteWizardInner />
    </UnsavedGuardProvider>
  );
}

/**
 * Feedback #24 — which section of the page the user is in: the last `[data-section]` heading that has
 * scrolled up under the sticky wizard bar. Shown in the bar ("› Components").
 */
function useCurrentSection(offsetPx: number, deps: unknown[]): string | null {
  const [section, setSection] = useState<string | null>(null);
  useEffect(() => {
    const pick = () => {
      let current: string | null = null;
      document.querySelectorAll<HTMLElement>('[data-section]').forEach((el) => {
        if (el.offsetParent !== null && el.getBoundingClientRect().top <= offsetPx) current = el.dataset.section ?? null;
      });
      setSection(current);
    };
    pick();
    window.addEventListener('scroll', pick, { passive: true });
    window.addEventListener('resize', pick);
    return () => {
      window.removeEventListener('scroll', pick);
      window.removeEventListener('resize', pick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offsetPx, ...deps]);
  return section;
}

function QuoteWizardInner() {
  const { id } = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  // Unified create + edit: `/quotes/new` renders this same wizard with the Customer step in CREATE mode
  // (no separate create page). On first save it navigates to /quotes/:id?step=1 (the Job step).
  const isNew = id === 'new';
  const [quote, setQuote] = useState<Quote | null>(null);
  const [step, setStep] = useState(() => (isNew ? 0 : Number(searchParams.get('step')) || 0));
  const [error, setError] = useState<string | null>(null);
  // Raised when the user advances past Select Screens without having added any — see NoScreensDialog.
  const [noScreensPrompt, setNoScreensPrompt] = useState(false);
  // Collapsible Quote-summary panel — remembered across steps/quotes (handy on smaller screens).
  const [summaryOpen, setSummaryOpen] = useState(true);
  useEffect(() => {
    if (typeof window !== 'undefined') setSummaryOpen(window.localStorage.getItem('quotezen_summary_open') !== '0');
  }, []);
  const toggleSummary = useCallback((open: boolean) => {
    setSummaryOpen(open);
    if (typeof window !== 'undefined') window.localStorage.setItem('quotezen_summary_open', open ? '1' : '0');
  }, []);

  const refetch = useCallback(async () => {
    if (isNew) return;
    setQuote(await api<Quote>(`/quotes/${id}`));
  }, [id, isNew]);

  useEffect(() => {
    refetch().catch((e) => setError(e.message));
  }, [refetch]);

  // Feedback #14 — every step change (Next, Back, Skip, a step tab) starts at the top of the new
  // step; before, the page kept the old scroll position and opened mid-way down the next step.
  useEffect(() => {
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
  }, [step]);

  // Feedback #41 — every step change goes through the unsaved-changes guard.
  const unsaved = useUnsavedGuard();
  const goStep = (n: number) => unsaved.guard(() => setStep(n));
  const leaveQuote = () => unsaved.guard(() => router.push('/quotes'));

  // Feedback #29 / #24 — the step bar sticks under the page header; measure the header so it sits
  // right below it (its height changes with the window width).
  const [headerH, setHeaderH] = useState(0);
  useEffect(() => {
    const measure = () => setHeaderH(document.querySelector('.qheader')?.getBoundingClientRect().height ?? 0);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barH, setBarH] = useState(0);
  useEffect(() => {
    const el = barRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setBarH(el.getBoundingClientRect().height));
    ro.observe(el);
    return () => ro.disconnect();
  });
  const section = useCurrentSection(headerH + barH + 12, [step, quote?.updatedAt]);
  const screenCount = (quote?.ledScreens.length ?? 0) + (quote?.lcdScreens.length ?? 0);
  const next = () => {
    // Configuring a screen without adding it saves nothing, and that is easy to miss — confirm before
    // moving on from the Screens step.
    if (step === SCREENS_STEP && screenCount === 0) {
      unsaved.guard(() => setNoScreensPrompt(true));
      return;
    }
    goStep(step + 1);
  };

  if (error) return <div className="error">{error}</div>;
  if (!isNew && !quote) return <div className="muted">Loading…</div>;

  return (
    <div>
      <div className="topbar">
        <h1>
          {isNew ? 'New quote' : quote!.jobReference}{' '}
          {!isNew && <span className="pill status-badge">{quote!.status.replace('_', ' ')}</span>}
        </h1>
        {!isNew && (
          <span className="muted">
            {quote!.currency?.code} {dollars(quote!.grandTotal)}
          </span>
        )}
      </div>

      {/* Feedback #29 / #24 / #57 — a sticky bar: clickable steps, Back / Next at the top, the section
          of the page you are in, and (Select Screens) the screen being worked on — see #wizard-bar-slot. */}
      <div ref={barRef} className="wizard-bar" style={{ top: headerH }}>
        <div className="wizard-bar-row">
          <div className="stepper" style={{ margin: 0 }}>
            {STEPS.map((s, i) => {
              // In create mode only Customer is reachable until the draft exists; later steps are disabled.
              const locked = isNew && i > 0;
              return (
                <button
                  type="button"
                  key={s}
                  className={`step${i === step ? ' active' : ''}${locked ? ' disabled' : ''}`}
                  style={locked ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
                  disabled={locked}
                  aria-current={i === step ? 'step' : undefined}
                  onClick={() => { if (!locked && i !== step) goStep(i); }}
                >
                  {i + 1}. {s}
                </button>
              );
            })}
          </div>
          {section && <span className="wizard-section" title="The section of the page you are in">› {section}</span>}
          {!isNew && (
            <div className="wizard-bar-nav">
              <button type="button" className="ghost" onClick={() => (step === 0 ? leaveQuote() : goStep(step - 1))}>
                {step === 0 ? '← Quotes' : '← Back'}
              </button>
              {step < STEPS.length - 1 && (
                <button type="button" className="primary" onClick={next}>Next →</button>
              )}
            </div>
          )}
        </div>
        <div id="wizard-bar-slot" />
      </div>

      {/* In create mode there's no persisted quote yet, so the summary aside isn't shown. */}
      {isNew ? (
        <>{step === 0 && <DetailsStep quote={quote} part="customer" onChange={refetch} />}</>
      ) : (
        <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <div style={{ flex: '1 1 480px', minWidth: 0 }}>
            {step === 0 && <DetailsStep quote={quote} part="customer" onChange={refetch} />}
            {step === 1 && <DetailsStep quote={quote} part="job" onChange={refetch} />}
            {step === SCREENS_STEP && <SelectScreensStep quote={quote!} onChange={refetch} />}
            {step === 3 && <LicenceStep quote={quote!} onChange={refetch} />}
            {step === 4 && <ReviewStep quote={quote!} onChange={refetch} />}
          </div>
          {summaryOpen && <QuoteSummary quote={quote!} stepIndex={step} onHide={() => toggleSummary(false)} stickyTop={headerH + barH + 8} />}
          {/* When hidden, the restore control is a FIXED floating side-tab pinned to the right edge
              (position: fixed → out of flow), so the left panel reclaims the full width and no
              layout row is spent on it. */}
          {!summaryOpen && (
            <button
              className="summary-tab"
              onClick={() => toggleSummary(true)}
              title="Show quote summary"
              aria-label="Show quote summary"
            >
              ◀ Summary
            </button>
          )}
        </div>
      )}

      {noScreensPrompt && (
        <NoScreensDialog
          onCancel={() => setNoScreensPrompt(false)}
          onContinue={() => { setNoScreensPrompt(false); goStep(step + 1); }}
        />
      )}

      {!isNew && (
      <div className="step-actions">
        {/* On the first step there is no previous step to go to, but the button shouldn't be a dead
            end — Back then means "leave this quote", returning to the list. */}
        <button onClick={() => (step === 0 ? leaveQuote() : goStep(step - 1))}>
          {step === 0 ? '← Back to quotes' : '← Back'}
        </button>
        {step < STEPS.length - 1 && (
          <>
            <button className="ghost" onClick={() => goStep(step + 1)}>
              Skip
            </button>
            <button className="primary" onClick={next}>
              Next →
            </button>
          </>
        )}
      </div>
      )}
    </div>
  );
}

// Feedback #70 — money is shown in whole dollars only (no cents) everywhere on the quote. Display only:
// stored values and inputs keep their full precision.
/** Field names that hold money — their values are shown as whole dollars in raw/diff views (#70). */
const MONEY_KEY = /(total|sell|price|cost|amount|aud|fee|discounted)$/i;
const wholeIfMoney = (key: string | null | undefined, v: unknown): unknown =>
  key && MONEY_KEY.test(key) && v !== null && v !== '' && (typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v))
    ? Math.round(Number(v))
    : v;
/** JSON.stringify that shows money fields in whole dollars. */
const jsonWholeDollars = (v: unknown, indent?: number): string =>
  JSON.stringify(v, (k, val: unknown) => wholeIfMoney(k, val), indent);

function dollars(value: string | number | null | undefined): string {
  return Math.round(Number(value ?? 0)).toLocaleString();
}

// A small helper: money formatted with the quote's currency code (falls back to a plain number).
function fmtMoney(value: string | number | null | undefined, code?: string | null): string {
  const s = dollars(value);
  return code ? `${code} ${s}` : s;
}

// A screen's display label: user-set name wins; else "LED/LCD <manufacturer?> - <model?>"; else "Screen N".
function ledSummaryLabel(s: LedScreen, i: number): string {
  if (s.screenName?.trim()) return s.screenName.trim();
  const mfr = s.ledProduct?.manufacturer?.name;
  const model = s.ledProduct?.model;
  if (model) return `LED ${mfr ? `${mfr} - ` : ''}${model}`;
  return `Screen ${i + 1}`;
}
function lcdSummaryLabel(s: LcdScreen, i: number): string {
  if (s.screenName?.trim()) return s.screenName.trim();
  const model = s.display?.model;
  if (model) return `LCD ${model}`;
  return `Screen ${i + 1}`;
}

// Persistent, stage-aware right-hand summary of the live quote. Read-only; purely reflects `quote`
// (+ the current step for emphasis). Shown only in edit mode (a real quote exists).
function QuoteSummary({ quote, stepIndex, onHide, stickyTop }: { quote: Quote; stepIndex: number; onHide?: () => void; stickyTop?: number }) {
  // Discount cap/threshold from the admin-maintained policy (same shape DetailsStep fetches). Fetched
  // once here so the summary can flag over-cap without lifting state through the wizard.
  const [capPct, setCapPct] = useState(12);
  useEffect(() => {
    api<{ capPct: number; noteThresholdPct: number }>('/quotes/discount-policy')
      .then((p) => setCapPct(Math.round(p.capPct * 1000) / 10))
      .catch(() => {});
  }, []);

  const code = quote.currency?.code ?? null;
  const led = quote.ledScreens ?? [];
  const lcd = quote.lcdScreens ?? [];
  const lineCount = led.length + lcd.length;
  // Units = Σ screen qty (LED carries qty; LCD qty lives on item rows → default 1 per screen).
  const unitCount = led.reduce((a, s) => a + (Number(s.qty) || 1), 0) + lcd.length;
  const docCount = quote.documents?.length ?? 0;

  // Discount: quote-level %, or "—" when it inherits the client/system default.
  const discPctNum =
    quote.discountPct != null && quote.discountPct !== '' ? Number(quote.discountPct) * 100 : null;
  const discOverCap = discPctNum != null && discPctNum > capPct;

  // Completeness checklist — a sensible set of required fields; count satisfied vs total.
  const checks: boolean[] = [
    !!quote.jobReference?.trim(),                 // job reference set
    !!quote.clientId,                             // client set
    !!quote.locationId,                           // location set
    lineCount > 0,                                // at least one screen
    // each LED screen has product + width + height
    led.every((s) => s.ledProductId != null && (s.desiredWidthMm ?? 0) > 0 && (s.desiredHeightMm ?? 0) > 0),
    // each LCD screen has at least one display item
    lcd.every((s) => (s.items ?? []).some((it) => it.itemType === 'display' && it.displayId != null)),
  ];
  const satisfied = checks.filter(Boolean).length;
  const total = checks.length;
  const unsatisfied = total - satisfied;
  const pct = total === 0 ? 0 : Math.round((satisfied / total) * 100);

  // Stage-aware emphasis: which section gets the accent border for the current step.
  //  0 Customer, 1 Job → Completeness · 2 Screens → Screens + Stats
  //  3 Licence & Support → Totals · 4 Review → Totals + Discount
  // Discount follows its control: it is set in the Review step, against the final figure.
  const emph = (section: 'stats' | 'screens' | 'discount' | 'completeness' | 'totals'): boolean => {
    switch (stepIndex) {
      case 0:
      case 1: return section === 'completeness';
      case SCREENS_STEP: return section === 'screens' || section === 'stats';
      case 3: return section === 'totals';
      case 4: return section === 'totals' || section === 'discount';
      default: return false;
    }
  };
  const accent = (on: boolean): CSSProperties =>
    on ? { borderLeft: '3px solid var(--accent)', paddingLeft: 11 } : {};

  const sectionTitle: CSSProperties = {
    fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.06em',
    color: 'var(--muted)', margin: '0 0 8px', fontWeight: 600,
  };

  const MAX_SCREENS = 8;
  const screenRows: Array<{ kind: 'LED' | 'LCD'; label: string }> = [
    ...led.map((s, i) => ({ kind: 'LED' as const, label: ledSummaryLabel(s, i) })),
    ...lcd.map((s, i) => ({ kind: 'LCD' as const, label: lcdSummaryLabel(s, i) })),
  ];

  return (
    <aside
      style={{
        // Prefer ~300px; may shrink (not grow) so it wraps cleanly and never overflows narrow viewports.
        flex: '1 1 300px', maxWidth: 340, minWidth: 240,
        // Sits below the sticky page header + wizard bar (feedback #29) instead of sliding under them.
        position: 'sticky', top: stickyTop ?? 16, alignSelf: 'flex-start',
      }}
    >
      <div className="card" style={{ marginBottom: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
          <h3 style={{ margin: 0, fontSize: 15 }}>Quote summary</h3>
          {onHide && (
            <button className="ghost" onClick={onHide} title="Hide summary" aria-label="Hide summary" style={{ padding: '2px 8px' }}>
              ✕ Hide
            </button>
          )}
        </div>

        {/* 1 — identity */}
        <div style={{ marginBottom: 16 }}>
          <div className="list-row" style={{ padding: '5px 0' }}>
            <span className="muted">Client</span><span>{quote.client?.name ?? '—'}</span>
          </div>
          <div className="list-row" style={{ padding: '5px 0' }}>
            <span className="muted">Site</span>
            <span style={{ textAlign: 'right' }}>{quote.location?.name ?? quote.siteAddress ?? '—'}</span>
          </div>
          <div className="list-row" style={{ padding: '5px 0', borderBottom: 'none' }}>
            <span className="muted">Job ref</span><span>{quote.jobReference || '—'}</span>
          </div>
        </div>

        {/* 2 — stats */}
        <div style={{ ...accent(emph('stats')), marginBottom: 16 }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
            {[
              { label: 'Lines', value: lineCount },
              { label: 'Units', value: unitCount },
              { label: 'Docs', value: docCount },
            ].map((s) => (
              <div key={s.label} style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '8px 10px', textAlign: 'center' }}>
                <div style={{ fontSize: 18, fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>{s.value}</div>
                <div className="muted" style={{ fontSize: 11 }}>{s.label}</div>
              </div>
            ))}
          </div>
        </div>

        {/* 3 — screens */}
        <div style={{ ...accent(emph('screens')), marginBottom: 16 }}>
          <p style={sectionTitle}>Screens</p>
          {screenRows.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>No screens yet.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {screenRows.slice(0, MAX_SCREENS).map((r, i) => (
                <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
                  <span className="pill" style={{ fontSize: 10, padding: '0 6px', flex: '0 0 auto' }}>{r.kind}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
                </div>
              ))}
              {screenRows.length > MAX_SCREENS && (
                <span className="muted" style={{ fontSize: 12 }}>+{screenRows.length - MAX_SCREENS} more</span>
              )}
            </div>
          )}
        </div>

        {/* 4 — discount */}
        <div style={{ ...accent(emph('discount')), marginBottom: 16 }}>
          <p style={sectionTitle}>Discount</p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 15, fontWeight: 600 }}>{discPctNum != null ? `${discPctNum}%` : '—'}</span>
            <span
              className="pill"
              style={{
                fontSize: 11,
                color: discOverCap ? 'var(--danger)' : 'var(--ok)',
                borderColor: discOverCap ? 'var(--danger)' : 'var(--ok)',
              }}
            >
              {discOverCap ? 'Over cap' : 'Within cap'}
            </span>
          </div>
          {quote.discountMode && (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Mode: {quote.discountMode === 'stack' ? 'Stack (item + quote)' : 'Per-item only'}
            </p>
          )}
        </div>

        {/* 5 — completeness */}
        <div style={{ ...accent(emph('completeness')), marginBottom: 16 }}>
          <p style={sectionTitle}>Completeness</p>
          <div style={{ height: 8, borderRadius: 999, background: 'var(--surface-2)', border: '1px solid var(--border)', overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${pct}%`, background: unsatisfied === 0 ? 'var(--ok)' : 'var(--accent)', transition: 'width 0.2s' }} />
          </div>
          <p className="muted" style={{ margin: '6px 0 0', fontSize: 13, color: unsatisfied === 0 ? 'var(--ok)' : undefined }}>
            {unsatisfied === 0 ? 'All required fields complete ✓' : `${unsatisfied} required left`}
          </p>
        </div>

        {/* 6 — totals */}
        <div style={{ ...accent(emph('totals')) }}>
          <p style={sectionTitle}>Totals</p>
          <div className="list-row" style={{ padding: '5px 0' }}>
            <span className="muted">Grand total</span>
            <span style={{ fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(quote.grandTotal, code)}</span>
          </div>
          {Number(quote.totalRecurring) > 0 && (
            <div className="list-row" style={{ padding: '5px 0', borderBottom: 'none' }}>
              <span className="muted">Recurring</span>
              <span style={{ fontVariantNumeric: 'tabular-nums' }}>{fmtMoney(quote.totalRecurring, code)}</span>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

/**
 * The quote header, shown as two wizard steps (new flow): `customer` (job reference, client, Account
 * Exec, currency, sharing) and `job` (location, site, dates, notes, site context, commercial). Both
 * parts share this one component, so there is a single save / auto-save / conflict path, and every
 * save still sends the whole header (a part only hides the other part's fields, never clears them).
 */
function DetailsStep({ quote, part, onChange }: { quote: Quote | null; part: 'customer' | 'job'; onChange: () => Promise<void> }) {
  // Dual mode: `quote === null` → CREATE (no separate /quotes/new page); else EDIT the existing quote.
  const isNew = quote === null;
  const isCustomer = part === 'customer';
  const router = useRouter();
  const canWrite = getRole() !== 'viewer';
  const [jobReference, setJobReference] = useState(quote?.jobReference ?? '');
  const [clientId, setClientId] = useState(quote?.clientId ?? '');
  const [locationId, setLocationId] = useState(quote?.locationId ?? '');
  const [currencyCode, setCurrencyCode] = useState(quote?.currency?.code ?? 'AUD');
  // Project information / commercial (U1).
  const [requestedShippingDate, setRequestedShippingDate] = useState(
    quote?.requestedShippingDate ? quote.requestedShippingDate.slice(0, 10) : '',
  );
  const [siteAddress, setSiteAddress] = useState(quote?.siteAddress ?? '');
  const [sitePostcode, setSitePostcode] = useState(quote?.sitePostcode ?? '');
  const [projectNotes, setProjectNotes] = useState(quote?.projectNotes ?? '');
  // AA1 — site/context intake fields (one-per-quote site details from the intake questionnaire).
  // Feedback #6 — airside / landside is now asked per screen; keep any stored quote value on save.
  const [airsideLandside] = useState(quote?.airsideLandside ?? '');
  // AA5 — software/hardware dependency intake fields (Group E).
  const [mediaPlayerSupply, setMediaPlayerSupply] = useState(quote?.mediaPlayerSupply ?? '');
  const [storeSizeSqm, setStoreSizeSqm] = useState(
    quote?.storeSizeSqm != null && quote.storeSizeSqm !== '' ? String(quote.storeSizeSqm) : '',
  );
  // AA6a — commercial intake fields (Group F).
  // #8 — no longer edited here; kept so a stored value is sent back unchanged.
  const [priceSensitivity] = useState(quote?.priceSensitivity ?? '');
  const [budgetAud, setBudgetAud] = useState(
    quote?.budgetAud != null && quote.budgetAud !== '' ? String(quote.budgetAud) : '',
  );
  const [tenureMonths, setTenureMonths] = useState(
    quote?.tenureMonths != null ? String(quote.tenureMonths) : '',
  );
  const [clientMustHaves, setClientMustHaves] = useState(quote?.clientMustHaves ?? '');
  // #12 — the "needs a solutions engineer" question is hidden; its stored value is left as it is.
  // Intake form v2 — account exec and space around screen.
  const [accountExec, setAccountExec] = useState(quote?.accountExec ?? '');
  const optionLists = useOptionLists(); // #71
  const isAdmin = getRole() === 'admin';
  // Client + Location are required to APPROVE a quote, not to save one. They drive a hint only —
  // never a save block — so part-finished work is never stranded (e.g. the site address is known but
  // the location is still being confirmed). Completeness is enforced at finalisation, in changeStatus.
  const detailsIncomplete = !clientId || !locationId;
  // NOTE: the discount override (pct / scope / manager note) and its cap+threshold guardrail live in
  // the Review step — it is set after the final figure is known. Nothing here reads or writes it, so
  // a Details save never touches those columns.
  const [selectedViewers, setSelectedViewers] = useState<Set<string>>(
    () => new Set((quote?.viewers ?? []).map((v) => v.user.id)),
  );
  const [clients, setClients] = useState<Opt[]>([]);
  // Inline "new client" (reuses the admin clients drawer so there is ONE client-creation form).
  // `POST /admin/clients` is restricted to admin+sales, so manager/director — who can otherwise write
  // quotes — never see the create row, rather than meeting a 403 on save.
  const canCreateClient = isAdmin || getRole() === 'sales';
  const [clientTable, setClientTable] = useState<TableDef | null>(null);
  const [newClientOpen, setNewClientOpen] = useState(false);
  const [newClientName, setNewClientName] = useState('');
  const [clientMetaBusy, setClientMetaBusy] = useState(false);
  const [clientMetaErr, setClientMetaErr] = useState<string | null>(null);
  const [locations, setLocations] = useState<Opt[]>([]);
  const [currencies, setCurrencies] = useState<Opt[]>([]);
  const [viewers, setViewers] = useState<Array<{ id: string; name: string; email: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  // Auto-save status (P1-05.1): idle until the first edit, then saving → saved (with a timestamp).
  const [autoStatus, setAutoStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [savedAt, setSavedAt] = useState<string | null>(null);
  // `dirty` gates the debounced auto-save: set only by genuine user edits (never on mount/refetch).
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!canWrite) return;
    Promise.all([
      api<{ rows: Opt[] }>('/admin/clients?take=200'),
      api<{ rows: Opt[] }>('/admin/locations?take=200'),
      api<Opt[]>('/catalog/currencies'),
      api<Array<{ id: string; name: string; email: string }>>('/users/viewers'),
    ]).then(([c, l, cur, v]) => {
      setClients(c.rows);
      setLocations(l.rows);
      setCurrencies(cur);
      setViewers(v);
    });
  }, [canWrite]);

  // Feedback #5 / #71 — Seen's Account Exec names, maintained in Reference data → Drop-down lists. The
  // built-in names below are used until that list loads. The quote stores the name, so a name saved
  // before (e.g. a portal user) is kept as its own option instead of being silently cleared.
  const accountExecOptions = optionsFor(
    optionLists,
    'account_exec',
    ['Renee Petale', 'Travis Woods', 'Paula Campbell', 'Michael Jayaranjan'].map((n) => ({ value: n, label: n })),
    accountExec,
  );

  // Lazy-load the clients table definition only when the drawer is first opened: `/admin/_meta`
  // describes every registry table, so there's no reason to pull it on every quote-details view.
  // `typedName` is whatever was in the picker's search box — it seeds the drawer's Name field.
  const openNewClient = async (typedName: string) => {
    setClientMetaErr(null);
    setNewClientName(typedName);
    if (clientTable) {
      setNewClientOpen(true);
      return;
    }
    setClientMetaBusy(true);
    try {
      const r = await api<{ tables: TableDef[] }>('/admin/_meta');
      const def = r.tables.find((t) => t.resource === 'clients');
      if (!def) throw new Error('Client form is unavailable');
      setClientTable(def);
      setNewClientOpen(true);
    } catch (e) {
      setClientMetaErr(e instanceof Error ? e.message : 'Could not open the client form');
    } finally {
      setClientMetaBusy(false);
    }
  };

  // Create through the SAME endpoint the admin clients page posts to — one creation path, so the
  // default-discount seeding and the admin audit row both still happen. RecordForm closes itself on
  // success and keeps the drawer open (showing the message) if this throws.
  const saveNewClient = async (payload: Row) => {
    const created = await api<{ id: string | number; name?: string | null }>('/admin/clients', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const id = String(created.id);
    // The list endpoint orders by id asc, so a new row belongs at the end — appending keeps this
    // picker in the same order as every other client list in the app.
    setClients((prev) => [...prev, { id, name: created.name ?? String(payload.name ?? '') }]);
    setClientId(id);
    setDirty(true);
  };

  const toggleViewer = (id: string) => {
    setDirty(true);
    setSelectedViewers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // The shared PATCH path used by both the explicit Save button and the debounced auto-save. Always
  // sends the CURRENT lockVersion (refreshed by onChange after each success) so consecutive auto-saves
  // never trigger a self-inflicted 409 loop. On conflict it raises the banner and auto-save halts.
  const persist = useCallback(async (): Promise<boolean> => {
    setBusy(true);
    setErr(null);
    setConflict(false);
    setAutoStatus('saving');
    // Shared body for create + edit; blanks clear the field.
    const body = {
      jobReference,
      currencyCode,
      clientId: clientId ? Number(clientId) : null,
      locationId: locationId ? Number(locationId) : null,
      viewerUserIds: [...selectedViewers].map(Number),
      requestedShippingDate: requestedShippingDate || null,
      siteAddress: siteAddress.trim() ? siteAddress.trim() : null,
      sitePostcode: sitePostcode.trim() ? sitePostcode.trim() : null,
      projectNotes: projectNotes.trim() ? projectNotes.trim() : null,
      // AA1 — site/context intake fields (null clears).
      airsideLandside: airsideLandside || null,
      // AA5 — software/hardware dependency intake fields (null clears).
      mediaPlayerSupply: mediaPlayerSupply || null,
      storeSizeSqm: storeSizeSqm.trim() === '' ? null : Number(storeSizeSqm),
      // AA6a — commercial intake fields (null clears).
      priceSensitivity: priceSensitivity || null,
      budgetAud: budgetAud.trim() === '' ? null : Number(budgetAud),
      tenureMonths: tenureMonths.trim() === '' ? null : Number(tenureMonths),
      clientMustHaves: clientMustHaves.trim() ? clientMustHaves.trim() : null,
      // #12 — the hidden solutions-engineer flag is not sent (a hidden "No" would overwrite a stored Yes).
      // Intake form v2 — account exec and space around screen.
      accountExec: accountExec.trim() || null,
      // discountPct / discountNote / discountScope are deliberately NOT sent: they are owned by the
      // Review step. Including them here would let a Details auto-save overwrite a discount set later.
    };
    try {
      if (isNew) {
        // CREATE the draft from the Customer step, then continue to the Job step.
        // createQuoteSchema treats these fields as optional (not nullable), so drop null/empty values.
        const createBody = Object.fromEntries(
          Object.entries(body).filter(([, v]) => v !== null && !(Array.isArray(v) && v.length === 0)),
        );
        const created = await api<{ id: string }>('/quotes', { method: 'POST', body: JSON.stringify(createBody) });
        router.replace(`/quotes/${created.id}?step=1`);
        return true; // navigation unmounts this component
      }
      await api(`/quotes/${quote!.id}`, {
        method: 'PATCH',
        // Optimistic concurrency: server rejects (409) if the quote moved since we loaded it.
        body: JSON.stringify({ ...body, expectedVersion: quote!.lockVersion }),
      });
      await onChange(); // refetch → quote.lockVersion advances, so the next save uses the new token.
      setAutoStatus('saved');
      setSavedAt(new Date().toLocaleTimeString());
      return true;
    } catch (e) {
      setAutoStatus('idle');
      if (e instanceof ApiError && e.code === 'conflict') setConflict(true);
      else setErr(e instanceof Error ? e.message : 'Save failed');
      return false;
    } finally {
      setBusy(false);
    }
  }, [isNew, router, quote, jobReference, currencyCode, clientId, locationId, selectedViewers, requestedShippingDate, siteAddress, sitePostcode, projectNotes, airsideLandside, mediaPlayerSupply, storeSizeSqm, priceSensitivity, budgetAud, tenureMonths, clientMustHaves, accountExec, onChange]);

  const save = persist;

  // Save/Create. An admin over the cap is NOT hard-stopped — the inline warning banner flags it and the
  // server audits the override; a non-admin over the cap is blocked (disabled button + server 403).
  const handleSave = () => {
    setDirty(false);
    void save();
  };

  // Debounced auto-save (~1.5s after the last edit). `dirty` gates it so it never fires on mount or
  // on the prop-sync re-render after a save/refetch — only genuine user edits arm the timer. When a
  // conflict is showing, auto-save is suspended until the user reloads (which resets dirty).
  useEffect(() => {
    // No auto-save in CREATE mode (nothing to PATCH yet — the user clicks "Create & continue").
    // Only a missing job reference stops the save: it is the one genuinely NOT NULL / unique column.
    // An incomplete client/location must NOT suspend auto-save, or edits to every other field on the
    // step would be silently dropped while the user waits on an address.
    if (isNew || !canWrite || !dirty || conflict || !jobReference) return;
    const t = setTimeout(() => {
      setDirty(false);
      void persist();
    }, 1500);
    return () => clearTimeout(t);
  }, [isNew, dirty, conflict, canWrite, jobReference, persist]);

  // Feedback #41 — an edit still waiting for the 1.5s auto-save would be dropped if the user moved to
  // another step first (the timer dies with this step). Report it to the wizard guard, which offers
  // "Save and continue" — that saves straight away. (Create mode is not guarded: nothing exists yet,
  // and "Create & continue" is the only way forward.)
  const unsavedGuard = useUnsavedGuard();
  const detailsUnsaved = !isNew && canWrite && dirty && !conflict;
  useEffect(() => {
    unsavedGuard.setDirty(detailsUnsaved);
  }, [detailsUnsaved, unsavedGuard.setDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    unsavedGuard.registerSave(async () => {
      if (!jobReference) {
        setErr('A job reference is required before this quote can be saved.');
        return false;
      }
      setDirty(false);
      return persist();
    });
  });
  useEffect(() => () => {
    unsavedGuard.setDirty(false);
    unsavedGuard.registerSave(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // A viewer can't create a quote; guard the create route (the "+ New quote" button is writer-only).
  if (isNew && !canWrite) {
    return <div className="card"><p className="muted">You don't have permission to create a quote.</p></div>;
  }

  if (!canWrite && quote) {
    return (
      <div className="card">
        <p className="muted">{isCustomer ? 'Customer details' : 'Job details'} (read-only).</p>
        {isCustomer ? (<>
        <div className="grid3">
          <div><label>Job reference</label><input value={quote.jobReference} readOnly /></div>
          <div><label>Status</label><input value={quote.status} readOnly /></div>
          <div><label>Currency</label><input value={quote.currency?.code ?? ''} readOnly /></div>
          <div><label>Account exec</label><input value={quote.accountExec ?? ''} readOnly /></div>
        </div>
        <div style={{ marginTop: 12 }}>
          <label>Shared with viewers</label>
          <div>
            {quote.viewers && quote.viewers.length > 0
              ? quote.viewers.map((v) => <span key={v.user.id} className="pill" style={{ marginRight: 6 }}>{v.user.name}</span>)
              : <span className="muted">Not shared with any viewers.</span>}
          </div>
        </div>
        </>) : (<>
        <h4 style={{ margin: '16px 0 4px' }} data-section="Project information">Project information</h4>
        <div className="grid3">
          <div><label>Install start date</label><input value={quote.requestedShippingDate ? quote.requestedShippingDate.slice(0, 10) : ''} readOnly /></div>
          <div><label>Site address</label><input value={quote.siteAddress ?? ''} readOnly /></div>
          <div><label>Site postcode</label><input value={quote.sitePostcode ?? ''} readOnly /></div>
          {/* Discount is not shown on Details for writers, so it isn't shown here either — a viewer
              reads it in the sidebar's Discount section and on the Review step. */}
        </div>
        <div style={{ marginTop: 8 }}>
          <label>Project notes</label>
          <textarea value={quote.projectNotes ?? ''} readOnly rows={3} style={{ width: '100%', fontFamily: 'inherit', fontSize: 13, padding: 8, boxSizing: 'border-box' }} />
        </div>
        </>)}
      </div>
    );
  }

  return (
    <div className="card">
      <div className="topbar">
        <h3 style={{ margin: 0 }} data-section={isCustomer ? 'Customer details' : 'Job details'}>
          {isCustomer ? 'Customer details' : 'Job details'}
        </h3>
        <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {autoStatus === 'saving' && <span className="muted">Saving…</span>}
          {autoStatus === 'saved' && (
            <span className="muted">✓ Saved{savedAt ? ` ${savedAt}` : ''}</span>
          )}
          {!isNew && <span className="muted" title="Optimistic-locking token; bumped on every change">v{quote!.lockVersion}</span>}
        </span>
      </div>
      {isCustomer && (<>
      <div className="grid3">
        <div><label>Job reference</label><input value={jobReference} onChange={(e) => { setJobReference(e.target.value); setDirty(true); }} /></div>
        <div>
          <label>Client <span style={{ color: 'var(--danger, #dc2626)' }}>*</span></label>
          <SearchSelect
            value={clientId}
            onChange={(v) => { setClientId(v); setDirty(true); }}
            allowEmpty
            placeholder={clientMetaBusy ? 'Opening…' : 'Select client…'}
            options={clients.map((c) => ({ value: c.id, label: c.name ?? '' }))}
            // Creating a client lives IN the picker: search for one, and if it isn't there, the
            // pinned foot-row opens the shared client drawer pre-filled with whatever was typed.
            onCreate={canCreateClient ? openNewClient : undefined}
            createLabel="New client"
          />
          {clientMetaErr && <div className="error">{clientMetaErr}</div>}
        </div>
        <div>
          <label>Account exec</label>
          <SearchSelect
            value={accountExec}
            onChange={(v) => { setAccountExec(v); setDirty(true); }}
            allowEmpty
            placeholder="Select account exec…"
            options={accountExecOptions}
          />
        </div>
        <div>
          <label>Currency</label>
          <SearchSelect
            value={currencyCode}
            onChange={(v) => { setCurrencyCode(v); setDirty(true); }}
            options={currencies.map((c) => ({ value: c.code ?? '', label: c.code ?? '' }))}
          />
        </div>
        <div><label>Status</label><input value={quote?.status ?? 'draft'} readOnly /></div>
      </div>
      {viewers.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <label>Share with viewers (read-only access)</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {viewers.map((v) => (
              <label key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text)', cursor: 'pointer' }}>
                <input type="checkbox" checked={selectedViewers.has(v.id)} onChange={() => toggleViewer(v.id)} style={{ width: 'auto' }} />
                {v.name}
              </label>
            ))}
          </div>
        </div>
      )}
      </>)}

      {!isCustomer && (<>
      <div className="grid3">
        <div>
          <label>Location <span style={{ color: 'var(--danger, #dc2626)' }}>*</span></label>
          <SearchSelect
            value={locationId}
            onChange={(v) => { setLocationId(v); setDirty(true); }}
            allowEmpty
            placeholder="Select location…"
            options={locations.map((l) => ({ value: l.id, label: l.name ?? '' }))}
          />
        </div>
        <div>
          {/* Label only — the column/field stays `requestedShippingDate`. Renaming the storage is a
              separate migration, and a CRM autofill source for this date is not built yet. */}
          <label>Install start date</label>
          <input type="date" value={requestedShippingDate} onChange={(e) => { setRequestedShippingDate(e.target.value); setDirty(true); }} />
        </div>
        <div>
          <label>Site address</label>
          <input value={siteAddress} onChange={(e) => { setSiteAddress(e.target.value); setDirty(true); }} placeholder="e.g. 12 Site St, Sydney" />
        </div>
        <div>
          {/* A postcode listed in Reference data → Regional Uplifts uses that hourly uplift instead of
              the location's. Changing it re-prices the screens already on the quote. */}
          <label>Site postcode</label>
          <input value={sitePostcode} maxLength={10} inputMode="numeric" onChange={(e) => { setSitePostcode(e.target.value); setDirty(true); }} placeholder="e.g. 3030" />
          <div className="muted" style={{ fontSize: 12 }}>Sets the regional labour uplift, if this postcode is listed. Changing it re-prices the screens.</div>
          <SuburbSearch onPick={(pc) => { setSitePostcode(pc); setDirty(true); }} />
        </div>
        {/* No discount field here at all — it belongs to the Review step, applied against the final
            figure. The sidebar's Discount section still shows the effective rate at every stage. */}
      </div>
      <div style={{ marginTop: 8 }}>
        <label>Project notes</label>
        <textarea value={projectNotes} onChange={(e) => { setProjectNotes(e.target.value); setDirty(true); }} rows={3} style={{ width: '100%', fontFamily: 'inherit', fontSize: 13, padding: 8, boxSizing: 'border-box' }} placeholder="Internal project notes…" />
      </div>

      {/* AA5 — software/hardware dependency intake fields (Group E). Descriptive; no pricing impact. */}
      <h4 style={{ margin: '18px 0 4px' }} data-section="Software & dependencies">Software &amp; dependencies</h4>
      <p className="muted" style={{ marginTop: 0 }}>Media-player supply and store size (informational — feeds the PM handoff).</p>
      <div className="grid3">
        <div>
          <label>Media player supply</label>
          <SearchSelect
            value={mediaPlayerSupply}
            onChange={(v) => { setMediaPlayerSupply(v); setDirty(true); }}
            allowEmpty
            placeholder="—"
            options={optionsFor(optionLists, 'media_player_supply', [
              { value: 'Seen', label: 'Seen' },
              { value: 'Client-supplied', label: 'Client-supplied' },
              { value: 'Mandated', label: 'Mandated' },
            ], mediaPlayerSupply)}
          />
        </div>
        <div>
          <label>Store size (m²)</label>
          <input type="number" min={0} step="0.01" value={storeSizeSqm} onChange={(e) => { setStoreSizeSqm(e.target.value); setDirty(true); }} placeholder="for music sizing" />
        </div>
      </div>

      {/* AA6a — commercial intake (Group F). Advisory only; emphasises the matching G/B/B tier + feeds the PM handoff. */}
      <h4 style={{ margin: '18px 0 4px' }} data-section="Commercial">Commercial</h4>
      <p className="muted" style={{ marginTop: 0 }}>Budget, tenure and client must-haves (advisory — feeds the PM handoff; no pricing effect).</p>
      {/* Feedback #8 — "Price sensitivity" removed from the form. A value already on a quote is still sent
          back unchanged on save, so nothing stored is lost. */}
      <div className="grid3">
        <div>
          <label>Budget (AUD)</label>
          <input type="number" min={0} step="0.01" value={budgetAud} onChange={(e) => { setBudgetAud(e.target.value); setDirty(true); }} placeholder="indicative" />
        </div>
        <div>
          <label title="How long the client signs up for licences / support">Tenure (months)</label>
          <input type="number" min={0} value={tenureMonths} onChange={(e) => { setTenureMonths(e.target.value); setDirty(true); }} placeholder="e.g. 36" />
        </div>
      </div>
      <div style={{ marginTop: 8 }}>
        <label title="Anything the client insists on (brand, brightness, warranty…) — passed to the PM handoff">Client must-haves</label>
        <textarea rows={2} value={clientMustHaves} onChange={(e) => { setClientMustHaves(e.target.value); setDirty(true); }} placeholder="Assumed-but-not-separately-quoted requirements (folded into the register)." />
      </div>
      {/* Feedback #12 — "Needs solutions engineer" is hidden: Seen decides that from the quote check.
          The stored value is still sent back unchanged on save, so existing quotes keep it. */}
      </>)}

      {conflict && (
        <div className="error" style={{ marginTop: 12 }}>
          This quote was changed elsewhere since you opened it. Your edits were not saved. Auto-save is
          paused.{' '}
          <button className="ghost" onClick={() => { setDirty(false); setConflict(false); void onChange(); }}>Reload latest</button>
        </div>
      )}
      {err && <div className="error" style={{ marginTop: 12 }}>{err}</div>}

      <div className="step-actions">
        <button className="primary" onClick={handleSave} disabled={busy || !jobReference}>
          {busy ? (isNew ? 'Creating…' : 'Saving…') : isNew ? 'Create & continue' : 'Save details'}
        </button>
        {isNew && (
          <button type="button" className="ghost" onClick={() => router.push('/quotes')} disabled={busy}>
            Cancel
          </button>
        )}
        {!jobReference && (
          <span className="muted" style={{ color: 'var(--danger, #dc2626)', alignSelf: 'center' }}>
            A job reference is required to save.
          </span>
        )}
        {/* Advisory, not a blocker: these are needed to APPROVE the quote, and the work saves without
            them. Deliberately not danger-red — nothing here is stopping the user. */}
        {jobReference && detailsIncomplete && (isCustomer ? !clientId : !locationId) && (
          <span className="muted" style={{ alignSelf: 'center' }}>
            Not added yet: {isCustomer ? 'client' : 'location'}. You can save now and add it later.
          </span>
        )}
      </div>

      {newClientOpen && clientTable && (
        <RecordForm
          // RecordForm seeds its state on mount, and this conditional render remounts it on every
          // open — so the typed name lands in the Name field. `mode` keeps the heading "New Client"
          // even though `initial` is non-null (it's a seed, not an existing record).
          table={clientTable}
          mode="create"
          initial={newClientName ? { name: newClientName } : null}
          onClose={() => setNewClientOpen(false)}
          onSave={saveNewClient}
        />
      )}
    </div>
  );
}

interface TreeConstraints {
  recommendedModelFamilies?: string[];
  maxPitchMm?: number;
  minPitchMm?: number;
  pitchGuidance?: string;
  minBrightnessNits?: number;
  gobRequired?: boolean;
  highAvailabilityRequired?: boolean;
  weatherRatingRequired?: boolean;
  curvedRequired?: boolean;
  transparentRequired?: boolean;
  doubleSidedRequired?: boolean;
  allowStandardCabinets?: boolean;
  requiresFrontService?: boolean;
  requiresRearService?: boolean;
}

interface ConfigOption {
  productId: string;
  model: string;
  rotated: boolean;
  /** Controller chosen by pixel count (see selectController); null = no single unit covers it. */
  suggestedControllerId?: string | null;
  /** How many controllers this build needs (1 for a normal fit). */
  controllerCount?: number;
  /** Explanation when there is no clean single-controller fit. */
  controllerNote?: string | null;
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
  // U8: deterministic 0–100 confidence score for this configuration.
  confidence: number;
  // T3: over/under sizing + aspect-ratio guardrail (guidance only).
  sizeMode: 'under' | 'exact' | 'over';
  deltaWidthMm: number;
  deltaHeightMm: number;
  sizeDeltaPct: string;
  ratioPreferred: boolean;
  ratioGuidance: string | null;
  // U2: manufacturer-priority ordering + lead time + size-tolerance band.
  manufacturerName: string | null;
  leadTimeDays: number | null;
  /** Per-model recommendation priority (admin-set, lower = preferred) — secondary ranking key. */
  modelPriority: number;
  toleranceBand: number;
  // W0: pixel pitch (mm) + a fine-pitch GOB recommendation flag (from env/viewing-distance selection).
  pixelPitchMm: number;
  gobRecommended: boolean;
  // LED Selection Tree recommendation properties
  recommendedFamily?: boolean;
  recommendedReason?: string;
  isTransparent?: boolean;
  supportsCurved?: boolean;
}

// Good / Better / Best tiered option (T2): a ranked config + tier label/rationale + supply price.
interface TierOption extends ConfigOption {
  tier: 'value' | 'recommended' | 'premium';
  label: string;
  rationale: string;
  vendor?: string | null;
  supplyCostAud: string | null;
  supplySellAud: string;
  margin: string | null;
}

// AA6a — commercial recommendation hints returned alongside G/B/B tiers (LED + LCD). Advisory
// labelling only: the client's typical-selection caption + which tier matches the price sensitivity.
interface CommercialHints {
  typicalSelectionNote: string | null;
  priceSensitivity: 'budget' | 'balanced' | 'premium' | null;
  emphasisTier: 'value' | 'recommended' | 'premium' | null;
}

// The optional LED option/service lookups: each is its own admin CRUD table, served by
// GET /admin/<slug>?take=200 → { rows }, all using `name` as the human title field.
const LED_OPTION_TABLES = [
  { key: 'frameId', slug: 'frames', label: 'Frame' },
  { key: 'trimId', slug: 'trim-options', label: 'Trim' },
  { key: 'hangingBarId', slug: 'hanging-bars', label: 'Hanging bar' },
  { key: 'engineeringId', slug: 'engineering-options', label: 'Engineering' },
  { key: 'installMethodId', slug: 'install-methods', label: 'Install method' },
  { key: 'freightOptionId', slug: 'freight-options', label: 'Freight option' },
  { key: 'warrantyId', slug: 'warranties', label: 'Warranty' },
  { key: 'serviceHoursId', slug: 'service-hours', label: 'Service hours' },
  { key: 'accessEquipmentId', slug: 'access-equipment', label: 'Access equipment' },
  { key: 'gobId', slug: 'gob-options', label: 'GOB' },
  { key: 'coatingId', slug: 'coating-options', label: 'Coating' }, // AA4 — protective / gold coating
] as const;
type LedOptionKey = (typeof LED_OPTION_TABLES)[number]['key'];
/** Frame + trim are shown in their own "Metalwork" group (with back cover), not with the other options. */
const METALWORK_KEYS: readonly LedOptionKey[] = ['frameId', 'trimId'];
/** New flow sections for the other LED options (GOB is chosen as the Module type in Screen details). */
const FREIGHT_KEYS: readonly LedOptionKey[] = ['freightOptionId'];
const INSTALL_KEYS: readonly LedOptionKey[] = ['installMethodId', 'hangingBarId', 'engineeringId', 'accessEquipmentId'];
const EXTRAS_KEYS: readonly LedOptionKey[] = ['warrantyId', 'serviceHoursId', 'coatingId'];

/**
 * Metalwork — frame, trim and back cover together (feedback 01/12). Pricing is unchanged: the frame
 * and trim are still the screen's FKs, and a ticked back cover still adds the chosen frame's
 * back-cover cost. The hint says whether the chosen frame takes a back cover at all.
 */
function MetalworkFields(props: {
  frameId: string; trimId: string; backCover: boolean;
  frames: Opt[]; trims: Opt[]; disabled?: boolean;
  onFrame: (v: string) => void; onTrim: (v: string) => void; onBackCover: (v: boolean) => void;
}) {
  const frame = props.frames.find((f) => f.id === props.frameId);
  const takesBackCover = !!frame && Number(frame.backcoverCost ?? 0) > 0;
  const hint = !frame
    ? 'Pick a frame first — the back cover is priced from the frame.'
    : takesBackCover
      ? 'This frame takes a back cover — tick to add it to the price.'
      : 'This frame has no separate back cover.';
  const opts = (rows: Opt[]) => rows.map((o) => ({ value: o.id, label: o.name ?? o.model ?? '' }));
  return (
    <div className="grid3">
      <div>
        <label>Frame</label>
        <SearchSelect value={props.frameId} onChange={props.onFrame} allowEmpty placeholder="Select frame…" options={opts(props.frames)} disabled={props.disabled} />
      </div>
      <div>
        <label>Trim</label>
        <SearchSelect value={props.trimId} onChange={props.onTrim} allowEmpty placeholder="Select trim…" options={opts(props.trims)} disabled={props.disabled} />
      </div>
      <div>
        <label>Back cover</label>
        <input type="checkbox" checked={props.backCover} disabled={props.disabled} onChange={(e) => props.onBackCover(e.target.checked)} style={{ width: 'auto' }} />
        <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>{hint}</p>
      </div>
    </div>
  );
}

// The four LED component pickers. Each maps a ledComponentSchema `componentType` to its catalog
// admin table (served by GET /admin/<slug>?take=200 → { rows }) and to the single id field the
// schema expects set for that type (exactly one of controllerId/ledPeripheralId/mediaplayerId/peripheralId).
const LED_COMPONENT_TABLES = [
  { componentType: 'controller', slug: 'controllers', idField: 'controllerId', label: 'Controller' },
  { componentType: 'led_peripheral', slug: 'led-peripherals', idField: 'ledPeripheralId', label: 'LED peripheral' },
  { componentType: 'mediaplayer', slug: 'mediaplayers', idField: 'mediaplayerId', label: 'Mediaplayer' },
  { componentType: 'mediaplayer_peripheral', slug: 'peripherals', idField: 'peripheralId', label: 'Mediaplayer peripheral' },
] as const;
type LedComponentType = (typeof LED_COMPONENT_TABLES)[number]['componentType'];
type LedComponentIdField = (typeof LED_COMPONENT_TABLES)[number]['idField'];
// A chosen component row in local state: its type, the selected catalog id, and a qty.
interface ComponentRow { componentType: LedComponentType; itemId: string; qty: number }

/**
 * The client's preferred freight, as resolved by `/rules/client/:id/effective` (client's own value
 * wins over its tier's). ADVISORY ONLY — it defaults the picker and is shown on screen; it does not
 * price anything. Freight cost still comes from the freight option actually selected.
 */
interface PreferredFreight { value: string | null; source: 'client' | 'tier' | 'system' }

/** The client-level rules the LED form reads from `/rules/client/:id/effective`. */
interface ClientRules {
  preferredFreight?: PreferredFreight;
  requiresProtectiveCoating?: boolean;
  /** AA2 — ratio labels this client normally accepts; empty = no restriction. */
  allowedRatios?: string[];
}

/**
 * Coating is offered as a single PROTECTIVE COATING toggle rather than a picker: it is the only
 * coating actually quoted (Gold coating exists in the catalogue but is used by no screen). The
 * checkbox maps to this catalogue row's id, so pricing still flows through `coating_options`.
 */
const PROTECTIVE_COATING = 'Protective coating';
const protectiveCoatingRow = (rows: readonly Opt[] | undefined): Opt | undefined =>
  rows?.find((r) => (r.name ?? '').trim().toLowerCase() === PROTECTIVE_COATING.toLowerCase());

/**
 * Match a preference word ("Air", "Sea") to a freight option, since the two vocabularies differ:
 * preferences are short words, options are named "Freight (Standard Air)", "Freight (Sea FCL)"…
 * Substring match, then the CHEAPEST matching rate so the default is predictable (Standard Air $13
 * rather than Express Air $30). Returns undefined when nothing matches — e.g. "Road", for which no
 * freight option exists at all — and the caller then defaults nothing.
 */
/** Freight the workbook assumes when nothing else is chosen (`(LED 1)` C23 "Freight (Standard Air)"). */
const DEFAULT_FREIGHT_PREFERENCE = 'Standard Air';

const matchFreightOption = (preference: string | null, rows: readonly Opt[] | undefined): Opt | undefined => {
  const want = (preference ?? '').trim().toLowerCase();
  if (!want || !rows?.length) return undefined;
  const hits = rows.filter((r) => (r.name ?? '').toLowerCase().includes(want));
  if (hits.length === 0) return undefined;
  const rate = (r: Opt): number => {
    const n = Number(r.rate ?? NaN);
    return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY; // no rate → never the cheapest
  };
  return [...hits].sort((a, b) => rate(a) - rate(b) || String(a.id).localeCompare(String(b.id)))[0];
};


// ─── Half-finished screen drafts ──────────────────────────────────────────────
// A screen row is PRICED the moment it is inserted, so the server has no concept of an unpriced
// screen — which is why "+ Add screen" needs a product and dimensions. Until a draft-screen record
// exists server-side, a part-built screen is kept HERE, in this browser, so a long add (advisor
// answers, site context, options & services) survives a tab switch, a reload or a closed tab.
//
// Deliberately local-only, and the UI says so: this is not on the quote and teammates cannot see it.
interface ScreenDraft<T> { savedAt: string; data: T }

const draftKey = (kind: 'led' | 'lcd', quoteId: string): string => `quotezen_${kind}_draft:${quoteId}`;

/** Read a stored draft. Storage can be unavailable (private mode / blocked) — never throw. */
const readDraft = <T,>(kind: 'led' | 'lcd', quoteId: string): ScreenDraft<T> | null => {
  try {
    const raw = window.localStorage.getItem(draftKey(kind, quoteId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ScreenDraft<T>;
    return parsed && typeof parsed === 'object' && parsed.data ? parsed : null;
  } catch {
    return null;
  }
};

/** Persist a draft; returns the timestamp stored, or null when storage is unavailable/full. */
const writeDraft = <T,>(kind: 'led' | 'lcd', quoteId: string, data: T): string | null => {
  try {
    const savedAt = new Date().toISOString();
    window.localStorage.setItem(draftKey(kind, quoteId), JSON.stringify({ savedAt, data }));
    return savedAt;
  } catch {
    return null;
  }
};

const clearDraft = (kind: 'led' | 'lcd', quoteId: string): void => {
  try {
    window.localStorage.removeItem(draftKey(kind, quoteId));
  } catch {
    /* storage unavailable — nothing to clear */
  }
};

const draftTime = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'earlier' : d.toLocaleString();
};

/** Feedback #37 — space around a screen: one value for all sides, or each side separately. */
type SpaceSides = { same: boolean; top: string; bottom: string; left: string; right: string };
const numStr = (v: number | null | undefined) => (v != null ? String(v) : '');
/**
 * Feedback #2 — find a postcode by suburb: searches the Regional Uplifts list (locality / state /
 * postcode) and fills the postcode in. Only listed postcodes carry an uplift, so only they are offered.
 */
function SuburbSearch({ onPick }: { onPick: (postcode: string) => void }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Array<{ id: string; postcode: string; locality: string | null; state: string | null; hourlyUplift: string }>>([]);
  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setRows([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      api<{ rows: typeof rows }>(`/admin/regional-uplifts?q=${encodeURIComponent(term)}&take=8&activeOnly=true`)
        .then((r) => { if (!cancelled) setRows(r.rows); })
        .catch(() => { if (!cancelled) setRows([]); });
    }, 300);
    return () => { cancelled = true; clearTimeout(t); };
  }, [q]);
  return (
    <div style={{ marginTop: 6 }}>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find by suburb, e.g. Werribee" style={{ fontSize: 13 }} />
      {q.trim().length >= 2 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
          {rows.length === 0 && <span className="muted" style={{ fontSize: 12 }}>No listed suburb matches — no regional uplift applies.</span>}
          {rows.map((r) => (
            <button key={r.id} type="button" className="ghost" style={{ fontSize: 12, padding: '2px 8px' }}
              onClick={() => { onPick(r.postcode); setQ(''); }}>
              {[r.locality, r.state].filter(Boolean).join(' ')} {r.postcode} (+${dollars(r.hourlyUplift)}/h)
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function initSpaceSides(s?: { spaceTopMm?: number | null; spaceBottomMm?: number | null; spaceLeftMm?: number | null; spaceRightMm?: number | null } | null): SpaceSides {
  const top = numStr(s?.spaceTopMm), bottom = numStr(s?.spaceBottomMm), left = numStr(s?.spaceLeftMm), right = numStr(s?.spaceRightMm);
  return { same: !(top || bottom || left || right), top, bottom, left, right };
}
/** Request fields for the space + airside inputs. "Same on all sides" sends one value; otherwise the four sides. */
function siteBody(spaceAll: string, sides: SpaceSides, airsideLandside: string): Record<string, unknown> {
  const n = (v: string) => (v.trim() !== '' ? Number(v) : undefined);
  const body: Record<string, unknown> = sides.same
    ? { spaceAroundScreenMm: n(spaceAll) }
    : { spaceTopMm: n(sides.top), spaceBottomMm: n(sides.bottom), spaceLeftMm: n(sides.left), spaceRightMm: n(sides.right) };
  if (airsideLandside) body.airsideLandside = airsideLandside;
  return Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
}
// #71 — built-in choices, used until Reference data → Drop-down lists has loaded (or if a list is empty).
const SERVICE_TYPE_FALLBACK = [
  { value: 'either', label: 'Either' }, { value: 'front', label: 'Front' }, { value: 'rear', label: 'Rear' },
];
const MODULE_TYPES = ['any', 'smd', 'gob', 'cob', 'transparent'] as const;
type ModuleTypeValue = (typeof MODULE_TYPES)[number];
const MODULE_TYPE_FALLBACK = [
  { value: 'any', label: 'Any' }, { value: 'smd', label: 'Standard (SMD)' }, { value: 'gob', label: 'GOB' },
  { value: 'cob', label: 'COB' }, { value: 'transparent', label: 'Transparent' },
];
/** Module types: the admin list's labels / order, but only the values the screen finder understands. */
const moduleTypeOptions = (lists: ReturnType<typeof useOptionLists>) =>
  optionsFor(lists, 'module_type', MODULE_TYPE_FALLBACK).filter((o) => MODULE_TYPES.includes(o.value as ModuleTypeValue));
const RUN_TIME_FALLBACK = [
  { value: 'Business hours (16/7)', label: 'Business hours (16/7)' },
  { value: '24/7', label: '24/7' },
  { value: 'Always on (24/7)', label: 'Always on (24/7)' },
];
const LCD_BRAND_FALLBACK = ['Samsung', 'Philips', 'Hisense', 'LG', 'Other'].map((b) => ({ value: b, label: b }));

function SpaceAirsideFields({ spaceAll, setSpaceAll, sides, setSides, airsideLandside, setAirsideLandside }: {
  spaceAll: string; setSpaceAll: (v: string) => void;
  sides: SpaceSides; setSides: (v: SpaceSides) => void;
  airsideLandside: string; setAirsideLandside: (v: string) => void;
}) {
  const optionLists = useOptionLists(); // #71
  const side = (k: 'top' | 'bottom' | 'left' | 'right', label: string) => (
    <div key={k}>
      <label>Space {label} (mm)</label>
      <input type="number" min={0} value={sides[k]} onChange={(e) => setSides({ ...sides, [k]: e.target.value })} placeholder="e.g. 50" />
    </div>
  );
  return (<>
    <div>
      <label title="Airport sites: is THIS screen airside (past security) or landside?">Airside / Landside</label>
      <SearchSelect
        value={airsideLandside}
        onChange={setAirsideLandside}
        allowEmpty
        placeholder="—"
        options={optionsFor(optionLists, 'airside_landside', [
          { value: 'Airside', label: 'Airside' },
          { value: 'Landside', label: 'Landside' },
          { value: 'N/A', label: 'N/A' },
        ], airsideLandside)}
      />
    </div>
    <div>
      <label title="Clearance around THIS screen — determines whether an articulated bracket is needed">
        Space around screen (mm)
      </label>
      {sides.same
        ? <input type="number" min={0} value={spaceAll} onChange={(e) => setSpaceAll(e.target.value)} placeholder="e.g. 50" />
        : <div className="muted" style={{ fontSize: 12, padding: '8px 0' }}>Set per side below</div>}
      <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontWeight: 400, marginTop: 4 }}>
        <input type="checkbox" checked={sides.same} onChange={(e) => setSides({ ...sides, same: e.target.checked })} style={{ width: 'auto' }} />
        Same on all sides
      </label>
    </div>
    {!sides.same && <>{side('top', 'top')}{side('bottom', 'bottom')}{side('left', 'left')}{side('right', 'right')}</>}
  </>);
}

/** The user-entered half of the LED add form — everything worth keeping mid-build. */
interface LedScreenDraft {
  productId: string; name: string; w: string; h: string; rotate: boolean;
  intake: LedIntakeInput; environment: string; viewingDistanceM: string;
  orientation: string; aspectRatioId: string;
  components: ComponentRow[]; selectedOpts: Record<string, string>;
  backCover: boolean; recessDepthMm: string;
  sunExposure: string; wallSubstrate: string; controllerLocation: string;
  spaceAroundScreenMm: string; sharedDevicePlayers: string; sharedDeviceScreens: string;
  spaceSides?: SpaceSides; airsideLandside?: string;
  frameNote: string; serviceDescriptionSuffix: string;
  flatnessRequired: boolean;
  // Optional so drafts saved before these fields existed still restore.
  serviceType?: string; moduleType?: ModuleTypeValue; allowCut?: boolean;
  labourHoursOverride?: string; sharedController?: boolean;
}

// T3: human "Size" indicator for a config — under/exact/over with the signed % delta vs the opening.
function sizeLabel(o: Pick<ConfigOption, 'sizeMode' | 'sizeDeltaPct' | 'deltaWidthMm' | 'deltaHeightMm'>): string {
  const pct = Number(o.sizeDeltaPct);
  if (o.sizeMode === 'exact') {
    // `sizeMode` compares AREA, so a rotated build can match the opening's area while being a very
    // different shape (1350×1800 has the same area as 1200×2025). Calling that "exact" is misleading
    // for a recess or fixed joinery, where the dimensions are what must fit — so only a build that
    // matches on BOTH axes earns "exact"; the rest are labelled for what they actually are.
    const fitsBothAxes = (o.deltaWidthMm ?? 0) === 0 && (o.deltaHeightMm ?? 0) === 0;
    return fitsBothAxes ? 'exact' : 'exact area';
  }
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct}% ${o.sizeMode}`;
}

// U2: human "Tolerance" indicator — how far the panel sits from the opening, as a ±% band.
function toleranceLabel(
  o: Pick<ConfigOption, 'sizeMode' | 'toleranceBand' | 'deltaWidthMm' | 'deltaHeightMm'>,
): string {
  if (o.sizeMode === 'exact' || o.toleranceBand === 0) {
    // Same distinction as sizeLabel: area-equal is not the same as dimensionally exact.
    return (o.deltaWidthMm ?? 0) === 0 && (o.deltaHeightMm ?? 0) === 0 ? 'exact' : 'exact area';
  }
  return `±${o.toleranceBand}%`;
}

// A view filter: keep options within the selected tolerance band. `band === null` means "All"; an
// exact/0-delta option always passes. Over-band options are already excluded server-side.
function withinBand<T extends Pick<ConfigOption, 'sizeMode' | 'toleranceBand'>>(rows: T[], band: number | null): T[] {
  if (band === null) return rows;
  return rows.filter((o) => o.sizeMode === 'exact' || o.toleranceBand <= band);
}

// U9: sortable columns for the Ranked configurations table. Each key maps to a comparable value.
type ConfigSortKey =
  | 'model' | 'manufacturerName' | 'leadTimeDays' | 'size' | 'sizeDeltaPct'
  | 'toleranceBand' | 'resolution' | 'ratioLabel' | 'fillPercent' | 'cabinetCount'
  | 'cutCabinetSuggested' | 'confidence' | 'pixelPitchMm' | 'modelPriority'
  | 'installedPrice'; // #27 — from the live candidate prices, not the option itself

// The human header labels shown in the table (also used as the clickable sort targets).
const CONFIG_COLUMNS: Array<{ key: ConfigSortKey; label: string; num?: boolean }> = [
  { key: 'model', label: 'Product' },
  { key: 'manufacturerName', label: 'Manufacturer' },
  { key: 'modelPriority', label: 'Model pri.', num: true },
  { key: 'pixelPitchMm', label: 'Pitch (mm)', num: true },
  { key: 'leadTimeDays', label: 'Lead (d)', num: true },
  { key: 'size', label: 'Size (mm)' },
  { key: 'sizeDeltaPct', label: 'Sizing' },
  { key: 'toleranceBand', label: 'Tolerance' },
  { key: 'resolution', label: 'Resolution' },
  { key: 'ratioLabel', label: 'Ratio' },
  { key: 'fillPercent', label: 'Fill %', num: true },
  { key: 'cabinetCount', label: 'Cabinets', num: true },
  { key: 'cutCabinetSuggested', label: 'Cut?' },
  { key: 'confidence', label: 'Confidence', num: true },
];

// U9: the free-text haystack for a config row — every column shown in the table, joined + lowercased.
// Feedback #28 — it now also carries pixel pitch ("1.8", "p1.8", "1.8mm"), resolution, cabinets,
// fill, lead time, confidence and the Cut? / GOB / curved / transparent flags, so any string a user
// can see in the row refines the list.
function configSearchText(o: ConfigOption): string {
  const pitch = Number.isFinite(o.pixelPitchMm) && o.pixelPitchMm > 0 ? String(o.pixelPitchMm) : '';
  return [
    o.model, o.manufacturerName, o.ratioLabel,
    `${o.widthMm}×${o.heightMm}`, `${o.widthMm}x${o.heightMm}`,
    o.sizeMode, sizeLabel(o), toleranceLabel(o),
    o.rotated ? 'rotated rot' : '',
    pitch && `${pitch} p${pitch} ${pitch}mm`,
    `${o.resolutionWpx}×${o.resolutionHpx}`, `${o.resolutionWpx}x${o.resolutionHpx}`,
    `${o.cabinetsWide}x${o.cabinetsHigh}`, `${o.cabinetCount} cabinets`,
    `${o.fillPercent}%`,
    o.leadTimeDays != null ? `${o.leadTimeDays}d ${o.leadTimeDays} days` : '',
    `${o.confidence}`,
    o.cutCabinetSuggested ? 'cut' : 'no cut',
    o.gobRecommended ? 'gob' : '',
    o.supportsCurved ? 'curved' : '',
    o.isTransparent ? 'transparent' : '',
  ].filter(Boolean).join(' ').toLowerCase();
}

/** Feedback #28 — every word typed must appear somewhere in the row ("zonepro 1.8" = ZonePro AND 1.8mm). */
function configMatches(o: ConfigOption, query: string): boolean {
  const hay = configSearchText(o);
  return query.split(/\s+/).filter(Boolean).every((word) => hay.includes(word));
}

// U9: extract the comparable value for a sort key. Numeric keys → number|null; text/bool → string|null.
function configSortValue(o: ConfigOption, key: ConfigSortKey): number | string | null {
  switch (key) {
    case 'model': return o.model ?? null;
    case 'manufacturerName': return o.manufacturerName ?? null;
    case 'modelPriority': return o.modelPriority;
    case 'ratioLabel': return o.ratioLabel ?? null;
    case 'leadTimeDays': return o.leadTimeDays ?? null;
    case 'pixelPitchMm': return o.pixelPitchMm ?? null;
    case 'size': return o.widthMm * 100000 + o.heightMm; // width primary, height tiebreak
    case 'sizeDeltaPct': return Number(o.sizeDeltaPct);
    case 'toleranceBand': return o.toleranceBand;
    case 'resolution': return o.resolutionWpx * o.resolutionHpx;
    case 'fillPercent': return Number(o.fillPercent);
    case 'cabinetCount': return o.cabinetCount;
    case 'cutCabinetSuggested': return o.cutCabinetSuggested ? 1 : 0;
    case 'confidence': return o.confidence;
    case 'installedPrice': return null; // sorted with the price lookup in sortConfigs
    default: return null;
  }
}

// U9: sort a copy of the rows by key/direction. Nulls always sort last (regardless of direction);
// falls back to a stable no-op when key is null (preserves the server's manufacturer-priority order).
function sortConfigs(
  rows: ConfigOption[],
  key: ConfigSortKey | null,
  dir: 'asc' | 'desc',
  priceOf?: (o: ConfigOption) => number | null,
): ConfigOption[] {
  if (key === null) return rows;
  const mult = dir === 'asc' ? 1 : -1;
  return rows
    .map((o, i) => ({ o, i }))
    .sort((a, b) => {
      const va = key === 'installedPrice' ? (priceOf?.(a.o) ?? null) : configSortValue(a.o, key);
      const vb = key === 'installedPrice' ? (priceOf?.(b.o) ?? null) : configSortValue(b.o, key);
      if (va === null && vb === null) return a.i - b.i;
      if (va === null) return 1; // nulls last
      if (vb === null) return -1;
      let cmp: number;
      if (typeof va === 'number' && typeof vb === 'number') cmp = va - vb;
      else cmp = String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
      return cmp !== 0 ? cmp * mult : a.i - b.i; // stable tiebreak by original index
    })
    .map((x) => x.o);
}

// U8: what CabinetPreview needs from an option (both ConfigOption + TierOption satisfy this).
type PreviewOption = Pick<
  ConfigOption,
  | 'model' | 'widthMm' | 'heightMm' | 'cabinetsWide' | 'cabinetsHigh'
  | 'deltaWidthMm' | 'deltaHeightMm' | 'resolutionWpx' | 'resolutionHpx'
  | 'ratioLabel' | 'fillPercent' | 'confidence' | 'rotated'
>;

// U8 — read-only cabinet / LED-screen visual preview for one configuration. Renders an SVG grid of
// cabinetsWide × cabinetsHigh cabinet cells scaled to the built aspect, overlays the *requested
// opening* (built − delta) as a dashed rectangle from the top-left origin, and colours each cabinet
// teal (inside the opening) or amber (build buffer / over-cabinets). No Col/Row/Rotate editing.
function CabinetPreview({ option }: { option: PreviewOption }) {
  const cols = Math.max(1, option.cabinetsWide);
  const rows = Math.max(1, option.cabinetsHigh);
  const builtW = option.widthMm || 1;
  const builtH = option.heightMm || 1;
  // Requested opening = built − delta (deltaWidthMm/Height = built − requested, signed).
  const openingWmm = Math.max(0, builtW - (option.deltaWidthMm ?? 0));
  const openingHmm = Math.max(0, builtH - (option.deltaHeightMm ?? 0));

  // Scale the drawing so the LONGER built axis fits a fixed box; keep the built aspect ratio.
  const BOX = 320; // px, longest side of the drawn grid
  const scale = BOX / Math.max(builtW, builtH);
  const gridW = builtW * scale;
  const gridH = builtH * scale;
  const cabWmm = builtW / cols;
  const cabHmm = builtH / rows;
  const cabW = gridW / cols;
  const cabH = gridH / rows;
  const gap = 1.5;

  // How many whole cabinets fall inside the opening rectangle (from the origin).
  const openCols = Math.max(0, Math.floor(openingWmm / cabWmm + 1e-6));
  const openRows = Math.max(0, Math.floor(openingHmm / cabHmm + 1e-6));

  // Opening rectangle in px (may exceed the grid when the build is UNDER the opening).
  const openW = openingWmm * scale;
  const openH = openingHmm * scale;

  const teal = 'var(--ok, #5eead4)';
  const tealStroke = 'var(--ok, #0d9488)';
  const amber = 'var(--warn, #fcd34d)';
  const amberStroke = 'var(--warn, #b45309)';

  // Pad the viewBox so the (possibly larger) dashed opening isn't clipped.
  const vw = Math.max(gridW, openW) + 4;
  const vh = Math.max(gridH, openH) + 4;

  const cells: ReactElement[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const inOpening = c < openCols && r < openRows;
      cells.push(
        <rect
          key={`${r}-${c}`}
          x={2 + c * cabW + gap / 2}
          y={2 + r * cabH + gap / 2}
          width={Math.max(0, cabW - gap)}
          height={Math.max(0, cabH - gap)}
          rx={2}
          fill={inOpening ? teal : amber}
          fillOpacity={0.55}
          stroke={inOpening ? tealStroke : amberStroke}
          strokeWidth={1}
        />,
      );
    }
  }

  const two = (mm: number) => (mm / 1000).toFixed(2);

  return (
    <div>
      <div style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: 0.5, fontWeight: 700, marginBottom: 8 }}>
        Preview — {option.model}{option.rotated ? ' (rotated)' : ''}
      </div>
      <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 12 }}>
        <svg
          viewBox={`0 0 ${vw} ${vh}`}
          style={{ maxWidth: '100%', width: BOX, height: 'auto', display: 'block' }}
          role="img"
          aria-label={`Cabinet grid ${cols}×${rows} with requested opening overlay`}
        >
          {cells}
          {/* Requested opening — dashed rectangle from the top-left origin. */}
          <rect
            x={2}
            y={2}
            width={openW}
            height={openH}
            fill="none"
            stroke="var(--accent, #4f46e5)"
            strokeWidth={1.5}
            strokeDasharray="6 4"
            rx={2}
          />
        </svg>
      </div>
      <div style={{ display: 'flex', gap: 16, justifyContent: 'center', fontSize: 12, marginBottom: 10, flexWrap: 'wrap' }}>
        <span><span style={{ display: 'inline-block', width: 10, height: 10, background: teal, opacity: 0.7, borderRadius: 2, marginRight: 4 }} />In opening</span>
        <span><span style={{ display: 'inline-block', width: 10, height: 10, background: amber, opacity: 0.7, borderRadius: 2, marginRight: 4 }} />Build buffer / over</span>
        <span><span style={{ display: 'inline-block', width: 14, height: 0, borderTop: '2px dashed var(--accent, #4f46e5)', marginRight: 4, verticalAlign: 'middle' }} />Requested opening</span>
      </div>
      <table style={{ width: '100%', fontSize: 13 }}>
        <tbody>
          <tr><td className="muted">Built size</td><td>{two(builtW)} × {two(builtH)} m ({cols}×{rows} cabinets)</td></tr>
          <tr><td className="muted">Resolution</td><td>{option.resolutionWpx} × {option.resolutionHpx} px</td></tr>
          <tr><td className="muted">Aspect · fit</td><td>{option.ratioLabel ?? '—'} · {Math.round(Number(option.fillPercent))}%</td></tr>
          <tr><td className="muted">Confidence</td><td><b>{option.confidence}%</b></td></tr>
        </tbody>
      </table>
    </div>
  );
}

// A simple fixed-overlay modal: click-away on the backdrop + a ✕ button both close it.
/**
 * Confirmation shown when leaving Select Screens with an empty quote. Configuring a screen and
 * pressing "+ Add screen" are separate actions, so an unadded configuration looks like progress
 * but persists nothing — this makes that explicit before the user moves on.
 */
function NoScreensDialog({ onCancel, onContinue }: { onCancel: () => void; onContinue: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-labelledby="no-screens-title"
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div
        className="card"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 460, width: '100%', margin: 0 }}
      >
        <h3 id="no-screens-title" style={{ marginTop: 0 }}>No screens added to this quote</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          This quote has no LED or LCD screens. If you configured one, remember that it is only saved
          once you choose <strong>Add LED screen to quote</strong> (or <strong>Add LCD screen to quote</strong>) — configuring alone does not add it.
        </p>
        <p className="muted">
          Screens are optional: you can continue, and the quote will price only its licences and services.
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="ghost" onClick={onCancel} autoFocus>Back to screen selection</button>
          <button className="primary" onClick={onContinue}>Continue without screens</button>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown when switching between the LED and LCD flows while the current form holds a product
 * selection that was never added. Switching remounts the other form, so that configuration is
 * discarded — this is the last point at which the user can still save it.
 */
function UnsavedScreenDialog({ from, to, hasUnsavedSelection, onCancel, onDiscard }: { from: 'LED' | 'LCD'; to: 'LED' | 'LCD'; hasUnsavedSelection: boolean; onCancel: () => void; onDiscard: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);

  return (
    <div
      onClick={onCancel}
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-screen-title"
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div className="card" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 460, width: '100%', margin: 0 }}>
        <h3 id="unsaved-screen-title" style={{ marginTop: 0 }}>
          {hasUnsavedSelection ? `This ${from} screen hasn't been added yet` : `No ${from} screen added`}
        </h3>
        <p className="muted" style={{ marginTop: 0 }}>
          {hasUnsavedSelection
            ? `You have configured a ${from} screen but not added it to the quote. Selecting a product is not the same as adding it — choose "Add ${from} screen to quote" to save it.`
            : `This quote has no ${from} screens. If you meant to add one, configure it and choose "Add ${from} screen to quote" before switching.`}
        </p>
        <p className="muted">
          {hasUnsavedSelection
            ? `Switching to ${to} now will discard this configuration — unless you cancel and choose "Save draft" first, which keeps it in this browser to come back to.`
            : `You can switch to ${to} and come back to ${from} at any time.`}
        </p>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <button className="ghost" onClick={onCancel} autoFocus>Stay on {from}</button>
          <button className="primary" onClick={onDiscard}>
            {hasUnsavedSelection ? `Discard and switch to ${to}` : `Switch to ${to}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function PreviewModal({ option, onClose }: { option: PreviewOption; onClose: () => void }) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div
        className="card"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 420, width: '100%', margin: 0, maxHeight: '90vh', overflowY: 'auto', position: 'relative' }}
      >
        <button
          className="ghost"
          onClick={onClose}
          aria-label="Close preview"
          style={{ position: 'absolute', top: 8, right: 8 }}
        >
          ✕
        </button>
        <CabinetPreview option={option} />
      </div>
    </div>
  );
}

// Form 1 (U1): select & finalise an LED panel — opening size + orientation/ratio + configure /
// Good-Better-Best / specific-product selection + components + rotate. Adds the screen (POST
// /led-screens) with panel + geometry + components only; secondary options/services are set
// afterwards via the per-screen PATCH editor (LedOptionsEditor / Form 2).
function LedAddForm({ quote, onChange, editScreen, onCancelEdit, onDirtyChange }: { quote: Quote; onChange: () => Promise<void>; editScreen?: LedScreen; onCancelEdit?: () => void; onDirtyChange?: (dirty: boolean) => void }) {
  const isEditing = !!editScreen;
  const [products, setProducts] = useState<Opt[]>([]);
  const [productId, setProductId] = useState(editScreen?.ledProductId != null ? String(editScreen.ledProductId) : '');
  // Unsaved-work tracking (a picked-but-not-added product, or any field changed) lives just above
  // this form's JSX — feedback #41 / #58.
  const [name, setName] = useState(editScreen?.screenName ?? '');
  const [w, setW] = useState(editScreen?.desiredWidthMm != null ? String(editScreen.desiredWidthMm) : '1120');
  const [h, setH] = useState(editScreen?.desiredHeightMm != null ? String(editScreen.desiredHeightMm) : '1920');
  const [rotate, setRotate] = useState(editScreen ? !!editScreen.rotateCabinets : true);
  // LED Selection Tree Guided Intake State
  const [intake, setIntake] = useState<LedIntakeInput>(() => ({
    environment: 'Indoor',
    priority: 'Value',
    curved: 'No',
    transparent: 'No',
    indoorLocation: 'On a wall',
    viewingIndoor: '1 to 2 metres',
    ...(editScreen?.intakeAnswers ?? {}),
  }));
  const [treeConstraints, setTreeConstraints] = useState<TreeConstraints | null>(null);
  const [caveats, setCaveats] = useState<string[]>([]);
  const [primaryRecommendationText, setPrimaryRecommendationText] = useState<string | null>(null);
  const [guidedIntakeOpen, setGuidedIntakeOpen] = useState(true);

  // W0: query-only selection drivers (not persisted on the screen) — environment + viewing distance.
  // These narrow/rank the suggestions server-side (brightness fallback + max-pitch filter). Kept
  // across configure() and loadTiers().
  const [environment, setEnvironment] = useState('');
  const [viewingDistanceM, setViewingDistanceM] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [options, setOptions] = useState<ConfigOption[] | null>(null);
  const [reasons, setReasons] = useState<string[]>([]);
  // U2: user-facing "Allowed size tolerance" — the bands come from the configure response
  // (size_tolerance_bands setting); `selectedBand` is a pure view filter (null = "All").
  const [toleranceBands, setToleranceBands] = useState<number[]>([]);
  const [selectedBand, setSelectedBand] = useState<number | null>(null);
  // U9: Ranked-configurations table search + sort (local view state, reset on each configure).
  const [configSearch, setConfigSearch] = useState('');
  const [sortKey, setSortKey] = useState<ConfigSortKey | null>(null);
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const toggleSort = (key: ConfigSortKey) => {
    if (sortKey === key) setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('asc'); }
  };
  // True when the options table came from "Manual choice" (geometry only, no guided filtering).
  const [manualMode, setManualMode] = useState(false);
  // Good / Better / Best tiered options (T2).
  const [tiers, setTiers] = useState<TierOption[] | null>(null);
  const [tierReasons, setTierReasons] = useState<string[]>([]);
  const [distinctProducts, setDistinctProducts] = useState(0);
  // AA6a — commercial recommendation hints (client typical-selection note + price-sensitivity emphasis).
  const [commercialHints, setCommercialHints] = useState<CommercialHints | null>(null);
  // U8: the option currently shown in the read-only cabinet-preview modal (null = closed).
  const [preview, setPreview] = useState<PreviewOption | null>(null);
  // The "Screen selection" accordion is open until a product is selected, then collapses to a
  // compact summary; the user can re-open it any time to pick a different product. In edit mode a
  // product is already chosen → start collapsed.
  const [accordionOpen, setAccordionOpen] = useState(!isEditing);

  // S1: orientation + aspect ratio (with auto-dimension calc), components, back cover, notes.
  const [orientation, setOrientation] = useState(editScreen?.orientation ?? '');
  const [aspectRatioId, setAspectRatioId] = useState(editScreen?.aspectRatioId != null ? String(editScreen.aspectRatioId) : '');
  const [ratios, setRatios] = useState<Array<{ id: string; ratioLabel: string }>>([]);
  // Component pickers: catalog rows per type + the user's chosen component rows + the add-row draft.
  const [componentRows, setComponentRows] = useState<Record<LedComponentType, Opt[]>>(
    () => Object.fromEntries(LED_COMPONENT_TABLES.map((t) => [t.componentType, [] as Opt[]])) as unknown as Record<LedComponentType, Opt[]>,
  );
  // Pre-fill component rows from the screen's stored components (map its set FK id → itemId).
  const [components, setComponents] = useState<ComponentRow[]>(
    () => (editScreen?.components ?? []).flatMap((c) => {
      const def = LED_COMPONENT_TABLES.find((t) => t.componentType === c.componentType);
      if (!def) return [];
      const itemId = c[def.idField as keyof LedComponent];
      return itemId != null ? [{ componentType: def.componentType, itemId: String(itemId), qty: Number(c.qty) || 1 }] : [];
    }),
  );
  const [draftType, setDraftType] = useState<LedComponentType>('controller');
  const [draftItem, setDraftItem] = useState('');
  const [draftQty, setDraftQty] = useState('1');

  // Options & services lookups (merged in from the per-screen editor) — same admin tables, loaded
  // once so a single add POST can carry frame/trim/GOB/install/freight/warranty/etc.
  const [optionRows, setOptionRows] = useState<Record<LedOptionKey, Opt[]>>(
    () => Object.fromEntries(LED_OPTION_TABLES.map((t) => [t.key, [] as Opt[]])) as unknown as Record<LedOptionKey, Opt[]>,
  );
  const [selectedOpts, setSelectedOpts] = useState<Record<LedOptionKey, string>>(
    () => Object.fromEntries(LED_OPTION_TABLES.map((t) => {
      const v = editScreen ? (editScreen as unknown as Record<string, unknown>)[t.key] : undefined;
      return [t.key, v != null ? String(v) : ''];
    })) as unknown as Record<LedOptionKey, string>,
  );
  const [backCover, setBackCover] = useState(!!editScreen?.backCover);
  // Install labour hours — see the per-screen editor for the 'auto' vs 'manual' reasoning. A NEW
  // screen has no computed figure yet, so the box starts empty and estimates on save.
  // COB panels are resin-sealed at manufacture, so a separate protective coating is redundant.
  const selectedIsCob = !!products.find((pr) => pr.id === productId)?.isCob;
  // GOB already in the product's base price: protective coating is shown ticked + locked, never charged.
  const selectedGobIncluded = !!products.find((pr) => pr.id === productId)?.gobIncluded;
  const [sharedController, setSharedController] = useState(!!editScreen?.sharedController);
  const computedHours = editScreen?.labourHours != null ? String(editScreen.labourHours) : '';
  const [hoursMode, setHoursMode] = useState<'auto' | 'manual'>(
    editScreen?.labourHoursOverride != null ? 'manual' : 'auto',
  );
  const [labourHoursOverride, setLabourHoursOverride] = useState(
    editScreen?.labourHoursOverride != null ? String(editScreen.labourHoursOverride) : computedHours,
  );
  // AA1 — recess/cavity depth (mm); descriptive site-prep detail.
  const [recessDepthMm, setRecessDepthMm] = useState(editScreen?.recessDepthMm != null ? String(editScreen.recessDepthMm) : '');
  // Feedback #35 — one sun question per screen. A screen saved before this only had the questionnaire's
  // "Direct sunlight?" answer, so that seeds the field when the screen has no sun exposure yet.
  const [sunExposure, setSunExposure] = useState(
    editScreen?.sunExposure ?? (editScreen?.intakeAnswers?.directSunlight === 'Yes' ? 'Direct' : ''),
  );
  // New-flow screen requirements (feedback 01/12) — filters for the screen finder.
  // #46 / #22 / #50 — the requirements are saved on the screen, so a re-edit restores them.
  // #46 / #72 — any service type from the admin list ("Hanging front"…); its wording sets front / rear.
  const [serviceType, setServiceType] = useState<string>(editScreen?.serviceType || 'either');
  const [moduleType, setModuleType] = useState<ModuleTypeValue>(
    (MODULE_TYPES.includes(editScreen?.moduleType as ModuleTypeValue) ? editScreen!.moduleType : 'any') as ModuleTypeValue,
  ); // #22, #34, #72
  const optionLists = useOptionLists(); // #71
  const [allowCut, setAllowCut] = useState(editScreen?.allowCutCabinets ?? true); // #26, #50
  const [wallSubstrate, setWallSubstrate] = useState(editScreen?.wallSubstrate ?? '');
  const [controllerLocation, setControllerLocation] = useState(editScreen?.controllerLocation ?? '');
  const [spaceAroundScreenMm, setSpaceAroundScreenMm] = useState(editScreen?.spaceAroundScreenMm != null ? String(editScreen.spaceAroundScreenMm) : '');
  const [spaceSides, setSpaceSides] = useState<SpaceSides>(() => initSpaceSides(editScreen)); // #37
  const [airsideLandside, setAirsideLandside] = useState(editScreen?.airsideLandside ?? ''); // #6
  const [sharedDevicePlayers, setSharedDevicePlayers] = useState(editScreen?.sharedDevicePlayers != null ? String(editScreen.sharedDevicePlayers) : '');
  const [sharedDeviceScreens, setSharedDeviceScreens] = useState(editScreen?.sharedDeviceScreens != null ? String(editScreen.sharedDeviceScreens) : '');
  const [frameNote, setFrameNote] = useState(editScreen?.frameNote ?? '');
  const [serviceDescriptionSuffix, setServiceDescriptionSuffix] = useState(editScreen?.serviceDescriptionSuffix ?? '');
  // AA2 — content ratio + supplier + flatness.
  const [flatnessRequired, setFlatnessRequired] = useState(!!editScreen?.flatnessRequired);

  // The client's preferred freight (client's own value, else its tier's). Advisory: it defaults the
  // picker and is shown beside it — it never prices anything.
  const [preferredFreight, setPreferredFreight] = useState<PreferredFreight | null>(null);
  const [clientWantsCoating, setClientWantsCoating] = useState(false);
  // AA2 — the client's allowed ratios, and the per-job waiver for them.
  const [clientAllowedRatios, setClientAllowedRatios] = useState<string[]>([]);
  const [ignoreClientRatios, setIgnoreClientRatios] = useState(false);
  // True once the client's rules have been fetched (or there is no client) — the freight default
  // waits for it, so a client who prefers e.g. Sea is never pre-filled with the Standard Air fallback.
  const [clientRulesLoaded, setClientRulesLoaded] = useState(false);
  useEffect(() => {
    if (!quote.clientId) { setPreferredFreight(null); setClientRulesLoaded(true); return; }
    setClientRulesLoaded(false);
    api<ClientRules>(`/rules/client/${quote.clientId}/effective`)
      .then((r) => {
        setPreferredFreight(r.preferredFreight ?? null);
        setClientWantsCoating(!!r.requiresProtectiveCoating);
        setClientAllowedRatios(r.allowedRatios ?? []);
      })
      .catch(() => { setPreferredFreight(null); setClientWantsCoating(false); setClientAllowedRatios([]); })
      .finally(() => setClientRulesLoaded(true));
  }, [quote.clientId]);

  // Half-finished draft (this browser only). `pendingDraft` is one found on mount and offered for
  // restore — never applied silently, since it would otherwise quietly overwrite a fresh form.
  const [pendingDraft, setPendingDraft] = useState<ScreenDraft<LedScreenDraft> | null>(null);
  const [draftSavedAt, setDraftSavedAt] = useState<string | null>(null);
  const [draftErr, setDraftErr] = useState<string | null>(null);

  useEffect(() => {
    if (editScreen) return; // editing a real screen — its own values win
    setPendingDraft(readDraft<LedScreenDraft>('led', quote.id));
  }, [editScreen, quote.id]);

  const collectDraft = (): LedScreenDraft => ({
    productId, name, w, h, rotate,
    intake, environment, viewingDistanceM,
    orientation, aspectRatioId,
    components, selectedOpts,
    backCover, recessDepthMm,
    sunExposure, wallSubstrate, controllerLocation,
    spaceAroundScreenMm, sharedDevicePlayers, sharedDeviceScreens, spaceSides, airsideLandside,
    frameNote, serviceDescriptionSuffix,
    flatnessRequired,
    serviceType, moduleType, allowCut, labourHoursOverride, sharedController,
  });

  const saveDraft = () => {
    const at = writeDraft('led', quote.id, collectDraft());
    if (!at) { setDraftErr('Could not save the draft — browser storage is unavailable.'); return; }
    setDraftErr(null);
    setDraftSavedAt(at);
    setPendingDraft(null); // the banner refers to an older draft we have just replaced
  };

  const restoreDraft = (d: LedScreenDraft) => {
    setProductId(d.productId); setName(d.name); setW(d.w); setH(d.h); setRotate(d.rotate);
    setIntake(d.intake); setEnvironment(d.environment); setViewingDistanceM(d.viewingDistanceM);
    setOrientation(d.orientation); setAspectRatioId(d.aspectRatioId);
    setComponents(d.components ?? []);
    setSelectedOpts(d.selectedOpts as unknown as Record<LedOptionKey, string>);
    setBackCover(d.backCover); setRecessDepthMm(d.recessDepthMm);
    setSunExposure(d.sunExposure); setWallSubstrate(d.wallSubstrate);
    setControllerLocation(d.controllerLocation); setSpaceAroundScreenMm(d.spaceAroundScreenMm);
    if (d.spaceSides) setSpaceSides(d.spaceSides);
    setAirsideLandside(d.airsideLandside ?? '');
    setSharedDevicePlayers(d.sharedDevicePlayers); setSharedDeviceScreens(d.sharedDeviceScreens);
    setFrameNote(d.frameNote); setServiceDescriptionSuffix(d.serviceDescriptionSuffix);
    setFlatnessRequired(d.flatnessRequired);
    if (d.serviceType) setServiceType(d.serviceType);
    if (d.moduleType) setModuleType(d.moduleType);
    if (d.allowCut != null) setAllowCut(d.allowCut);
    if (d.labourHoursOverride != null) setLabourHoursOverride(d.labourHoursOverride);
    if (d.sharedController != null) setSharedController(d.sharedController);
    setPendingDraft(null);
  };

  const discardDraft = () => {
    clearDraft('led', quote.id);
    setPendingDraft(null);
    setDraftSavedAt(null);
  };

  useEffect(() => {
    // activeOnly=true hides deprecated catalog rows from NEW selections (P1-11.4); existing quotes
    // still resolve their stored FK regardless of deprecated state.
    api<{ rows: Opt[] }>('/admin/led-products?take=300&activeOnly=true').then((r) => setProducts(r.rows));
    // Aspect ratios for the orientation/auto-dimension rule.
    api<{ rows: Array<{ id: string; ratioLabel: string }> }>('/admin/screen-ratios?take=200&activeOnly=true')
      .then((r) => setRatios(r.rows))
      .catch(() => setRatios([]));
    // The four component catalogs (controller / led-peripheral / mediaplayer / mediaplayer-peripheral).
    Promise.all(
      LED_COMPONENT_TABLES.map((t) =>
        api<{ rows: Opt[] }>(`/admin/${t.slug}?take=200&activeOnly=true`)
          .then((r) => [t.componentType, r.rows] as const)
          .catch(() => [t.componentType, [] as Opt[]] as const),
      ),
    ).then((entries) => {
      setComponentRows(Object.fromEntries(entries) as unknown as Record<LedComponentType, Opt[]>);
    });
    // The ten options/services catalogs (frame / trim / hanging-bar / engineering / install / freight /
    // warranty / service-hours / access-equipment / GOB).
    Promise.all(
      LED_OPTION_TABLES.map((t) =>
        api<{ rows: Opt[] }>(`/admin/${t.slug}?take=200&activeOnly=true`)
          .then((r) => [t.key, r.rows] as const)
          .catch(() => [t.key, [] as Opt[]] as const),
      ),
    ).then((entries) => setOptionRows(Object.fromEntries(entries) as unknown as Record<LedOptionKey, Opt[]>));
  }, []);

  // Default the standard SeenCMP media player on a NEW screen, once the component catalogs load.
  // Once (the ref), never when editing, never over a mediaplayer the user already added, and not when
  // the client supplies their own player.
  const ledMediaplayerRow = defaultLedMediaplayer(componentRows.mediaplayer);
  const ledDefaultComponents = (): ComponentRow[] =>
    ledMediaplayerRow && !clientSuppliesMediaplayer(quote)
      ? [{ componentType: 'mediaplayer' as LedComponentType, itemId: String(ledMediaplayerRow.id), qty: 1 }]
      : [];
  const mediaplayerDefaulted = useRef(false);
  useEffect(() => {
    if (mediaplayerDefaulted.current || editScreen || !ledMediaplayerRow) return;
    mediaplayerDefaulted.current = true;
    const defaults = ledDefaultComponents();
    if (defaults.length === 0) return;
    setComponents((prev) => (prev.some((c) => c.componentType === 'mediaplayer') ? prev : [...prev, ...defaults]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ledMediaplayerRow, editScreen]);

  // Pre-select the 3-year warranty on a NEW screen, once the catalogs have loaded. Runs at most once
  // (the ref), never when re-editing an existing screen, and never over a choice the user already
  // made while the catalogs were still in flight.
  const warrantyDefaulted = useRef(false);
  useEffect(() => {
    if (warrantyDefaulted.current || editScreen) return;
    const std = defaultWarranty(optionRows.warrantyId);
    if (!std) return;
    warrantyDefaulted.current = true;
    setSelectedOpts((prev) => (prev.warrantyId ? prev : { ...prev, warrantyId: String(std.id) }));
  }, [optionRows, editScreen]);

  // Default the freight option from the client's preference, once, on a NEW screen. Needs BOTH the
  // catalogs and the preference, which arrive independently — hence its own effect. A preference with
  // no matching option (e.g. "Road") simply defaults nothing; the note below still explains it.
  // Tick protective coating on a NEW screen when the client always wants it. Once, and never over a
  // choice already made — the user can untick it for a job that genuinely doesn't need it.
  const coatingDefaulted = useRef(false);
  useEffect(() => {
    if (coatingDefaulted.current || editScreen || !clientWantsCoating || selectedIsCob || selectedGobIncluded) return;
    const row = protectiveCoatingRow(optionRows.coatingId);
    if (!row) return;
    coatingDefaulted.current = true;
    setSelectedOpts((prev) => (prev.coatingId ? prev : { ...prev, coatingId: String(row.id) }));
  }, [optionRows, editScreen, clientWantsCoating, selectedIsCob, selectedGobIncluded]);

  // Feedback #22 — Module type "GOB" on a standard SMD panel means GOB is added: set "GOB required"
  // to Yes when that panel is chosen (the user can still change it).
  useEffect(() => {
    if (moduleType !== 'gob' || !productId || selectedIsCob || selectedGobIncluded) return;
    const row = protectiveCoatingRow(optionRows.coatingId);
    if (!row) return;
    setSelectedOpts((prev) => (prev.coatingId ? prev : { ...prev, coatingId: String(row.id) }));
  }, [moduleType, productId, selectedIsCob, selectedGobIncluded, optionRows]);

  const freightDefaulted = useRef(false);
  useEffect(() => {
    if (freightDefaulted.current || editScreen || !clientRulesLoaded) return;
    // The client's preference, else the workbook default (Standard Air) — the sheet never prices a
    // screen without freight, so an empty picker silently dropped ~$1.7k of freight from a quote.
    const match = matchFreightOption(preferredFreight?.value || DEFAULT_FREIGHT_PREFERENCE, optionRows.freightOptionId);
    if (!match) return;
    freightDefaulted.current = true;
    setSelectedOpts((prev) => (prev.freightOptionId ? prev : { ...prev, freightOptionId: String(match.id) }));
  }, [optionRows, editScreen, preferredFreight, clientRulesLoaded]);

  // Parse "16:9" → { w: 16, h: 9 }; null when unparseable.
  const parseRatio = (label: string | undefined): { w: number; h: number } | null => {
    if (!label) return null;
    const m = label.match(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/);
    if (!m) return null;
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (!(w > 0) || !(h > 0)) return null;
    return { w, h };
  };

  // Aspect ratio + one dimension → fill the other (both stay editable; the user can override).
  // Feedback #15 — LED has no Orientation field any more: the ratio is read as width:height as listed
  // (16:9 = landscape, 9:16 = portrait — both are in the ratio list), and the stored orientation is
  // worked out from the dimensions on save (see ledOrientation).
  // Feedback #16 — the opening is what was measured: picking the Required aspect ratio no longer
  // overwrites it. The form shows the current ratio instead, with the nearest larger / smaller size
  // that hits the required ratio, and the screen finder keeps builds within ±3% of it.
  const recalcDim = (changed: 'w' | 'h', value: string) => {
    if (changed === 'w') setW(value);
    else setH(value);
  };
  const onRatioChange = (v: string) => setAspectRatioId(v);
  const RATIO_TOLERANCE = 0.03; // Seen: a ratio doesn't need to be exact — ±3%
  const reqRatio = parseRatio(ratios.find((r) => r.id === aspectRatioId)?.ratioLabel);
  const requiredRatio = reqRatio ? reqRatio.w / reqRatio.h : null;
  const currentRatio = Number(w) > 0 && Number(h) > 0 ? Number(w) / Number(h) : null;
  const ratioOk = requiredRatio && currentRatio ? Math.abs(currentRatio / requiredRatio - 1) <= RATIO_TOLERANCE + 1e-9 : null;
  const ratioSuggestions = (() => {
    if (!requiredRatio || !currentRatio) return null;
    const keepWidth = { w: Math.round(Number(w)), h: Math.round(Number(w) / requiredRatio) };
    const keepHeight = { w: Math.round(Number(h) * requiredRatio), h: Math.round(Number(h)) };
    return keepWidth.w * keepWidth.h >= keepHeight.w * keepHeight.h
      ? { larger: keepWidth, smaller: keepHeight }
      : { larger: keepHeight, smaller: keepWidth };
  })();
  // New-flow requirements sent to every screen search (best fit, Good/Better/Best and manual).
  const requirementsBody = () => ({
    serviceType,
    moduleType,
    allowCutCabinets: allowCut,
    ...(requiredRatio ? { requiredRatio } : {}),
    // #30 — a shared controller drives every screen on this row, so size it for all of them.
    ...(sharedController && priceQty > 1 ? { controllerScreens: priceQty } : {}),
  });
  // Orientation is no longer asked for an LED screen (feedback #15) — it follows the dimensions.
  const ledOrientation = Number(w) > 0 && Number(h) > 0 ? (Number(w) >= Number(h) ? 'Landscape' : 'Portrait') : orientation;

  // Feedback #35 — the questionnaire's "Direct sunlight?" is no longer asked: it follows the screen's
  // Sun exposure (Direct → Yes), so the high-brightness selection rule (r95) still fires.
  const intakeToSend: LedIntakeInput = sunExposure
    ? { ...intake, directSunlight: sunExposure === 'Direct' ? 'Yes' : 'No' }
    : intake;

  // W0: the selection query body shared by configure() and loadTiers(). Environment + viewing
  // distance are optional and only sent when set; intake is passed for tree-based selection.
  const selectionBody = () => ({
    desiredWidthMm: Number(w),
    desiredHeightMm: Number(h),
    allowRotation: rotate,
    ignoreClientRatios,
    intake: intakeToSend,
    environment: intake.environment ? intake.environment.toLowerCase() : environment ? environment : undefined,
    ...(Number(viewingDistanceM) > 0 ? { viewingDistanceM: Number(viewingDistanceM) } : {}),
    ...requirementsBody(),
  });

  const configure = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{
        options: ConfigOption[];
        reasons: string[];
        toleranceBands?: number[];
        treeConstraints?: TreeConstraints;
        caveats?: string[];
        primaryRecommendationText?: string;
      }>(
        `/quotes/${quote.id}/screens/configure`,
        { method: 'POST', body: JSON.stringify(selectionBody()) },
      );
      setOptions(res.options);
      setReasons(res.reasons);
      setManualMode(false);
      setTreeConstraints(res.treeConstraints ?? null);
      setCaveats(res.caveats ?? []);
      setPrimaryRecommendationText(res.primaryRecommendationText ?? null);
      // Best-fit and Good/Better/Best are mutually exclusive views — showing one hides the other.
      setTiers(null);
      setTierReasons([]);
      // U9: reset the table search/sort when a fresh result set arrives.
      setConfigSearch('');
      setSortKey(null);
      setSortDir('asc');
      // Surface the allowed tolerance bands and default the filter to the widest (least restrictive).
      const bands = (res.toleranceBands ?? []).slice().sort((a, b) => a - b);
      setToleranceBands(bands);
      if (selectedBand === null && bands.length > 0) setSelectedBand(bands[bands.length - 1]!);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  /**
   * Manual product choice — every product that can build this opening, ranked on geometry alone.
   *
   * Sends ONLY the opening (width, height, allow-rotation): no intake answers, so no Selection-Tree
   * family boost or pitch bounds, and no environment / viewing-distance filter. That is the point —
   * it is the escape hatch for when the guided questionnaire has narrowed the list too far, or the
   * user already knows the panel they want. Results render in the SAME table as best-fit.
   */
  /**
   * Which result view is currently on screen, so the three buttons can show which one produced it.
   * The views are mutually exclusive: `loadTiers` nulls `options`, and the two configure calls null
   * `tiers`. Before anything has been run, best-fit stays highlighted as the suggested first action.
   */
  const activeView: 'bestfit' | 'tiers' | 'manual' =
    tiers !== null ? 'tiers' : options !== null && manualMode ? 'manual' : 'bestfit';

  const configureManual = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{ options: ConfigOption[]; reasons: string[]; toleranceBands?: number[] }>(
        `/quotes/${quote.id}/screens/configure`,
        {
          method: 'POST',
          body: JSON.stringify({
            desiredWidthMm: Number(w),
            desiredHeightMm: Number(h),
            allowRotation: rotate,
            ignoreClientRatios,
            // Requirements still apply to a manual choice — only the questionnaire is ignored.
            ...requirementsBody(),
          }),
        },
      );
      setOptions(res.options);
      setReasons(res.reasons);
      setManualMode(true);
      // No intake was sent, so any tree advice on screen belongs to a previous run — clear it rather
      // than leave "Recommended family" badges that nothing in this result set was ranked against.
      setTreeConstraints(null);
      setCaveats([]);
      setPrimaryRecommendationText(null);
      setTiers(null);
      setTierReasons([]);
      setConfigSearch('');
      setSortKey(null);
      setSortDir('asc');
      const bands = (res.toleranceBands ?? []).slice().sort((a, b) => a - b);
      setToleranceBands(bands);
      if (selectedBand === null && bands.length > 0) setSelectedBand(bands[bands.length - 1]!);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  // Good / Better / Best: three priced tiers (Value / Recommended / Premium) for the opening.
  const loadTiers = async () => {
    setBusy(true);
    setErr(null);
    try {
      const res = await api<{
        options: TierOption[];
        reasons: string[];
        distinctProducts: number;
        toleranceBands?: number[];
        commercialHints?: CommercialHints;
        treeConstraints?: TreeConstraints;
        caveats?: string[];
        primaryRecommendationText?: string;
      }>(
        `/quotes/${quote.id}/screens/options`,
        { method: 'POST', body: JSON.stringify(selectionBody()) },
      );
      setTiers(res.options);
      setManualMode(false);
      setTierReasons(res.reasons);
      setDistinctProducts(res.distinctProducts);
      setCommercialHints(res.commercialHints ?? null);
      setTreeConstraints(res.treeConstraints ?? null);
      setCaveats(res.caveats ?? []);
      setPrimaryRecommendationText(res.primaryRecommendationText ?? null);
      // Best-fit and Good/Better/Best are mutually exclusive views — showing one hides the other.
      setOptions(null);
      setReasons([]);
      const bands = (res.toleranceBands ?? []).slice().sort((a, b) => a - b);
      if (bands.length > 0) {
        setToleranceBands(bands);
        if (selectedBand === null) setSelectedBand(bands[bands.length - 1]!);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
    } finally {
      setBusy(false);
    }
  };

  // Add a component row from the draft pickers (one type + one catalog item + qty).
  const addComponent = () => {
    if (!draftItem) return;
    const q = Number(draftQty);
    setComponents((prev) => [...prev, { componentType: draftType, itemId: draftItem, qty: q >= 1 ? q : 1 }]);
    setDraftItem('');
    setDraftQty('1');
  };
  const removeComponent = (idx: number) => setComponents((prev) => prev.filter((_, i) => i !== idx));

  // Map a ComponentRow → the ledComponentSchema shape (set exactly the one id field for its type).
  const componentPayload = () =>
    components.map((c) => {
      const def = LED_COMPONENT_TABLES.find((t) => t.componentType === c.componentType)!;
      return { componentType: c.componentType, [def.idField as LedComponentIdField]: Number(c.itemId), qty: c.qty };
    });

  // Everything on the form except the product + rotation: the add/save body, and what the
  // "Choose the screen" list prices each candidate with (new flow, #27).
  const screenBody = (): Record<string, unknown> => {
    // Selected option FKs (omit empties), housing/notes — all carried in the one add POST/PUT.
    const optionFks: Record<string, number> = {};
    for (const t of LED_OPTION_TABLES) if (selectedOpts[t.key]) optionFks[t.key] = Number(selectedOpts[t.key]);
    return {
      screenName: name || undefined,
      desiredWidthMm: Number(w),
      desiredHeightMm: Number(h),
      intakeAnswers: intakeToSend,
      // S1 inputs (only sent when set).
      ...(ledOrientation ? { orientation: ledOrientation } : {}),
      ...(aspectRatioId ? { aspectRatioId: Number(aspectRatioId) } : {}),
      components: componentPayload(),
      // #46 / #22 / #50 — kept on the screen so a re-edit restores them (not priced).
      serviceType,
      moduleType,
      allowCutCabinets: allowCut,
      // Options & services FKs (only the selected ones).
      ...optionFks,
      backCover,
      labourHoursOverride:
        hoursMode === 'manual' && labourHoursOverride.trim() !== '' ? Number(labourHoursOverride) : null,
      sharedController,
      ...(recessDepthMm.trim() !== '' ? { recessDepthMm: Number(recessDepthMm) } : {}),
      ...(sunExposure ? { sunExposure } : {}),
      ...(wallSubstrate.trim() ? { wallSubstrate: wallSubstrate.trim() } : {}),
      ...(controllerLocation.trim() ? { controllerLocation: controllerLocation.trim() } : {}),
      ...siteBody(spaceAroundScreenMm, spaceSides, airsideLandside), // #6, #37
      ...(sharedDevicePlayers.trim() !== '' ? { sharedDevicePlayers: Number(sharedDevicePlayers) } : {}),
      ...(sharedDeviceScreens.trim() !== '' ? { sharedDeviceScreens: Number(sharedDeviceScreens) } : {}),
      ...(frameNote.trim() ? { frameNote: frameNote.trim() } : {}),
      ...(serviceDescriptionSuffix.trim() ? { serviceDescriptionSuffix: serviceDescriptionSuffix.trim() } : {}),
      flatnessRequired,
    };
  };

  const addScreen = async () => {
    setBusy(true);
    setErr(null);
    try {
      const body: Record<string, unknown> = { ...screenBody(), ledProductId: Number(productId), rotateCabinets: rotate };
      // A COB panel is sealed at manufacture, and a GOB-included product already carries its coating:
      // never send a chargeable coating for either (one may be left over from a previous product).
      if (selectedIsCob || selectedGobIncluded) delete body.coatingId;
      if (isEditing && editScreen) {
        // V4 full re-edit — PUT the whole body (qty is preserved server-side when omitted).
        await api(`/quotes/${quote.id}/led-screens/${editScreen.id}`, { method: 'PUT', body: JSON.stringify(body) });
      } else {
        await api(`/quotes/${quote.id}/led-screens`, { method: 'POST', body: JSON.stringify(body) });
      }
      if (isEditing) {
        // Exit edit mode → parent resets the form back to a clean add flow + refetches.
        formDirty.reset();
        await onChange();
        onCancelEdit?.();
        return true;
      }
      // The screen is on the quote now, so the local draft has served its purpose.
      clearDraft('led', quote.id);
      setDraftSavedAt(null);
      setPendingDraft(null);
      // Reset the whole form for the next screen and re-open the selection accordion.
      setName('');
      setProductId('');
      setOptions(null);
      setTiers(null);
      setSelectedBand(null);
      setComponents(ledDefaultComponents()); // next screen starts with the default media player again
      setOrientation('');
      setAspectRatioId('');
      // Clearing the form for the NEXT screen re-applies the defaults (3-year warranty, the client's
      // preferred freight) — otherwise only the first screen added in a session would get them, since
      // the one-shot effects have already run.
      setSelectedOpts(
        Object.fromEntries(
          LED_OPTION_TABLES.map((t) => {
            if (t.key === 'warrantyId') return [t.key, defaultWarranty(optionRows.warrantyId)?.id ?? ''];
            if (t.key === 'freightOptionId') {
              return [t.key, matchFreightOption(preferredFreight?.value || DEFAULT_FREIGHT_PREFERENCE, optionRows.freightOptionId)?.id ?? ''];
            }
            if (t.key === 'coatingId' && clientWantsCoating) {
              return [t.key, protectiveCoatingRow(optionRows.coatingId)?.id ?? ''];
            }
            return [t.key, ''];
          }),
        ) as unknown as Record<LedOptionKey, string>,
      );
      setBackCover(false);
      setRecessDepthMm('');
      setFrameNote('');
      // #37 / #6 — space and airside are per screen: the next screen starts blank.
      setSpaceAroundScreenMm(''); setSpaceSides(initSpaceSides(null)); setAirsideLandside('');
      setServiceDescriptionSuffix('');
      setIntake({
        environment: 'Indoor',
        priority: 'Value',
        curved: 'No',
        transparent: 'No',
        indoorLocation: 'On a wall',
        viewingIndoor: '1 to 2 metres',
      });
      setTreeConstraints(null);
      setCaveats([]);
      setPrimaryRecommendationText(null);
      setAccordionOpen(true);
      formDirty.reset();
      await onChange();
      return true;
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed');
      return false;
    } finally {
      setBusy(false);
    }
  };

  // Selecting a Configure / Good-Better-Best option sets the product + rotation and collapses the
  // selection accordion to its summary — it does NOT add the screen yet. Width/height stay the
  // entered opening; the merged details form below then attaches to this product before finalising.
  /**
   * Choosing a build also pre-fills its controller, sized by pixel count server-side. The estimator
   * can change or remove it afterwards like any other component — this is a default, not a lock.
   * Any controller already on the form is REPLACED, since it was sized for the previous build.
   */
  const selectProduct = (chosenProductId: string, rotated: boolean, opt?: ConfigOption) => {
    setProductId(chosenProductId);
    setRotate(rotated);
    setErr(null);
    setAccordionOpen(false);
    setControllerNote(opt?.controllerNote ?? null);
    if (!opt) return;
    setComponents((prev) => {
      const withoutController = prev.filter((c) => c.componentType !== 'controller');
      if (!opt.suggestedControllerId) return withoutController; // over-capacity → note explains
      return [
        { componentType: 'controller' as LedComponentType, itemId: String(opt.suggestedControllerId), qty: Math.max(1, opt.controllerCount ?? 1) },
        ...withoutController,
      ];
    });
  };
  // Surfaced next to the Components list when the pixel count has no clean single-controller fit.
  const [controllerNote, setControllerNote] = useState<string | null>(null);

  // The selected product's model name, for the collapsed accordion summary.
  const selectedModel = products.find((p) => p.id === productId)?.model ?? '';
  // Resolved aspect-ratio label (for the collapsed summary + tolerance filtering context).
  const selectedRatioLabel = ratios.find((r) => r.id === aspectRatioId)?.ratioLabel ?? '';

  // Required-field gating (P1-12.3): the essentials before "+ Add screen".
  const missing: string[] = [];
  if (!productId) missing.push('select a product above');
  if (!(Number(w) > 0)) missing.push('width');
  if (!(Number(h) > 0)) missing.push('height');
  const canAddSpecific = missing.length === 0;

  // Derived metrics for Guided Selection (auto-calculated from opening geometry)
  const widthMmNum = Number(w) || 0;
  const heightMmNum = Number(h) || 0;
  const areaSqm = widthMmNum > 0 && heightMmNum > 0 ? (widthMmNum / 1000) * (heightMmNum / 1000) : 0;
  const isSmall = widthMmNum > 0 && heightMmNum > 0 && Math.min(widthMmNum, heightMmNum) < 1000;
  const isUnder1Point5 = areaSqm > 0 && areaSqm < 1.5;
  const sizeBand =
    areaSqm <= 1.5 ? '<1.5 sqm' :
    areaSqm <= 4 ? '1-4 sqm' :
    areaSqm <= 8 ? '4-8 sqm' :
    areaSqm <= 15 ? '8-15 sqm' :
    areaSqm <= 25 ? '15-25 sqm' : '>25 sqm';
  const exact169 =
    widthMmNum > 0 && heightMmNum > 0
      ? Math.abs(widthMmNum / heightMmNum - 16 / 9) < 0.05 || Math.abs(heightMmNum / widthMmNum - 16 / 9) < 0.05
      : false;

  // Feedback #41 / #58 — unsaved work on this form: a picked product not yet added, or any field
  // changed since the user started editing. Reported to the type switch (onDirtyChange) and to the
  // wizard-wide guard, which also gets this form's save for "Save and continue" / the floating bar.
  const unsaved = useUnsavedGuard();
  const formDirty = useFormDirty(collectDraft());
  const isDirty = (!editScreen && !!productId) || formDirty.dirty;
  useEffect(() => {
    onDirtyChange?.(isDirty);
    unsaved.setDirty(isDirty);
  }, [isDirty, onDirtyChange, unsaved.setDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    onDirtyChange?.(false);
    unsaved.setDirty(false);
    unsaved.registerSave(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    unsaved.registerSave(async () => {
      if (!canAddSpecific) {
        setErr(`Before this screen can be saved: ${missing.join(', ')}.`);
        return false;
      }
      return addScreen();
    });
  });

  // ── New flow, "Choose the screen" (#27): the full installed price of each listed build ──
  // Priced by the API with everything chosen above (freight, metalwork, installation, extras), saving
  // nothing. Re-priced automatically when those choices change; only the rows on show are priced.
  type CandidatePrice = { unitSell: string | null; totalSell: string | null; error: string | null };
  const [candidatePrices, setCandidatePrices] = useState<Record<string, CandidatePrice>>({});
  const [pricingBusy, setPricingBusy] = useState(false);
  const candKey = (productId: string, rotated: boolean) => `${productId}:${rotated ? 1 : 0}`;
  const shownCandidates: ConfigOption[] = [];
  if (options) {
    const banded = withinBand(options, selectedBand);
    const q = configSearch.trim().toLowerCase();
    shownCandidates.push(...sortConfigs(q ? banded.filter((o) => configMatches(o, q)) : banded, sortKey === 'installedPrice' ? null : sortKey, sortDir).slice(0, 50));
  }
  if (tiers) shownCandidates.push(...withinBand(tiers, selectedBand));
  const uniqueCandidates = [...new Map(shownCandidates.map((o) => [candKey(o.productId, o.rotated), o])).values()].slice(0, 60);
  const priceQty = editScreen?.qty && editScreen.qty > 1 ? editScreen.qty : 1;
  // Text-only fields (name, notes) don't change the price, so typing them doesn't trigger a re-price.
  const { screenName: _n, frameNote: _f, serviceDescriptionSuffix: _s, wallSubstrate: _w, controllerLocation: _c, ...pricedFields } = screenBody();
  const pricingInputs = JSON.stringify({ screen: pricedFields, qty: priceQty });
  const pricingCandidates = JSON.stringify(uniqueCandidates.map((o) => [o.productId, o.rotated, o.suggestedControllerId ?? null, o.controllerCount ?? 1]));
  const lastPricingInputs = useRef('');
  useEffect(() => {
    if (uniqueCandidates.length === 0 || !(Number(w) > 0) || !(Number(h) > 0)) return;
    // The choices above changed → every shown price is stale; otherwise only price rows not yet priced.
    const inputsChanged = lastPricingInputs.current !== pricingInputs;
    const todo = inputsChanged ? uniqueCandidates : uniqueCandidates.filter((o) => !candidatePrices[candKey(o.productId, o.rotated)]);
    if (todo.length === 0) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      setPricingBusy(true);
      try {
        const res = await api<{ prices: Array<CandidatePrice & { productId: string; rotated: boolean }> }>(
          `/quotes/${quote.id}/screens/candidate-prices`,
          {
            method: 'POST',
            body: JSON.stringify({
              screen: { ...JSON.parse(pricingInputs).screen, qty: priceQty },
              candidates: todo.map((o) => ({
                productId: Number(o.productId),
                rotated: o.rotated,
                ...(o.suggestedControllerId ? { controllerId: Number(o.suggestedControllerId), controllerCount: Math.max(1, o.controllerCount ?? 1) } : {}),
              })),
            }),
          },
        );
        if (cancelled) return;
        lastPricingInputs.current = pricingInputs;
        setCandidatePrices((prev) => {
          const next = inputsChanged ? {} : { ...prev };
          for (const p of res.prices) next[candKey(p.productId, p.rotated)] = p;
          return next;
        });
      } catch {
        // Prices are a guide; the list still works without them (the screen is priced when added).
      } finally {
        if (!cancelled) setPricingBusy(false);
      }
    }, 600);
    return () => { cancelled = true; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pricingInputs, pricingCandidates, quote.id]);
  const fmtMoney = (v: string) => `$${dollars(v)}`;
  const installedPrice = (productId: string, rotated: boolean) => {
    const p = candidatePrices[candKey(productId, rotated)];
    if (!p) return <span className="muted">{pricingBusy ? 'Pricing…' : '—'}</span>;
    if (p.error || !p.unitSell) return <span className="muted" title={p.error ?? undefined}>n/a</span>;
    return (
      <b title={priceQty > 1 && p.totalSell ? `${fmtMoney(p.totalSell)} for ${priceQty} screens` : 'Per screen, before any quote discount'}>
        {fmtMoney(p.unitSell)}
      </b>
    );
  };

  // One LED option picker (freight, install, warranty, …) — shared by the Freight, Installation and
  // Extras sections of the new flow. Protective coating is a yes/no; the rest are catalogue pickers.
  const optionField = (t: (typeof LED_OPTION_TABLES)[number]) => (
    t.key === 'coatingId' ? (
      // Protective coating is a yes/no on the screen, defaulted from the client's standing
      // requirement. It still writes the catalogue FK, so pricing is unchanged.
      <div key={t.key}>
        {/* Feedback #34 — "GOB required" Yes / No. It adds the protective-coating (GOB) line, priced per m². */}
        <label>GOB required</label>
        <SearchSelect
          value={selectedGobIncluded || (!selectedIsCob && !!selectedOpts.coatingId) ? 'yes' : 'no'}
          disabled={selectedIsCob || selectedGobIncluded}
          onChange={(v) => {
            const row = protectiveCoatingRow(optionRows.coatingId);
            setSelectedOpts((p) => ({ ...p, coatingId: v === 'yes' && row ? String(row.id) : '' }));
          }}
          options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]}
        />
        {selectedGobIncluded ? (
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
            Included — this product&apos;s price already includes GOB protective coating.
          </p>
        ) : selectedIsCob ? (
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
            Not needed — this is a COB panel, already resin-sealed.
          </p>
        ) : (
          clientWantsCoating && (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              This client always wants protective coating.
            </p>
          )
        )}
      </div>
    ) : (
    <div key={t.key}>
      <label>{t.label}</label>
      <SearchSelect
        value={selectedOpts[t.key]}
        onChange={(v) => setSelectedOpts((p) => ({ ...p, [t.key]: v }))}
        allowEmpty
        placeholder={`Select ${t.label.toLowerCase()}…`}
        options={(optionRows[t.key] ?? []).map((o) => ({ value: o.id, label: o.name ?? o.model ?? '' }))}
      />
      {/* Say which freight this client expects, and be explicit when no option matches it —
          otherwise a preference like "Road" looks as though it was simply ignored. */}
      {t.key === 'freightOptionId' && preferredFreight?.value && (
        <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
          Client prefers <b>{preferredFreight.value}</b>
          {preferredFreight.source === 'tier' ? ' (from client tier)' : ' (set on the client)'}
          {matchFreightOption(preferredFreight.value, optionRows.freightOptionId)
            ? '. Pre-selected — change it if this job differs.'
            : ' — no freight option matches that, so none was pre-selected.'}
        </p>
      )}
    </div>
    )
  );
  const optionFields = (keys: readonly LedOptionKey[]) =>
    LED_OPTION_TABLES.filter((t) => keys.includes(t.key)).map(optionField);

  return (
    <div onPointerDownCapture={formDirty.markInteraction} onKeyDownCapture={formDirty.markInteraction}>
      {/* V4: editing an existing LED screen — banner + Cancel. */}
      {isEditing && (
        <div className="card" style={{ borderColor: 'var(--accent, #4f46e5)', background: 'var(--accent-bg, rgba(79,70,229,0.06))' }}>
          <div className="list-row" style={{ alignItems: 'center' }}>
            <span><b>Editing:</b> {editScreen?.screenName || 'LED screen'} <span className="muted">— change any field below and Save changes.</span></span>
            <button className="ghost" onClick={() => onCancelEdit?.()} disabled={busy}>Cancel edit</button>
          </div>
        </div>
      )}
      {/* A half-finished screen saved earlier in this browser. Offered, never auto-applied — silently
          overwriting a form the user has already started typing into would be worse than losing it. */}
      {!isEditing && pendingDraft && (
        <div className="card" style={{ borderColor: '#f59e0b', background: 'rgba(245,158,11,0.10)' }}>
          <div className="list-row" style={{ alignItems: 'center' }}>
            <span>
              <b>Unfinished screen saved {draftTime(pendingDraft.savedAt)}</b>
              <span className="muted"> — kept in this browser; it was never added to the quote.</span>
            </span>
            <span className="row-actions">
              <button className="primary" onClick={() => restoreDraft(pendingDraft.data)}>Restore</button>
              <button className="ghost" onClick={discardDraft}>Discard</button>
            </span>
          </div>
        </div>
      )}
      {/* U8: read-only cabinet preview for the option the user clicked "Preview" on. */}
      {preview && <PreviewModal option={preview} onClose={() => setPreview(null)} />}
      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Screen details">Screen details</h3>
        <p className="muted">Start with what the site needs — size, aspect ratio and the questions below. Then freight, metalwork, installation and extras. The screen itself is chosen last.</p>
        <div className="grid3">
          <div><label>Screen name</label><input value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div>
            <label style={Number(w) > 0 ? undefined : { color: 'var(--danger, #dc2626)' }}>Width (mm) *</label>
            {/* step="any": real cabinets are not whole millimetres (337.5mm), so an opening may be
                fractional too. Without this the browser rejects decimals on a number input. */}
            <input type="number" step="any" min={0} value={w} onChange={(e) => recalcDim('w', e.target.value)} />
          </div>
          <div>
            <label style={Number(h) > 0 ? undefined : { color: 'var(--danger, #dc2626)' }}>Height (mm) *</label>
            <input type="number" step="any" min={0} value={h} onChange={(e) => recalcDim('h', e.target.value)} />
          </div>
          {/* Feedback #15 — no Orientation on LED (LCD only); it follows width vs height. */}
          <div>
            <label title="Builds within ±3% of this ratio are offered">Required aspect ratio</label>
            <SearchSelect
              value={aspectRatioId}
              onChange={onRatioChange}
              allowEmpty
              placeholder="Any ratio"
              options={ratios.map((r) => ({ value: r.id, label: r.ratioLabel }))}
            />
            {currentRatio && (
              <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                Current ratio {currentRatio.toFixed(2)}
                {requiredRatio && (ratioOk
                  ? <span style={{ color: 'var(--ok, #15803d)' }}> — within ±3% ✓</span>
                  : <span style={{ color: 'var(--warn, #b45309)' }}> — not within ±3% of {requiredRatio.toFixed(2)}</span>)}
              </p>
            )}
            {ratioSuggestions && !ratioOk && (
              <p style={{ margin: '4px 0 0', fontSize: 12, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="ghost" style={{ fontSize: 12, padding: '2px 8px' }}
                  onClick={() => { setW(String(ratioSuggestions.larger.w)); setH(String(ratioSuggestions.larger.h)); }}>
                  Larger: {ratioSuggestions.larger.w}×{ratioSuggestions.larger.h}
                </button>
                <button type="button" className="ghost" style={{ fontSize: 12, padding: '2px 8px' }}
                  onClick={() => { setW(String(ratioSuggestions.smaller.w)); setH(String(ratioSuggestions.smaller.h)); }}>
                  Smaller: {ratioSuggestions.smaller.w}×{ratioSuggestions.smaller.h}
                </button>
              </p>
            )}
          </div>
          <div>
            <label title="Also try the cabinets turned 90° — can give a closer fit to the opening">Allow rotation</label>
            <input type="checkbox" checked={rotate} onChange={(e) => setRotate(e.target.checked)} style={{ width: 'auto' }} />
          </div>
          {/* Feedback #35 — the ONE sun question for this screen, asked before Find best fit so it can
              steer the selection (Direct → high-brightness rule). Moved up from "Housing & descriptions". */}
          <div>
            <label title="Sun falling on THIS screen — a shaded wall and a west-facing window in the same job differ">Sun exposure</label>
            <SearchSelect value={sunExposure} onChange={setSunExposure} allowEmpty placeholder="—"
              options={[{ value: 'None', label: 'None' }, { value: 'Indirect', label: 'Indirect' }, { value: 'Direct', label: 'Direct (high brightness needed)' }]} />
          </div>
          {/* Feedback #46 — front / rear service is critical to choosing the right screen. */}
          <div>
            <label title="Front service: modules come out from the front (flush to wall). Rear: needs access behind">Service type</label>
            <SearchSelect value={serviceType} onChange={(v) => setServiceType(v || 'either')}
              options={optionsFor(optionLists, 'service_type', SERVICE_TYPE_FALLBACK, serviceType)} />
          </div>
          {/* Feedback #22 / #34 — module type is chosen by hand (GOB is no longer suggested automatically). */}
          <div>
            <label title="SMD is the standard LED. GOB adds a protective glue layer (built in, or added to an SMD panel). COB is the most robust">Module type</label>
            <SearchSelect value={moduleType} onChange={(v) => setModuleType((MODULE_TYPES.includes(v as ModuleTypeValue) ? v : 'any') as ModuleTypeValue)}
              options={moduleTypeOptions(optionLists)} />
          </div>
          {/* Feedback #26 / #50 — can the screen include cut cabinets? */}
          <div>
            <label title="Allow builds that use part-size (cut) cabinets to hit the exact size">Cut cabinets</label>
            <SearchSelect value={allowCut ? 'allow' : 'exclude'} onChange={(v) => setAllowCut(v !== 'exclude')}
              options={[{ value: 'allow', label: 'Allow' }, { value: 'exclude', label: 'Exclude (whole cabinets only)' }]} />
          </div>
          {/* Feedback #17 — "Flatness critical" removed from the form (Seen doesn't use it). The flag only
              fed the PM hand-off; a screen that already has it keeps its stored value on save. */}
          {/* AA2 per-job override. Shown ONLY when the client actually restricts ratios — otherwise
              it is a control with nothing to switch off. The client record is left untouched: this
              waives the filter for this search, and the screen still raises the advisory
              RATIO_NOT_ALLOWED finding so the deviation stays visible on review. */}
          {clientAllowedRatios.length > 0 && (
            <div>
              <label title={`This client normally accepts ${clientAllowedRatios.join(', ')}`}>
                Override client ratios
              </label>
              <input
                type="checkbox"
                checked={ignoreClientRatios}
                onChange={(e) => setIgnoreClientRatios(e.target.checked)}
                style={{ width: 'auto' }}
              />
              <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                {ignoreClientRatios
                  ? `Showing all ratios for this job — client standard is ${clientAllowedRatios.join(', ')}.`
                  : `Limited to the client's ratios: ${clientAllowedRatios.join(', ')}.`}
              </p>
            </div>
          )}
        </div>
        <p className="muted" style={{ marginTop: 4 }}>
          Enter the measured opening. A required aspect ratio (16:9 landscape, 9:16 portrait) limits the options to builds within ±3% of it.
        </p>
        {/* LED Selection Tree: Guided Product Intake Questionnaire */}
        <div style={{ marginTop: 16, border: '1px solid var(--border, #e2e8f0)', borderRadius: 8, padding: 14, background: 'var(--bg-subtle, rgba(0,0,0,0.02))' }}>
          <div className="list-row" style={{ alignItems: 'center', marginBottom: 8 }}>
            <h4 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
              <span>🧠 Guided Product Selection</span>
              <span className="pill" style={{ fontSize: 11, background: 'var(--accent-bg, rgba(79,70,229,0.1))', color: 'var(--accent, #4f46e5)' }}>
                Decision Tree
              </span>
            </h4>
            <button
              type="button"
              className="ghost"
              onClick={() => setGuidedIntakeOpen((o) => !o)}
              style={{ fontSize: 12, padding: '2px 8px' }}
            >
              {guidedIntakeOpen ? '▲ Collapse questionnaire' : '▼ Expand questionnaire'}
            </button>
          </div>

          {/* Auto-derived dimension tags */}
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: guidedIntakeOpen ? 12 : 0, fontSize: 12 }}>
            <span className="pill" style={{ background: '#f1f5f9', color: '#475569' }}>
              📐 Area: <b>{areaSqm > 0 ? `${areaSqm.toFixed(2)} m²` : '—'}</b>
            </span>
            <span className="pill" style={{ background: '#f1f5f9', color: '#475569' }}>
              📊 Band: <b>{areaSqm > 0 ? sizeBand : '—'}</b>
            </span>
            {isSmall && (
              <span className="pill" style={{ background: '#fef3c7', color: '#92400e' }}>
                ⚡ Small dimension (&lt;1m)
              </span>
            )}
            {isUnder1Point5 && (
              <span className="pill" style={{ background: '#fef3c7', color: '#92400e' }}>
                📏 &lt;1.5 m² (Specialty)
              </span>
            )}
            {exact169 && (
              <span className="pill" style={{ background: '#dcfce7', color: '#166534' }}>
                ✨ ~16:9 Aspect Ratio
              </span>
            )}
          </div>

          {guidedIntakeOpen && (
            <div>
              {/* Environment toggle */}
              <div style={{ marginBottom: 12 }}>
                <label style={{ display: 'block', fontWeight: 600, fontSize: 13, marginBottom: 4 }}>Environment</label>
                <div role="group" style={{ display: 'inline-flex', gap: 4 }}>
                  <button
                    type="button"
                    className={intake.environment === 'Indoor' ? 'primary' : 'ghost'}
                    onClick={() => setIntake((p) => ({ ...p, environment: 'Indoor' }))}
                  >
                    🏠 Indoor
                  </button>
                  <button
                    type="button"
                    className={intake.environment === 'Outdoor' ? 'primary' : 'ghost'}
                    onClick={() => setIntake((p) => ({ ...p, environment: 'Outdoor' }))}
                  >
                    ⛅ Outdoor
                  </button>
                </div>
              </div>

              {/* Indoor Questions */}
              {intake.environment === 'Indoor' && (
                <div className="grid3" style={{ gap: '10px 14px' }}>
                  <div>
                    <label style={{ fontSize: 12 }}>Intended Use</label>
                    <SearchSelect
                      value={intake.use || ''}
                      onChange={(v) => setIntake((p) => ({ ...p, use: v as any }))}
                      allowEmpty
                      placeholder="General"
                      options={[
                        { value: 'Digital poster or retail display', label: 'Digital poster or retail display' },
                        { value: 'Directory board', label: 'Directory board' },
                        { value: 'Information display (computer monitor)', label: 'Information display (computer monitor)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Viewing Distance (Indoor)</label>
                    <SearchSelect
                      value={intake.viewingIndoor || '1 to 2 metres'}
                      onChange={(v) => setIntake((p) => ({ ...p, viewingIndoor: v as any }))}
                      options={[
                        { value: 'Less than 1 metre', label: 'Less than 1 metre (Close)' },
                        { value: '1 to 2 metres', label: '1 to 2 metres' },
                        { value: '2 to 3 metres', label: '2 to 3 metres' },
                        { value: 'More than 3 metres', label: 'More than 3 metres' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Mounting Location</label>
                    <SearchSelect
                      value={intake.indoorLocation || 'On a wall'}
                      onChange={(v) => setIntake((p) => ({ ...p, indoorLocation: v as any }))}
                      options={[
                        { value: 'On a wall', label: 'On a wall (Surface mount)' },
                        { value: 'Behind Window', label: 'Behind Window (In-window)' },
                        { value: 'On a fixture', label: 'On a fixture / Totem' },
                        { value: 'Hanging', label: 'Hanging (Ceiling suspend)' },
                        { value: 'On a ceiling', label: 'On a ceiling' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Curved / Flexible Screen?</label>
                    <SearchSelect
                      value={intake.curved || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, curved: v as any }))}
                      options={[
                        { value: 'No', label: 'No (Flat)' },
                        { value: 'Yes', label: 'Yes (Curved / Flex module)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Transparent Screen?</label>
                    <SearchSelect
                      value={intake.transparent || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, transparent: v as any }))}
                      options={[
                        { value: 'No', label: 'No (Solid)' },
                        { value: 'Yes', label: 'Yes (Transparent mesh / Film)' },
                      ]}
                    />
                  </div>

                  {/* Conditionally rendered indoor questions */}
                  {(intake.indoorLocation === 'Behind Window' ||
                    intake.indoorLocation === 'Hanging' ||
                    intake.indoorLocation === 'On a fixture') && (
                    <div>
                      <label style={{ fontSize: 12 }}>Double Sided Display?</label>
                      <SearchSelect
                        value={intake.doubleSided || 'No'}
                        onChange={(v) => setIntake((p) => ({ ...p, doubleSided: v as any }))}
                        options={[
                          { value: 'No', label: 'No (Single-sided)' },
                          { value: 'Yes', label: 'Yes (Double-sided)' },
                        ]}
                      />
                    </div>
                  )}

                  {intake.indoorLocation === 'Behind Window' && (
                    <>
                      <div>
                        <label style={{ fontSize: 12 }}>Set Back from Glass (&gt;500mm)?</label>
                        <SearchSelect
                          value={intake.canSetBack || 'No'}
                          onChange={(v) => setIntake((p) => ({ ...p, canSetBack: v as any }))}
                          options={[
                            { value: 'No', label: 'No (<500mm, tight window cavity)' },
                            { value: 'Yes', label: 'Yes (>500mm, accessible)' },
                          ]}
                        />
                      </div>

                      <div>
                        <label style={{ fontSize: 12 }}>90° Convex Corner?</label>
                        <SearchSelect
                          value={intake.convexCorner || 'No'}
                          onChange={(v) => setIntake((p) => ({ ...p, convexCorner: v as any }))}
                          options={[
                            { value: 'No', label: 'No (Flat / Standard)' },
                            { value: 'Yes', label: 'Yes (90° corner module)' },
                          ]}
                        />
                      </div>

                      {/* Feedback #35 — "Direct Sunlight onto Screen?" is answered by the screen's
                          Sun exposure field (above, next to the size) instead of being asked twice. */}
                    </>
                  )}

                  <div>
                    <label style={{ fontSize: 12 }}>High Ambient Light?</label>
                    <SearchSelect
                      value={intake.highAmbientLight || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, highAmbientLight: v as any }))}
                      options={[
                        { value: 'No', label: 'No (Standard ambient)' },
                        { value: 'Yes', label: 'Yes (Bright store/atrium)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Public Damage Risk (Need GOB/Armor)?</label>
                    <SearchSelect
                      value={intake.damageRisk || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, damageRisk: v as any }))}
                      options={[
                        { value: 'No', label: 'No (Low touch risk)' },
                        { value: 'Yes', label: 'Yes (Within reach / Retail traffic)' },
                      ]}
                    />
                  </div>
                </div>
              )}

              {/* Outdoor Questions */}
              {intake.environment === 'Outdoor' && (
                <div className="grid3" style={{ gap: '10px 14px' }}>
                  <div>
                    <label style={{ fontSize: 12 }}>Outdoor Location &amp; Service</label>
                    <SearchSelect
                      value={intake.outdoorLocation || 'On wall (Front Service)'}
                      onChange={(v) => setIntake((p) => ({ ...p, outdoorLocation: v as any }))}
                      options={[
                        { value: 'On wall (Front Service)', label: 'On wall (Front service)' },
                        { value: 'On wall (Rear Service)', label: 'On wall (Rear service)' },
                        { value: 'Freestanding (Rear Service)', label: 'Freestanding (Rear service)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Viewing Distance (Outdoor)</label>
                    <SearchSelect
                      value={intake.viewingOutdoor || '3 to 8 metres'}
                      onChange={(v) => setIntake((p) => ({ ...p, viewingOutdoor: v as any }))}
                      options={[
                        { value: 'Up to 2 metres', label: 'Up to 2 metres' },
                        { value: '2 to 3 metres', label: '2 to 3 metres' },
                        { value: '3 to 8 metres', label: '3 to 8 metres' },
                        { value: '8 to 20 metres', label: '8 to 20 metres' },
                        { value: 'More than 20 metres', label: 'More than 20 metres' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Hard to Service / High Access?</label>
                    <SearchSelect
                      value={intake.hardToService || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, hardToService: v as any }))}
                      options={[
                        { value: 'No', label: 'No (Standard access)' },
                        { value: 'Yes', label: 'Yes (Requires cherry picker/rigging)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>High Availability (24/7 Mission-Critical)?</label>
                    <SearchSelect
                      value={intake.highAvailability || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, highAvailability: v as any }))}
                      options={[
                        { value: 'No', label: 'No' },
                        { value: 'Yes', label: 'Yes (Redundant power/data)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Elevated Sun / Extreme Exposure?</label>
                    <SearchSelect
                      value={intake.elevatedSun || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, elevatedSun: v as any }))}
                      options={[
                        { value: 'No', label: 'No' },
                        { value: 'Yes', label: 'Yes (Direct harsh sun)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Snow / Ice Environment?</label>
                    <SearchSelect
                      value={intake.snowIce || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, snowIce: v as any }))}
                      options={[
                        { value: 'No', label: 'No' },
                        { value: 'Yes', label: 'Yes (Sub-zero climate)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Coastal / Salt Air Zone?</label>
                    <SearchSelect
                      value={intake.saltAir || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, saltAir: v as any }))}
                      options={[
                        { value: 'No', label: 'No' },
                        { value: 'Yes', label: 'Yes (Marine/anti-corrosion)' },
                      ]}
                    />
                  </div>

                  <div>
                    <label style={{ fontSize: 12 }}>Photogenic / Broadcast Filming?</label>
                    <SearchSelect
                      value={intake.photogenic || 'No'}
                      onChange={(v) => setIntake((p) => ({ ...p, photogenic: v as any }))}
                      options={[
                        { value: 'No', label: 'No' },
                        { value: 'Yes', label: 'Yes (High refresh rate needed)' },
                      ]}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Advisor Recommendations & Engineering Caveats Banner */}
        {(primaryRecommendationText || treeConstraints || (caveats && caveats.length > 0)) && (
          <div
            style={{
              marginTop: 14,
              padding: 12,
              borderRadius: 8,
              background: 'var(--accent-bg, rgba(79,70,229,0.06))',
              border: '1px solid var(--accent, #4f46e5)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 16 }}>🎯</span>
                <b style={{ color: 'var(--accent, #4f46e5)', fontSize: 13 }}>Advisor Recommendation:</b>
                <span style={{ fontWeight: 600, fontSize: 13 }}>{primaryRecommendationText || 'Matching products found'}</span>
              </div>
              {treeConstraints?.recommendedModelFamilies && treeConstraints.recommendedModelFamilies.length > 0 && (
                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                  <span className="muted" style={{ fontSize: 11 }}>Preferred families:</span>
                  {treeConstraints.recommendedModelFamilies.map((f) => (
                    <span key={f} className="pill" style={{ background: 'var(--accent, #4f46e5)', color: '#fff', fontSize: 11 }}>
                      {f}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {treeConstraints?.pitchGuidance && (
              <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                📏 Pitch guidance: {treeConstraints.pitchGuidance}
              </p>
            )}

            {treeConstraints?.gobRequired && (
              <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ok, #15803d)', fontWeight: 600 }}>
                🛡️ Your answers suggest GOB (Glass-on-Board) protection — set Module type to GOB if it is needed.
              </p>
            )}

            {caveats && caveats.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <b style={{ fontSize: 11, color: 'var(--warn, #b45309)', textTransform: 'uppercase', letterSpacing: 0.5 }}>
                  Engineering Notices &amp; Caveats:
                </b>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {caveats.map((c, i) => (
                    <div
                      key={i}
                      style={{
                        fontSize: 12,
                        padding: '4px 8px',
                        borderRadius: 4,
                        background: 'rgba(245, 158, 11, 0.12)',
                        borderLeft: '3px solid #f59e0b',
                        color: '#92400e',
                      }}
                    >
                      ⚠️ {c}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

      </div>
      {/* New flow (SOP V9) — every requirement first, section by section; the screen is chosen last. */}
      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Freight">Freight</h3>
        <div className="grid3">{optionFields(FREIGHT_KEYS)}</div>
        <h4 style={{ margin: '16px 0 4px' }} data-section="Metalwork">Metalwork</h4>
        <MetalworkFields
          frameId={selectedOpts.frameId} trimId={selectedOpts.trimId} backCover={backCover}
          frames={optionRows.frameId ?? []} trims={optionRows.trimId ?? []}
          onFrame={(v) => setSelectedOpts((p) => ({ ...p, frameId: v }))}
          onTrim={(v) => setSelectedOpts((p) => ({ ...p, trimId: v }))}
          onBackCover={setBackCover}
        />
        <h4 style={{ margin: '16px 0 4px' }} data-section="Installation">Installation</h4>
        <div className="grid3">
          {optionFields(INSTALL_KEYS)}
          {/* Install labour hours. The computed estimate is used unless a number is typed here — it
              drives the "Install, labour & freight" line, so it is set beside the install pickers. */}
          <div>
            <label>Install labour (hours)</label>
            <input
              type="number"
              min={0}
              step="0.5"
              value={labourHoursOverride}
              onChange={(e) => { setLabourHoursOverride(e.target.value); setHoursMode('manual'); }}
              placeholder="auto"
            />
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              {hoursMode === 'manual' ? (
                <>
                  Set manually.{' '}
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => { setHoursMode('auto'); setLabourHoursOverride(computedHours); }}
                    style={{ padding: 0, fontSize: 12, color: 'var(--accent)' }}
                  >
                    Reset to estimate
                  </button>
                </>
              ) : computedHours ? (
                'Estimated from size, cabinets, frame and hanging — edit to override.'
              ) : (
                'Leave blank to estimate from size, cabinets, frame and hanging.'
              )}
            </p>
          </div>
        </div>
        <h4 style={{ margin: '16px 0 4px' }} data-section="Extras">Extras</h4>
        <p className="muted" style={{ marginTop: 0 }}>
          Controller, media player and peripherals — add as many as needed; each is priced with the screen.
          The controller is picked automatically from the pixel count when you choose the screen; change or
          remove it here if you need something else.
        </p>
        {/* Over-capacity builds get no automatic pick — say why, and what is needed instead. */}
        {controllerNote && (
          <p
            className="muted"
            style={{ marginTop: 0, padding: '6px 10px', borderRadius: 6, border: '1px solid #f59e0b', background: 'rgba(245,158,11,0.10)', color: '#f59e0b' }}
          >
            ⚠ {controllerNote}
          </p>
        )}
        <div className="grid3">
          <div>
            <label>Type</label>
            <SearchSelect
              value={draftType}
              onChange={(v) => { setDraftType(v as LedComponentType); setDraftItem(''); }}
              options={LED_COMPONENT_TABLES.map((t) => ({ value: t.componentType, label: t.label }))}
            />
          </div>
          <div>
            <label>Item</label>
            <SearchSelect
              value={draftItem}
              onChange={setDraftItem}
              allowEmpty
              placeholder="Search items…"
              options={(componentRows[draftType] ?? []).map((o) => ({ value: o.id, label: o.model ?? o.name ?? '' }))}
            />
          </div>
          <div>
            <label>Qty</label>
            <input type="number" min={1} value={draftQty} onChange={(e) => setDraftQty(e.target.value)} />
          </div>
        </div>
        <div className="step-actions">
          <button className="ghost" onClick={addComponent} disabled={!draftItem}>+ Add component</button>
        </div>
        {components.length > 0 && (
          <div style={{ marginTop: 8 }}>
            {components.map((c, i) => {
              const def = LED_COMPONENT_TABLES.find((t) => t.componentType === c.componentType)!;
              const item = (componentRows[c.componentType] ?? []).find((o) => o.id === c.itemId);
              return (
                <div className="list-row" key={i}>
                  <span>
                    <span className="pill" style={{ marginRight: 6 }}>{def.label}</span>
                    {item?.model ?? item?.name ?? c.itemId} <span className="muted">× {c.qty}</span>
                  </span>
                  <button className="danger" onClick={() => removeComponent(i)}>Remove</button>
                </div>
              );
            })}
          </div>
        )}

        {/* One controller for every unit of this row. Only meaningful at qty > 1, which is why the
            hint spells out what it will charge. */}
        <div className="grid3">
          <div>
            <label title="Charge the controller once for this row instead of once per screen">
              Shared controller
            </label>
            <input
              type="checkbox"
              checked={sharedController}
              onChange={(e) => setSharedController(e.target.checked)}
              style={{ width: 'auto' }}
            />
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              {sharedController
                ? 'One controller drives all screens on this row — charged once.'
                : 'Each screen on this row gets its own controller.'}
            </p>
          </div>
        </div>
        <div className="grid3">{optionFields(EXTRAS_KEYS)}</div>
        <h4 style={{ margin: '14px 0 4px' }} data-section="Housing & descriptions">Housing &amp; descriptions</h4>
        <div className="grid3">
          <div>
            <label>Recess depth (mm)</label>
            <input type="number" min={0} value={recessDepthMm} onChange={(e) => setRecessDepthMm(e.target.value)} placeholder="optional" />
          </div>
          <div>
            <label title="What THIS screen mounts to — drives the fixing method">Wall substrate</label>
            <input value={wallSubstrate} onChange={(e) => setWallSubstrate(e.target.value)} placeholder="e.g. plasterboard, brick, concrete" />
          </div>
          <div>
            <label title="Where THIS screen's controller / media player lives">Controller / media-player location</label>
            <input value={controllerLocation} onChange={(e) => setControllerLocation(e.target.value)} placeholder="e.g. comms room, behind screen" />
          </div>
          <SpaceAirsideFields
            spaceAll={spaceAroundScreenMm} setSpaceAll={setSpaceAroundScreenMm}
            sides={spaceSides} setSides={setSpaceSides}
            airsideLandside={airsideLandside} setAirsideLandside={setAirsideLandside}
          />
          <div>
            <label title="Media players shared across screens — e.g. 1 player per 4 screens">Shared-device ratio (players)</label>
            <input type="number" min={0} value={sharedDevicePlayers} onChange={(e) => setSharedDevicePlayers(e.target.value)} placeholder="e.g. 1" />
          </div>
          <div>
            <label title="… the number of screens that share those players">… per (screens)</label>
            <input type="number" min={0} value={sharedDeviceScreens} onChange={(e) => setSharedDeviceScreens(e.target.value)} placeholder="e.g. 4" />
          </div>
          <div>
            <label>Frame / housing description</label>
            <input value={frameNote} onChange={(e) => setFrameNote(e.target.value)} placeholder="optional" />
          </div>
          <div>
            <label title="Extra text added to the end of this screen's service line on the proposal">Service description suffix</label>
            <input value={serviceDescriptionSuffix} onChange={(e) => setServiceDescriptionSuffix(e.target.value)} placeholder="optional" />
          </div>
        </div>

      </div>
      <div className="card">
        <div className="list-row" style={{ alignItems: 'center' }}>
          <h3 style={{ margin: 0 }} data-section="Choose the screen">Choose the screen</h3>
          {productId && accordionOpen && <button className="ghost" onClick={() => setAccordionOpen(false)}>Collapse</button>}
        </div>
        <p className="muted">Find the LED products that fit everything above, then pick one. Each shows its installed price per screen — with the freight, metalwork, installation and extras chosen above (before any quote discount).</p>
        {!accordionOpen && productId ? (
          <div className="list-row" style={{ alignItems: 'center' }}>
            <div>
              <span className="pill" style={{ marginRight: 6 }}>Selected</span>
              <b>{selectedModel || `Product ${productId}`}</b>{rotate ? ' (rot)' : ''}{' '}
              <span className="muted">
                · {w}×{h}mm
                {(ledOrientation || selectedRatioLabel) ? ` · ${[ledOrientation, selectedRatioLabel].filter(Boolean).join(' ')}` : ''}
              </span>
            </div>
            <button className="ghost" onClick={() => setAccordionOpen(true)}>Change screen</button>
          </div>
        ) : (<>
        <div className="step-actions">
          <button
            className={activeView === 'bestfit' ? 'primary' : ''}
            onClick={configure}
            disabled={busy}
          >
            {busy ? 'Configuring…' : '🔍 Find best-fit products'}
          </button>
          <button
            className={activeView === 'tiers' ? 'primary' : ''}
            onClick={loadTiers}
            disabled={busy}
            style={{ marginLeft: 8 }}
          >
            {busy ? 'Comparing…' : '⚖️ Good / Better / Best'}
          </button>
          <button
            className={activeView === 'manual' ? 'primary' : ''}
            onClick={configureManual}
            disabled={busy}
            style={{ marginLeft: 8 }}
            title="Every product that fits this opening, ranked on size alone — ignores the questionnaire"
          >
            {busy ? 'Listing…' : '📐 Manual choice'}
          </button>
        </div>

        {/* U2: user-facing "Allowed size tolerance" — a segmented filter over the returned bands. */}
        {toleranceBands.length > 0 && (options || tiers) && (
          <div style={{ marginTop: 14 }}>
            <label style={{ display: 'block', marginBottom: 4 }}>Allowed size tolerance <span className="muted" style={{ fontWeight: 400 }}>(LED build buffer)</span></label>
            <p className="muted" style={{ margin: '0 0 6px' }}>
              LED screens are built up from whole cabinets, so an exact match to the opening isn’t always
              possible. Show only builds whose size lands within this % of the required opening.
            </p>
            <div role="group" style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
              {toleranceBands.map((b) => (
                <button
                  key={b}
                  className={selectedBand === b ? 'primary' : 'ghost'}
                  onClick={() => setSelectedBand(b)}
                  type="button"
                >
                  ±{b}%
                </button>
              ))}
              <button
                className={selectedBand === null ? 'primary' : 'ghost'}
                onClick={() => setSelectedBand(null)}
                type="button"
              >
                All
              </button>
            </div>
          </div>
        )}

      {tiers && (() => {
        const shownTiers = withinBand(tiers, selectedBand);
        return (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>Good / Better / Best</h3>
          {tiers.length === 0 && <p className="muted">No options: {tierReasons.join(' ')}</p>}
          {tiers.length > 0 && shownTiers.length === 0 && (
            <p className="muted">No tiers within ±{selectedBand}% — widen the allowed size tolerance above.</p>
          )}
          {shownTiers.length > 0 && (
            <>
              {distinctProducts < 3 && (
                <p className="muted">
                  Only {distinctProducts} distinct product{distinctProducts === 1 ? '' : 's'} fit this opening —
                  some tiers reuse the same product.
                </p>
              )}
              <p className="muted">
                <strong>Installed price</strong> is per screen with the freight, metalwork, installation and
                extras chosen above, before any quote discount. Supply sell is the LED panels alone.
              </p>
              <div className="tier-grid">
                {shownTiers.map((t) => {
                  const emphasised = commercialHints?.emphasisTier === t.tier;
                  return (
                  <div
                    key={t.tier}
                    className="card"
                    style={{
                      margin: 0,
                      borderColor: t.tier === 'recommended' || emphasised ? 'var(--accent, #4f46e5)' : undefined,
                      borderWidth: t.tier === 'recommended' || emphasised ? 2 : undefined,
                    }}
                  >
                    <div style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: 0.5, fontWeight: 700, marginBottom: 4 }}>
                      {t.label}
                      {emphasised && (
                        <span
                          title={`Matches the client's ${commercialHints?.priceSensitivity} price sensitivity`}
                          style={{
                            marginLeft: 6, padding: '0 6px', borderRadius: 10, fontSize: 10, fontWeight: 700,
                            textTransform: 'none', letterSpacing: 0,
                            background: 'var(--accent-bg, rgba(79,70,229,0.12))', color: 'var(--accent, #4f46e5)',
                            cursor: 'help', whiteSpace: 'nowrap',
                          }}
                        >
                          Matches price sensitivity
                        </span>
                      )}
                    </div>
                    <p className="muted" style={{ marginTop: 0 }}>{t.rationale}</p>
                    {t.tier === 'recommended' && commercialHints?.typicalSelectionNote && (
                      <p className="muted" style={{ marginTop: 0, fontStyle: 'italic' }}>
                        Client typically selects: {commercialHints.typicalSelectionNote}
                      </p>
                    )}
                    <div style={{ fontWeight: 600 }}>
                      {t.model}{t.rotated ? ' (rot)' : ''}
                      {t.recommendedFamily && (
                        <span
                          title={t.recommendedReason || 'Recommended by LED Selection Tree'}
                          style={{
                            marginLeft: 6, padding: '1px 6px', borderRadius: 10, fontSize: 10, fontWeight: 700,
                            background: 'var(--accent-bg, rgba(79,70,229,0.15))', color: 'var(--accent, #4f46e5)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          ⭐ Recommended
                        </span>
                      )}
                      {t.isTransparent && (
                        <span
                          title="Transparent screen"
                          style={{
                            marginLeft: 4, padding: '1px 5px', borderRadius: 10, fontSize: 10, fontWeight: 600,
                            background: 'rgba(14, 165, 233, 0.15)', color: '#0284c7',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          ✨ Transparent
                        </span>
                      )}
                      {t.supportsCurved && (
                        <span
                          title="Supports curved / flexible deployment"
                          style={{
                            marginLeft: 4, padding: '1px 5px', borderRadius: 10, fontSize: 10, fontWeight: 600,
                            background: 'rgba(168, 85, 247, 0.15)', color: '#7e22ce',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          🔄 Curved
                        </span>
                      )}
                      {t.gobRecommended && (
                        <span
                          title="Fine pitch — GOB recommended"
                          style={{
                            marginLeft: 4, padding: '0 6px', borderRadius: 10, fontSize: 11, fontWeight: 700,
                            background: 'var(--accent-bg, rgba(79,70,229,0.12))', color: 'var(--accent, #4f46e5)',
                            cursor: 'help', whiteSpace: 'nowrap',
                          }}
                        >
                          GOB
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, margin: '8px 0' }}>
                      <button className="primary" onClick={() => selectProduct(t.productId, t.rotated, t)} disabled={busy} style={{ flex: 1 }}>
                        Select this option
                      </button>
                      <button className="ghost" onClick={() => setPreview(t)} type="button">
                        👁 Preview
                      </button>
                    </div>
                    <table style={{ width: '100%', fontSize: 13, margin: '8px 0' }}>
                      <tbody>
                        <tr><td className="muted">Manufacturer</td><td>{t.manufacturerName ?? '—'}</td></tr>
                        <tr><td className="muted">Pitch (mm)</td><td>{t.pixelPitchMm != null ? t.pixelPitchMm : '—'}</td></tr>
                        <tr><td className="muted">Lead time</td><td>{t.leadTimeDays != null ? `${t.leadTimeDays} d` : '—'}</td></tr>
                        <tr><td className="muted">Size (mm)</td><td>{t.widthMm}×{t.heightMm}</td></tr>
                        <tr><td className="muted">Resolution</td><td>{t.resolutionWpx}×{t.resolutionHpx}</td></tr>
                        <tr>
                          <td className="muted">Ratio</td>
                          <td>
                            {t.ratioLabel ?? '—'}
                            {!t.ratioPreferred && t.ratioGuidance && (
                              <span title={t.ratioGuidance} style={{ marginLeft: 4, cursor: 'help' }}>⚠️</span>
                            )}
                          </td>
                        </tr>
                        <tr><td className="muted">Fill %</td><td>{t.fillPercent}</td></tr>
                        <tr><td className="muted">Cabinets</td><td>{t.cabinetCount}</td></tr>
                        <tr><td className="muted">Cut?</td><td>{t.cutCabinetSuggested ? <span title="Cabinets must be cut to fit the opening — adds cost and lead time" style={{ cursor: 'help' }}>⚠️ yes</span> : '—'}</td></tr>
                        <tr>
                          <td className="muted">Sizing</td>
                          <td style={{ color: t.sizeMode === 'over' ? 'var(--danger, #dc2626)' : t.sizeMode === 'under' ? 'var(--warn, #b45309)' : 'var(--ok, #15803d)' }}>
                            {sizeLabel(t)}
                          </td>
                        </tr>
                        <tr><td className="muted">Tolerance</td><td>{toleranceLabel(t)}</td></tr>
                        <tr><td className="muted">Installed price</td><td>{installedPrice(t.productId, t.rotated)}</td></tr>
                        <tr><td className="muted">Supply sell</td><td>${dollars(t.supplySellAud)}</td></tr>
                        {getRole() === 'admin' && (
                          <>
                            <tr><td className="muted">Supply cost</td><td>{t.supplyCostAud ? `$${dollars(t.supplyCostAud)}` : '—'}</td></tr>
                            <tr><td className="muted">Margin</td><td>{t.margin ? `${(Number(t.margin) * 100).toFixed(1)}%` : '—'}</td></tr>
                          </>
                        )}
                      </tbody>
                    </table>
                  </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
        );
      })()}

      {options && (() => {
        // U9: band filter → search filter → sort → display slice.
        const CONFIG_CAP = 50;
        const banded = withinBand(options, selectedBand);
        const q = configSearch.trim().toLowerCase();
        const searched = q ? banded.filter((o) => configMatches(o, q)) : banded;
        const shownOptions = sortConfigs(searched, sortKey, sortDir, (o) => {
          const p = candidatePrices[candKey(o.productId, o.rotated)]?.unitSell;
          return p ? Number(p) : null;
        });
        const capped = shownOptions.slice(0, CONFIG_CAP);
        return (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>
            {manualMode ? 'Manual choice' : 'Ranked configurations'} ({shownOptions.length}{selectedBand !== null && banded.length !== options.length ? ` of ${options.length}` : ''})
          </h3>
          {/* Say plainly that this list ignored the questionnaire, so a product missing from the
              guided results but present here isn't mistaken for a contradiction. */}
          {manualMode && (
            <p className="muted" style={{ marginTop: 0 }}>
              Every product that fits {w} × {h} mm{rotate ? ' (rotation allowed)' : ' (no rotation)'}, ranked on size
              alone — the guided questionnaire, environment and viewing-distance filters are not applied.
            </p>
          )}
          {options.length === 0 && <p className="muted">No fit: {reasons.join(' ')}</p>}
          {options.length > 0 && banded.length === 0 && (
            <p className="muted">No configurations within ±{selectedBand}% — widen the allowed size tolerance above.</p>
          )}
          {banded.length > 0 && (
            <div style={{ margin: '8px 0' }}>
              <input
                type="text"
                value={configSearch}
                onChange={(e) => setConfigSearch(e.target.value)}
                placeholder="Search — model, maker, pitch (1.8), size, ratio…"
                style={{ width: '100%', maxWidth: 360 }}
                aria-label="Search configurations"
              />
            </div>
          )}
          {banded.length > 0 && searched.length === 0 && (
            <p className="muted">No configurations match “{configSearch}”.</p>
          )}
          {shownOptions.length > 0 && (
            <>
            <p className="muted" style={{ margin: '4px 0' }}>Showing {capped.length} of {shownOptions.length}</p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th
                      onClick={() => toggleSort('model')}
                      style={{ cursor: 'pointer', userSelect: 'none', minWidth: 230 }}
                      title="Click to sort"
                    >
                      Product{sortKey === 'model' ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                    </th>
                    <th style={{ whiteSpace: 'nowrap' }}>Action</th>
                    <th
                      className="cell-num"
                      onClick={() => toggleSort('installedPrice')}
                      style={{ whiteSpace: 'nowrap', cursor: 'pointer', userSelect: 'none' }}
                      title="Per screen, with the freight, metalwork, installation and extras chosen above — before any quote discount. Click to sort"
                    >
                      Installed price{sortKey === 'installedPrice' ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                    </th>
                    {CONFIG_COLUMNS.filter((c) => c.key !== 'model').map((c) => (
                      <th
                        key={c.key}
                        className={c.num ? 'cell-num' : undefined}
                        onClick={() => toggleSort(c.key)}
                        style={{ cursor: 'pointer', userSelect: 'none' }}
                        title="Click to sort"
                      >
                        {c.label}{sortKey === c.key ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {capped.map((o, i) => (
                    <tr key={`${o.productId}-${o.rotated}-${o.sizeMode}-${i}`}>
                      <td>
                        {/* Name on one line, truncated with an ellipsis; hover for the full name.
                            A FIXED width (not maxWidth) is what makes the ellipsis work and stops the
                            auto-layout table collapsing this column. Do NOT use overflow-wrap:anywhere
                            here — it lets the column shrink to one character and breaks names mid-word.
                            Capability badges wrap underneath. */}
                        <div style={{ width: 230 }}>
                          <div
                            title={`${o.model}${o.rotated ? ' (rotated)' : ''}`}
                            style={{
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              cursor: 'help',
                            }}
                          >
                            {o.model}{o.rotated ? ' (rot)' : ''}
                          </div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, marginTop: 3 }}>
                          {o.recommendedFamily && (
                            <span
                              title={o.recommendedReason || 'Recommended by LED Selection Tree'}
                              style={{
                                padding: '1px 6px', borderRadius: 10, fontSize: 10, fontWeight: 700,
                                background: 'var(--accent-bg, rgba(79,70,229,0.15))', color: 'var(--accent, #4f46e5)',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              ⭐ Recommended
                            </span>
                          )}
                          {o.isTransparent && (
                            <span
                              title="Transparent screen"
                              style={{
                                padding: '1px 5px', borderRadius: 10, fontSize: 10, fontWeight: 600,
                                background: 'rgba(14, 165, 233, 0.15)', color: '#0284c7',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              ✨ Transparent
                            </span>
                          )}
                          {o.supportsCurved && (
                            <span
                              title="Supports curved / flexible deployment"
                              style={{
                                padding: '1px 5px', borderRadius: 10, fontSize: 10, fontWeight: 600,
                                background: 'rgba(168, 85, 247, 0.15)', color: '#7e22ce',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              🔄 Curved
                            </span>
                          )}
                          {o.gobRecommended && (
                            <span
                              title="Fine pitch — GOB recommended"
                              style={{
                                padding: '0 6px', borderRadius: 10, fontSize: 11, fontWeight: 700,
                                background: 'var(--accent-bg, rgba(79,70,229,0.12))', color: 'var(--accent, #4f46e5)',
                                cursor: 'help', whiteSpace: 'nowrap',
                              }}
                            >
                              GOB
                            </span>
                          )}
                          </div>
                        </div>
                      </td>
                      <td className="actions" style={{ whiteSpace: 'nowrap', textAlign: 'left', paddingLeft: 4 }}>
                        <button className="primary" onClick={() => selectProduct(o.productId, o.rotated, o)} disabled={busy} style={{ marginRight: 4 }}>
                          Select
                        </button>
                        <button className="ghost" onClick={() => setPreview(o)} type="button">
                          👁 Preview
                        </button>
                      </td>
                      <td className="cell-num" style={{ whiteSpace: 'nowrap' }}>{installedPrice(o.productId, o.rotated)}</td>
                      <td>{o.manufacturerName ?? '—'}</td>
                      <td className="cell-num">{o.modelPriority}</td>
                      <td className="cell-num">{o.pixelPitchMm != null ? o.pixelPitchMm : '—'}</td>
                      <td className="cell-num">{o.leadTimeDays ?? '—'}</td>
                      <td>{o.widthMm}×{o.heightMm}</td>
                      <td>
                        <span
                          title={`Δ ${o.deltaWidthMm >= 0 ? '+' : ''}${o.deltaWidthMm}mm × ${o.deltaHeightMm >= 0 ? '+' : ''}${o.deltaHeightMm}mm vs opening · within ±${o.toleranceBand}% band`}
                          style={{
                            color:
                              o.sizeMode === 'over' ? 'var(--danger, #dc2626)'
                                : o.sizeMode === 'under' ? 'var(--warn, #b45309)'
                                  : 'var(--ok, #15803d)',
                          }}
                        >
                          {sizeLabel(o)}
                        </span>
                      </td>
                      <td>{toleranceLabel(o)}</td>
                      <td>{o.resolutionWpx}×{o.resolutionHpx}</td>
                      <td>
                        {o.ratioLabel ?? '—'}
                        {!o.ratioPreferred && o.ratioGuidance && (
                          <span title={o.ratioGuidance} style={{ marginLeft: 4, cursor: 'help' }}>⚠️</span>
                        )}
                      </td>
                      <td className="cell-num">{o.fillPercent}</td>
                      <td className="cell-num">{o.cabinetCount}</td>
                      <td>{o.cutCabinetSuggested ? <span title="Cabinets must be cut to fit the opening — adds cost and lead time" style={{ cursor: 'help' }}>⚠️</span> : '—'}</td>
                      <td className="cell-num">{o.confidence}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
        );
      })()}
        </>)}
        {err && <div className="error" style={{ marginTop: 8 }}>{err}</div>}
        {!canAddSpecific && (
          <p className="muted" style={{ marginTop: 12 }}>
            ⚠️ Required before pricing: {missing.join(', ')}.
          </p>
        )}
        <p className="muted" style={{ marginTop: 12 }}>
          {isEditing
            ? 'Saves all changes (screen, freight, metalwork, installation and extras) to this screen and re-prices it.'
            : 'Adds the chosen screen with everything above — all in one. You can still change options later in the per-screen editor.'}
        </p>
        <div className="step-actions">
          <button className="primary" onClick={() => addScreen()} disabled={busy || !canAddSpecific}>
            {busy ? (isEditing ? 'Saving…' : 'Pricing…') : isEditing ? 'Save changes' : 'Add LED screen to quote'}
          </button>
          {/* Save a half-built screen. Only offered while ADDING — an existing screen already has
              "Save changes", which writes to the quote itself. */}
          {!isEditing && (
            <button onClick={saveDraft} disabled={busy} title="Keep this part-built screen in this browser and come back to it">
              Save draft
            </button>
          )}
          {isEditing && (
            <button className="ghost" onClick={() => onCancelEdit?.()} disabled={busy} style={{ marginLeft: 8 }}>
              Cancel edit
            </button>
          )}
          {!isEditing && draftSavedAt && (
            <span className="muted" style={{ alignSelf: 'center' }}>
              ✓ Draft saved {draftTime(draftSavedAt)} — on this browser only, not yet on the quote.
            </span>
          )}
          {!isEditing && draftErr && (
            <span className="muted" style={{ color: 'var(--danger, #dc2626)', alignSelf: 'center' }}>{draftErr}</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ── LCD-1 questionnaire model ──────────────────────────────────────────────
// The LCD-1 sheet is a structured line-item form grouped into sections. Each section maps display_catalog
// rows (filtered by category keyword) to one of the lcdItemSchema itemTypes; the Configuration / Seen
// Labour / Location sections also allow fixed/manual rows (e.g. Parking 50, Travel 75). The server
// resolves catalog prices authoritatively and applies the fixed LCD margin + out-of-hours uplift.
type LcdItemType = 'display' | 'mediaplayer' | 'bracket' | 'install' | 'labour' | 'location_fee' | 'warranty';
interface LcdSectionDef {
  key: string;
  title: string;
  itemType: LcdItemType;
  // Substrings (lower-case) of display_catalog.category that belong in this section's picker.
  catMatch: string[];
  allowManual?: boolean;
}
/** The big-four display brands of the "Brand preference" picker ("Other" = anything else). */
const BIG_FOUR_BRANDS = ['samsung', 'philips', 'hisense', 'lg'];
/**
 * A display row's brand: the catalogue brand when filled, else the first word of the model
 * ("Philips 55BDL3650Q" → Philips). display_catalog.brand is empty in the live data, so without this
 * the brand-preference filter let every display through. Mirrors lcdBrandOf in @quotezen/calc.
 */
const displayBrandOf = (r: Opt): string | null => {
  if (r.brand && r.brand.trim()) return r.brand.trim();
  const first = (r.model ?? '').trim().split(/\s+/)[0] ?? '';
  return first && !/\d/.test(first) ? first : null;
};
/**
 * A display's size in inches: the catalogue column, else read from the model ("Videri Canvas 33\"").
 * Mirrors lcdSizeOf in @quotezen/calc (used by the API's Good/Better/Best ranking).
 */
const displaySizeIn = (r: Opt): number | null => {
  const n = Number(r.sizeInch);
  if (Number.isFinite(n) && n > 0) return n;
  const m = /(\d{1,3}(?:\.\d)?)\s*(?:"|''|\s*inch\b)/i.exec(r.model ?? '');
  return m ? Number(m[1]) : null;
};
const LCD_SECTIONS: LcdSectionDef[] = [
  { key: 'display', title: 'Display', itemType: 'display', catMatch: ['indoor', 'outdoor', 'screen', 'video wall', 'touch', 'stretch', 'smartv', 'videri', 'redback', 'high bright', 'all in one'] }, // #53 — no projectors
  { key: 'mediaplayer', title: 'Mediaplayer & Peripherals', itemType: 'mediaplayer', catMatch: ['mediaplayer', 'peripheral', 'networking', 'chromecast', 'nexmosphere'] },
  { key: 'bracket', title: 'Bracket & Shroud', itemType: 'bracket', catMatch: ['bracket', 'shroud', 'culpan', 'wall kit'] },
  { key: 'install', title: 'Configuration / Installation', itemType: 'install', catMatch: ['service'], allowManual: true },
  { key: 'labour', title: 'Seen Labour', itemType: 'labour', catMatch: ['service', 'consumable', 'spare'], allowManual: true },
  { key: 'location_fee', title: 'Location Fees', itemType: 'location_fee', catMatch: ['freight', 'rental'], allowManual: true },
];
// Common fixed rows from the sheet, offered as quick-add manual templates.
const LCD_MANUAL_TEMPLATES: Record<string, Array<{ description: string; unitCost: number }>> = {
  install: [
    { description: 'Parking', unitCost: 50 },
    { description: 'Travel', unitCost: 75 },
    { description: 'Induction', unitCost: 0 },
    { description: 'Installation, Per hour', unitCost: 95 },
  ],
  labour: [
    { description: 'Consumables', unitCost: 30 },
    { description: 'Rubbish Allowance', unitCost: 25 },
  ],
  location_fee: [
    { description: 'Other Freight, Packaging and Handling', unitCost: 25 },
  ],
};

interface LcdLine { sectionKey: string; itemType: LcdItemType; displayId?: string; description: string; qty: number; unitCost?: number; margin?: number; manual: boolean }

// AA3b — LCD Good/Better/Best tier option (display pick at a price point; cost/margin admin-only).
interface LcdTierOption {
  tier: 'value' | 'recommended' | 'premium';
  label: string;
  rationale: string;
  displayId: string;
  model: string;
  brand: string | null;
  sizeIn: number | null;
  sellAud: string;
  costAud: string | null;
  margin: string | null;
}

function LcdAddForm({ quote, onChange, editScreen, onCancelEdit, onDirtyChange }: { quote: Quote; onChange: () => Promise<void>; editScreen?: LcdScreen; onCancelEdit?: () => void; onDirtyChange?: (dirty: boolean) => void }) {
  const isEditing = !!editScreen;
  const [catalog, setCatalog] = useState<Opt[]>([]);
  const [serviceHoursId, setServiceHoursId] = useState(editScreen?.serviceHoursId != null ? String(editScreen.serviceHoursId) : '');
  const [warrantyId, setWarrantyId] = useState(editScreen?.warrantyId != null ? String(editScreen.warrantyId) : '');
  const [installMethodId, setInstallMethodId] = useState(editScreen?.installMethodId != null ? String(editScreen.installMethodId) : '');
  const [serviceHours, setServiceHours] = useState<Opt[]>([]);
  const [warranties, setWarranties] = useState<Opt[]>([]);
  const [installMethods, setInstallMethods] = useState<Opt[]>([]);
  const [orientation, setOrientation] = useState(editScreen?.orientation ?? '');
  // AA1 — recess/cavity depth (mm); descriptive site-prep detail.
  const [recessDepthMm, setRecessDepthMm] = useState(editScreen?.recessDepthMm != null ? String(editScreen.recessDepthMm) : '');
  const [sunExposure, setSunExposure] = useState(editScreen?.sunExposure ?? '');
  const [wallSubstrate, setWallSubstrate] = useState(editScreen?.wallSubstrate ?? '');
  const [controllerLocation, setControllerLocation] = useState(editScreen?.controllerLocation ?? '');
  const [spaceAroundScreenMm, setSpaceAroundScreenMm] = useState(editScreen?.spaceAroundScreenMm != null ? String(editScreen.spaceAroundScreenMm) : '');
  const [spaceSides, setSpaceSides] = useState<SpaceSides>(() => initSpaceSides(editScreen)); // #37
  const [airsideLandside, setAirsideLandside] = useState(editScreen?.airsideLandside ?? ''); // #6
  const [sharedDevicePlayers, setSharedDevicePlayers] = useState(editScreen?.sharedDevicePlayers != null ? String(editScreen.sharedDevicePlayers) : '');
  const [sharedDeviceScreens, setSharedDeviceScreens] = useState(editScreen?.sharedDeviceScreens != null ? String(editScreen.sharedDeviceScreens) : '');
  // AA3a — site/requirement fields feeding the LCD selection rules.
  const [requiresAndroid, setRequiresAndroid] = useState(editScreen?.requiresAndroid ?? false);
  const [maxDepthMm, setMaxDepthMm] = useState(editScreen?.maxDepthMm != null ? String(editScreen.maxDepthMm) : '');
  const [needsPc, setNeedsPc] = useState(editScreen?.needsPc ?? false);
  const [needsHardDrive, setNeedsHardDrive] = useState(editScreen?.needsHardDrive ?? false);
  // Intake form v2 — LCD screen-level requirement/preference fields.
  const [brightnessNits, setBrightnessNits] = useState(editScreen?.brightnessNits != null ? String(editScreen.brightnessNits) : '');
  const [dutyCycle, setDutyCycle] = useState(editScreen?.dutyCycle ?? '');
  const [preferredBrand, setPreferredBrand] = useState(editScreen?.preferredBrand ?? '');
  const optionLists = useOptionLists(); // #71
  const [screenName, setScreenName] = useState(editScreen?.screenName ?? '');
  // Pre-fill line items from the screen's stored items (V4 edit). Manual = no displayId.
  const [lines, setLines] = useState<LcdLine[]>(
    // X2: exclude SERVER-GENERATED auto lines from the editable sections — the warranty line, the auto
    // install-method labour line ("Installation — …") and the Out-of-Hours uplift line. They are
    // regenerated server-side from warrantyId/installMethodId/serviceHoursId on save (the server also
    // strips them defensively), so surfacing them as manual rows here would confuse + double-count on edit.
    () => (editScreen?.items ?? []).filter((it) => {
      if (it.itemType === 'warranty') return false;
      const d = it.description ?? '';
      if (it.itemType === 'install' && (d.startsWith('Installation — ') || /^Out of Hours uplift/i.test(d))) return false;
      return true;
    }).map((it) => {
      const manual = it.displayId == null;
      const sectionKey = LCD_SECTIONS.find((d) => d.itemType === it.itemType)?.key ?? it.itemType;
      const unitCost = manual ? Number(it.unitCost ?? 0) : undefined;
      const unitSell = manual && it.unitSell != null ? Number(it.unitSell) : undefined;
      const margin = manual && unitSell != null && unitSell > 0 && unitCost != null ? Math.round(((unitSell - unitCost) / unitSell) * 100) : undefined;
      return {
        sectionKey,
        itemType: it.itemType,
        displayId: it.displayId != null ? String(it.displayId) : undefined,
        description: it.description ?? '',
        qty: Number(it.qty) || 1,
        unitCost,
        margin,
        manual,
      };
    }),
  );
  // Per-section draft (catalog pick + qty) and per-section manual draft.
  const [pick, setPick] = useState<Record<string, string>>({});
  const [pickQty, setPickQty] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // AA3b — LCD Good/Better/Best: 2–3 display picks at different price points.
  const [lcdTiers, setLcdTiers] = useState<LcdTierOption[] | null>(null);
  const [lcdTierReasons, setLcdTierReasons] = useState<string[]>([]);
  // AA6a — commercial recommendation hints for the LCD tier cards.
  const [lcdCommercialHints, setLcdCommercialHints] = useState<CommercialHints | null>(null);
  const [targetSizeIn, setTargetSizeIn] = useState('');
  const [lcdDisplayType, setLcdDisplayType] = useState('standard');

  // Default line for a NEW screen: the standard SeenCMP media player (see defaultLcdMediaplayer).
  const lcdDefaultLines = (rows: readonly Opt[]): LcdLine[] => {
    if (clientSuppliesMediaplayer(quote)) return [];
    const mp = defaultLcdMediaplayer(rows);
    const def = LCD_SECTIONS.find((d) => d.itemType === 'mediaplayer');
    return mp && def
      ? [{ sectionKey: def.key, itemType: 'mediaplayer', displayId: String(mp.id), description: mp.model ?? '', qty: 1, manual: false }]
      : [];
  };

  useEffect(() => {
    api<{ rows: Opt[] }>('/admin/display-catalog?take=500&activeOnly=true').then((r) => {
      setCatalog(r.rows);
      // A NEW screen starts with the default media player (never over one the user already added).
      if (editScreen) return;
      const defaults = lcdDefaultLines(r.rows);
      if (defaults.length > 0) {
        setLines((ls) => (ls.some((l) => l.itemType === 'mediaplayer') ? ls : [...ls, ...defaults]));
      }
    });
    api<{ rows: Opt[] }>('/admin/service-hours?take=200&activeOnly=true').then((r) => setServiceHours(r.rows));
    api<{ rows: Opt[] }>('/admin/warranties?take=200&activeOnly=true').then((r) => {
      setWarranties(r.rows);
      // Same default as the LED form: a NEW screen gets the 3-year warranty; editing keeps its own.
      if (editScreen) return;
      const std = defaultWarranty(r.rows);
      if (std) setWarrantyId((prev) => prev || String(std.id));
    });
    api<{ rows: Opt[] }>('/admin/install-methods?take=200&activeOnly=true').then((r) => setInstallMethods(r.rows));
  }, []);

  const catFor = (def: LcdSectionDef): Opt[] =>
    catalog.filter((r) => {
      const c = (r.category ?? '').toLowerCase();
      if (!def.catMatch.some((m) => c.includes(m))) return false;
      // Intake form v2 — filter display rows by preferredBrand when set (only applies to the display section).
      if (preferredBrand && def.itemType === 'display') {
        const brand = (displayBrandOf(r) ?? '').toLowerCase();
        const pref = preferredBrand.toLowerCase();
        if (pref === 'other' ? BIG_FOUR_BRANDS.includes(brand) : brand !== pref) return false;
      }
      return true;
    });

  const ohName = serviceHours.find((x) => x.id === serviceHoursId)?.name;
  const outOfHours = !!ohName && ohName !== 'Business Hours';

  const addCatalog = (def: LcdSectionDef) => {
    const id = pick[def.key];
    if (!id) return;
    const row = catalog.find((x) => x.id === id);
    setLines((ls) => [
      ...ls,
      { sectionKey: def.key, itemType: def.itemType, displayId: id, description: row?.model ?? '', qty: Number(pickQty[def.key] ?? '1') || 1, manual: false },
    ]);
    setPick((p) => ({ ...p, [def.key]: '' }));
    setPickQty((q) => ({ ...q, [def.key]: '1' }));
  };
  // AA3b — fetch 2–3 display tiers (Value/Recommended/Premium) at different price points.
  const loadLcdTiers = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = {};
      if (targetSizeIn.trim() !== '') body.targetSizeIn = Number(targetSizeIn);
      // Like-for-like: the screen's display type, sun exposure and brand preference narrow the options.
      body.displayType = lcdDisplayType;
      if (sunExposure) body.sunExposure = sunExposure;
      if (preferredBrand) body.preferredBrand = preferredBrand;
      const res = await api<{ options: LcdTierOption[]; reasons: string[]; distinctProducts: number; commercialHints?: CommercialHints }>(
        `/quotes/${quote.id}/lcd-options`,
        { method: 'POST', body: JSON.stringify(body) },
      );
      setLcdTiers(res.options);
      setLcdTierReasons(res.reasons);
      setLcdCommercialHints(res.commercialHints ?? null);
    } finally {
      setBusy(false);
    }
  };
  // "Use this option" — set the chosen tier's display as the Display line, then close the compare view.
  const useLcdOption = (t: LcdTierOption) => {
    const displayDef = LCD_SECTIONS.find((d) => d.itemType === 'display')!;
    setLines((ls) => [
      // Replace any existing catalog display line so the chosen tier is the display for this screen.
      ...ls.filter((l) => !(l.itemType === 'display' && !l.manual)),
      { sectionKey: displayDef.key, itemType: 'display', displayId: t.displayId, description: t.model, qty: 1, manual: false },
    ]);
    setLcdTiers(null);
    setLcdTierReasons([]);
  };

  const addManual = (def: LcdSectionDef, tpl?: { description: string; unitCost: number }) => {
    setLines((ls) => [
      ...ls,
      { sectionKey: def.key, itemType: def.itemType, description: tpl?.description ?? '', qty: 1, unitCost: tpl?.unitCost ?? 0, manual: true },
    ]);
  };
  const updateLine = (idx: number, patch: Partial<LcdLine>) =>
    setLines((ls) => ls.map((l, i) => (i === idx ? { ...l, ...patch } : l)));
  const removeLine = (idx: number) => setLines((ls) => ls.filter((_, i) => i !== idx));

  // Live preview (server is authoritative). FAITHFUL TO THE (LCD 1) TAB:
  //  • each LINE shows the LIST Sell — catalog `sell` for a catalog row, Cost × service markup for a
  //    manual row — NOT a margin gross-up; Price = Sell × Qty; Margin = (Sell − Cost)/Sell;
  //  • the HEADLINE total is the total COST grossed at the fixed LCD margin, rounded to $10 (tab G54):
  //    ROUND(Σ(cost×qty) / (1 − margin), −1). The line prices are reference and do NOT sum to it.
  const isAdmin = getRole() === 'admin';
  const MARGIN = 0.3; // lcd_margin (Reference Data F12) — display-only preview (server is authoritative)
  const SERVICE_MARKUP = 1.65; // Reference Data F16 — manual-row list sell = Cost × markup
  const costOf = (l: LcdLine): number => {
    if (l.manual) return Number(l.unitCost ?? 0);
    const row = catalog.find((x) => x.id === l.displayId);
    return Number(row?.totalCost ?? row?.usd ?? 0);
  };
  const sellOf = (l: LcdLine): number => {
    if (l.manual) {
      const cost = costOf(l);
      if (l.margin !== undefined && l.margin < 100) {
        return Math.round((cost / (1 - l.margin / 100)) * 100) / 100;
      }
      return Math.round(cost * SERVICE_MARKUP * 100) / 100;
    }
    const row = catalog.find((x) => x.id === l.displayId);
    // Catalog list sell; fall back to the margin gross-up only when the catalog row has no list sell.
    return row?.sell != null ? Number(row.sell) : Math.round(costOf(l) / (1 - MARGIN));
  };
  const marginOf = (l: LcdLine): number => {
    if (l.manual && l.margin !== undefined) return l.margin / 100;
    const s = sellOf(l);
    return s > 0 ? (s - costOf(l)) / s : 0;
  };
  // priceTotal = ROUND(Σ cost×qty / (1 − margin), nearest $10) — mirrors the server (tab G54).
  const totalCost = lines.reduce((a, l) => a + costOf(l) * l.qty, 0);
  const grand = totalCost > 0 ? Math.round(totalCost / (1 - MARGIN) / 10) * 10 : 0;
  // Analysis block (tab rows 47–54): per-section fixed-margin values, mirroring the server
  // (priceScreenMediaplayer / priceBracketShroud / priceServices). grossFixed(cost) = ROUND(cost/(1−0.30),$10).
  // Preview-only over the editable lines (server-generated install/OOH/location/warranty lines are added
  // server-side and are authoritative). Same formula the server uses.
  const grossFixed = (cost: number): number => (cost > 0 ? Math.round(cost / (1 - MARGIN) / 10) * 10 : 0);
  const costWhere = (pred: (l: LcdLine) => boolean): number =>
    lines.filter(pred).reduce((a, l) => a + costOf(l) * l.qty, 0);
  const hardwareSell = grossFixed(costWhere((l) => l.itemType === 'display' || l.itemType === 'mediaplayer'));
  const bracketSell = grossFixed(costWhere((l) => l.itemType === 'bracket'));
  const servicesSell = grossFixed(
    costWhere((l) => l.itemType === 'install' || l.itemType === 'labour' || l.itemType === 'location_fee' || l.itemType === 'warranty'),
  );
  // AA3a — brand of the chosen display line, shown read-only in the site-requirements block.
  const chosenDisplayId = lines.find((l) => l.itemType === 'display' && l.displayId)?.displayId;
  const chosenDisplayRow = chosenDisplayId ? catalog.find((x) => x.id === chosenDisplayId) : undefined;
  const chosenDisplayBrand = chosenDisplayRow ? displayBrandOf(chosenDisplayRow) : null;
  // Feedback #41 / #58 — unsaved work on this form (mirrors LedAddForm): a display chosen but not
  // added, or any field changed since the user started editing.
  const unsaved = useUnsavedGuard();
  const formDirty = useFormDirty({
    lines, screenName, orientation, recessDepthMm, sunExposure, wallSubstrate, controllerLocation,
    spaceAroundScreenMm, spaceSides, airsideLandside, sharedDevicePlayers, sharedDeviceScreens, requiresAndroid, maxDepthMm, needsPc,
    needsHardDrive, brightnessNits, dutyCycle, preferredBrand, serviceHoursId, warrantyId, installMethodId,
  });
  const isDirty = (!editScreen && !!chosenDisplayId) || formDirty.dirty;
  useEffect(() => {
    onDirtyChange?.(isDirty);
    unsaved.setDirty(isDirty);
  }, [isDirty, onDirtyChange, unsaved.setDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    onDirtyChange?.(false);
    unsaved.setDirty(false);
    unsaved.registerSave(null);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [saveErr, setSaveErr] = useState<string | null>(null);
  useEffect(() => {
    unsaved.registerSave(async () => {
      if (lines.length === 0) {
        setSaveErr('Add at least one item (a display) before saving this screen.');
        return false;
      }
      return save();
    });
  });

  const save = async (): Promise<boolean> => {
    setBusy(true);
    setSaveErr(null);
    try {
      const items = lines.map((l) => ({
        itemType: l.itemType,
        displayId: l.manual ? undefined : l.displayId ? Number(l.displayId) : undefined,
        description: l.description || undefined,
        qty: l.qty,
        unitCost: l.manual ? (l.unitCost ?? 0) : undefined,
        unitSell: l.manual ? sellOf(l) : undefined,
      }));
      const firstDisplay = lines.find((l) => l.itemType === 'display' && l.displayId)?.displayId;
      const body = {
        screenName: screenName || undefined,
        orientation: orientation || undefined,
        ...(recessDepthMm.trim() !== '' ? { recessDepthMm: Number(recessDepthMm) } : {}),
        ...(sunExposure ? { sunExposure } : {}),
        ...(wallSubstrate.trim() ? { wallSubstrate: wallSubstrate.trim() } : {}),
        ...(controllerLocation.trim() ? { controllerLocation: controllerLocation.trim() } : {}),
        ...siteBody(spaceAroundScreenMm, spaceSides, airsideLandside), // #6, #37
        ...(sharedDevicePlayers.trim() !== '' ? { sharedDevicePlayers: Number(sharedDevicePlayers) } : {}),
        ...(sharedDeviceScreens.trim() !== '' ? { sharedDeviceScreens: Number(sharedDeviceScreens) } : {}),
        // AA3a — site/requirement fields (rules; checkboxes always sent, depth only when set).
        requiresAndroid,
        needsPc,
        needsHardDrive,
        ...(maxDepthMm.trim() !== '' ? { maxDepthMm: Number(maxDepthMm) } : {}),
        // Intake form v2 — LCD screen requirement/preference fields.
        ...(brightnessNits.trim() !== '' ? { brightnessNits: Number(brightnessNits) } : {}),
        ...(dutyCycle ? { dutyCycle } : {}),
        ...(preferredBrand ? { preferredBrand } : {}),
        displayId: firstDisplay ? Number(firstDisplay) : undefined,
        serviceHoursId: serviceHoursId ? Number(serviceHoursId) : undefined,
        warrantyId: warrantyId ? Number(warrantyId) : undefined,
        installMethodId: installMethodId ? Number(installMethodId) : undefined,
        items,
      };
      if (isEditing && editScreen) {
        // V4 full re-edit — PUT replaces fields + items and re-prices.
        await api(`/quotes/${quote.id}/lcd-screens/${editScreen.id}`, { method: 'PUT', body: JSON.stringify(body) });
        formDirty.reset();
        await onChange();
        onCancelEdit?.();
        return true;
      }
      await api(`/quotes/${quote.id}/lcd-screens`, { method: 'POST', body: JSON.stringify(body) });
      setLines(lcdDefaultLines(catalog)); // next screen starts with the default media player again
      setScreenName('');
      setRecessDepthMm('');
      setRequiresAndroid(false);
      // #37 / #6 — space and airside are per screen: the next screen starts blank.
      setSpaceAroundScreenMm(''); setSpaceSides(initSpaceSides(null)); setAirsideLandside('');
      setMaxDepthMm('');
      setNeedsPc(false);
      setNeedsHardDrive(false);
      setBrightnessNits('');
      setDutyCycle('');
      setPreferredBrand('');
      formDirty.reset();
      await onChange();
      return true;
    } catch (e) {
      // Before this, a failed save threw out of the click handler and nothing was shown.
      setSaveErr(e instanceof Error ? e.message : 'Save failed');
      return false;
    } finally {
      setBusy(false);
    }
  };

  // One LCD section card (Display, Mediaplayer & Peripherals, Bracket & Shroud, …).
  const renderLcdSection = (def: LcdSectionDef) => {
        const opts = catFor(def);
        const secLines = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.sectionKey === def.key);
        const subtotal = secLines.reduce((a, { l }) => a + sellOf(l) * l.qty, 0);
        return (
          <div className="card" key={def.key}>
            <h3 style={{ marginTop: 0, display: 'flex', justifyContent: 'space-between' }} data-section={def.title}>
              <span>{def.title}</span>
              <span className="muted">{quote.currency?.code} {dollars(subtotal)}</span>
            </h3>
            <div className="grid3">
              <div style={{ gridColumn: 'span 2' }}>
                <label>Catalog item</label>
                <SearchSelect value={pick[def.key] ?? ''} onChange={(v) => setPick((p) => ({ ...p, [def.key]: v }))} allowEmpty
                  placeholder={`Search ${def.title.toLowerCase()}…`}
                  options={opts.map((d) => ({ value: d.id, label: `${d.model}${d.sell ? ` ($${dollars(d.sell)})` : ''}` }))} />
              </div>
              <div>
                <label>Qty</label>
                <input type="number" min="1" value={pickQty[def.key] ?? '1'} onChange={(e) => setPickQty((q) => ({ ...q, [def.key]: e.target.value }))} />
              </div>
            </div>
            <div className="step-actions" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button onClick={() => addCatalog(def)} disabled={!pick[def.key]}>+ Add item</button>
              {def.allowManual && <button onClick={() => addManual(def)}>+ Manual row</button>}
              {(LCD_MANUAL_TEMPLATES[def.key] ?? []).map((tpl) => (
                <button key={tpl.description} onClick={() => addManual(def, tpl)} title={`$${dollars(tpl.unitCost)} cost`}>+ {tpl.description}</button>
              ))}
            </div>
            {secLines.length > 0 && (
              <div className="list-row muted" style={{ gap: 8, alignItems: 'center', fontSize: 12, fontWeight: 600 }}>
                <span style={{ flex: 1 }}>Description</span>
                {isAdmin && <span style={{ width: 90, textAlign: 'right' }}>Cost</span>}
                <span style={{ width: 90, textAlign: 'right' }}>Sell</span>
                <span style={{ width: 64, textAlign: 'right' }}>Qty</span>
                <span style={{ width: 100, textAlign: 'right' }}>Price</span>
                {isAdmin && <span style={{ width: 64, textAlign: 'right' }}>Margin %</span>}
                <span style={{ width: 24 }} />
              </div>
            )}
            {secLines.map(({ l, i }) => (
              <div className="list-row" key={i} style={{ gap: 8, alignItems: 'center' }}>
                {l.manual ? (
                  <input style={{ flex: 1 }} value={l.description} placeholder="Description" onChange={(e) => updateLine(i, { description: e.target.value })} />
                ) : (
                  <span style={{ flex: 1 }}>{l.description}</span>
                )}
                {isAdmin && (
                  l.manual ? (
                    <input style={{ width: 90, textAlign: 'right' }} type="number" value={l.unitCost ?? 0} title="Unit cost" onChange={(e) => updateLine(i, { unitCost: Number(e.target.value) })} />
                  ) : (
                    <span style={{ width: 90, textAlign: 'right' }}>{dollars(costOf(l))}</span>
                  )
                )}
                <span style={{ width: 90, textAlign: 'right' }}>{dollars(sellOf(l))}</span>
                <input style={{ width: 64 }} type="number" min="1" value={l.qty} onChange={(e) => updateLine(i, { qty: Number(e.target.value) || 1 })} />
                <span style={{ width: 100, textAlign: 'right' }}>{quote.currency?.code} {dollars(sellOf(l) * l.qty)}</span>
                {isAdmin && (
                  l.manual ? (
                    <input
                      style={{ width: 64, textAlign: 'right' }}
                      type="number"
                      min={0}
                      max={99}
                      step="1"
                      value={l.margin !== undefined ? l.margin : Math.round(marginOf(l) * 100)}
                      title="Margin %"
                      onChange={(e) => updateLine(i, { margin: Number(e.target.value) })}
                    />
                  ) : (
                    <span style={{ width: 64, textAlign: 'right' }}>{(marginOf(l) * 100).toFixed(0)}%</span>
                  )
                )}
                <button onClick={() => removeLine(i)} aria-label="Remove">✕</button>
              </div>
            ))}
          </div>
        );
      };

  return (
    <div onPointerDownCapture={formDirty.markInteraction} onKeyDownCapture={formDirty.markInteraction}>
      {isEditing && (
        <div className="card" style={{ borderColor: 'var(--accent, #4f46e5)', background: 'var(--accent-bg, rgba(79,70,229,0.06))' }}>
          <div className="list-row" style={{ alignItems: 'center' }}>
            <span><b>Editing:</b> {editScreen?.screenName || 'LCD screen'} <span className="muted">— change any field below and Save changes.</span></span>
            <button className="ghost" onClick={() => onCancelEdit?.()} disabled={busy}>Cancel edit</button>
          </div>
        </div>
      )}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>{isEditing ? 'Edit LCD screen (LCD-1)' : 'New LCD screen (LCD-1)'}</h3>
        <div className="grid3">
          <div><label>Screen name</label><input value={screenName} onChange={(e) => setScreenName(e.target.value)} placeholder="e.g. Foyer menu board" /></div>
          <div>
            <label>Orientation</label>
            <SearchSelect value={orientation} onChange={setOrientation} allowEmpty placeholder="—"
              options={[{ value: 'L', label: 'Landscape' }, { value: 'P', label: 'Portrait' }]} />
          </div>
          <div>
            <label>Service hours</label>
            <SearchSelect value={serviceHoursId} onChange={setServiceHoursId} allowEmpty placeholder="—"
              options={serviceHours.map((o) => ({ value: o.id, label: o.name ?? o.id }))} />
          </div>
          <div>
            <label>Warranty</label>
            <SearchSelect value={warrantyId} onChange={setWarrantyId} allowEmpty placeholder="—"
              options={warranties.map((o) => ({ value: o.id, label: o.name ?? o.id }))} />
          </div>
          <div>
            <label>Install method</label>
            <SearchSelect value={installMethodId} onChange={setInstallMethodId} allowEmpty placeholder="—"
              options={installMethods.map((o) => ({ value: o.id, label: o.name ?? o.id }))} />
          </div>
          <div>
            <label>Recess depth (mm)</label>
            <input type="number" min={0} value={recessDepthMm} onChange={(e) => setRecessDepthMm(e.target.value)} placeholder="optional" />
          </div>
          <div>
            <label title="Sun falling on THIS screen — a shaded wall and a west-facing window in the same job differ">Sun exposure</label>
            <SearchSelect value={sunExposure} onChange={setSunExposure} allowEmpty placeholder="—"
              options={[{ value: 'None', label: 'None' }, { value: 'Indirect', label: 'Indirect' }, { value: 'Direct', label: 'Direct' }]} />
          </div>
          <div>
            <label title="What THIS screen mounts to — drives the fixing method">Wall substrate</label>
            <input value={wallSubstrate} onChange={(e) => setWallSubstrate(e.target.value)} placeholder="e.g. plasterboard, brick, concrete" />
          </div>
          <div>
            <label title="Where THIS screen's controller / media player lives">Controller / media-player location</label>
            <input value={controllerLocation} onChange={(e) => setControllerLocation(e.target.value)} placeholder="e.g. comms room, behind screen" />
          </div>
          <SpaceAirsideFields
            spaceAll={spaceAroundScreenMm} setSpaceAll={setSpaceAroundScreenMm}
            sides={spaceSides} setSides={setSpaceSides}
            airsideLandside={airsideLandside} setAirsideLandside={setAirsideLandside}
          />
          <div>
            <label title="Media players shared across screens — e.g. 1 player per 4 screens">Shared-device ratio (players)</label>
            <input type="number" min={0} value={sharedDevicePlayers} onChange={(e) => setSharedDevicePlayers(e.target.value)} placeholder="e.g. 1" />
          </div>
          <div>
            <label title="… the number of screens that share those players">… per (screens)</label>
            <input type="number" min={0} value={sharedDeviceScreens} onChange={(e) => setSharedDeviceScreens(e.target.value)} placeholder="e.g. 4" />
          </div>
        </div>
        {/* AA3a + intake-v2 — site requirements, brand preference, and display specs. */}
        <h4 style={{ marginBottom: 6 }} data-section="Site requirements & display preferences">Site requirements &amp; display preferences</h4>
        <div className="grid3">
          <div>
            <label>Max mounting depth (mm)</label>
            <input type="number" min={0} value={maxDepthMm} onChange={(e) => setMaxDepthMm(e.target.value)} placeholder="optional" />
          </div>
          <div>
            <label>Min brightness (nits)</label>
            <input type="number" min={0} value={brightnessNits} onChange={(e) => setBrightnessNits(e.target.value)} placeholder="e.g. 500" />
          </div>
          <div>
            <label>Duty cycle / operating hours</label>
            <SearchSelect
              value={dutyCycle}
              onChange={(v) => setDutyCycle(v)}
              allowEmpty
              placeholder="—"
              options={optionsFor(optionLists, 'run_time', RUN_TIME_FALLBACK, dutyCycle)}
            />
          </div>
          <div>
            <label>Brand preference</label>
            <SearchSelect
              value={preferredBrand}
              onChange={(v) => setPreferredBrand(v)}
              allowEmpty
              placeholder="— Any brand"
              options={optionsFor(optionLists, 'lcd_brand', LCD_BRAND_FALLBACK, preferredBrand)}
            />
          </div>
          <div>
            <label>Display brand (from chosen display)</label>
            <input value={chosenDisplayBrand ?? ''} readOnly placeholder="— (from chosen display)" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, justifyContent: 'flex-end' }}>
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={requiresAndroid} onChange={(e) => setRequiresAndroid(e.target.checked)} /> Requires Android display
            </label>
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={needsPc} onChange={(e) => setNeedsPc(e.target.checked)} /> Needs PC
            </label>
            <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={needsHardDrive} onChange={(e) => setNeedsHardDrive(e.target.checked)} /> Needs hard drive
            </label>
          </div>
        </div>
        {preferredBrand && (
          <p className="muted" style={{ marginTop: 4, marginBottom: 0 }}>
            Display picker filtered to <b>{preferredBrand}</b> — clear brand preference to see all options.
          </p>
        )}
        {outOfHours && (
          <p className="muted" style={{ marginBottom: 0 }}>Out-of-hours service hours selected — an out-of-hours labour uplift will be added on save (F31).</p>
        )}
      </div>

      {/* Feedback #24 / #47 — same order as LED: media player, bracket, installation, labour and fees
          first; the display is chosen last, so its comparison prices include everything above. */}
      {LCD_SECTIONS.filter((d) => d.key !== 'display').map(renderLcdSection)}
      {/* AA3b — Good/Better/Best display comparison ("we recommend the Philips, but here's a cheaper option"). */}
      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Choose the display">Choose the display</h3>
        <div className="list-row" style={{ alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ maxWidth: 180 }}>
            {/* Feedback #52 — a drop-down of the display sizes actually in the catalogue. */}
            <label>Target size (in)</label>
            <SearchSelect
              value={targetSizeIn}
              onChange={setTargetSizeIn}
              allowEmpty
              placeholder="Any size"
              options={[...new Set(catFor(LCD_SECTIONS[0]!).map(displaySizeIn).filter((n): n is number => n != null && n > 0))]
                .sort((a, b) => a - b)
                .map((n) => ({ value: String(n), label: `${n}"` }))}
            />
          </div>
          <div style={{ maxWidth: 200 }}>
            <label title="Options are compared within one kind of display. Standard follows the sun exposure above (indoor / high-bright / outdoor).">Display type</label>
            <SearchSelect value={lcdDisplayType} onChange={(v) => setLcdDisplayType(v || 'standard')}
              options={[
                { value: 'standard', label: 'Standard' },
                { value: 'touch', label: 'Touch' },
                { value: 'video wall', label: 'Video wall' },
                { value: 'stretch', label: 'Stretch' },
                { value: 'all in one', label: 'All in one' },
                { value: 'videri', label: 'Videri' },
              ]} />
          </div>
          <button type="button" onClick={loadLcdTiers} disabled={busy}>Compare options (Good/Better/Best)</button>
          {lcdTiers && <button type="button" className="ghost" onClick={() => { setLcdTiers(null); setLcdTierReasons([]); }}>Hide comparison</button>}
        </div>
        {lcdTiers && lcdTiers.length === 0 && (
          <p className="muted" style={{ marginBottom: 0 }}>No display options{lcdTierReasons.length ? `: ${lcdTierReasons.join(' ')}` : '.'}</p>
        )}
        {lcdTiers && lcdTiers.length > 0 && (
          <>
            {lcdTierReasons.length > 0 && <p className="muted">{lcdTierReasons.join(' ')}</p>}
            <div className="grid3" style={{ alignItems: 'stretch' }}>
              {lcdTiers.map((t) => {
                const emphasised = lcdCommercialHints?.emphasisTier === t.tier;
                return (
                <div
                  key={t.tier}
                  className="card"
                  style={{
                    margin: 0,
                    borderColor: t.tier === 'recommended' || emphasised ? 'var(--accent, #4f46e5)' : undefined,
                    borderWidth: t.tier === 'recommended' || emphasised ? 2 : undefined,
                  }}
                >
                  <div style={{ fontSize: 12, textTransform: 'uppercase', letterSpacing: 0.5, fontWeight: 700, marginBottom: 4 }}>
                    {t.label}
                    {emphasised && (
                      <span
                        title={`Matches the client's ${lcdCommercialHints?.priceSensitivity} price sensitivity`}
                        style={{
                          marginLeft: 6, padding: '0 6px', borderRadius: 10, fontSize: 10, fontWeight: 700,
                          textTransform: 'none', letterSpacing: 0,
                          background: 'var(--accent-bg, rgba(79,70,229,0.12))', color: 'var(--accent, #4f46e5)',
                          cursor: 'help', whiteSpace: 'nowrap',
                        }}
                      >
                        Matches price sensitivity
                      </span>
                    )}
                  </div>
                  <p className="muted" style={{ marginTop: 0 }}>{t.rationale}</p>
                  {t.tier === 'recommended' && lcdCommercialHints?.typicalSelectionNote && (
                    <p className="muted" style={{ marginTop: 0, fontStyle: 'italic' }}>
                      Client typically selects: {lcdCommercialHints.typicalSelectionNote}
                    </p>
                  )}
                  <div style={{ fontWeight: 600 }}>{t.model}</div>
                  <table style={{ width: '100%', fontSize: 13, margin: '8px 0' }}>
                    <tbody>
                      <tr><td className="muted">Brand</td><td>{t.brand ?? '—'}</td></tr>
                      <tr><td className="muted">Size (in)</td><td>{t.sizeIn != null ? t.sizeIn : '—'}</td></tr>
                      <tr><td className="muted">Sell</td><td>${dollars(t.sellAud)}</td></tr>
                      {isAdmin && (
                        <>
                          <tr><td className="muted">Cost</td><td>{t.costAud ? `$${dollars(t.costAud)}` : '—'}</td></tr>
                          <tr><td className="muted">Margin</td><td>{t.margin ? `${(Number(t.margin) * 100).toFixed(1)}%` : '—'}</td></tr>
                        </>
                      )}
                    </tbody>
                  </table>
                  <button className="primary" onClick={() => useLcdOption(t)} disabled={busy} style={{ width: '100%' }}>
                    Use this option
                  </button>
                </div>
                );
              })}
            </div>
          </>
        )}
      </div>

      {LCD_SECTIONS.filter((d) => d.key === 'display').map(renderLcdSection)}

      <div className="card">
        <div className="list-row" style={{ fontWeight: 600 }}>
          <span>Total (fixed 30% margin)</span>
          <span>{quote.currency?.code} {dollars(grand)}</span>
        </div>
        <p className="muted" style={{ margin: '2px 0 8px', fontSize: 12 }}>
          Line prices are list reference; the quote uses the fixed-margin total — ROUND(Σ cost ÷ (1 − 30%), $10). Server is authoritative.
        </p>
        {/* Analysis block (tab rows 47–54): per-section fixed-margin sells (server authoritative). */}
        <div style={{ borderTop: '1px solid var(--border, #e5e5e5)', margin: '4px 0 8px', paddingTop: 8 }}>
          <div className="list-row" style={{ fontWeight: 600, fontSize: 12 }}>
            <span style={{ flex: 1 }}>Analysis</span>
          </div>
          <div className="list-row" style={{ fontSize: 13 }}>
            <span style={{ flex: 1 }}>Total Hardware @ margin</span>
            <span>{quote.currency?.code} {dollars(hardwareSell)}</span>
          </div>
          <div className="list-row" style={{ fontSize: 13 }}>
            <span style={{ flex: 1 }}>Bracket &amp; Shroud @ margin</span>
            <span>{quote.currency?.code} {dollars(bracketSell)}</span>
          </div>
          <div className="list-row" style={{ fontSize: 13 }}>
            <span style={{ flex: 1 }}>Total Services @ margin</span>
            <span>{quote.currency?.code} {dollars(servicesSell)}</span>
          </div>
          <div className="list-row" style={{ fontWeight: 700 }}>
            <span style={{ flex: 1 }}>Total At Fixed Margin</span>
            <span>{quote.currency?.code} {dollars(grand)}</span>
          </div>
        </div>
        {saveErr && <div className="error" style={{ marginTop: 10 }}>{saveErr}</div>}
        <div className="step-actions">
          <button className="primary" onClick={() => void save()} disabled={busy || lines.length === 0}>
            {busy ? 'Saving…' : isEditing ? 'Save changes' : 'Add LCD screen to quote'}
          </button>
          {isEditing && (
            <button className="ghost" onClick={() => onCancelEdit?.()} disabled={busy} style={{ marginLeft: 8 }}>
              Cancel edit
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// Form 2 (U1): per-screen secondary options & services, shown after an LED screen is finalised and
// tied to that screen. Pre-filled from the screen's stored FK scalars + housing/notes; saved via
// PATCH /quotes/:id/led-screens/:screenId which re-prices the screen.
function LedOptionsEditor({ quote, screen, onChange }: { quote: Quote; screen: LedScreen; onChange: () => Promise<void> }) {
  const canWrite = getRole() !== 'viewer';
  const [optionRows, setOptionRows] = useState<Record<LedOptionKey, Opt[]>>(
    () => Object.fromEntries(LED_OPTION_TABLES.map((t) => [t.key, [] as Opt[]])) as unknown as Record<LedOptionKey, Opt[]>,
  );
  // Pre-fill each option field from the screen's stored FK scalar.
  const initial = (): Record<LedOptionKey, string> =>
    Object.fromEntries(
      LED_OPTION_TABLES.map((t) => {
        const v = (screen as unknown as Record<string, unknown>)[t.key];
        return [t.key, v != null ? String(v) : ''];
      }),
    ) as unknown as Record<LedOptionKey, string>;
  const [selected, setSelected] = useState<Record<LedOptionKey, string>>(initial);
  const [backCover, setBackCover] = useState(!!screen.backCover);
  // Install labour hours. The box always SHOWS the hours in use, but `hoursMode` decides what is
  // saved: in 'auto' the figure is just being displayed and null is sent (so the screen keeps
  // re-estimating when the panel or frame changes); typing switches it to 'manual'.
  const screenIsCob = !!screen.ledProduct?.isCob;
  const screenGobIncluded = !!screen.ledProduct?.gobIncluded;
  const [sharedController, setSharedController] = useState(!!screen.sharedController);
  const computedHours = screen.labourHours != null ? String(screen.labourHours) : '';
  const [hoursMode, setHoursMode] = useState<'auto' | 'manual'>(
    screen.labourHoursOverride != null ? 'manual' : 'auto',
  );
  const [labourHoursOverride, setLabourHoursOverride] = useState(
    screen.labourHoursOverride != null ? String(screen.labourHoursOverride) : computedHours,
  );
  const [frameNote, setFrameNote] = useState(screen.frameNote ?? '');
  const [serviceDescriptionSuffix, setServiceDescriptionSuffix] = useState(screen.serviceDescriptionSuffix ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    Promise.all(
      LED_OPTION_TABLES.map((t) =>
        api<{ rows: Opt[] }>(`/admin/${t.slug}?take=200&activeOnly=true`)
          .then((r) => [t.key, r.rows] as const)
          .catch(() => [t.key, [] as Opt[]] as const),
      ),
    ).then((entries) => setOptionRows(Object.fromEntries(entries) as unknown as Record<LedOptionKey, Opt[]>));
  }, []);

  const save = async () => {
    setBusy(true);
    setErr(null);
    setSaved(false);
    try {
      const body: Record<string, unknown> = {
        backCover,
        labourHoursOverride:
          hoursMode === 'manual' && labourHoursOverride.trim() !== '' ? Number(labourHoursOverride) : null,
        sharedController,
        frameNote: frameNote.trim() ? frameNote.trim() : null,
        serviceDescriptionSuffix: serviceDescriptionSuffix.trim() ? serviceDescriptionSuffix.trim() : null,
      };
      for (const t of LED_OPTION_TABLES) body[t.key] = selected[t.key] ? Number(selected[t.key]) : null;
      if (screenIsCob) body.coatingId = null; // sealed at manufacture — never charge a coating
      if (screenGobIncluded) body.coatingId = null; // GOB already in the product price
      await api(`/quotes/${quote.id}/led-screens/${screen.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      setSaved(true);
      await onChange();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setBusy(false);
    }
  };

  // Same sections as the add form (new flow): Freight → Metalwork → Installation → Extras.
  const editorField = (t: (typeof LED_OPTION_TABLES)[number]) => (
    <div key={t.key}>
      {t.key === 'coatingId' ? (
        <>
          {/* Feedback #34 — "GOB required" Yes / No (the protective-coating / GOB line). */}
          <label>GOB required</label>
          <SearchSelect
            value={screenGobIncluded || (!screenIsCob && !!selected.coatingId) ? 'yes' : 'no'}
            disabled={!canWrite || screenIsCob || screenGobIncluded}
            onChange={(v) => {
              const row = protectiveCoatingRow(optionRows.coatingId);
              setSelected((p) => ({ ...p, coatingId: v === 'yes' && row ? String(row.id) : '' }));
              setSaved(false);
            }}
            options={[{ value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]}
          />
          {screenGobIncluded ? (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Included — this product&apos;s price already includes GOB protective coating.
            </p>
          ) : screenIsCob && (
            <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
              Not needed — this is a COB panel, already resin-sealed.
            </p>
          )}
        </>
      ) : (
        <>
          <label>{t.label}</label>
          <SearchSelect
            value={selected[t.key]}
            onChange={(v) => { setSelected((p) => ({ ...p, [t.key]: v })); setSaved(false); }}
            allowEmpty
            placeholder={`Select ${t.label.toLowerCase()}…`}
            options={(optionRows[t.key] ?? []).map((o) => ({ value: o.id, label: o.name ?? o.model ?? '' }))}
            disabled={!canWrite}
          />
        </>
      )}
    </div>
  );
  const editorFields = (keys: readonly LedOptionKey[]) =>
    LED_OPTION_TABLES.filter((t) => keys.includes(t.key)).map(editorField);

  return (
    <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px dashed var(--border)' }}>
      <p className="muted" style={{ marginTop: 0 }}>
        Options &amp; services for this screen — all optional. Saving re-prices the screen.
      </p>
      <h4 style={{ margin: '6px 0 4px' }} data-section="Freight">Freight</h4>
      <div className="grid3">{editorFields(FREIGHT_KEYS)}</div>
      <h4 style={{ margin: '14px 0 4px' }} data-section="Metalwork">Metalwork</h4>
      <MetalworkFields
        frameId={selected.frameId} trimId={selected.trimId} backCover={backCover}
        frames={optionRows.frameId ?? []} trims={optionRows.trimId ?? []} disabled={!canWrite}
        onFrame={(v) => { setSelected((p) => ({ ...p, frameId: v })); setSaved(false); }}
        onTrim={(v) => { setSelected((p) => ({ ...p, trimId: v })); setSaved(false); }}
        onBackCover={(v) => { setBackCover(v); setSaved(false); }}
      />
      <h4 style={{ margin: '14px 0 4px' }} data-section="Installation">Installation</h4>
      <div className="grid3">
        {editorFields(INSTALL_KEYS)}
        {/* Install labour hours — sits with the install pickers, since it drives the same
            "Install, labour & freight" line. Blank = estimate from geometry + options. */}
        <div>
          <label>Install labour (hours)</label>
          <input
            type="number"
            min={0}
            step="0.5"
            value={labourHoursOverride}
            disabled={!canWrite}
            onChange={(e) => { setLabourHoursOverride(e.target.value); setHoursMode('manual'); setSaved(false); }}
            placeholder="auto"
          />
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
            {hoursMode === 'manual' ? (
              <>
                Set manually.{' '}
                <button
                  type="button"
                  className="ghost"
                  disabled={!canWrite}
                  onClick={() => { setHoursMode('auto'); setLabourHoursOverride(computedHours); setSaved(false); }}
                  style={{ padding: 0, fontSize: 12, color: 'var(--accent)' }}
                >
                  Reset to estimate
                </button>
              </>
            ) : (
              'Estimated from size, cabinets, frame and hanging — edit to override.'
            )}
          </p>
        </div>
      </div>
      <h4 style={{ margin: '14px 0 4px' }} data-section="Extras">Extras</h4>
      <div className="grid3">{editorFields(['gobId', ...EXTRAS_KEYS])}</div>
      {/* Components are read-only here: this panel PATCHes options only — `updateLedScreenSchema`
          carries no `components`, and re-pricing them is the full-edit path's job. Without this the
          controller attached to a screen was invisible from the panel people actually open. */}
      {(screen.components?.length ?? 0) > 0 && (
        <>
          <h4 style={{ margin: '14px 0 4px' }} data-section="Components">Components</h4>
          <div>
            {(screen.components ?? []).map((c) => {
              const def = LED_COMPONENT_TABLES.find((t) => t.componentType === c.componentType);
              return (
                <div className="list-row" key={c.id}>
                  <span>
                    <span className="pill" style={{ marginRight: 6 }}>{def?.label ?? c.componentType}</span>
                    {ledComponentName(c)} <span className="muted">× {c.qty}</span>
                  </span>
                </div>
              );
            })}
          </div>
          <p className="muted" style={{ margin: '4px 0 10px', fontSize: 12 }}>
            Add or remove components with <b>✎ Edit</b> on the screen row.
          </p>
        </>
      )}
      <h4 style={{ margin: '14px 0 4px' }} data-section="Housing & descriptions">Housing &amp; descriptions</h4>
      <div className="grid3">
        <div>
          <label title="Charge the controller once for this row instead of once per screen">
            Shared controller
          </label>
          <input
            type="checkbox"
            checked={sharedController}
            disabled={!canWrite}
            onChange={(e) => { setSharedController(e.target.checked); setSaved(false); }}
            style={{ width: 'auto' }}
          />
          <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
            {sharedController
              ? `One controller for all ${screen.qty} screen(s) on this row.`
              : 'One controller per screen on this row.'}
          </p>
        </div>
        <div>
          <label>Frame / housing description</label>
          <input value={frameNote} disabled={!canWrite} onChange={(e) => { setFrameNote(e.target.value); setSaved(false); }} placeholder="optional" />
        </div>
        <div>
          <label title="Extra text added to the end of this screen's service line on the proposal">Service description suffix</label>
          <input value={serviceDescriptionSuffix} disabled={!canWrite} onChange={(e) => { setServiceDescriptionSuffix(e.target.value); setSaved(false); }} placeholder="optional" />
        </div>
      </div>
      {err && <div className="error" style={{ marginTop: 8 }}>{err}</div>}
      {canWrite && (
        <div className="row-actions" style={{ alignItems: 'center', marginTop: 10 }}>
          <button className="primary" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save options & re-price'}</button>
          {saved && <span style={{ color: 'var(--ok, #16a34a)' }}>✓ Saved &amp; re-priced</span>}
        </div>
      )}
    </div>
  );
}

// The full PriceResult shape (mirrors service.ts priceQuote). Shared by the Review "Itemised price"
// card and the inline per-screen cost breakdown in Select Screens.
type BreakdownGroupKey = 'screen' | 'mediaplayer' | 'frame' | 'freight' | 'labour' | 'other';
type BreakdownAmounts = Record<BreakdownGroupKey, { sell: number; cost: number | null }>;
/** Cost breakdown by type, per screen and for the whole job (service.ts priceQuote → breakdown.ts). */
interface QuoteBreakdown {
  groups: Array<{ key: BreakdownGroupKey; label: string }>;
  screens: Array<{ screenId: string; name: string; type: 'led' | 'lcd'; qty: number; groups: BreakdownAmounts; total: number }>;
  job: { groups: BreakdownAmounts; total: number };
}

interface PriceResult {
  costVisible: boolean;
  sections: PriceSection[];
  breakdown?: QuoteBreakdown;
  overrides?: OverrideSummary[];
  hasOverrides?: boolean;
  licences: Array<{ screenType: string; tier: string; qty: number; isInteractive: boolean; annual: string }>;
  discount?: { pct: number; source: 'quote' | 'client' | 'system'; scope?: 'one_off' | 'recurring'; amount: string };
  discountMode?: 'stack' | 'item_only';
  hasLineDiscounts?: boolean;
  totals: {
    equipment: string; services: string; recurring: string; grandTotal: string;
    margin: string | null; marginFloor: number | null;
    /** Admin-only: total cost + one-off sell before the quote discount (target margin → discount). */
    marginBasis?: { cost: string; sellBeforeDiscount: string } | null;
  };
}

/**
 * Review page — cost breakdown by type (screen / media player / frame / freight / labour), switchable
 * between the whole job and per screen. Sell figures are each screen's price after line discounts
 * (before the quote discount); cost + margin columns only when the role may see cost.
 */
function BreakdownByType({ breakdown, cur, costVisible, sections, onAdjust }: {
  breakdown: QuoteBreakdown; cur: string; costVisible: boolean;
  /** Feedback #44 — the price sections (for each screen's current adjustments) + the setter. */
  sections?: PriceSection[];
  onAdjust?: (type: 'led' | 'lcd', screenId: string, key: string, value: number | null) => Promise<void>;
}) {
  // Feedback #68 — open on the per-screen summary.
  const [view, setView] = useState<'job' | 'screen'>('screen');
  const money = (n: number) => `${cur} ${dollars(n)}`;
  const marginPct = (sell: number, cost: number | null) =>
    cost == null || sell <= 0 ? '—' : `${(((sell - cost) / sell) * 100).toFixed(1)}%`;
  // Feedback #44 — current element adjustments for a screen (from its price section).
  const adjFor = (type: string, screenId: string): Record<string, number> =>
    sections?.find((x) => x.type === type && x.screenId === screenId)?.adjustments ?? {};
  // Total cost across every group (null when cost is hidden for this role).
  const groupCost = (gs: QuoteBreakdown['job']['groups']): number | null =>
    costVisible ? Object.values(gs).reduce((t, a) => t + (a.cost ?? 0), 0) : null;
  // Only show groups that carry something somewhere in the job (keeps the table short).
  const groups = breakdown.groups.filter(
    (g) => breakdown.job.groups[g.key].sell !== 0 || (breakdown.job.groups[g.key].cost ?? 0) !== 0,
  );
  if (breakdown.screens.length === 0) return null;
  return (
    <div style={{ marginBottom: 18 }}>
      <div className="topbar">
        <b>Screens summary</b>
        <div className="row-actions">
          <button className={view === 'job' ? 'primary' : 'ghost'} onClick={() => setView('job')}>Whole job</button>
          <button className={view === 'screen' ? 'primary' : 'ghost'} onClick={() => setView('screen')}>Per screen</button>
        </div>
      </div>
      <p className="muted" style={{ margin: '4px 0 6px', fontSize: 12 }}>
        Screen prices after line discounts, before the quote discount.
      </p>
      <div className="table-wrap">
        {view === 'job' ? (
          <table>
            <thead>
              <tr>
                <th>Type</th>
                {costVisible && <th className="cell-num">Cost</th>}
                <th className="cell-num">Sell</th>
                {costVisible && <th className="cell-num">Margin</th>}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const a = breakdown.job.groups[g.key];
                return (
                  <tr key={g.key}>
                    <td>{g.label}</td>
                    {costVisible && <td className="cell-num">{money(a.cost ?? 0)}</td>}
                    <td className="cell-num">{money(a.sell)}</td>
                    {costVisible && <td className="cell-num">{marginPct(a.sell, a.cost)}</td>}
                  </tr>
                );
              })}
              <tr>
                <td><b>All screens</b></td>
                {costVisible && (
                  <td className="cell-num"><b>{money(groups.reduce((t, g) => t + (breakdown.job.groups[g.key].cost ?? 0), 0))}</b></td>
                )}
                <td className="cell-num"><b>{money(breakdown.job.total)}</b></td>
                {costVisible && (
                  <td className="cell-num">
                    <b>{marginPct(breakdown.job.total, groups.reduce((t, g) => t + (breakdown.job.groups[g.key].cost ?? 0), 0))}</b>
                  </td>
                )}
              </tr>
            </tbody>
          </table>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Screen</th>
                {groups.map((g) => <th key={g.key} className="cell-num">{g.label}</th>)}
                <th className="cell-num">Total</th>
                {costVisible && <th className="cell-num">Margin</th>}
              </tr>
            </thead>
            <tbody>
              {breakdown.screens.map((sc) => (
                <tr key={`${sc.type}:${sc.screenId}`}>
                  <td>
                    {sc.name} <span className="muted">· {sc.type.toUpperCase()}{sc.qty > 1 ? ` × ${sc.qty}` : ''}</span>
                  </td>
                  {groups.map((g) => {
                    const adj = adjFor(sc.type, sc.screenId)[g.key];
                    return (
                      <td key={g.key} className="cell-num" title={adj ? `Includes a fixed adjustment of ${money(adj)}${sc.type === 'led' && sc.qty > 1 ? ' per unit' : ''}` : undefined}>
                        {money(sc.groups[g.key].sell)}{adj ? ' ✎' : ''}
                      </td>
                    );
                  })}
                  <td className="cell-num"><b>{money(sc.total)}</b></td>
                  {costVisible && (
                    <td className="cell-num">{marginPct(sc.total, groupCost(sc.groups))}</td>
                  )}
                </tr>
              ))}
              <tr>
                <td><b>Whole job</b></td>
                {groups.map((g) => (
                  <td key={g.key} className="cell-num"><b>{money(breakdown.job.groups[g.key].sell)}</b></td>
                ))}
                <td className="cell-num"><b>{money(breakdown.job.total)}</b></td>
                {costVisible && (
                  <td className="cell-num"><b>{marginPct(breakdown.job.total, groupCost(breakdown.job.groups))}</b></td>
                )}
              </tr>
            </tbody>
          </table>
        )}
      </div>
      {onAdjust && <ElementAdjustPanel breakdown={breakdown} cur={cur} adjFor={adjFor} onAdjust={onAdjust} />}
    </div>
  );
}

/**
 * Feedback #44 — change the price of ONE element of a screen (e.g. metalwork −$500) and keep it:
 * the adjustment is a fixed $ amount added after pricing, so re-pricing, re-editing the screen or a
 * pinned screen price never undo it. The quote discount still applies to the whole job afterwards.
 */
function ElementAdjustPanel({ breakdown, cur, adjFor, onAdjust }: {
  breakdown: QuoteBreakdown; cur: string;
  adjFor: (type: string, screenId: string) => Record<string, number>;
  onAdjust: (type: 'led' | 'lcd', screenId: string, key: string, value: number | null) => Promise<void>;
}) {
  const [target, setTarget] = useState('');
  const [key, setKey] = useState('frame');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const screen = breakdown.screens.find((x) => `${x.type}:${x.screenId}` === target);
  const labelOf = (k: string) => breakdown.groups.find((g) => g.key === k)?.label ?? k;
  const run = async (type: 'led' | 'lcd', screenId: string, k: string, value: number | null) => {
    setBusy(true); setErr(null);
    try { await onAdjust(type, screenId, k, value); if (value != null) setAmount(''); }
    catch (e) { setErr(e instanceof Error ? e.message : 'Could not save the adjustment'); }
    finally { setBusy(false); }
  };
  const existing = breakdown.screens.flatMap((x) =>
    Object.entries(adjFor(x.type, x.screenId)).map(([k, v]) => ({ x, k, v })));
  const n = Number(amount);
  const valid = amount.trim() !== '' && Number.isFinite(n) && n !== 0;
  return (
    <div style={{ marginTop: 10 }}>
      <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
        Change one element&apos;s price — e.g. <b>-500</b> on Metalwork. It stays fixed when the screen is re-priced.
      </div>
      <div className="list-row" style={{ alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 200 }}>
          <SearchSelect value={target} onChange={setTarget} placeholder="Screen…"
            options={breakdown.screens.map((x) => ({ value: `${x.type}:${x.screenId}`, label: `${x.name} · ${x.type.toUpperCase()}` }))} />
        </div>
        <div style={{ minWidth: 150 }}>
          <SearchSelect value={key} onChange={setKey}
            options={breakdown.groups.map((g) => ({ value: g.key, label: g.label }))} />
        </div>
        <label className="muted" style={{ display: 'flex', alignItems: 'center', gap: 4, margin: 0 }}>
          {cur} ±
          <input type="number" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="-500" style={{ width: 110 }} />
        </label>
        {screen?.type === 'led' && screen.qty > 1 && <span className="muted" style={{ fontSize: 12 }}>per unit (× {screen.qty})</span>}
        <button className="primary" disabled={!screen || !valid || busy}
          onClick={() => screen && run(screen.type, screen.screenId, key, n)}>
          {busy ? 'Saving…' : 'Apply'}
        </button>
      </div>
      {err && <div className="error" style={{ marginTop: 6 }}>{err}</div>}
      {existing.length > 0 && (
        <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {existing.map(({ x, k, v }) => (
            <span key={`${x.type}:${x.screenId}:${k}`} className="pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              {x.name} · {labelOf(k)} {v > 0 ? '+' : '−'}{cur} {dollars(Math.abs(v))}
              <button className="ghost" style={{ padding: '0 4px', fontSize: 12 }} disabled={busy}
                onClick={() => run(x.type, x.screenId, k, null)} title="Remove this adjustment">✕</button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

// Feedback #69 — "Suppress zeros": hide the $0 rows (e.g. "Coating (none)") in a screen's price lines.
// One preference for every breakdown, remembered in this browser.
const SUPPRESS_ZEROS_KEY = 'quotezen_suppress_zeros';
function useSuppressZeros(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (typeof window !== 'undefined') setOn(window.localStorage.getItem(SUPPRESS_ZEROS_KEY) === '1');
  }, []);
  const toggle = () =>
    setOn((v) => {
      if (typeof window !== 'undefined') window.localStorage.setItem(SUPPRESS_ZEROS_KEY, v ? '0' : '1');
      return !v;
    });
  return [on, toggle];
}
const isZeroLine = (l: { cost?: unknown; sell?: unknown; effectiveSell?: unknown }): boolean =>
  Number(l.sell ?? 0) === 0 && Number(l.cost ?? 0) === 0 && Number(l.effectiveSell ?? 0) === 0;
function SuppressZerosToggle({ on, onToggle, hidden }: { on: boolean; onToggle: () => void; hidden: number }) {
  return (
    <button type="button" className={on ? 'primary' : 'ghost'} onClick={onToggle} style={{ fontSize: 12, padding: '2px 8px' }}
      title="Hide or show the lines priced at $0">
      {on ? `Show $0 lines${hidden ? ` (${hidden} hidden)` : ''}` : 'Hide $0 lines'}
    </button>
  );
}

// Inline per-screen cost-breakdown table (moved out of the old right-side drawer so the breakdown sits
// next to each screen in the list). Renders one price section's lines with cost (admin-only) / sell /
// editable per-line discount % / effective sell. The price fetch + discount-commit live in the parent
// (SelectScreensStep) so a single /price load feeds every row.
function ScreenBreakdownTable({
  section, cur, costVisible, canWrite, discDraft, setDiscDraft, commitDiscount,
}: {
  section: PriceSection;
  cur: string;
  costVisible: boolean;
  canWrite: boolean;
  discDraft: Record<string, string>;
  setDiscDraft: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  commitDiscount: (type: 'led' | 'lcd' | 'licence', lineId: string, raw: string) => void;
}) {
  const [hideZeros, toggleZeros] = useSuppressZeros();
  if (section.lines.length === 0) return <p className="muted" style={{ margin: '6px 0 0' }}>No priced lines yet.</p>;
  const shownLines = hideZeros ? section.lines.filter((l) => !isZeroLine(l)) : section.lines;
  return (
    <>
    <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
      <SuppressZerosToggle on={hideZeros} onToggle={toggleZeros} hidden={section.lines.length - shownLines.length} />
    </div>
    <div className="table-wrap" style={{ marginTop: 6 }}>
      <table>
        <thead>
          <tr>
            <th>Label</th>
            <th className="cell-num">Qty</th>
            {costVisible && <th className="cell-num">Cost</th>}
            <th className="cell-num">Sell</th>
            <th className="cell-num">Disc %</th>
            <th className="cell-num">Effective sell</th>
          </tr>
        </thead>
        <tbody>
          {shownLines.map((l) => (
            <tr key={l.id}>
              <td>{l.label} <span className="muted">{l.category ? `· ${l.category}` : ''}</span></td>
              <td className="cell-num">{l.qty}</td>
              {costVisible && <td className="cell-num">{cur} {dollars(l.cost ?? 0)}</td>}
              <td className="cell-num">{cur} {dollars(l.sell ?? 0)}</td>
              <td className="cell-num">
                {canWrite && section.type !== 'licence' ? (
                  <input
                    type="number" min={0} max={100} step="0.5"
                    value={discDraft[l.id] ?? ''}
                    placeholder="—"
                    style={{ width: 68, textAlign: 'right' }}
                    onChange={(e) => setDiscDraft((p) => ({ ...p, [l.id]: e.target.value }))}
                    onBlur={(e) => commitDiscount(section.type, l.id, e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                    title="Per-line discount %. Clear to remove."
                  />
                ) : (
                  <span>{l.discountPct != null ? `${(l.discountPct * 100).toFixed(l.discountPct * 100 % 1 ? 1 : 0)}%` : '—'}</span>
                )}
              </td>
              <td className="cell-num">{cur} {dollars(l.effectiveSell)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </>
  );
}

// Row label for the screens list: prefer the user's own screen name, else "Manufacturer - Model"
// (e.g. "LEDFul - IAF250 / WALL1.9 COB") for LED, or the display model for LCD.
function ledScreenLabel(s: LedScreen): string {
  const named = s.screenName?.trim();
  if (named) return named;
  const model = s.ledProduct?.model?.trim();
  if (!model) return 'LED screen';
  const mfr = s.ledProduct?.manufacturer?.name?.trim();
  return mfr ? `${mfr} - ${model}` : model;
}
function lcdScreenLabel(s: LcdScreen): string {
  return s.screenName?.trim() || s.display?.model?.trim() || 'LCD screen';
}

/** One entry in a {@link RowMenu} — an action, or a 'divider' separator. */
type RowMenuItem = 'divider' | { label: string; onClick: () => void; danger?: boolean; disabled?: boolean };

/**
 * Compact "⋯" actions menu for a screen row — collapses the per-row action buttons (which overflowed
 * the card) into a click-away popover so the row stays within the frame. `active` highlights the
 * trigger when the row is the one currently being edited/expanded.
 */
function RowMenu({ items, active }: { items: RowMenuItem[]; active?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onEsc); };
  }, [open]);
  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-block' }}>
      <button
        className={active ? 'primary' : 'ghost'}
        title="Actions"
        aria-label="Actions"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        ⋯
      </button>
      {open && (
        <div
          role="menu"
          style={{
            position: 'absolute', right: 0, top: 'calc(100% + 4px)', zIndex: 60, minWidth: 190,
            background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
            boxShadow: '0 10px 30px var(--shadow)', overflow: 'hidden', padding: 4,
          }}
        >
          {items.map((it, idx) =>
            it === 'divider' ? (
              <div key={idx} style={{ borderTop: '1px solid var(--border)', margin: '4px 0' }} />
            ) : (
              <button
                key={idx}
                role="menuitem"
                className="ghost"
                disabled={it.disabled}
                onClick={() => { setOpen(false); it.onClick(); }}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', border: 'none', borderRadius: 6,
                  color: it.danger ? 'var(--danger)' : 'var(--text)', whiteSpace: 'nowrap',
                }}
              >
                {it.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
}

// Merged "Select Screens" step (U1): a LED/LCD type selector drives which add-flow shows; below, a
// combined list of every screen on the quote (LED + LCD), each labelled by type, with per-screen
// controls (LED: qty/duplicate/reorder/delete + expandable Options & services editor; LCD as today).
function SelectScreensStep({ quote, onChange }: { quote: Quote; onChange: () => Promise<void> }) {
  const canWrite = getRole() !== 'viewer';
  const [screenType, setScreenType] = useState<'LED' | 'LCD'>('LED');
  const [expanded, setExpanded] = useState<string | null>(null);
  // V4 Part A — which screen (if any) is being full-edited in-place, by type + id.
  const [editing, setEditing] = useState<{ type: 'LED' | 'LCD'; id: string } | null>(null);
  const cur = quote.currency?.code ?? '';

  // Inline cost breakdown (moved out of the old drawer): a single /price load feeds every row's
  // expandable breakdown + the bottom quote-totals summary. Keyed set of open breakdown rows.
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [priceErr, setPriceErr] = useState<string | null>(null);
  const [discDraft, setDiscDraft] = useState<Record<string, string>>({});
  const [modeBusy, setModeBusy] = useState(false);
  const [bkOpen, setBkOpen] = useState<Set<string>>(new Set());
  const toggleBk = (key: string) => {
    if (!price) void loadPrice();
    setBkOpen((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  };

  // A re-price round-trip can take several seconds; meanwhile the totals card shows the quote's saved
  // totals (+ "Updating…") rather than an empty "Loading price…". The sequence number drops a slower,
  // older response that lands after a newer one (rapid edits fire overlapping re-prices).
  const [priceBusy, setPriceBusy] = useState(false);
  const priceSeq = useRef(0);
  const loadPrice = useCallback(async () => {
    const seq = ++priceSeq.current;
    setPriceBusy(true);
    try {
      const p = await api<PriceResult>(`/quotes/${quote.id}/price`, { method: 'POST' });
      if (seq !== priceSeq.current) return; // a newer re-price superseded this one
      setPrice(p);
      const seed: Record<string, string> = {};
      for (const sec of p.sections) for (const l of sec.lines) {
        seed[l.id] = l.discountPct != null ? String(Math.round(l.discountPct * 1000) / 10) : '';
      }
      setDiscDraft(seed);
      setPriceErr(null);
    } catch (e) {
      if (seq !== priceSeq.current) return;
      setPriceErr(e instanceof Error ? e.message : 'Pricing failed');
    } finally {
      if (seq === priceSeq.current) setPriceBusy(false);
    }
  }, [quote.id]);

  // Reload the breakdown whenever screens or totals change on the quote (add/edit/qty/delete/discount).
  const screensKey = `${quote.ledScreens.length}:${quote.ledScreens.map((s) => `${s.id}:${s.priceTotal}:${s.qty}`).join(',')}|${quote.lcdScreens.length}:${quote.lcdScreens.map((s) => `${s.id}:${s.priceTotal}`).join(',')}`;
  // `updatedAt` catches saves that leave every screen total unchanged (e.g. re-pricing a screen to the
  // same figure but new itemised lines) — those used to leave a stale breakdown until "Refresh".
  useEffect(() => { void loadPrice(); }, [loadPrice, screensKey, quote.lockVersion, quote.grandTotal, quote.updatedAt]);

  const sectionFor = (type: 'led' | 'lcd', id: string): PriceSection | null =>
    price?.sections.find((s) => s.type === type && s.screenId === id) ?? null;
  // A screen row's price as it rolls into the totals (per-line discounts / overrides applied), with the
  // pre-discount figure shown struck through when they differ. LED section totals are per unit.
  const screenPrice = (type: 'led' | 'lcd', id: string, priceTotal: string | null, qty: number) => {
    const base = Number(priceTotal ?? 0) * qty;
    const section = sectionFor(type, id);
    const effective = section ? Number(section.total) * (type === 'led' ? qty : 1) : base;
    const changed = Math.abs(effective - base) >= 0.005;
    return (
      <span>
        {changed && (
          <s className="muted" style={{ marginRight: 6 }} title="Before line discounts">
            {cur} {dollars(base)}
          </s>
        )}
        {cur} {dollars(effective)}
        {section?.margin != null && (
          <span style={{ marginLeft: 8 }}>
            <ScreenMarginPill margin={section.margin} floor={price?.totals.marginFloor ?? null} />
          </span>
        )}
      </span>
    );
  };

  // Persist a per-line discount; routes by section type (LED cost-breakdown line vs LCD item).
  const commitDiscount = async (type: 'led' | 'lcd' | 'licence', lineId: string, raw: string) => {
    if (type === 'licence') return;
    const trimmed = raw.trim();
    let pct: number | null;
    if (trimmed === '') pct = null;
    else {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n < 0 || n > 100) { setPriceErr('Discount must be 0–100%.'); return; }
      pct = n / 100;
    }
    setPriceErr(null);
    const path = type === 'led'
      ? `/quotes/${quote.id}/led-lines/${lineId}/discount`
      : `/quotes/${quote.id}/lcd-items/${lineId}/discount`;
    try {
      await api(path, { method: 'PATCH', body: JSON.stringify({ discountPct: pct }) });
      await onChange(); // refetch quote → the effect above reloads price + totals.
    } catch (e) {
      setPriceErr(e instanceof Error ? e.message : 'Discount update failed');
    }
  };

  // Quote-wide discount mode (stack vs item_only) via updateQuote (optimistic lock).
  const setMode = async (mode: 'stack' | 'item_only') => {
    if (mode === (price?.discountMode ?? quote.discountMode ?? 'stack')) return;
    setModeBusy(true);
    setPriceErr(null);
    try {
      await api(`/quotes/${quote.id}`, { method: 'PATCH', body: JSON.stringify({ discountMode: mode, expectedVersion: quote.lockVersion }) });
      await onChange();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') { await onChange(); setPriceErr('Quote changed elsewhere — reloaded.'); }
      else setPriceErr(e instanceof Error ? e.message : 'Could not change discount mode');
    } finally {
      setModeBusy(false);
    }
  };

  const mode = price?.discountMode ?? quote.discountMode ?? 'stack';
  const costVisible = price?.costVisible ?? false;

  // Resolve the currently-edited screen record (kept in sync with the refetched quote).
  const editLed = editing?.type === 'LED' ? quote.ledScreens.find((s) => s.id === editing.id) : undefined;
  const editLcd = editing?.type === 'LCD' ? quote.lcdScreens.find((s) => s.id === editing.id) : undefined;
  const startEdit = (type: 'LED' | 'LCD', id: string) => {
    setScreenType(type);
    setEditing({ type, id });
    setExpanded(null);
    if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  // Cancel goes through the unsaved-changes guard too, so edits are never dropped silently (#41 / #58).
  const cancelEdit = () => unsaved.guard(() => setEditing(null));

  // Feedback #41 / #57 / #49 / #66 — switching screen, adding a new one or cloning goes through the
  // unsaved-changes guard, so edits on the open screen are never silently dropped.
  const unsaved = useUnsavedGuard();
  // Bumped to remount the open form clean (a new screen, or "Discard" on the floating bar).
  const [formKey, setFormKey] = useState(0);
  const editGuarded = (type: 'LED' | 'LCD', id: string) => unsaved.guard(() => startEdit(type, id));
  const addNew = (type: 'LED' | 'LCD') =>
    unsaved.guard(() => {
      setEditing(null);
      setExpanded(null);
      setScreenType(type);
      setFormKey((k) => k + 1);
      if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  const discardChanges = () => {
    unsaved.setDirty(false);
    setFormDirty(false);
    setFormKey((k) => k + 1);
  };
  // "LED 1", "LCD 2" — the screen's position in its list (feedback #49: identify Screen 1 etc.).
  const ledNo = (id: string) => quote.ledScreens.findIndex((x) => x.id === id) + 1;
  const lcdNo = (id: string) => quote.lcdScreens.findIndex((x) => x.id === id) + 1;
  const editingLabel = (() => {
    if (!editing) return null;
    if (editing.type === 'LED') {
      const sc = quote.ledScreens.find((x) => x.id === editing.id);
      return `LED ${ledNo(editing.id)}${sc ? ` · ${ledScreenLabel(sc)}` : ''}`;
    }
    const sc = quote.lcdScreens.find((x) => x.id === editing.id);
    return `LCD ${lcdNo(editing.id)}${sc ? ` · ${lcdScreenLabel(sc)}` : ''}`;
  })();
  const scrollToList = () =>
    document.getElementById('screens-on-quote')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  // The wizard's sticky bar has a slot for this step's screen picker (feedback #57).
  const [barSlot, setBarSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setBarSlot(document.getElementById('wizard-bar-slot')); }, []);

  // LED list management.
  const removeLed = async (sid: string) => {
    await api(`/quotes/${quote.id}/led-screens/${sid}`, { method: 'DELETE' });
    await onChange();
  };
  const setLedQty = async (sid: string, qty: number) => {
    if (!(qty >= 1)) return;
    await api(`/quotes/${quote.id}/led-screens/${sid}/qty`, { method: 'PATCH', body: JSON.stringify({ qty }) });
    await onChange();
  };
  // Feedback #67 — Clone: copy the screen, then open the copy in the editor for the small changes.
  const cloneScreen = (type: 'LED' | 'LCD', sid: string) =>
    unsaved.guard(() => {
      void (async () => {
        const path = type === 'LED' ? 'led-screens' : 'lcd-screens';
        const copy = await api<{ id: string | number }>(`/quotes/${quote.id}/${path}/${sid}/duplicate`, { method: 'POST', body: JSON.stringify({}) });
        await onChange();
        startEdit(type, String(copy.id));
      })();
    });
  const moveLed = async (index: number, dir: -1 | 1) => {
    const ids = quote.ledScreens.map((s) => Number(s.id));
    const target = index + dir;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    await api(`/quotes/${quote.id}/led-screens/reorder`, { method: 'POST', body: JSON.stringify({ orderedIds: ids }) });
    await onChange();
  };

  // True while the visible add form holds a product selection that hasn't been added to the quote.
  const [formDirty, setFormDirty] = useState(false);
  // Pending LED/LCD switch, held back until the user resolves the unsaved-selection dialog.
  const [pendingType, setPendingType] = useState<'LED' | 'LCD' | null>(null);

  const screenCountFor = (t: 'LED' | 'LCD') => (t === 'LED' ? quote.ledScreens.length : quote.lcdScreens.length);

  // Warn on a type switch in two cases: an unsaved product selection is about to be discarded, or
  // the user is leaving a type they never added a screen for. Both are silent losses otherwise.
  const requestScreenType = (next: 'LED' | 'LCD') => {
    if (next === screenType) return;
    // Unsaved edits → the wizard-wide dialog, which can also SAVE them (feedback #41).
    if (unsaved.dirty) { unsaved.guard(() => setScreenType(next)); return; }
    if (formDirty || screenCountFor(screenType) === 0) { setPendingType(next); return; }
    setScreenType(next);
  };

  const totalScreens = quote.ledScreens.length + quote.lcdScreens.length;

  const screenBar = (
    <div className="screen-bar">
      <b>
        {editingLabel
          ? `Editing ${editingLabel}`
          : canWrite ? `New ${screenType} screen` : `${totalScreens} screen${totalScreens === 1 ? '' : 's'}`}
      </b>
      {unsaved.dirty && (
        <span className="pill" style={{ background: 'rgba(245,158,11,0.18)', color: '#b45309' }}>Unsaved changes</span>
      )}
      {canWrite && totalScreens > 0 && (
        <select
          aria-label="Switch to another screen"
          value={editing ? `${editing.type}:${editing.id}` : ''}
          onChange={(e) => {
            const [t, sid] = e.target.value.split(':');
            if (t && sid) editGuarded(t as 'LED' | 'LCD', sid);
          }}
        >
          <option value="">Go to screen…</option>
          {quote.ledScreens.map((x, i) => (
            <option key={`led-${x.id}`} value={`LED:${x.id}`}>LED {i + 1} · {ledScreenLabel(x)}</option>
          ))}
          {quote.lcdScreens.map((x, i) => (
            <option key={`lcd-${x.id}`} value={`LCD:${x.id}`}>LCD {i + 1} · {lcdScreenLabel(x)}</option>
          ))}
        </select>
      )}
      {canWrite && <button type="button" className="ghost" onClick={() => addNew('LED')}>+ Add LED screen</button>}
      {canWrite && <button type="button" className="ghost" onClick={() => addNew('LCD')}>+ Add LCD screen</button>}
      {totalScreens > 0 && (
        <button type="button" className="ghost" onClick={scrollToList}>All screens ({totalScreens}) ↓</button>
      )}
    </div>
  );

  return (
    <div>
      {barSlot && createPortal(screenBar, barSlot)}
      {/* Feedback #58 — while the open screen has unsaved changes, Save / Discard float on screen. */}
      {canWrite && unsaved.dirty && (
        <div className="unsaved-bar" role="status">
          <span>
            Unsaved changes on <b>{editingLabel ?? `this new ${screenType} screen`}</b>
          </span>
          <button type="button" className="primary" onClick={() => void unsaved.saveNow()}>
            {editing ? 'Save changes' : `Add ${screenType} screen to quote`}
          </button>
          <button type="button" className="ghost" onClick={discardChanges}>Discard</button>
        </div>
      )}
      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Screens">Screens</h3>
          <div style={{ display: 'flex', gap: 8 }}>
            {canWrite && !editing && (
              <>
                <button className={screenType === 'LED' ? 'primary' : 'ghost'} onClick={() => requestScreenType('LED')}>LED</button>
                <button className={screenType === 'LCD' ? 'primary' : 'ghost'} onClick={() => requestScreenType('LCD')}>LCD</button>
              </>
            )}
          </div>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>
          {editing
            ? `Editing a ${editing.type} screen below — Save changes or Cancel edit to return to the add flow.`
            : `Pick a screen type, then add screens with the ${screenType} flow below. All screens on this quote appear in the combined list — expand a row's Cost breakdown to see its priced lines.`}
        </p>
      </div>

      {/* Feedback #72 — Fast Entry: a few fields → short list → add, then finish the screen below. */}
      {canWrite && !editing && (
        <FastEntry
          quoteId={quote.id}
          onAdded={async (type, id) => {
            await onChange();
            editGuarded(type, id);
          }}
        />
      )}

      {canWrite && screenType === 'LED' && (
        <LedAddForm
          key={`${editLed ? `edit-${editLed.id}` : 'add'}-${formKey}`}
          quote={quote}
          onChange={onChange}
          editScreen={editLed}
          onCancelEdit={cancelEdit}
          onDirtyChange={setFormDirty}
        />
      )}
      {canWrite && screenType === 'LCD' && (
        <LcdAddForm
          key={`${editLcd ? `edit-${editLcd.id}` : 'add'}-${formKey}`}
          quote={quote}
          onChange={onChange}
          editScreen={editLcd}
          onCancelEdit={cancelEdit}
          onDirtyChange={setFormDirty}
        />
      )}

      {pendingType && (
        <UnsavedScreenDialog
          from={screenType}
          to={pendingType}
          hasUnsavedSelection={formDirty}
          onCancel={() => setPendingType(null)}
          onDiscard={() => { setFormDirty(false); setScreenType(pendingType); setPendingType(null); }}
        />
      )}

      <div className="card" id="screens-on-quote" style={{ scrollMarginTop: 160 }}>
        <h3 style={{ marginTop: 0 }} data-section="Screens on this quote">Screens on this quote ({totalScreens})</h3>
        {/* Just a list placeholder — the "screens are optional / licences only" explanation lives in
            NoScreensDialog so it is stated once, at the moment the user tries to move on. */}
        {totalScreens === 0 && <p className="muted">None yet.</p>}

        {quote.ledScreens.map((s, i) => (
          <div key={`led-${s.id}`} style={{ borderBottom: '1px solid var(--border)', paddingBottom: 10, marginBottom: 10 }}>
            <div className="list-row">
              <div>
                <span className="pill" style={{ marginRight: 6 }}>LED {i + 1}</span>
                <b>{ledScreenLabel(s)}</b>{' '}
                {/* Feedback #64 — size, pixel pitch, brightness and ratio (orientation not needed). */}
                <span className="muted">
                  {[
                    builtSizeLabel(s),
                    s.ledProduct?.pixelPitchH != null ? `${Number(s.ledProduct.pixelPitchH)}mm pitch` : '',
                    s.ledProduct?.brightnessNits ? `${s.ledProduct.brightnessNits.toLocaleString()} nits` : '',
                    builtRatioLabel(s.resolutionWpx, s.resolutionHpx) ?? s.aspectRatio?.ratioLabel ?? '',
                    // #64 — service type (Front / Rear / Hanging front …); "Either" says nothing, so it is left out.
                    s.serviceType && s.serviceType.toLowerCase() !== 'either'
                      ? `${s.serviceType.charAt(0).toUpperCase()}${s.serviceType.slice(1)} service`
                      : '',
                    s.resolutionWpx && s.resolutionHpx ? `${s.resolutionWpx}×${s.resolutionHpx}px` : '',
                  ].filter(Boolean).join(' · ')}
                </span>
              </div>
              <div className="row-actions" style={{ alignItems: 'center' }}>
                <label className="muted" style={{ display: 'flex', alignItems: 'center', gap: 4, margin: 0 }}>
                  Qty
                  <input
                    type="number"
                    min={1}
                    defaultValue={s.qty}
                    disabled={!canWrite}
                    style={{ width: 60 }}
                    onBlur={(e) => { const v = Number(e.target.value); if (v !== s.qty) setLedQty(s.id, v); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                  />
                </label>
                {/* Feedback #67 — Clone is a visible button, not hidden in the ⋯ menu. */}
                {canWrite && (
                  <button type="button" className="ghost" style={{ padding: '2px 10px' }} title="Copy this screen and open the copy to edit"
                    onClick={() => cloneScreen('LED', s.id)}>⧉ Clone</button>
                )}
                {screenPrice('led', s.id, s.priceTotal, s.qty)}
                <RowMenu
                  active={expanded === s.id || bkOpen.has(`led-${s.id}`) || (editing?.type === 'LED' && editing.id === s.id)}
                  items={[
                    { label: expanded === s.id ? 'Hide options & services' : 'Options & services', onClick: () => setExpanded(expanded === s.id ? null : s.id) },
                    { label: bkOpen.has(`led-${s.id}`) ? 'Hide cost breakdown' : 'Cost breakdown', onClick: () => toggleBk(`led-${s.id}`) },
                    ...(canWrite
                      ? ([
                          'divider',
                          { label: '✎ Edit', onClick: () => editGuarded('LED', s.id) },
                          { label: '▲ Move up', disabled: i === 0, onClick: () => moveLed(i, -1) },
                          { label: '▼ Move down', disabled: i === quote.ledScreens.length - 1, onClick: () => moveLed(i, 1) },
                          'divider',
                          { label: 'Delete', danger: true, onClick: () => removeLed(s.id) },
                        ] as RowMenuItem[])
                      : []),
                  ]}
                />
              </div>
            </div>
            {expanded === s.id && <LedOptionsEditor quote={quote} screen={s} onChange={onChange} />}
            {bkOpen.has(`led-${s.id}`) && (
              sectionFor('led', s.id)
                ? <ScreenBreakdownTable section={sectionFor('led', s.id)!} cur={cur} costVisible={costVisible} canWrite={canWrite} discDraft={discDraft} setDiscDraft={setDiscDraft} commitDiscount={commitDiscount} />
                : <p className="muted" style={{ margin: '6px 0 0' }}>{priceErr ?? 'Loading breakdown…'}</p>
            )}
          </div>
        ))}

        {quote.lcdScreens.map((s, i) => (
          <div key={`lcd-${s.id}`} style={{ borderBottom: '1px solid var(--border)', paddingBottom: 10, marginBottom: 10 }}>
            <div className="list-row">
              <div>
                <span className="pill" style={{ marginRight: 6 }}>LCD {i + 1}</span>
                <b>{lcdScreenLabel(s)}</b>{' '}
                {/* Feedback #64 — the display size. */}
                {s.display?.sizeInch != null && <span className="muted">{Number(s.display.sizeInch)}&quot;</span>}
              </div>
              <div className="row-actions" style={{ alignItems: 'center' }}>
                {/* Feedback #67 — Clone is a visible button, not hidden in the ⋯ menu. */}
                {canWrite && (
                  <button type="button" className="ghost" style={{ padding: '2px 10px' }} title="Copy this screen and open the copy to edit"
                    onClick={() => cloneScreen('LCD', s.id)}>⧉ Clone</button>
                )}
                {screenPrice('lcd', s.id, s.priceTotal, 1)}
                <RowMenu
                  active={bkOpen.has(`lcd-${s.id}`) || (editing?.type === 'LCD' && editing.id === s.id)}
                  items={[
                    { label: bkOpen.has(`lcd-${s.id}`) ? 'Hide cost breakdown' : 'Cost breakdown', onClick: () => toggleBk(`lcd-${s.id}`) },
                    ...(canWrite
                      ? ([
                          { label: '✎ Edit', onClick: () => editGuarded('LCD', s.id) },
                        ] as RowMenuItem[])
                      : []),
                  ]}
                />
              </div>
            </div>
            {bkOpen.has(`lcd-${s.id}`) && (
              sectionFor('lcd', s.id)
                ? <ScreenBreakdownTable section={sectionFor('lcd', s.id)!} cur={cur} costVisible={costVisible} canWrite={canWrite} discDraft={discDraft} setDiscDraft={setDiscDraft} commitDiscount={commitDiscount} />
                : <p className="muted" style={{ margin: '6px 0 0' }}>{priceErr ?? 'Loading breakdown…'}</p>
            )}
          </div>
        ))}
      </div>

      {/* Quote-wide totals + discount mode (moved from the old drawer to sit under the list). */}
      {totalScreens > 0 && (
        <div className="card">
          <div className="topbar">
            <h3 style={{ margin: 0 }} data-section="Quote totals">Quote totals</h3>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              {priceBusy && <span className="muted" aria-live="polite">Updating…</span>}
              <button className="ghost" onClick={() => void loadPrice()} disabled={priceBusy}>↻ Refresh</button>
            </span>
          </div>
          {priceErr && <div className="error" style={{ marginTop: 8 }}>{priceErr}</div>}
          {/* The whole card renders at once: until the first re-price returns, the totals are the ones
              already saved on the quote and the margin tiles show "…" (margin needs the live re-price). */}
          <>
              {canWrite ? (
                <div style={{ margin: '4px 0 12px' }}>
                  <label style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>Discount mode</label>
                  <div role="group" style={{ display: 'inline-flex', gap: 4 }}>
                    <button className={mode === 'stack' ? 'primary' : 'ghost'} disabled={modeBusy} onClick={() => setMode('stack')} type="button">Stack (item + quote discount)</button>
                    <button className={mode === 'item_only' ? 'primary' : 'ghost'} disabled={modeBusy} onClick={() => setMode('item_only')} type="button">Per-item only</button>
                  </div>
                  <p className="muted" style={{ margin: '6px 0 0' }}>
                    {mode === 'stack'
                      ? 'Per-line discounts and the quote/client discount both apply (they stack).'
                      : 'Only per-line discounts apply; the quote/client discount is suppressed while any line discount exists.'}
                  </p>
                </div>
              ) : (
                <p className="muted" style={{ marginTop: 4 }}>Read-only role — discounts and mode are view-only.</p>
              )}
              {price && !price.costVisible && <p className="muted">Cost hidden for your role.</p>}

              {price && price.licences.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <b>Licences</b>
                  <div className="table-wrap" style={{ marginTop: 6 }}>
                    <table>
                      <thead><tr><th>Screen type</th><th>Tier</th><th className="cell-num">Qty</th><th>Interactive</th><th className="cell-num">Annual</th></tr></thead>
                      <tbody>
                        {price.licences.map((l, li) => (
                          <tr key={li}>
                            <td>{l.screenType}</td><td className="muted">{l.tier}</td><td className="cell-num">{l.qty}</td>
                            <td>{l.isInteractive ? 'Yes' : 'No'}</td><td className="cell-num">{cur} {dollars(l.annual)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="totals">
                <div className="stat"><div className="label">Equipment</div><div className="value">{cur} {dollars(price?.totals.equipment ?? quote.totalEquipment)}</div></div>
                <div className="stat"><div className="label">Services</div><div className="value">{cur} {dollars(price?.totals.services ?? quote.totalServices)}</div></div>
                <div className="stat"><div className="label">Recurring / yr</div><div className="value">{cur} {dollars(price?.totals.recurring ?? quote.totalRecurring)}</div></div>
                {price?.discount && price.discount.pct > 0 && (
                  <div className="stat">
                    <div className="label">Discount ({(price.discount.pct * 100).toFixed(price.discount.pct * 100 % 1 ? 1 : 0)}% · {price.discount.scope === 'recurring' ? 'per renewal' : 'one-off'})</div>
                    <div className="value" style={{ color: 'var(--danger, #dc2626)' }}>− {cur} {dollars(price.discount.amount)}</div>
                  </div>
                )}
                <div className="stat"><div className="label">Grand total</div><div className="value">{cur} {dollars(price?.totals.grandTotal ?? quote.grandTotal)}</div></div>
                {/* Margin is only returned to roles that may see cost (admin); before the first re-price
                    the tiles are shown as placeholders for those roles so the card doesn't jump. */}
                {!price && getRole() === 'admin' && (
                  <>
                    <div className="stat"><div className="label">Margin</div><div className="value muted">…</div></div>
                    <div className="stat"><div className="label">Margin floor</div><div className="value muted">…</div></div>
                  </>
                )}
                {price && price.totals.margin != null && (() => {
                  const margin = Number(price.totals.margin);
                  const floor = price.totals.marginFloor;
                  const below = floor != null && margin < floor;
                  return (
                    <>
                      <div className="stat"><div className="label">Margin</div><div className="value" style={below ? { color: 'var(--danger, #dc2626)' } : undefined}>{(margin * 100).toFixed(1)}%{below ? ' ⛔' : ''}</div></div>
                      {floor != null && <div className="stat"><div className="label">Margin floor</div><div className="value">{(floor * 100).toFixed(1)}%</div></div>}
                    </>
                  );
                })()}
              </div>
          </>
        </div>
      )}
    </div>
  );
}

function LicenceStep({ quote, onChange }: { quote: Quote; onChange: () => Promise<void> }) {
  const canWrite = getRole() !== 'viewer';
  const [screenType, setScreenType] = useState('LED');
  const [tier, setTier] = useState('low');
  const [qty, setQty] = useState('1');
  const [interactive, setInteractive] = useState(false);
  const [busy, setBusy] = useState(false);

  const add = async () => {
    if (!canWrite) return;
    setBusy(true);
    try {
      await api(`/quotes/${quote.id}/licences`, {
        method: 'POST',
        body: JSON.stringify({ screenType, tier, qty: Number(qty), isInteractive: interactive }),
      });
      await onChange();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (licenceId: string) => {
    if (!canWrite) return;
    setBusy(true);
    try {
      await api(`/quotes/${quote.id}/licences/${licenceId}`, { method: 'DELETE' });
      await onChange();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {canWrite && (
        <div className="card">
          <h3 style={{ marginTop: 0 }} data-section="Add SeenCMP licence">Add SeenCMP licence</h3>
          <div className="grid3">
            <div>
              <label>Screen type</label>
              <SearchSelect
                value={screenType}
                onChange={setScreenType}
                options={[{ value: 'LED', label: 'LED' }, { value: 'LCD', label: 'LCD' }]}
              />
            </div>
            <div>
              <label title="Licence price band, based on how many screens the client has">Volume tier</label>
              <SearchSelect
                value={tier}
                onChange={setTier}
                options={[{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }]}
              />
            </div>
            <div><label>Qty (screens)</label><input type="number" value={qty} onChange={(e) => setQty(e.target.value)} /></div>
            <div>
              <label>Interactive</label>
              <input type="checkbox" checked={interactive} onChange={(e) => setInteractive(e.target.checked)} style={{ width: 'auto' }} />
            </div>
          </div>
          <div className="step-actions">
            <button className="primary" onClick={add} disabled={busy}>+ Add licence</button>
          </div>
        </div>
      )}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>Licences ({quote.licences.length})</h3>
        {quote.licences.length === 0 && <p className="muted">No licences added yet.</p>}
        {quote.licences.map((l) => (
          <div className="list-row" key={l.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>{l.screenType} · {l.tier} · {l.qty} screen(s){l.isInteractive ? ' · interactive' : ''}</span>
            {canWrite && (
              <button
                className="secondary"
                style={{ padding: '2px 8px', fontSize: 12 }}
                disabled={busy}
                onClick={() => remove(l.id)}
              >
                Delete
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

interface BomScreen {
  screenId: string;
  description: string;
  components: Array<{ type: string; name: string; qty: number; unitSell: string | null }>;
  costLines: Array<{ label: string; sell: string | null }>;
  adjustments?: Record<string, number>; // #44 — per unit
}

interface Version {
  revisionNo: number;
  label: string | null;
  grandTotal: string | null;
  restoredFrom: number | null;
  createdAt: string;
  createdBy?: { name: string };
}

// The immutable rule-set a version froze (snapshot.ruleSet). Every field is optional so OLD
// snapshots (created before this feature) render defensively — missing sections are skipped.
interface RuleSet {
  markups?: Record<string, number>;
  freight?: Record<string, number>;
  addOns?: Record<string, number>;
  rates?: Record<string, number>;
  financialBumpers?: Record<string, number | null>;
  marginFloor?: number;
  minGrossMargin?: number;
  walkAwayMargin?: number;
  discountCapPct?: number;
  discountNoteThresholdPct?: number;
  discount?: { pct?: number; source?: string; scope?: string };
  clientTier?: { name?: string; preferredFreight?: string; defaultDiscountPct?: number } | null;
  anomalyRules?: Array<{ key?: string; label?: string; enabled?: boolean; severity?: string; paramNum?: number | null }>;
  manufacturerPriorities?: Array<{ name?: string; priority?: number }>;
  capturedAt?: string;
}

// The full quote-tree snapshot a version captured. Only the fields this modal reads are typed;
// the rest of the tree is intentionally left loose (it's an immutable historical artifact).
interface VersionSnapshot {
  grandTotal?: string | number | null;
  createdAt?: string;
  createdBy?: { name?: string } | string | null;
  ledScreens?: unknown[];
  lcdScreens?: unknown[];
  ruleSet?: RuleSet;
}

interface VersionView {
  revisionNo: number;
  label: string | null;
  snapshot: VersionSnapshot;
}

// Keys whose stored name no longer matches what the field is called in the UI. Without this a
// version diff would show the storage name ("Requested Shipping Date") for a field the rest of the
// app labels "Install start date".
const FIELD_LABELS: Record<string, string> = {
  requestedShippingDate: 'Install start date',
};

// camelCase / snake_case key → "Title Case" human label.
function titleCase(key: string): string {
  const override = FIELD_LABELS[key];
  if (override) return override;
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

// n → "28%" (0 decimals) or "12.5%" (1 decimal only when needed).
function pct(n: number): string {
  const v = n * 100;
  return `${v.toFixed(v % 1 ? 1 : 0)}%`;
}

// Read-only modal showing one version's captured rule-set + a contents summary. Mirrors
// PreviewModal (click-away scrim + ✕). Renders `ruleSet` generically so it tolerates whatever
// keys a given snapshot froze — missing sections are skipped, never crashing on undefined.
function VersionViewModal({ view, cur, onClose }: { view: VersionView; cur: string; onClose: () => void }) {
  const { snapshot } = view;
  const rs = snapshot.ruleSet;

  // Esc closes (PreviewModal is click/✕ only; we extend it here to satisfy the spec's Esc note).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const money = (v: unknown): string => `${cur} ${dollars(v as number)}`;
  const createdBy = typeof snapshot.createdBy === 'string'
    ? snapshot.createdBy
    : snapshot.createdBy?.name;
  const ledCount = snapshot.ledScreens?.length ?? 0;
  const lcdCount = snapshot.lcdScreens?.length ?? 0;

  // Scalar top-level rule fields, in a stable order with human labels. Margin/discount fractions
  // (< 1) are shown as percentages; everything else as-is.
  const scalarRows: Array<[string, number | undefined]> = [
    ['Min gross margin', rs?.minGrossMargin],
    ['Walk-away margin', rs?.walkAwayMargin],
    ['Margin floor', rs?.marginFloor],
    ['Discount cap', rs?.discountCapPct],
    ['Note threshold', rs?.discountNoteThresholdPct],
  ];
  const scalars = scalarRows.filter(([, v]) => typeof v === 'number') as Array<[string, number]>;

  // A titled 2-column key/value sub-block for an object group (markups, freight, …).
  const ObjBlock = ({ title, obj, asPct }: { title: string; obj: Record<string, unknown> | undefined; asPct?: (k: string) => boolean }) => {
    if (!obj || Object.keys(obj).length === 0) return null;
    return (
      <div style={{ marginTop: 12 }}>
        <h4 style={{ margin: '0 0 6px' }}>{title}</h4>
        <table style={{ width: '100%', fontSize: 13 }}>
          <tbody>
            {Object.entries(obj).map(([k, val]) => {
              const showPct = asPct?.(k) && typeof val === 'number';
              return (
                <tr key={k}>
                  <td className="muted" style={{ paddingRight: 12 }}>{titleCase(k)}</td>
                  <td>{val == null ? '—' : showPct ? pct(val as number) : String(val)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  };

  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div
        className="card"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 640, width: '100%', margin: 0, maxHeight: '90vh', overflowY: 'auto', position: 'relative' }}
      >
        <button className="ghost" onClick={onClose} aria-label="Close" style={{ position: 'absolute', top: 8, right: 8 }}>✕</button>
        <h3 style={{ marginTop: 0 }}>Version v{view.revisionNo}{view.label ? ` — ${view.label}` : ''}</h3>

        {/* Summary */}
        <div style={{ marginBottom: 8 }}>
          <h4 style={{ margin: '0 0 6px' }}>Summary</h4>
          <table style={{ width: '100%', fontSize: 13 }}>
            <tbody>
              <tr><td className="muted" style={{ paddingRight: 12 }}>Label</td><td>{view.label ?? '—'}</td></tr>
              <tr><td className="muted">Grand total</td><td>{money(snapshot.grandTotal)}</td></tr>
              {createdBy && <tr><td className="muted">Created by</td><td>{createdBy}</td></tr>}
              {snapshot.createdAt && <tr><td className="muted">Created at</td><td>{new Date(snapshot.createdAt).toLocaleString()}</td></tr>}
              {rs?.capturedAt && <tr><td className="muted">Rules captured</td><td>{new Date(rs.capturedAt).toLocaleString()}</td></tr>}
              <tr>
                <td className="muted">Contents</td>
                <td>
                  {ledCount} LED + {lcdCount} LCD screen{ledCount + lcdCount === 1 ? '' : 's'}
                  {rs?.discount && typeof rs.discount.pct === 'number'
                    ? ` · discount ${pct(rs.discount.pct)}${rs.discount.source ? ` (${rs.discount.source}` : ''}${rs.discount.scope ? `, ${rs.discount.scope})` : rs.discount.source ? ')' : ''}`
                    : ''}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Rules in force */}
        <h4 style={{ margin: '12px 0 6px' }}>Rules in force at this version</h4>
        {!rs && <p className="muted">This version predates rule-set capture — no rules were frozen.</p>}
        {rs && (
          <>
            {scalars.length > 0 && (
              <table style={{ width: '100%', fontSize: 13 }}>
                <tbody>
                  {scalars.map(([label, v]) => (
                    <tr key={label}>
                      <td className="muted" style={{ paddingRight: 12 }}>{label}</td>
                      <td>{v < 1 ? pct(v) : String(v)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <ObjBlock title="Markups" obj={rs.markups} />
            <ObjBlock title="Freight" obj={rs.freight} />
            <ObjBlock title="Add-ons" obj={rs.addOns} asPct={(k) => k.toLowerCase().endsWith('pct')} />
            <ObjBlock title="Financial bumpers" obj={rs.financialBumpers as Record<string, unknown> | undefined} />
            <ObjBlock title="Exchange rates" obj={rs.rates} />

            {rs.discount && (
              <div style={{ marginTop: 12 }}>
                <h4 style={{ margin: '0 0 6px' }}>Resolved discount</h4>
                <table style={{ width: '100%', fontSize: 13 }}>
                  <tbody>
                    <tr><td className="muted" style={{ paddingRight: 12 }}>Pct</td><td>{typeof rs.discount.pct === 'number' ? pct(rs.discount.pct) : '—'}</td></tr>
                    <tr><td className="muted">Source</td><td>{rs.discount.source ?? '—'}</td></tr>
                    <tr><td className="muted">Scope</td><td>{rs.discount.scope ?? '—'}</td></tr>
                  </tbody>
                </table>
              </div>
            )}

            <div style={{ marginTop: 12 }}>
              <h4 style={{ margin: '0 0 6px' }}>Client tier</h4>
              {rs.clientTier == null
                ? <p className="muted" style={{ margin: 0 }}>No tier</p>
                : (
                  <table style={{ width: '100%', fontSize: 13 }}>
                    <tbody>
                      <tr><td className="muted" style={{ paddingRight: 12 }}>Name</td><td>{rs.clientTier.name ?? '—'}</td></tr>
                      <tr><td className="muted">Preferred freight</td><td>{rs.clientTier.preferredFreight ?? '—'}</td></tr>
                      <tr><td className="muted">Default discount</td><td>{typeof rs.clientTier.defaultDiscountPct === 'number' ? pct(rs.clientTier.defaultDiscountPct) : '—'}</td></tr>
                    </tbody>
                  </table>
                )}
            </div>

            {rs.anomalyRules && rs.anomalyRules.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <h4 style={{ margin: '0 0 6px' }}>Anomaly rules</h4>
                <table style={{ width: '100%', fontSize: 13 }}>
                  <thead>
                    <tr><th style={{ textAlign: 'left' }}>Rule</th><th style={{ textAlign: 'left' }}>Severity</th><th style={{ textAlign: 'left' }}>Enabled</th><th style={{ textAlign: 'left' }}>Param</th></tr>
                  </thead>
                  <tbody>
                    {rs.anomalyRules.map((r, i) => (
                      <tr key={r.key ?? i}>
                        <td>{r.label ?? r.key ?? '—'}</td>
                        <td style={{ color: r.severity === 'block' ? 'var(--danger)' : r.severity === 'warn' ? 'var(--warn, #d97706)' : undefined }}>{r.severity ?? '—'}</td>
                        <td>{r.enabled ? '✓' : '✗'}</td>
                        <td>{r.paramNum ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {rs.manufacturerPriorities && rs.manufacturerPriorities.length > 0 && (
              <div style={{ marginTop: 12 }}>
                <h4 style={{ margin: '0 0 6px' }}>Manufacturer priorities</h4>
                <table style={{ width: '100%', fontSize: 13 }}>
                  <thead>
                    <tr><th style={{ textAlign: 'left' }}>Manufacturer</th><th style={{ textAlign: 'left' }}>Priority</th></tr>
                  </thead>
                  <tbody>
                    {[...rs.manufacturerPriorities]
                      .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
                      .map((m, i) => (
                        <tr key={m.name ?? i}><td>{m.name ?? '—'}</td><td>{m.priority ?? '—'}</td></tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

// One field-level difference between two version snapshots. `from`/`to` is null when the
// path exists in only one snapshot (a field/screen added or removed structurally).
interface DiffEntry { path: string; from: unknown | null; to: unknown | null }

interface ValidationFinding { rule: string; severity: 'error' | 'warning' | 'cannot_evaluate'; message: string }
interface AnomalyFinding { rule: string; severity: 'error' | 'warning' | 'info'; message: string; screenId?: string }
interface QuoteValidation {
  canFinalise: boolean;
  counts: { error: number; warning: number; cannotEvaluate: number };
  screens: Array<{ screenId: string; screenName: string; findings: ValidationFinding[] }>;
  anomalies: AnomalyFinding[];
}

interface PriceLine {
  id: string; label: string; category: string | null; qty: number;
  cost: string | null; sell: string | null;
  // V2 — per-line discount fraction 0..1 (null when none) + the effective (post-discount) sell.
  discountPct: number | null; effectiveSell: string;
}
interface PriceSection {
  type: 'led' | 'lcd' | 'licence'; name: string; screenId?: string; lines: PriceLine[]; total: string;
  overridden?: boolean; targetId?: string; computedTotal?: string;
  /** Feedback #44 — fixed $ element adjustments (LED: per unit; LCD: whole screen). */
  adjustments?: Record<string, number>;
  /** Feedback #45 — this screen's margin (fraction 0..1); admin only, else null/absent. */
  margin?: string | null;
}

/**
 * Feedback #45 — a screen's own margin as a small pill ("Margin 31.2%"), red under the floor.
 * Renders nothing when the margin isn't returned (non-admin roles never see cost-derived figures).
 */
function ScreenMarginPill({ margin, floor }: { margin?: string | null; floor?: number | null }) {
  if (margin == null) return null;
  const m = Number(margin);
  const below = floor != null && m < floor;
  return (
    <span
      className="pill"
      title={`This screen's margin (before any quote-level discount)${below ? ' — below the margin floor' : ''}`}
      style={below ? { background: 'var(--danger-bg, #fee2e2)', color: 'var(--danger, #dc2626)' } : undefined}
    >
      Margin {(m * 100).toFixed(1)}%
    </span>
  );
}
interface OverrideSummary {
  id: string; targetType: string; targetId: string | null; fieldName: string;
  originalValue: string; overrideValue: string; reason: string | null;
  createdBy: { id: string; name: string } | null; createdAt: string;
}
interface OverrideResult { override: OverrideSummary; warning: string | null }
// (PriceResult is declared above, near ScreenBreakdownTable, and reused by ReviewStep.)

// Two-stage Review & Approval (T1 / BR-001). A review is a reviewer's decision at one stage,
// recorded against the revision (lockVersion) it was signed off on; history is preserved.
interface Review {
  id: string;
  stage: 'technical' | 'commercial';
  decision: 'approved' | 'rejected';
  lockVersion: number;
  comment: string | null;
  reviewer: { id: string; name: string } | null;
  createdAt: string;
}

function ReviewStep({ quote, onChange }: { quote: Quote; onChange: () => Promise<void> }) {
  const [hideZeros, toggleZeros] = useSuppressZeros(); // #69
  const [busy, setBusy] = useState(false);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [bom, setBom] = useState<BomScreen[] | null>(null);
  const [summary, setSummary] = useState<Record<string, unknown> | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  // Version diff (P1-04.2/.4): A = from, B = to.
  const [diffA, setDiffA] = useState<number | null>(null);
  const [diffB, setDiffB] = useState<number | null>(null);
  const [diff, setDiff] = useState<DiffEntry[] | null>(null);
  const [diffPair, setDiffPair] = useState<{ a: number; b: number } | null>(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  // View a single version's full captured rule-set + contents (read-only modal).
  const [versionView, setVersionView] = useState<VersionView | null>(null);
  const [versionViewBusy, setVersionViewBusy] = useState<number | null>(null);
  const [versionViewError, setVersionViewError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [validation, setValidation] = useState<QuoteValidation | null>(null);
  // Two-stage Review & Approval (T1): history + per-stage comment drafts + busy flag.
  const [reviews, setReviews] = useState<Review[]>([]);
  const [reviewComment, setReviewComment] = useState<{ technical: string; commercial: string }>({ technical: '', commercial: '' });
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [price, setPrice] = useState<PriceResult | null>(null);
  const [pricing, setPricing] = useState(false);
  const [priceError, setPriceError] = useState<string | null>(null);
  // Manual price overrides (P1-17): which screen is being edited + its draft value + last warning.
  const [editOverride, setEditOverride] = useState<string | null>(null);
  const [overrideDraft, setOverrideDraft] = useState('');
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideWarning, setOverrideWarning] = useState<string | null>(null);
  const [overrideBusy, setOverrideBusy] = useState(false);
  const role = getRole();
  const isAdmin = role === 'admin';
  // Same roles the API lets price a quote (write: admin, sales, director, manager). Cost / margin stay admin-only.
  const canPrice = role !== 'viewer';
  const canWrite = role !== 'viewer';

  // ── Discount override (set HERE, at the end, once the final figure is known) ────────────────────
  // Moved out of the Details step: discounting before any screens exist meant conceding margin
  // against a zero total. The guardrail moved with it — a manager note above the threshold, and a
  // hard cap for non-admins (admins may exceed it; the server audits the override).
  const [discPctInput, setDiscPctInput] = useState(
    quote.discountPct != null && quote.discountPct !== '' ? String(Number(quote.discountPct) * 100) : '',
  );
  const [discNote, setDiscNote] = useState(quote.discountNote ?? '');
  // Scope is no longer offered: a quote discount is always a one-off up-front concession. The API
  // still supports `recurring` (see u5.test.ts) — the UI simply never elects it, and pins every save
  // to `one_off` so the card's wording is always true of what was stored.
  const discScope = 'one_off' as const;
  const [discCapPct, setDiscCapPct] = useState(12);
  const [discNoteThreshold, setDiscNoteThreshold] = useState(5);
  const [discBusy, setDiscBusy] = useState(false);
  const [discErr, setDiscErr] = useState<string | null>(null);
  const [discSavedAt, setDiscSavedAt] = useState<string | null>(null);

  useEffect(() => {
    api<{ capPct: number; noteThresholdPct: number }>('/quotes/discount-policy')
      .then((p) => {
        setDiscCapPct(Math.round(p.capPct * 1000) / 10);
        setDiscNoteThreshold(Math.round(p.noteThresholdPct * 1000) / 10);
      })
      .catch(() => undefined); // non-fatal: the defaults above still guard the input
  }, []);

  // Re-sync the draft from the server whenever the quote advances (our own save, or a change made
  // elsewhere). The step is never unmounted between saves, so without this the inputs would go stale.
  useEffect(() => {
    setDiscPctInput(
      quote.discountPct != null && quote.discountPct !== '' ? String(Number(quote.discountPct) * 100) : '',
    );
    setDiscNote(quote.discountNote ?? '');
  }, [quote.lockVersion, quote.discountPct, quote.discountNote]);

  const discNum = discPctInput.trim() === '' ? null : Number(discPctInput);
  const discNeedsNote = discNum != null && discNum > discNoteThreshold && !discNote.trim();
  const discOverCapNow = discNum != null && discNum > discCapPct;
  const discBlocked = discNeedsNote || (discOverCapNow && !isAdmin);
  const discDirty =
    discPctInput !== (quote.discountPct != null && quote.discountPct !== '' ? String(Number(quote.discountPct) * 100) : '') ||
    discNote !== (quote.discountNote ?? '') ||
    quote.discountScope === 'recurring'; // a legacy recurring quote is dirty until pinned back

  // Non-admins are clamped to the cap as they type; admins may exceed it (warned, then audited).
  const onDiscChange = (raw: string) => {
    if (!isAdmin && raw.trim() !== '' && Number(raw) > discCapPct) { setDiscPctInput(String(discCapPct)); return; }
    setDiscPctInput(raw);
    setMarginInput('');
    setMarginMsg(null);
  };

  // ── Target margin % ⇄ discount % (admin — margin derives from cost, BR-081) ──
  // Enter the margin you want; the discount that delivers it is filled in (all the discount rules
  // above still apply to it). margin = (sell × (1 − d) − cost) / (sell × (1 − d))
  //   ⇒ d = 1 − cost / (sell × (1 − margin)).
  // A discount only lowers the price, so a margin above the undiscounted one can't be reached here.
  const marginBasis = price?.totals.marginBasis ?? null;
  const basisCost = marginBasis ? Number(marginBasis.cost) : 0;
  const basisSell = marginBasis ? Number(marginBasis.sellBeforeDiscount) : 0;
  const marginAtDiscount = (discPct: number): number | null => {
    const sell = basisSell * (1 - discPct / 100);
    return marginBasis && sell > 0 ? ((sell - basisCost) / sell) * 100 : null;
  };
  const [marginInput, setMarginInput] = useState('');
  const [marginMsg, setMarginMsg] = useState<string | null>(null);
  const onMarginChange = (raw: string) => {
    setMarginInput(raw);
    setMarginMsg(null);
    if (!marginBasis || raw.trim() === '' || basisSell <= 0) return;
    const m = Number(raw) / 100;
    if (!Number.isFinite(m) || m >= 1) { setMarginMsg('Margin must be below 100%.'); return; }
    const d = 1 - basisCost / (basisSell * (1 - m));
    const maxMargin = marginAtDiscount(0);
    if (d < 0) {
      setMarginMsg(
        `That's above the margin with no discount (${maxMargin?.toFixed(1)}%). A discount can only lower the price — use Override price to raise it.`,
      );
      return;
    }
    const pct = String(Math.round(d * 10000) / 100);
    if (!isAdmin && Number(pct) > discCapPct) setMarginMsg(`Needs a ${pct}% discount — above the ${discCapPct}% cap.`);
    if (!isAdmin && Number(pct) > discCapPct) setDiscPctInput(String(discCapPct));
    else setDiscPctInput(pct);
  };
  const resultingMargin = marginAtDiscount(discNum ?? 0);

  const saveDiscount = async () => {
    setDiscBusy(true);
    setDiscErr(null);
    try {
      await api(`/quotes/${quote.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          discountPct: discPctInput.trim() === '' ? null : Number(discPctInput) / 100,
          discountNote: discNote.trim() ? discNote.trim() : null,
          discountScope: discScope,
          expectedVersion: quote.lockVersion,
        }),
      });
      await onChange(); // refetch → totals reflect the discount, and the sync effect above re-seeds.
      setDiscSavedAt(new Date().toLocaleTimeString());
    } catch (e) {
      if (e instanceof ApiError && e.code === 'conflict') {
        await onChange();
        setDiscErr('Quote changed elsewhere — reloaded. Re-apply the discount.');
      } else setDiscErr(e instanceof Error ? e.message : 'Could not save the discount');
    } finally {
      setDiscBusy(false);
    }
  };

  // Editable proposal text (P1-18.2): three textareas, one line per item, pre-filled from the API.
  const [assumptionsText, setAssumptionsText] = useState('');
  const [exclusionsText, setExclusionsText] = useState('');
  const [termsText, setTermsText] = useState('');
  const [termsSaving, setTermsSaving] = useState(false);
  const [termsSaved, setTermsSaved] = useState(false);
  const [termsError, setTermsError] = useState<string | null>(null);

  // Assumptions & risks register (T4): assumptions reuse `assumptionsText` above; risks are an
  // editable table here. High-severity risks are highlighted; flows into the proposal PDF + PM handoff.
  const [risks, setRisks] = useState<Risk[]>([]);
  const [risksSaving, setRisksSaving] = useState(false);
  const [risksSaved, setRisksSaved] = useState(false);
  const [risksError, setRisksError] = useState<string | null>(null);

  // Per-job documents + re-run (P1-19e).
  const [docs, setDocs] = useState<QuoteDoc[]>([]);
  const [uploading, setUploading] = useState(false);
  const [docError, setDocError] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const [rerunNote, setRerunNote] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadTerms = useCallback(() => {
    api<Array<{ kind: 'assumption' | 'exclusion' | 'term'; text: string }>>(`/quotes/${quote.id}/terms`)
      .then((rows) => {
        const byKind = (k: string) => rows.filter((r) => r.kind === k).map((r) => r.text).join('\n');
        setAssumptionsText(byKind('assumption'));
        setExclusionsText(byKind('exclusion'));
        setTermsText(byKind('term'));
      })
      .catch(() => setTermsError('Could not load proposal text'));
  }, [quote.id]);

  const saveTerms = async () => {
    setTermsSaving(true);
    setTermsError(null);
    setTermsSaved(false);
    const split = (s: string) => s.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    const terms = [
      ...split(assumptionsText).map((text) => ({ kind: 'assumption' as const, text })),
      ...split(exclusionsText).map((text) => ({ kind: 'exclusion' as const, text })),
      ...split(termsText).map((text) => ({ kind: 'term' as const, text })),
    ];
    try {
      await api(`/quotes/${quote.id}/terms`, { method: 'PUT', body: JSON.stringify({ terms }) });
      setTermsSaved(true);
      loadAudit();
    } catch (e) {
      setTermsError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setTermsSaving(false);
    }
  };

  const loadRisks = useCallback(() => {
    api<Risk[]>(`/quotes/${quote.id}/risks`)
      .then(setRisks)
      .catch(() => setRisksError('Could not load risks'));
  }, [quote.id]);

  const updateRisk = (i: number, patch: Partial<Risk>) => {
    setRisks((rs) => rs.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
    setRisksSaved(false);
  };
  const addRisk = () => {
    setRisks((rs) => [...rs, { category: 'technical', description: '', severity: 'medium', mitigation: '' }]);
    setRisksSaved(false);
  };
  const removeRisk = (i: number) => {
    setRisks((rs) => rs.filter((_, idx) => idx !== i));
    setRisksSaved(false);
  };

  const saveRisks = async () => {
    setRisksSaving(true);
    setRisksError(null);
    setRisksSaved(false);
    const payload = {
      risks: risks
        .filter((r) => r.description.trim().length > 0)
        .map((r) => ({
          category: r.category,
          description: r.description.trim(),
          severity: r.severity,
          mitigation: r.mitigation && r.mitigation.trim() ? r.mitigation.trim() : undefined,
        })),
    };
    try {
      await api(`/quotes/${quote.id}/risks`, { method: 'PUT', body: JSON.stringify(payload) });
      setRisksSaved(true);
      loadRisks();
      loadAudit();
    } catch (e) {
      setRisksError(e instanceof Error ? e.message : 'Save failed');
    } finally {
      setRisksSaving(false);
    }
  };

  const loadPrice = async () => {
    setPricing(true);
    setPriceError(null);
    try {
      setPrice(await api<PriceResult>(`/quotes/${quote.id}/price`, { method: 'POST' }));
    } catch (e) {
      setPriceError(e instanceof Error ? e.message : 'Pricing failed');
    } finally {
      setPricing(false);
    }
  };

  // Feedback #68 — show the screens summary straight away on Review (no click needed).
  useEffect(() => {
    if (canPrice) void loadPrice();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Feedback #44 — set / clear a fixed $ adjustment on one element of a screen, then re-price.
  const adjustElement = async (type: 'led' | 'lcd', screenId: string, key: string, value: number | null) => {
    await api(`/quotes/${quote.id}/${type}-screens/${screenId}/adjustments`, {
      method: 'PUT',
      body: JSON.stringify({ adjustments: { [key]: value } }),
    });
    await onChange();
    await loadPrice();
  };

  // ── Manual price overrides (P1-17.3) ──
  const overrideFor = (targetId?: string): OverrideSummary | undefined =>
    targetId ? price?.overrides?.find((o) => o.targetType === 'led_screen_price' && o.targetId === targetId) : undefined;

  const saveOverride = async (targetId: string) => {
    const value = Number(overrideDraft);
    if (!(Number.isFinite(value) && value >= 0)) {
      setOverrideWarning('Enter a non-negative number.');
      return;
    }
    setOverrideBusy(true);
    setOverrideWarning(null);
    try {
      const res = await api<OverrideResult>(`/quotes/${quote.id}/overrides`, {
        method: 'POST',
        body: JSON.stringify({ targetType: 'led_screen_price', targetId: Number(targetId), value, reason: overrideReason || undefined }),
      });
      setEditOverride(null);
      setOverrideReason('');
      setOverrideWarning(res.warning); // null clears; a below-floor warning shows.
      await loadPrice(); // re-price → refreshes sections + flags + totals.
      await onChange();  // refresh the parent quote (LED step totals).
    } catch (e) {
      setOverrideWarning(e instanceof Error ? e.message : 'Override failed');
    } finally {
      setOverrideBusy(false);
    }
  };

  const clearOverride = async (overrideId: string) => {
    setOverrideBusy(true);
    setOverrideWarning(null);
    try {
      await api(`/quotes/${quote.id}/overrides/${overrideId}`, { method: 'DELETE' });
      await loadPrice();
      await onChange();
    } catch (e) {
      setOverrideWarning(e instanceof Error ? e.message : 'Clear failed');
    } finally {
      setOverrideBusy(false);
    }
  };

  const loadAudit = useCallback(() => {
    api<Audit[]>(`/quotes/${quote.id}/audit`).then(setAudit);
  }, [quote.id]);
  const loadVersions = useCallback(() => {
    api<Version[]>(`/quotes/${quote.id}/versions`).then((vs) => {
      setVersions(vs);
      // Default the comparison to (previous → latest) when ≥2 versions exist, only if
      // the user hasn't picked a pair yet.
      setDiffA((cur) => {
        if (cur != null || vs.length < 2) return cur;
        const nums = vs.map((v) => v.revisionNo).sort((x, y) => x - y);
        return nums[nums.length - 2] ?? null;
      });
      setDiffB((cur) => {
        if (cur != null || vs.length < 2) return cur;
        const nums = vs.map((v) => v.revisionNo).sort((x, y) => x - y);
        return nums[nums.length - 1] ?? null;
      });
    });
  }, [quote.id]);
  const loadValidation = useCallback(() => {
    api<QuoteValidation>(`/quotes/${quote.id}/validate`).then(setValidation).catch(() => setValidation(null));
  }, [quote.id]);
  const loadDocs = useCallback(() => {
    api<QuoteDoc[]>(`/quotes/${quote.id}/documents`).then(setDocs).catch(() => setDocs([]));
  }, [quote.id]);
  const loadReviews = useCallback(() => {
    api<Review[]>(`/quotes/${quote.id}/reviews`).then(setReviews).catch(() => setReviews([]));
  }, [quote.id]);

  useEffect(() => {
    loadAudit();
    loadVersions();
    loadValidation();
    loadTerms();
    loadRisks();
    loadDocs();
    loadReviews();
  }, [loadAudit, loadVersions, loadValidation, loadTerms, loadRisks, loadDocs, loadReviews]);

  // Record a technical/commercial review decision (T1). Advances or kicks back the workflow server-side.
  const recordReview = async (stage: 'technical' | 'commercial', decision: 'approved' | 'rejected') => {
    setReviewBusy(true);
    setReviewError(null);
    try {
      await api(`/quotes/${quote.id}/reviews`, {
        method: 'POST',
        body: JSON.stringify({ stage, decision, comment: reviewComment[stage] || undefined }),
      });
      setReviewComment((p) => ({ ...p, [stage]: '' }));
      await onChange();
      loadReviews();
      loadAudit();
    } catch (e) {
      setReviewError(e instanceof Error ? e.message : 'Review failed');
    } finally {
      setReviewBusy(false);
    }
  };

  const uploadDoc = async (file: File) => {
    setUploading(true);
    setDocError(null);
    try {
      await uploadFile<QuoteDoc>(`/quotes/${quote.id}/documents`, file);
      loadDocs();
      loadAudit();
    } catch (e) {
      setDocError(e instanceof Error ? e.message : 'Upload failed');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const deleteDoc = async (docId: string) => {
    if (!window.confirm('Delete this document? This cannot be undone.')) return;
    setDocError(null);
    try {
      await api(`/quotes/${quote.id}/documents/${docId}`, { method: 'DELETE' });
      loadDocs();
      loadAudit();
    } catch (e) {
      setDocError(e instanceof Error ? e.message : 'Delete failed');
    }
  };

  const rerun = async () => {
    setRerunning(true);
    setRerunNote(null);
    try {
      const v = await api<Version>(`/quotes/${quote.id}/rerun`, { method: 'POST' });
      setRerunNote(`Re-ran — saved v${v.revisionNo}${v.label ? `: ${v.label}` : ''}`);
      await onChange();
      loadVersions();
      loadAudit();
      loadValidation();
    } catch (e) {
      setRerunNote(e instanceof Error ? e.message : 'Re-run failed');
    } finally {
      setRerunning(false);
    }
  };

  const fmtBytes = (n: number): string => {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  };

  const saveVersion = async () => {
    await api(`/quotes/${quote.id}/versions`, { method: 'POST', body: JSON.stringify({ label: `Saved ${new Date().toLocaleString()}` }) });
    loadVersions();
    loadAudit();
  };
  const viewVersion = async (rev: number) => {
    setVersionViewBusy(rev);
    setVersionViewError(null);
    try {
      const v = await api<VersionView>(`/quotes/${quote.id}/versions/${rev}`);
      setVersionView(v);
    } catch (e) {
      setVersionViewError(e instanceof Error ? e.message : 'Could not load version');
    } finally {
      setVersionViewBusy(null);
    }
  };
  const rollback = async (rev: number) => {
    if (!window.confirm(`Roll back to version ${rev}? This creates a new version; history is preserved.`)) return;
    await api(`/quotes/${quote.id}/versions/${rev}/rollback`, { method: 'POST' });
    await onChange();
    loadVersions();
    loadAudit();
  };

  const compareVersions = async () => {
    if (diffA == null || diffB == null || diffA === diffB) return;
    setDiffBusy(true);
    setDiffError(null);
    setDiff(null);
    try {
      const rows = await api<DiffEntry[]>(`/quotes/${quote.id}/versions/diff?a=${diffA}&b=${diffB}`);
      setDiff(rows);
      setDiffPair({ a: diffA, b: diffB });
    } catch (e) {
      setDiffError(e instanceof Error ? e.message : 'Compare failed');
    } finally {
      setDiffBusy(false);
    }
  };

  const recompute = async () => {
    setBusy(true);
    try {
      await api(`/quotes/${quote.id}/recompute`, { method: 'POST' });
      await onChange();
      loadAudit();
      loadValidation();
    } finally {
      setBusy(false);
    }
  };

  const setStatus = async (status: string) => {
    setStatusError(null);
    try {
      await api(`/quotes/${quote.id}/status`, { method: 'POST', body: JSON.stringify({ status }) });
      await onChange();
      loadAudit();
      loadValidation();
    } catch (e) {
      // Surfaces the margin-guardrail block, etc.
      setStatusError(e instanceof Error ? e.message : 'Status change failed');
    }
  };

  const cur = quote.currency?.code ?? '';

  // Compact, readable string for a snapshot value; null/undefined → "—" (rendered muted).
  const fmtVal = (v: unknown, path?: string): string => {
    if (v === null || v === undefined) return '—';
    if (typeof v === 'object') return jsonWholeDollars(v);
    return String(wholeIfMoney(path?.split('.').pop(), v));
  };
  const vlabel = (v: Version) => `v${v.revisionNo} — ${v.label ?? new Date(v.createdAt).toLocaleString()}`;
  const versionOpts = versions.map((v) => ({ value: String(v.revisionNo), label: vlabel(v) }));
  const canCompare = versions.length >= 2 && diffA != null && diffB != null && diffA !== diffB;

  return (
    <div>
      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Totals">Totals</h3>
          <button className="primary" onClick={recompute} disabled={busy}>
            {busy ? 'Recomputing…' : '↻ Recompute'}
          </button>
        </div>
        <div className="totals">
          <div className="stat"><div className="label">Equipment</div><div className="value">{cur} {dollars(quote.totalEquipment)}</div></div>
          <div className="stat"><div className="label">Services</div><div className="value">{cur} {dollars(quote.totalServices)}</div></div>
          <div className="stat"><div className="label">Recurring / yr</div><div className="value">{cur} {dollars(quote.totalRecurring)}</div></div>
          <div className="stat"><div className="label">Grand total</div><div className="value">{cur} {dollars(quote.grandTotal)}</div></div>
        </div>
      </div>

      {/* Discount override — deliberately placed directly beneath the totals: it is applied at the end
          of the process, once the final figure has been reviewed or the customer has come back. */}
      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Discount override">Discount override</h3>
          {discSavedAt && !discDirty && <span className="muted">✓ Saved {discSavedAt}</span>}
        </div>
        {!canWrite ? (
          <p className="muted" style={{ marginTop: 8 }}>
            Read-only role — the discount is{' '}
            {quote.discountPct != null && quote.discountPct !== ''
              ? `${Number(quote.discountPct) * 100}%`
              : 'the client/system default'}.
          </p>
        ) : (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              Applied as a one-off concession to the up-front total above. Leave blank to inherit the
              client/tier/system default.
            </p>
            <div className="grid3">
              <div>
                <label>Discount (%)</label>
                <input
                  type="number"
                  min={0}
                  max={isAdmin ? 99 : discCapPct}
                  step="0.5"
                  value={discPctInput}
                  onChange={(e) => onDiscChange(e.target.value)}
                  placeholder="(default)"
                />
                <p
                  className="muted"
                  style={{ margin: '4px 0 0', fontSize: 12, color: discOverCapNow && !isAdmin ? 'var(--danger, #dc2626)' : undefined }}
                >
                  {discOverCapNow && !isAdmin
                    ? `Exceeds the ${discCapPct}% cap — admin approval required.`
                    : `Cap ${discCapPct}%. Above ${discNoteThreshold}% requires a manager note.`}
                </p>
              </div>
              {isAdmin && (
                <div>
                  <label title="Type the margin you want; the discount that gives it is filled in for you">Target margin (%)</label>
                  {marginBasis ? (
                    <>
                      <input
                        type="number"
                        min={0}
                        max={99}
                        step="0.5"
                        value={marginInput}
                        onChange={(e) => onMarginChange(e.target.value)}
                        placeholder={resultingMargin != null ? resultingMargin.toFixed(1) : ''}
                      />
                      <p className="muted" style={{ margin: '4px 0 0', fontSize: 12, color: marginMsg ? 'var(--danger, #dc2626)' : undefined }}>
                        {marginMsg ??
                          (resultingMargin != null
                            ? `Margin at this discount: ${resultingMargin.toFixed(1)}% (no discount: ${marginAtDiscount(0)?.toFixed(1)}%). Type a margin to work out the discount.`
                            : 'No priced screens yet.')}
                      </p>
                    </>
                  ) : (
                    <button className="ghost" onClick={loadPrice} disabled={pricing}>
                      {pricing ? 'Loading…' : 'Show margin'}
                    </button>
                  )}
                </div>
              )}
              <div>
                <label title="One-off: comes off the upfront total. Recurring: comes off the yearly licences">Discount applies to</label>
                {/* One-off is the only scope offered. The control stays so the quote still states
                    what the discount applies to; the "recurring" option was withdrawn. The API can
                    still express it (see u5.test.ts) — the wizard just never elects it. */}
                <select value={discScope} onChange={() => undefined}>
                  <option value="one_off">One-off (upfront)</option>
                </select>
              </div>
            </div>

            {/* Admin over-cap: a visible warning, not a hard stop, so it can't happen by accident. */}
            {isAdmin && discOverCapNow && (
              <div
                style={{
                  marginTop: 10,
                  padding: '8px 12px',
                  borderRadius: 6,
                  border: '1px solid #f59e0b',
                  background: 'rgba(245,158,11,0.12)',
                  color: '#f59e0b',
                  fontSize: 13,
                }}
              >
                ⚠ This discount ({discNum}%) exceeds the {discCapPct}% cap. You can proceed as an admin, but the
                override will be recorded in the audit log
                {discNum != null && discNum > discNoteThreshold ? ' (a manager note is required)' : ''}.
              </div>
            )}

            {discNum != null && discNum > discNoteThreshold && (
              <div style={{ marginTop: 8 }}>
                <label>
                  Manager note (required for discounts above {discNoteThreshold}%)
                  {discNeedsNote && <span style={{ color: 'var(--danger, #dc2626)' }}> *</span>}
                </label>
                <textarea
                  value={discNote}
                  onChange={(e) => setDiscNote(e.target.value)}
                  rows={2}
                  style={{
                    width: '100%',
                    fontFamily: 'inherit',
                    fontSize: 13,
                    padding: 8,
                    boxSizing: 'border-box',
                    borderColor: discNeedsNote ? 'var(--danger, #dc2626)' : undefined,
                  }}
                  placeholder="Justification for the discount (e.g. strategic account, competitive tender)…"
                />
              </div>
            )}

            {discErr && <div className="error" style={{ marginTop: 10 }}>{discErr}</div>}

            <div className="step-actions">
              <button className="primary" onClick={saveDiscount} disabled={discBusy || discBlocked || !discDirty}>
                {discBusy ? 'Applying…' : 'Apply discount'}
              </button>
              {discBlocked && (
                <span className="muted" style={{ color: 'var(--danger, #dc2626)', alignSelf: 'center' }}>
                  {discNeedsNote
                    ? `Add a manager note (discount above ${discNoteThreshold}%).`
                    : `Discount exceeds the ${discCapPct}% cap.`}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Itemised price">Itemised price</h3>
          {price && <SuppressZerosToggle on={hideZeros} onToggle={toggleZeros} hidden={0} />}
          <button
            className="primary"
            onClick={loadPrice}
            disabled={!canPrice || pricing}
            title={canPrice ? undefined : 'Viewers cannot price a quote'}
          >
            {pricing ? 'Pricing…' : '＄ Itemise price'}
          </button>
        </div>
        {!canPrice && (
          <p className="muted" style={{ marginTop: 8 }}>Read-only role — pricing is unavailable.</p>
        )}
        {priceError && <div className="error" style={{ marginTop: 10 }}>{priceError}</div>}
        {price && (
          <div style={{ marginTop: 14 }}>
            {!price.costVisible && (
              <p className="muted" style={{ marginTop: 0 }}>Cost hidden for your role.</p>
            )}
            {price.breakdown && (
              <BreakdownByType
                breakdown={price.breakdown} cur={cur} costVisible={price.costVisible}
                sections={price.sections}
                onAdjust={canWrite ? adjustElement : undefined}
              />
            )}
            {overrideWarning && <div className="error" style={{ marginTop: 10 }}>⚠️ {overrideWarning}</div>}
            {price.sections.length === 0 && <p className="muted">No priced lines yet.</p>}
            {price.sections.map((sec, si) => {
              const ov = overrideFor(sec.targetId);
              const editable = sec.type === 'led' && sec.targetId && canWrite;
              return (
              <div key={si} style={{ marginBottom: 14 }}>
                <div className="topbar">
                  <b>
                    {sec.name} <span className="muted">· {sec.type.toUpperCase()}</span>
                    {sec.overridden && ov && (
                      <span
                        className="pill"
                        style={{ marginLeft: 8, background: 'var(--warn-bg, #fef3c7)', color: 'var(--warn-fg, #92400e)' }}
                        title={`Override: computed ${cur} ${dollars(ov.originalValue)} → ${cur} ${dollars(ov.overrideValue)}\nBy ${ov.createdBy?.name ?? 'unknown'}${ov.reason ? `\nReason: ${ov.reason}` : ''}`}
                      >
                        🚩 Overridden
                      </span>
                    )}
                  </b>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {sec.overridden && sec.computedTotal && (
                      <span className="muted" style={{ textDecoration: 'line-through' }}>
                        {cur} {dollars(sec.computedTotal)}
                      </span>
                    )}
                    <span>{cur} {dollars(sec.total)}</span>
                    <ScreenMarginPill margin={sec.margin} floor={price.totals.marginFloor} />
                    {editable && editOverride !== sec.targetId && (
                      <button
                        className="ghost"
                        onClick={() => { setEditOverride(sec.targetId!); setOverrideDraft(sec.total); setOverrideReason(ov?.reason ?? ''); setOverrideWarning(null); }}
                      >
                        {sec.overridden ? 'Edit override' : 'Override price'}
                      </button>
                    )}
                    {sec.overridden && ov && canWrite && (
                      <button className="danger" disabled={overrideBusy} onClick={() => clearOverride(ov.id)}>Clear</button>
                    )}
                  </span>
                </div>
                {editable && editOverride === sec.targetId && (
                  <div className="list-row" style={{ alignItems: 'center', gap: 8, marginTop: 6 }}>
                    <label className="muted" style={{ display: 'flex', alignItems: 'center', gap: 4, margin: 0 }}>
                      Sell price ({cur})
                      <input type="number" min={0} step="0.01" value={overrideDraft} style={{ width: 120 }}
                        onChange={(e) => setOverrideDraft(e.target.value)} />
                    </label>
                    <input type="text" placeholder="Reason (optional)" value={overrideReason} style={{ flex: 1, minWidth: 160 }}
                      onChange={(e) => setOverrideReason(e.target.value)} />
                    <button className="primary" disabled={overrideBusy} onClick={() => saveOverride(sec.targetId!)}>
                      {overrideBusy ? 'Saving…' : 'Apply'}
                    </button>
                    <button className="ghost" disabled={overrideBusy} onClick={() => { setEditOverride(null); setOverrideWarning(null); }}>Cancel</button>
                  </div>
                )}
                <div className="table-wrap" style={{ marginTop: 6 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Label</th><th>Category</th><th className="cell-num">Qty</th>
                        {price.costVisible && <th className="cell-num">Cost</th>}
                        <th className="cell-num">Sell</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(hideZeros ? sec.lines.filter((l) => !isZeroLine(l)) : sec.lines).map((l, li) => (
                        <tr key={li}>
                          <td>{l.label}</td>
                          <td className="muted">{l.category ?? '—'}</td>
                          <td className="cell-num">{l.qty}</td>
                          {price.costVisible && (
                            <td className="cell-num">{cur} {dollars(l.cost ?? 0)}</td>
                          )}
                          <td className="cell-num">{cur} {dollars(l.sell ?? 0)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              );
            })}
            {price.licences.length > 0 && (
              <div style={{ marginBottom: 14 }}>
                <b>Licences</b>
                <div className="table-wrap" style={{ marginTop: 6 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Screen type</th><th>Tier</th><th className="cell-num">Qty</th>
                        <th>Interactive</th><th className="cell-num">Annual</th>
                      </tr>
                    </thead>
                    <tbody>
                      {price.licences.map((l, li) => (
                        <tr key={li}>
                          <td>{l.screenType}</td>
                          <td className="muted">{l.tier}</td>
                          <td className="cell-num">{l.qty}</td>
                          <td>{l.isInteractive ? 'Yes' : 'No'}</td>
                          <td className="cell-num">{cur} {dollars(l.annual)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
            <div className="totals">
              <div className="stat"><div className="label">Equipment</div><div className="value">{cur} {dollars(price.totals.equipment)}</div></div>
              <div className="stat"><div className="label">Services</div><div className="value">{cur} {dollars(price.totals.services)}</div></div>
              <div className="stat"><div className="label">Recurring / yr</div><div className="value">{cur} {dollars(price.totals.recurring)}</div></div>
              {price.discount && price.discount.pct > 0 && (
                <div className="stat">
                  <div className="label">
                    Discount ({(price.discount.pct * 100).toFixed(price.discount.pct * 100 % 1 ? 1 : 0)}% · {price.discount.scope === 'recurring' ? 'per renewal' : 'one-off'})
                  </div>
                  <div className="value" style={{ color: 'var(--danger, #dc2626)' }}>
                    − {cur} {dollars(price.discount.amount)}
                  </div>
                </div>
              )}
              <div className="stat"><div className="label">Grand total</div><div className="value">{cur} {dollars(price.totals.grandTotal)}</div></div>
              {price.totals.margin != null && (() => {
                const margin = Number(price.totals.margin);
                const floor = price.totals.marginFloor;
                const below = floor != null && margin < floor;
                return (
                  <>
                    <div className="stat">
                      <div className="label">Margin</div>
                      <div className="value" style={below ? { color: 'var(--danger, #dc2626)' } : undefined}>
                        {(margin * 100).toFixed(1)}%{below ? ' ⛔' : ''}
                      </div>
                    </div>
                    {floor != null && (
                      <div className="stat"><div className="label">Margin floor</div><div className="value">{(floor * 100).toFixed(1)}%</div></div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Documents">Documents</h3>
        <div className="row-actions">
          <button onClick={() => downloadFile(`/quotes/${quote.id}/export.pdf`, `quote-${quote.jobReference}.pdf`)}>
            ⬇ Proposal PDF
          </button>
          <button onClick={() => api<BomScreen[]>(`/quotes/${quote.id}/bom`).then(setBom)}>📦 BOM / PI</button>
          <button onClick={() => api<Record<string, unknown>>(`/quotes/${quote.id}/solution-summary`).then(setSummary)}>
            📋 Solution summary
          </button>
          <button onClick={() => downloadFile(`/quotes/${quote.id}/pm-handoff`, `pm-handoff-${quote.jobReference}.json`)}>
            ⬇ PM handoff
          </button>
        </div>
        {bom && (
          <div style={{ marginTop: 14 }}>
            {bom.map((s) => (
              <div key={s.screenId} style={{ marginBottom: 12 }}>
                <b>{s.description}</b>
                <div className="table-wrap" style={{ marginTop: 6 }}>
                  <table>
                    <thead><tr><th>Component</th><th>Type</th><th className="cell-num">Qty</th></tr></thead>
                    <tbody>
                      {s.components.map((c, i) => (
                        <tr key={i}><td>{c.name}</td><td className="muted">{c.type}</td><td className="cell-num">{c.qty}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {s.adjustments && Object.keys(s.adjustments).length > 0 && (
                  <p className="muted" style={{ margin: '4px 0 0', fontSize: 12 }}>
                    Price adjustments (per screen):{' '}
                    {Object.entries(s.adjustments)
                      .map(([k, v]) => `${k} ${v < 0 ? '−' : '+'}$${dollars(Math.abs(v))}`)
                      .join(', ')}
                  </p>
                )}
              </div>
            ))}
          </div>
        )}
        {summary && (
          <pre style={{ marginTop: 14, background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 12, overflowX: 'auto', fontSize: 12 }}>
            {jsonWholeDollars(summary, 2)}
          </pre>
        )}
      </div>

      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Files & re-run">Files &amp; re-run</h3>
          {canWrite && (
            <button className="primary" onClick={rerun} disabled={rerunning}>
              {rerunning ? 'Re-running…' : '↻ Re-run'}
            </button>
          )}
        </div>
        <p className="muted" style={{ marginTop: 0 }}>
          Attach supporting files (briefs, drawings, emails…) to this job. Re-run recomputes the quote
          from its current inputs and saves a new version with a change summary (P1-19e).
        </p>
        {canWrite && (
          <div className="row-actions" style={{ alignItems: 'center' }}>
            <input
              ref={fileInputRef}
              type="file"
              disabled={uploading}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void uploadDoc(f);
              }}
            />
            {uploading && <span className="muted">Uploading…</span>}
          </div>
        )}
        {docError && <div className="error" style={{ marginTop: 10 }}>{docError}</div>}
        {rerunNote && <div className="muted" style={{ marginTop: 10 }}>{rerunNote}</div>}
        {docs.length === 0 ? (
          <p className="muted" style={{ marginTop: 12 }}>No files uploaded yet.</p>
        ) : (
          <div className="table-wrap" style={{ marginTop: 12 }}>
            <table>
              <thead>
                <tr>
                  <th>Name</th><th className="cell-num">Version</th><th className="cell-num">Size</th>
                  <th>Uploaded by</th><th>When</th><th></th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id}>
                    <td>{d.originalName}</td>
                    <td className="cell-num">v{d.version}</td>
                    <td className="cell-num">{fmtBytes(d.sizeBytes)}</td>
                    <td className="muted">{d.uploadedBy?.name ?? '—'}</td>
                    <td className="muted">{new Date(d.createdAt).toLocaleString()}</td>
                    <td className="actions">
                      <button
                        className="ghost"
                        onClick={() => downloadFile(`/quotes/${quote.id}/documents/${d.id}/download`, d.originalName)}
                      >
                        ⬇ Download
                      </button>
                      {canWrite && (
                        <button className="danger" onClick={() => deleteDoc(d.id)}>Delete</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Proposal text">Proposal text</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          One item per line. This text flows into the proposal PDF and is captured in version
          snapshots. Empty groups fall back to the standard defaults in the PDF.
        </p>
        {([
          ['Assumptions', assumptionsText, setAssumptionsText] as const,
          ['Exclusions', exclusionsText, setExclusionsText] as const,
          ['Terms & conditions', termsText, setTermsText] as const,
        ]).map(([label, value, setter]) => (
          <div key={label} style={{ marginBottom: 12 }}>
            <label style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>{label}</label>
            <textarea
              value={value}
              onChange={(e) => {
                setter(e.target.value);
                setTermsSaved(false);
              }}
              disabled={!canWrite}
              rows={5}
              style={{ width: '100%', fontFamily: 'inherit', fontSize: 13, padding: 8, boxSizing: 'border-box' }}
              placeholder={canWrite ? 'One item per line…' : undefined}
            />
          </div>
        ))}
        {canWrite && (
          <div className="row-actions" style={{ alignItems: 'center' }}>
            <button className="primary" onClick={saveTerms} disabled={termsSaving}>
              {termsSaving ? 'Saving…' : 'Save proposal text'}
            </button>
            {termsSaved && <span style={{ color: 'var(--ok, #16a34a)' }}>✓ Saved</span>}
            {termsError && <span style={{ color: 'var(--danger, #dc2626)' }}>{termsError}</span>}
          </div>
        )}
      </div>

      <div className="card" style={{ borderLeft: '4px solid var(--accent, #6d6bf6)' }}>
        <h3 style={{ marginTop: 0 }} data-section="Assumptions & risks">Assumptions &amp; risks</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          Manual register highlighted before finalisation. Assumptions come from the proposal text
          above (Assumptions group); risks are captured here. Both flow into the proposal PDF and the
          PM handoff. High-severity risks are highlighted.
        </p>

        <label style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>Assumptions</label>
        {(() => {
          const items = assumptionsText.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
          return items.length > 0 ? (
            <ul style={{ marginTop: 0, paddingLeft: 18, fontSize: 13 }}>
              {items.map((a, i) => <li key={i}>{a}</li>)}
            </ul>
          ) : (
            <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>
              No assumptions captured — edit the Assumptions group in Proposal text above.
            </p>
          );
        })()}

        <label style={{ display: 'block', fontWeight: 600, margin: '14px 0 6px' }}>Risks</label>
        {risks.length === 0 && (
          <p className="muted" style={{ marginTop: 0, fontSize: 13 }}>No risks captured yet.</p>
        )}
        {risks.length > 0 && (
          <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ textAlign: 'left' }}>
                <th style={{ width: 120 }}>Category</th>
                <th>Description</th>
                <th style={{ width: 110 }}>Severity</th>
                <th>Mitigation</th>
                {canWrite && <th style={{ width: 32 }} />}
              </tr>
            </thead>
            <tbody>
              {risks.map((r, i) => {
                const high = r.severity === 'high';
                return (
                  <tr key={i} style={high ? { background: 'rgba(220,38,38,0.08)' } : undefined}>
                    <td>
                      <select value={r.category} disabled={!canWrite} onChange={(e) => updateRisk(i, { category: e.target.value as Risk['category'] })} style={{ width: '100%' }}>
                        <option value="technical">technical</option>
                        <option value="commercial">commercial</option>
                        <option value="delivery">delivery</option>
                      </select>
                    </td>
                    <td>
                      <input value={r.description} disabled={!canWrite} onChange={(e) => updateRisk(i, { description: e.target.value })} placeholder="Describe the risk…" style={{ width: '100%' }} />
                    </td>
                    <td>
                      <select
                        value={r.severity}
                        disabled={!canWrite}
                        onChange={(e) => updateRisk(i, { severity: e.target.value as Risk['severity'] })}
                        style={{ width: '100%', fontWeight: high ? 700 : 400, color: high ? 'var(--danger, #dc2626)' : undefined }}
                      >
                        <option value="low">low</option>
                        <option value="medium">medium</option>
                        <option value="high">high</option>
                      </select>
                    </td>
                    <td>
                      <input value={r.mitigation ?? ''} disabled={!canWrite} onChange={(e) => updateRisk(i, { mitigation: e.target.value })} placeholder="(optional)" style={{ width: '100%' }} />
                    </td>
                    {canWrite && (
                      <td>
                        <button className="danger" onClick={() => removeRisk(i)} title="Remove risk">✕</button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {canWrite && (
          <div className="row-actions" style={{ alignItems: 'center', marginTop: 10 }}>
            <button onClick={addRisk}>+ Add risk</button>
            <button className="primary" onClick={saveRisks} disabled={risksSaving}>
              {risksSaving ? 'Saving…' : 'Save risks'}
            </button>
            {risksSaved && <span style={{ color: 'var(--ok, #16a34a)' }}>✓ Saved</span>}
            {risksError && <span style={{ color: 'var(--danger, #dc2626)' }}>{risksError}</span>}
          </div>
        )}
        {!canWrite && risksError && <div className="error" style={{ marginTop: 10 }}>{risksError}</div>}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Validation">Validation</h3>
        {!validation && <p className="muted">Checking…</p>}
        {validation && validation.screens.length === 0 && validation.anomalies.length === 0 && (
          <p className="muted">No LED screens to validate.</p>
        )}
        {validation && validation.screens.length > 0 && (
          <>
            <p className="muted" style={{ marginTop: 0 }}>
              {validation.counts.error} error(s) · {validation.counts.warning} warning(s) ·{' '}
              {validation.counts.cannotEvaluate} not yet evaluable
            </p>
            {validation.counts.error + validation.counts.warning + validation.counts.cannotEvaluate === 0 && (
              <p style={{ color: 'var(--ok, #16a34a)' }}>✓ No conflicts found — ready to finalise.</p>
            )}
            {validation.screens.map((s) =>
              s.findings.length === 0 ? null : (
                <div key={s.screenId} style={{ marginBottom: 10 }}>
                  <b>{s.screenName}</b>
                  {s.findings.map((f, i) => (
                    <div
                      key={i}
                      style={{
                        marginTop: 4,
                        fontSize: 13,
                        color:
                          f.severity === 'error'
                            ? 'var(--danger, #dc2626)'
                            : f.severity === 'warning'
                            ? 'var(--warn, #d97706)'
                            : 'var(--muted, #6b7280)',
                      }}
                    >
                      <span
                        title={
                          f.severity === 'error'
                            ? 'Error — blocks finalisation'
                            : f.severity === 'warning'
                              ? 'Warning — advisory, does not block'
                              : 'Cannot evaluate yet — needs more input'
                        }
                        style={{ cursor: 'help' }}
                      >
                        {f.severity === 'error' ? '⛔' : f.severity === 'warning' ? '⚠️' : 'ℹ️'}
                      </span>{' '}
                      <span className="muted">[{f.rule}]</span> {f.message}
                    </div>
                  ))}
                </div>
              ),
            )}
          </>
        )}
        {/* Z4 — configurable anomaly-rule findings (block → red / error, warn → amber / warning). */}
        {validation && validation.anomalies.length > 0 && (
          <div style={{ marginTop: 10 }}>
            <b>Anomaly rules</b>
            {validation.anomalies.map((a, i) => (
              <div
                key={i}
                style={{
                  marginTop: 4,
                  fontSize: 13,
                  color:
                    a.severity === 'error'
                      ? 'var(--danger, #dc2626)'
                      : a.severity === 'info'
                        ? 'var(--muted, #6b7280)'
                        : 'var(--warn, #d97706)',
                }}
              >
                <span
                  title={
                    a.severity === 'error'
                      ? 'Block — prevents finalisation'
                      : a.severity === 'info'
                        ? 'Info — advisory, does not block'
                        : 'Warning — advisory, does not block'
                  }
                  style={{ cursor: 'help' }}
                >
                  {a.severity === 'error' ? '⛔' : a.severity === 'info' ? 'ℹ️' : '⚠️'}
                </span>{' '}
                <span className="muted">[{a.rule}]</span> {a.message}
              </div>
            ))}
          </div>
        )}
      </div>

      {(() => {
        // BR-001 gate: issuing requires an `approved` review at BOTH stages for the CURRENT revision.
        // A review only counts for the lockVersion it was signed off on (editing re-arms the gate).
        const approvedFor = (stage: 'technical' | 'commercial') =>
          reviews.some((r) => r.stage === stage && r.decision === 'approved' && r.lockVersion === quote.lockVersion);
        const techApproved = approvedFor('technical');
        const commApproved = approvedFor('commercial');
        const bothApproved = techApproved && commApproved;
        const stageBadge = (ok: boolean) => (
          <span className="pill" style={{ background: ok ? 'var(--ok, #dcfce7)' : 'var(--warn, #fef3c7)', color: ok ? '#166534' : '#92400e' }}>
            {ok ? '✓ approved' : 'pending'}
          </span>
        );
        const stagePanel = (stage: 'technical' | 'commercial', ok: boolean) => (
          <div style={{ flex: 1, minWidth: 240 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
              <b style={{ textTransform: 'capitalize' }}>{stage} review</b>
              {stageBadge(ok)}
            </div>
            {canWrite ? (
              <>
                <textarea
                  rows={2}
                  placeholder="Comment (optional)"
                  value={reviewComment[stage]}
                  onChange={(e) => setReviewComment((p) => ({ ...p, [stage]: e.target.value }))}
                  style={{ width: '100%' }}
                />
                <div className="row-actions" style={{ marginTop: 6 }}>
                  <button className="primary" disabled={reviewBusy} onClick={() => recordReview(stage, 'approved')}>Approve</button>
                  <button className="danger" disabled={reviewBusy} onClick={() => recordReview(stage, 'rejected')}>Reject</button>
                </div>
              </>
            ) : (
              <p className="muted" style={{ margin: 0 }}>Review actions are restricted to admin/sales.</p>
            )}
          </div>
        );
        return (
          <div className="card">
            <h3 style={{ marginTop: 0 }} data-section="Review & approval">Review &amp; approval</h3>
            <p className="muted" style={{ marginTop: 0 }}>
              BR-001: a quote must pass a technical review then a commercial review before it can be issued.
              Approvals count only for the current revision (v{quote.lockVersion}).
            </p>
            <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              {stagePanel('technical', techApproved)}
              {stagePanel('commercial', commApproved)}
            </div>
            {reviewError && <div className="error" style={{ marginTop: 10 }}>{reviewError}</div>}

            {reviews.length > 0 && (
              <div style={{ marginTop: 14 }}>
                <h4 style={{ margin: '0 0 6px' }}>Approval history</h4>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr><th>Stage</th><th>Decision</th><th>Reviewer</th><th>Revision</th><th>Comment</th><th>When</th></tr>
                    </thead>
                    <tbody>
                      {reviews.map((r) => (
                        <tr key={r.id}>
                          <td style={{ textTransform: 'capitalize' }}>{r.stage}</td>
                          <td style={{ color: r.decision === 'approved' ? '#166534' : 'var(--danger, #dc2626)' }}>{r.decision}</td>
                          <td>{r.reviewer?.name ?? '—'}</td>
                          <td>v{r.lockVersion}</td>
                          <td>{r.comment ?? '—'}</td>
                          <td className="muted">{new Date(r.createdAt).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <h3 style={{ margin: '18px 0 0' }} data-section="Workflow">Workflow</h3>
            <div className="row-actions">
              <button onClick={() => setStatus('in_review')}>Send to review</button>
              <button onClick={() => setStatus('technical_review')}>Start technical review</button>
              <button
                onClick={() => setStatus('approved')}
                disabled={!isAdmin && validation != null && !validation.canFinalise}
                title={!isAdmin && validation != null && !validation.canFinalise ? 'Resolve validation errors first' : undefined}
              >
                Approve
              </button>
              <button
                onClick={() => setStatus('issued')}
                disabled={!bothApproved || (!isAdmin && validation != null && !validation.canFinalise)}
                title={!bothApproved ? 'Both technical and commercial reviews must be approved for this revision before issuing (BR-001)' : (!isAdmin && validation != null && !validation.canFinalise ? 'Resolve validation errors first' : undefined)}
              >
                Issue
              </button>
            </div>
            {!bothApproved && (
              <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>
                Issuing is blocked until both reviews are approved for revision v{quote.lockVersion}
                {techApproved !== commApproved ? ` (still need ${techApproved ? 'commercial' : 'technical'} approval).` : '.'} This is absolute — admins cannot bypass human review (BR-001).
              </div>
            )}
            {validation != null && !validation.canFinalise && (
              <div className="muted" style={{ marginTop: 8, fontSize: 13 }}>
                {isAdmin
                  ? `${validation.counts.error} validation error(s) present — you may override as admin (the override is audited).`
                  : `Finalisation is blocked: ${validation.counts.error} validation error(s) must be resolved.`}
              </div>
            )}
            {statusError && <div className="error" style={{ marginTop: 10 }}>{statusError}</div>}
          </div>
        );
      })()}

      <div className="card">
        <div className="topbar">
          <h3 style={{ margin: 0 }} data-section="Versions">Versions</h3>
          <button className="primary" onClick={saveVersion}>＋ Save version</button>
        </div>
        {versions.length === 0 && <p className="muted">No saved versions yet.</p>}
        {versions.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>#</th><th>Label</th><th className="cell-num">Grand total</th><th>By</th><th></th></tr>
              </thead>
              <tbody>
                {versions.map((v) => (
                  <tr key={v.revisionNo}>
                    <td>v{v.revisionNo}{v.restoredFrom ? ` (↺ from v${v.restoredFrom})` : ''}</td>
                    <td>{v.label ?? '—'}</td>
                    <td className="cell-num">{cur} {dollars(v.grandTotal ?? 0)}</td>
                    <td className="muted">{v.createdBy?.name ?? '—'}</td>
                    <td className="actions">
                      <button className="ghost" onClick={() => viewVersion(v.revisionNo)} disabled={versionViewBusy === v.revisionNo}>
                        {versionViewBusy === v.revisionNo ? 'Loading…' : 'View'}
                      </button>{' '}
                      <button className="ghost" onClick={() => rollback(v.revisionNo)}>Roll back</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {versionViewError && <div className="error" style={{ marginTop: 10 }}>{versionViewError}</div>}
      </div>
      {versionView && <VersionViewModal view={versionView} cur={cur} onClose={() => setVersionView(null)} />}

      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Compare versions">Compare versions</h3>
        {versions.length < 2 && (
          <p className="muted">Save at least two versions to compare them.</p>
        )}
        {versions.length >= 2 && (
          <>
            <div className="grid3" style={{ alignItems: 'end' }}>
              <div>
                <label>Version A (from)</label>
                <SearchSelect
                  value={diffA == null ? '' : String(diffA)}
                  onChange={(v) => setDiffA(v ? Number(v) : null)}
                  placeholder="Select version…"
                  options={versionOpts}
                />
              </div>
              <div>
                <label>Version B (to)</label>
                <SearchSelect
                  value={diffB == null ? '' : String(diffB)}
                  onChange={(v) => setDiffB(v ? Number(v) : null)}
                  placeholder="Select version…"
                  options={versionOpts}
                />
              </div>
              <div>
                <button className="primary" onClick={compareVersions} disabled={!canCompare || diffBusy}>
                  {diffBusy ? 'Comparing…' : 'Compare'}
                </button>
              </div>
            </div>
            {diffA != null && diffB != null && diffA === diffB && (
              <p className="muted" style={{ marginTop: 8 }}>Pick two different versions to compare.</p>
            )}
            {diffError && <div className="error" style={{ marginTop: 10 }}>{diffError}</div>}
            {diff && diffPair && (
              <div style={{ marginTop: 14 }}>
                <p className="muted" style={{ marginTop: 0 }}>
                  {diff.length === 0
                    ? `No differences between v${diffPair.a} and v${diffPair.b}.`
                    : `${diff.length} difference${diff.length === 1 ? '' : 's'} between v${diffPair.a} and v${diffPair.b}.`}
                </p>
                {diff.length > 0 && (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Field (path)</th>
                          <th>From (v{diffPair.a})</th>
                          <th>To (v{diffPair.b})</th>
                        </tr>
                      </thead>
                      <tbody>
                        {diff.map((d, i) => {
                          const added = (d.from === null || d.from === undefined) && !(d.to === null || d.to === undefined);
                          const removed = !(d.from === null || d.from === undefined) && (d.to === null || d.to === undefined);
                          // Subtle row tint: added = green, removed = red, changed = default.
                          const bg = added
                            ? 'color-mix(in srgb, var(--ok, #16a34a) 12%, transparent)'
                            : removed
                            ? 'color-mix(in srgb, var(--danger, #dc2626) 12%, transparent)'
                            : undefined;
                          return (
                            <tr key={`${d.path}-${i}`} style={bg ? { background: bg } : undefined}>
                              <td><code style={{ fontSize: 12 }}>{d.path}</code></td>
                              <td className={d.from === null || d.from === undefined ? 'muted' : undefined}>{fmtVal(d.from, d.path)}</td>
                              <td className={d.to === null || d.to === undefined ? 'muted' : undefined}>{fmtVal(d.to, d.path)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }} data-section="Change history">Change history</h3>
        {audit.length === 0 && <p className="muted">No history yet.</p>}
        {audit.slice(0, 30).map((a) => (
          <div className="audit-line" key={a.id}>
            <b>{a.action}</b> {a.fieldName ? `· ${a.fieldName}: ${String(wholeIfMoney(a.fieldName, a.oldValue) ?? '∅')} → ${String(wholeIfMoney(a.fieldName, a.newValue) ?? '∅')}` : ''}{' '}
            <span>· {a.user?.name ?? 'system'} · {new Date(a.changedAt).toLocaleString()}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
