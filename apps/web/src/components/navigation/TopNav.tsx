"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import LocationModal from "@/components/location/LocationModal";
import SignInSelectionModal from "@/components/auth/SignInSelectionModal";
import ConnectAndBuildsLogo from "@/components/brand/ConnectAndBuildsLogo";

interface AuthUser {
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  org_type: string;
  org_name?: string;
}

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#FFE1C3] focus-visible:ring-offset-2 focus-visible:ring-offset-[#7D301A]";

export default function TopNav() {
  const pathname = usePathname();
  const router = useRouter();

  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [userMenuOpen, setUserMenuOpen] = useState(false);

  const [locationModalOpen, setLocationModalOpen] = useState(false);
  const [currentLocation, setCurrentLocation] = useState("India");

  const [signInModalOpen, setSignInModalOpen] = useState(false);
  const [signInPrompt, setSignInPrompt] = useState<string | undefined>(undefined);
  const [signInNextPath, setSignInNextPath] = useState<string | undefined>(undefined);
  const [notification, setNotification] = useState<string | null>(null);

  useEffect(() => {
    try {
      const storedToken = localStorage.getItem("nb_token");
      const storedUser = localStorage.getItem("nb_user");
      if (storedToken && storedUser) {
        setCurrentUser(JSON.parse(storedUser));
      } else {
        setCurrentUser(null);
      }
      const storedLoc = localStorage.getItem("nb_location");
      if (storedLoc) {
        setCurrentLocation(storedLoc);
      }
    } catch (e) {
      console.error("Error reading session state:", e);
    } finally {
      setIsAuthLoading(false);
    }

    const handleStorageChange = () => {
      try {
        const storedToken = localStorage.getItem("nb_token");
        const storedUser = localStorage.getItem("nb_user");
        if (storedToken && storedUser) {
          setCurrentUser(JSON.parse(storedUser));
        } else {
          setCurrentUser(null);
        }
        const storedLoc = localStorage.getItem("nb_location");
        if (storedLoc) setCurrentLocation(storedLoc);
      } catch (e) {
        console.error(e);
      }
    };

    window.addEventListener("storage", handleStorageChange);
    return () => window.removeEventListener("storage", handleStorageChange);
  }, [pathname]);

  const isAuthorizedBuilder = Boolean(
    currentUser &&
      (currentUser.role === "admin" ||
        currentUser.role === "buyer" ||
        currentUser.role === "approver" ||
        currentUser.org_type === "builder")
  );
  const isVendorUser = Boolean(
    currentUser && (currentUser.org_type === "vendor" || currentUser.role === "vendor_admin")
  );
  const isAdmin = currentUser?.role === "admin";
  const homePath = isAdmin ? "/admin" : isAuthorizedBuilder ? "/portal/builder" : isVendorUser ? "/portal/vendor" : "/";
  const dashboardActive =
    pathname === "/admin" || pathname.startsWith("/portal/admin") ||
    pathname === "/purchase-management" ||
    pathname.startsWith("/portal/builder") ||
    pathname.startsWith("/portal/vendor");

  const handleSelectLocation = (newLoc: string) => {
    setCurrentLocation(newLoc);
    try {
      localStorage.setItem("nb_location", newLoc);
      window.dispatchEvent(new Event("nb-location-changed"));
    } catch (e) {
      console.error(e);
    }
  };

  const handleSignOut = () => {
    localStorage.removeItem("nb_token");
    localStorage.removeItem("nb_user");
    setCurrentUser(null);
    setUserMenuOpen(false);
    router.push("/");
  };

  const handlePostRequirementClick = (e: React.MouseEvent) => {
    e.preventDefault();
    if (!currentUser) {
      setSignInPrompt("Sign in as a Builder to post a new purchase requirement");
      setSignInNextPath("/post-requirement");
      setSignInModalOpen(true);
      return;
    }
    if (isAuthorizedBuilder) {
      router.push("/post-requirement");
    } else {
      setNotification("Posting requirements is reserved for Builder accounts. You are signed in as a Supplier.");
      setTimeout(() => setNotification(null), 5000);
    }
  };

  const handleDashboardClick = (e: React.MouseEvent) => {
    e.preventDefault();
    if (!currentUser) {
      setSignInPrompt("Sign in to open your dashboard");
      setSignInNextPath("/portal/builder");
      setSignInModalOpen(true);
      return;
    }
    if (isAdmin) {
      router.push("/admin");
    } else if (isVendorUser) {
      router.push("/portal/vendor");
    } else {
      router.push("/portal/builder");
    }
  };

  const openSignInModal = () => {
    setSignInPrompt(undefined);
    setSignInNextPath(undefined);
    setSignInModalOpen(true);
  };

  const navItemClass = (active: boolean) =>
    `inline-flex items-center border-b-4 px-2 py-2 text-[11px] font-black uppercase tracking-wider whitespace-nowrap transition-colors xl:px-3 xl:text-xs ${focusRing} ${
      active
        ? "border-[#FFE1C3] text-[#FFE1C3]"
        : "border-transparent text-[#FEF7EC] hover:border-[#B94D24] hover:text-[#FFE1C3]"
    }`;

  const primaryLinks = [
    { href: "/", label: "Home" },
    { href: "/catalogue", label: "Materials" },
    { href: "/services", label: "Services" },
    { href: "/vendors", label: "Vendors" },
  ];

  return (
    <>
      <header className="sticky top-0 z-40 select-none border-b-4 border-[#2C2624] bg-[#7D301A] text-[#FEF7EC] shadow-[0_4px_0_0_#2C2624]">
        {notification && (
          <div className="flex items-center justify-between border-b-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-2 text-center text-xs font-black uppercase tracking-wide text-[#2C2624]">
            <span>{notification}</span>
            <button
              type="button"
              onClick={() => setNotification(null)}
              aria-label="Dismiss notification"
              className={`ml-2 border-2 border-[#2C2624] bg-white px-1.5 text-xs font-black text-[#2C2624] hover:bg-[#B94D24] hover:text-white ${focusRing}`}
            >
              ✕
            </button>
          </div>
        )}

        <div className="mx-auto flex w-full max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6 lg:px-8">
          {/* Left: logo + primary navigation in the same horizontal bar */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 xl:gap-x-6">
            <Link href={homePath} aria-label="Connect and Builds home" className={`shrink-0 ${focusRing}`}>
              <ConnectAndBuildsLogo size="md" variant="onDark" />
            </Link>

            <nav aria-label="Primary navigation" className="flex flex-wrap items-center gap-0.5 xl:gap-1">
              {primaryLinks.map((item) => {
                const active =
                  item.href === "/"
                    ? pathname === "/"
                    : pathname === item.href || pathname.startsWith(item.href + "/");
                return (
                  <Link
                    key={item.href}
                    href={item.href === "/" ? homePath : item.href}
                    aria-current={active ? "page" : undefined}
                    className={navItemClass(active)}
                  >
                    {item.label}
                  </Link>
                );
              })}
              <button
                type="button"
                onClick={handleDashboardClick}
                aria-current={dashboardActive ? "page" : undefined}
                className={navItemClass(dashboardActive)}
              >
                Dashboard
              </button>
            </nav>
          </div>

          {/* Right: location, primary action, account */}
          <div className="flex w-full flex-wrap items-center justify-end gap-2 lg:w-auto xl:gap-3">
            <button
              type="button"
              onClick={() => setLocationModalOpen(true)}
              suppressHydrationWarning
              aria-haspopup="dialog"
              className={`inline-flex items-center gap-1.5 border-2 border-[#2C2624] bg-[#FFE1C3] px-2.5 py-2 text-[11px] font-black uppercase tracking-wide text-[#2C2624] shadow-nb-sm transition hover:bg-white hover:shadow-nb-xs active:translate-x-[2px] active:translate-y-[2px] active:shadow-none xl:px-3 xl:text-xs ${focusRing}`}
              title="Search saved locations or enter a town / PIN code"
            >
              <span aria-hidden="true">📍</span>
              <span className="max-w-[96px] truncate" suppressHydrationWarning>
                {currentLocation.split(",")[0].trim()}
              </span>
              <span aria-hidden="true" className="text-[9px]">▾</span>
            </button>

            <button
              type="button"
              onClick={handlePostRequirementClick}
              className={`inline-flex items-center justify-center gap-1.5 border-2 border-[#2C2624] bg-[#B94D24] px-3 py-2 text-[11px] font-black uppercase tracking-wide text-white shadow-nb-sm transition hover:bg-[#7D301A] hover:shadow-nb-xs active:translate-x-[2px] active:translate-y-[2px] active:shadow-none xl:px-4 xl:text-xs ${focusRing}`}
            >
              <span aria-hidden="true">+</span>
              <span>Post Requirement</span>
            </button>

            {!isAuthLoading &&
              (currentUser ? (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setUserMenuOpen(!userMenuOpen)}
                    aria-label={`Account menu for ${currentUser.full_name || currentUser.email}`}
                    aria-expanded={userMenuOpen}
                    aria-haspopup="menu"
                    className={`inline-flex items-center gap-2 border-2 border-[#2C2624] bg-[#2C2624] px-2.5 py-2 text-[11px] font-black uppercase tracking-wide text-white shadow-nb-sm transition hover:bg-[#B94D24] xl:text-xs ${focusRing}`}
                  >
                    <span className="flex h-5 w-5 items-center justify-center border border-white bg-[#B94D24] text-[10px] font-black text-white">
                      {currentUser.full_name ? currentUser.full_name.charAt(0).toUpperCase() : "U"}
                    </span>
                    <span className="hidden max-w-[92px] truncate xl:inline">
                      {currentUser.full_name || currentUser.email}
                    </span>
                    <span aria-hidden="true" className="text-[9px]">▾</span>
                  </button>

                  {userMenuOpen && (
                    <div
                      role="menu"
                      className="absolute right-0 z-50 mt-2 w-64 border-2 border-[#2C2624] bg-white py-1 text-[#2C2624] shadow-[3px_3px_0px_0_#2C2624]"
                    >
                      <div className="border-b-2 border-[#2C2624] px-4 py-2.5 text-xs">
                        <div className="truncate font-black uppercase">{currentUser.full_name}</div>
                        <div className="truncate text-[11px] font-semibold text-[#2C2624]/70">{currentUser.email}</div>
                        <div className="mt-1 inline-block border border-[#2C2624] bg-[#FFE1C3] px-2 py-0.5 text-[10px] font-black uppercase">
                          {currentUser.role === "admin" ? "Platform Admin" : `${currentUser.org_type || "builder"} account`}
                        </div>
                      </div>

                      {currentUser.role === "admin" ? (
                        <>
                          <Link role="menuitem" href="/admin" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            Platform Admin Console
                          </Link>
                          <Link role="menuitem" href="/portal/builder" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            Builder Dashboard
                          </Link>
                          <Link role="menuitem" href="/portal/builder/integrations" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            API &amp; Integrations
                          </Link>
                          <Link role="menuitem" href="/portal/vendor" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            Vendor Dashboard
                          </Link>
                        </>
                      ) : isVendorUser ? (
                        <Link role="menuitem" href="/portal/vendor" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                          Vendor Dashboard
                        </Link>
                      ) : (
                        <>
                          <Link role="menuitem" href="/portal/builder" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            Builder Dashboard
                          </Link>
                          <Link role="menuitem" href="/portal/builder/integrations" onClick={() => setUserMenuOpen(false)} className="block border-b border-[#2C2624]/15 px-4 py-2 text-xs font-bold hover:bg-[#FEF7EC]">
                            API &amp; Integrations
                          </Link>
                        </>
                      )}

                      <button
                        type="button"
                        role="menuitem"
                        onClick={handleSignOut}
                        className="w-full px-4 py-2 text-left text-xs font-black text-[#B94D24] hover:bg-[#FEF7EC]"
                      >
                        Sign Out
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={openSignInModal}
                  aria-haspopup="dialog"
                  className={`inline-flex items-center justify-center border-2 border-[#2C2624] bg-[#2C2624] px-3 py-2 text-[11px] font-black uppercase tracking-wide text-white shadow-nb-sm transition hover:bg-[#B94D24] xl:px-4 xl:text-xs ${focusRing}`}
                >
                  Sign In
                </button>
              ))}
          </div>
        </div>
      </header>

      <LocationModal
        isOpen={locationModalOpen}
        onClose={() => setLocationModalOpen(false)}
        currentLocation={currentLocation}
        onSelectLocation={handleSelectLocation}
      />

      <SignInSelectionModal
        isOpen={signInModalOpen}
        onClose={() => setSignInModalOpen(false)}
        promptMessage={signInPrompt}
        nextPath={signInNextPath}
      />
    </>
  );
}
