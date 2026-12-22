import Link from "next/link";
import React from "react";
import { ConnectAndBuildsMark } from "@/components/brand/ConnectAndBuildsLogo";
import { getHomepageStatsData } from "@/lib/homepage-data";

export const dynamic = "force-dynamic";

const CATEGORY_DESCRIPTIONS: Record<string, string> = {
  Interior: "Tiles, flooring, gypsum boards, false ceilings, sanitaryware & interior fittings",
  Exterior: "Bricks, blocks, aggregates, M-Sand, roofing sheets & exterior drainage",
  "MEP & Building Services": "UPVC/CPVC pipes, pumps, cables, switchgear, lighting & solar systems",
  "Materials, Metals, Timber & Chemicals": "Cement, TMT rebar, structural steel, waterproofing chemicals & timber",
  "Machinery & Tools": "Concrete mixers, shuttering plates, scaffolding, power tools & compaction rigs",
  "Doors, Windows & Facades": "UPVC frames, flush & teak doors, hardware & architectural glazing",
  "Paints, Finishes & Coatings": "Wall putty, exterior emulsions, primers, wood finishes & coatings",
  "Landscape & Hardscape": "Paver blocks, kerbstones, natural stone & boundary materials",
  "Security & Surveillance": "CCTV cameras, boom barriers, fire alarms & access control hardware",
  "Healthcare & Hospital": "Modular cleanroom partitions, vinyl flooring & specialized fixtures",
};

const btn =
  "inline-flex items-center justify-center border-2 border-[#2C2624] px-5 py-3 text-xs font-black uppercase tracking-wide transition active:translate-x-[2px] active:translate-y-[2px] active:shadow-none sm:text-sm";

export default async function HomePage() {
  const stats = await getHomepageStatsData();

  return (
    <div className="space-y-16 bg-[#FEF7EC] py-10 text-[#2C2624] sm:space-y-20 sm:py-16">
      {/* Hero */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-center gap-8 border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624] sm:p-10 lg:grid-cols-12 lg:p-12">
          <div className="space-y-6 lg:col-span-7">
            <div className="inline-flex items-center gap-2 border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-1.5 text-[11px] font-black uppercase tracking-wider text-[#2C2624]">
              <ConnectAndBuildsMark size={18} />
              <span>Nationwide B2B Construction Procurement</span>
            </div>

            <h1 className="text-4xl font-black uppercase leading-[0.95] tracking-tight text-[#2C2624] sm:text-5xl lg:text-6xl">
              Find materials.
              <br />
              <span className="text-[#B94D24]">Connect with suppliers.</span>
            </h1>

            <p className="max-w-2xl text-sm font-medium leading-relaxed text-[#2C2624]/80 sm:text-base">
              One place to manage construction procurement: post material or service requirements,
              compare supplier quotations, and issue purchase orders — from any town or city across India.
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <Link
                href="/catalogue"
                className={`${btn} bg-[#B94D24] text-white shadow-[4px_4px_0px_#2C2624] hover:bg-[#7D301A]`}
              >
                Browse {stats.materialsCount.toLocaleString("en-IN")} Materials →
              </Link>
              <Link
                href="/services"
                className={`${btn} bg-[#FFE1C3] text-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:bg-white`}
              >
                Explore Services{stats.servicesCount > 0 ? ` (${stats.servicesCount})` : ""} →
              </Link>
              <Link
                href="/vendors"
                className={`${btn} bg-white text-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:bg-[#FEF7EC]`}
              >
                Search {stats.vendorsCount.toLocaleString("en-IN")} Vendors →
              </Link>
            </div>
          </div>

          {/* Live stats */}
          <div className="grid grid-cols-2 gap-4 lg:col-span-5">
            <Link
              href="/vendors"
              className="flex flex-col justify-between border-2 border-[#2C2624] bg-[#B94D24] p-5 text-white shadow-[4px_4px_0px_#2C2624] transition hover:-translate-y-0.5 hover:shadow-[4px_4px_0px_#2C2624]"
            >
              <div className="text-[10px] font-black uppercase tracking-wider text-white/90">
                Listed Suppliers
              </div>
              <div className="mt-3">
                <div className="text-3xl font-black tabular-nums sm:text-4xl">
                  {stats.vendorsCount.toLocaleString("en-IN")}
                </div>
                <div className="mt-1 text-[11px] font-bold text-white/85">
                  Suppliers across India
                </div>
              </div>
            </Link>

            <Link
              href="/catalogue"
              className="flex flex-col justify-between border-2 border-[#2C2624] bg-[#FFE1C3] p-5 text-[#2C2624] shadow-[4px_4px_0px_#2C2624] transition hover:-translate-y-0.5 hover:shadow-[4px_4px_0px_#2C2624]"
            >
              <div className="text-[10px] font-black uppercase tracking-wider">Materials Catalogue</div>
              <div className="mt-3">
                <div className="text-3xl font-black tabular-nums sm:text-4xl">
                  {stats.materialsCount.toLocaleString("en-IN")}
                </div>
                <div className="mt-1 text-[11px] font-bold text-[#2C2624]/80">
                  {stats.categoriesCount} categories &amp; {stats.subcategoriesCount} subcategories
                </div>
              </div>
            </Link>

            <Link
              href="/services"
              className="flex flex-col justify-between border-2 border-[#2C2624] bg-white p-5 text-[#2C2624] shadow-[4px_4px_0px_#2C2624] transition hover:-translate-y-0.5 hover:shadow-[4px_4px_0px_#2C2624]"
            >
              <div className="text-[10px] font-black uppercase tracking-wider text-[#B94D24]">
                Services &amp; Rentals
              </div>
              <div className="mt-3">
                <div className="text-3xl font-black tabular-nums sm:text-4xl">
                  {stats.servicesCount > 0 ? stats.servicesCount.toLocaleString("en-IN") : "Live"}
                </div>
                <div className="mt-1 text-[11px] font-bold text-[#2C2624]/75">
                  Machinery, labs &amp; trade packages
                </div>
              </div>
            </Link>

            <div className="flex flex-col justify-between border-2 border-[#2C2624] bg-[#2C2624] p-5 text-white shadow-[4px_4px_0px_#B94D24]">
              <div className="text-[10px] font-black uppercase tracking-wider text-[#FFE1C3]">
                Workflow Guardrails
              </div>
              <div className="mt-3">
                <div className="text-2xl font-black uppercase sm:text-3xl">Integer-safe</div>
                <div className="mt-1 text-[11px] font-bold text-[#FEF7EC]/85">
                  Integer paise &amp; manual PO sign-off
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Construction Materials */}
      <section className="mx-auto max-w-7xl space-y-6 px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col justify-between gap-2 border-b-4 border-[#2C2624] pb-3 sm:flex-row sm:items-end">
          <div>
            <h2 className="text-2xl font-black uppercase tracking-tight text-[#2C2624] sm:text-3xl">
              Construction Materials
            </h2>
            <p className="mt-1 text-xs font-bold text-[#2C2624]/70 sm:text-sm">
              {stats.categoriesCount} primary classifications &bull; {stats.subcategoriesCount}{" "}
              subcategories connected to suppliers
            </p>
          </div>
          <Link
            href="/catalogue"
            className="text-xs font-black uppercase tracking-wide text-[#B94D24] hover:text-[#2C2624] hover:underline"
          >
            View All Materials →
          </Link>
        </div>

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {stats.categories.map((c) => (
            <Link
              key={c.id}
              href={`/catalogue?category=${encodeURIComponent(c.name)}`}
              className="group flex flex-col justify-between border-2 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] transition hover:-translate-y-1 hover:bg-[#FEF7EC] hover:shadow-[4px_4px_0px_#2C2624]"
            >
              <div>
                <div className="mb-2 flex items-start justify-between gap-2">
                  <h3 className="text-sm font-black uppercase leading-tight text-[#2C2624] transition group-hover:text-[#B94D24]">
                    {c.name}
                  </h3>
                  <span className="whitespace-nowrap border-2 border-[#2C2624] bg-[#FFE1C3] px-2 py-0.5 text-[10px] font-black text-[#2C2624]">
                    {c.materials_count.toLocaleString("en-IN")}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-[#2C2624]/70">
                  {CATEGORY_DESCRIPTIONS[c.name] ||
                    "Verified specifications, grades, and local supplier listings"}
                </p>
              </div>
              <div className="mt-4 flex items-center justify-between border-t-2 border-[#2C2624] pt-3 text-[11px] font-black uppercase tracking-wide text-[#B94D24]">
                <span>Browse Products</span>
                <span className="transition-transform group-hover:translate-x-1">→</span>
              </div>
            </Link>
          ))}
        </div>
      </section>

      {/* Lifecycle */}
      <section className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="space-y-8 border-4 border-[#2C2624] bg-[#2C2624] p-6 text-white shadow-[4px_4px_0px_#B94D24] sm:p-10">
          <div className="flex flex-col justify-between gap-4 border-b-2 border-white/15 pb-5 sm:flex-row sm:items-end">
            <div className="space-y-2">
              <span className="inline-block border-2 border-[#2C2624] bg-[#FFE1C3] px-2.5 py-1 text-[10px] font-black uppercase tracking-wider text-[#2C2624]">
                Governed Workflow
              </span>
              <h2 className="text-2xl font-black uppercase tracking-tight sm:text-3xl">
                End-to-End Procurement Lifecycle
              </h2>
              <p className="text-xs font-medium text-[#FEF7EC]/80 sm:text-sm">
                From site indent or Builder API request to manual Purchase Order issuance in 4
                auditable stages.
              </p>
            </div>
            <Link
              href="/post-requirement"
              className="inline-flex items-center justify-center self-start border-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-2.5 text-xs font-black uppercase tracking-wide text-[#2C2624] shadow-[3px_3px_0px_#FEF7EC] transition hover:bg-white active:translate-x-[2px] active:translate-y-[2px] active:shadow-none sm:self-auto"
            >
              Post a Requirement →
            </Link>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {[
              {
                n: 1,
                bg: "bg-[#B94D24] text-white",
                title: "Post Requirement",
                copy: "Submit project line items in the portal or push Purchase Requests from an external Builder ERP via API.",
              },
              {
                n: 2,
                bg: "bg-[#FFE1C3] text-[#2C2624]",
                title: "Match & Dispatch RFQ",
                copy: "Send identity-bound signed RFQ invitations to matched suppliers across Indian towns and cities.",
              },
              {
                n: 3,
                bg: "bg-[#FEF7EC] text-[#2C2624]",
                title: "Compare Quotations",
                copy: "Quantities and units stay server-locked while vendors submit unit rates, GST, and delivery lead times.",
              },
              {
                n: 4,
                bg: "bg-white text-[#2C2624]",
                title: "Approve & Issue PO",
                copy: "Authorized builder approvers review comparisons and manually issue sequential Purchase Orders.",
              },
            ].map((step) => (
              <div
                key={step.n}
                className="space-y-2 border-2 border-[#FEF7EC]/25 bg-white/5 p-5"
              >
                <div
                  className={`flex h-8 w-8 items-center justify-center border-2 border-[#2C2624] text-xs font-black ${step.bg}`}
                >
                  {step.n}
                </div>
                <h4 className="text-sm font-black uppercase text-white">{step.title}</h4>
                <p className="text-xs leading-relaxed text-[#FEF7EC]/75">{step.copy}</p>
              </div>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}
