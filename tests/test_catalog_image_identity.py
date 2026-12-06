"""Image identity regression checks: no reused product files or byte-identical copies."""
import hashlib
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CATALOG = ROOT / "data" / "catalog.js"
PRODUCT_ASSETS = ROOT / "assets" / "products"


def read_catalog():
    text = CATALOG.read_text(encoding="utf-8")
    text = re.sub(r"^\s*window\.PRODUCTS\s*=\s*", "", text).strip().removesuffix(";")
    return json.loads(text)


class TestCatalogImageIdentity(unittest.TestCase):
    def test_local_product_image_paths_are_unique_between_products(self):
        products = read_catalog()
        refs = {}
        for key, product in products.items():
            path = str(product.get("image") or "").strip()
            if path.startswith("assets/products/"):
                refs.setdefault(path, []).append(key)
        reused = {path: keys for path, keys in refs.items() if len(keys) > 1}
        self.assertEqual(reused, {}, "A single product photo must not represent multiple products")

    def test_all_catalog_local_product_images_exist(self):
        products = read_catalog()
        missing = [
            product.get("image")
            for product in products.values()
            if str(product.get("image") or "").startswith("assets/products/")
            and not (ROOT / product["image"]).is_file()
        ]
        self.assertEqual(missing, [], "Catalog points to missing local product images")

    def test_product_asset_files_have_no_byte_identical_copies(self):
        by_hash = {}
        for path in sorted(PRODUCT_ASSETS.iterdir()):
            if not path.is_file():
                continue
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            by_hash.setdefault(digest, []).append(path.name)
        duplicates = {digest: names for digest, names in by_hash.items() if len(names) > 1}
        self.assertEqual(duplicates, {}, "Duplicate product image files detected")

    def test_photo_16_manifest_matches_owner_confirmed_unsalted_macadamia(self):
        manifest_path = ROOT / "docs" / "photo-review-20261125" / "aportaciones-propias-19.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        photo = next(item for item in manifest["fotografias"] if item["numero"] == 16)
        self.assertEqual(photo["producto_id"], "macadamiaTostadaSinSal")
        self.assertEqual(photo["identificacion"], "macadamiaTostadaSinSal")

    def test_owner_confirmed_photo_16_is_only_assigned_to_unsalted_macadamia(self):
        products = read_catalog()
        self.assertEqual(
            products["macadamiaTostadaSinSal"]["image"],
            "assets/products/macadamia-tostada-sin-sal-propia.webp",
        )
        self.assertEqual(products["macadamiaTostadaSal"]["image"], "")


if __name__ == "__main__":
    unittest.main()
