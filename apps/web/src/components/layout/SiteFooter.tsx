import Link from "next/link";
import ConnectAndBuildsLogo from "@/components/brand/ConnectAndBuildsLogo";

const instagramUrl =
  process.env.NEXT_PUBLIC_INSTAGRAM_URL ||
  process.env.NEXT_PUBLIC_SOCIAL_INSTAGRAM_URL ||
  "";
const youtubeUrl =
  process.env.NEXT_PUBLIC_YOUTUBE_URL ||
  process.env.NEXT_PUBLIC_SOCIAL_YOUTUBE_URL ||
  "";

function InstagramIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="h-5 w-5">
      <rect x="3" y="3" width="18" height="18" rx="5" />
      <circle cx="12" cy="12" r="4" />
      <circle cx="17.2" cy="6.8" r="1" fill="currentColor" stroke="none" />
    </svg>
  );
}

function YouTubeIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="h-5 w-5">
      <rect x="2.5" y="5.5" width="19" height="13" rx="4" />
      <path d="M10 9.5v5l4.5-2.5L10 9.5Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export default function SiteFooter() {
  return (
    <footer className="border-t-4 border-[#2C2624] bg-[#7D301A] text-[#FEF7EC]">
      <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-5 sm:px-6 lg:px-8">
        <ConnectAndBuildsLogo size="sm" variant="onDark" showTagline={false} />

        <div className="flex flex-wrap items-center gap-3 sm:gap-5">
          {instagramUrl.startsWith("http") ? (
            <a
              href={instagramUrl}
              target="_blank"
              rel="noreferrer noopener"
              aria-label="Connect and Builds on Instagram"
              title="Connect and Builds on Instagram"
              className="inline-flex h-10 w-10 items-center justify-center border-2 border-white/70 bg-white/10 text-white shadow-[3px_3px_0px_0_#2C2624] transition hover:bg-white hover:text-[#7D301A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#7D301A]"
            >
              <InstagramIcon />
            </a>
          ) : (
            <span
              aria-label="Instagram URL not configured"
              title="Instagram URL not configured — set NEXT_PUBLIC_INSTAGRAM_URL"
              aria-disabled="true"
              className="inline-flex h-10 w-10 cursor-not-allowed items-center justify-center border-2 border-white/40 bg-white/5 text-white/70 shadow-[3px_3px_0px_0_#2C2624]/40"
            >
              <InstagramIcon />
            </span>
          )}

          {youtubeUrl.startsWith("http") ? (
            <a
              href={youtubeUrl}
              target="_blank"
              rel="noreferrer noopener"
              aria-label="Connect and Builds on YouTube"
              title="Connect and Builds on YouTube"
              className="inline-flex h-10 w-10 items-center justify-center border-2 border-white/70 bg-white/10 text-white shadow-[3px_3px_0px_0_#2C2624] transition hover:bg-white hover:text-[#7D301A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#7D301A]"
            >
              <YouTubeIcon />
            </a>
          ) : (
            <span
              aria-label="YouTube URL not configured"
              title="YouTube URL not configured — set NEXT_PUBLIC_YOUTUBE_URL"
              aria-disabled="true"
              className="inline-flex h-10 w-10 cursor-not-allowed items-center justify-center border-2 border-white/40 bg-white/5 text-white/70 shadow-[3px_3px_0px_0_#2C2624]/40"
            >
              <YouTubeIcon />
            </span>
          )}

          <Link
            href="/privacy-policy"
            className="text-xs font-black uppercase tracking-wide text-[#FEF7EC] underline-offset-4 transition hover:text-[#FFE1C3] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE1C3] focus-visible:ring-offset-2 focus-visible:ring-offset-[#7D301A]"
          >
            Privacy Policy
          </Link>

          <span className="text-xs font-bold text-[#FEF7EC]/85">© 2026 Connect and Builds</span>
        </div>
      </div>
    </footer>
  );
}
