import { NextRequest, NextResponse } from 'next/server';
import { discoverPromotions, promotionEnabled, inactiveBoard } from '@/lib/sponsorship';
import { cleanTargets, SponsorInputError } from '@/lib/sponsorship-query';
export const runtime='nodejs'; export const dynamic='force-dynamic';
const json=(body:unknown,status=200)=>NextResponse.json(body,{status,headers:{'Cache-Control':'no-store'}});
export async function GET(req:NextRequest) {
  if (!promotionEnabled()) return json(inactiveBoard());
  try {
    const p=new URL(req.url).searchParams;
    const targetKinds=[['material_id','material'],['service_id','service'],['subcategory_id','material_subcategory'],['service_category_id','service_category']];
    const targets=cleanTargets(targetKinds.filter(([key])=>p.has(key)).map(([key,kind])=>({kind,id:p.get(key)})));
    if(targets.length!==1) return json({detail:'Choose one material, service or category.'},400);
    const town=(p.get('town')||'').trim();if(town.length>100) return json({detail:'Invalid town.'},400);
    const board=await discoverPromotions(targets,town);
    if(!board.scope_name) return json({detail:'Catalogue selection not found.'},404);
    return json(board);
  } catch(err) {return err instanceof SponsorInputError?json({detail:err.message},400):json({detail:'Sponsored rankings are temporarily unavailable.'},503);}
}
