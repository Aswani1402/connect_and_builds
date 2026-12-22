'use client';

import React, { useState, useEffect, Suspense } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import ConnectAndBuildsLogo from '@/components/brand/ConnectAndBuildsLogo';

type UserRole = 'builder' | 'vendor';
type AuthMode = 'login' | 'register';

const OAUTH_ERROR_MESSAGES: Record<string, string> = {
  google_cancelled: 'Google sign-in was cancelled. You can try again or sign in with email and password.',
  google_state_invalid: 'The Google sign-in session expired or could not be verified. Please try again.',
  google_unavailable: 'Google sign-in is unavailable right now. Please use email and password below.',
  google_token: 'Google did not accept the sign-in code. Please try again.',
  google_client_rejected: 'Google rejected this application\u2019s OAuth client. Please use email and password and inform the administrator.',
  google_redirect_uri_mismatch: 'Google rejected the callback URL for this site. Please use email and password and inform the administrator.',
  google_profile: 'Your Google profile could not be read. Please try again or sign in with email.',
  google_database_error: 'Signed in with Google, but the account database is unreachable. Please try email sign-in.',
  google_database_schema: 'The account database is missing a required schema update, so sign-in cannot continue. Please use email sign-in and ask the administrator to run the pending database migrations.',
  google_account_conflict: 'An account with this Google email already exists but could not be reused. Please sign in with email and password or contact the administrator.',
  google_database_unavailable: 'The account database is not configured on this server. Please use email sign-in.',
  google_session_error: 'Your session could not be created. Please try again or sign in with email.',
  google_role_mismatch: 'This Google account is registered under a different account type. Select the account type shown above to sign in.',
  google_admin_restricted: 'This Google account belongs to a platform administrator. Administrators must sign in at /login/admin with email and password.',
  google_failed: 'Google sign-in failed unexpectedly. Please try again or sign in with email.',
};

function oauthErrorMessage(code: string, registered?: string | null): string {
  if (code === 'google_role_mismatch') {
    const actual = registered === 'vendor' ? 'Vendor' : 'Builder';
    const other = actual === 'Vendor' ? 'Builder' : 'Vendor';
    return `This Google account is registered as a ${actual} account. Select ${actual} to sign in, or use a different Google account for ${other}.`;
  }
  return OAUTH_ERROR_MESSAGES[code] || `Google sign-in failed (${code}). Please try again or sign in with email.`;
}

function AuthContent() {
  const searchParams = useSearchParams();
  const router = useRouter();

  // Initial state from query parameters if present
  const initialMode = searchParams.get('mode') === 'register' ? 'register' : 'login';
  const initialRoleParam = searchParams.get('role');
  const initialRole: UserRole = initialRoleParam === 'vendor' ? 'vendor' : 'builder';
  const nextParam = searchParams.get('next');
  const nextPath = safeAuthNextPath(nextParam);
  const oauthErrorParam = searchParams.get('error');
  const oauthRegisteredParam = searchParams.get('registered');

  const [role, setRole] = useState<UserRole>(initialRole);
  const [mode, setMode] = useState<AuthMode>(initialMode);

  // Form inputs
  const [fullName, setFullName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [town, setTown] = useState('');
  const [pincode, setPincode] = useState('');
  const [address, setAddress] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  // Vendor OTP Verification state
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpProof, setOtpProof] = useState('');
  const [demoOtp, setDemoOtp] = useState('');
  const [isOtpVerified, setIsOtpVerified] = useState(false);
  const [dpdpConsent, setDpdpConsent] = useState(false);

  // Builder business profile (Step 3.2). Vendor onboarding keeps using the
  // shared businessName/town/pincode/address + dpdpConsent state above.
  const [contactPerson, setContactPerson] = useState('');
  const [businessPhone, setBusinessPhone] = useState('');
  const [businessEmail, setBusinessEmail] = useState('');
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [builderWhatsappOptIn, setBuilderWhatsappOptIn] = useState(false);
  const [district, setDistrict] = useState('');
  const [state, setState] = useState('');
  const [gstin, setGstin] = useState('');
  const [vendorDescription, setVendorDescription] = useState('');
  const [vendorLogoUrl, setVendorLogoUrl] = useState('');
  const [vendorLogoError, setVendorLogoError] = useState<string>('');

  // Status & feedback
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [apiError, setApiError] = useState<string | null>(
    oauthErrorParam ? oauthErrorMessage(oauthErrorParam, oauthRegisteredParam) : null
  );
  const [googleStatus, setGoogleStatus] = useState<{ configured: boolean; message?: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/v1/auth/google/status', { cache: 'no-store' })
      .then((res) => res.json())
      .then((data) => {
        if (cancelled) return;
        setGoogleStatus({
          configured: Boolean(data?.configured) && data?.origin_configured !== false,
          message: typeof data?.message === 'string' ? data.message : undefined,
        });
      })
      .catch(() => {
        if (!cancelled) setGoogleStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [successMsg, setSuccessMsg] = useState<string | null>(
    searchParams.get('google_origin_redirect') === '1'
      ? 'Google sign-in uses this site address. Select Continue with Google again to finish.'
      : null
  );

  // Live password criteria state
  const passwordCriteria = {
    length: password.length >= 8,
    uppercase: /[A-Z]/.test(password),
    lowercase: /[a-z]/.test(password),
    number: /[0-9]/.test(password),
    special: /[!@#$%^&*()_+\-=\[\]{}|;:,.<>?]/.test(password),
  };

  const isPasswordValid = Object.values(passwordCriteria).every(Boolean);

  const validate = () => {
    const errs: Record<string, string> = {};
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!email.trim()) {
      errs.email = 'Email address is required';
    } else if (!emailRegex.test(email.trim())) {
      errs.email = 'Please enter your registered email address (a bare username is not recognised)';
    }

    if (!password) {
      errs.password = 'Password is required';
    } else if (mode === 'register' && password.length < 8) {
      errs.password = 'Password must be at least 8 characters';
    }

    if (mode === 'register') {
      if (!fullName.trim()) {
        errs.fullName = 'Full name is required';
      }
      if (role === 'vendor' && !businessName.trim()) {
        errs.businessName = 'Business / store name is required';
      }
      if (role === 'vendor' && !contactPerson.trim()) {
        errs.contactPerson = 'Contact person is required';
      }
      const cleanedPhone = phone.trim().replace(/\D/g, '');
      if (!/^[6-9]\d{9}$/.test(cleanedPhone)) {
        errs.phone = 'Enter a valid 10-digit mobile number and verify it with OTP';
      } else if (!isOtpVerified || !otpProof) {
        errs.phone = 'Please verify your mobile number with the OTP first';
      }

      if (role === 'vendor') {
        const vendorPhoneDigits = businessPhone.trim().replace(/\D/g, '');
        if (businessPhone.trim() && !/^\d{10,15}$/.test(vendorPhoneDigits)) {
          errs.businessPhone = 'Enter a valid business phone number (10-15 digits)';
        }
        const vendorWhatsappDigits = whatsappNumber.trim().replace(/\D/g, '');
        if (whatsappNumber.trim() && !/^\d{10,15}$/.test(vendorWhatsappDigits)) {
          errs.whatsappNumber = 'Enter a valid WhatsApp number (10-15 digits)';
        }
        if (pincode.trim() && !/^\d{6}$/.test(pincode.trim())) {
          errs.pincode = 'PIN code must be 6 digits';
        }
        const vendorGstinNorm = gstin.trim().toUpperCase().replace(/\s+/g, '');
        if (vendorGstinNorm && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(vendorGstinNorm)) {
          errs.gstin = 'Enter a valid 15-character GSTIN, or leave blank';
        }
        if (vendorLogoError) {
          errs.vendorLogoUrl = vendorLogoError;
        }
      }

      if (role === 'builder') {
        const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (businessEmail.trim() && !emailRe.test(businessEmail.trim())) {
          errs.businessEmail = 'Enter a valid business email address';
        }
        if (pincode.trim() && !/^\d{6}$/.test(pincode.trim())) {
          errs.pincode = 'PIN code must be 6 digits';
        }
        const gstinNorm = gstin.trim().toUpperCase().replace(/\s+/g, '');
        if (gstinNorm && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(gstinNorm)) {
          errs.gstin = 'Enter a valid 15-character GSTIN, or leave blank';
        }
      }

      if (!confirmPassword) {
        errs.confirmPassword = 'Confirm your password';
      } else if (password !== confirmPassword) {
        errs.confirmPassword = 'Passwords do not match';
      }
    }

    setErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleVendorLogoFile = (file: File | null) => {
    setVendorLogoError('');
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setVendorLogoError('Logo must be an image file (PNG, JPG, SVG or WebP).');
      return;
    }
    if (file.size > 1024 * 1024) {
      setVendorLogoError('Logo image must be 1 MB or smaller.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setVendorLogoUrl(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => setVendorLogoError('Could not read the selected logo image.');
    reader.readAsDataURL(file);
  };

  const handleSendVendorOtp = async () => {
    const cleanedPhone = phone.trim().replace(/\D/g, '');
    if (!/^[6-9]\d{9}$/.test(cleanedPhone)) {
      setErrors((prev) => ({ ...prev, phone: 'Enter a valid 10-digit mobile number before requesting OTP' }));
      return;
    }
    setErrors((prev) => {
      const copy = { ...prev };
      delete copy.phone;
      return copy;
    });
    try {
      const res = await fetch('/api/v1/auth/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanedPhone }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.detail || 'Could not send OTP');
      setOtpSent(true);
      setIsOtpVerified(false);
      setOtpProof('');
      setDemoOtp(data.demo_code || '');
      setSuccessMsg(
        data.demo
          ? `Demo OTP: ${data.demo_code}. Add FAST2SMS_API_KEY to send real SMS OTPs.`
          : `OTP sent to +91 ${cleanedPhone}.`
      );
    } catch (err: any) {
      setErrors((prev) => ({ ...prev, phone: err.message || 'Could not send OTP' }));
    }
  };

  const handleVerifyOtp = async () => {
    const cleanedPhone = phone.trim().replace(/\D/g, '');
    try {
      const res = await fetch('/api/v1/auth/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: cleanedPhone, code: otpCode.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.verified) throw new Error(data.detail || 'Invalid verification code');
      setIsOtpVerified(true);
      setOtpProof(String(data.otp_proof || data.registration_token || ''));
      setErrors((prev) => {
        const copy = { ...prev };
        delete copy.otp;
        return copy;
      });
      setSuccessMsg('Mobile number verified successfully!');
    } catch (err: any) {
      setErrors((prev) => ({ ...prev, otp: err.message || 'Invalid verification code' }));
    }
  };

  const handleGoogleOAuth = async () => {
    setApiError(null);
    try {
      const query = new URLSearchParams({ role, mode, browser_origin: window.location.origin });
      if (nextPath) query.set('next', nextPath);
      const res = await fetch(`/api/v1/auth/google/start?${query.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (data.configured && data.url) {
        window.location.href = data.url;
        return;
      }
      setApiError(
        data.message ||
          'Google sign-in is not configured on the server yet. Please use email and password below.'
      );
    } catch {
      setApiError('Could not start Google sign-in. Please use email and password below.');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setApiError(null);
    setSuccessMsg(null);

    if (!validate()) {
      return;
    }

    setIsLoading(true);

    try {
      if (mode === 'login') {
        const formData = new URLSearchParams();
        formData.append('username', email.trim());
        formData.append('password', password);

        const res = await fetch(getApiEndpoint('/auth/login'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: formData.toString(),
        });

        const contentType = res.headers.get('content-type') || '';
        let data: any = {};
        if (contentType.includes('application/json')) {
          data = await res.json();
        } else {
          const rawText = await res.text();
          if (!res.ok) {
            throw new Error(`Server returned error (${res.status}): ${rawText.slice(0, 120)}`);
          }
          data = { detail: rawText };
        }

        if (!res.ok) {
          throw new Error(data.detail || 'Login failed. Check your credentials.');
        }

        localStorage.setItem('nb_token', data.access_token);
        localStorage.setItem('nb_user', JSON.stringify(data));

        setSuccessMsg(`Login successful! Redirecting to ${role} portal...`);

        setTimeout(() => {
          if (nextPath && nextPath !== '/admin' && nextPath !== '/portal/admin') {
            router.push(nextPath);
          } else if (data.role === 'admin') {
            router.push('/admin');
          } else if (data.org_type === 'vendor') {
            router.push('/portal/vendor');
          } else {
            router.push('/portal/builder');
          }
        }, 800);

      } else {
        const isVendorRole = role === 'vendor';
        const payload: Record<string, any> = {
          email: email.trim(),
          password,
          full_name: fullName.trim(),
          phone: phone ? phone.trim() : null,
          otp_proof: otpProof || undefined,
          org_type: role,
        };

        if (isVendorRole) {
          const blankVendor = (v: string) => (v && v.trim() ? v.trim() : undefined);
          const vendorGstin = blankVendor(gstin);
          payload.org_name = businessName.trim();
          payload.business_name = businessName.trim();
          payload.contact_person = blankVendor(contactPerson) || fullName.trim();
          payload.business_phone = blankVendor(businessPhone);
          payload.whatsapp_number = blankVendor(whatsappNumber) || blankVendor(businessPhone);
          payload.town = town.trim();
          payload.pincode = pincode.trim();
          payload.address = blankVendor(address);
          payload.district = blankVendor(district);
          payload.state = blankVendor(state);
          payload.gstin = vendorGstin ? vendorGstin.toUpperCase().replace(/\s+/g, '') : undefined;
          payload.description = blankVendor(vendorDescription);
          payload.logo_url = blankVendor(vendorLogoUrl);
          payload.whatsapp_opt_in = dpdpConsent;
        } else {
          // Builder business profile (Step 3.2). All optional; the OTP auth
          // mobile is never copied into the public business-phone field.
          const blank = (v: string) => (v && v.trim() ? v.trim() : undefined);
          const gstinRaw = blank(gstin);
          payload.org_name = blank(businessName);
          payload.business_name = blank(businessName);
          payload.legal_name = blank(businessName);
          payload.contact_person = blank(contactPerson) || fullName.trim();
          payload.business_phone = blank(businessPhone);
          payload.business_email = blank(businessEmail)?.toLowerCase();
          payload.whatsapp_number = blank(whatsappNumber);
          payload.whatsapp_opt_in = builderWhatsappOptIn === true;
          payload.address = blank(address);
          payload.town = blank(town);
          payload.district = blank(district);
          payload.state = blank(state);
          payload.pincode = blank(pincode);
          payload.gstin = gstinRaw ? gstinRaw.toUpperCase().replace(/\s+/g, '') : undefined;
        }

        const res = await fetch(getApiEndpoint('/auth/register'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });

        const contentType = res.headers.get('content-type') || '';
        let data: any = {};
        if (contentType.includes('application/json')) {
          data = await res.json();
        } else {
          const rawText = await res.text();
          if (!res.ok) {
            throw new Error(`Server returned error (${res.status}): ${rawText.slice(0, 120)}`);
          }
          data = { detail: rawText };
        }

        if (!res.ok) {
          throw new Error(data.detail || 'Account registration failed.');
        }

        localStorage.setItem('nb_token', data.access_token);
        localStorage.setItem('nb_user', JSON.stringify(data));

        setSuccessMsg(`Account created successfully! Redirecting...`);

        setTimeout(() => {
          if (nextPath) {
            router.push(nextPath);
          } else if (role === 'vendor') {
            router.push('/portal/vendor');
          } else {
            router.push('/portal/builder');
          }
        }, 800);
      }
    } catch (err: any) {
      setApiError(err.message || 'An unexpected error occurred. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#FEF7EC] text-[#2C2624] font-sans selection:bg-[#B94D24] selection:text-white py-12 px-4 sm:px-6 lg:px-8">
      <div className="max-w-xl mx-auto">
        {/* Brand Header */}
        <div className="mb-8 flex flex-col items-center text-center">
          <Link
            href="/"
            aria-label="Connect and Builds home"
            className="inline-flex border-4 border-[#2C2624] bg-white px-4 py-2 shadow-[4px_4px_0px_#2C2624]"
          >
            <ConnectAndBuildsLogo size="lg" variant="onLight" showTagline={false} />
          </Link>
          <p className="mt-4 text-xs font-black uppercase tracking-wider text-[#2C2624] sm:text-sm">
            B2B Construction Procurement &amp; Materials Platform &bull; India
          </p>
        </div>

        {/* Neo-brutalist Main Card */}
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-10">
          
          {/* USER TYPE SELECTOR (Builder / Vendor only) */}
          <div className="mb-6">
            <label className="block text-xs font-black uppercase tracking-widest text-[#2C2624] mb-3">
              SELECT ACCOUNT TYPE
            </label>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setRole('builder');
                  setErrors({});
                  setApiError(null);
                }}
                className={`py-3 px-3 text-center font-black uppercase tracking-wide text-xs sm:text-sm border-3 border-[#2C2624] transition-all flex items-center justify-center gap-2 ${
                  role === 'builder'
                    ? 'bg-[#B94D24] text-white shadow-[4px_4px_0px_#2C2624] -translate-y-1'
                    : 'bg-white text-[#2C2624] hover:bg-[#FEF7EC]'
                }`}
              >
                <span>🏗️</span>
                <span>Builder / Buyer</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setRole('vendor');
                  setErrors({});
                  setApiError(null);
                }}
                className={`py-3 px-3 text-center font-black uppercase tracking-wide text-xs sm:text-sm border-3 border-[#2C2624] transition-all flex items-center justify-center gap-2 ${
                  role === 'vendor'
                    ? 'bg-[#FFE1C3] text-[#2C2624] shadow-[4px_4px_0px_#2C2624] -translate-y-1'
                    : 'bg-white text-[#2C2624] hover:bg-[#FEF7EC]'
                }`}
              >
                <span>🚛</span>
                <span>Vendor / Supplier</span>
              </button>
            </div>
          </div>

          {/* MODE TOGGLE: SIGN IN / CREATE ACCOUNT */}
          <div className="flex border-3 border-[#2C2624] mb-6 bg-white shadow-[3px_3px_0px_#2C2624]">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setErrors({});
                setApiError(null);
              }}
              className={`flex-1 py-3 text-center font-black uppercase text-xs sm:text-sm tracking-wider transition-colors ${
                mode === 'login'
                  ? 'bg-[#2C2624] text-white'
                  : 'bg-white text-[#2C2624] hover:bg-[#B94D24]'
              }`}
            >
              Sign In
            </button>
            
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setErrors({});
                setApiError(null);
              }}
              className={`flex-1 py-3 text-center font-black uppercase text-xs sm:text-sm tracking-wider border-l-3 border-[#2C2624] transition-colors ${
                mode === 'register'
                  ? 'bg-[#2C2624] text-white'
                  : 'bg-white text-[#2C2624] hover:bg-[#B94D24]'
              }`}
            >
              Create Account
            </button>
          </div>

          {/* OFFICIAL GOOGLE OAUTH BUTTON */}
          <p className="mb-4 text-[11px] font-bold text-[#2C2624]/80">
            Fields marked <span className="font-black text-[#B94D24]">*</span> are required. <span className="font-black">* Required field</span>
          </p>
          <div className="mb-6">
            <button
              type="button"
              onClick={handleGoogleOAuth}
              disabled={googleStatus?.configured === false}
              aria-describedby={googleStatus && !googleStatus.configured ? 'google-config-status' : undefined}
              className="w-full py-3 px-4 bg-white hover:bg-[#FEF7EC] text-[#2C2624] font-black text-xs sm:text-sm uppercase tracking-wider border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] active:translate-x-1 active:translate-y-1 active:shadow-none transition flex items-center justify-center gap-3 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#7D301A"
                  d="M23.745 12.27c0-.7-.06-1.4-.19-2.07H12v4.51h6.6c-.29 1.52-1.14 2.82-2.4 3.68v3.05h3.88c2.27-2.09 3.66-5.17 3.66-9.17z"
                />
                <path
                  fill="#B94D24"
                  d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.88-3.05c-1.08.72-2.45 1.16-4.05 1.16-3.12 0-5.77-2.1-6.72-4.93H1.25v3.15C3.26 21.36 7.34 24 12 24z"
                />
                <path
                  fill="#FFE1C3"
                  stroke="#2C2624"
                  strokeWidth="0.7"
                  d="M5.28 14.27c-.25-.72-.38-1.49-.38-2.27s.13-1.55.38-2.27V6.58H1.25C.45 8.18 0 9.99 0 12s.45 3.82 1.25 5.42l4.03-3.15z"
                />
                <path
                  fill="#2C2624"
                  d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.34 0 3.26 2.64 1.25 6.58l4.03 3.15c.95-2.83 3.6-4.98 6.72-4.98z"
                />
              </svg>
              <span>Continue with Google</span>
            </button>
            <p className="mt-1.5 text-[11px] font-bold text-[#2C2624] text-center">
              Official Google OAuth consent flow &bull; Zero password collection
            </p>
            {googleStatus && !googleStatus.configured && (
              <p
                id="google-config-status"
                role="alert"
                className="mt-2 p-2 bg-[#FFE1C3] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-[11px] font-bold text-[#2C2624]"
              >
                {googleStatus.message ||
                  'Google sign-in is not configured yet on the server. Email and password sign-in is still available.'}
              </p>
            )}
          </div>

          <div className="flex items-center gap-3 my-6">
            <div className="flex-1 border-b-2 border-[#2C2624]"></div>
            <span className="text-xs font-black uppercase text-[#2C2624] bg-white px-2 border border-[#2C2624]">
              OR CONTINUE WITH EMAIL
            </span>
            <div className="flex-1 border-b-2 border-[#2C2624]"></div>
          </div>

          {/* STATUS NOTIFICATIONS */}
          {apiError && (
            <div role="alert" className="mb-6 p-3 bg-[#FFE1C3] border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] text-[#2C2624] font-black text-xs uppercase flex items-center gap-2">
              <span className="bg-[#B94D24] text-white px-2 py-0.5 border border-[#2C2624]">ERROR</span>
              <span>{apiError}</span>
            </div>
          )}

          {successMsg && (
            <div role="status" className="mb-6 p-3 bg-[#FFE1C3] border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] text-[#2C2624] font-black text-xs uppercase flex items-center gap-2">
              <span className="bg-[#2C2624] text-[#FEF7EC] px-2 py-0.5 border border-[#2C2624]">SUCCESS</span>
              <span>{successMsg}</span>
            </div>
          )}

          {/* AUTHENTICATION FORM */}
          <form onSubmit={handleSubmit} noValidate className="space-y-4">
            {/* FULL NAME (Registration only) */}
            {mode === 'register' && (
              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Full Name <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="e.g. S. Arumugam"
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-[#2C2624] placeholder:text-[#2C2624]/40 focus:outline-none focus:ring-2 focus:ring-[#B94D24] shadow-[2px_2px_0px_#2C2624]"
                />
                {errors.fullName && (
                  <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.fullName}</p>
                )}
              </div>
            )}

            {/* EMAIL ADDRESS */}
            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                Email Address <span className="text-[#B94D24]">*</span>
              </label>
              <input
                type="text"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@domain.com"
                className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-3 font-bold placeholder:text-[#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24] shadow-[2px_2px_0px_#2C2624]"
              />
              {errors.email && (
                <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.email}</p>
              )}
            </div>

            {/* VENDOR BUSINESS PROFILE DETAILS & PHONE OTP */}
            {mode === 'register' && role === 'vendor' && (
              <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-3">
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                    Business / Store Name <span className="text-[#B94D24]">*</span>
                  </label>
                  <input
                    type="text"
                    value={businessName}
                    onChange={(e) => setBusinessName(e.target.value)}
                    placeholder="e.g. Kumari Cement & Steel Traders"
                    className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2.5 font-bold shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
                  />
                  {errors.businessName && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.businessName}</p>}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      Contact Person <span className="text-[#B94D24]">*</span>
                    </label>
                    <input
                      type="text"
                      value={contactPerson}
                      onChange={(e) => setContactPerson(e.target.value)}
                      placeholder="Owner or procurement manager"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                    {errors.contactPerson && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.contactPerson}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      Business Phone
                    </label>
                    <input
                      type="tel"
                      value={businessPhone}
                      onChange={(e) => setBusinessPhone(e.target.value)}
                      placeholder="Public contact phone (10-15 digits)"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                    {errors.businessPhone && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.businessPhone}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      WhatsApp Number
                    </label>
                    <input
                      type="tel"
                      value={whatsappNumber}
                      onChange={(e) => setWhatsappNumber(e.target.value)}
                      placeholder="WhatsApp business number"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                    {errors.whatsappNumber && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.whatsappNumber}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      District
                    </label>
                    <input
                      type="text"
                      value={district}
                      onChange={(e) => setDistrict(e.target.value)}
                      placeholder="e.g. Kanyakumari"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      Town / City
                    </label>
                    <input
                      type="text"
                      value={town}
                      onChange={(e) => setTown(e.target.value)}
                      placeholder="e.g. Coimbatore"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      Pincode
                    </label>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={pincode}
                      onChange={(e) => setPincode(e.target.value)}
                      placeholder="6-digit PIN code"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                    {errors.pincode && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.pincode}</p>}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      Business Address
                    </label>
                    <input
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder="e.g. Plot 14, Main Road, Area"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                      GSTIN (optional)
                    </label>
                    <input
                      type="text"
                      value={gstin}
                      onChange={(e) => setGstin(e.target.value.toUpperCase())}
                      placeholder="15-character GSTIN"
                      className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs uppercase"
                    />
                    {errors.gstin && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.gstin}</p>}
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                    Business Description
                  </label>
                  <textarea
                    rows={2}
                    value={vendorDescription}
                    onChange={(e) => setVendorDescription(e.target.value)}
                    placeholder="Describe your materials, services, delivery areas and experience"
                    className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                  />
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                    Business Logo (optional, max 1 MB)
                  </label>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/svg+xml"
                    onChange={(e) => handleVendorLogoFile(e.target.files?.[0] || null)}
                    className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs"
                  />
                  {vendorLogoUrl && (
                    <div className="mt-2 flex items-center gap-2">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={vendorLogoUrl} alt="Business logo preview" className="h-12 w-12 object-contain border-2 border-[#2C2624] bg-white" />
                      <button
                        type="button"
                        onClick={() => setVendorLogoUrl('')}
                        className="text-[11px] font-black uppercase text-[#B94D24] underline"
                      >
                        Remove logo
                      </button>
                    </div>
                  )}
                  {(errors.vendorLogoUrl || vendorLogoError) && (
                    <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.vendorLogoUrl || vendorLogoError}</p>
                  )}
                </div>

                <label className="flex items-center gap-2 text-xs font-bold text-[#2C2624] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={dpdpConsent}
                    onChange={(e) => setDpdpConsent(e.target.checked)}
                    className="w-4 h-4 accent-[#B94D24]"
                  />
                  <span>Consent to WhatsApp RFQ notifications</span>
                </label>
              </div>
            )}

            {/* BUILDER BUSINESS PROFILE DETAILS (optional, Step 3.2) */}
            {mode === 'register' && role === 'builder' && (
              <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-3">
                <p className="text-[11px] font-black uppercase tracking-wider text-[#2C2624]/70">
                  Business details (optional — you can complete this later)
                </p>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                    Legal / Business Name
                  </label>
                  <input type="text" value={businessName} onChange={(e) => setBusinessName(e.target.value)} placeholder="e.g. Kanyakumari Builders" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2.5 font-bold text-xs shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]" />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">Contact Person</label>
                    <input type="text" value={contactPerson} onChange={(e) => setContactPerson(e.target.value)} placeholder="Business contact name" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">Business Phone</label>
                    <input type="tel" value={businessPhone} onChange={(e) => setBusinessPhone(e.target.value)} placeholder="Business line (not the OTP mobile)" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                    {errors.businessPhone && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.businessPhone}</p>}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">Business Email</label>
                    <input type="email" value={businessEmail} onChange={(e) => setBusinessEmail(e.target.value)} placeholder="business@company.com" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                    {errors.businessEmail && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.businessEmail}</p>}
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">WhatsApp Number</label>
                    <input type="tel" value={whatsappNumber} onChange={(e) => setWhatsappNumber(e.target.value)} placeholder="WhatsApp business number" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">GSTIN</label>
                    <input type="text" value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} placeholder="15-character GSTIN (optional)" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs uppercase" />
                    {errors.gstin && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.gstin}</p>}
                  </div>
                  <div className="flex items-end pb-1">
                    <label className="flex items-center gap-2 text-xs font-bold text-[#2C2624] cursor-pointer">
                      <input type="checkbox" checked={builderWhatsappOptIn} onChange={(e) => setBuilderWhatsappOptIn(e.target.checked)} className="w-4 h-4 accent-[#B94D24]" />
                      <span>Enable WhatsApp business notifications</span>
                    </label>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">Business Address</label>
                  <input type="text" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Plot, street, area" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">Town / City</label>
                    <input type="text" value={town} onChange={(e) => setTown(e.target.value)} placeholder="e.g. Nagercoil" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">District</label>
                    <input type="text" value={district} onChange={(e) => setDistrict(e.target.value)} placeholder="District" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">State</label>
                    <input type="text" value={state} onChange={(e) => setState(e.target.value)} placeholder="State" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">PIN Code</label>
                    <input type="text" inputMode="numeric" value={pincode} onChange={(e) => setPincode(e.target.value)} placeholder="6-digit PIN" className="w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-bold text-xs" />
                    {errors.pincode && <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.pincode}</p>}
                  </div>
                </div>
              </div>
            )}

            {/* MOBILE NUMBER OTP VERIFICATION (all registrations) */}
            {mode === 'register' && (
              <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-2">
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624]">
                  Mobile Number Verification <span className="text-[#B94D24]">*</span>
                </label>
                <div className="flex gap-2">
                  <span className="p-2.5 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-black text-[#2C2624]">+91</span>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      if (isOtpVerified) {
                        setIsOtpVerified(false);
                        setOtpProof('');
                      }
                    }}
                    placeholder="98421XXXXX"
                    disabled={isOtpVerified}
                    className="flex-1 bg-white text-[#2C2624] border-2 border-[#2C2624] p-2.5 font-bold shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24] disabled:bg-[#FEF7EC]"
                  />
                  {!isOtpVerified && (
                    <button
                      type="button"
                      onClick={handleSendVendorOtp}
                      className="px-3 py-2 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] transition"
                    >
                      {otpSent ? 'Resend' : 'Send OTP'}
                    </button>
                  )}
                </div>
                {errors.phone && <p className="text-xs font-black text-[#7D301A]">⚠ {errors.phone}</p>}

                {otpSent && !isOtpVerified && (
                  <div className="pt-2 border-t border-[#2C2624] space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="block text-xs font-black uppercase text-[#2C2624]">
                        Enter 6-Digit OTP
                      </label>
                      <span className="text-[10px] font-bold bg-[#FFE1C3] border border-[#2C2624] px-1.5 py-0.5 text-[#2C2624]">
                        {demoOtp ? `Demo Code: ${demoOtp}` : 'SMS OTP'}
                      </span>
                    </div>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        maxLength={6}
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value)}
                        placeholder="6-digit code"
                        className="w-32 bg-white text-[#2C2624] border-2 border-[#2C2624] p-2 font-mono font-bold text-center tracking-widest text-sm focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
                      />
                      <button
                        type="button"
                        onClick={handleVerifyOtp}
                        className="px-4 py-2 bg-[#2C2624] text-white font-black text-xs uppercase border-2 border-[#2C2624] hover:bg-[#FFE1C3] transition"
                      >
                        Verify OTP
                      </button>
                    </div>
                    {errors.otp && <p className="text-xs font-black text-[#7D301A]">⚠ {errors.otp}</p>}
                  </div>
                )}

                {isOtpVerified && (
                  <div className="p-2 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#7D301A] text-xs font-black flex items-center gap-1.5">
                    <span>✓</span>
                    <span>Mobile number verified via OTP</span>
                  </div>
                )}
              </div>
            )}

            {/* DPDP Consent */}
            {mode === 'register' && (
              <div className="space-y-1">
                <div className="flex items-start gap-2 pt-2 border-t border-[#2C2624]">
                  <input
                    type="checkbox"
                    id="dpdp"
                    checked={dpdpConsent}
                    onChange={(e) => setDpdpConsent(e.target.checked)}
                    className="mt-1 w-4 h-4 border-2 border-[#2C2624] accent-[#B94D24]"
                  />
                  <label htmlFor="dpdp" className="text-[11px] font-bold text-[#2C2624] leading-tight">
                    I consent under the Digital Personal Data Protection (DPDP) Act 2023 to receive procurement enquiries and quotation requests from verified builders.
                  </label>
                </div>
                {errors.dpdp && <p className="text-xs font-black text-[#7D301A]">⚠ {errors.dpdp}</p>}
              </div>
            )}

            {/* PASSWORD */}
            <div>
              <div className="flex justify-between items-center mb-1">
                <label className="block text-xs font-black uppercase tracking-wider">
                  Password <span className="text-[#B94D24]">*</span>
                </label>
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="text-xs font-black uppercase tracking-widest text-[#2C2624] hover:text-[#B94D24]"
                >
                  {showPassword ? '[HIDE]' : '[SHOW]'}
                </button>
              </div>
              <input
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter secure password"
                className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-[#2C2624] placeholder:text-[#2C2624]/40 focus:outline-none focus:ring-2 focus:ring-[#B94D24] shadow-[2px_2px_0px_#2C2624]"
              />
              {errors.password && (
                <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.password}</p>
              )}

              {/* PASSWORD GUIDELINE (Registration only) */}
              {mode === 'register' && (
                <p className="mt-1.5 text-[11px] font-bold text-[#2C2624]">
                  Must be at least 4 characters.
                </p>
              )}
            </div>

            {/* CONFIRM PASSWORD (Registration only) */}
            {mode === 'register' && (
              <div>
                <div className="flex justify-between items-center mb-1">
                  <label className="block text-xs font-black uppercase tracking-wider">
                    Confirm Password <span className="text-[#B94D24]">*</span>
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                    className="text-xs font-black uppercase tracking-widest text-[#2C2624] hover:text-[#B94D24]"
                  >
                    {showConfirmPassword ? '[HIDE]' : '[SHOW]'}
                  </button>
                </div>
                <input
                  type={showConfirmPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repeat your password"
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-[#2C2624] placeholder:text-[#2C2624]/40 focus:outline-none focus:ring-2 focus:ring-[#B94D24] shadow-[2px_2px_0px_#2C2624]"
                />
                {errors.confirmPassword && (
                  <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {errors.confirmPassword}</p>
                )}
              </div>
            )}

            {/* SUBMIT BUTTON */}
            <button
              type="submit"
              disabled={isLoading}
              className={`w-full py-3.5 text-center font-black uppercase tracking-widest text-sm sm:text-base border-3 border-[#2C2624] transition-all ${
                isLoading
                  ? 'bg-[#2C2624] text-white cursor-wait'
                  : 'bg-[#B94D24] text-white shadow-[4px_4px_0px_#2C2624] hover:translate-x-1 hover:translate-y-1 hover:shadow-[2px_2px_0px_#2C2624] active:translate-x-1.5 active:translate-y-1.5 active:shadow-none'
              }`}
            >
              {isLoading
                ? 'Processing...'
                : mode === 'login'
                ? `Sign In as ${role.toUpperCase()}`
                : `Register ${role.toUpperCase()} Account`}
            </button>
          </form>

          {/* BOTTOM TOGGLE */}
          <div className="mt-6 pt-4 border-t-2 border-[#2C2624] text-center text-xs font-black uppercase">
            {mode === 'login' ? (
              <p>
                Don't have a {role} account?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setMode('register');
                    setErrors({});
                    setApiError(null);
                  }}
                  className="text-[#B94D24] underline hover:text-[#2C2624] ml-1"
                >
                  Create Account
                </button>
              </p>
            ) : (
              <p>
                Already have an account?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setMode('login');
                    setErrors({});
                    setApiError(null);
                  }}
                  className="text-[#B94D24] underline hover:text-[#2C2624] ml-1"
                >
                  Sign In
                </button>
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function getApiEndpoint(endpoint: string): string {
  const cleanPath = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const envUrl = process.env.NEXT_PUBLIC_API_URL;
  if (envUrl && /^https?:\/\//.test(envUrl) && !/localhost|127\.0\.0\.1/.test(envUrl)) {
    const base = envUrl.replace(/\/$/, '');
    const cleanBase = base.endsWith('/api/v1') ? base : `${base}/api/v1`;
    return `${cleanBase}${cleanPath}`;
  }
  return `/api/v1${cleanPath}`;
}

function safeAuthNextPath(raw: string | null): string {
  const value = String(raw || '').trim();
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '';
  if (value.includes('\\') || /[\u0000-\u001f\u007f]/.test(value)) return '';
  try {
    const parsed = new URL(value, 'https://connectandbuilds.invalid');
    if (parsed.origin !== 'https://connectandbuilds.invalid') return '';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '';
  }
}

export default function AuthPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-white flex items-center justify-center p-6">
          <div className="border-4 border-[#2C2624] p-6 bg-white shadow-[4px_4px_0px_#2C2624] font-black uppercase tracking-wider">
            Loading Authentication...
          </div>
        </div>
      }
    >
      <AuthContent />
    </Suspense>
  );
}
