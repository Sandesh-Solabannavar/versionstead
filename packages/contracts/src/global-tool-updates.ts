import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AppUpdateState } from "./desktop.ts";
import { Installation } from "./monitoring.ts";

const id = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/));
const version = Schema.String.check(
  Schema.isMaxLength(100),
  Schema.isPattern(/^\d+\.\d+\.\d+(?:\+[0-9A-Za-z.-]+)?$/),
);
export const GlobalToolUpdateRequest = Schema.Struct({
  installationId: id,
  expectedVersion: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  targetVersion: version,
});
export type GlobalToolUpdateRequest = typeof GlobalToolUpdateRequest.Type;
export const decodeGlobalToolUpdateRequest = Schema.decodeUnknownSync(GlobalToolUpdateRequest);
export const decodeGlobalToolUpdateCommand = Schema.decodeUnknownSync(
  Schema.String.check(Schema.isMaxLength(12000)),
);
export const GlobalToolUpdateRun = Schema.Struct({
  installationId: id,
  rootId: id,
  /** "vendor": the CLI's own updater runs, and `packageId` is its VendorTool key. */
  manager: Schema.Literals(["npm", "bun", "vendor"]),
  name: Schema.String.check(Schema.isMaxLength(214)),
  packageId: Schema.String.check(Schema.isMaxLength(214)),
  previousVersion: Schema.String,
  targetVersion: version,
  status: Schema.Literals(["preparing", "updating", "verifying", "succeeded", "failed"]),
  command: Schema.NullOr(Schema.String.check(Schema.isMaxLength(12000))),
  message: Schema.String.check(Schema.isMaxLength(500)),
});
export type GlobalToolUpdateRun = typeof GlobalToolUpdateRun.Type;
export const decodeGlobalToolUpdateRun = Schema.decodeUnknownSync(GlobalToolUpdateRun);
export const GlobalToolUpdateRuns = Schema.Array(GlobalToolUpdateRun).check(Schema.isMaxLength(20));
export const decodeGlobalToolUpdateRuns = Schema.decodeUnknownSync(GlobalToolUpdateRuns);
/** The end of a failed installer run's output, kept in desktop memory; null when there is none. */
export const decodeGlobalToolUpdateOutput = Schema.decodeUnknownSync(
  Schema.NullOr(Schema.String.check(Schema.isMaxLength(8192))),
);
/** One update this PC's desktop app ran: what changed, when, and whether it was verified. */
export const GlobalToolUpdateRecord = Schema.Struct({
  at: Schema.String.check(Schema.isMaxLength(40)),
  rootId: id,
  manager: Schema.Literals(["npm", "bun", "vendor"]),
  name: Schema.String.check(Schema.isMaxLength(214)),
  packageId: Schema.String.check(Schema.isMaxLength(214)),
  from: Schema.String.check(Schema.isMaxLength(100)),
  to: version,
  ok: Schema.Boolean,
});
export type GlobalToolUpdateRecord = typeof GlobalToolUpdateRecord.Type;
/** Oldest first; the desktop keeps the newest 200 on disk. */
export const decodeGlobalToolUpdateHistory = Schema.decodeUnknownSync(
  Schema.Array(GlobalToolUpdateRecord).check(Schema.isMaxLength(200)),
);
export const globalToolUpdateActive = (run: GlobalToolUpdateRun) =>
  run.status === "preparing" || run.status === "updating" || run.status === "verifying";

/** Update all: the same validated request as Update now, once per package; the runner refuses repeats. */
export const GlobalToolUpdateBatchRequest = Schema.Struct({
  items: Schema.Array(GlobalToolUpdateRequest).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1000),
  ),
});
export type GlobalToolUpdateBatchRequest = typeof GlobalToolUpdateBatchRequest.Type;
export const decodeGlobalToolUpdateBatchRequest = Schema.decodeUnknownSync(
  GlobalToolUpdateBatchRequest,
);
export const GlobalToolUpdateBatchItem = Schema.Struct({
  installationId: id,
  rootId: id,
  manager: Schema.Literals(["npm", "bun"]),
  name: Schema.String.check(Schema.isMaxLength(214)),
  packageId: Schema.String.check(Schema.isMaxLength(214)),
  previousVersion: Schema.String,
  targetVersion: version,
  status: Schema.Literals([
    "waiting",
    "preparing",
    "updating",
    "verifying",
    "succeeded",
    "failed",
    "skipped",
  ]),
  message: Schema.String.check(Schema.isMaxLength(500)),
});
/** One Update all, kept in desktop memory until the next one starts. */
export const GlobalToolUpdateBatch = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/)),
  status: Schema.Literals(["running", "stopping", "finished"]),
  stopped: Schema.Boolean,
  startedAt: Schema.String,
  finishedAt: Schema.NullOr(Schema.String),
  /** Set when the closing PC rescan could not start. */
  note: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
  items: Schema.Array(GlobalToolUpdateBatchItem).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(1000),
  ),
});
export type GlobalToolUpdateBatch = typeof GlobalToolUpdateBatch.Type;
export const decodeGlobalToolUpdateBatch = Schema.decodeUnknownSync(GlobalToolUpdateBatch);
export const decodeGlobalToolUpdateBatchStatus = Schema.decodeUnknownSync(
  Schema.NullOr(GlobalToolUpdateBatch),
);
export const globalToolUpdateBatchActive = (batch: GlobalToolUpdateBatch | null) =>
  batch !== null && batch.status !== "finished";

const requestId = Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/));
const clientLabel = Schema.String.check(Schema.isMaxLength(100));

/**
 * What a paired PC's owner asked this PC to do: start one verified Update all, stop the running one,
 * or update Versionstead itself. That last one names no version: this PC installs its own feed's.
 */
export const RemoteUpdateDelivery = Schema.Struct({
  start: Schema.NullOr(
    Schema.Struct({
      requestId,
      clientLabel,
      items: Schema.Array(GlobalToolUpdateRequest).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1000),
      ),
    }),
  ),
  stop: Schema.Boolean,
  app: Schema.optional(Schema.NullOr(Schema.Struct({ requestId, clientLabel }))),
});
export type RemoteUpdateDelivery = typeof RemoteUpdateDelivery.Type;
export const decodeRemoteUpdateDelivery = Schema.decodeUnknownSync(RemoteUpdateDelivery);
export const RemoteUpdateResult = Schema.Struct({
  requestId,
  ok: Schema.Boolean,
  message: Schema.String.check(Schema.isMaxLength(500)),
});
export type RemoteUpdateResult = typeof RemoteUpdateResult.Type;
export const decodeRemoteUpdateResult = Schema.decodeUnknownSync(RemoteUpdateResult);
/** Where Versionstead's own update stands on a paired PC, and why it would not install. */
export const RemoteAppUpdate = Schema.Struct({
  state: AppUpdateState,
  refusal: Schema.NullOr(Schema.String.check(Schema.isMaxLength(500))),
});
export type RemoteAppUpdate = typeof RemoteAppUpdate.Type;
export const decodeRemoteAppUpdate = Schema.decodeUnknownSync(RemoteAppUpdate);
export const RemoteUpdateStatus = Schema.Struct({
  allowed: Schema.Boolean,
  appRunning: Schema.Boolean,
  batch: Schema.NullOr(GlobalToolUpdateBatch),
  // The PC's running version and what its desktop app last reported; absent from builds up to 0.4.14.
  app: Schema.optional(
    Schema.Struct({
      version: Schema.String.check(Schema.isMaxLength(100)),
      // A later release may report a state this one does not know: that must not cost the rest of the status.
      update: Schema.NullOr(RemoteAppUpdate).pipe(
        Schema.catchDecoding(() => Effect.succeed(Option.some(null))),
      ),
    }),
  ),
});
export type RemoteUpdateStatus = typeof RemoteUpdateStatus.Type;
export const decodeRemoteUpdateStatus = Schema.decodeUnknownSync(RemoteUpdateStatus);

const text = Schema.NullOr(Schema.String);
/**
 * An Update everything run as the window that started it keeps it across a reload: each PC's plan,
 * the stage it reached, and how it went. Read back from the window's own storage, so checked.
 */
export const decodeUpdateEverythingRun = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      plan: Schema.Struct({
        id: Schema.String,
        label: Schema.String,
        local: Schema.Boolean,
        tools: Schema.Array(Installation),
        leftOut: Schema.Number,
        app: Schema.Struct({ from: text, to: text, note: text }),
        skipped: text,
      }),
      stage: Schema.NullOr(
        Schema.Literals([
          "waiting",
          "tools",
          "downloading",
          "restarting",
          "ready",
          "done",
          "failed",
        ]),
      ),
      failure: text,
      updated: Schema.Array(Schema.String),
    }),
  ).check(Schema.isMaxLength(500)),
);
