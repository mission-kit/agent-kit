#!/usr/bin/env python3
"""Decide whether a paid generation request may go out. Sends nothing and reads no key.

  credit_guard.py --balance 640 --cost 20 --reload-below 100 [--floor 150]

`--reload-below` is the balance at which the account buys more credits by itself, read by a
person in the billing settings of the provider; `off` when automatic purchase is off. Exit 0:
the request may go out. Exit 3: it may not.
"""
import argparse
import sys


def decide(balance, cost, reload_below, floor=0):
    """None when the request may go out, else the reason. `reload_below` None: not known."""
    if cost <= 0:
        return "the cost of the request is not known"
    if reload_below is None:
        return "the automatic purchase threshold is not known; read it in the billing settings"
    left = balance - cost
    if left < floor:
        return f"{left:g} credits would be left, below the floor of {floor:g}"
    # At the threshold itself providers may already buy, so equal counts as crossed.
    if reload_below != "off" and left <= reload_below:
        return f"{left:g} credits would be left, and the account buys more at {reload_below:g}"
    return None


def threshold(text):
    return "off" if text == "off" else float(text)


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--balance", type=float, required=True)
    p.add_argument("--cost", type=float, required=True)
    p.add_argument("--reload-below", type=threshold)
    p.add_argument("--floor", type=float, default=0)
    a = p.parse_args(argv)
    reason = decide(a.balance, a.cost, a.reload_below, a.floor)
    print(f"stop: {reason}" if reason else f"ok: {a.balance - a.cost:g} credits left after it")
    return 3 if reason else 0


if __name__ == "__main__":
    sys.exit(main())
