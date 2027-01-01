export type SponsorBadge = "diamond" | "gold" | "silver" | "bronze" | "top10";
export type SponsorMatch = { vendor_id: string; badge: SponsorBadge; rank: number | null };
export type SponsorCard = SponsorMatch & { name: string; town: string | null; bid_amount_paise: string | null };
export type SponsorBoard = { enabled: boolean; test_only?: boolean; scope_name?: string; frozen?: boolean; closes_at?: string | null; diamond: SponsorCard[]; daily: SponsorCard[] };
export const badgeLabels: Record<SponsorBadge, string> = { diamond: "DIAMOND · PREMIUM", gold: "GOLD · #1", silver: "SILVER · #2", bronze: "BRONZE · #3", top10: "TOP 10" };
export const badgeTones: Record<SponsorBadge, string> = { diamond: "bg-[#E1F5FD] border-[#286A8F] text-[#164D69]", gold: "bg-[#FFE7A1] border-[#8F631B] text-[#6B4311]", silver: "bg-[#E7EAEE] border-[#59636E] text-[#36414D]", bronze: "bg-[#F6D2B8] border-[#995A30] text-[#713C1A]", top10: "bg-[#FEF7EC] border-[#2C2624] text-[#2C2624]" };
export function dailyBadge(rank: number): SponsorBadge {
  return rank === 1 ? "gold" : rank === 2 ? "silver" : rank === 3 ? "bronze" : "top10";
}
// Diamond always precedes daily ranks, without mixing the payment products.
export function priority(match: SponsorMatch): number {
  return match.badge === "diamond" ? 0 : (match.rank ?? 10);
}
export function bestMatches(matches: SponsorMatch[]): SponsorMatch[] {
  const result = new Map<string, SponsorMatch>();
  for (const m of matches) {
    const previous = result.get(m.vendor_id);
    if (!previous || priority(m) < priority(previous)) result.set(m.vendor_id, m);
  }
  return Array.from(result.values()).sort((a,b) => priority(a) - priority(b) || a.vendor_id.localeCompare(b.vendor_id));
}
// Never append a paid vendor to a recipient list. Only reorder already eligible,
// builder-reviewed candidates; anyone removed by the builder stays removed.
export function prioritizeExisting<T extends { id: string }>(candidates: T[], matches: SponsorMatch[]): T[] {
  const best = new Map(bestMatches(matches).map(m=>[m.vendor_id, priority(m)]));
  return candidates.map((item,index)=>({item,index,order:best.get(item.id)??99}))
    .sort((a,b)=>a.order-b.order||a.index-b.index).map(x=>x.item);
}
export function formatBid(paise: string): string {
  if (!/^\d+$/.test(paise)) return "—";
  const n = BigInt(paise), whole = n/BigInt(100), fraction = n%BigInt(100);
  return "₹" + whole.toLocaleString("en-IN") + (fraction ? "."+fraction.toString().padStart(2,"0") : "");
}
