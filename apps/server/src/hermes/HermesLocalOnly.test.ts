// oxlint-disable effecttsgo/process-env-in-effect -- The packaged app marks its server through the real environment.
import { HERMES_WS_METHODS } from "@t3tools/contracts/hermesRpc";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { call, dumpRows, makeClient, openHermes, operator } from "./HermesTestSupport.ts";

/** Every subject that the server gives to a session that is not the window of this installation. */
const OTHERS = [
  "one-time-token",
  "cloud-connect",
  "cli",
  "administrative-bootstrap",
  "reusable-dev-token",
  "reusable-dev-token-child",
  "peer-link:full-access",
  "desktop-bootstrap ",
  "Desktop-Bootstrap",
  "",
];
const METHODS = Object.keys(HERMES_WS_METHODS) as ReadonlyArray<keyof typeof HERMES_WS_METHODS>;

let previous: string | undefined;
beforeEach(() => {
  previous = process.env.HERMES_CODE_PACKAGED;
  process.env.HERMES_CODE_PACKAGED = "1";
});
afterEach(() => {
  if (previous === undefined) delete process.env.HERMES_CODE_PACKAGED;
  else process.env.HERMES_CODE_PACKAGED = previous;
});

describe("Hermes outside this installation", () => {
  it.effect("answers only the window of the packaged app, on every method", () =>
    Effect.gen(function* () {
      const { service, database } = yield* openHermes();
      const client = makeClient(service, "p1");
      expect((yield* client.create()).tag).toBe("ok");
      const rows = dumpRows(database.db);
      expect(METHODS.length).toBeGreaterThan(40);
      for (const method of METHODS) {
        for (const subject of OTHERS) {
          const outcome = yield* call(
            service,
            method,
            { projectId: "p1", idempotencyKey: "k", ...client.position },
            { ...operator, subject },
          );
          expect([method, subject, outcome.tag, outcome.error.reason]).toEqual([
            method,
            subject,
            "HermesAuthorizationError",
            "remote_session",
          ]);
        }
      }
      expect(dumpRows(database.db)).toEqual(rows);
      expect((yield* client.read("projectsGet")).tag).toBe("ok");
    }),
  );

  it.effect("still answers a paired browser of a development server", () =>
    Effect.gen(function* () {
      delete process.env.HERMES_CODE_PACKAGED;
      const { service } = yield* openHermes();
      const paired = makeClient(service, "p1", { ...operator, subject: "one-time-token" });
      expect((yield* paired.create()).tag).toBe("ok");
    }),
  );
});
