export const RuntimeMode = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
export type RuntimeMode = (typeof RuntimeMode)[number];

export const HERMES_RESTRICTED_CEILING: RuntimeMode = "auto-accept-edits";

const RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RANK[mode] > RANK[ceiling];

const isRuntimeMode = (value: string | undefined): value is RuntimeMode =>
  value !== undefined && Object.hasOwn(RANK, value);

/** Hermes never falls back to undefined or full-access. The stricter of the two ceilings wins. */
export function hermesRuntimeCeiling(managed: RuntimeMode | undefined): RuntimeMode {
  if (managed === undefined) return HERMES_RESTRICTED_CEILING;
  return RANK[managed] < RANK[HERMES_RESTRICTED_CEILING] ? managed : HERMES_RESTRICTED_CEILING;
}

export function hermesRuntimeAllowed(
  mode: string | undefined,
  managed: RuntimeMode | undefined,
): boolean {
  if (!isRuntimeMode(mode)) return false;
  return !isRuntimeModeAbove(mode, hermesRuntimeCeiling(managed));
}

export type CapabilityStatus = "unknown" | "absent" | "homologated";

/** Sensitive operations refuse unless the required capability is homologated. */
export function hermesCapabilityAllowed(status: string | undefined): boolean {
  return status === "homologated";
}
