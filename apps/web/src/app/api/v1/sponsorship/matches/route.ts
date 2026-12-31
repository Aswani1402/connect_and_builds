import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, isBuilder } from '@/lib/server-auth';
import { discoverPromotions, promotionEnabled } from '@/lib/sponsorship';
import { cleanTargets, SponsorInputError } from '@/lib/sponsorship-query';
import { bestMatches } from '@/lib/sponsorship-policy';
export const runtime='nodejs'; export const dynamic='force-dynamic';
const json=(body:unknown,status=200)=>NextResponse.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
// Read-only preview; never creates invitations, sends messages or alters RFQs.
export async function POST(req:NextRequest) {
  try {
    const user=await getAuthUser(req);if(!user)return json({detail:'Sign in as a builder.'},401);
    if(user.org_type!=='builder'||!isBuilder(user))return json({detail:'Builder account required.'},403);
    if(!promotionEnabled())return json({enabled:false,matches:[]});
    const body=await req.json().catch(()=>null); const targets=cleanTargets(body?.targets,true);
    const board=await discoverPromotions(targets);
    return json({enabled:true,matches:bestMatches([...board.diamond,...board.daily].map(({vendor_id,badge,rank})=>({vendor_id,badge,rank})))});
  } catch(err){return err instanceof SponsorInputError?json({detail:err.message},400):json({detail:'Sponsored matches are unavailable.'},503);}
}
