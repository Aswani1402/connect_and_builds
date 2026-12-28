import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { lookupRfqShortShare } from "@/lib/rfq-short-link";
import { sqlOne } from "@/lib/neon";
import { rfqSubmissionClosesAt } from "@/lib/rfq-collection";
import ShortRfqQuoteForm from "@/components/procurement/ShortRfqQuoteForm";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const metadata: Metadata = {
  title: "Request for quotation | Connect and Build",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function CompactQuotationPage({ params }: { params: Promise<{code: string}> }) {
  const {code} = await params;
  const rfq = await lookupRfqShortShare(code);
  if (!rfq) notFound();
  const requirement = await sqlOne<any>("select status from requirements where id=$1 and org_id=$2", [rfq.requirement_id, rfq.org_id]);
  if (!requirement) notFound();
  const closesAt = rfqSubmissionClosesAt(rfq);
  const deadline = closesAt ? Date.parse(closesAt) : NaN;
  const open = ["open", "issued", "active", "submitted"].includes(String(rfq.status).toLowerCase())
    && ["submitted", "rfq_created", "quoted"].includes(String(requirement.status).toLowerCase())
    && Number.isFinite(deadline) && deadline > Date.now();
  // Do not expose materials, quote history or builder details via a closed
  // public capability. The owner's authenticated RFQ history remains separate.
  if (!open) return <div className="max-w-xl mx-auto px-4 py-16">
    <section className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] space-y-4">
      <h1 className="text-xl font-black uppercase">RFQ no longer accepting quotations</h1>
      <p className="text-sm font-semibold">The quotation deadline has passed or the builder has closed this request. Please contact the builder if you need a new invitation.</p>
      <Link href="/" className="inline-block bg-[#B94D24] text-white border-2 border-[#2C2624] px-4 py-2 font-black">Go to home</Link>
    </section>
  </div>;
  return <ShortRfqQuoteForm key={code} rfqId={rfq.id} code={code}/>;
}
