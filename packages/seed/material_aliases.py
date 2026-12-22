"""Material aliases approved for exact catalogue identities. No name expansion."""
import json
from pathlib import Path

from packages.db.models import Material, MaterialAlias

SOURCE = Path(__file__).with_name("data") / "material_aliases.json"


def normalize(value):
    return " ".join(value.casefold().split())


def reviewed_pairs(rows, materials):
    """Fail closed on an unrecognised entity, missing material or changed placement."""
    pairs = {}
    for row in rows:
        mid = row["material_id"]
        item = materials.get(mid)
        if (row["entity_type"] != "material" or not item
                or (item.name, item.category_id, item.subcategory_id) !=
                   (row["material_name"], row["category_id"], row["subcategory_id"])):
            raise ValueError(f"Alias identity needs review: {mid}")
        label = normalize(row["alias_name"])
        if not label or label == normalize(item.name):
            raise ValueError(f"Empty or redundant alias: {mid}")
        key = (mid, label)
        if key in pairs and row != pairs[key]:
            raise ValueError(f"Conflicting alias records: {mid}")
        pairs[key] = row
    return pairs


def seed_material_aliases(db):
    rows = json.loads(SOURCE.read_text(encoding="utf-8"))
    ids = {row["material_id"] for row in rows}
    items = db.query(Material).filter(Material.id.in_(ids))
    pairs = reviewed_pairs(rows, {item.id: item for item in items})
    existing = {(mid, normalize(name)) for mid, name in
                db.query(MaterialAlias.material_id, MaterialAlias.alias_name)}
    pending = [
        MaterialAlias(id=row["id"], material_id=row["material_id"],
                      alias_name=row["alias_name"], locale=row["locale"])
        for key, row in pairs.items() if key not in existing
    ]
    db.add_all(pending)
    db.flush()
    return len(pending)
