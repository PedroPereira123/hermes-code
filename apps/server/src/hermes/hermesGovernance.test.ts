import { describe, expect, it } from "vite-plus/test";

import {
  HERMES_RESTRICTED_CEILING,
  hermesCapabilityAllowed,
  hermesRuntimeAllowed,
  hermesRuntimeCeiling,
} from "./hermesGovernance.ts";

describe("T4 runtime ceiling and capabilities", () => {
  it("keeps the Hermes ceiling strictly below full-access", () => {
    expect(HERMES_RESTRICTED_CEILING).toBe("auto-accept-edits");
    expect(hermesRuntimeCeiling(undefined)).toBe("auto-accept-edits");
    expect(hermesRuntimeCeiling("full-access")).toBe("auto-accept-edits");
    expect(hermesRuntimeCeiling("auto")).toBe("auto-accept-edits");
    expect(hermesRuntimeCeiling("approval-required")).toBe("approval-required");
  });

  it("refuses an absent, unknown, or elevated runtime mode", () => {
    expect(hermesRuntimeAllowed(undefined, undefined)).toBe(false);
    expect(hermesRuntimeAllowed("full-access", undefined)).toBe(false);
    expect(hermesRuntimeAllowed("auto", undefined)).toBe(false);
    expect(hermesRuntimeAllowed("auto-accept-edits", undefined)).toBe(true);
    expect(hermesRuntimeAllowed("approval-required", "approval-required")).toBe(true);
    expect(hermesRuntimeAllowed("auto-accept-edits", "approval-required")).toBe(false);
  });

  it("refuses a capability that is absent, unknown, or not homologated", () => {
    expect(hermesCapabilityAllowed(undefined)).toBe(false);
    expect(hermesCapabilityAllowed("unknown")).toBe(false);
    expect(hermesCapabilityAllowed("absent")).toBe(false);
    expect(hermesCapabilityAllowed("homologated")).toBe(true);
  });
});
