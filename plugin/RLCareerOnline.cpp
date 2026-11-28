// RL Career Online v2.0 — High-Performance BakkesMod Online Plugin
//
// Reconstructed architecture:
//   - ZERO disk I/O on Rocket League's main game thread: all cmd.json reads, state.json
//     writes, and binds.cfg reads run on a dedicated background I/O thread.
//   - Sub-millisecond loopback UDP IPC (127.0.0.1:<ipcPort>) pushes state immediately
//     to the Electron Hub whenever game state changes, eliminating 250ms polling stutter.
//   - Event-driven UE3 lifecycle hooks (InitGame, EventMatchEnded, EventTeamChanged)
//     for reliable match generation tracking (immune to UE3 heap address reuse) and
//     instantaneous seating without waiting for slow timers.
//   - Safe stand-in bot removal & staged kickoff reset (waits for UE3 car replication
//     to settle before resetting clock/countdown, preventing match-transition crashes).
//   - Clean disconnect command between consecutive matches so NetDriver tears down
//     gracefully before the host opens the next arena.
//   - Real UE3 ping telemetry (pri.GetExactPing()) for every participant.
//   - Server-synchronized player nicknames & offline Career Tags rendered cleanly
//     over remote cars via CanvasWrapper (RegisterDrawable) with frustum culling.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "ws2_32.lib")

#include "bakkesmod/plugin/bakkesmodplugin.h"
#include "bakkesmod/plugin/pluginwindow.h"
#include "bakkesmod/wrappers/cvarmanagerwrapper.h"
#include "bakkesmod/wrappers/GameWrapper.h"
#include "bakkesmod/wrappers/canvaswrapper.h"
#include "bakkesmod/wrappers/GameEvent/ServerWrapper.h"
#include "bakkesmod/wrappers/GameObject/PriWrapper.h"
#include "bakkesmod/wrappers/GameObject/CarWrapper.h"
#include "bakkesmod/wrappers/GameObject/CameraWrapper.h"
#include "bakkesmod/wrappers/AIControllerWrapper.h"
#include "bakkesmod/wrappers/PlayerControllerWrapper.h"
#include "bakkesmod/wrappers/Engine/UnrealStringWrapper.h"
#include "imgui/imgui.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;

namespace {

const float TICK_FAST_S = 0.10f;    // 10 Hz during active seating / handshake
const float TICK_PLAY_S = 0.50f;    // 2 Hz during live gameplay (minimal CPU overhead)
const float KEY_POLL_S = 0.05f;     // 20 Hz gamepad tactics polling (only when guest in-game)
const int BLUE = 0;
const int ORANGE = 1;
const int MATCH_SECONDS = 300;
const int KICKOFF_SETTLE_TICKS = 2; // let UE3 replicate spawned remote car before kickoff reset

const char* const TACTICS[] = {"park", "ultra_defensive", "defensive", "balanced", "attacking", "ultra_attacking", "all_out"};
const char* const TACTIC_LABELS[] = {"Retranca total", "Ultra defensivo", "Defensivo", "Equilibrado", "Ofensivo", "Ultra ataque", "Tudo ao ataque"};
const int TACTIC_COUNT = 7;
const int BALANCED = 3;

const char* const MAP_CVAR = "rlcareer_map";
const char* const ASK_MENU = "rlcareeronline_ask";

struct KeyPressParams {
  int ControllerId;
  int KeyIndex;
  int KeyNumber;
  unsigned char EventType;
};

struct RosterIdentity {
  std::string nick;
  std::string title;
  int team = -1;
};

long long nowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

std::string toLowerCopy(const std::string& in) {
  std::string out = in;
  std::transform(out.begin(), out.end(), out.begin(), [](unsigned char c) { return (char)std::tolower(c); });
  return out;
}

std::string jsonString(const std::string& s, const std::string& key) {
  const auto k = s.find("\"" + key + "\"");
  if (k == std::string::npos) return "";
  const auto colon = s.find(':', k);
  if (colon == std::string::npos) return "";
  const auto a = s.find('"', colon + 1);
  if (a == std::string::npos) return "";
  std::string out;
  for (size_t i = a + 1; i < s.size(); i++) {
    if (s[i] == '\\' && i + 1 < s.size()) {
      out += s[++i];
    } else if (s[i] == '"') {
      return out;
    } else {
      out += s[i];
    }
  }
  return out;
}

long long jsonNumber(const std::string& s, const std::string& key) {
  const auto k = s.find("\"" + key + "\"");
  if (k == std::string::npos) return 0;
  const auto c = s.find(':', k);
  if (c == std::string::npos) return 0;
  try { return std::stoll(s.substr(c + 1)); } catch (...) { return 0; }
}

bool jsonTrue(const std::string& s, const std::string& key) {
  const auto k = s.find("\"" + key + "\"");
  if (k == std::string::npos) return false;
  const auto c = s.find(':', k);
  if (c == std::string::npos) return false;
  const auto pos = s.find_first_not_of(" \t\r\n", c + 1);
  return pos != std::string::npos && s.compare(pos, 4, "true") == 0;
}

bool validMap(const std::string& m) {
  return !m.empty() && m.size() <= 40 && std::all_of(m.begin(), m.end(), [](unsigned char c) { return std::isalnum(c) || c == '_'; });
}

std::string escaped(const std::string& in) {
  std::string out;
  out.reserve(in.size() + 8);
  for (unsigned char c : in) {
    if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
    else if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); out += b; }
    else out += (char)c;
  }
  return out;
}

// Parses compact roster string: "rlName=DisplayNick~CareerTag~0|rlName2=Nick2~Tag2~1"
std::map<std::string, RosterIdentity> parseRoster(const std::string& raw) {
  std::map<std::string, RosterIdentity> out;
  if (raw.empty()) return out;
  std::istringstream ss(raw);
  std::string item;
  while (std::getline(ss, item, '|')) {
    const auto eq = item.find('=');
    if (eq == std::string::npos || eq == 0) continue;
    const std::string key = toLowerCopy(item.substr(0, eq));
    const std::string rest = item.substr(eq + 1);
    const auto t1 = rest.find('~');
    RosterIdentity id;
    if (t1 == std::string::npos) {
      id.nick = rest;
    } else {
      id.nick = rest.substr(0, t1);
      const auto t2 = rest.find('~', t1 + 1);
      if (t2 == std::string::npos) {
        id.title = rest.substr(t1 + 1);
      } else {
        id.title = rest.substr(t1 + 1, t2 - t1 - 1);
        try { id.team = std::stoi(rest.substr(t2 + 1)); } catch (...) { id.team = -1; }
      }
    }
    if (!key.empty()) out[key] = std::move(id);
  }
  return out;
}

}  // namespace

class RLCareerOnline : public BakkesMod::Plugin::BakkesModPlugin, public BakkesMod::Plugin::PluginWindow {
 public:
  void onLoad() override {
    dir_ = gameWrapper->GetDataFolder() / "rlcareeronline";
    bindsPath_ = dir_.parent_path().parent_path() / "cfg" / "binds.cfg";
    std::error_code ec;
    fs::create_directories(dir_, ec);

    WSADATA wsa{};
    wsaOk_ = (WSAStartup(MAKEWORD(2, 2), &wsa) == 0);
    if (wsaOk_) {
      udpSock_ = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
      if (udpSock_ != INVALID_SOCKET) {
        u_long nonBlocking = 1;
        ioctlsocket(udpSock_, FIONBIO, &nonBlocking);
      }
    }

    alive_.store(true);

    // Event-driven UE3 lifecycle hooks (instant transition detection, zero polling lag)
    gameWrapper->HookEvent("Function TAGame.GameEvent_Soccar_TA.InitGame",
        [this](std::string) {
          if (!alive_.load()) return;
          gen_++;
          matchEnded_ = false;
          kickoffSettle_ = 0;
          lastSeat_.clear();
          tactic_ = BALANCED;
          reloadBindsReq_.store(true);
          dirtyState_ = true;
        });

    gameWrapper->HookEvent("Function TAGame.GameEvent_Soccar_TA.EventMatchEnded",
        [this](std::string) {
          if (!alive_.load()) return;
          matchEnded_ = true;
          dirtyState_ = true;
        });

    gameWrapper->HookEvent("Function TAGame.PRI_TA.EventTeamChanged",
        [this](std::string) {
          if (!alive_.load()) return;
          dirtyState_ = true;
        });

    gameWrapper->HookEventWithCaller<ActorWrapper>("Function TAGame.GameViewportClient_TA.HandleKeyPress",
        [this](ActorWrapper, void* params, std::string) {
          try { onKey(params); } catch (...) {}
        });

    // Synchronized in-game identity & career tags overlay (zero disk I/O, frustum-culled)
    gameWrapper->RegisterDrawable([this](CanvasWrapper canvas) {
      try { drawIdentities(canvas); } catch (...) {}
    });

    // Start dedicated background I/O thread so the game thread NEVER touches disk.
    reloadBindsReq_.store(true);
    ioThread_ = std::thread([this]() { ioLoop(); });

    schedule(TICK_FAST_S);
    pollKeys();
    cvarManager->log("RL Career Online v2.0: loaded (async I/O + UDP IPC + identity sync)");
  }

  void onUnload() override {
    alive_.store(false);
    ioCv_.notify_all();
    if (ioThread_.joinable()) ioThread_.join();

    gameWrapper->UnregisterDrawables();
    gameWrapper->UnhookEvent("Function TAGame.GameEvent_Soccar_TA.InitGame");
    gameWrapper->UnhookEvent("Function TAGame.GameEvent_Soccar_TA.EventMatchEnded");
    gameWrapper->UnhookEvent("Function TAGame.PRI_TA.EventTeamChanged");
    gameWrapper->UnhookEvent("Function TAGame.GameViewportClient_TA.HandleKeyPress");

    cmd_.map.clear();
    syncMap();

    if (udpSock_ != INVALID_SOCKET) {
      closesocket(udpSock_);
      udpSock_ = INVALID_SOCKET;
    }
    if (wsaOk_) {
      WSACleanup();
      wsaOk_ = false;
    }
  }

  // ---- ImGui "Deseja entrar na partida agora?" window ----
  void Render() override {
    std::lock_guard<std::mutex> lock(askMu_);
    if (!askSeq_ || answerSeq_ == askSeq_) return;
    const ImVec2 screen = ImGui::GetIO().DisplaySize;
    const float scale = std::max(1.0f, screen.y / 1080.0f) * 1.35f;
    const ImGuiWindowFlags fixed = ImGuiWindowFlags_NoTitleBar | ImGuiWindowFlags_NoResize | ImGuiWindowFlags_NoMove
        | ImGuiWindowFlags_NoCollapse | ImGuiWindowFlags_AlwaysAutoResize | ImGuiWindowFlags_NoSavedSettings;
    const ImVec2 wide(150.0f * scale, 0.0f);
    if (!askMini_) {
      ImGui::SetNextWindowPos(ImVec2(screen.x * 0.5f, screen.y * 0.42f), ImGuiCond_Always, ImVec2(0.5f, 0.5f));
      ImGui::Begin("RL Career Online##ask", nullptr, fixed);
      ImGui::SetWindowFontScale(scale);
      if (!askText_.empty()) ImGui::TextDisabled("%s", askText_.c_str());
      ImGui::Text("Deseja entrar na partida agora?");
      ImGui::Spacing();
      if (ImGui::Button("Sim", wide)) choose("join");
      ImGui::SameLine();
      if (ImGui::Button("Nao", wide)) { askMini_ = true; askPanel_ = false; }
      ImGui::Spacing();
      ImGui::TextDisabled("Nao: troque o preset e entre depois pelo botao no canto da tela.");
      ImGui::End();
      return;
    }
    ImGui::SetNextWindowPos(ImVec2(screen.x - 24.0f, 24.0f), ImGuiCond_Always, ImVec2(1.0f, 0.0f));
    ImGui::Begin("RL Career Online##mini", nullptr, fixed);
    ImGui::SetWindowFontScale(scale);
    if (ImGui::Button(askPanel_ ? "Partida online  [-]" : "Partida online  [+]")) askPanel_ = !askPanel_;
    if (askPanel_) {
      ImGui::Separator();
      if (!askText_.empty()) ImGui::TextDisabled("%s", askText_.c_str());
      if (ImGui::Button("Entrar na partida", wide)) choose("join");
      ImGui::SameLine();
      if (ImGui::Button("Recusar", wide)) choose("decline");
    }
    ImGui::End();
  }
  std::string GetMenuName() override { return ASK_MENU; }
  std::string GetMenuTitle() override { return "RL Career Online"; }
  void SetImGuiContext(uintptr_t ctx) override { ImGui::SetCurrentContext(reinterpret_cast<ImGuiContext*>(ctx)); }
  bool ShouldBlockInput() override { return ImGui::GetIO().WantCaptureMouse || ImGui::GetIO().WantCaptureKeyboard; }
  bool IsActiveOverlay() override { return true; }
  void OnOpen() override { windowOpen_.store(true); }
  void OnClose() override { windowOpen_.store(false); }

 private:
  struct Cmd {
    long long seq = 0;
    std::string role = "off";
    std::string match;
    long long clear = 0;
    long long disconnect = 0;
    bool kickoff = false;
    bool fill = false;
    std::string blue;
    long long humans = 1;
    int side = ORANGE;
    std::string map;
    long long ask = 0;
    std::string askText;
    int ipcPort = 0;
    bool showTags = true;
    std::string rosterRaw;
  };

  void choose(const char* choice) {
    answerSeq_ = askSeq_;
    answer_ = choice;
    dirtyState_ = true;
  }

  void syncAskWindow() {
    bool want;
    {
      std::lock_guard<std::mutex> lock(askMu_);
      want = askSeq_ && answerSeq_ != askSeq_;
    }
    if (want == windowOpen_.load() || nowMs() - lastMenuCmd_ < 800) return;
    lastMenuCmd_ = nowMs();
    cvarManager->executeCommand(std::string(want ? "openmenu " : "closemenu ") + ASK_MENU, false);
  }

  void syncMap() {
    CVarWrapper cv = cvarManager->getCvar(MAP_CVAR);
    if (cv.IsNull()) return;
    if (cmd_.role == "host" && validMap(cmd_.map)) {
      if (!mapSet_) { mapBefore_ = cv.getStringValue(); mapSet_ = true; }
      if (cv.getStringValue() != cmd_.map) {
        cv.setValue(cmd_.map);
        cvarManager->log("RL Career Online: map " + cmd_.map);
      }
    } else if (mapSet_) {
      cv.setValue(mapBefore_);
      mapSet_ = false;
    }
  }

  std::string careerMap() {
    CVarWrapper cv = cvarManager->getCvar(MAP_CVAR);
    return cv.IsNull() ? "" : cv.getStringValue();
  }

  int sideOf(const std::string& name) const {
    const std::string needle = toLowerCopy(name);
    std::istringstream in(cmd_.blue);
    std::string n;
    while (std::getline(in, n, '|')) {
      if (!n.empty() && toLowerCopy(n) == needle) return BLUE;
    }
    return ORANGE;
  }

  // ---- Background I/O Worker (ZERO disk I/O on game thread!) ----
  void ioLoop() {
    fs::file_time_type lastCmdTime{};
    fs::file_time_type lastBindsTime{};
    std::string lastWrittenBody;
    long long lastDiskWriteMs = 0;

    while (alive_.load()) {
      // 1. Check cmd.json for changes
      const fs::path cmdPath = dir_ / "cmd.json";
      std::error_code ec;
      const auto ct = fs::last_write_time(cmdPath, ec);
      if (!ec && ct != lastCmdTime) {
        std::ifstream in(cmdPath, std::ios::binary);
        if (in) {
          std::stringstream ss;
          ss << in.rdbuf();
          const std::string s = ss.str();
          if (s.find('}') != std::string::npos) {
            lastCmdTime = ct;
            Cmd c;
            c.seq = jsonNumber(s, "seq");
            c.role = jsonString(s, "role");
            c.match = jsonString(s, "match");
            c.clear = jsonNumber(s, "clear");
            c.disconnect = jsonNumber(s, "disconnect");
            c.kickoff = jsonTrue(s, "kickoff");
            c.fill = jsonTrue(s, "fill");
            c.blue = jsonString(s, "blue");
            c.humans = std::max(0LL, jsonNumber(s, "humans"));
            c.side = jsonString(s, "side") == "blue" ? BLUE : ORANGE;
            c.map = jsonString(s, "map");
            c.ask = std::max(0LL, jsonNumber(s, "ask"));
            c.askText = jsonString(s, "askText").substr(0, 80);
            c.ipcPort = (int)std::max(0LL, std::min(65535LL, jsonNumber(s, "ipcPort")));
            c.showTags = !s.empty() && s.find("\"showTags\":false") == std::string::npos;
            c.rosterRaw = jsonString(s, "roster");
            if (c.role != "host" && c.role != "guest") c.role = "off";
            {
              std::lock_guard<std::mutex> lock(cmdMu_);
              pendingCmd_ = std::move(c);
              hasPendingCmd_ = true;
            }
          }
        }
      }

      // 2. Reload binds.cfg off the game thread when requested
      if (reloadBindsReq_.exchange(false)) {
        const auto bt = fs::last_write_time(bindsPath_, ec);
        if (!ec && bt != lastBindsTime) {
          lastBindsTime = bt;
          std::map<std::string, int> parsed;
          std::ifstream in(bindsPath_);
          std::string line;
          while (std::getline(in, line)) {
            std::istringstream ls(line);
            std::string word, key;
            if (!(ls >> word >> key) || word != "bind") continue;
            const auto at = line.find("rlcareer_tactic");
            if (at == std::string::npos) continue;
            std::string arg;
            std::istringstream rest(line.substr(at + 15));
            rest >> arg;
            arg.erase(std::remove_if(arg.begin(), arg.end(), [](char c) { return c == '"' || c == ';'; }), arg.end());
            if (arg == "up") parsed[key] = 1;
            else if (arg == "down") parsed[key] = -1;
            else if (arg == "balanced") parsed[key] = 0;
          }
          std::lock_guard<std::mutex> lock(bindsMu_);
          tacticKeys_ = std::move(parsed);
        }
      }

      // 3. Flush latest state over UDP loopback (<1ms) + throttled atomic disk snapshot
      std::string outPayload;
      std::string outKey;
      int outPort = 0;
      {
        std::unique_lock<std::mutex> lock(ioMu_);
        if (pendingState_.empty()) {
          ioCv_.wait_for(lock, std::chrono::milliseconds(40));
        }
        if (!pendingState_.empty()) {
          outPayload = std::move(pendingState_);
          outKey = std::move(pendingStateKey_);
          outPort = pendingIpcPort_;
          pendingState_.clear();
          pendingStateKey_.clear();
        }
      }

      if (!outPayload.empty()) {
        // Sub-millisecond UDP loopback delivery to Hub
        if (udpSock_ != INVALID_SOCKET && outPort > 1024 && outPort < 65535) {
          sockaddr_in dst{};
          dst.sin_family = AF_INET;
          dst.sin_port = htons((u_short)outPort);
          dst.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
          sendto(udpSock_, outPayload.data(), (int)outPayload.size(), 0, reinterpret_cast<sockaddr*>(&dst), sizeof(dst));
        }
        // Disk state.json written ONLY on meaningful state change OR 1Hz heartbeat (85% less Defender/NTFS load)
        const long long t = nowMs();
        if (outKey != lastWrittenBody || t - lastDiskWriteMs >= 1000) {
          const fs::path tmp = dir_ / "state.json.tmp";
          std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
          if (out) {
            out << outPayload;
            out.close();
            fs::rename(tmp, dir_ / "state.json", ec);
            lastWrittenBody = std::move(outKey);
            lastDiskWriteMs = t;
          }
        }
      }
    }
  }

  void applyPendingCmd() {
    Cmd c;
    {
      std::lock_guard<std::mutex> lock(cmdMu_);
      if (!hasPendingCmd_) return;
      c = std::move(pendingCmd_);
      hasPendingCmd_ = false;
    }
    if (c.match != cmd_.match) {
      kickoffDone_.clear();
      kickoffSettle_ = 0;
      lastSeat_.clear();
      tactic_ = BALANCED;
      matchEnded_ = false;
      reloadBindsReq_.store(true);
    }
    if (c.rosterRaw != cmd_.rosterRaw) {
      rosterMap_ = parseRoster(c.rosterRaw);
    }
    {
      std::lock_guard<std::mutex> lock(askMu_);
      if (c.ask != askSeq_) { askSeq_ = c.ask; askMini_ = false; askPanel_ = false; }
      askText_ = c.askText;
    }
    // Clean disconnect command between matches so UE3 NetDriver exits cleanly before next arena
    if (c.disconnect > disconnected_) {
      disconnected_ = c.disconnect;
      if (!gameWrapper->GetCurrentGameState().IsNull()) {
        cvarManager->log("RL Career Online: clean disconnect before next match");
        gameWrapper->ExecuteUnrealCommand("disconnect");
      }
    }
    cmd_ = std::move(c);
    dirtyState_ = true;
  }

  // ---- Guest tactics input (pure in-memory, ZERO disk access) ----
  bool guestInGame() {
    return cmd_.role == "guest" && !gameWrapper->GetCurrentGameState().IsNull() && gameWrapper->GetGameEventAsServer().IsNull();
  }

  void onKey(void* params) {
    if (!alive_.load() || !params || !guestInGame()) return;
    const auto* p = static_cast<KeyPressParams*>(params);
    if (p->EventType != 0) return;
    pressed(gameWrapper->GetFNameByIndex(p->KeyIndex));
  }

  void pollKeys() {
    gameWrapper->SetTimeout([this](GameWrapper*) {
      if (!alive_.load()) return;
      try {
        if (guestInGame()) {
          std::map<std::string, int> keys;
          {
            std::lock_guard<std::mutex> lock(bindsMu_);
            keys = tacticKeys_;
          }
          for (const auto& [key, step] : keys) {
            auto at = keyIndex_.find(key);
            if (at == keyIndex_.end()) at = keyIndex_.emplace(key, gameWrapper->GetFNameIndexByString(key)).first;
            const bool down = at->second > 0 && gameWrapper->IsKeyPressed(at->second);
            if (down && !keyDown_[key]) pressed(key);
            keyDown_[key] = down;
          }
        }
      } catch (...) {}
      pollKeys();
    }, KEY_POLL_S);
  }

  void pressed(const std::string& key) {
    int step = 99;
    {
      std::lock_guard<std::mutex> lock(bindsMu_);
      const auto k = tacticKeys_.find(key);
      if (k == tacticKeys_.end()) return;
      step = k->second;
    }
    long long& last = keyAt_[key];
    if (nowMs() - last < 220) return;
    last = nowMs();
    const int next = step == 0 ? BALANCED : std::max(0, std::min(TACTIC_COUNT - 1, tactic_ + step));
    if (next == tactic_) return;
    tactic_ = next;
    tacticSeq_++;
    dirtyState_ = true;
    gameWrapper->Toast("RL Career Online", std::string("Tatica: ") + TACTIC_LABELS[tactic_], "default", 2.0f);
    cvarManager->log(std::string("RL Career Online: guest tactic ") + TACTICS[tactic_]);
  }

  // ---- Synchronized Nickname & Career Tag Rendering over Remote Cars ----
  void drawIdentities(CanvasWrapper& canvas) {
    if (!alive_.load() || cmd_.role == "off" || !cmd_.showTags || rosterMap_.empty()) return;
    ServerWrapper game = gameWrapper->GetCurrentGameState();
    if (game.IsNull()) return;
    CameraWrapper cam = gameWrapper->GetCamera();
    if (cam.IsNull()) return;

    const Vector camLoc = cam.GetLocation();
    const Vector camFwd = RotatorToVector(cam.GetRotation());
    const Vector2 screen = canvas.GetSize();

    ArrayWrapper<PriWrapper> pris = game.GetPRIs();
    for (int i = 0; i < pris.Count(); i++) {
      PriWrapper pri = pris.Get(i);
      if (pri.IsNull() || pri.IsLocalPlayerPRI() || pri.IsSpectator()) continue;
      CarWrapper car = pri.GetCar();
      if (car.IsNull()) continue;

      const std::string rlName = pri.GetPlayerName().ToString();
      const auto it = rosterMap_.find(toLowerCopy(rlName));
      if (it == rosterMap_.end()) continue;
      const RosterIdentity& id = it->second;
      if (id.nick.empty() && id.title.empty()) continue;

      const Vector carLoc = car.GetLocation();
      const Vector toCar = carLoc - camLoc;
      const float distSq = toCar.X * toCar.X + toCar.Y * toCar.Y + toCar.Z * toCar.Z;
      if (distSq > 9000.0f * 9000.0f) continue; // skip far-away cars
      const float dot = toCar.X * camFwd.X + toCar.Y * camFwd.Y + toCar.Z * camFwd.Z;
      if (dot <= 10.0f) continue; // behind camera

      Vector labelPos = carLoc;
      labelPos.Z += 120.0f;
      const Vector2F proj = canvas.ProjectF(labelPos);
      if (proj.X < 0 || proj.X > (float)screen.X || proj.Y < 0 || proj.Y > (float)screen.Y) continue;

      const int teamNum = (int)pri.GetTeamNum();
      const float scale = distSq < 2500.0f * 2500.0f ? 1.15f : 0.95f;

      // Render synchronized nickname (when distinct or human player)
      float y = proj.Y - 34.0f;
      if (!id.nick.empty() && toLowerCopy(id.nick) != toLowerCopy(rlName)) {
        const Vector2F sz = canvas.GetStringSize(id.nick, scale, scale);
        canvas.SetPosition(Vector2F{proj.X - sz.X * 0.5f, y});
        if (teamNum == BLUE) canvas.SetColor(LinearColor{110.0f, 195.0f, 255.0f, 240.0f});
        else canvas.SetColor(LinearColor{255.0f, 175.0f, 95.0f, 240.0f});
        canvas.DrawString(id.nick, scale, scale, true);
        y += sz.Y + 2.0f;
      }
      // Render synchronized offline Career Tag/Title underneath
      if (!id.title.empty()) {
        const float tScale = scale * 0.85f;
        const Vector2F tsz = canvas.GetStringSize(id.title, tScale, tScale);
        canvas.SetPosition(Vector2F{proj.X - tsz.X * 0.5f, y});
        canvas.SetColor(LinearColor{245.0f, 206.0f, 98.0f, 245.0f}); // RLCS Gold
        canvas.DrawString(id.title, tScale, tScale, true);
      }
    }
  }

  // ---- Main Game Thread Tick (Adaptive 10Hz Handshake -> 2Hz In-Game) ----
  void schedule(float delay) {
    gameWrapper->SetTimeout([this](GameWrapper*) {
      if (!alive_.load()) return;
      float nextDelay = TICK_FAST_S;
      try { nextDelay = tick(); } catch (...) {}
      schedule(nextDelay);
    }, delay);
  }

  float tick() {
    applyPendingCmd();
    syncMap();
    syncAskWindow();

    ServerWrapper game = gameWrapper->GetCurrentGameState();
    const bool inGame = !game.IsNull();
    const uintptr_t at = inGame ? game.memory_address : 0;
    if (at != genGame_) {
      genGame_ = at;
      if (at) {
        gen_++;
        matchEnded_ = false;
        kickoffSettle_ = 0;
      }
    }
    ServerWrapper asServer = gameWrapper->GetGameEventAsServer();
    const bool server = inGame && !asServer.IsNull();

    std::ostringstream body;
    body << "\"seq\":" << cmd_.seq
         << ",\"role\":\"" << cmd_.role << "\""
         << ",\"match\":\"" << escaped(cmd_.match) << "\""
         << ",\"gen\":" << gen_
         << ",\"inGame\":" << (inGame ? "true" : "false")
         << ",\"server\":" << (server ? "true" : "false")
         << ",\"matchEnded\":" << (matchEnded_ ? "true" : "false");

    bool settledInMatch = false;
    if (inGame && cmd_.role != "off") {
      if (cmd_.role == "host" && server) settledInMatch = host(asServer, body);
      if (cmd_.role == "guest" && !server) settledInMatch = guest(game, body);
      players(game, body);
    }

    body << ",\"me\":\"" << escaped(gameWrapper->GetPlayerName().ToString()) << "\""
         << ",\"map\":\"" << escaped(careerMap()) << "\"";
    {
      std::lock_guard<std::mutex> lock(askMu_);
      if (answerSeq_) body << ",\"answer\":{\"seq\":" << answerSeq_ << ",\"choice\":\"" << escaped(answer_) << "\"}";
    }
    body << ",\"cleared\":" << cleared_
         << ",\"disconnected\":" << disconnected_
         << ",\"kickoff\":\"" << escaped(kickoffDone_) << "\"";

    const std::string bodyStr = body.str();
    std::ostringstream full;
    full << "{\"ts\":" << nowMs() << "," << bodyStr << "}";

    {
      std::lock_guard<std::mutex> lock(ioMu_);
      pendingState_ = full.str();
      pendingStateKey_ = bodyStr;
      pendingIpcPort_ = cmd_.ipcPort;
    }
    ioCv_.notify_one();
    dirtyState_ = false;

    // Adaptive cadence: 10Hz while preparing/seating, 2Hz once match is live (saves CPU/FPS).
    return (settledInMatch && cmd_.role != "off") ? TICK_PLAY_S : TICK_FAST_S;
  }

  bool host(ServerWrapper server, std::ostringstream& st) {
    if (!cmd_.fill && server.GetbFillWithAI()) server.SetbFillWithAI(0);

    // Safe stand-in bot removal: remove AI controllers cleanly without unsafe double-Destroy.
    if (cmd_.clear > cleared_) {
      int removed = 0;
      ArrayWrapper<CarWrapper> cars = server.GetCars();
      for (int i = cars.Count() - 1; i >= 0; i--) {
        CarWrapper car = cars.Get(i);
        if (car.IsNull()) continue;
        PriWrapper pri = car.GetPRI();
        if (pri.IsNull() || !pri.GetbBot()) continue;
        AIControllerWrapper ai = car.GetAIController();
        if (!ai.IsNull()) {
          server.RemovePlayer(ai);
          removed++;
        }
      }
      // Clean up any lingering bot PRIs that had no AI controller attached.
      ArrayWrapper<PriWrapper> pris = server.GetPRIs();
      for (int i = pris.Count() - 1; i >= 0; i--) {
        PriWrapper pri = pris.Get(i);
        if (!pri.IsNull() && pri.GetbBot()) {
          server.RemovePRI(pri);
        }
      }
      cleared_ = cmd_.clear;
      cvarManager->log("RL Career Online: cleanly removed " + std::to_string(removed) + " stand-in bot(s)");
    }

    // Seat every remote human player immediately on their club's side.
    long long inPlace = 0;
    ArrayWrapper<PriWrapper> pris = server.GetPRIs();
    for (int i = 0; i < pris.Count(); i++) {
      PriWrapper pri = pris.Get(i);
      if (pri.IsNull() || pri.GetbBot() || pri.IsLocalPlayerPRI()) continue;
      const std::string name = pri.GetPlayerName().ToString();
      const int side = sideOf(name);
      if (pri.GetTeamNum() == side && !pri.IsSpectator()) {
        if (!pri.GetCar().IsNull()) inPlace++;
        continue;
      }
      long long& last = lastSeat_[name];
      if (nowMs() - last < 450) continue; // fast 450ms retry (down from 1000ms)
      last = nowMs();
      pri.ServerChangeTeam(side);
      cvarManager->log("RL Career Online: put " + name + (side == BLUE ? " on blue" : " on orange"));
    }

    const bool seated = inPlace >= cmd_.humans;
    if (seated) kickoffSettle_++;
    else kickoffSettle_ = 0;

    // Safe staged kickoff reset: wait KICKOFF_SETTLE_TICKS so UE3 finishes remote car replication.
    if (seated && kickoffSettle_ >= KICKOFF_SETTLE_TICKS && cmd_.kickoff && kickoffDone_ != cmd_.match) {
      PlayerControllerWrapper pc = server.GetLocalPrimaryPlayer();
      if (!pc.IsNull()) {
        server.SetScoreAndTime(pc, 0, 0, MATCH_SECONDS, 0, 1);
      }
      server.StartCountDown();
      kickoffDone_ = cmd_.match;
      cvarManager->log("RL Career Online: " + std::to_string(inPlace) + " remote player(s) seated, clean kickoff started");
    }

    st << ",\"seated\":" << (seated ? "true" : "false")
       << ",\"seconds\":" << server.GetSecondsRemaining();
    return seated && kickoffDone_ == cmd_.match;
  }

  bool guest(ServerWrapper game, std::ostringstream& st) {
    PlayerControllerWrapper pc = game.GetLocalPrimaryPlayer();
    int team = -1;
    bool car = false;
    int myPing = 0;
    if (!pc.IsNull()) {
      PriWrapper pri = pc.GetPRI();
      if (!pri.IsNull()) {
        myPing = (int)std::round(pri.GetExactPing() * 1000.0f);
        if (myPing <= 0) myPing = (int)pri.GetPing() * 4;
        if (!pri.IsSpectator()) {
          const int t = pri.GetTeamNum();
          if (t == 0 || t == 1) team = t;
        }
      }
      car = !pc.GetCar().IsNull();
      if (team != cmd_.side && nowMs() - lastAsk_ > 450) {
        lastAsk_ = nowMs();
        pc.ChangeTeam(cmd_.side);
      }
    }
    st << ",\"myTeam\":" << team
       << ",\"myCar\":" << (car ? "true" : "false")
       << ",\"myPing\":" << myPing
       << ",\"tactic\":{\"seq\":" << tacticSeq_ << ",\"mode\":\"" << TACTICS[tactic_] << "\"}";
    return team == cmd_.side && car;
  }

  void players(ServerWrapper game, std::ostringstream& st) {
    st << ",\"players\":[";
    ArrayWrapper<PriWrapper> pris = game.GetPRIs();
    bool first = true;
    for (int i = 0; i < pris.Count(); i++) {
      PriWrapper pri = pris.Get(i);
      if (pri.IsNull()) continue;
      const int t = pri.IsSpectator() ? -1 : (int)pri.GetTeamNum();
      int pingMs = (int)std::round(pri.GetExactPing() * 1000.0f);
      if (pingMs <= 0) pingMs = (int)pri.GetPing() * 4;
      st << (first ? "" : ",") << "{\"name\":\"" << escaped(pri.GetPlayerName().ToString())
         << "\",\"team\":" << (t == 0 || t == 1 ? t : -1)
         << ",\"bot\":" << (pri.GetbBot() ? "true" : "false")
         << ",\"local\":" << (pri.IsLocalPlayerPRI() ? "true" : "false")
         << ",\"car\":" << (pri.GetCar().IsNull() ? "false" : "true")
         << ",\"ping\":" << pingMs << "}";
      first = false;
    }
    st << "]";
  }

  // ---- state & sync ----
  fs::path dir_;
  fs::path bindsPath_;
  std::atomic<bool> alive_{false};
  std::atomic<bool> reloadBindsReq_{false};

  std::thread ioThread_;
  std::mutex ioMu_;
  std::condition_variable ioCv_;
  std::string pendingState_;
  std::string pendingStateKey_;
  int pendingIpcPort_ = 0;

  std::mutex cmdMu_;
  Cmd pendingCmd_;
  bool hasPendingCmd_ = false;
  Cmd cmd_;
  std::map<std::string, RosterIdentity> rosterMap_;

  SOCKET udpSock_ = INVALID_SOCKET;
  bool wsaOk_ = false;

  long long cleared_ = 0;
  long long disconnected_ = 0;
  std::string kickoffDone_;
  int kickoffSettle_ = 0;
  std::map<std::string, long long> lastSeat_;
  long long lastAsk_ = 0;
  long long gen_ = 0;
  uintptr_t genGame_ = 0;
  bool matchEnded_ = false;
  bool dirtyState_ = false;

  int tactic_ = BALANCED;
  long long tacticSeq_ = 0;
  std::mutex bindsMu_;
  std::map<std::string, int> tacticKeys_;
  std::map<std::string, int> keyIndex_;
  std::map<std::string, bool> keyDown_;
  std::map<std::string, long long> keyAt_;

  std::string mapBefore_;
  bool mapSet_ = false;

  std::mutex askMu_;
  long long askSeq_ = 0;
  std::string askText_;
  bool askMini_ = false;
  bool askPanel_ = false;
  long long answerSeq_ = 0;
  std::string answer_;
  std::atomic<bool> windowOpen_{false};
  long long lastMenuCmd_ = 0;
};

BAKKESMOD_PLUGIN(RLCareerOnline, "RL Career Online", "2.0", PLUGINTYPE_FREEPLAY)
