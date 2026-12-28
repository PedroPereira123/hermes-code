import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { isControlPlanePreviewTarget } from "../../../server/src/hermes/previewOriginGuard.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as LoopbackTunnel from "../preview/LoopbackTunnel.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";

/** Replaces part of the service `layer` builds, leaving the shared module as upstream wrote it. */
const restrict = <I, S, E, R>(
  layer: Layer.Layer<I, E, R>,
  tag: Context.Key<I, S>,
  change: (service: S) => S,
): Layer.Layer<I, E, R> => Layer.effect(tag, Effect.map(tag, change)).pipe(Layer.provide(layer));

/** A WSL server keeps its data in `~/.t3` inside the distro, which is the official app's folder. */
export const withoutWsl = <E, R>(
  layer: Layer.Layer<DesktopWslEnvironment.DesktopWslEnvironment, E, R>,
) =>
  restrict(layer, DesktopWslEnvironment.DesktopWslEnvironment, (service) => ({
    ...service,
    isAvailable: Effect.succeed(false),
    recheckAvailability: Effect.succeed(false),
    listDistros: Effect.succeed([]),
    probeDistros: Effect.succeed([]),
  }));

const unavailable = Effect.fail(
  new DesktopCliCommand.DesktopCliCommandError({
    message: "Hermes Code does not install the t3 command, which belongs to T3 Code.",
  }),
);

/** The command is named `t3` and goes on the user's PATH, where it would hide the official one. */
export const withoutCliCommand = <E, R>(
  layer: Layer.Layer<DesktopCliCommand.DesktopCliCommand, E, R>,
) =>
  restrict(layer, DesktopCliCommand.DesktopCliCommand, () => ({
    state: Effect.succeed({
      supported: false,
      installedPath: null,
      onPath: false,
      launcherPath: null,
    }),
    install: unavailable,
    uninstall: unavailable,
    addToPath: unavailable,
    installOnFirstLaunch: Effect.void,
  }));

type ExposureState = Effect.Success<
  DesktopServerExposure.DesktopServerExposure["Service"]["getState"]
>;
const localState = (state: ExposureState): ExposureState => ({
  mode: "local-only",
  endpointUrl: null,
  advertisedHost: null,
  tailscaleServeEnabled: false,
  tailscaleServePort: state.tailscaleServePort,
});

/**
 * The server listens on the loopback address alone, whatever an older settings file says. Hermes
 * itself also refuses every session but the main window's, so neither one stands alone.
 */
export const onlyOnThisComputer = <E, R>(
  layer: Layer.Layer<DesktopServerExposure.DesktopServerExposure, E, R>,
) =>
  restrict(layer, DesktopServerExposure.DesktopServerExposure, (service) => {
    const state = Effect.map(service.getState, localState);
    const change = (opens: boolean) =>
      opens
        ? Effect.fail(new DesktopServerExposure.DesktopServerExposureLocalOnlyError())
        : Effect.map(state, (current) => ({ state: current, requiresRelaunch: false }));
    return {
      getState: state,
      backendConfig: Effect.map(service.backendConfig, (config) => ({
        ...config,
        bindHost: "127.0.0.1",
        tailscaleServeEnabled: false,
      })),
      configureFromSettings: (input) =>
        Effect.map(service.configureFromSettings(input), localState),
      setMode: (mode) => change(mode !== "local-only"),
      setTailscaleServeEnabled: ({ enabled }) => change(enabled),
      getAdvertisedEndpoints: Effect.map(service.getAdvertisedEndpoints, (endpoints) =>
        endpoints.filter(({ reachability }) => reachability === "loopback"),
      ),
    };
  });

const UNSPECIFIED_HOSTS: ReadonlyArray<string> = ["0.0.0.0", "[::]"];

/**
 * BY-11 for the whole session of the browser panel. The server guards each tab that it draws, but
 * a popup of a page is a window of Electron that the server never sees, and a tab loads before
 * the server reaches it. Every session is routed before the panel learns its name. A tunnelled
 * one sends only loopback to the other machine, so a name can still lead it to this one.
 */
export const withoutControlPlanePreview = <E, R>(
  layer: Layer.Layer<LoopbackTunnel.LoopbackTunnel, E, R>,
) =>
  Layer.effect(
    LoopbackTunnel.LoopbackTunnel,
    Effect.gen(function* () {
      const tunnel = yield* LoopbackTunnel.LoopbackTunnel;
      const exposure = yield* DesktopServerExposure.DesktopServerExposure;
      return LoopbackTunnel.LoopbackTunnel.of({
        ...tunnel,
        route: Effect.fn("HermesRestrictions.route")(function* (input) {
          yield* tunnel.route(input);
          const { port } = yield* exposure.backendConfig;
          input.session.webRequest.onBeforeRequest(
            { urls: ["http", "https", "ws", "wss"].map((scheme) => `${scheme}://*/*`) },
            (details, callback) => {
              const { url, method, resourceType } = details;
              if (isControlPlanePreviewTarget(url, { port }, { method, resourceType }))
                return callback({ cancel: true });
              // A session has one listener, so this one also does what the tunnel's did.
              if (input.tunnelled && UNSPECIFIED_HOSTS.includes(new URL(url).hostname))
                return LoopbackTunnel.sendUnspecifiedToLocalhost(details, callback);
              callback({});
            },
          );
        }),
      });
    }),
  ).pipe(Layer.provide(layer));
