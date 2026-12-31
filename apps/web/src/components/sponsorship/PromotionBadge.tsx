import { badgeLabels, badgeTones, type SponsorBadge } from '@/lib/sponsorship-policy';
// Paid placement badges never imply verification; green verification remains
// the existing vendor trust component and is not computed from a payment.
export function PromotionBadge({badge,rank}: {badge:SponsorBadge;rank?:number|null}) {
  return <span className={`inline-flex border-2 px-2 py-1 text-[10px] font-black tracking-wide ${badgeTones[badge]}`}>{badge==='diamond'?'◆ ':badge==='gold'?'★ ':''}{badgeLabels[badge]}{badge==='top10'&&rank?` · #${rank}`:''}</span>;
}
