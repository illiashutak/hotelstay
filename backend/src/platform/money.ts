/** Minor units as a JSON integer; refuses a value that a JSON number cannot hold exactly. */
export function minorToJson(amount: bigint): number {
  if (amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`amount ${amount} does not fit into a JSON number`);
  }
  return Number(amount);
}
