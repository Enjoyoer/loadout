#!/usr/bin/env python3
"""Run one duration-balanced shard of the repo tests (tests/), for parallel CI jobs.

    python3 scripts/test_shard.py --shard 0 --of 4      # run shard 0 of 4
    python3 scripts/test_shard.py --of 4 --list         # print the split, run nothing

Every discovered test lands in exactly one shard. Tests are split by the recorded
seconds in tests/test_durations.json (longest first, each to the lightest shard); a
test with no recorded time counts as the median. A stale or missing entry only makes
the split less even, never skips a test. Refresh the file with --record.
"""
import argparse
import json
import statistics
import sys
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TESTS = ROOT / "tests"
DURATIONS = TESTS / "test_durations.json"


def cases(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from cases(item)
        else:
            yield item


def discover():
    found = list(cases(unittest.defaultTestLoader.discover(str(TESTS), top_level_dir=str(TESTS))))
    # Import errors are returned apart too: every shard runs them, so a broken module fails all shards.
    return found, [c for c in found if type(c).__name__ == "_FailedTest"]


def split(found, n):
    try:
        times = json.loads(DURATIONS.read_text(encoding="utf-8"))
    except FileNotFoundError:
        times = {}
    default = statistics.median(times.values()) if times else 1.0
    weight = {c.id(): float(times.get(c.id(), default)) for c in found}
    shards = [[] for _ in range(n)]
    load = [0.0] * n
    for c in sorted(found, key=lambda c: (-weight[c.id()], c.id())):
        i = min(range(n), key=lambda k: (load[k], k))
        shards[i].append(c)
        load[i] += weight[c.id()]
    # Keep each class's tests together and in id order, so class and module fixtures run once per group.
    return [sorted(s, key=lambda c: c.id()) for s in shards], load


class Timed(unittest.TextTestResult):
    times = {}

    def startTest(self, test):
        self._start = time.monotonic()
        super().startTest(test)

    def stopTest(self, test):
        Timed.times[test.id()] = round(time.monotonic() - self._start, 2)
        super().stopTest(test)


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--of", type=int, required=True, help="number of shards")
    ap.add_argument("--shard", type=int, help="shard to run, 0-based")
    ap.add_argument("--list", action="store_true", help="print the split and run nothing")
    ap.add_argument("--record", action="store_true", help="run every test serially and rewrite tests/test_durations.json")
    a = ap.parse_args()
    if a.of < 1:
        ap.error("--of must be at least 1")
    sys.path.insert(0, str(TESTS))
    found, errors = discover()
    if a.record:
        res = unittest.TextTestRunner(resultclass=Timed, verbosity=1).run(unittest.TestSuite(sorted(found, key=lambda c: c.id())))
        DURATIONS.write_text(json.dumps(dict(sorted(Timed.times.items())), indent=0) + "\n", encoding="utf-8")
        print(f"recorded {len(Timed.times)} tests to {DURATIONS.relative_to(ROOT)}")
        return 0 if res.wasSuccessful() else 1
    shards, load = split(found, a.of)
    if a.list:
        for i, (s, w) in enumerate(zip(shards, load)):
            print(f"shard {i}: {len(s)} tests, ~{w:.0f} s")
            for c in s:
                print(f"  {c.id()}")
        return 0
    if a.shard is None or not 0 <= a.shard < a.of:
        ap.error("--shard must be in 0..--of minus 1")
    mine = shards[a.shard]
    # Import errors run in every shard, so a broken module fails all of them.
    suite = unittest.TestSuite(errors + [c for c in mine if c not in errors])
    print(f"shard {a.shard} of {a.of}: {len(mine)} of {len(found)} tests, ~{load[a.shard]:.0f} s recorded", flush=True)
    res = unittest.TextTestRunner(verbosity=1).run(suite)
    return 0 if res.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
