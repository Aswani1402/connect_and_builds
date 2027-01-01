export const DIAMOND_PAISE = BigInt(50_000);
export const MIN_BID_STEP = BigInt(1_000); // ₹10
export const MAX_BID = BigInt(49_900); // ₹499
export const TOPUP_CHOICES = [BigInt(10_000), BigInt(50_000), BigInt(100_000)];
export class PromotionRuleError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
export function amount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value)) throw new PromotionRuleError('Enter a positive integer-paise amount.');
  return BigInt(value);
}
export function nextMinimum(leader: bigint, own: bigint): bigint {
  return own + MIN_BID_STEP;
}
export function bidDebit(total: bigint, leader: bigint, own: bigint, balance: bigint): bigint {
  if (total > MAX_BID || total % BigInt(100) !== BigInt(0)) throw new PromotionRuleError('Whole-rupee bid required, maximum ₹499.');
  if (total <= own || total < nextMinimum(leader, own)) throw new PromotionRuleError('Raise your own bid by at least ₹10. The ₹499 maximum still applies.',409);
  const debit = total-own;
  if(debit>balance) throw new PromotionRuleError('Insufficient test wallet balance.',409);
  return debit;
}
export function testWalletEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.SPONSORED_DISCOVERY_ENABLED !== '1' || env.SPONSORSHIP_TEST_WALLET_ENABLED !== '1' ||
      env.NODE_ENV === 'production' || env.VERCEL || env.LOCAL_SQL_ADAPTER !== 'postgres') return false;
  try {
    const u = new URL(env.DATABASE_URL || '');
    return ['postgres:','postgresql:'].includes(u.protocol) && u.hostname === '127.0.0.1' && !u.search && !u.hash &&
      /^\/nb_test_sponsor_[a-z0-9_]+$/.test(u.pathname);
  } catch { return false; }
}
