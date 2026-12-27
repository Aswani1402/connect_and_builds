# Vendor phone verification through WhatsApp

This is a separate contact-verification mechanism, not registration, business-document approval, or notification opt-in. One public verification tick can come from a genuine vendor OTP, a builder's recorded current-phone call confirmation, or administrative business approval. Service/material mapping approval and procurement eligibility remain independent; neither consent nor a local mock code grants a real verification badge.

## Provider setup before a live trial

Configure the Connect and Build Meta WhatsApp Business Account, business sending number, a system-user access token with the needed permissions, and an approved English **AUTHENTICATION / COPY_CODE** message template with 10-minute expiration. The template must have the provider's OTP copy-code button. The application submits the same six digits as the single body variable and as the URL button's parameter, not a second dynamic body variable for the expiration.

In Vercel's project environment, set server-only variables (do not add `NEXT_PUBLIC_`; never commit or share actual secrets in documentation):

- `WHATSAPP_PROVIDER=meta`
- `WHATSAPP_ACCESS_TOKEN` — Meta system-user credential, obtained from Business settings
- `WHATSAPP_PHONE_NUMBER_ID` — sender Phone Number ID, not the sender's phone number
- `WHATSAPP_API_VERSION` — the supported Graph API version used by that Meta app
- `WHATSAPP_OTP_TEMPLATE_NAME=connect_and_build_phone_otp` — exact approved template name; override if a different approved name is used
- `WHATSAPP_OTP_PEPPER` — separate strong server-side random secret
- `WHATSAPP_APP_SECRET` — Meta app's signing secret
- `WHATSAPP_VERIFY_TOKEN` — your private callback challenge verification value, copied to Meta's callback setup

Configure Meta's WhatsApp callback to `https://connectandbuilds.vercel.app/api/v1/notifications/whatsapp/webhook` and enable the required message-status event subscription. Provider account, template approval, number registration, billing, callback verification and actual delivery must be confirmed separately. Do not use the production database to test a mock OTP. Hosted production and previews reject mock verification; local mock codes are explicitly test-only and cannot create a directory badge.

Utility message templates (RFQ invite, quote updates, PO status) require their own provider-approved template names and notification consent. They are not covered by the authentication template. This patch does not change SMS registration or configure a live Meta account.

## Real verification acceptance test (authorized business number only)

1. Register or sign in as the vendor owner and save a valid Indian business mobile.
2. In Store Profile or WhatsApp Notifications, request verification. Confirm one actual WhatsApp message arrives and no debug code is returned.
3. Enter an incorrect six-digit code; it must fail. Enter the actual code; the profile must show a green tick, and the public vendor listing and relevant material/service matches must report the same verified contact.
4. Refresh: the badge must persist. OTP replay must fail. Changing the registered number must remove old phone proof (unless separately business-approved).
5. Separately enable or revoke notifications. Consent must not manufacture, erase, or alter verification proof.
6. Review the notification and OTP logs without exposing secrets or plaintext verification codes. A provider failure must not count as accepted delivery.

The automated tests use synthetic provider responses and disposable PostgreSQL only. Run an actual delivery test after credentials and the approved template are configured.
