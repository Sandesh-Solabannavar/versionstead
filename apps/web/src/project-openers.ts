import { projectEditors, projectTerminals } from "@versionstead/contracts/project-settings";

type Kind = "editor" | "terminal";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const key = (kind: Kind) => `versionstead.open-${kind}`;

/** What Settings offers for opening projects on this platform; null where there is no choice. */
export function openerChoices(kind: Kind, platform: string | undefined) {
  if (platform !== "linux" && platform !== "darwin") return null;
  const named: Readonly<Record<string, string>> =
    kind === "editor" ? projectEditors : projectTerminals[platform];
  return [
    { value: "automatic", label: "Automatic" },
    ...Object.entries(named).map(([value, label]) => ({ value, label })),
  ];
}

/** The owner's saved pick, or undefined for Automatic and for one this platform does not offer. */
export function readOpener(kind: Kind, platform: string | undefined, store: Store = localStorage) {
  try {
    const saved = store.getItem(key(kind));
    return saved !== "automatic" &&
      openerChoices(kind, platform)?.some((choice) => choice.value === saved)
      ? saved!
      : undefined;
  } catch {
    return undefined;
  }
}

/** Kept in this window's own storage, as the appearance settings are. */
export function saveOpener(kind: Kind, value: string, store: Store = localStorage) {
  try {
    if (value === "automatic") store.removeItem(key(kind));
    else store.setItem(key(kind), value);
  } catch {
    // Storage can be unavailable; the choice then lasts until the window closes.
  }
}
