import { useEffect, useMemo, useState } from "react";
import { watchProviderData } from "../lib/providerData";
import { parseProviderUsage, lowestRemaining, type LowestRemainingMatch, type ParsedProviderLimit } from "../lib/usageApi";

/** The lowest remaining quota across providers, re-evaluated as resets pass so stale transitions live. */
export function useUsageLowestRemaining(): LowestRemainingMatch | null {
  const [providers, setProviders] = useState<ParsedProviderLimit[]>([]);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => watchProviderData(
    (value) => {
      try {
        setProviders(parseProviderUsage(value));
        setNowTick(Date.now());
      } catch {
        setProviders([]);
      }
    },
    () => setProviders([]),
  ), []);

  const hasResetTimer = useMemo(
    () => providers.some((p) => !p.unavailable && p.windows.some((w) => w.resetsAt !== null)),
    [providers],
  );

  useEffect(() => {
    if (!hasResetTimer) return;
    const timer = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [hasResetTimer]);

  return useMemo(() => lowestRemaining(providers, nowTick), [providers, nowTick]);
}
