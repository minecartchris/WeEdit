import { RotateCcw, X } from "lucide-react";
import { useRecovery } from "@/lib/recovery";

// Thin strip under the top bar after the editor was brought back from a crash.
export function RecoveryBanner() {
  const notice = useRecovery((s) => s.notice);
  const dismiss = useRecovery((s) => s.dismiss);
  if (!notice) return null;
  return (
    <div className="shrink-0 flex items-center gap-2 px-4 py-1.5 text-xs bg-amber-100 text-amber-900 dark:bg-amber-900/40 dark:text-amber-100 border-b border-amber-300/50">
      <RotateCcw className="w-3.5 h-3.5 shrink-0" />
      {notice}
      <button onClick={dismiss} className="ml-auto we-btn-ghost p-1" aria-label="Dismiss">
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
