/** A formula finished as other sheet programs finish it on Enter: an open text first, then each missing ")". */
export function closeFormula(formula: string): string {
  let open = 0;
  let quote = '';
  for (const char of formula) {
    // A doubled quote closes and opens again, which comes to the same.
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') open += 1;
    else if (char === ')' && open > 0) open -= 1;
  }
  // Where a sheet name ends cannot be guessed.
  return quote === "'" ? formula : formula + quote + ')'.repeat(open);
}
