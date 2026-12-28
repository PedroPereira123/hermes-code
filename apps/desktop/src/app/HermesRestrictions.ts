import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
