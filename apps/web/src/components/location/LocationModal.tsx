"use client";

import React, { useState, useEffect } from "react";

interface LocationModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentLocation: string;
  onSelectLocation: (loc: string) => void;
}

const LOCATION_SUGGESTIONS = [
  "Chennai",
  "Coimbatore",
  "Madurai",
  "Tiruchirappalli",
  "Salem",
  "Tirunelveli",
  "Bengaluru",
  "Hyderabad",
  "Kochi",
  "Thiruvananthapuram",
  "Mumbai",
  "Pune",
  "New Delhi",
  "Ahmedabad",
  "Kolkata",
  "Nagercoil (District HQ)",
  "Kanyakumari",
  "Thuckalay & Padmanabhapuram",
  "Marthandam & Kuzhithurai",
  "Colachel Port",
  "Karungal & Painkulam",
  "Thingalnagar (Monday Market)",
  "Boothapandy & Thovalai",
  "Aralvaimozhy (Windmill Hub)",
  "Agastheeswaram",
  "Kottaram & Anjugramam",
  "Kulasekharam & Pechiparai",
  "Asaripallam",
  "Vadasery",
  "Kottar",
  "Eraniel & Villukuri",
];

const NEIGHBOURING_REGIONS = [
  "Tirunelveli District",
  "Tenkasi District",
  "Thiruvananthapuram (Kerala Border)",
];

export default function LocationModal({
  isOpen,
  onClose,
  currentLocation,
  onSelectLocation,
}: LocationModalProps) {
  const [search, setSearch] = useState("");
  const [isDetecting, setIsDetecting] = useState(false);
  const [gpsError, setGpsError] = useState<string | null>(null);

  if (!isOpen) return null;

  const applyManualLocation = () => {
    const cleaned = search.trim().replace(/\s+/g, " ");
    if (cleaned.length < 2) {
      setGpsError("Enter a town, city, district or PIN code to use as your location.");
      return;
    }
    onSelectLocation(cleaned);
    onClose();
  };

  const handleGpsDetect = () => {
    setGpsError(null);
    if (!navigator.geolocation) {
      setGpsError("GPS is not supported by this browser. Enter your town, city or PIN code below.");
      return;
    }

    setIsDetecting(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setIsDetecting(false);
        const { latitude, longitude } = pos.coords;
        onSelectLocation(`GPS (${latitude.toFixed(2)}°N, ${longitude.toFixed(2)}°E)`);
        onClose();
      },
      (err) => {
        setIsDetecting(false);
        if (err.code === err.PERMISSION_DENIED) {
          setGpsError("Location permission was denied. You can search or enter your town, city or PIN code below.");
        } else {
          setGpsError("GPS location could not be detected. Please enter your town, city or PIN code below.");
        }
      },
      { timeout: 10000, enableHighAccuracy: false }
    );
  };

  const filteredLocalities = LOCATION_SUGGESTIONS.filter((l) =>
    l.toLowerCase().includes(search.toLowerCase())
  );
  const showCustomOption =
    search.trim().length >= 2 &&
    !LOCATION_SUGGESTIONS.some((l) => l.toLowerCase() === search.trim().toLowerCase());

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#2C2624]/60" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Select location"
        className="relative w-full max-w-lg bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-4 sm:p-6 max-h-[calc(100dvh-2rem)] overflow-y-auto overscroll-contain flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between pb-4 border-b-2 border-[#2C2624] mb-4">
          <div>
            <div className="inline-block bg-[#B94D24] text-white px-2 py-0.5 text-xs font-black uppercase tracking-wider border border-[#2C2624] mb-1">
              REGION & LOCALITY
            </div>
            <h2 className="text-xl font-black uppercase tracking-tight text-[#2C2624]">
              Select Your Location
            </h2>
            <p className="text-xs font-bold text-[#2C2624]">
              Default: <span className="text-[#2C2624] font-black">India (nationwide)</span>
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="Close location selector"
            className="w-8 h-8 flex items-center justify-center bg-white border-2 border-[#2C2624] font-black text-[#2C2624] hover:bg-[#2C2624] hover:text-white transition shadow-[2px_2px_0px_#2C2624]"
          >
            ✕
          </button>
        </div>

        {/* Current & GPS Trigger */}
        <div className="space-y-3 mb-4">
          <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] flex items-center justify-between">
            <span className="text-xs font-bold text-[#2C2624]">Active Location:</span>
            <span className="text-xs font-black text-[#2C2624] bg-white px-2 py-1 border border-[#2C2624] shadow-[1px_1px_0px_#2C2624]">
              📍 {currentLocation || "India"}
            </span>
          </div>

          <button
            onClick={handleGpsDetect}
            disabled={isDetecting}
            className="w-full py-2.5 px-4 bg-[#FFE1C3] hover:bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition flex items-center justify-center gap-2"
          >
            {isDetecting ? (
              <span>Detecting GPS Coordinates...</span>
            ) : (
              <>
                <span>🎯</span>
                <span>Detect via GPS (Consent Required)</span>
              </>
            )}
          </button>

          {gpsError && (
            <div className="p-2.5 bg-[#FEF7EC] border-2 border-[#B94D24] text-[#7D301A] text-xs font-bold">
              {gpsError}
            </div>
          )}
        </div>

        {/* Search / Manual Location Input */}
        <div className="mb-3 space-y-2">
          <label htmlFor="location-search" className="block text-[11px] font-black uppercase tracking-wide text-[#2C2624]">
            Town, city, district or PIN code
          </label>
          <div className="flex gap-2">
            <input
              id="location-search"
              type="text"
              placeholder="e.g. Coimbatore, Chennai, 600001..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setGpsError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyManualLocation();
                }
              }}
              className="min-w-0 flex-1 p-2.5 text-base sm:text-xs font-bold border-2 border-[#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24] shadow-[2px_2px_0px_#2C2624]"
            />
            <button
              type="button"
              onClick={applyManualLocation}
              className="px-3 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:bg-[#7D301A]"
            >
              Use
            </button>
          </div>
          <p className="text-[11px] font-bold text-[#2C2624]/70">
            Nationwide search: enter any Indian town, city, district or 6-digit PIN code, or pick a quick option below.
          </p>
        </div>

        {/* Localities List */}
        <div className="min-h-[6rem] flex-1 overflow-y-auto space-y-4 pr-1">
          {showCustomOption && (
            <button
              type="button"
              onClick={applyManualLocation}
              className="w-full text-left p-2.5 text-xs font-black border-2 border-[#2C2624] bg-[#FFE1C3] text-[#2C2624] hover:bg-white shadow-[2px_2px_0px_#2C2624]"
            >
              Use &ldquo;{search.trim()}&rdquo; as my location
            </button>
          )}
          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-[#2C2624] mb-2">
              POPULAR LOCALITIES (QUICK PICKS)
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {filteredLocalities.map((loc) => (
                <button
                  key={loc}
                  onClick={() => {
                    onSelectLocation(loc);
                    onClose();
                  }}
                  className={`text-left p-2.5 text-xs font-black border-2 border-[#2C2624] transition ${
                    currentLocation === loc
                      ? "bg-[#B94D24] text-white shadow-[2px_2px_0px_#2C2624]"
                      : "bg-white text-[#2C2624] hover:bg-[#FEF7EC] shadow-[2px_2px_0px_#2C2624]"
                  }`}
                >
                  {loc}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-[#2C2624] mb-2">
              NEARBY REGIONS (QUICK PICKS)
            </div>
            <div className="grid grid-cols-1 gap-1.5">
              {NEIGHBOURING_REGIONS.map((loc) => (
                <button
                  key={loc}
                  onClick={() => {
                    onSelectLocation(loc);
                    onClose();
                  }}
                  className={`text-left p-2 text-xs font-bold border border-[#2C2624] ${
                    currentLocation === loc
                      ? "bg-[#FFE1C3] text-[#2C2624] font-black"
                      : "bg-[#FEF7EC] text-[#2C2624] hover:bg-[#FEF7EC]"
                  }`}
                >
                  {loc}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Footer Note */}
        <div className="pt-3 border-t-2 border-[#2C2624] text-[11px] font-bold text-[#2C2624] text-center mt-3">
          GPS is optional and only requested when you tap the button. Your manually selected location is never overwritten automatically.
        </div>
      </div>
    </div>
  );
}
