import type { ConnectedComputer } from "@versionstead/contracts/application";
import { useApplication } from "./application";
import { useMonitoring } from "./monitoring";
import { actionKeys } from "./monitoring-actions";
import { Button, timestamp, useNow } from "./ui";

/** Why a paired PC could not be read, what to try, and when it is tried again. */
export function ConnectionFailure({
  computer,
  note = "",
}: {
  computer: ConnectedComputer;
  note?: string;
}) {
  const { change } = useApplication();
  const { connection, pending } = useMonitoring();
  const now = useNow();
  const key = actionKeys.environment(computer.id);
  const { steps = [], retryAt } = computer.failure ?? {};
  return (
    <div className="notice warning connection-failure">
      <div>
        {/* Only the failure is announced: the time to the next try changes on its own. */}
        <p role="status">
          {computer.error}
          {note}
        </p>
        {steps.length > 0 && (
          <ul aria-label="What to try">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
        )}
        {retryAt === null && <p>It is not tried again until you pair again or choose Retry now.</p>}
        {retryAt && (
          <p>Tries again {Date.parse(retryAt) > now ? timestamp(retryAt) : "in a moment"}.</p>
        )}
      </div>
      <Button
        size="sm"
        aria-label={`Retry now: ${computer.label}`}
        disabled={connection !== "connected" || pending.has(key) || computer.enabled === false}
        onClick={() => {
          void change(
            "computers/refresh",
            { id: computer.id },
            "Paired evidence refreshed.",
            "POST",
            { key },
          );
        }}
      >
        Retry now
      </Button>
    </div>
  );
}
