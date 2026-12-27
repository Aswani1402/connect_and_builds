"""Network-free Meta authentication provider contract and failure-mode tests."""
from io import BytesIO
import json
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest

from apps.api.src.core import whatsapp as wa

OTP = SimpleNamespace(name="otp_verification", language="en", meta_template_name="legacy_otp")
PHONE = "+919842100001"
CODE = "123456"


class Response:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        pass

    def read(self):
        return json.dumps(self.payload).encode()


def test_meta_authentication_copy_code_body_and_url_button(monkeypatch):
    monkeypatch.delenv("WHATSAPP_OTP_TEMPLATE_NAME", raising=False)
    calls = []

    def capture(request, **_kwargs):
        calls.append(json.loads(request.data))
        return Response({"messages": [{"id": "wamid.real-test"}]})

    monkeypatch.setattr(wa.urllib.request, "urlopen", capture)
    provider = wa.MetaWhatsAppProvider("synthetic-token", "123456")
    result = provider.send_template(PHONE, OTP, [CODE, "10"])
    assert result.status == "sent"
    assert calls[0]["template"]["name"] == "connect_and_build_phone_otp"
    assert calls[0]["template"]["components"] == [
        {"type": "body", "parameters": [{"type": "text", "text": CODE}]},
        {"type": "button", "sub_type": "url", "index": "0", "parameters": [{"type": "text", "text": CODE}]},
    ]
    monkeypatch.setenv("WHATSAPP_OTP_TEMPLATE_NAME", "custom_approved_otp")
    assert provider.send_template(PHONE, OTP, [CODE, "10"]).ok
    assert calls[1]["template"]["name"] == "custom_approved_otp"
    utility = SimpleNamespace(name="vendor_rfq_invite", language="en", meta_template_name="approved_rfq")
    assert provider.send_template(PHONE, utility, ["Vendor", "RFQ"]).ok
    assert len(calls[2]["template"]["components"]) == 1
    assert provider.send_template("+91123", OTP, [CODE, "10"]).status == "failed"
    assert provider.send_template(PHONE, OTP, ["1234", "10"]).status == "failed"
    assert len(calls) == 3


def test_meta_errors_redacted_and_missing_message_id_failed(monkeypatch):
    provider = wa.MetaWhatsAppProvider("synthetic-token", "123456")

    def reject(req, **_kwargs):
        raise HTTPError(req.full_url, 401, "echo", None, BytesIO(b"synthetic-token 123456"))

    monkeypatch.setattr(wa.urllib.request, "urlopen", reject)
    result = provider.send_template(PHONE, OTP, [CODE, "10"])
    assert result.status == "failed"
    assert "synthetic-token" not in repr(result)
    assert CODE not in repr(result)
    monkeypatch.setattr(wa.urllib.request, "urlopen", lambda *_a, **_kw: Response({}))
    assert provider.send_template(PHONE, OTP, [CODE]).status == "failed"


def test_hosted_preview_mock_cannot_issue_or_send(monkeypatch):
    monkeypatch.setenv("VERCEL_ENV", "preview")
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.setenv("WHATSAPP_PROVIDER", "mock")
    # None is deliberate: hosted guard must run before accessing a database.
    with pytest.raises(wa.OTPError, match="not configured"):
        wa.issue_otp(None, PHONE)
    assert wa.MockWhatsAppProvider().send_template(PHONE, OTP, [CODE]).status == "failed"


def test_bad_indian_mobile_and_generic_plaintext_code_block_before_database():
    with pytest.raises(wa.OTPError, match="valid Indian mobile"):
        wa.issue_otp(None, "+91123")
    with pytest.raises(wa.WhatsAppError, match="protected verification"):
        wa.send_template_message(None, template_name="otp_verification", recipient=PHONE, parameters=[CODE])


def test_provider_failure_consumes_otp_on_disposable_sqlite(monkeypatch):
    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from packages.db.models import Base, NotificationLog, WhatsAppMessage, WhatsAppOTP, WhatsAppTemplate

    monkeypatch.setenv("WHATSAPP_PROVIDER", "meta")
    monkeypatch.setenv("WHATSAPP_ACCESS_TOKEN", "synthetic-token")
    monkeypatch.setenv("WHATSAPP_PHONE_NUMBER_ID", "123456")
    monkeypatch.setattr(wa.secrets, "randbelow", lambda _n: 23456)
    monkeypatch.setattr(wa.urllib.request, "urlopen", lambda *_a, **_kw: Response({}))
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine, tables=[m.__table__ for m in (WhatsAppOTP, WhatsAppTemplate, WhatsAppMessage, NotificationLog)])
    try:
        with Session(engine) as session:
            payload = wa.issue_otp(session, PHONE)
            assert payload["delivery_status"] == "failed"
            assert "debug_code" not in payload
            row = session.query(WhatsAppOTP).one()
            assert row.consumed_at is not None
            assert row.code_hash != CODE
            delivery = session.query(WhatsAppMessage).one()
            assert delivery.status == "failed" and delivery.sent_at is None
            assert CODE not in delivery.parameters_json and CODE not in delivery.rendered_body
            with pytest.raises(wa.OTPError, match="No active"):
                wa.verify_otp(session, PHONE, CODE)
    finally:
        engine.dispose()
