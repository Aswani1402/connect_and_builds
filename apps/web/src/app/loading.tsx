export default function Loading() {
  return <main role="status" aria-busy="true" aria-live="polite" className="mx-auto max-w-6xl px-5 py-10 text-[#2C2624]">
    <p className="mb-5 font-black uppercase text-sm">Loading page…</p>
    <div className="grid gap-4 motion-safe:animate-pulse sm:grid-cols-2" aria-hidden="true">
      {[0, 1, 2, 3].map(i => <div key={i} className="h-36 border-2 border-[#2C2624] bg-[#FFE1C3] shadow-[3px_3px_0px_#2C2624]" />)}
    </div>
  </main>;
}
