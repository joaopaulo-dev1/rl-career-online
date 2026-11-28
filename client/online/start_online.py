"""RL Career Online v2.0 — Reliable RLBot v5 bot spawner into a running LAN match.

Usage: python start_online.py <spec.json>

Always starts a clean RLBotServer (after the Hub cleans the old process tree with /T)
so BridgeHandler cleanly attaches to the running LAN match on port 23233 and
LaunchManager starts all career bot agents reliably without hanging or freezing.
"""

import os
import sys
import time

sys.path.insert(0, os.environ["RLO_HUB_RLBOT"])

import rlbot.flat as flat  # noqa: E402
import start_match  # noqa: E402

BRIDGE_ATTACH_S = 2.2
SETTLE_DRAIN_S = 2.5


class _Flat:
    """Force ContinueAndSpawn so bots inject directly into the running LAN match."""

    def __getattr__(self, name):
        return getattr(flat, name)

    @staticmethod
    def MatchConfiguration(*args, **kwargs):
        kwargs["existing_match_behavior"] = flat.ExistingMatchBehavior.ContinueAndSpawn
        return flat.MatchConfiguration(*args, **kwargs)


def _settle_and_drain(mm):
    """Give RLBotServer time to launch all bot processes while draining incoming
    FlatBuffers messages so the outbound queue never overflows."""
    deadline = time.monotonic() + SETTLE_DRAIN_S
    iface = getattr(mm, "rlbot_interface", None)
    while time.monotonic() < deadline:
        try:
            if iface is not None and hasattr(iface, "handle_incoming_messages"):
                iface.handle_incoming_messages(blocking=False)
        except Exception:
            pass
        time.sleep(0.05)
    print("[online] spawn request sent and bots launching", flush=True)


_orig_start_server = start_match.start_server_ourselves


def _start_server_clean(server_path):
    """Wait until RLBotServer's TCP port is listening and give BridgeHandler enough
    time to attach to Rocket League and read map info before sending ContinueAndSpawn."""
    from rlbot.utils.gateway import find_server_process
    from rlbot.utils.os_detector import RLBOT_SERVER_NAME

    existing, existing_port = find_server_process(RLBOT_SERVER_NAME)
    was_up = existing is not None and start_match.server_listening(existing_port)
    port = _orig_start_server(server_path)
    if not was_up:
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and not start_match.server_listening(port):
            time.sleep(0.1)
        print(f"[online] fresh RLBotServer on port {port}: waiting {BRIDGE_ATTACH_S}s for match bridge", flush=True)
        time.sleep(BRIDGE_ATTACH_S)
    return port


start_match.flat = _Flat()
start_match.wait_for_match = _settle_and_drain
start_match.start_server_ourselves = _start_server_clean

if __name__ == "__main__":
    start_match.main()
