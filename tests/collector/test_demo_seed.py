import ast
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

class DemoSeedTests(unittest.TestCase):
    def test_seed_is_synthetic_and_source_stays_disabled(self):
        source = (ROOT / "scripts" / "seed-demo.py").read_text()
        self.assertIn("DEMO DATA", source)
        self.assertIn("enabled=0", source)
        self.assertIn("no external source was contacted", source)

    def test_seed_is_idempotent_and_syntax_valid(self):
        source = (ROOT / "scripts" / "seed-demo.py").read_text()
        self.assertIn("ON CONFLICT", source)
        self.assertIn("jobpilot-local-demo", source)
        ast.parse(source)

if __name__ == "__main__":
    unittest.main()
