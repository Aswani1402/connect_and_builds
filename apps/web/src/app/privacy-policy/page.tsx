import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy — Connect and Builds",
  description:
    "How Connect and Builds explains information used for builder and vendor accounts, procurement workflows, integrations, and security logging.",
};

const configuredContactEmail =
  process.env.NEXT_PUBLIC_PRIVACY_CONTACT_EMAIL ||
  process.env.NEXT_PUBLIC_CONTACT_EMAIL ||
  "";
const contactEmail = configuredContactEmail;

const sections: Array<{ title: string; body: string[] }> = [
  {
    title: "1. Introduction and scope",
    body: [
      "This Privacy Policy explains, in general terms, how information is handled when builders, vendors, and administrators use Connect and Builds for construction materials, services, and procurement workflows.",
      "This page is product information, not a legal guarantee. Business details such as the legal entity name, registered contact address, and formal grievance process should be confirmed by the business owner before public launch.",
    ],
  },
  {
    title: "2. Information collected",
    body: [
      "Account and contact information: when someone registers or signs in, the platform may store their name, email address, optional phone number, account role, organization details, and a securely hashed password. Google sign-in provides the email address and display name used to create or match the account.",
      "Builder and vendor profile information: business or organization name, address, town and pincode, products or services offered, verification documents or document references submitted for review, contact person details, and listing information.",
      "Project and procurement information: project names and site addresses, requirements and line items, RFQs and invitations, quotations, purchase orders, acknowledgements, goods-receipt records, invoices, and manually recorded payment-status information.",
      "Integration and technical information: API keys are stored only as hashes, webhook endpoints and delivery records are stored so integrations can operate and be diagnosed, and audit/security logs may record account identifiers, actions, timestamps, request references, and selected IP or client details where the implemented feature collects them.",
    ],
  },
  {
    title: "3. How information is used",
    body: [
      "Information is used to create and secure accounts, operate builder/vendor/admin workspaces, match requirements with suppliers, exchange RFQs and quotations, prepare purchase orders, record delivery and invoice/payment status, review vendor listings and verifications, and operate builder-configured API or webhook integrations.",
      "Security information may be used to authenticate users, enforce role permissions, rate-limit repeated failures, investigate misuse, and maintain audit trails for administratively significant actions.",
    ],
  },
  {
    title: "4. Sharing for procurement activities",
    body: [
      "Some information is shared with the other party to a procurement workflow because that sharing is necessary for the service. For example, a builder’s requirement may be shown to invited vendors, and a vendor’s quotation response may be shown to the relevant builder for comparison and approval.",
      "Public directory information is handled differently from private workflow records. Vendor phone numbers are masked in public directory responses for unverified vendors; fuller contact details may be available to an authenticated builder through the implemented enquiry or matching workflow, to the vendor’s own account, or to administrators for verification and support.",
      "Information should not be assumed to be publicly visible merely because it exists in the platform. Private projects, requirements, quotes, purchase orders, invoices, API keys, webhook secrets, and audit records are intended to be organization- or role-scoped.",
    ],
  },
  {
    title: "5. Service providers and external integrations",
    body: [
      "Depending on configuration and the features a workspace enables, processing may involve the hosting/database provider, Google OAuth, object-storage services, and builder-configured webhook or API endpoints.",
      "WhatsApp and Amal-related features may be configured by an administrator or builder. Live external notification or synchronization behavior depends on provider credentials and configuration; this policy does not claim that every optional integration is active in every deployment.",
      "When a builder configures a webhook, procurement event data needed for that integration may be sent to the builder’s designated endpoint over HTTPS and signed with the configured webhook secret.",
    ],
  },
  {
    title: "6. Retention",
    body: [
      "Account, organization, procurement, audit, integration, and delivery records are retained while they are needed to operate the platform and maintain the associated business records, unless a feature deactivates or revokes the relevant account, listing, key, endpoint, or consent record earlier.",
      "Passwords are stored only as salted hashes. API keys are stored only as hashes. Some technical records—such as expired reset tokens, attempts, or delivery logs—may remain as historical security or audit records unless a future retention or deletion process removes them. Users should contact Connect and Builds using the contact address below to ask about a specific record.",
    ],
  },
  {
    title: "7. Security practices",
    body: [
      "Implemented safeguards include salted password hashing, role-based authorization checks, organization-scoped access, hashed API keys, encrypted webhook signing secrets where supported, signed vendor-invite links, short-lived signed storage links where supported, login throttling, and audit logging for significant actions.",
      "No online service can be guaranteed completely secure. Users should use strong unique passwords, protect API keys and webhook secrets, revoke keys they no longer use, and report suspected misuse through the contact address below.",
    ],
  },
  {
    title: "8. Cookies and technical data",
    body: [
      "The application uses browser storage for the signed-in session token and basic user/account information needed by the portals. A short-lived, HttpOnly cookie is used during Google OAuth to bind the OAuth state to the browser that started sign-in.",
      "Technical request data may be processed by hosting and security infrastructure to deliver pages, route API requests, prevent abuse, and diagnose errors. This policy does not describe advertising cookies or cross-site behavioural advertising because no such practice is implemented in the application code reviewed for this policy.",
    ],
  },
  {
    title: "9. Your requests concerning your information",
    body: [
      "You may contact Connect and Builds to ask about the personal or business information associated with your account, request correction of inaccurate profile details, or ask how a record is used in a procurement workflow.",
      "Because procurement records may also be records of another organization’s transaction, some requests may require identity and authority verification and may be limited where records must be retained for audit, dispute, tax, or legal reasons. The contact team should explain the outcome and any applicable limitation.",
    ],
  },
  {
    title: "10. Children’s privacy",
    body: [
      "Connect and Builds is a business-to-business construction procurement platform and is not directed at children. Accounts should be created and managed by adults acting for their builder, vendor, or administering organization.",
    ],
  },
  {
    title: "11. Policy updates",
    body: [
      "This policy may be updated when the platform’s data practices, integrations, or legal obligations change. The last-updated date below will be revised when a material update is published. A new version applies from its publication date unless a different commencement date is stated.",
    ],
  },
  {
    title: "12. Contact information",
    body: [
      configuredContactEmail
        ? `Questions about this policy or a privacy request can be sent to ${configuredContactEmail}. Please do not send passwords, API keys, webhook secrets, or payment credentials by email.`
        : "A privacy contact email has not been configured for this deployment. Before public launch, configure NEXT_PUBLIC_PRIVACY_CONTACT_EMAIL (or NEXT_PUBLIC_CONTACT_EMAIL) and publish the confirmed business contact details. Please do not send passwords, API keys, webhook secrets, or payment credentials by email.",
      "Before public launch, the business should replace this configurable contact address with its confirmed privacy contact and add its legal entity name and postal contact details if required.",
    ],
  },
];

export default function PrivacyPolicyPage() {
  return (
    <div className="mx-auto w-full max-w-4xl px-4 py-10 sm:px-6 lg:px-8">
      <article className="border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_0_#2C2624] sm:p-10">
        <p className="inline-block border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-1 text-[11px] font-black uppercase tracking-wider text-[#7D301A]">
          Last updated: December 8, 2026
        </p>
        <h1 className="mt-5 text-3xl font-black uppercase tracking-tight text-[#2C2624] sm:text-4xl">
          Privacy Policy
        </h1>
        <p className="mt-3 max-w-3xl text-sm font-medium leading-7 text-[#2C2624]/75">
          This policy describes the information handled by Connect and Builds for builder, vendor, admin, and
          integration workflows. It is a product policy draft for publication review and should be
          confirmed against the business’s final legal entity, contact, retention, and provider details
          before launch.
        </p>

        <div className="mt-8 space-y-8">
          {sections.map((section) => (
            <section key={section.title} aria-labelledby={section.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}>
              <h2
                id={section.title.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}
                className="border-b-2 border-[#2C2624] pb-2 text-base font-black uppercase tracking-wide text-[#7D301A]"
              >
                {section.title}
              </h2>
              {section.body.map((paragraph) => (
                <p key={paragraph} className="mt-3 text-sm font-medium leading-7 text-[#2C2624]/85">
                  {paragraph}
                </p>
              ))}
            </section>
          ))}
        </div>

        <div className="mt-10 border-2 border-[#2C2624] bg-[#FEF7EC] p-4 text-xs font-bold leading-6 text-[#2C2624]/80">
          <span className="font-black uppercase text-[#7D301A]">Publication note:</span> Confirm the
          legal entity name, privacy contact, provider list, and retention practices before relying on
          this page as a final public policy.
        </div>

        <Link
          href="/"
          className="mt-8 inline-flex border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2.5 text-xs font-black uppercase tracking-wide text-white shadow-[3px_3px_0px_0_#2C2624] transition hover:bg-[#7D301A] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]"
        >
          ← Back to Home
        </Link>
      </article>
    </div>
  );
}
