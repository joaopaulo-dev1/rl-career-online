"""RL Career Online v2.0 — Fast RLBot v5 bot pre-warmer, injector & clean stopper.

Modes:
  python start_online.py <spec.json>       Spawn career bots into running LAN match (fast, no 8s fixed sleeps)
  python start_online.py --prewarm <exe>   Ensure RLBotServer.exe is already running & listening before match opens
  python start_online.py --stop            Gracefully stop current bots without killing RLBotServer (zero leaks)
"""

import os
import sys
import time
from pathlib import Path

sys.path.insert(0, os.environ["RLO_HUB_RLBOT"])

import rlbot.flat as flat  # noqa: E402
import start_match  # noqa: E402

NEW_SERVER_BRIDGE_POLL_S = 1.2
DRAIN_MS = 0.6


class _Flat:
    """Force ContinueAndSpawn so bots inject directly into the running LAN match."""

    def __getattr__(self, name):
        return getattr(flat, name)

    @staticmethod
    def MatchConfiguration(*args, **kwargs):
        kwargs["existing_match_behavior"] = flat.ExistingMatchBehavior.ContinueAndSpawn
        return flat.MatchConfiguration(*args, **kwargs)


def _settle_fast(mm):
    """Drain RLBotServer messages briefly after ContinueAndSpawn so the outbound
    FlatBuffers queue never overflows, then return cleanly so the Hub verifies cars."""
    deadline = time.monotonic() + DRAIN_MS
    iface = getattr(mm, "rlbot_interface", None)
    while time.monotonic() < deadline:
        try:
            if iface is not None and hasattr(iface, "handle_incoming_messages"):
                iface.handle_incoming_messages(blocking=False)
        except Exception:
            pass
        time.sleep(0.05)
    print("[online] spawn request acknowledged; returning cleanly", flush=True)


_orig_start_server = start_match.start_server_ourselves


def _start_server_fast(server_path):
    """Reuse an already pre-warmed RLBotServer whenever possible; if a fresh server
    had to be launched, wait only until its TCP port accepts connections plus a short
    bridge handshake margin (instead of a blind 5-second sleep)."""
    from rlbot.utils.gateway import find_server_process
    from rlbot.utils.os_detector import RLBOT_SERVER_NAME

    existing, existing_port = find_server_process(RLBOT_SERVER_NAME)
    was_up = existing is not None and start_match.server_listening(existing_port)
    port = _orig_start_server(server_path)
    if not was_up:
        # Poll actively until TCP port is accepting connections
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline and not start_match.server_listening(port):
            time.sleep(0.1)
        # Brief margin for BridgeHandler to attach to Rocket League's port 23233
        time.sleep(NEW_SERVER_BRIDGE_POLL_S)
        print(f"[online] fresh RLBotServer ready on port {port}", flush=True)
    else:
        print(f"[online] reused warm RLBotServer on port {port}", flush=True)
    return port


def _prewarm(server_exe: str) -> int:
    server_path = Path(server_exe)
    if not server_path.exists():
        print(f"[online] prewarm skipped: missing {server_path}", flush=True)
        return 1
    port = _orig_start_server(server_path)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline and not start_match.server_listening(port):
        time.sleep(0.1)
    print(f"[online] prewarm complete on port {port}", flush=True)
    return 0


def _stop_bots() -> int:
    """Ask the running RLBotServer to stop active bot processes cleanly without
    force-killing the server (keeps server warm for Game N+1 with zero orphan bots)."""
    from rlbot.managers import MatchManager
    from rlbot.utils.gateway import find_server_process
    from rlbot.utils.os_detector import RLBOT_SERVER_NAME

    existing, existing_port = find_server_process(RLBOT_SERVER_NAME)
    if existing is None or not start_match.server_listening(existing_port):
        return 0
    mm = MatchManager()
    try:
        mm.connect(wants_match_communications=False, wants_ball_predictions=False, close_between_matches=False, rlbot_server_port=existing_port)
        mm.stop_match(shutdown_server=False)
        time.sleep(0.25)
        print("[online] bots stopped cleanly via RLBotServer", flush=True)
    except Exception as exc:
        print(f"[online] clean bot stop fallback: {exc}", flush=True)
    finally:
        try:
            mm.disconnect()
        except Exception:
            pass
    return 0


start_match.flat = _Flat()
start_match.wait_for_match = _settle_fast
start_match.start_server_ourselves = _start_server_fast

if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "--prewarm":
        sys.exit(_prewarm(sys.argv[2]))
    if len(sys.argv) >= 2 and sys.argv[1] == "--stop":
        sys.exit(_stop_bots())
    start_match.main()
