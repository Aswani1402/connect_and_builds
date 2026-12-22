"""Loopback-only AMAL contract test. Use exclusively with disposable local data."""
import datetime
import getpass
import json
import uuid
from http.client import HTTPConnection
from urllib.parse import quote


class Client:
    def __init__(self, key, port=3415):
        self.key = key
        self.port = port

    def call(self, path, body=None, idem=None, expect=200):
        headers = {"Authorization": "Bearer " + self.key, "Content-Type": "application/json"}
        if idem:
            headers["Idempotency-Key"] = idem
        conn = HTTPConnection("127.0.0.1", self.port, timeout=45)
        try:
            conn.request("GET" if body is None else "POST", "/api/v1/integrations/" + path,
                         None if body is None else json.dumps(body), headers)
            response = conn.getresponse()
            data = response.read()
            if response.status != expect:
                raise RuntimeError(f"{path.split('/')[0]} expected {expect}, got {response.status}")
            return json.loads(data)
        finally:
            conn.close()

    def create(self, ref):
        body = {
            "builder_reference": ref, "source_system": "AMAL", "delivery_location": "Fixture site",
            "required_by": str(datetime.date.today() + datetime.timedelta(days=7)),
            "items": [{"material_id": "mat_000113", "quantity": 2, "unit": "bag",
                       "brand": "Open", "specifications": "Dry storage"},
                      {"material": "Chengaal", "quantity": 30, "unit": "piece"},
                      {"material": "Custom fixture jig", "quantity": 1, "unit": "set"}],
            "external_vendors": [{"vendor_ref": "ext-" + ref, "vendor_name": "Local Test Supplies"}],
        }
        created = self.call("requirements", body, ref)
        assert self.call("requirements", body, ref)["rfq_id"] == created["rfq_id"]
        self.call("requirements", dict(body, title="Different"), ref, 409)
        req = self.call("requirements/" + quote(ref, safe=""))
        assert req["requirement_id"] == created["requirement_id"]
        items = req["items"]
        assert items[0]["material_id"] == "mat_000113" and items[0]["category_id"]
        assert "Dry storage" in items[0]["specifications"] and "Open" in items[0]["specifications"]
        assert items[1]["material_id"] and items[2]["material_id"] is None
        return req

    def revise(self, req):
        path = "rfqs/" + req["rfqs"][0]["rfq_id"]
        orig = self.call(path)
        assert orig["collection_deadline"] and orig["items"] == req["items"]
        revision = self.call(path + "/revise", {"title": "Revised fixture order"})
        assert revision["revision"] == 2 and self.call(path)["status"] == "closed"
        self.call(path + "/revise", {}, expect=400)
        current = "rfqs/" + revision["rfq_id"]
        rfq = self.call(current)
        assert rfq["parent_rfq_id"] == orig["rfq_id"] and len(rfq["items"]) == 3
        assert len(rfq["quote_links"]) == 1 and rfq["quote_links"][0]["signed_path"]
        assert not self.call(current + "/quotes")["quotes_count"]
        self.call(current + "/selection", {"quotation_reference": "absent"}, expect=404)
        return rfq

    def select_fixture(self, rfq_id, quote_id):
        path = "rfqs/" + rfq_id
        comparison = self.call(path + "/quotes")
        assert any(row["quote_id"] == quote_id and row["can_award"] for row in comparison["comparison_matrix"])
        payload = {"quotation_reference": quote_id}
        key = "award-" + rfq_id
        result = self.call(path + "/selection", payload, key)
        replay = self.call(path + "/selection", payload, key)
        assert replay["po_id"] == result["po_id"]
        orders = self.call(path)["purchase_orders"]
        assert len(orders) == 1 and orders[0]["po_id"] == result["po_id"]
        return result


if __name__ == "__main__":
    client = Client(getpass.getpass("Disposable local Bearer key: "))
    client.revise(client.create("local-" + uuid.uuid4().hex))
    print("Creation, replay, conflict, retrieval, revision and invalid selection passed.")
