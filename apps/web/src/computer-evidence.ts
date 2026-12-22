/** How a paired PC's connection stands, in words and as the tone of its dot. */
export function computerStatus(computer: {
  enabled?: boolean | undefined;
  error: string | null;
  snapshotDigest: string | null;
}): { label: string; tone: "connected" | "warning" | "idle" } {
  if (computer.enabled === false) return { label: "Disabled", tone: "idle" };
  if (computer.error) return { label: "Disconnected", tone: "warning" };
  return computer.snapshotDigest
    ? { label: "Connected", tone: "connected" }
    : { label: "Connecting…", tone: "idle" };
}

/**
 * Where the page stands with the evidence a paired PC last sent: it sent none, the page holds it,
 * it is being read, or reading it failed. Evidence the page holds from an earlier digest is
 * superseded unless this is "current".
 */
export function latestEvidence(
  computer: { id: string; snapshotDigest: string | null },
  held: ReadonlyMap<string, { digest: string }>,
  unreadable: ReadonlyMap<string, string>,
): "none" | "current" | "loading" | "failed" {
  if (computer.snapshotDigest === null) return "none";
  if (held.get(computer.id)?.digest === computer.snapshotDigest) return "current";
  return unreadable.get(computer.id) === computer.snapshotDigest ? "failed" : "loading";
}

/**
 * The paired PCs whose evidence the page has to fetch. The polled application read carries only the
 * digest of what each PC last sent, so a PC is fetched when its digest is one the page does not hold.
 * A digest whose read failed (`unreadable`) waits for Retry or newer evidence.
 */
export function staleEvidence<T extends { id: string; snapshotDigest: string | null }>(
  computers: readonly T[],
  held: ReadonlyMap<string, { digest: string }>,
  unreadable: ReadonlyMap<string, string>,
): (T & { snapshotDigest: string })[] {
  return computers.filter(
    (computer): computer is T & { snapshotDigest: string } =>
      latestEvidence(computer, held, unreadable) === "loading",
  );
}

/**
 * Pure polling step for `/api/application`: only records the response ETag after body read and
 * schema decode succeed so a failed decode cannot leave the next poll stuck on HTTP 304.
 */
export async function pollApplicationSnapshot<T>(input: {
  etag: string | null;
  polledText: string | null;
  fetchApplication: (ifNoneMatch: string | null) => Promise<{
    etag: string | null;
    text: () => Promise<string>;
  } | null>;
  decode: (text: string) => T;
}): Promise<{ etag: string | null; polledText: string | null; snapshot?: T }> {
  const response = await input.fetchApplication(input.etag);
  if (response === null) {
    return { etag: input.etag, polledText: input.polledText };
  }
  const text = await response.text();
  if (text !== input.polledText) {
    const snapshot = input.decode(text);
    return { etag: response.etag, polledText: text, snapshot };
  }
  return { etag: response.etag, polledText: input.polledText };
}
