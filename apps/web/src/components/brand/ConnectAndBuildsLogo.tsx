import React from "react";

interface LogoProps {
  showTagline?: boolean;
  size?: "sm" | "md" | "lg";
  variant?: "onDark" | "onLight";
  logoSrc?: string;
}

type MarkVariant = "onDark" | "onLight";

export function ConnectAndBuildsMark({
  size = 40,
  variant = "onLight",
}: {
  size?: number;
  variant?: MarkVariant;
}) {
  // Two complementary house/link strokes, matching the supplied brand mark.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
      data-brand-mark="connected-house"
      data-variant={variant}
      className="shrink-0"
    >
      <rect width="48" height="48" rx="3" fill="#FEF7EC" />
      <path d="M7.5 19.5 18.8 9.5 30 19.5V28" stroke="#7D301A" strokeWidth="4.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M17.3 22V30.7L29.7 38.8 40.4 30.4" stroke="#B94D24" strokeWidth="4.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export default function ConnectAndBuildsLogo({
  showTagline = true,
  size = "md",
  variant = "onLight",
  logoSrc,
}: LogoProps) {
  const iconSize = size === "sm" ? 30 : size === "lg" ? 46 : 38;
  const titleClass =
    size === "sm"
      ? "text-sm font-black tracking-tight"
      : size === "lg"
      ? "text-2xl font-black tracking-tight"
      : "text-base xl:text-lg font-black tracking-tight";
  const wordColor = variant === "onDark" ? "text-[#FEF7EC]" : "text-[#2C2624]";
  const accentColor = variant === "onDark" ? "text-[#FFE1C3]" : "text-[#B94D24]";
  const tagColor = variant === "onDark" ? "text-[#FEF7EC]/70" : "text-[#2C2624]/60";

  if (logoSrc) {
    return (
      <span className="inline-flex min-w-0 items-center select-none">
        <img
          src={logoSrc}
          alt="Connect and Builds"
          className={size === "sm" ? "h-7 w-auto" : size === "lg" ? "h-11 w-auto" : "h-9 w-auto"}
        />
      </span>
    );
  }

  return (
    <span className="inline-flex min-w-0 items-center gap-2.5 select-none">
      <ConnectAndBuildsMark size={iconSize} variant={variant} />
      <span className="flex min-w-0 flex-col leading-none">
        <span className={`${titleClass} ${wordColor} whitespace-nowrap uppercase`}>
          Connect <span className={accentColor}>and Builds</span>
        </span>
        {showTagline && (
          <span className={`mt-1.5 hidden text-[9px] font-bold uppercase tracking-[0.18em] xl:block ${tagColor}`}>
            Connect &bull; Construct &bull; Grow
          </span>
        )}
      </span>
    </span>
  );
}
