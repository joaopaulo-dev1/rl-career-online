"""RL Career Online v2.1.2 — High-FPS Reliable RLBot v5 bot spawner into a running LAN match.

Usage: python start_online.py <spec.json>

Performance & stability guarantees:
  - Limits ONNX/PyTorch/BLAS per-bot thread pools (OMP_NUM_THREADS=1) so bot processes
    never cause thread-thrashing on 6-core CPUs.
  - Runs RLBotServer (and all inherited child bot processes) at BELOW_NORMAL_PRIORITY_CLASS
    and raises RocketLeague.exe to ABOVE_NORMAL_PRIORITY_CLASS so Rocket League always gets
    top CPU scheduling priority for smooth, high FPS without reducing bot skill.
  - Starts a clean RLBotServer so BridgeHandler cleanly attaches to the running LAN match
    on port 23233 and LaunchManager launches all career bot agents reliably.
"""

import ctypes
import os
import sys
import time

# Prevent every ONNX/PyTorch/BLAS bot process from spawning 6-12 threads each (kills FPS!)
for _var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS", "NUMEXPR_NUM_THREADS", "TORCH_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_var, "1")

sys.path.insert(0, os.environ["RLO_HUB_RLBOT"])

import rlbot.flat as flat  # noqa: E402
import start_match  # noqa: E402

BRIDGE_ATTACH_S = 2.2
SETTLE_DRAIN_S = 2.5

BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000
PROCESS_SET_INFORMATION = 0x0200


def _set_pid_priority(pid, priority_class):
    if sys.platform != "win32" or not pid:
        return False
    try:
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(PROCESS_SET_INFORMATION, False, int(pid))
        if not h:
            return False
        try:
            return bool(k32.SetPriorityClass(h, int(priority_class)))
        finally:
            k32.CloseHandle(h)
    except Exception:
        return False


def _tune_priorities():
    """Put RLBotServer (and its child bots) below normal, and RocketLeague above normal."""
    if sys.platform != "win32":
        return
    try:
        import psutil
        for proc in psutil.process_iter(["pid", "name"]):
            name = (proc.info.get("name") or "").lower()
            if name == "rlbotserver.exe":
                _set_pid_priority(proc.info["pid"], BELOW_NORMAL_PRIORITY_CLASS)
            elif name == "rocketleague.exe":
                _set_pid_priority(proc.info["pid"], ABOVE_NORMAL_PRIORITY_CLASS)
    except Exception:
        # Fallback without psutil: set current process below normal so spawned server inherits it.
        _set_pid_priority(os.getpid(), BELOW_NORMAL_PRIORITY_CLASS)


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
    _tune_priorities()
    print("[online] spawn request sent and bots launching (CPU priorities tuned for FPS)", flush=True)


_orig_start_server = start_match.start_server_ourselves


def _start_server_clean(server_path):
    """Wait until RLBotServer's TCP port is listening and give BridgeHandler enough
    time to attach to Rocket League and read map info before sending ContinueAndSpawn."""
    from rlbot.utils.gateway import find_server_process
    from rlbot.utils.os_detector import RLBOT_SERVER_NAME

    # Ensure this spawner process is BelowNormal so RLBotServer & every child bot inherit it!
    _set_pid_priority(os.getpid(), BELOW_NORMAL_PRIORITY_CLASS)
    existing, existing_port = find_server_process(RLBOT_SERVER_NAME)
    was_up = existing is not None and start_match.server_listening(existing_port)
    port = _orig_start_server(server_path)
    _tune_priorities()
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
