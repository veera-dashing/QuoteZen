/**
 * Does a screen's GOB choice mean the screen IS GOB-protected?
 *
 * The workbook decides it by name — spares row 252 is IF(GOB = "NO GOB", 15%, 10%) — so every GOB
 * option counts as protected EXCEPT the explicit "No GOB" row (and no choice at all). "LEDful LOB" and
 * "GOB Included in Base Price" count as protected, like the paid GOB options.
 *
 * Before this, any selected option (including "No GOB") counted as GOB: the screen got the 10% GOB
 * spares rate instead of 15%, and the fine-pitch "GOB required" check was silenced.
 */
export const isNoGobOption = (name: string | null | undefined): boolean =>
  /^\s*no\s*gob\s*$/i.test(name ?? '');

/** True when the chosen GOB option (by name) means the screen has GOB protection. */
export const gobOptionProtects = (option: { name: string } | null | undefined): boolean =>
  option != null && !isNoGobOption(option.name);
