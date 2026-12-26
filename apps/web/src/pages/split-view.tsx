import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ArrowLeft, CircleAlert, Info, OctagonAlert, TriangleAlert } from "lucide-react";
import type { Finding } from "@versionstead/contracts/monitoring";
import { plural, severityName, severityPresentation, severitySegments } from "../monitoring-view";
import { Button, RowContextMenu } from "../ui";

/**
 * The state of a list with a detail beside it. A narrow window shows one at a time, so choosing a
 * row there moves focus to the detail, and Back returns it to the row.
 */
export function useSplitView(initiallyOpen = false) {
  const [open, setOpen] = useState(initiallyOpen);
  const list = useRef<HTMLDivElement>(null);
  const detail = useRef<HTMLElement>(null);
  return {
    open,
    list,
    detail,
    setOpen,
    show: () => {
      flushSync(() => setOpen(true));
      if (list.current?.getClientRects().length === 0) {
        detail.current?.focus({ preventScroll: true });
        detail.current?.scrollIntoView({ block: "start" });
      }
    },
    back: () => {
      flushSync(() => setOpen(false));
      list.current?.querySelector<HTMLElement>('[aria-current="true"]')?.focus();
    },
  };
}

/** The row an unmodified arrow, Home, or End key moves to; undefined for any other key. */
const rowKeys: Record<string, (index: number, count: number) => number> = {
  ArrowDown: (index) => index + 1,
  ArrowUp: (index) => index - 1,
  Home: () => 0,
  End: (_, count) => count - 1,
};

export function SplitView({
  view: { open, list: listRef, detail: detailRef, back: goBack },
  listLabel,
  detailLabel,
  back,
  list,
  children,
}: {
  view: {
    open: boolean;
    list: RefObject<HTMLDivElement | null>;
    detail: RefObject<HTMLElement | null>;
    back: () => void;
  };
  listLabel: string;
  detailLabel: string;
  /** What the narrow window's Back button returns to. */
  back: string;
  list: ReactNode;
  children: ReactNode;
}) {
  const moveRow = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(".split-row-button")];
    const index = rows.indexOf(event.target as HTMLElement);
    const move = rowKeys[event.key];
    if (index < 0 || !move) return;
    event.preventDefault();
    const row = rows[move(index, rows.length)];
    row?.focus();
    // Beside the list the detail follows; in a narrow window it would replace the list instead.
    if (detailRef.current?.getClientRects().length) row?.click();
  };
  return (
    <div className="split" data-detail-open={open || undefined}>
      <div
        className="split-list"
        ref={listRef}
        role="region"
        aria-label={listLabel}
        onKeyDown={moveRow}
      >
        {list}
      </div>
      <section className="split-detail" ref={detailRef} aria-label={detailLabel} tabIndex={-1}>
        <Button className="split-back" variant="ghost" size="compact" onClick={goBack}>
          <ArrowLeft size={13} aria-hidden="true" />
          {back}
        </Button>
        {children}
      </section>
    </div>
  );
}

export function SplitGroup({
  title,
  count,
  note,
  children,
}: {
  title: string;
  count?: number;
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="split-group">
      <div className="split-group-head">
        <h2>{title}</h2>
        {count !== undefined && <span>{count}</span>}
        {note && <p>{note}</p>}
      </div>
      {children}
    </section>
  );
}

/** One row of the list. The name's button stretches over the row, so a click anywhere selects it. */
export function SplitRow({
  current,
  onSelect,
  icon,
  title,
  detail,
  trailing,
  select,
  menu,
  rowProps,
}: {
  current: boolean;
  onSelect: () => void;
  icon: ReactNode;
  title: string;
  detail: ReactNode;
  trailing?: ReactNode;
  /** A checkbox shown over the icon on hover, on focus, and while anything is selected. */
  select?: { label: string; checked: boolean; onChange: (checked: boolean) => void };
  /** What a right-click on the row offers. */
  menu?: ReactNode;
  rowProps?: Record<`data-${string}`, string>;
}) {
  const id = useId();
  const row = (
    <div className="split-row" data-current={current || undefined} tabIndex={-1} {...rowProps}>
      <span className="split-row-icon">
        {icon}
        {select && (
          <input
            type="checkbox"
            aria-label={select.label}
            checked={select.checked}
            onChange={(event) => select.onChange(event.target.checked)}
          />
        )}
      </span>
      <div className="split-row-text">
        <button
          type="button"
          id={id}
          className="split-row-button"
          aria-current={current ? "true" : undefined}
          onClick={onSelect}
        >
          {title}
        </button>
        <div className="split-row-detail">{detail}</div>
      </div>
      {trailing && <div className="split-row-trailing">{trailing}</div>}
    </div>
  );
  return menu ? <RowContextMenu row={row} items={menu} /> : row;
}

const severityIcons = {
  critical: OctagonAlert,
  high: TriangleAlert,
  moderate: CircleAlert,
  unknown: CircleAlert,
  low: Info,
  info: Info,
} as const;

export function Severity({ severity }: { severity: Finding["severity"] }) {
  const Icon = severityIcons[severity];
  return (
    <span className="severity" data-tone={severityPresentation(severity).tone}>
      <Icon aria-hidden="true" />
      {severityName(severity)}
    </span>
  );
}

/** How a project's advisories split by severity. The words carry it; the bar only shows proportion. */
export function SeverityBar({ advisories }: { advisories: readonly Pick<Finding, "severity">[] }) {
  const segments = severitySegments(advisories);
  if (!segments.length) return null;
  const text = segments
    .map(({ severity, count }) => `${count} ${severityName(severity).toLowerCase()}`)
    .join(", ");
  return (
    <span
      className="severity-bar"
      role="img"
      aria-label={`${plural(advisories.length, "advisory", "advisories")}: ${text}`}
      title={text}
    >
      {segments.map(({ severity, count }) => (
        <span key={severity} data-severity={severity} style={{ flexGrow: count }} />
      ))}
    </span>
  );
}
