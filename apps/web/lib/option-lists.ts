'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

/**
 * Feedback #71 — the wizard's drop-down lists come from Reference data → Drop-down lists, so admins
 * can rename, reorder, hide or add choices without a code change. Loaded once per page and shared.
 */
export type OptionListKey =
  | 'account_exec'
  | 'service_type'
  | 'module_type'
  | 'media_player_supply'
  | 'airside_landside'
  | 'run_time'
  | 'lcd_brand'
  | 'led_brightness'
  | 'lcd_brightness';

export interface ListOption {
  value: string;
  label: string;
}
type Lists = Partial<Record<OptionListKey, ListOption[]>>;

const same = (...v: string[]): ListOption[] => v.map((x) => ({ value: x, label: x }));
/**
 * The starting values (same as the option_lists migration), used until Reference data has loaded or
 * when the table is not there yet — so every drop-down always has choices.
 */
const DEFAULT_LISTS: Lists = {
  account_exec: same('Renee Petale', 'Travis Woods', 'Paula Campbell', 'Michael Jayaranjan'),
  service_type: [
    { value: 'either', label: 'Either' }, { value: 'front', label: 'Front' }, { value: 'rear', label: 'Rear' },
    ...same('Hanging front', 'Hanging rear', 'Front stick', 'Rear stick'),
  ],
  module_type: [
    { value: 'any', label: 'Any' }, { value: 'smd', label: 'Standard (SMD)' }, { value: 'gob', label: 'GOB' },
    { value: 'cob', label: 'COB' }, { value: 'transparent', label: 'Transparent' },
  ],
  media_player_supply: same('Seen', 'Client-supplied', 'Mandated'),
  airside_landside: same('Airside', 'Landside', 'N/A'),
  run_time: same('Business hours (16/7)', '24/7', 'Always on (24/7)'),
  lcd_brand: same('Samsung', 'Philips', 'Hisense', 'LG', 'Other'),
  led_brightness: [
    { value: '0-1000', label: 'Up to 1,000 nits (indoor)' },
    { value: '1000-2500', label: '1,000 – 2,500 nits' },
    { value: '2500-4000', label: '2,500 – 4,000 nits' },
    { value: '4000-6000', label: '4,000 – 6,000 nits (outdoor)' },
    { value: '6000-', label: '6,000+ nits (direct sun)' },
  ],
  lcd_brightness: [
    { value: '0-500', label: 'Up to 500 nits' },
    { value: '500-700', label: '500 – 700 nits' },
    { value: '700-1500', label: '700 – 1,500 nits' },
    { value: '1500-2500', label: '1,500 – 2,500 nits (high bright)' },
    { value: '2500-', label: '2,500+ nits (direct sun)' },
  ],
};

let cache: Promise<Lists> | null = null;
const load = (): Promise<Lists> => {
  cache ??= api<Lists>('/catalog/option-lists').catch(() => {
    cache = null; // retry next time
    return {};
  });
  return cache;
};

/** All lists (empty until loaded). */
export function useOptionLists(): Lists {
  const [lists, setLists] = useState<Lists>({});
  useEffect(() => {
    let alive = true;
    void load().then((l) => {
      if (alive) setLists(l);
    });
    return () => {
      alive = false;
    };
  }, []);
  return lists;
}

/**
 * The options for one list. `fallback` is used until the list loads (or if it is empty), so the form
 * always works. A saved value that is no longer in the list is kept as its own option, so editing an
 * older quote never silently clears it.
 */
export const optionsFor = (
  lists: Lists,
  key: OptionListKey,
  fallback: ListOption[],
  current?: string | null,
): ListOption[] => {
  const base = lists[key]?.length ? lists[key]! : fallback.length ? fallback : (DEFAULT_LISTS[key] ?? []);
  const cur = (current ?? '').trim();
  return cur && !base.some((o) => o.value === cur) ? [...base, { value: cur, label: cur }] : base;
};

/** "1000-2500" → { min: 1000, max: 2500 }; "6000-" → { min: 6000 }. */
export const parseRange = (v: string | null | undefined): { min?: number; max?: number } => {
  const m = /^\s*(\d+(?:\.\d+)?)?\s*-\s*(\d+(?:\.\d+)?)?\s*$/.exec(v ?? '');
  if (!m) return {};
  return { ...(m[1] ? { min: Number(m[1]) } : {}), ...(m[2] ? { max: Number(m[2]) } : {}) };
};
