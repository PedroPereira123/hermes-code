import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as LoopbackTunnel from "../preview/LoopbackTunnel.ts";
import {
  onlyOnThisComputer,
  withoutCliCommand,
  withoutControlPlanePreview,
  withoutWsl,
} from "./HermesRestrictions.ts";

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

  it.effect("keeps the server on this computer whatever was saved or asked", () => {
    const touched: Array<string> = [];
    const open = {
      mode: "network-accessible",
      endpointUrl: "http://192.168.0.10:4888",
      advertisedHost: "192.168.0.10",
      tailscaleServeEnabled: true,
      tailscaleServePort: 8443,
    } as const;
    const change = (name: string) => () =>
      Effect.sync(() => {
        touched.push(name);
        return { state: open, requiresRelaunch: true };
      });
    const machine = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
      getState: Effect.succeed(open),
      configureFromSettings: () => Effect.succeed(open),
      backendConfig: Effect.succeed({
        port: 4888,
        bindHost: "0.0.0.0",
        httpBaseUrl: new URL("http://127.0.0.1:4888"),
        tailscaleServeEnabled: true,
        tailscaleServePort: 8443,
      }),
      setMode: change("setMode"),
      setTailscaleServeEnabled: change("setTailscaleServeEnabled"),
      getAdvertisedEndpoints: Effect.succeed([
        { reachability: "loopback" },
        { reachability: "lan" },
        { reachability: "public" },
        { reachability: "private-network" },
      ]),
    } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]);
    return Effect.gen(function* () {
      const exposure = yield* DesktopServerExposure.DesktopServerExposure;
      const local = {
        mode: "local-only" as const,
        endpointUrl: null,
        advertisedHost: null,
        tailscaleServeEnabled: false,
        tailscaleServePort: 8443,
      };
      assert.deepEqual(yield* exposure.getState, local);
      assert.deepEqual(yield* exposure.configureFromSettings({ port: 4888 }), local);
      const config = yield* exposure.backendConfig;
      assert.equal(config.bindHost, "127.0.0.1");
      assert.isFalse(config.tailscaleServeEnabled);
      assert.equal(config.port, 4888);
      const answer = { onSuccess: () => "opened", onFailure: (error: Error) => error.message };
      for (const message of [
        yield* Effect.match(exposure.setMode("network-accessible"), answer),
        yield* Effect.match(exposure.setTailscaleServeEnabled({ enabled: true }), answer),
      ]) {
        assert.include(message, "only on this computer");
      }
      const unchanged = { state: local, requiresRelaunch: false };
      assert.deepEqual(yield* exposure.setMode("local-only"), unchanged);
      assert.deepEqual(yield* exposure.setTailscaleServeEnabled({ enabled: false }), unchanged);
      assert.deepEqual(
        (yield* exposure.getAdvertisedEndpoints).map(({ reachability }) => reachability),
        ["loopback"],
      );
      assert.deepEqual(touched, []);
    }).pipe(Effect.provide(onlyOnThisComputer(machine)));
  });

  it.effect("keeps every page of the browser panel away from the server, popups included", () => {
    type Listener = (
      details: { url: string; method: string; resourceType: string },
      callback: (answer: { cancel?: boolean; redirectURL?: string }) => void,
    ) => void;
    const steps: Array<string> = [];
    let listener: Listener | null = null;
    const session = {
      webRequest: {
        onBeforeRequest: (_filter: unknown, next: Listener) => {
          steps.push("guard");
          listener = next;
        },
      },
    } as unknown as Electron.Session;
    const tunnel = Layer.succeed(LoopbackTunnel.LoopbackTunnel, {
      route: ({ tunnelled }: { tunnelled: boolean }) =>
        Effect.sync(() => {
          steps.push(tunnelled ? "remote" : "local");
          listener = null;
        }),
    } as unknown as LoopbackTunnel.LoopbackTunnel["Service"]);
    const exposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
      backendConfig: Effect.succeed({ port: 4888 }),
    } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]);
    let redirected: string | undefined;
    const cancelled = (url: string, resourceType = "mainFrame", method = "GET") => {
      let answer: { cancel?: boolean; redirectURL?: string } | undefined;
      listener!({ url, method, resourceType }, (next) => {
        answer = next;
      });
      assert.isDefined(answer);
      redirected = answer!.redirectURL;
      return answer!.cancel === true;
    };
    return Effect.gen(function* () {
      const { route } = yield* LoopbackTunnel.LoopbackTunnel;
      yield* route({ environmentId: "primary", session, tunnelled: false });
      assert.deepEqual(steps, ["local", "guard"]);
      for (const url of [
        "http://127.0.0.1:4888/hermes",
        "http://localhost:4888/",
        "http://x.localhost:4888/",
        "http://0.0.0.0:4888/",
        "http://[::1]:4888/",
        "http://[::ffff:127.0.0.1]:4888/",
        // A public name can resolve to this machine.
        "http://127.0.0.1.example.com:4888/",
        "http://127.0.0.1:4888/api/assets/token/page.html",
      ])
        assert.isTrue(cancelled(url), url);
      assert.isTrue(cancelled("http://127.0.0.1:4888/api/auth/session", "xhr", "POST"));
      assert.isTrue(cancelled("ws://127.0.0.1:4888/ws", "webSocket"));
      assert.isTrue(cancelled("http://127.0.0.1:4888/hermes", "subFrame"));
      // What a person develops, and a file that the server signed, still open.
      assert.isFalse(cancelled("http://127.0.0.1:5173/"));
      assert.isFalse(cancelled("https://example.com/"));
      assert.isFalse(cancelled("http://127.0.0.1:4888/api/assets/token/report.pdf"));

      // Only loopback goes through the tunnel; a name that resolves to this machine does not. The
      // tunnel needs the one listener of the session too, for the unspecified address.
      yield* route({ environmentId: "remote", session, tunnelled: true });
      assert.deepEqual(steps, ["local", "guard", "remote", "guard"]);
      assert.isTrue(cancelled("http://127.0.0.1.example.com:4888/"));
      assert.isTrue(cancelled("http://127.0.0.1:4888/hermes"));
      assert.isFalse(cancelled("http://127.0.0.1:5173/"));
      assert.isUndefined(redirected);
      assert.isFalse(cancelled("http://0.0.0.0:5173/app"));
      assert.equal(redirected, "http://localhost:5173/app");
      assert.isTrue(cancelled("ws://[::]:5173/app", "webSocket"));
      yield* route({ environmentId: "primary", session, tunnelled: false });
      assert.isTrue(cancelled("http://127.0.0.1:4888/hermes"));
    }).pipe(Effect.provide(withoutControlPlanePreview(tunnel).pipe(Layer.provide(exposure))));
  });
});
