import { SharedTooltip } from "./ui/shared-tooltip";

/** A path on one line, shortened from the left so its folder name stays; hovering shows it whole. */
export function PathText({ path }: { path: string }) {
  return (
    <SharedTooltip content={path}>
      <span dir="rtl" className="block overflow-hidden text-left text-ellipsis whitespace-nowrap">
        <bdi>{path}</bdi>
      </span>
    </SharedTooltip>
  );
}
