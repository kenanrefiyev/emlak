/**
 * Steps of the listing wizard. Everything a listing needs is on the first
 * step, so a draft exists after one screen; photos come next, and the
 * details step holds only optional fields with sensible defaults.
 * Shared with server pages (no "use client"), which read ?step= from the URL.
 */
export const WIZARD_STEPS = ["basics", "photos", "details", "review"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** Steps of the former seven-step wizard, so old links and bookmarks still land somewhere sensible. */
const LEGACY_STEPS: Record<string, WizardStep> = {
  location: "basics",
  conditions: "details",
  contact: "details",
};

export function wizardStep(name: string | undefined): WizardStep {
  if (!name) return "basics";
  if ((WIZARD_STEPS as readonly string[]).includes(name)) return name as WizardStep;
  return LEGACY_STEPS[name] ?? "basics";
}
