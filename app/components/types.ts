import type { ProgramConfig } from "../engine";

export type Draft = ProgramConfig;
export type Rule = Draft["earnRules"][number];
/** Mutates a cloned draft: update((d) => { d.timezone = "UTC" }) */
export type Update = (fn: (d: Draft) => void) => void;
export interface Money {
  code: string;
  decimals: number;
  symbol: string;
}
