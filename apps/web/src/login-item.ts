import { decodeLoginItemState } from "@versionstead/contracts/desktop";
import { useEffect, useState } from "react";
import { reportError } from "./ui";

/**
 * Whether the operating system opens the tray app at login, read once through the desktop bridge.
 * Null in a browser, in an older desktop app, and until the answer arrives.
 */
export function useLoginItem(): [boolean | null, (openAtLogin: boolean) => void] {
  const api = window.versionstead;
  const [openAtLogin, setOpenAtLogin] = useState<boolean | null>(null);
  useEffect(() => {
    if (!api?.loginItem) return;
    let active = true;
    void api
      .loginItem()
      .then((value) => {
        if (active) setOpenAtLogin(decodeLoginItemState(value).openAtLogin);
      })
      .catch(() => {
        if (active) reportError("The login setting could not be read from the operating system.");
      });
    return () => {
      active = false;
    };
  }, [api]);
  return [openAtLogin, setOpenAtLogin];
}
