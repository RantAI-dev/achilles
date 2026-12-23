// The cases of gen.ts, each about one reading rule of docs/slides.md. Every value of `deck` is
// worked out here from the rules.

import * as edges from "./cases-edges";
import * as page from "./cases-pages";
import * as inherit from "./cases-inherit";
import * as tables from "./cases-tables";
import * as values from "./cases-values";
import type { Case } from "./documents";

export const cases: Case[] = [
  ...page.cases,
  ...inherit.cases,
  ...tables.cases,
  ...edges.cases,
  ...values.cases,
];
