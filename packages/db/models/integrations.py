import sqlalchemy as sa
from sqlalchemy import Column, String, Boolean, Integer, DateTime, ForeignKey, Text, Index
from packages.db.models.base import Base, TimestampMixin, generate_ulid


class Integration(Base, TimestampMixin):
    __tablename__ = "integrations"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("intg"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    provider = Column(String(50), default="generic", nullable=False) # generic | amal
    display_name = Column(String(255), nullable=False)
    is_enabled = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    comparison_window_minutes = Column(Integer, default=60, server_default="60", nullable=False)

    __table_args__ = (
        Index("ix_integrations_org_provider", "org_id", "provider"),
    )


class IntegrationCredential(Base, TimestampMixin):
    __tablename__ = "integration_credentials"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("inc"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=True, index=True)
    integration_name = Column(String(50), default="amal", nullable=False) # e.g. "amal", "generic"
    client_id = Column(String(100), unique=True, nullable=False, index=True) # e.g. "amal_key_kbuild_01" or key_prefix+suffix
    secret_key = Column(String(255), nullable=False) # Legacy HMAC secret or "[bearer_hashed_only]" sentinel
    key_prefix = Column(String(32), nullable=True, index=True)
    api_key_hash = Column(String(128), unique=True, nullable=True, index=True)
    api_key_encrypted = Column(Text, nullable=True)  # encrypted copy so an active key can be copied again
    key_label = Column(String(100), nullable=True)
    created_by = Column(String(32), nullable=True)
    last_used_at = Column(DateTime, nullable=True)
    revoked_at = Column(DateTime, nullable=True)
    is_active = Column(Boolean, default=True, nullable=False)

    __table_args__ = (
        Index("ix_inc_org_integration", "org_id", "integration_name"),
    )


class WebhookEndpoint(Base, TimestampMixin):
    __tablename__ = "webhook_endpoints"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("whk"))
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=False, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    url = Column(String(500), nullable=False)
    signing_secret_encrypted = Column(Text, nullable=False)
    secret_prefix = Column(String(24), nullable=False)
    subscribed_events = Column(Text, nullable=False) # JSON array string
    is_enabled = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    last_verified_at = Column(DateTime, nullable=True)


class WebhookDelivery(Base, TimestampMixin):
    __tablename__ = "webhook_deliveries"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("whd"))
    webhook_endpoint_id = Column(String(32), ForeignKey("webhook_endpoints.id", ondelete="CASCADE"), nullable=False, index=True)
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=False, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    event_id = Column(String(64), unique=True, nullable=False, index=True)
    event_type = Column(String(50), nullable=False, index=True)
    entity_type = Column(String(50), nullable=False)
    entity_id = Column(String(64), nullable=False, index=True)
    payload_json = Column(Text, nullable=False)
    attempt_count = Column(Integer, default=0, nullable=False)
    status = Column(String(32), default="pending", nullable=False, index=True) # pending | retrying | delivered | failed
    last_http_status = Column(Integer, nullable=True)
    last_error = Column(Text, nullable=True)
    next_retry_at = Column(DateTime, nullable=True, index=True)
    delivered_at = Column(DateTime, nullable=True)
    # 28H-A atomic cross-worker claiming / lease. Additive; nullable/defaulted for legacy rows.
    claim_id = Column(String(64), nullable=True, index=True)
    locked_by = Column(String(64), nullable=True)
    locked_at = Column(DateTime, nullable=True)
    lease_expires_at = Column(DateTime, nullable=True, index=True)
    lease_version = Column(Integer, nullable=False, server_default="0", default=0)


class InboundIdempotencyRecord(Base, TimestampMixin):
    __tablename__ = "inbound_idempotency_records"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("idp"))
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=False, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    idempotency_key = Column(String(128), nullable=False)
    external_ref = Column(String(100), nullable=True, index=True)
    request_hash = Column(String(64), nullable=False)
    requirement_id = Column(String(32), ForeignKey("requirements.id"), nullable=True)
    rfq_id = Column(String(32), ForeignKey("rfqs.id"), nullable=True)
    response_status = Column(Integer, nullable=False)
    response_body = Column(Text, nullable=False)

    __table_args__ = (
        Index("uq_inbound_idem_intg_key", "integration_id", "idempotency_key", unique=True),
    )


class ExternalVendorReference(Base, TimestampMixin):
    __tablename__ = "external_vendor_references"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("evr"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=True, index=True)
    external_vendor_ref = Column(String(100), nullable=False)
    vendor_name = Column(String(255), nullable=False)
    contact_hint = Column(String(255), nullable=True)
    shadow_vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)

    __table_args__ = (
        Index("uq_ext_vendor_org_ref", "org_id", "external_vendor_ref", unique=True),
    )


class AmalSyncLog(Base, TimestampMixin):
    __tablename__ = "amal_sync_logs"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("aml"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=True, index=True)
    external_indent_id = Column(String(100), nullable=False, index=True)
    status = Column(String(50), default="received", nullable=False) # received, processed, failed
    requirement_id = Column(String(32), ForeignKey("requirements.id"), nullable=True, index=True)
    request_payload = Column(Text, nullable=False)
    response_payload = Column(Text, nullable=True)
    error_message = Column(Text, nullable=True)

    __table_args__ = (
        Index("ix_amal_sync_org_external", "org_id", "external_indent_id"),
    )


class NotificationLog(Base, TimestampMixin):
    __tablename__ = "notification_logs"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("not"))
    channel = Column(String(50), default="whatsapp", nullable=False) # whatsapp, in_app, email
    recipient = Column(String(100), nullable=False, index=True)
    template_name = Column(String(100), nullable=False)
    status = Column(String(50), default="sent", nullable=False) # pending, sent, delivered, failed
    payload = Column(Text, nullable=False)


class WhatsAppConsent(Base, TimestampMixin):
    __tablename__ = "whatsapp_consents"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("wcs"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="SET NULL"), nullable=True, index=True)
    user_id = Column(String(32), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True)
    phone = Column(String(20), nullable=False, index=True)
    status = Column(String(20), default="granted", nullable=False, index=True) # granted | revoked
    source = Column(String(50), nullable=False, default="vendor_portal")
    consent_text_version = Column(String(50), nullable=False, default="2026-12")
    ip_address = Column(String(64), nullable=True)
    user_agent = Column(String(255), nullable=True)
    granted_at = Column(DateTime(timezone=True), nullable=True)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    notes = Column(Text, nullable=True)

    __table_args__ = (
        Index("ix_wa_consent_phone_status", "phone", "status"),
        Index("ix_wa_consent_vendor_status", "vendor_id", "status"),
    )


class WhatsAppOTP(Base, TimestampMixin):
    __tablename__ = "whatsapp_otps"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("wot"))
    phone = Column(String(20), nullable=False, index=True)
    purpose = Column(String(50), nullable=False, default="phone_verification", index=True)
    code_hash = Column(String(128), nullable=False)
    attempts = Column(Integer, default=0, nullable=False)
    max_attempts = Column(Integer, default=5, nullable=False)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    consumed_at = Column(DateTime(timezone=True), nullable=True)
    provider_message_id = Column(String(128), nullable=True)
    delivery_status = Column(String(32), default="mock_sent", nullable=False)
    requested_ip = Column(String(64), nullable=True)

    __table_args__ = (
        Index("ix_wa_otp_phone_purpose", "phone", "purpose"),
    )


class WhatsAppTemplate(Base, TimestampMixin):
    __tablename__ = "whatsapp_templates"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("wtp"))
    name = Column(String(100), unique=True, nullable=False, index=True)
    display_name = Column(String(255), nullable=False)
    language = Column(String(20), default="en", nullable=False)
    category = Column(String(32), default="utility", nullable=False)
    body_template = Column(Text, nullable=False)
    variables_json = Column(Text, nullable=False, default="[]")
    meta_template_name = Column(String(100), nullable=True)
    status = Column(String(32), default="approved", nullable=False) # approved | pending | disabled
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)


class WhatsAppMessage(Base, TimestampMixin):
    __tablename__ = "whatsapp_messages"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("wms"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="SET NULL"), nullable=True, index=True)
    consent_id = Column(String(32), ForeignKey("whatsapp_consents.id", ondelete="SET NULL"), nullable=True)
    template_name = Column(String(100), nullable=False, index=True)
    recipient = Column(String(20), nullable=False, index=True)
    parameters_json = Column(Text, nullable=False)
    rendered_body = Column(Text, nullable=False)
    provider = Column(String(32), nullable=False) # mock | meta
    provider_message_id = Column(String(128), nullable=True, index=True)
    status = Column(String(32), default="queued", nullable=False, index=True) # queued | sent | delivered | read | failed
    error_message = Column(Text, nullable=True)
    sent_at = Column(DateTime(timezone=True), nullable=True)
    delivered_at = Column(DateTime(timezone=True), nullable=True)
    read_at = Column(DateTime(timezone=True), nullable=True)


class WebhookScheduledJob(Base, TimestampMixin):
    __tablename__ = "webhook_scheduled_jobs"

    # Widened to 128: deterministic digest ids (whj_digest_<rfq>_g<gen>_<stage>) exceed 32 chars.
    id = Column(String(128), primary_key=True, default=lambda: generate_ulid("whj"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=False, index=True)
    rfq_id = Column(String(32), ForeignKey("rfqs.id", ondelete="CASCADE"), nullable=False, index=True)
    event_type = Column(String(64), default="rfq.comparison_ready", nullable=False)
    scheduled_for = Column(DateTime(timezone=True), nullable=False)
    status = Column(String(32), default="pending", nullable=False) # pending | processing | dispatched | cancelled | failed
    dispatched_at = Column(DateTime(timezone=True), nullable=True)
    delivery_ids_json = Column(Text, nullable=True)
    # Bounded automatic retries for failed job execution. ``attempts`` counts
    # processing failures and ``last_error`` records the most recent reason.
    # Backoff is applied by pushing ``scheduled_for`` forward while a retried job
    # stays pending; exhaustion transitions status to terminal ``failed``.
    attempts = Column(Integer, nullable=False, server_default="0", default=0)
    last_error = Column(Text, nullable=True)
    # 28H-A atomic claim / lease for the scheduled-job dispatcher (same queue semantics).
    claim_id = Column(String(64), nullable=True, index=True)
    locked_by = Column(String(64), nullable=True)
    locked_at = Column(DateTime, nullable=True)
    lease_expires_at = Column(DateTime, nullable=True, index=True)
    lease_version = Column(Integer, nullable=False, server_default="0", default=0)

    __table_args__ = (
        Index("ix_wh_sched_intg_rfq", "integration_id", "rfq_id", "event_type"),
        Index("ix_wh_sched_status_due", "status", "scheduled_for"),
    )
