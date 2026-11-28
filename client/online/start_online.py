"""RL Career Online: adds the offline career bots to a match that is already running.

Usage: python start_online.py <spec.json>   (same spec as the Hub's start_match.py)

The online match is a LAN match the career plugin creates, so the guest can join it.
The Hub's start_match.py would restart it; this wrapper runs that same script but
forces RLBot's ContinueAndSpawn, so the career bots are spawned into the running match
on the teams the spec gives them. The match is already live, so there is no kickoff
to wait for: the script only gives the server a moment to take the request.
"""

import os
import sys
import time

sys.path.insert(0, os.environ["RLO_HUB_RLBOT"])

import rlbot.flat as flat  # noqa: E402
import start_match  # noqa: E402

SETTLE_S = 3
SEE_MATCH_S = 5

class _Flat:
    """rlbot.flat as start_match.py sees it, with ContinueAndSpawn forced.

    Only that script's view changes: rlbot's own code still matches on the real class.
    """

    def __getattr__(self, name):
        return getattr(flat, name)

    @staticmethod
    def MatchConfiguration(*args, **kwargs):
        kwargs["existing_match_behavior"] = flat.ExistingMatchBehavior.ContinueAndSpawn
        return flat.MatchConfiguration(*args, **kwargs)


def _settle(mm):
    """The match is already running, so no kickoff is coming: the server has the spawn
    request once start_match returns, and launches the bots on its own. A short pause
    lets it take the request before this script disconnects. The Hub then checks the
    cars in the match itself.

    (This used to wait for the kickoff on a daemon thread, given up after 20 s. That
    thread was still printing when Python shut down, which made Python abort and
    report a failure while the bots were already playing.)"""
    time.sleep(SETTLE_S)
    print("[online] spawn request sent; the match was already running", flush=True)


_start_server_ourselves = start_match.start_server_ourselves


def _start_server_and_see_match(server_path):
    """A server started just now has not seen the running match yet, and would load
    a new one instead of spawning into it. Give it a few seconds of game packets."""
    from rlbot.utils.gateway import find_server_process
    from rlbot.utils.os_detector import RLBOT_SERVER_NAME

    existing, existing_port = find_server_process(RLBOT_SERVER_NAME)
    was_up = existing is not None and start_match.server_listening(existing_port)
    port = _start_server_ourselves(server_path)
    if not was_up:
        print(f"[online] new RLBotServer: letting it see the match for {SEE_MATCH_S}s", flush=True)
        time.sleep(SEE_MATCH_S)
    return port


start_match.flat = _Flat()
start_match.wait_for_match = _settle
start_match.start_server_ourselves = _start_server_and_see_match

if __name__ == "__main__":
    start_match.main()
