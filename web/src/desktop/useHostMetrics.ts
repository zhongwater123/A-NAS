import { useSnapshot } from "../ui/useSnapshot";
import { HostMetrics, readHostMetrics } from "./api";

export interface HostMetricsView {
  metrics?: HostMetrics;
  disconnected: boolean;
}

// Reads utilisation while the page is visible; the last successful reading is
// kept and marked stale when a reading fails.
export function useHostMetrics(): HostMetricsView {
  const { data, error } = useSnapshot(readHostMetrics);
  return { metrics: data, disconnected: Boolean(error) };
}
