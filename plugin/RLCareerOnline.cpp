// RL Career Online: seats the players of an online scrim and readies the match.
//
// The RL Career Hub's own plugin creates the LAN match and keeps score; this one only
// does what that plugin cannot do for a two-PC match:
//   host  - turns off the game's bot autofill, takes out the stand-in bots on request
//           (before the career bots come in), keeps every remote player on his side
//           (orange, but blue for the friends playing for the host's club, by name),
//           and restarts the kickoff and clock once all of them are seated;
//   guest - asks for his side (orange; blue for a friend playing for the host's club)
//           and reports which side it is on, and takes his
//           tactics buttons: the career plugin only takes them in a match this PC
//           runs (IsInGame), so on the guest it ignores them. The Hub sends the choice
//           to the host, where his bots read it.
//   map   - host: the game's map (the RLCS rotation the Hub picks), set in the career
//           plugin's rlcareer_map before it creates the match, and its own value put
//           back once the Hub is done.
//   ask   - before an Online tab scrim, any side: a window in the game asks "Deseja
//           entrar na partida agora?". "Nao" leaves a small button in a corner that opens
//           and closes the choice again ("Entrar na partida" / "Recusar"), so the player
//           can change his car preset first. The answer goes back to the Hub.
//
// The Hub talks to it through two files in <BakkesMod data>/rlcareeronline/:
//   cmd.json   (Hub -> plugin) {"seq":n,"role":"host"|"guest"|"off","match":"id","clear":n,"kickoff":true,"fill":false,
//                               "blue":"name|name","humans":n,"map":"upk" (host), "side":"blue"|"orange" (guest),
//                               "ask":n,"askText":"..." (0: no question)}
//   state.json (plugin -> Hub) what the plugin sees, written a few times a second, with
//              this PC's player name ("me"), the career plugin's map and the answer.
// No console commands are added, so the RCON allowlist is untouched.

#include "bakkesmod/plugin/bakkesmodplugin.h"
#include "bakkesmod/plugin/pluginwindow.h"
#include "bakkesmod/wrappers/cvarmanagerwrapper.h"
#include "bakkesmod/wrappers/GameWrapper.h"
#include "bakkesmod/wrappers/GameEvent/ServerWrapper.h"
#include "bakkesmod/wrappers/GameObject/PriWrapper.h"
#include "bakkesmod/wrappers/GameObject/CarWrapper.h"
#include "bakkesmod/wrappers/AIControllerWrapper.h"
#include "bakkesmod/wrappers/PlayerControllerWrapper.h"
#include "bakkesmod/wrappers/Engine/UnrealStringWrapper.h"
#include "imgui/imgui.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <mutex>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <map>
#include <sstream>
#include <string>

namespace fs = std::filesystem;

namespace {

const float TICK_S = 0.25f;
const float KEY_POLL_S = 0.03f;  // how often the guest's tactics keys are polled
const int BLUE = 0;
const int ORANGE = 1;
const int MATCH_SECONDS = 300;

// The career plugin's tactics, in its order: its buttons move one step up or down.
const char* const TACTICS[] = {"park", "ultra_defensive", "defensive", "balanced", "attacking", "ultra_attacking", "all_out"};
const char* const TACTIC_LABELS[] = {"Retranca total", "Ultra defensivo", "Defensivo", "Equilibrado", "Ofensivo", "Ultra ataque", "Tudo ao ataque"};
const int TACTIC_COUNT = 7;
const int BALANCED = 3;

// GameViewportClient_TA.HandleKeyPress's parameters.
struct KeyPressParams {
  int ControllerId;
  int KeyIndex;   // the key's FName
  int KeyNumber;
  unsigned char EventType;  // 0: pressed
};

long long nowMs() {
  using namespace std::chrono;
  return duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count();
}

// The few values cmd.json carries; the Hub writes it, so a tiny reader is enough.
std::string jsonString(const std::string& s, const std::string& key) {
  const auto k = s.find("\"" + key + "\"");
  if (k == std::string::npos) return "";
  const auto a = s.find('"', s.find(':', k) + 1);
  if (a == std::string::npos) return "";
  const auto b = s.find('"', a + 1);
  return b == std::string::npos ? "" : s.substr(a + 1, b - a - 1);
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
  return c != std::string::npos && s.compare(s.find_first_not_of(" \t\r\n", c + 1), 4, "true") == 0;
}

// A map's package name, as the Hub sends it (e.g. UtopiaStadium_Dusk_P).
bool validMap(const std::string& m) {
  return !m.empty() && m.size() <= 40 && std::all_of(m.begin(), m.end(), [](unsigned char c) { return std::isalnum(c) || c == '_'; });
}

const char* const MAP_CVAR = "rlcareer_map";
const char* const ASK_MENU = "rlcareeronline_ask";

std::string escaped(const std::string& in) {
  std::string out;
  for (unsigned char c : in) {
    if (c == '"' || c == '\\') { out += '\\'; out += (char)c; }
    else if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); out += b; }
    else out += (char)c;
  }
  return out;
}

}  // namespace

class RLCareerOnline : public BakkesMod::Plugin::BakkesModPlugin, public BakkesMod::Plugin::PluginWindow {
 public:
  void onLoad() override {
    dir_ = gameWrapper->GetDataFolder() / "rlcareeronline";
    std::error_code ec;
    fs::create_directories(dir_, ec);
    alive_ = true;
    gameWrapper->HookEventWithCaller<ActorWrapper>("Function TAGame.GameViewportClient_TA.HandleKeyPress",
        [this](ActorWrapper, void* params, std::string) {
          try { onKey(params); } catch (...) { /* never take the game down */ }
        });
    schedule();
    pollKeys();
    readBinds();
    cvarManager->log("RL Career Online: loaded");
  }

  void onUnload() override {
    alive_ = false;
    gameWrapper->UnhookEvent("Function TAGame.GameViewportClient_TA.HandleKeyPress");
    cmd_.map.clear();
    syncMap();  // the career plugin keeps its own map
  }

  // ---- the "go into the match now?" window (BakkesMod draws it with ImGui) ----
  // Render runs on the render thread; the question and the answer are shared with
  // tick() under askMu_.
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
    // "Nao": the small button in the top right corner; it opens and closes the choice.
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
  bool IsActiveOverlay() override { return true; }  // clickable: BakkesMod shows the cursor
  void OnOpen() override { windowOpen_ = true; }
  void OnClose() override { windowOpen_ = false; }

 private:
  // askMu_ held.
  void choose(const char* choice) {
    answerSeq_ = askSeq_;
    answer_ = choice;
  }

  // The window is open while a question waits for its answer (the game or BakkesMod may
  // close it, e.g. with Esc: it comes back).
  void syncAskWindow() {
    bool want;
    {
      std::lock_guard<std::mutex> lock(askMu_);
      want = askSeq_ && answerSeq_ != askSeq_;
    }
    if (want == windowOpen_.load() || nowMs() - lastMenuCmd_ < 1000) return;
    lastMenuCmd_ = nowMs();
    cvarManager->executeCommand(std::string(want ? "openmenu " : "closemenu ") + ASK_MENU, false);
  }

  // Host: the career plugin's map for the match the Hub creates; its own value comes
  // back when the Hub stops asking for one.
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

  struct Cmd {
    long long seq = 0;
    std::string role = "off";
    std::string match;
    long long clear = 0;
    bool kickoff = false;
    bool fill = false;  // keep the game's autofill (a match of the game's own bots)
    std::string blue;   // host: '|' separated names of the remote players who play blue
    long long humans = 1;  // host: how many remote players the match waits for
    int side = ORANGE;  // guest: the side he plays
    std::string map;    // host: the map the career plugin creates the match on ('' : its own)
    long long ask = 0;  // a question waiting in the game (0: none)
    std::string askText;
  };

  // Host: the side a remote player belongs on.
  int sideOf(const std::string& name) const {
    std::istringstream in(cmd_.blue);
    std::string n;
    while (std::getline(in, n, '|')) if (!n.empty() && n == name) return BLUE;
    return ORANGE;
  }

  fs::path dir_;
  bool alive_ = false;
  Cmd cmd_;
  fs::file_time_type cmdTime_{};
  long long cleared_ = 0;          // last "clear" request carried out
  std::string kickoffDone_;        // match id whose kickoff was restarted
  std::map<std::string, long long> lastSeat_;  // player -> last time we moved him
  long long lastAsk_ = 0;          // guest: last time it asked for orange
  long long gen_ = 0;              // counts the matches seen, so the Hub can tell a new one
  uintptr_t genGame_ = 0;          // the match gen_ counts now (0: none)
  int tactic_ = BALANCED;          // guest: his side's tactic in this match
  long long tacticSeq_ = 0;        // guest: counts his changes, so the Hub sees each one
  std::map<std::string, int> tacticKeys_;  // key -> +1 up, -1 down, 0 balanced (binds.cfg)
  fs::file_time_type bindsTime_{};
  // The map the career plugin had before the Hub set one.
  std::string mapBefore_;
  bool mapSet_ = false;
  // The question in the game: the one shown, how it is shown, and the answer.
  std::mutex askMu_;
  long long askSeq_ = 0;
  std::string askText_;
  bool askMini_ = false;    // "Nao": only the small button
  bool askPanel_ = false;   // the choice open under it
  long long answerSeq_ = 0;
  std::string answer_;
  std::atomic<bool> windowOpen_{false};
  long long lastMenuCmd_ = 0;

  // The keys bound to the career plugin's tactics command, as BakkesMod's binds.cfg has
  // them: bind <Key> "...; rlcareer_tactic up|down|balanced".
  void readBinds() {
    const fs::path f = dir_.parent_path().parent_path() / "cfg" / "binds.cfg";
    std::error_code ec;
    const auto t = fs::last_write_time(f, ec);
    if (ec || t == bindsTime_) return;
    bindsTime_ = t;
    tacticKeys_.clear();
    std::ifstream in(f);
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
      if (arg == "up") tacticKeys_[key] = 1;
      else if (arg == "down") tacticKeys_[key] = -1;
      else if (arg == "balanced") tacticKeys_[key] = 0;
    }
    cvarManager->log("RL Career Online: " + std::to_string(tacticKeys_.size()) + " tactics key(s) in binds.cfg");
  }

  // A guest in a match another PC hosts: the same test tick() uses for his state.
  bool guestInGame() {
    return cmd_.role == "guest" && !gameWrapper->GetCurrentGameState().IsNull() && gameWrapper->GetGameEventAsServer().IsNull();
  }

  void onKey(void* params) {
    if (!alive_ || !params || !guestInGame()) return;
    const auto* p = static_cast<KeyPressParams*>(params);
    if (p->EventType != 0) return;
    readBinds();
    pressed(gameWrapper->GetFNameByIndex(p->KeyIndex));
  }

  // The tactics keys are also polled: the key hook may not see a gamepad's buttons, and
  // polling may miss a short tap. A press counts once, whichever sees it first.
  std::map<std::string, int> keyIndex_;     // key -> its FName index
  std::map<std::string, bool> keyDown_;     // key -> down at the last poll
  std::map<std::string, long long> keyAt_;  // key -> when its last press counted

  void pollKeys() {
    gameWrapper->SetTimeout([this](GameWrapper*) {
      if (!alive_) return;
      try {
        if (guestInGame()) {
          for (const auto& [key, step] : tacticKeys_) {
            auto at = keyIndex_.find(key);
            if (at == keyIndex_.end()) at = keyIndex_.emplace(key, gameWrapper->GetFNameIndexByString(key)).first;
            const bool down = at->second > 0 && gameWrapper->IsKeyPressed(at->second);
            if (down && !keyDown_[key]) pressed(key);
            keyDown_[key] = down;
          }
        }
      } catch (...) { /* never take the game down */ }
      pollKeys();
    }, KEY_POLL_S);
  }

  void pressed(const std::string& key) {
    const auto k = tacticKeys_.find(key);
    if (k == tacticKeys_.end()) return;
    long long& last = keyAt_[key];
    if (nowMs() - last < 250) return;
    last = nowMs();
    const int next = k->second == 0 ? BALANCED : std::max(0, std::min(TACTIC_COUNT - 1, tactic_ + k->second));
    if (next == tactic_) return;
    tactic_ = next;
    tacticSeq_++;
    gameWrapper->Toast("RL Career Online", std::string("Tatica: ") + TACTIC_LABELS[tactic_], "default", 2.0f);
    cvarManager->log(std::string("RL Career Online: guest tactic ") + TACTICS[tactic_]);
  }

  void schedule() {
    gameWrapper->SetTimeout([this](GameWrapper*) {
      if (!alive_) return;
      try { tick(); } catch (...) { /* never take the game down */ }
      schedule();
    }, TICK_S);
  }

  void readCmd() {
    const fs::path f = dir_ / "cmd.json";
    std::error_code ec;
    const auto t = fs::last_write_time(f, ec);
    if (ec || t == cmdTime_) return;
    std::ifstream in(f, std::ios::binary);
    if (!in) return;
    std::stringstream ss;
    ss << in.rdbuf();
    const std::string s = ss.str();
    if (s.find('}') == std::string::npos) return;  // half written: read it next tick
    cmdTime_ = t;
    Cmd c;
    c.seq = jsonNumber(s, "seq");
    c.role = jsonString(s, "role");
    c.match = jsonString(s, "match");
    c.clear = jsonNumber(s, "clear");
    c.kickoff = jsonTrue(s, "kickoff");
    c.fill = jsonTrue(s, "fill");
    c.blue = jsonString(s, "blue");
    c.humans = std::max(0LL, jsonNumber(s, "humans"));  // 0: no one comes (a match against bots)
    c.side = jsonString(s, "side") == "blue" ? BLUE : ORANGE;
    c.map = jsonString(s, "map");
    c.ask = std::max(0LL, jsonNumber(s, "ask"));
    c.askText = jsonString(s, "askText").substr(0, 80);
    if (c.role != "host" && c.role != "guest") c.role = "off";
    if (c.match != cmd_.match) { kickoffDone_.clear(); lastSeat_.clear(); tactic_ = BALANCED; }
    {
      std::lock_guard<std::mutex> lock(askMu_);
      if (c.ask != askSeq_) { askSeq_ = c.ask; askMini_ = false; askPanel_ = false; }
      askText_ = c.askText;
    }
    cmd_ = c;
  }

  void tick() {
    readCmd();
    syncMap();
    syncAskWindow();
    std::ostringstream st;
    st << "{\"ts\":" << nowMs() << ",\"seq\":" << cmd_.seq << ",\"role\":\"" << cmd_.role
       << "\",\"match\":\"" << escaped(cmd_.match) << "\"";

    ServerWrapper game = gameWrapper->GetCurrentGameState();
    const bool inGame = !game.IsNull();
    // A new match: what the Hub saw of the last one says nothing about this one.
    const uintptr_t at = inGame ? game.memory_address : 0;
    if (at != genGame_) { genGame_ = at; if (at) gen_++; }
    ServerWrapper asServer = gameWrapper->GetGameEventAsServer();
    const bool server = inGame && !asServer.IsNull();
    st << ",\"gen\":" << gen_ << ",\"inGame\":" << (inGame ? "true" : "false") << ",\"server\":" << (server ? "true" : "false");

    if (inGame && cmd_.role != "off") {
      if (cmd_.role == "host" && server) host(asServer, st);
      if (cmd_.role == "guest" && !server) guest(game, st);
      players(game, st);
    }
    st << ",\"me\":\"" << escaped(gameWrapper->GetPlayerName().ToString()) << "\"";
    st << ",\"map\":\"" << escaped(careerMap()) << "\"";
    {
      std::lock_guard<std::mutex> lock(askMu_);
      if (answerSeq_) st << ",\"answer\":{\"seq\":" << answerSeq_ << ",\"choice\":\"" << escaped(answer_) << "\"}";
    }
    st << ",\"cleared\":" << cleared_ << ",\"kickoff\":\"" << escaped(kickoffDone_) << "\"}";
    write(st.str());
  }

  void host(ServerWrapper server, std::ostringstream& st) {
    // Career bots come and go only when the Hub says so: no autofill, no bot replaced by a
    // joiner. A match of the game's own bots (no career bots) keeps the autofill.
    if (!cmd_.fill && server.GetbFillWithAI()) server.SetbFillWithAI(0);

    if (cmd_.clear > cleared_) {
      int removed = 0;
      ArrayWrapper<CarWrapper> cars = server.GetCars();
      for (int i = cars.Count() - 1; i >= 0; i--) {
        CarWrapper car = cars.Get(i);
        if (car.IsNull()) continue;
        PriWrapper pri = car.GetPRI();
        if (pri.IsNull() || !pri.GetbBot()) continue;
        AIControllerWrapper ai = car.GetAIController();
        if (!ai.IsNull()) server.RemovePlayer(ai);
        car.Destroy();
        removed++;
      }
      ArrayWrapper<PriWrapper> pris = server.GetPRIs();
      for (int i = pris.Count() - 1; i >= 0; i--) {
        PriWrapper pri = pris.Get(i);
        if (!pri.IsNull() && pri.GetbBot()) server.RemovePRI(pri);
      }
      cleared_ = cmd_.clear;
      cvarManager->log("RL Career Online: took out " + std::to_string(removed) + " stand-in bot(s)");
    }

    // Every remote player on his club's side: orange (the guest's club), or blue for
    // the friends playing for the host's club.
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
      if (nowMs() - last < 1000) continue;
      last = nowMs();
      pri.ServerChangeTeam(side);
      cvarManager->log("RL Career Online: put " + name + (side == BLUE ? " on blue" : " on orange"));
    }
    const bool seated = inPlace >= cmd_.humans;

    // The guest is in: a clean kickoff with the full clock, as a match that starts now.
    if (seated && cmd_.kickoff && kickoffDone_ != cmd_.match) {
      PlayerControllerWrapper pc = server.GetLocalPrimaryPlayer();
      if (!pc.IsNull()) server.SetScoreAndTime(pc, 0, 0, MATCH_SECONDS, 0, 1);
      server.ResetPlayers();
      server.StartCountDown();
      kickoffDone_ = cmd_.match;
      cvarManager->log("RL Career Online: " + std::to_string(inPlace) + " remote player(s) seated, kickoff restarted");
    }
    st << ",\"seated\":" << (seated ? "true" : "false");
  }

  void guest(ServerWrapper game, std::ostringstream& st) {
    PlayerControllerWrapper pc = game.GetLocalPrimaryPlayer();
    int team = -1;
    bool car = false;
    if (!pc.IsNull()) {
      PriWrapper pri = pc.GetPRI();
      if (!pri.IsNull() && !pri.IsSpectator()) {
        const int t = pri.GetTeamNum();
        if (t == 0 || t == 1) team = t;
      }
      car = !pc.GetCar().IsNull();
      if (team != cmd_.side && nowMs() - lastAsk_ > 1000) {
        lastAsk_ = nowMs();
        pc.ChangeTeam(cmd_.side);
      }
    }
    st << ",\"myTeam\":" << team << ",\"myCar\":" << (car ? "true" : "false")
       << ",\"tactic\":{\"seq\":" << tacticSeq_ << ",\"mode\":\"" << TACTICS[tactic_] << "\"}";
  }

  void players(ServerWrapper game, std::ostringstream& st) {
    st << ",\"players\":[";
    ArrayWrapper<PriWrapper> pris = game.GetPRIs();
    bool first = true;
    for (int i = 0; i < pris.Count(); i++) {
      PriWrapper pri = pris.Get(i);
      if (pri.IsNull()) continue;
      const int t = pri.IsSpectator() ? -1 : (int)pri.GetTeamNum();
      st << (first ? "" : ",") << "{\"name\":\"" << escaped(pri.GetPlayerName().ToString())
         << "\",\"team\":" << (t == 0 || t == 1 ? t : -1)
         << ",\"bot\":" << (pri.GetbBot() ? "true" : "false")
         << ",\"local\":" << (pri.IsLocalPlayerPRI() ? "true" : "false")
         << ",\"car\":" << (pri.GetCar().IsNull() ? "false" : "true") << "}";
      first = false;
    }
    st << "]";
  }

  void write(const std::string& s) {
    const fs::path tmp = dir_ / "state.json.tmp";
    {
      std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
      if (!out) return;
      out << s;
    }
    std::error_code ec;
    fs::rename(tmp, dir_ / "state.json", ec);
  }
};

BAKKESMOD_PLUGIN(RLCareerOnline, "RL Career Online", "1.1", PLUGINTYPE_FREEPLAY)
