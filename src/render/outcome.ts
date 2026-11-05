export type RenderState = "applied" | "unchanged" | "failed";

// One native destination's result, per item and agent. A3 builds config effects and journal entries from these,
// so a destination that failed stays visible as failed instead of being reported as applied.
export interface RenderOutcome {
  item: string;
  agent: string;
  scope: string;
  layer: "config" | "source";
  before: string;
  after: string;
  state: RenderState;
  reason_code?: string;
  file?: string;
}

export interface RenderResults {
  outcomes?: RenderOutcome[];
}
