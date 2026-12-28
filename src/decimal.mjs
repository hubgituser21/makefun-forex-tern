// Decimal strings on a venue's grid. Orders carry strings, never JSON numbers,
// and every price and quantity has to be an exact multiple of the instrument's step.

/** Splits "0.0001" into its integer count of the last decimal place and the number of places. */
function parseStep(step) {
  const text = String(step);
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(`Not a step: ${text}`);
  const [whole, frac = ''] = text.split('.');
  const places = frac.replace(/0+$/, '').length;
  const units = BigInt(whole + frac.slice(0, places));
  if (units <= 0n) throw new Error(`Not a step: ${text}`);
  return { units, places };
}

/** `value` moved onto the grid of `step`, as a decimal string. `mode` is floor, ceil or round. */
export function onGrid(value, step, mode = 'floor') {
  if (!Number.isFinite(value) || value < 0) throw new Error(`Not a quantity or price: ${value}`);
  const { units, places } = parseStep(step);
  const steps = value / Number(step);
  // A hair of tolerance keeps 0.3/0.1 = 2.9999999999999996 at 3.
  const eps = Math.max(1e-7, steps * 1e-12);
  const count = mode === 'floor' ? Math.floor(steps + eps) : mode === 'ceil' ? Math.ceil(steps - eps) : Math.round(steps);
  const total = (BigInt(count) * units).toString().padStart(places + 1, '0');
  return places === 0 ? total : `${total.slice(0, -places)}.${total.slice(-places)}`;
}

/** Whether a decimal string already sits on the grid. */
export function isOnGrid(text, step) {
  return Number(onGrid(Number(text), step, 'round')) === Number(text);
}
