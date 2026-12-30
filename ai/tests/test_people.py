"""The clustering rule the people evaluation measures (eval.people)."""

import math
import unittest

try:
    import numpy as np
except ImportError:  # the Worker's own tests run with the standard library alone
    raise unittest.SkipTest("the evaluation needs NumPy") from None

from eval import people


def occurrences(rows):
    """Occurrences from (photo, identity, the angle of the vector in degrees), in arrival order."""
    return [people.Occurrence(f"o{i}", photo, identity,
                              np.array([math.cos(math.radians(angle)), math.sin(math.radians(angle))]))
            for i, (photo, identity, angle) in enumerate(rows)]


class ClusterTest(unittest.TestCase):
    def test_who_founds_and_joins_a_person(self):
        # Within 7 degrees two occurrences are neighbours.
        for name, rows, retry, expected in (
                ("two are too few to found a person", [("a", "x", 6), ("b", "x", 7)], True, [-1, -1]),
                ("the third founds it and takes its neighbours along", [("a", "x", 6), ("b", "x", 8), ("c", "x", 7)],
                 False, [0, 0, 0]),
                ("two faces of one photo never share a person",
                 [("a", "x", 6), ("b", "x", 8), ("c", "x", 7), ("c", "y", 7.5)], True, [0, 0, 0, -1]),
                # 18 arrives first and is no neighbour of the founder at 6; only the second pass reaches it.
                ("one pass leaves the early one out", [("a", "x", 18), ("b", "x", 12), ("c", "x", 0), ("d", "x", 6)],
                 False, [-1, 0, 0, 0]),
                ("a second pass brings it in", [("a", "x", 18), ("b", "x", 12), ("c", "x", 0), ("d", "x", 6)], True,
                 [0, 0, 0, 0])):
            with self.subTest(name):
                self.assertEqual(people.cluster(occurrences(rows), math.cos(math.radians(7)), min_core=3, retry=retry),
                                 expected)

    def test_score_counts_pairs(self):
        found = people.score(occurrences([("a", "x", 0), ("b", "x", 0), ("c", "y", 0), ("d", "y", 90)]), [0, 0, 0, -1])
        # Person 0 holds x, x, y: one right pair of three; x has one pair, y one.
        self.assertEqual({key: round(value, 4) for key, value in found.items()}, {
            "occurrences": 4, "identities": 2, "people": 1, "assigned": 3, "clusteredPairs": 3, "rightPairs": 1,
            "samePairs": 2,
            "mixedPeople": 1, "splitIdentities": 2, "identityPeople": 2, "bPrecisionSum": 1.6667, "bRecallSum": 3.0,
            "precision": 0.3333, "recall": 0.5, "coverage": 0.75, "peoplePerIdentity": 1.0,
            "bcubedPrecision": 0.5556, "bcubedRecall": 0.75})


if __name__ == "__main__":
    unittest.main()
