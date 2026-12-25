// How the package smokes look into the app's window: Chromium's remote debugging port on loopback, which
// they open with --remote-debugging-port when they start the app.

/** A port for one run's debugging socket. */
export const debugPort = 9300 + (process.pid % 500);

/** The socket of the app's own page among the targets the port lists, or null. */
export function appPage(targets, port) {
  if (!Array.isArray(targets)) return null;
  const page = targets.find(
    (target) =>
      target?.type === "page" &&
      typeof target.url === "string" &&
      target.url.startsWith("versionstead://app/") &&
      typeof target.webSocketDebuggerUrl === "string" &&
      target.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/devtools/page/`),
  );
  return page?.webSocketDebuggerUrl ?? null;
}

/** Runs one expression in the window's page and resolves what it returns. */
export async function inPage(port, expression) {
  const list = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(10_000),
  });
  const address = appPage(await list.json(), port);
  if (address === null) throw new Error("the app's page is not open.");
  const socket = new WebSocket(address);
  try {
    await new Promise((opened, refused) => {
      socket.addEventListener("open", opened, { once: true });
      socket.addEventListener(
        "error",
        () => refused(new Error("the page refused the connection.")),
        { once: true },
      );
    });
    const answer = new Promise((done, lost) => {
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data));
        if (message.id === 1) done(message);
      });
      socket.addEventListener("close", () => lost(new Error("the page went away.")));
    });
    socket.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
    const { result, error } = await answer;
    if (error || result?.exceptionDetails) throw new Error("the page could not run the request.");
    return result.result.value;
  } finally {
    socket.close();
  }
}

/** True once the window shows the app: its bridge is there and its main navigation is drawn. A page that
 * failed to load, or one the error screen replaced, has neither. */
export const windowShowsApp = (port) =>
  inPage(
    port,
    `typeof window.versionstead?.appUpdate === "function" &&
      document.querySelector('nav[aria-label="Main navigation"]') !== null`,
  ).then(
    (shown) => shown === true,
    () => false,
  );
