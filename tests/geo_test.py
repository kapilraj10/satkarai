"""Unit checks for geo/surkhet.py memory bounding. Run: python tests/geo_test.py"""
from pathlib import Path
import random
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "geo"))
import surkhet  # noqa: E402


class Batches(unittest.TestCase):
    def test_each_batch_touches_at_most_ranges_bitmap_blocks(self):
        rng = random.Random(7)
        ids = {rng.randrange(1, 15_000_000_000) for _ in range(9334)}
        batches = list(surkhet.batches(ids))
        self.assertEqual(sorted(i for b in batches for i in b), sorted(ids))
        for b in batches:
            self.assertLessEqual(len({i >> surkhet.RANGE_BITS for i in b}), surkhet.RANGES)
        # 512 KiB per block keeps the filter bitmap at or below 64 MiB per pass.
        self.assertLessEqual(surkhet.RANGES * 512 * 1024, 64 << 20)

    def test_clustered_ids_need_one_pass(self):
        self.assertEqual(len(list(surkhet.batches(range(10_000, 20_000)))), 1)
        self.assertEqual(list(surkhet.batches([])), [])


class Crosswalk(unittest.TestCase):
    def test_nine_municipalities_with_audited_alias(self):
        munis = surkhet.municipalities()
        self.assertEqual(len(munis), 9)
        self.assertEqual(munis[10488784], ("Chaukune", "Chaukure"))
        self.assertTrue(surkhet.matches("Chaukure", {"name": "Chaukure"}))
        self.assertFalse(surkhet.matches("Chaukune", {"name": "Chaukure"}))


if __name__ == "__main__":
    unittest.main()
