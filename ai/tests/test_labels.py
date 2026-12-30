"""Consistency of the label vocabulary and its ground truth: what the photo service does not check itself when it
loads the set (internal/photos/labels, whose test covers the thresholds)."""

import json
import os
import unittest

from eval import datasets

CATEGORIES = {"people", "animal", "vehicle", "food", "nature", "scene", "object", "document", "activity"}


class VocabularyTest(unittest.TestCase):
    def test_labels_are_well_formed_and_a_word_names_one_of_them(self):
        words = {}
        for label in datasets.load_vocabulary():
            self.assertRegex(label["id"], r"^[a-z0-9_]+$")
            self.assertIn(label["category"], CATEGORIES, label["id"])
            for word in [label["name"]] + label["synonyms"]:
                self.assertTrue(word.strip(), label["id"])
                # Otherwise search could not tell them apart.
                self.assertNotIn(word, words, f"{label['id']} and {words.get(word)} share {word!r}")
                words[word] = label["id"]

    def test_ground_truth_and_the_labels_held_back_are_known(self):
        known = {label["id"] for label in datasets.load_vocabulary()}
        for label, mapping in datasets.load_ground_truth().items():
            self.assertIn(label, known)
            self.assertTrue(mapping and set(mapping) <= {"coco", "cocoAbsentUnless", "cocoStuff", "openimages"}, label)
            self.assertLessEqual(len(set(mapping) & {"coco", "cocoAbsentUnless", "cocoStuff"}), 1, label)
        path = os.path.join(os.path.dirname(datasets.VOCABULARY), "v1.calibration.json")
        with open(path, encoding="utf-8") as file:
            calibration = json.load(file)
        self.assertLessEqual(set(calibration["heldBack"]), known - set(calibration["thresholds"]))


if __name__ == "__main__":
    unittest.main()
