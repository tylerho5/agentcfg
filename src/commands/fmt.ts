import type { Result } from "../output.js";
import { fmtPolicy } from "../policy/edit.js";
import { propose } from "./change.js";
import type { Invocation } from "./common.js";

export function fmtCommand(inv: Invocation): Promise<Result> {
  return propose(inv, () => ({
    op: "fmt", summary: "Sorted the policy", items: [], targets: [],
    edit: fmtPolicy,
    alreadyText: () => "The policy is already in fmt order. Nothing was written",
  }));
}
