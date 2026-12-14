import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useI18n } from "@/i18n";

export function LocalAiGenerationTimer({ startedAt }: { startedAt: number }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  return (
    <span role="timer" className="inline-flex items-center gap-1.5 tabular-nums">
      <Loader2 aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin" />
      {t("localAi.generatingElapsed", { elapsed })}
    </span>
  );
}
