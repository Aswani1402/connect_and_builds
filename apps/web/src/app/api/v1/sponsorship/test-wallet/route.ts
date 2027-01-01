import {NextRequest,NextResponse} from 'next/server';
import {getAuthUser,isVendor} from '@/lib/server-auth';
import {executeTestCommand,getTestWallet,parseCommand,parseScope} from '@/lib/sponsorship-wallet';
import {PromotionRuleError,testWalletEnabled} from '@/lib/sponsorship-rules';
export const dynamic='force-dynamic';export const runtime='nodejs';
const json=(body:unknown,status=200)=>NextResponse.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
async function authorized(req:NextRequest){
  if(!testWalletEnabled())throw new PromotionRuleError('Test wallet disabled.',403);
  const user=await getAuthUser(req);
  if(!user)throw new PromotionRuleError('Sign in as a vendor.',401);
  if(!isVendor(user)||user.role!=='vendor_admin')throw new PromotionRuleError('Vendor administrator required.',403);
  return user;
}
const error=(e:unknown)=>e instanceof PromotionRuleError?json({detail:e.message},e.status):json({detail:'Test action unavailable. Retry with the same request key if outcome is uncertain.'},503);
export async function GET(req:NextRequest){
  try{const user=await authorized(req);const p=req.nextUrl.searchParams;return json(await getTestWallet(user.org_id,p.has('scope_id')?parseScope({id:p.get('scope_id'),kind:p.get('scope_kind')}):undefined));}catch(e){return error(e);}
}
export async function POST(req:NextRequest){
  try{const user=await authorized(req);let body;try{body=JSON.parse(await req.text());}catch{throw new PromotionRuleError('Invalid JSON.');}
    const key=req.headers.get('Idempotency-Key')||'';
    return json(await executeTestCommand(user.org_id,key,parseCommand(body)));
  }catch(e){return error(e);}
}
