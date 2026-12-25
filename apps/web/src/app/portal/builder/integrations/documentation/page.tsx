import Link from "next/link";
import guide from "./guide.json";

export const metadata = { title: "External Procurement API Documentation | Connect and Build" };

export default function BuilderIntegrationDocumentationPage() {
  return <main className="max-w-6xl mx-auto px-4 sm:px-8 py-8 space-y-6">
    <Link href="/portal/builder/integrations" className="text-sm font-bold underline">← Back to integrations</Link>
    <header className="border-b-4 border-[#2C2624] pb-5">
      <p className="text-xs tracking-widest font-bold uppercase text-[#7D301A]">Developer resources · API v1.3</p>
      <h1 className="text-3xl sm:text-4xl font-black mt-2">External Procurement API Guide</h1>
      <p className="mt-3 text-base">Everything your builder organisation and external application need to connect, exchange RFQs and quotations, and verify delivery.</p>
      <div className="flex flex-wrap gap-3 mt-5">
        <a download href="/docs/integration-guide.pdf" className="border-2 border-[#2C2624] bg-[#B94D24] text-white px-4 py-2 font-bold shadow-[3px_3px_0px_#2C2624]">Download PDF guide</a>
        <a download href="/docs/integration.openapi.json" className="border-2 border-[#2C2624] bg-white px-4 py-2 font-bold">Download OpenAPI JSON</a>
        <a download href="/docs/integration-guide.md" className="border-2 border-[#2C2624] bg-white px-4 py-2 font-bold">Download Markdown</a>
      </div>
    </header>
    <div className="grid lg:grid-cols-[230px_minmax(0,1fr)] gap-8 items-start">
      <nav aria-label="Documentation contents" className="lg:sticky lg:top-6 border-l-4 border-[#B94D24] pl-4 space-y-3">
        <h2 className="font-bold">On this page</h2>
        {guide.map((section,index)=><a key={index} href={"#section-"+(index+1)} className="block text-sm underline decoration-[#D8D2CD] hover:text-[#B94D24]">{section.title}</a>)}
      </nav>
      <article className="min-w-0 bg-white border-2 border-[#2C2624] px-5 sm:px-8 py-6 space-y-8">
        {guide.map((section,index)=><section key={index} id={"section-"+(index+1)} className="scroll-mt-8 space-y-3">
          <h2 className="text-xl font-bold text-[#7D301A] border-b border-[#D8D2CD] pb-2">{section.title}</h2>
          {section.paragraphs.map((paragraph,i)=><p key={i} className="text-sm sm:text-base leading-relaxed">{paragraph}</p>)}
          {"code" in section && section.code && <pre className="overflow-x-auto bg-[#FEF7EC] p-4 border-2 border-[#2C2624] text-xs leading-relaxed whitespace-pre-wrap break-words">{section.code}</pre>}
        </section>)}
      </article>
    </div>
  </main>;
}
