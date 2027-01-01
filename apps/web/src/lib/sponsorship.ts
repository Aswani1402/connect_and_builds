import { sqlOne } from "@/lib/neon";
import { promotionDiscoverySql, parseBoard, type SponsorTarget } from "./sponsorship-query";
import { testWalletEnabled } from "./sponsorship-rules";
import type { SponsorBoard } from "./sponsorship-policy";
export const promotionEnabled = () => process.env.SPONSORED_DISCOVERY_ENABLED === "1";
export const inactiveBoard = (): SponsorBoard => ({enabled:false,diamond:[],daily:[]});
export async function discoverPromotions(targets: SponsorTarget[], town = ""): Promise<SponsorBoard> {
  if (!promotionEnabled()) return inactiveBoard();
  if (targets.length === 0) return {enabled:true,diamond:[],daily:[]};
  const row = await sqlOne<any>(promotionDiscoverySql,[JSON.stringify(targets),town,testWalletEnabled()]);
  if (!row) throw new Error('Sponsorship board unavailable');
  return {...parseBoard(row),test_only:testWalletEnabled()};
}
