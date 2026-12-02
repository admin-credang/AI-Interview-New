import unittest

from app.services.voice_readout_service import is_two_voices, two_groups


class TwoVoiceGroupsTests(unittest.TestCase):
    """Pitch groups of speech stretches (semitones re 100 Hz, seconds)."""

    def test_one_speaker_with_lively_pitch(self):
        values = [1.2, 2.0, 3.1, 0.4, 2.6, 4.0, 1.8, 2.2, 6.5, 2.9]
        weights = [1.0] * len(values)
        groups = two_groups(values, weights)
        self.assertFalse(is_two_voices(groups, groups["minority_weight"]))

    def test_man_and_woman(self):
        values = [2.0, 2.4, 1.5, 2.8, 12.1, 12.8, 11.5, 2.2]
        weights = [1.5, 1.0, 2.0, 1.2, 1.0, 1.4, 0.9, 1.3]
        groups = two_groups(values, weights)
        self.assertTrue(is_two_voices(groups, groups["minority_weight"]))
        self.assertGreater(groups["gap"], 8)

    def test_too_short_second_voice_is_ignored(self):
        values = [2.0, 2.4, 1.5, 2.8, 12.1]
        weights = [3.0, 3.0, 3.0, 3.0, 0.5]
        groups = two_groups(values, weights)
        self.assertFalse(is_two_voices(groups, groups["minority_weight"]))


if __name__ == "__main__":
    unittest.main()
