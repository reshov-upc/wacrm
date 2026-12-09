import { APP_VERSION } from "@/lib/constants";
import { cn } from "@/lib/utils";

/** The app version as a small, quiet label, e.g. "v0.8.0-maasi". */
export function AppVersion({ className }: { className?: string }) {
  return (
    <span className={cn("select-none text-[11px] font-medium leading-none tabular-nums text-muted-foreground", className)}>
      v{APP_VERSION}
    </span>
  );
}
