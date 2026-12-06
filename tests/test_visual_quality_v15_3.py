"""Regression tests for the v15.3 explainable visual-quality heuristic."""
import ast
import unittest
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageStat

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "catalog_candidate_batch.py"
TREE = ast.parse(SCRIPT.read_text(encoding="utf-8"))
NODE = next(
    node for node in TREE.body
    if isinstance(node, ast.FunctionDef) and node.name == "assess_visual_quality"
)
namespace = {
    "BytesIO": BytesIO,
    "Image": Image,
    "ImageFilter": ImageFilter,
    "ImageStat": ImageStat,
}
exec(compile(ast.Module(body=[NODE], type_ignores=[]), str(SCRIPT), "exec"), namespace)
assess_visual_quality = namespace["assess_visual_quality"]


def encoded_image(size, draw_subject=True):
    image = Image.new("RGB", size, "white")
    if draw_subject:
        draw = ImageDraw.Draw(image)
        w, h = size
        draw.ellipse((w * .25, h * .25, w * .75, h * .75), fill=(120, 70, 30))
        draw.rectangle((w * .42, h * .42, w * .58, h * .58), fill=(235, 190, 110))
    output = BytesIO()
    image.save(output, format="PNG")
    return output.getvalue()


class TestVisualQualityAudit(unittest.TestCase):
    def test_clean_high_resolution_product_style_image_scores_well(self):
        result = assess_visual_quality(encoded_image((1200, 1200)))
        self.assertGreaterEqual(result["score"], 80)
        self.assertEqual(result["width"], 1200)
        self.assertEqual(result["height"], 1200)
        self.assertTrue(result["review_required"])
        self.assertEqual(result["approval_effect"], "NONE_HEURISTIC_ONLY")

    def test_small_image_is_flagged_and_not_approved(self):
        result = assess_visual_quality(encoded_image((500, 300)))
        self.assertIn("resolution_below_600x400", result["flags"])
        self.assertTrue(result["review_required"])
        self.assertEqual(result["approval_effect"], "NONE_HEURISTIC_ONLY")

    def test_flat_or_blurry_image_gets_low_edge_detail_warning(self):
        result = assess_visual_quality(encoded_image((1200, 1200), draw_subject=False))
        self.assertIn("low_edge_detail_or_blur", result["flags"])

    def test_visual_score_is_bounded(self):
        result = assess_visual_quality(encoded_image((1600, 1000)))
        self.assertGreaterEqual(result["score"], 0)
        self.assertLessEqual(result["score"], 100)


if __name__ == "__main__":
    unittest.main()
