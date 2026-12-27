export interface PartnershipDeliveryInput {
  seq: number;
  runs: number;
  legal: boolean;
  batter: string;
  nonStriker?: string | undefined;
  wicket: boolean;
}

export interface PartnershipStand {
  /** 0-based stand ordinal within the innings (0 = opening stand, 1 = 2nd wicket stand, ...). */
  wicketIndex: number;
  batters: [string, string] | null;
  runs: number;
  legalBalls: number;
  seqs: number[];
  completed: boolean;
}

export interface PartnershipSummary {
  stands: PartnershipStand[];
  current: PartnershipStand | null;
  highest: PartnershipStand | null;
  tiedHighestCount: number;
}

export interface SummarizePartnershipsOptions {
  /** Current crease batter pair from authoritative match state (used especially immediately after a wicket). */
  activePair?: [string, string] | null;
  /** True when the innings has concluded (all 10 wickets, chase completed, or 20 overs bowled). */
  inningsCompleted?: boolean;
}

function compareStandRank(a: PartnershipStand, b: PartnershipStand): number {
  if (a.runs !== b.runs) return b.runs - a.runs;
  if (a.legalBalls !== b.legalBalls) return a.legalBalls - b.legalBalls;
  return a.wicketIndex - b.wicketIndex;
}

/**
 * Computes completed and active batting stands for a single innings inside one cycle.
 * Extras add to partnership runs; only legal deliveries increment partnership ball count.
 */
export function summarizePartnerships(
  deliveries: readonly PartnershipDeliveryInput[],
  options: SummarizePartnershipsOptions = {},
): PartnershipSummary {
  if (deliveries.length === 0) {
    return { stands: [], current: null, highest: null, tiedHighestCount: 0 };
  }

  const ordered = [...deliveries].sort((a, b) => a.seq - b.seq);
  const stands: PartnershipStand[] = [];
  let curRuns = 0;
  let curLegal = 0;
  let curSeqs: number[] = [];
  let curPair: [string, string] | null = null;
  let wicketIndex = 0;

  for (const d of ordered) {
    curRuns += Number(d.runs);
    if (d.legal) curLegal += 1;
    curSeqs.push(Number(d.seq));
    if (d.batter && d.nonStriker) {
      curPair = [d.batter, d.nonStriker];
    } else if (d.batter && !curPair) {
      curPair = [d.batter, ''];
    }

    if (d.wicket) {
      stands.push({
        wicketIndex,
        batters: curPair,
        runs: curRuns,
        legalBalls: curLegal,
        seqs: curSeqs,
        completed: true,
      });
      wicketIndex += 1;
      curRuns = 0;
      curLegal = 0;
      curSeqs = [];
      curPair = null;
    }
  }

  const inningsCompleted = Boolean(options.inningsCompleted);
  let current: PartnershipStand | null;
  if (!inningsCompleted) {
    current = {
      wicketIndex,
      batters: options.activePair ?? curPair,
      runs: curRuns,
      legalBalls: curLegal,
      seqs: curSeqs,
      completed: false,
    };
    stands.push(current);
  } else if (curSeqs.length > 0) {
    current = {
      wicketIndex,
      batters: options.activePair ?? curPair,
      runs: curRuns,
      legalBalls: curLegal,
      seqs: curSeqs,
      completed: false,
    };
    stands.push(current);
  } else {
    current = stands[stands.length - 1] ?? null;
  }

  const sorted = [...stands].sort(compareStandRank);
  const highest = sorted[0] ?? null;
  const tiedHighestCount = highest ? stands.filter((s) => s.runs === highest.runs).length : 0;

  return {
    stands,
    current,
    highest,
    tiedHighestCount,
  };
}
