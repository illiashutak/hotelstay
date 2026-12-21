/** Minor units as text, in integer arithmetic. */
export function money(minor: number, currency: string): string {
  const amount = BigInt(minor);
  const cents = String(amount % 100n).padStart(2, '0');
  return `${(amount / 100n).toLocaleString('uk-UA')},${cents} ${currency}`;
}

export function addDays(date: string, days: number): string {
  const time = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(time).toISOString().slice(0, 10);
}
