import * as Effect from "effect/Effect";

// Read by the CLI's runMain teardown: a SIGTERM or launcher IPC stop shuts down cleanly with exit 0.
let serverRunning = false;
let launcherStopped = false;

export const markServerRunning = Effect.sync(() => {
  serverRunning = true;
});

export const isServerRunning = () => serverRunning;

export const markLauncherStopped = Effect.sync(() => {
  launcherStopped = true;
});

export const isLauncherStopped = () => launcherStopped;

export const resetServerStopForTest = () => {
  serverRunning = false;
  launcherStopped = false;
};
