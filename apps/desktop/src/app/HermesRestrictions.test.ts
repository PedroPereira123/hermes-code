import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import { withoutCliCommand, withoutWsl } from "./HermesRestrictions.ts";

describe("HermesRestrictions", () => {
  it.effect("reports no WSL even when the machine has it", () => {
    const touched: Array<string> = [];
    const probe = <A>(name: string, value: A) =>
      Effect.sync(() => {
        touched.push(name);
        return value;
      });
    const machine = Layer.succeed(DesktopWslEnvironment.DesktopWslEnvironment, {
      isAvailable: probe("isAvailable", true),
      recheckAvailability: probe("recheckAvailability", true),
      listDistros: probe("listDistros", [{ name: "Ubuntu", isDefault: true, version: 2 }]),
      probeDistros: probe("probeDistros", [{ name: "Ubuntu", isDefault: true, version: 2 }]),
    } as unknown as DesktopWslEnvironment.DesktopWslEnvironment["Service"]);
    return Effect.gen(function* () {
      const wsl = yield* DesktopWslEnvironment.DesktopWslEnvironment;
      assert.isFalse(yield* wsl.isAvailable);
      assert.isFalse(yield* wsl.recheckAvailability);
      assert.deepEqual(yield* wsl.listDistros, []);
      assert.deepEqual(yield* wsl.probeDistros, []);
      assert.deepEqual(touched, []);
    }).pipe(Effect.provide(withoutWsl(machine)));
  });

  it.effect("never installs the t3 command", () => {
    const touched: Array<string> = [];
    const act = (name: string) => Effect.sync(() => void touched.push(name));
    const machine = Layer.succeed(DesktopCliCommand.DesktopCliCommand, {
      state: act("state"),
      install: act("install"),
      uninstall: act("uninstall"),
      addToPath: act("addToPath"),
      installOnFirstLaunch: act("installOnFirstLaunch"),
    } as unknown as DesktopCliCommand.DesktopCliCommand["Service"]);
    return Effect.gen(function* () {
      const command = yield* DesktopCliCommand.DesktopCliCommand;
      assert.isFalse((yield* command.state).supported);
      for (const action of [command.install, command.uninstall, command.addToPath]) {
        const error = yield* Effect.flip(action);
        assert.include(error.message, "belongs to T3 Code");
      }
      yield* command.installOnFirstLaunch;
      assert.deepEqual(touched, []);
    }).pipe(Effect.provide(withoutCliCommand(machine)));
  });
});
