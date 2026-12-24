import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";

import {
  isLauncherStopped,
  isServerRunning,
  markLauncherStopped,
  markServerRunning,
  resetServerStopForTest,
} from "./serverStop.ts";

describe("serverStop", () => {
  it.effect("tracks launcher-initiated IPC stop separately from server startup", () =>
    Effect.gen(function* () {
      resetServerStopForTest();
      expect(isServerRunning()).toBe(false);
      expect(isLauncherStopped()).toBe(false);

      yield* markServerRunning;
      expect(isServerRunning()).toBe(true);
      expect(isLauncherStopped()).toBe(false);

      yield* markLauncherStopped;
      expect(isServerRunning()).toBe(true);
      expect(isLauncherStopped()).toBe(true);

      resetServerStopForTest();
      expect(isServerRunning()).toBe(false);
      expect(isLauncherStopped()).toBe(false);
    }),
  );
});
