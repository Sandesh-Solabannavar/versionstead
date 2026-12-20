import type { ComponentProps } from "react";
import { cn } from "../../lib/utils";

function Kbd({ className, ...props }: ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded border bg-muted/60 px-1.5 font-mono text-[11px] font-medium leading-none text-muted-foreground select-none",
        className,
      )}
      {...props}
    />
  );
}

export { Kbd };
