import { useEffect, useRef } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  decodeNotificationSummary,
  type NotificationSummary,
} from "@versionstead/contracts/monitoring";
import { useMonitoring, useMonitoringProgress } from "./monitoring";
import { useApplication } from "./application";
import { NotificationHistory } from "./notification-history";
import { toast } from "./components/ui/toast";
import { desktopPath } from "./desktop-path";
import { hasOpenModal } from "./ui";

const historyKey = "versionstead.in-app-notifications";
function readHistory() {
  try {
    return new NotificationHistory(JSON.parse(localStorage.getItem(historyKey) ?? "[]"));
  } catch {
    return new NotificationHistory();
  }
}
// A lost connection is reported by its banner, and an unauthorized one by the access-code prompt, so
// neither gets a toast; a failed action is reported by `mutate` itself.
export function InAppNotifications() {
  const { snapshot, connection, notice } = useMonitoring();
  const progress = useMonitoringProgress();
  const { error: applicationError } = useApplication();
  const navigate = useNavigate();
  const history = useRef<NotificationHistory | null>(null);
  if (history.current === null) history.current = readHistory();
  useEffect(() => {
    if (notice) toast.add({ id: "action-feedback", title: notice, type: "success" });
  }, [notice]);
  useEffect(() => {
    if (applicationError)
      toast.add({
        id: "application-error",
        title: "Settings could not refresh",
        description: applicationError,
        type: "error",
        timeout: 8000,
      });
  }, [applicationError]);
  // A notification, tray entry or link of the desktop app: go there in place, never by a reload.
  useEffect(
    () =>
      window.versionstead?.onNavigate?.((input) => {
        const path = desktopPath(input);
        if (!path) return;
        const go = () => void navigate({ href: path });
        if (!hasOpenModal()) return go();
        toast.add({
          id: "desktop-navigate",
          title: "A dialog is open, so this page was kept.",
          description: "Close it, then choose Go there for the page you asked for.",
          type: "info",
          // Long enough to finish with the dialog first: it can cover this message.
          timeout: 60_000,
          actionProps: {
            children: "Go there",
            onClick: () => {
              toast.close("desktop-navigate");
              go();
            },
          },
        });
      }),
    [navigate],
  );
  useEffect(() => {
    const show = (summary: NotificationSummary) => {
      if (snapshot?.settings.notifyNewFindings === false || !history.current!.remember(summary.id))
        return;
      toast.add({
        id: `summary-${summary.id}`,
        title: summary.title,
        description: summary.body,
        type: summary.newAdvisoryCount || summary.endOfLifeCount ? "warning" : "info",
        timeout: 12000,
        actionProps: {
          children: "Review",
          onClick: () => {
            toast.close(`summary-${summary.id}`);
            void navigate({ to: "/", search: { filter: summary.filter } });
          },
        },
      });
      try {
        localStorage.setItem(historyKey, JSON.stringify(history.current!.read()));
      } catch {
        /* Session deduplication still works. */
      }
    };
    const summary = progress?.notificationSummary ?? snapshot?.notificationSummary;
    if (connection === "connected" && summary) show(summary);
    return window.versionstead?.onNotificationSummary?.((input) => {
      try {
        show(decodeNotificationSummary(input));
      } catch {
        /* Ignore invalid desktop messages. */
      }
    });
  }, [
    snapshot?.settings.notifyNewFindings,
    progress?.notificationSummary,
    snapshot?.notificationSummary,
    connection,
    navigate,
  ]);
  return null;
}
