import { expect, it } from "vitest";
import { exitCode, type NeedsYou, type Result, type Status } from "../src/output.js";

// The differential vectors printed by lean/Model/OutcomeAlgebra.lean (exitVectors). The Lean model
// proves the same table for every input; this test holds the production function to those vectors.
const VECTORS: [Status, number, number, number][] = [
  ["applied", 0, 2, 0],
  ["applied", 1, 0, 1],
  ["applied", 2, 2, 1],
  ["no_change", 0, 0, 0],
  ["no_change", 1, 2, 1],
  ["no_change", 2, 0, 1],
  ["planned", 0, 0, 0],
  ["planned", 1, 2, 2],
  ["planned", 2, 0, 0],
  ["refused", 0, 2, 2],
  ["refused", 2, 0, 2],
  ["conflict", 0, 0, 3],
  ["conflict", 1, 2, 3],
  ["planned", 0, 1, 1],
];

const needs = (n: number): NeedsYou[] => Array.from({ length: n }, () => ({ reason_code: "test", action: "Act." }));
const result = (status: Status, count: number, plannedExit: number): Result => ({
  status, changed: [], effect: [], unchanged: [], needsYou: needs(count), next: [], plannedExit: plannedExit as 0 | 1 | 2,
});

it.each(VECTORS)("exitCode(%s, %i needs, plannedExit %i) is %i", (status, count, plannedExit, code) => {
  expect(exitCode(result(status, count, plannedExit))).toBe(code);
});
