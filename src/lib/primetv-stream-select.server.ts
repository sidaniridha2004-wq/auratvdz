import type { ProxyTarget } from "@/lib/stream-sign.server";
import {
  probePrimeTvStream,
  type PrimeTvStreamProbe,
} from "@/lib/primetv-stream-probe.server";

export const MAX_PRIMETV_SOURCE_PROBES = 4;

export interface PrimeTvSourceSelection {
  target: ProxyTarget | null;
  index: number | null;
  count: number;
  failures: Array<{ index: number; reason: string; status?: number }>;
}

type Probe = (target: ProxyTarget) => Promise<PrimeTvStreamProbe>;

export async function selectPlayablePrimeTvSource(
  streams: ProxyTarget[],
  startIndex: number,
  probe: Probe = probePrimeTvStream,
): Promise<PrimeTvSourceSelection> {
  const candidates = streams.slice(0, MAX_PRIMETV_SOURCE_PROBES);
  const failures: PrimeTvSourceSelection["failures"] = [];

  for (let index = Math.max(0, startIndex); index < candidates.length; index++) {
    const result = await probe(candidates[index]);
    if (result.playable) {
      return { target: candidates[index], index, count: candidates.length, failures };
    }
    failures.push({ index, reason: result.reason, status: result.status });
  }

  return { target: null, index: null, count: candidates.length, failures };
}
