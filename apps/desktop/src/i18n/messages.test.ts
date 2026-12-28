import { assert, it } from "@effect/vitest";
import { msg } from "gt-i18n";

import { m } from "./messages.ts";

it("names this product, not the one its messages were written for", () => {
  assert.equal(
    m(msg("Quit T3 Code? T3 Code will stop.")),
    "Quit Hermes Code? Hermes Code will stop.",
  );
  assert.equal(m(msg`Open ${{ name: "x" }} in T3 Code`), "Open x in Hermes Code");
});
