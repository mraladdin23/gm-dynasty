// ─────────────────────────────────────────────────────────
//  Dynasty Locker Room — Salary Cap Module
//  Only shown for leagues tagged as "salary" type
//  Firebase: gmd/salaryCap/{leagueKey}/settings
//            gmd/salaryCap/{leagueKey}/rosters
//
//  Settings:
//    cap         — total cap (any number, formatted smartly)
//    minSalary   — minimum player salary
//    irCapPct    — how much IR salaries count toward cap (0-100%)
//    taxiCapPct  — how much taxi salaries count toward cap (0-100%)
//    holdouts    — boolean, allow holdout flags
//    contracts   — boolean, track contract years
// ─────────────────────────────────────────────────────────

const DLRSalaryCap = (() => {

  let _leagueKey  = null;
  let _storageKey = null;
  let _leagueId   = null;
  let _platform   = "sleeper";
  let _season     = null;
  let _platformLeagueKey = null;
  let _isCommish  = false;
  let _settings   = null;
  let _rosterData = null;  // from Sleeper
  let _salaryData = null;  // from Firebase: { username: { players: [...] } }
  let _players    = {};    // slim player map
  let _initToken  = 0;
  let _viewMode   = "overview";
  let _selectedTeam = null;   // username string, null = all teams
  let _topPaidPos   = "ALL";  // position filter for top paid

  // Transaction auto-tracking
  let _txMonitorInterval = null;
  let _lastTxProcessed   = 0;  // timestamp of last processed tx batch

  const DEFAULT_SETTINGS = {
    cap:             300000000,
    minSalary:       100000,
    irCapPct:        75,
    taxiCapPct:      0,
    holdouts:        true,
    contracts:       false,
    faabMultiplier:  100000,   // $1 FAAB = $100,000 salary by default
    autoTrack:       true,     // auto-apply salary on waiver/FA adds
    taxiYears:       3,        // max years a player can remain on taxi squad
  };

  const POS_COLOR = {
    QB:"#b89ffe", RB:"#18e07a", WR:"#00d4ff",
    TE:"#ffc94d", K:"#9ca3af", DEF:"#9ca3af"
  };

  // ── Smart money formatter ─────────────────────────────────
  function _fmtMoney(v) {
    if (!v && v !== 0) return "—";
    const abs = Math.abs(v);
    const sign = v < 0 ? "-" : "";
    if (abs >= 1_000_000_000) return `${sign}$${(abs/1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000)     return `${sign}$${(abs/1_000_000).toFixed(abs % 1_000_000 === 0 ? 0 : 1)}M`;
    if (abs >= 1_000)         return `${sign}$${(abs/1_000).toFixed(abs % 1_000 === 0 ? 0 : 0)}K`;
    return `${sign}$${abs.toLocaleString()}`;
  }

  // ── Init ──────────────────────────────────────────────────
  async function init(leagueKey, leagueId, isCommish, franchiseId, platform, season, platformLeagueKey) {
    _leagueKey  = leagueKey;
    _leagueId   = leagueId;
    _isCommish  = !!isCommish;
    _platform   = platform || "sleeper";
    _season     = season   || new Date().getFullYear().toString();
    _platformLeagueKey = platformLeagueKey || null;
    // Always use leagueKey as the storage key — franchiseId is the oldest league
    // in a dynasty chain and has no relationship to where auction/salary data lives.
    // Using franchiseId caused saves to go to a different Firebase path than reads.
    _storageKey = leagueKey;
    _settings   = null;
    _salaryData = null;
    _rosterData = null;
    _viewMode     = "overview";
    _selectedTeam = null;
    _topPaidPos   = "ALL";
    _initToken++;
    const token = _initToken;

    const el = document.getElementById("dtab-salary");
    if (!el) return;
    el.innerHTML = _loadingHTML("Loading salary data…");

    try {
      [_settings, _salaryData] = await Promise.all([
        _loadSettings(_storageKey),
        _loadSalaryData(_storageKey)
      ]);
      if (token !== _initToken) return;

      // Restore last-processed tx timestamp from Firebase.
      // If nothing is stored yet (first deploy), default to NOW so we don't
      // reprocess historical transactions and overwrite existing salary data.
      try {
        const tsSnap = await GMD.child(`salaryCap/${_storageKey}/lastTxProcessed`).once("value");
        _lastTxProcessed = tsSnap.val() || Date.now();
        // Persist the default so subsequent loads don't reprocess either
        if (!tsSnap.val()) {
          GMD.child(`salaryCap/${_storageKey}/lastTxProcessed`).set(_lastTxProcessed).catch(() => {});
        }
      } catch(e) { _lastTxProcessed = Date.now(); }

      _players = DLRPlayers.all();
      if (Object.keys(_players).length < 100) _players = await DLRPlayers.load();
      if (token !== _initToken) return;

      // Load roster data — platform-aware, normalized to same shape
      _rosterData = await _loadRosterData();
      if (token !== _initToken) return;

      _render();
      _startTxMonitor();

      // Heal any auction wins that were claimed before the salary module was loaded.
      // Runs silently — only writes missing entries, never overwrites existing ones.
      reconcileAuctionWins(leagueKey).catch(() => {});
    } catch(e) {
      if (token !== _initToken) return;
      el.innerHTML = _errorHTML("Could not load salary data: " + e.message);
    }
  }

  // ── Platform-aware roster loader ──────────────────────────
  // Returns: [{ roster_id, username, teamName, players[], reserve[], taxi[] }]
  // roster_id is the stable team identifier used as salary key
  async function _loadRosterData() {
    if (!_leagueId) return [];

    if (_platform === "sleeper") {
      const [rosters, users] = await Promise.all([
        SleeperAPI.getRosters(_leagueId),
        SleeperAPI.getLeagueUsers(_leagueId)
      ]);
      const userMap = {};
      (users||[]).forEach(u => { userMap[u.user_id] = u; });
      return (rosters||[]).map(r => {
        const u = userMap[r.owner_id] || {};
        return {
          roster_id: r.roster_id,
          ownerId:   r.owner_id,
          username:  (u.username || u.user_id || `team_${r.roster_id}`).toLowerCase(),
          teamName:  u.metadata?.team_name || u.display_name || u.username || `Team ${r.roster_id}`,
          avatar:    u.avatar || null,
          players:   r.players  || [],
          reserve:   r.reserve  || [],
          taxi:      r.taxi     || [],
          wins:      r.settings?.wins   || 0,
          losses:    r.settings?.losses || 0
        };
      });
    }

    if (_platform === "mfl") {
      const bundle = await MFLAPI.getLeagueBundle(_leagueId, _season);
      const teams    = MFLAPI.getTeams(bundle);
      const standings = MFLAPI.getStandingsMap(bundle);
      return teams.map(t => {
        const players  = MFLAPI.getRoster(bundle, t.id);
        const s        = standings[t.id] || {};
        const username = (t.name || `team_${t.id}`).toLowerCase().replace(/[^a-z0-9]/g, "_");
        return {
          roster_id: t.id,
          ownerId:   t.id,
          username,
          teamName:  t.name || `Team ${t.id}`,
          avatar:    null,
          players:   players.filter(p => p.status !== "IR" && p.status !== "TAXI").map(p => `mfl_${p.id}`),
          reserve:   players.filter(p => p.status === "IR").map(p => `mfl_${p.id}`),
          taxi:      players.filter(p => p.status === "TAXI").map(p => `mfl_${p.id}`),
          wins:      s.wins   || 0,
          losses:    s.losses || 0
        };
      });
    }

    if (_platform === "yahoo") {
      const key    = _platformLeagueKey || `nfl.l.${_leagueId}`;
      const bundle = await YahooAPI.getLeagueBundle(key);
      const teams    = bundle.teams    || [];
      const rosters  = bundle.rosters  || [];
      const standings = bundle.standings || [];
      const standMap = {};
      standings.forEach(s => { standMap[String(s.teamId || s.team_id)] = s; });
      const rosterMap = {};
      rosters.forEach(r => { rosterMap[String(r.teamId || r.team_id)] = r.players || []; });
      return teams.map(t => {
        const tid     = String(t.id);
        const s       = standMap[tid] || {};
        const username = (t.name || `team_${tid}`).toLowerCase().replace(/[^a-z0-9]/g, "_");
        return {
          roster_id: tid,
          ownerId:   tid,
          username,
          teamName:  t.name || `Team ${tid}`,
          avatar:    null,
          players:   rosterMap[tid] || [],
          reserve:   [],
          taxi:      [],
          wins:      s.wins   || 0,
          losses:    s.losses || 0
        };
      });
    }

    return [];
  }

  function reset() {
    _leagueKey  = null;
    _salaryData = null;
    _rosterData = null;
    _settings   = null;
    _initToken++;
    _stopTxMonitor();
  }

  // ── Transaction monitor ───────────────────────────────────
  function _startTxMonitor() {
    _stopTxMonitor();
    if (!_leagueId || !(_settings?.autoTrack)) return;
    _txMonitorInterval = setInterval(_checkTransactions, 5 * 60 * 1000);
    _checkTransactions();
  }

  function _stopTxMonitor() {
    if (_txMonitorInterval) { clearInterval(_txMonitorInterval); _txMonitorInterval = null; }
  }

  async function _checkTransactions() {
    if (!_leagueId || !_salaryData || !_settings?.autoTrack) return;
    try {
      const normalized = await _fetchNormalizedTransactions();
      const newTx = normalized.filter(tx => tx.ts > _lastTxProcessed);
      if (!newTx.length) return;

      let changed = false;
      for (const tx of newTx) {
        if (_applyNormalizedTransaction(tx)) changed = true;
      }

      const maxTs = Math.max(...newTx.map(tx => tx.ts));
      if (maxTs > _lastTxProcessed) {
        _lastTxProcessed = maxTs;
        GMD.child(`salaryCap/${_storageKey}/lastTxProcessed`).set(_lastTxProcessed).catch(() => {});
      }

      if (changed) {
        await _saveSalaryData();
        _renderView();
      }
    } catch(e) {
      console.warn("[Salary] Transaction check failed:", e.message);
    }
  }

  // Returns normalized transactions: [{ type, ts, adds, drops, faabBid }]
  // adds/drops: { playerId: teamKey } where teamKey matches roster username
  async function _fetchNormalizedTransactions() {
    const rosterMap = {};  // rosterId/teamId → username
    (_rosterData || []).forEach(r => { rosterMap[String(r.roster_id)] = r.username; });

    if (_platform === "sleeper") {
      // Fetch last 3 weeks of Sleeper transactions
      const stateRes = await fetch("https://api.sleeper.app/v1/state/nfl").catch(() => null);
      const week = stateRes?.ok ? (await stateRes.json()).week || 1 : 1;
      const weeks = Array.from({ length: Math.min(week, 3) }, (_, i) => week - i);
      const arrays = await Promise.all(weeks.map(w =>
        fetch(`https://api.sleeper.app/v1/league/${_leagueId}/transactions/${w}`)
          .then(r => r.ok ? r.json() : []).catch(() => [])
      ));
      return arrays.flat().filter(tx => tx?.status === "complete").map(tx => {
        const adds = {}, drops = {};
        Object.entries(tx.adds  || {}).forEach(([pid, rid]) => { if (rosterMap[String(rid)]) adds[pid]  = rosterMap[String(rid)]; });
        Object.entries(tx.drops || {}).forEach(([pid, rid]) => { if (rosterMap[String(rid)]) drops[pid] = rosterMap[String(rid)]; });
        return {
          type:    tx.type === "trade" ? "trade" : tx.type === "waiver" ? "waiver" : "free_agent",
          ts:      tx.created || tx.status_updated || 0,
          adds,
          drops,
          faabBid: tx.settings?.waiver_bid ?? 0
        };
      });
    }

    if (_platform === "mfl") {
      const bundle = await MFLAPI.getLeagueBundle(_leagueId, _season);
      const raw = bundle?.transactions?.transactions?.transaction;
      if (!raw) return [];
      const arr = Array.isArray(raw) ? raw : [raw];
      return arr.map(tx => {
        const ts    = Number(tx.timestamp || 0) * 1000;
        const adds  = {}, drops = {};
        // MFL format: "playerId|franchiseId,playerId|franchiseId"
        function parsePairs(str, dest) {
          if (!str) return;
          str.split(",").forEach(part => {
            const [pid, fid] = part.split("|");
            if (pid && fid && rosterMap[fid]) dest[`mfl_${pid}`] = rosterMap[fid];
          });
        }
        parsePairs(tx.transaction, adds);
        parsePairs(tx.dropped,     drops);
        const type = tx.type === "TRADE" ? "trade"
          : (tx.type === "BBID_WAIVER" || tx.type === "AUCTION_WON") ? "waiver"
          : "free_agent";
        return { type, ts, adds, drops, faabBid: Number(tx.bid || 0) };
      });
    }

    if (_platform === "yahoo") {
      const key    = _platformLeagueKey || `nfl.l.${_leagueId}`;
      const bundle = await YahooAPI.getLeagueBundle(key);
      return (bundle.transactions || []).map(tx => {
        const adds = {}, drops = {};
        const tid  = String(tx.teamId || tx.team_id || "");
        if (tx.description && rosterMap[tid]) {
          tx.description.split(",").forEach(part => {
            const p = part.trim();
            const pid = `yahoo_${p.replace(/^[+\-~]/, "")}`;
            if (p.startsWith("+") || p.startsWith("~")) adds[pid]  = rosterMap[tid];
            if (p.startsWith("-"))                       drops[pid] = rosterMap[tid];
          });
        }
        const type = tx.type === "trade" ? "trade" : tx.type === "waiver" ? "waiver" : "free_agent";
        return { type, ts: Number(tx.timestamp || 0) * 1000, adds, drops, faabBid: 0 };
      });
    }

    return [];
  }

  // Apply a single normalized transaction — returns true if salary data changed
  function _applyNormalizedTransaction(tx) {
    const { type, adds, drops, faabBid } = tx;
    let changed = false;
    const mult   = _settings?.faabMultiplier ?? DEFAULT_SETTINGS.faabMultiplier;
    const minSal = _settings?.minSalary      ?? DEFAULT_SETTINGS.minSalary;

    if (type === "waiver" || type === "free_agent") {
      // Drops first — clear salary when player is cut
      for (const [playerId, username] of Object.entries(drops)) {
        changed = _clearPlayerSalary(username, playerId) || changed;
      }
      // Adds — set salary based on FAAB bid × multiplier
      for (const [playerId, username] of Object.entries(adds)) {
        if (_getPlayerSalary(username, playerId)) continue; // don't overwrite existing
        const salary = type === "waiver" && faabBid > 0
          ? Math.max(Math.round(faabBid * mult), minSal)
          : minSal;
        changed = _setPlayerSalary(username, playerId, salary) || changed;
      }
    } else if (type === "trade") {
      // Build movements: playerId → { from, to }
      const moves = {};
      Object.entries(drops).forEach(([pid, username]) => {
        moves[pid] = moves[pid] || {};
        moves[pid].from = username;
      });
      Object.entries(adds).forEach(([pid, username]) => {
        moves[pid] = moves[pid] || {};
        moves[pid].to = username;
      });
      for (const [playerId, { from, to }] of Object.entries(moves)) {
        if (from && to && from !== to) {
          const salary = _getPlayerSalary(from, playerId);
          if (salary) {
            _clearPlayerSalary(from, playerId);
            _setPlayerSalary(to, playerId, salary);
            changed = true;
          }
        }
      }
    }
    return changed;
  }

  // ── Salary data helpers ───────────────────────────────────
  function _getPlayerSalary(username, playerId) {
    const entry = (_salaryData[username]?.players || [])
      .find(p => String(p.playerId) === String(playerId));
    return entry?.salary || 0;
  }

  function _setPlayerSalary(username, playerId, salary) {
    if (!_salaryData[username]) _salaryData[username] = { players: [] };
    const players = _salaryData[username].players || [];
    const idx = players.findIndex(p => String(p.playerId) === String(playerId));
    const entry = {
      playerId:   String(playerId),
      salary:     Math.round(salary),
      years:      1,
      holdout:    false,
      autoAdded:  true
    };
    if (idx >= 0) players[idx] = { ...players[idx], ...entry };
    else players.push(entry);
    _salaryData[username].players = players;
    return true;
  }

  function _clearPlayerSalary(username, playerId) {
    if (!_salaryData[username]?.players) return false;
    const before = _salaryData[username].players.length;
    _salaryData[username].players = _salaryData[username].players
      .filter(p => String(p.playerId) !== String(playerId));
    return _salaryData[username].players.length !== before;
  }

  // ── Firebase — all use SDK refs to avoid 401 auth issues ──
  async function _loadSettings(leagueKey) {
    try {
      const data = await GMDB.getSalarySettings(leagueKey);
      return { ...DEFAULT_SETTINGS, ...(data || {}) };
    } catch(e) { return { ...DEFAULT_SETTINGS }; }
  }

  async function _loadSalaryData(leagueKey) {
    try {
      return await GMDB.getSalaryRosters(leagueKey) || {};
    } catch(e) { return {}; }
  }

  async function _saveSettings(settings) {
    await GMDB.saveSalarySettings(_storageKey, settings);
    _settings = settings;
  }

  async function _saveSalaryData() {
    await GMDB.saveSalaryRosters(_storageKey, _salaryData);
  }

  // ── Main render ───────────────────────────────────────────
  function _render() {
    const el = document.getElementById("dtab-salary");
    if (!el) return;

    el.innerHTML = `
      <div class="sal-toolbar">
        <div class="sal-view-tabs">
          <button class="sal-tab ${_viewMode==="overview" ?"sal-tab--active":""}" onclick="DLRSalaryCap.setView('overview')">Overview</button>
          <button class="sal-tab ${_viewMode==="roster"  ?"sal-tab--active":""}" onclick="DLRSalaryCap.setView('roster')">Rosters</button>
          <button class="sal-tab ${_viewMode==="toppaid" ?"sal-tab--active":""}" onclick="DLRSalaryCap.setView('toppaid')">Top Paid</button>
          ${_isCommish ? `
            <button class="sal-tab ${_viewMode==="bulk"    ?"sal-tab--active":""}" onclick="DLRSalaryCap.setView('bulk')">📤 Bulk Upload</button>
            <button class="sal-tab ${_viewMode==="settings"?"sal-tab--active":""}" onclick="DLRSalaryCap.setView('settings')">⚙ Settings</button>
          ` : ""}
        </div>
        <div class="sal-cap-badge">
          <span class="sal-cap-label">Cap</span>
          <span class="sal-cap-val">${_fmtMoney(_settings.cap)}</span>
        </div>
      </div>
      <div id="sal-content"></div>`;

    _renderView();
  }

  function setView(mode) {
    _viewMode = mode;
    document.querySelectorAll(".sal-tab").forEach(t => {
      const matches = t.getAttribute("onclick")?.includes(`'${mode}'`);
      t.classList.toggle("sal-tab--active", !!matches);
    });
    _renderView();
  }

  function _renderView() {
    const el = document.getElementById("sal-content");
    if (!el) return;
    if (_viewMode === "overview")  _renderOverview(el);
    if (_viewMode === "roster")    _renderRosters(el);
    if (_viewMode === "toppaid")   _renderTopPaid(el);
    if (_viewMode === "caproom")   _renderCapRoom(el);
    if (_viewMode === "bulk")      _renderBulkUpload(el);
    if (_viewMode === "settings")  _renderSettings(el);
  }

  function setPos(pos) {
    _topPaidPos = pos || "ALL";
    _renderView();
  }

  function selectTeam(username) {
    _selectedTeam = username || null;
    _renderView();
  }

  // ── Player helpers ────────────────────────────────────────
  function _playerName(pid) {
    const p = _players[pid] || {};
    const fn = p.fn || p.first_name || "";
    const ln = p.ln || p.last_name  || "";
    return fn ? `${fn} ${ln}` : pid;
  }
  function _playerPos(pid) {
    const p = _players[pid] || {};
    return (p.pos || p.fantasy_positions?.[0] || p.position || "—").toUpperCase();
  }
  function _playerTeam(pid) {
    return (_players[pid]?.team || _players[pid]?.team || "FA");
  }

  // ── Salary map ────────────────────────────────────────────
  function _getTeamSalaryMap() {
    const map = {};
    Object.entries(_salaryData || {}).forEach(([username, td]) => {
      map[username] = {};
      (td.players || []).forEach(p => {
        if (p.playerId) map[username][p.playerId] = p;
      });
    });
    return map;
  }
  // Alias used by CSV template and getCapData
  const _getSalaryMap = _getTeamSalaryMap;

  function _calcCapSpent(team, salaryMap) {
    const sm   = salaryMap[team.username] || {};
    const irSet = new Set(team.reserve);
    const txSet = new Set(team.taxi);
    const irPct = (_settings.irCapPct   ?? DEFAULT_SETTINGS.irCapPct)   / 100;
    const txPct = (_settings.taxiCapPct ?? DEFAULT_SETTINGS.taxiCapPct) / 100;
    let spent = 0;
    // Deduplicate — Sleeper's roster.players already includes every reserve
    // and taxi player, so without the Set each IR/taxi player was counted
    // twice (e.g. IR at 75% became 150%). MFL rosters don't overlap, so the
    // Set is a no-op there.
    const allPids = new Set([...(team.players||[]), ...(team.reserve||[]), ...(team.taxi||[])]);
    allPids.forEach(pid => {
      const entry = sm[pid] || {};
      const sal   = entry.salary || 0;
      if (irSet.has(pid))      spent += sal * irPct;
      else if (txSet.has(pid)) spent += sal * txPct;
      else                     spent += sal;
    });
    return Math.round(spent);
  }

  // ── Overview — salary breakdown per team ──────────────────
  function _renderOverview(el) {
    if (!_rosterData?.length) {
      el.innerHTML = `<div class="sal-empty">No roster data.</div>`; return;
    }
    const salaryMap = _getTeamSalaryMap();
    const POS = ["QB","RB","WR","TE","K"];
    const irPct  = (_settings.irCapPct   ?? 75) / 100;
    const txPct  = (_settings.taxiCapPct ?? 0)  / 100;

    const teams = [..._rosterData].map(t => {
      const sm    = salaryMap[t.username] || {};
      const irSet = new Set(t.reserve || []);
      const txSet = new Set(t.taxi    || []);
      const seen  = new Set();
      const byPos = {};
      POS.forEach(p => { byPos[p] = 0; });
      byPos["OTHER"] = 0;
      let capSpent = 0;

      // Deduplicate — players array already includes reserve/taxi in Sleeper
      const allPids = [...new Set([...(t.players||[]), ...(t.reserve||[]), ...(t.taxi||[])])];
      allPids.forEach(pid => {
        if (seen.has(pid)) return; seen.add(pid);
        const rawSal = sm[pid]?.salary || 0;
        // Apply cap percentage based on slot
        const effectiveSal = irSet.has(pid) ? rawSal * irPct
                           : txSet.has(pid) ? rawSal * txPct
                           : rawSal;
        const pos = _playerPos(pid);
        const grp = POS.includes(pos) ? pos : "OTHER";
        byPos[grp] += effectiveSal;
        capSpent   += effectiveSal;
      });
      capSpent = Math.round(capSpent);
      return { ...t, byPos, capSpent };
    }).sort((a, b) => b.capSpent - a.capSpent);

    const posColors = { QB:"#b89ffe", RB:"#18e07a", WR:"#00d4ff", TE:"#ffc94d", K:"#f97316", OTHER:"#6b7280" };
    const cap = _settings.cap || 0;

    el.innerHTML = `
      ${irPct < 1 || txPct < 1 ? `<div class="sal-cap-note dim" style="font-size:.75rem;margin-bottom:var(--space-3)">
        IR counts at ${Math.round(irPct*100)}% · Taxi counts at ${Math.round(txPct*100)}% of salary toward cap
      </div>` : ""}
      <div class="sal-overview-grid">
        ${teams.map(t => {
          const avail   = cap - t.capSpent;
          const usedPct = cap > 0 ? Math.min(100, t.capSpent / cap * 100) : 0;
          const capColor = usedPct >= 95 ? "var(--color-red)" : usedPct >= 80 ? "var(--color-gold)" : "var(--color-green)";

          const segments = [...POS, "OTHER"].map(pos => {
            const pct = cap > 0 ? (t.byPos[pos] / cap * 100) : 0;
            return pct > 0.3 ? `<div class="sal-ov-seg" style="width:${pct.toFixed(1)}%;background:${posColors[pos]}" title="${pos}: ${_fmtMoney(Math.round(t.byPos[pos]))}"></div>` : "";
          }).join("");
          const availPct = Math.max(0, 100 - usedPct);
          const segAvail = availPct > 0.3 ? `<div class="sal-ov-seg" style="width:${availPct.toFixed(1)}%;background:rgba(255,255,255,.07)"></div>` : "";

          return `
            <div class="sal-ov-card" onclick="DLRSalaryCap.selectTeam('${t.username}');DLRSalaryCap.setView('roster')">
              <div class="sal-ov-header">
                <div class="sal-ov-name">${_esc(t.teamName)}</div>
                <div class="sal-ov-total" style="color:${capColor}">${_fmtMoney(t.capSpent)}</div>
              </div>
              <div class="sal-ov-bar">${segments}${segAvail}</div>
              <div class="sal-ov-meta">
                <span class="${avail<0?"sal-ov-over":"sal-ov-avail"}">${avail<0?"−":""}${_fmtMoney(Math.abs(avail))} ${avail<0?"over cap":"available"}</span>
                <div class="sal-ov-pos-row">
                  ${[...POS,"OTHER"].filter(p => t.byPos[p] > 0).map(p =>
                    `<span class="sal-ov-pos-pill" style="color:${posColors[p]}">${p} ${_fmtMoney(Math.round(t.byPos[p]))}</span>`
                  ).join("")}
                </div>
              </div>
            </div>`;
        }).join("")}
      </div>
      <div class="sal-ov-legend">
        ${[...POS,"OTHER"].map(p => `<span><span class="sal-ov-dot" style="background:${posColors[p]}"></span>${p}</span>`).join("")}
        <span><span class="sal-ov-dot" style="background:rgba(255,255,255,.1)"></span>Available</span>
      </div>`;
  }

  // ── Roster view — with team selector ─────────────────────
  function _renderRosters(el) {
    if (!_rosterData?.length) {
      el.innerHTML = `<div class="sal-empty">No roster data.</div>`; return;
    }
    const salaryMap = _getTeamSalaryMap();

    // Team selector bar
    const teamBtns = `
      <div class="sal-team-pills">
        <button class="sal-team-pill ${!_selectedTeam?"sal-team-pill--active":""}"
          onclick="DLRSalaryCap.selectTeam(null)">All Teams</button>
        ${_rosterData.map(t =>
          `<button class="sal-team-pill ${_selectedTeam===t.username?"sal-team-pill--active":""}"
            onclick="DLRSalaryCap.selectTeam('${t.username}')">${_esc(t.teamName)}</button>`
        ).join("")}
      </div>`;

    const teamsToShow = _selectedTeam
      ? _rosterData.filter(t => t.username === _selectedTeam)
      : [..._rosterData].sort((a, b) => _calcCapSpent(b, salaryMap) - _calcCapSpent(a, salaryMap));

    el.innerHTML = teamBtns + teamsToShow.map(t => _renderTeamCard(t, salaryMap)).join("");
  }

  function _renderTeamCard(team, salaryMap) {
    const sm       = salaryMap[team.username] || {};
    const capSpent = _calcCapSpent(team, salaryMap);
    const capAvail = _settings.cap - capSpent;
    const capPct   = _settings.cap > 0 ? Math.min(100, (capSpent / _settings.cap) * 100) : 0;
    const capColor = capPct >= 95 ? "var(--color-red)" : capPct >= 80 ? "var(--color-gold)" : "var(--color-green)";

    const irSet   = new Set(team.reserve);
    const taxiSet = new Set(team.taxi);

    const posOrder = ["QB","RB","WR","TE","K","DEF"];
    const byPos = {};
    posOrder.forEach(p => { byPos[p] = []; });
    byPos["—"] = [];

    team.players.filter(id => !irSet.has(id) && !taxiSet.has(id)).forEach(pid => {
      const pos = _playerPos(pid);
      const grp = posOrder.includes(pos) ? pos : "—";
      byPos[grp].push(pid);
    });
    posOrder.forEach(pos => byPos[pos].sort((a, b) => (sm[b]?.salary||0) - (sm[a]?.salary||0)));

    const renderPid = (pid, slot) => {
      const entry = sm[pid] || {};
      const name  = _playerName(pid);
      const pos   = _playerPos(pid);
      const color = POS_COLOR[pos] || "#9ca3af";
      const sal   = entry.salary || 0;
      const isHoldout = entry.holdout || false;

      // Taxi promotion warning — uses Sleeper years_exp via player DB
      // For MFL/Yahoo players with mfl_/yahoo_ prefix, try to find Sleeper mapping
      let taxiBadge = "";
      if (slot === "taxi") {
        const maxYears  = _settings.taxiYears ?? DEFAULT_SETTINGS.taxiYears;
        // Resolve years_exp — for Sleeper IDs use directly,
        // for MFL/Yahoo use the _sleeperId mapping stored at load time
        const rawPlayer = _players[pid] || {};
        const sleeperP  = rawPlayer._sleeperId ? (_players[rawPlayer._sleeperId] || rawPlayer) : rawPlayer;
        const yearsExp  = sleeperP.years_exp ?? null;

        if (yearsExp != null) {
          if (yearsExp > maxYears) {
            taxiBadge = `<span class="sal-badge sal-badge--promote-now" title="Must promote — ${yearsExp} yrs experience exceeds taxi limit of ${maxYears}">🚨 Promote Now</span>`;
          } else if (yearsExp === maxYears) {
            taxiBadge = `<span class="sal-badge sal-badge--promote-soon" title="Last eligible year on taxi — ${yearsExp} yrs experience, limit is ${maxYears}">⚠️ Last Year</span>`;
          }
        }
      }

      const editBtn = _isCommish
        ? `<button class="sal-edit-btn" onclick="DLRSalaryCap.openEditModal('${pid}','${team.username}','${_escAttr(name)}')" title="Edit salary">✏</button>`
        : "";

      return `
        <div class="sal-player-row${isHoldout ? " sal-player-row--holdout" : ""}">
          <div class="sal-player-photo">
            <img src="https://sleepercdn.com/content/nfl/players/thumb/${pid}.jpg"
              onerror="this.style.display='none'" loading="lazy"/>
          </div>
          <div class="sal-pos-dot" style="background:${color}22;color:${color};border-color:${color}55">${pos}</div>
          <div class="sal-player-name-col">
            <span class="sal-player-name-text sal-player-link"
              onclick="DLRPlayerCard.show('${pid}','${_escAttr(name)}')">${_esc(name)}</span>
            ${taxiBadge}
          </div>
          <div class="sal-salary-right">
            ${isHoldout ? `<span class="sal-holdout-icon" title="Holdout">🔥</span>` : ""}
            <div class="sal-salary-cell">
              ${sal > 0 ? `<span class="sal-amount">${_fmtMoney(sal)}</span>` : `<span class="sal-unset">—</span>`}
              ${_settings.contracts && entry.years ? `<span class="sal-years">${entry.years}yr</span>` : ""}
            </div>
            ${editBtn}
          </div>
        </div>`;
    };

    let rows = "";
    for (const pos of [...posOrder, "—"]) {
      if (!byPos[pos]?.length) continue;
      const posTotal = byPos[pos].reduce((s, pid) => s + (sm[pid]?.salary||0), 0);
      rows += `
        <div class="sal-pos-header">
          <span style="color:${POS_COLOR[pos]||"var(--color-text-dim)"}">${pos}</span>
          <span class="sal-pos-total">${posTotal > 0 ? _fmtMoney(posTotal) : ""}</span>
        </div>
        ${byPos[pos].map(pid => renderPid(pid, "roster")).join("")}`;
    }

    if (team.reserve.length) {
      rows += `<div class="sal-divider">IR — counts ${_settings.irCapPct}% toward cap</div>`;
      team.reserve.forEach(pid => { rows += renderPid(pid, "ir"); });
    }
    if (team.taxi.length) {
      rows += `<div class="sal-divider">Taxi — counts ${_settings.taxiCapPct}% toward cap</div>`;
      team.taxi.forEach(pid => { rows += renderPid(pid, "taxi"); });
    }

    return `
      <div class="sal-team-card">
        <div class="sal-team-header">
          <div class="sal-team-id">
            <div class="sal-team-name">${_esc(team.teamName)}</div>
            <div class="sal-team-record dim">${team.wins}–${team.losses}</div>
          </div>
          <div class="sal-cap-bar-section">
            <div class="sal-cap-bar-wrap">
              <div class="sal-cap-bar-fill" style="width:${capPct.toFixed(1)}%;background:${capColor}"></div>
            </div>
            <div class="sal-cap-row">
              <span style="color:${capColor};font-weight:700">${_fmtMoney(capSpent)} spent</span>
              <span class="dim">${_fmtMoney(Math.abs(capAvail))} ${capAvail < 0 ? "OVER" : "avail"}</span>
              <span class="dim">${capPct.toFixed(0)}%</span>
            </div>
          </div>
        </div>
        <div class="sal-player-list">${rows}</div>
      </div>`;
  }

  // ── Top Paid ──────────────────────────────────────────────
  // ── Top Paid — with position filter pills ─────────────────
  function _renderTopPaid(el) {
    const salaryMap = _getTeamSalaryMap();
    const all = [];
    const seen = new Set();
    (_rosterData||[]).forEach(team => {
      const sm = salaryMap[team.username] || {};
      [...(team.players||[]), ...(team.reserve||[]), ...(team.taxi||[])].forEach(pid => {
        if (seen.has(pid)) return; seen.add(pid);
        const entry = sm[pid];
        if (entry?.salary > 0) {
          all.push({ pid, salary: entry.salary, teamName: team.teamName,
            pos: _playerPos(pid), name: _playerName(pid) });
        }
      });
    });

    if (!all.length) {
      el.innerHTML = `<div class="sal-empty">No salary data yet.</div>`; return;
    }

    const POSITIONS = ["ALL", "QB", "RB", "WR", "TE", "K"];
    const filtered = _topPaidPos === "ALL" ? all : all.filter(p => p.pos === _topPaidPos);
    filtered.sort((a, b) => b.salary - a.salary);
    const maxSal = filtered[0]?.salary || 1;

    const posColors = { QB:"#b89ffe", RB:"#18e07a", WR:"#00d4ff", TE:"#ffc94d", K:"#f97316" };

    el.innerHTML = `
      <div class="sal-pos-pills">
        ${POSITIONS.map(pos =>
          `<button class="sal-pos-pill ${_topPaidPos===pos?"sal-pos-pill--active":""}"
            onclick="DLRSalaryCap.setPos('${pos}')">${pos}</button>`
        ).join("")}
      </div>
      <div class="sal-toppaid-list">
        ${filtered.slice(0, 40).map((p, i) => {
          const c   = posColors[p.pos] || "#9ca3af";
          const pct = (p.salary / maxSal * 100).toFixed(0);
          return `
            <div class="sal-toppaid-row" onclick="DLRPlayerCard.show('${p.pid}','${_escAttr(p.name)}')">
              <div class="sal-tp-rank dim">${i+1}</div>
              <div class="sal-tp-photo">
                <img src="https://sleepercdn.com/content/nfl/players/thumb/${p.pid}.jpg"
                  onerror="this.style.display='none'" loading="lazy"/>
              </div>
              <div class="sal-pos-dot" style="background:${c}22;color:${c};border-color:${c}55">${p.pos}</div>
              <div class="sal-tp-info">
                <div class="sal-player-name-text">${_esc(p.name)}</div>
                <div class="sal-tp-team dim">${_esc(p.teamName)}</div>
              </div>
              <div class="sal-tp-bar-outer"><div class="sal-tp-bar-fill" style="width:${pct}%;background:${c}99"></div></div>
              <div class="sal-amount">${_fmtMoney(p.salary)}</div>
            </div>`;
        }).join("")}
      </div>`;
  }

  // ── Cap Room — stacked bar by position ───────────────────
  function _renderCapRoom(el) {
    if (!_rosterData?.length) {
      el.innerHTML = `<div class="sal-empty">No roster data.</div>`; return;
    }
    const salaryMap = _getTeamSalaryMap();
    const POS = ["QB","RB","WR","TE","K","OTHER"];
    const posColors = { QB:"#b89ffe", RB:"#18e07a", WR:"#00d4ff", TE:"#ffc94d", K:"#f97316", OTHER:"#6b7280" };
    const cap = _settings.cap || 0;

    const irPct = (_settings.irCapPct   ?? DEFAULT_SETTINGS.irCapPct)   / 100;
    const txPct = (_settings.taxiCapPct ?? DEFAULT_SETTINGS.taxiCapPct) / 100;

    const teams = [..._rosterData].map(t => {
      const sm  = salaryMap[t.username] || {};
      const irSet = new Set(t.reserve || []);
      const txSet = new Set(t.taxi    || []);
      const seen = new Set();
      const byPos = {};
      POS.forEach(p => { byPos[p] = 0; });
      [...(t.players||[]),...(t.reserve||[]),...(t.taxi||[])].forEach(pid => {
        if (seen.has(pid)) return; seen.add(pid);
        const rawSal = sm[pid]?.salary || 0;
        // Same IR/taxi discount as Overview and _calcCapSpent
        const sal = irSet.has(pid) ? rawSal * irPct
                  : txSet.has(pid) ? rawSal * txPct
                  : rawSal;
        const pos = _playerPos(pid);
        const grp = ["QB","RB","WR","TE","K"].includes(pos) ? pos : "OTHER";
        byPos[grp] += sal;
      });
      const total = Object.values(byPos).reduce((s, v) => s + v, 0);
      return { ...t, byPos, total };
    }).sort((a, b) => b.total - a.total);

    el.innerHTML = `
      <div class="sal-cr-legend">
        ${POS.map(p => `<span class="sal-cr-leg-item"><span class="sal-cr-leg-dot" style="background:${posColors[p]}"></span>${p}</span>`).join("")}
        <span class="sal-cr-leg-item"><span class="sal-cr-leg-dot" style="background:rgba(255,255,255,.1)"></span>Available</span>
      </div>
      <div class="sal-cr-list">
        ${teams.map(t => {
          const avail = cap - t.total;
          const capColor = cap > 0 && t.total/cap >= 0.95 ? "var(--color-red)"
                         : cap > 0 && t.total/cap >= 0.8  ? "var(--color-gold)"
                         : "var(--color-green)";
          // Build stacked bar segments
          const segs = POS.map(pos => {
            const pct = cap > 0 ? (t.byPos[pos] / cap * 100) : 0;
            return pct > 0.3 ? `<div class="sal-cr-seg" style="width:${pct.toFixed(1)}%;background:${posColors[pos]}" title="${pos}: ${_fmtMoney(t.byPos[pos])}"></div>` : "";
          }).join("");
          const availPct = cap > 0 ? Math.max(0, (avail / cap * 100)) : 0;
          const availSeg = availPct > 0.3 ? `<div class="sal-cr-seg sal-cr-seg--avail" style="width:${availPct.toFixed(1)}%"></div>` : "";

          return `
            <div class="sal-cr-row">
              <div class="sal-cr-name" title="${_esc(t.teamName)}">${_esc(t.teamName)}</div>
              <div class="sal-cr-bar-wrap">
                <div class="sal-cr-stacked">${segs}${availSeg}</div>
              </div>
              <div class="sal-cr-numbers">
                <span style="color:${capColor};font-family:var(--font-display);font-weight:700">${_fmtMoney(t.total)}</span>
                <span style="color:${avail<0?"var(--color-red)":"var(--color-text-dim)"};font-size:.72rem">${avail<0?"−":"+"}${_fmtMoney(Math.abs(avail))}</span>
              </div>
            </div>`;
        }).join("")}
      </div>`;
  }

  // ── Settings ──────────────────────────────────────────────
  function _renderSettings(el) {
    if (!_isCommish) { el.innerHTML = `<div class="sal-empty">Commissioner access only.</div>`; return; }
    const s = _settings;
    el.innerHTML = `
      <div class="sal-settings-wrap">
        <div class="form-group">
          <label>Total Salary Cap</label>
          <input type="number" id="sal-cap" value="${s.cap}" step="1" min="0"/>
          <span class="field-hint">Any amount — formatted as $B, $M, $K or $ automatically</span>
        </div>
        <div class="form-group">
          <label>Minimum Player Salary</label>
          <input type="number" id="sal-min" value="${s.minSalary}" step="1" min="0"/>
        </div>
        <div class="form-group">
          <label>IR Salary Cap Contribution %</label>
          <input type="number" id="sal-ir" value="${s.irCapPct}" min="0" max="100"/>%
          <span class="field-hint">0 = IR players are free, 100 = full salary counts, 75 = 75% counts toward cap</span>
        </div>
        <div class="form-group">
          <label>Taxi Salary Cap Contribution %</label>
          <input type="number" id="sal-taxi" value="${s.taxiCapPct}" min="0" max="100"/>%
          <span class="field-hint">0 = Taxi squad is free, 100 = full salary counts toward cap</span>
        </div>
        <div class="form-group">
          <label class="label-checkbox">
            <input type="checkbox" id="sal-holdouts" ${s.holdouts?"checked":""}/>
            <span>Enable holdout flags on players</span>
          </label>
        </div>
        <div class="form-group">
          <label class="label-checkbox">
            <input type="checkbox" id="sal-contracts" ${s.contracts?"checked":""}/>
            <span>Track contract years per player</span>
          </label>
        </div>
        <div class="form-group">
          <label>Taxi Squad Max Years</label>
          <input type="number" id="sal-taxi-years" value="${s.taxiYears ?? 3}" min="1" max="10" step="1" style="width:80px"/>
          <span class="field-hint">Max seasons a player can stay on taxi. Rookies are year 0 — a player in year ${(s.taxiYears ?? 3) - 1} will be flagged as needing promotion.</span>
        </div>
          <div style="display:flex;align-items:center;gap:var(--space-2)">
            <span style="font-size:.85rem;color:var(--color-text-dim)">$1 FAAB =</span>
            <input type="number" id="sal-faab-mult" value="${s.faabMultiplier ?? 100000}" step="1000" min="0" style="width:140px"/>
            <span style="font-size:.85rem;color:var(--color-text-dim)">salary</span>
            <span style="font-size:.78rem;color:var(--color-text-dim)">(= ${_fmtMoney(s.faabMultiplier ?? 100000)} per $1 bid)</span>
          </div>
          <span class="field-hint">When a player is claimed via waivers, their salary = FAAB bid × this multiplier. Set to 0 to disable auto-tracking.</span>
        </div>
        <div class="form-group">
          <label class="label-checkbox">
            <input type="checkbox" id="sal-autotrack" ${(s.autoTrack ?? true)?"checked":""}/>
            <span>Auto-track acquisitions from Sleeper transactions</span>
          </label>
          <span class="field-hint">When enabled, waiver/FA claims automatically set salary. Trades carry salary to new team. Drops clear salary.</span>
        </div>
        <button class="btn-primary" onclick="DLRSalaryCap.saveSettings()">Save Settings</button>
        <div id="sal-settings-status" style="margin-top:var(--space-3);font-size:.82rem;color:var(--color-text-dim);"></div>

        <hr style="margin:var(--space-5) 0;border-color:var(--color-border)"/>
        <div style="font-size:.8rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:var(--color-text-dim);margin-bottom:var(--space-2)">Data Recovery</div>
        <div style="font-size:.85rem;color:var(--color-text-dim);margin-bottom:var(--space-3)">
          Use this if auction salaries were wiped or incorrectly set. Reads all processed auction bids from Firebase
          and overwrites each player's salary with their winning bid amount. Waiver/FA salaries are not affected.
        </div>
        <button class="btn-secondary" id="sal-restore-auction-btn">🔧 Restore Auction Salaries from Bids</button>
        <div id="sal-restore-status" style="margin-top:var(--space-3);font-size:.82rem;color:var(--color-text-dim);"></div>
      </div>`;

    document.getElementById("sal-restore-auction-btn")?.addEventListener("click", async () => {
      const btn    = document.getElementById("sal-restore-auction-btn");
      const status = document.getElementById("sal-restore-status");
      if (!confirm("This will overwrite all auction player salaries with their original winning bid amounts. Continue?")) return;
      btn.disabled    = true;
      btn.textContent = "Restoring…";
      status.textContent = "";
      try {
        const result = await DLRSalaryCap.forceRestoreAuctionSalaries();
        btn.textContent    = "🔧 Restore Auction Salaries from Bids";
        btn.disabled       = false;
        status.textContent = result.changed
          ? `✓ Restored ${result.count} player${result.count !== 1 ? "s" : ""} at ${new Date().toLocaleTimeString()}`
          : "✓ No changes needed — all auction salaries already match bid data.";
        if (result.changed) _render();
      } catch(e) {
        btn.textContent = "🔧 Restore Auction Salaries from Bids";
        btn.disabled    = false;
        status.textContent = "❌ Restore failed: " + e.message;
      }
    });
  }

  async function saveSettings() {
    const settings = {
      cap:            parseFloat(document.getElementById("sal-cap")?.value)  || DEFAULT_SETTINGS.cap,
      minSalary:      parseFloat(document.getElementById("sal-min")?.value)  || DEFAULT_SETTINGS.minSalary,
      irCapPct:       parseFloat(document.getElementById("sal-ir")?.value)   ?? DEFAULT_SETTINGS.irCapPct,
      taxiCapPct:     parseFloat(document.getElementById("sal-taxi")?.value) ?? DEFAULT_SETTINGS.taxiCapPct,
      holdouts:       document.getElementById("sal-holdouts")?.checked  ?? true,
      contracts:      document.getElementById("sal-contracts")?.checked ?? false,
      faabMultiplier: parseFloat(document.getElementById("sal-faab-mult")?.value)  ?? DEFAULT_SETTINGS.faabMultiplier,
      autoTrack:      document.getElementById("sal-autotrack")?.checked             ?? true,
      taxiYears:      parseInt(document.getElementById("sal-taxi-years")?.value)    || DEFAULT_SETTINGS.taxiYears,
    };
    const btn = document.querySelector(".sal-settings-wrap .btn-primary");
    const status = document.getElementById("sal-settings-status");
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }
    try {
      await _saveSettings(settings);
      if (btn)    { btn.textContent = "Save Settings"; btn.disabled = false; }
      if (status) status.textContent = `✓ Saved at ${new Date().toLocaleTimeString()}`;
      _startTxMonitor();
      _render();
    } catch(e) {
      if (btn)    { btn.textContent = "Error — try again"; btn.disabled = false; }
      if (status) status.textContent = "Save failed: " + e.message;
    }
  }

  // ── Edit player salary modal ──────────────────────────────
  function openEditModal(pid, username, playerName) {
    if (!_isCommish) return;

    if (!_salaryData[username]) _salaryData[username] = { players: [] };
    const existing = (_salaryData[username].players || []).find(p => p.playerId === pid) || {};

    document.getElementById("sal-edit-modal")?.remove();
    const modal = document.createElement("div");
    modal.id        = "sal-edit-modal";
    modal.className = "modal-overlay";
    modal.style.zIndex = "850";
    modal.innerHTML = `
      <div class="modal-box modal-box--sm">
        <div class="modal-header">
          <h3>Edit Salary</h3>
          <button class="modal-close" onclick="document.getElementById('sal-edit-modal').remove()">✕</button>
        </div>
        <div class="modal-body">
          <div style="font-weight:600;margin-bottom:var(--space-3);font-size:.95rem;">${_esc(playerName)}</div>
          <div class="form-group">
            <label>Salary</label>
            <input type="number" id="sal-edit-amount" value="${existing.salary||0}" step="1" min="0"
              placeholder="${_settings.minSalary}" autofocus/>
            <span class="field-hint" id="sal-edit-preview">${_fmtMoney(existing.salary||0)}</span>
          </div>
          ${_settings.contracts ? `
          <div class="form-group">
            <label>Contract Years</label>
            <input type="number" id="sal-edit-years" value="${existing.years||1}" min="1" max="10"/>
          </div>` : ""}
          ${_settings.holdouts ? `
          <div class="form-group">
            <label class="label-checkbox">
              <input type="checkbox" id="sal-edit-holdout" ${existing.holdout?"checked":""}/>
              <span>🔥 Flag as holdout</span>
            </label>
          </div>` : ""}
        </div>
        <div class="modal-footer">
          <button class="btn-secondary" onclick="document.getElementById('sal-edit-modal').remove()">Cancel</button>
          <button class="btn-primary" onclick="DLRSalaryCap.savePlayerSalary('${pid}','${username}')">Save</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    // Live preview of formatted amount
    const amtEl = document.getElementById("sal-edit-amount");
    const prevEl = document.getElementById("sal-edit-preview");
    if (amtEl && prevEl) {
      amtEl.addEventListener("input", () => {
        prevEl.textContent = _fmtMoney(parseFloat(amtEl.value)||0);
      });
    }
    modal.addEventListener("click", e => { if (e.target === modal) modal.remove(); });
  }

  // Called by auction.js claimAuction to persist winning salary automatically
  async function addAuctionWin({ playerId, playerName, salary, rosterId, ownerId, username }) {
    if (!_salaryData || !_storageKey) return; // module not loaded for this league
    const key = username || String(ownerId);
    if (!key) return;
    if (!_salaryData[key]) _salaryData[key] = { players: [] };
    const players = _salaryData[key].players || [];
    const idx = players.findIndex(p => p.playerId === playerId);
    const entry = { playerId, salary, years: 1, holdout: false, auctionWin: true };
    if (idx >= 0) players[idx] = entry;
    else players.push(entry);
    _salaryData[key].players = players;
    try {
      await _saveSalaryData();
    } catch(e) { console.warn("[Salary] addAuctionWin save failed:", e.message); }
  }

  // ── Auction reconciliation ─────────────────────────────────
  // Reads all processed auction wins from Firebase and writes any whose salary
  // is missing from the salary ledger. Runs automatically on init so timing
  // gaps between auto-claim and module load are always healed.
  // Safe to call multiple times — only writes entries not already present.
  async function reconcileAuctionWins(leagueKey) {
    const key = leagueKey || _leagueKey;
    if (!key || !_salaryData || !_rosterData?.length) return;

    let bids;
    try {
      const snap = await GMD.child(`auctions/${key}/bids`).once("value");
      bids = snap.val();
    } catch(e) {
      console.warn("[Salary] reconcileAuctionWins: could not read auction bids:", e.message);
      return;
    }
    if (!bids) return;

    // Always do a fresh read of salary data from Firebase before reconciling.
    // This ensures we don't incorrectly flag players as missing due to stale
    // in-memory state from a preloadCap or prior init call.
    let freshSalaryData;
    try {
      freshSalaryData = await GMDB.getSalaryRosters(_storageKey) || {};
      // Sync the fresh data into _salaryData so the rest of the module is current
      _salaryData = freshSalaryData;
    } catch(e) {
      freshSalaryData = _salaryData; // fall back to in-memory if read fails
    }

    // Build roster_id → username map
    const rosterToUsername = {};
    (_rosterData || []).forEach(r => {
      rosterToUsername[String(r.roster_id)] = r.username;
      // Also key by ownerId — use the already-sanitized username from _rosterData
      if (r.ownerId) rosterToUsername[String(r.ownerId)] = r.username;
    });

    let changed = false;
    Object.values(bids).forEach(a => {
      if (!a.processed || a.cancelled) return;
      const winnerId = a.winner != null ? String(a.winner) : null;
      const salary   = Number(a.winningBid || 0);
      const playerId = a.playerId ? String(a.playerId) : null;
      if (!winnerId || !salary || !playerId) return;

      const username = rosterToUsername[winnerId];
      if (!username) return;

      // Check fresh Firebase data — not stale in-memory state
      const existing = (freshSalaryData[username]?.players || [])
        .find(p => String(p.playerId) === playerId);
      if (existing) return; // already recorded — don't overwrite manual edits

      // Missing entry — write it
      if (!_salaryData[username]) _salaryData[username] = { players: [] };
      _salaryData[username].players.push({
        playerId,
        salary,
        years:      1,
        holdout:    false,
        auctionWin: true,
        reconciled: true,
      });
      changed = true;
      console.log(`[Salary] Reconciled auction win: ${a.playerName || playerId} → ${username} @ ${salary}`);
    });

    if (changed) {
      try {
        await _saveSalaryData();
        _renderView();
        console.log("[Salary] Auction reconciliation saved.");
      } catch(e) {
        console.warn("[Salary] reconcileAuctionWins save failed:", e.message);
      }
    }
  }

  // ── Force-restore auction salaries ────────────────────────
  // Unlike reconcileAuctionWins (which only fills missing entries), this
  // unconditionally overwrites every auction player's salary with their
  // winning bid amount. Use after a bad deploy corrupted salary data.
  // Returns { changed: bool, count: number }
  async function forceRestoreAuctionSalaries() {
    const key = _leagueKey;
    if (!key || !_rosterData?.length) throw new Error("League not fully loaded — try again in a moment.");

    // Fresh reads of both bids and salary data
    const [bidSnap, freshSalaryData] = await Promise.all([
      GMD.child(`auctions/${key}/bids`).once("value"),
      GMDB.getSalaryRosters(_storageKey).catch(() => ({})),
    ]);
    const bids = bidSnap.val();
    if (!bids) throw new Error(`No auction bid data found at auctions/${key}/bids`);

    // Sync fresh salary data into module state
    _salaryData = freshSalaryData || {};

    // Build roster_id / ownerId → username map
    const rosterToUsername = {};
    (_rosterData || []).forEach(r => {
      rosterToUsername[String(r.roster_id)] = r.username;
      if (r.ownerId) rosterToUsername[String(r.ownerId)] = r.username;
    });

    let count = 0;
    Object.values(bids).forEach(a => {
      if (!a.processed || a.cancelled) return;
      const winnerId = a.winner != null ? String(a.winner) : null;
      const salary   = Number(a.winningBid || 0);
      const playerId = a.playerId ? String(a.playerId) : null;
      if (!winnerId || !salary || !playerId) return;

      const username = rosterToUsername[winnerId];
      if (!username) {
        console.warn(`[Salary] forceRestore: no username for winnerId=${winnerId}`);
        return;
      }

      if (!_salaryData[username]) _salaryData[username] = { players: [] };
      const players = _salaryData[username].players || [];
      const idx     = players.findIndex(p => String(p.playerId) === playerId);
      const entry   = { playerId, salary, years: 1, holdout: false, auctionWin: true, reconciled: true };

      if (idx >= 0) {
        // Only overwrite if the stored salary differs from the bid amount
        if (players[idx].salary !== salary) {
          console.log(`[Salary] forceRestore: ${a.playerName || playerId} → ${username} ${players[idx].salary} → ${salary}`);
          players[idx] = { ...players[idx], ...entry };
          count++;
        }
      } else {
        console.log(`[Salary] forceRestore: ${a.playerName || playerId} → ${username} (missing, adding @ ${salary})`);
        players.push(entry);
        count++;
      }
      _salaryData[username].players = players;
    });

    if (count > 0) {
      await _saveSalaryData();
      _renderView();
      console.log(`[Salary] forceRestoreAuctionSalaries: ${count} player(s) restored.`);
    }
    return { changed: count > 0, count };
  }

  async function savePlayerSalary(pid, username) {
    const salary  = parseFloat(document.getElementById("sal-edit-amount")?.value) || 0;
    const years   = parseInt(document.getElementById("sal-edit-years")?.value)    || 1;
    const holdout = document.getElementById("sal-edit-holdout")?.checked          || false;

    if (!_salaryData[username]) _salaryData[username] = { players: [] };
    const players = _salaryData[username].players || [];
    const idx     = players.findIndex(p => p.playerId === pid);
    const entry   = { playerId: pid, salary, years, holdout };
    if (idx >= 0) players[idx] = entry;
    else players.push(entry);
    _salaryData[username].players = players;

    document.getElementById("sal-edit-modal")?.remove();
    try {
      await _saveSalaryData();
    } catch(e) { console.error("[Salary] Save failed:", e); }
    _renderView();
  }

  // ── Bulk Upload ───────────────────────────────────────────
  function _renderBulkUpload(el) {
    if (!_isCommish) { el.innerHTML = `<div class="sal-empty">Commissioner access only.</div>`; return; }

    const csvTemplate = _buildCSVTemplate();

    el.innerHTML = `
      <div class="sal-bulk-wrap">
        <div class="sal-bulk-intro">
          <div class="sal-bulk-title">📤 Bulk Salary Upload</div>
          <p class="sal-bulk-desc">Download the template, fill in salaries in your spreadsheet, then paste or upload the CSV here. Only the "salary" column is required — years and holdout are optional.</p>
        </div>

        <div class="sal-bulk-section">
          <div class="sal-bulk-step">Step 1 — Download Template</div>
          <button class="btn-secondary" onclick="DLRSalaryCap.downloadTemplate()">⬇ Download CSV Template</button>
        </div>

        <div class="sal-bulk-section">
          <div class="sal-bulk-step">Step 2 — Paste or Upload CSV</div>
          <div class="sal-bulk-upload-zone" id="sal-drop-zone">
            <div>Drag & drop CSV here, or</div>
            <input type="file" id="sal-file-input" accept=".csv,.txt" style="display:none" onchange="DLRSalaryCap.handleFileUpload(this)"/>
            <button class="btn-secondary" onclick="document.getElementById('sal-file-input').click()">Choose File</button>
          </div>
          <textarea id="sal-bulk-csv" class="sal-bulk-textarea"
            placeholder="Or paste CSV here (no username needed — matched by player_id):&#10;player_id,player_name,nfl_team,fantasy_team,salary,years,holdout&#10;4984,Justin Jefferson,MIN,My Team,39000000,2,false"
            rows="8"></textarea>
        </div>

        <div class="sal-bulk-section">
          <button class="btn-primary" onclick="DLRSalaryCap.processBulkCSV()">Process & Save</button>
          <span id="sal-bulk-status" style="margin-left:var(--space-3);font-size:.82rem;color:var(--color-text-dim);"></span>
        </div>

        <div id="sal-bulk-preview" style="margin-top:var(--space-4);"></div>
      </div>`;

    // Drag and drop
    const zone = document.getElementById("sal-drop-zone");
    if (zone) {
      zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("sal-drop-over"); });
      zone.addEventListener("dragleave", () => zone.classList.remove("sal-drop-over"));
      zone.addEventListener("drop", e => {
        e.preventDefault();
        zone.classList.remove("sal-drop-over");
        const file = e.dataTransfer.files[0];
        if (file) _readFileToTextarea(file);
      });
    }
  }

  function _buildCSVTemplate() {
    const rows = ["player_id,player_name,nfl_team,fantasy_team,salary,years,holdout"];
    const salMap = _getSalaryMap();
    (_rosterData||[]).forEach(team => {
      const sm  = salMap[team.username] || {};
      // Deduplicate — Sleeper's team.players already contains IR and taxi players
      const seen = new Set();
      const allPids = [...(team.players||[]), ...(team.reserve||[]), ...(team.taxi||[])];
      allPids.forEach(pid => {
        if (seen.has(pid)) return;
        seen.add(pid);
        const p     = _players[pid] || {};
        const name  = p.first_name ? `${p.first_name} ${p.last_name}` : pid;
        const nfl   = p.team || "FA";
        const entry = sm[pid] || {};
        rows.push(`${pid},"${name}",${nfl},"${team.teamName}",${entry.salary||0},${entry.years||1},${entry.holdout?"true":"false"}`);
      });
    });
    return rows.join("\n");
  }

  function downloadTemplate() {
    const csv  = _buildCSVTemplate();
    const blob = new Blob([csv], { type: "text/csv" });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href     = url;
    a.download = `salary_template_${_storageKey || _leagueKey}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleFileUpload(input) {
    const file = input.files[0];
    if (file) _readFileToTextarea(file);
  }

  function _readFileToTextarea(file) {
    const reader = new FileReader();
    reader.onload = e => {
      const ta = document.getElementById("sal-bulk-csv");
      if (ta) ta.value = e.target.result;
    };
    reader.readAsText(file);
  }

  async function processBulkCSV() {
    const ta     = document.getElementById("sal-bulk-csv");
    const status = document.getElementById("sal-bulk-status");
    const preview = document.getElementById("sal-bulk-preview");
    if (!ta || !ta.value.trim()) {
      if (status) status.textContent = "No data to process.";
      return;
    }

    const lines = ta.value.trim().split("\n").filter(Boolean);
    const header = lines[0].toLowerCase().split(",").map(s => s.trim().replace(/"/g,""));
    const pidIdx  = header.findIndex(h => h.includes("player_id") || h === "id");
    const salIdx  = header.findIndex(h => h.includes("salary") || h.includes("sal"));
    const yrsIdx  = header.findIndex(h => h.includes("year") || h.includes("yr"));
    const hoIdx   = header.findIndex(h => h.includes("holdout") || h.includes("hold"));
    // username column is optional — we find owner by player_id lookup in roster data

    if (pidIdx < 0 || salIdx < 0) {
      if (status) status.textContent = "CSV must have player_id and salary columns.";
      return;
    }

    // Build a player→team lookup map for fast matching
    const pidToUsername = {};
    (_rosterData||[]).forEach(team => {
      [...team.players, ...team.reserve, ...team.taxi].forEach(pid => {
        pidToUsername[pid] = team.username;
      });
    });

    // Parse rows — match by player_id, ignore username column
    const updates = [];
    const errors  = [];
    lines.slice(1).forEach((line, i) => {
      const cols = _parseCSVLine(line);
      const pid  = cols[pidIdx]?.replace(/"/g,"").trim();
      const sal  = parseFloat((cols[salIdx]||"").replace(/["$,\s]/g,"") || "0");
      const yrs  = yrsIdx >= 0 ? parseInt(cols[yrsIdx]?.replace(/"/g,"") || "1") : 1;
      const ho   = hoIdx  >= 0 ? cols[hoIdx]?.toLowerCase().includes("true") : false;

      if (!pid || isNaN(sal)) { errors.push(`Row ${i+2}: invalid player_id or salary`); return; }

      // Find owner by player_id in loaded rosters
      const ownerUsername = pidToUsername[pid] || null;
      if (!ownerUsername) { errors.push(`Row ${i+2}: player ${pid} not found on any roster (import active season first)`); return; }

      updates.push({ pid, username: ownerUsername, salary: sal, years: yrs || 1, holdout: ho });
    });

    // Show preview
    if (preview) {
      preview.innerHTML = `
        <div style="font-size:.82rem;color:var(--color-text-dim);margin-bottom:var(--space-2);">
          ${updates.length} players to update${errors.length ? `, ${errors.length} errors` : ""}
        </div>
        ${errors.length ? `<div style="color:var(--color-red);font-size:.75rem;margin-bottom:var(--space-2)">${errors.slice(0,5).join("<br>")}</div>` : ""}
        <div class="sal-bulk-preview-list">
          ${updates.slice(0,10).map(u => `
            <div class="sal-bulk-preview-row">
              <span>${_esc(_playerName(u.pid))}</span>
              <span class="dim">${u.username}</span>
              <span class="sal-amount">${_fmtMoney(u.salary)}</span>
            </div>`).join("")}
          ${updates.length > 10 ? `<div class="dim" style="font-size:.75rem;padding:var(--space-1) 0">…and ${updates.length-10} more</div>` : ""}
        </div>
        <button id="sal-confirm-btn" class="btn-primary" style="margin-top:var(--space-3)"
          onclick="DLRSalaryCap.confirmBulkSave()">
          ✓ Confirm & Save All ${updates.length} Players
        </button>`;
      window._pendingBulkUpdates = updates;
    }

    if (status) status.textContent = errors.length ? `${errors.length} rows had errors (shown above)` : "Ready to save";
  }

  async function confirmBulkSave() {
    const updates = window._pendingBulkUpdates || [];
    if (!updates.length) return;

    const btn = document.getElementById("sal-confirm-btn");
    if (btn) { btn.disabled = true; btn.textContent = "Saving…"; }

    // Apply updates to _salaryData
    updates.forEach(({ pid, username, salary, years, holdout }) => {
      if (!_salaryData[username]) _salaryData[username] = { players: [] };
      const players = _salaryData[username].players;
      const idx     = players.findIndex(p => p.playerId === pid);
      const entry   = { playerId: pid, salary, years, holdout };
      if (idx >= 0) players[idx] = entry;
      else players.push(entry);
    });

    try {
      await _saveSalaryData();
      window._pendingBulkUpdates = [];
      const status = document.getElementById("sal-bulk-status");
      if (status) status.textContent = `✓ Saved ${updates.length} players`;
      setView("roster"); // switch to roster view to see results
    } catch(e) {
      if (btn) { btn.disabled = false; btn.textContent = "Retry Save"; }
      const status = document.getElementById("sal-bulk-status");
      if (status) status.textContent = "Save failed: " + e.message;
    }
  }

  function _parseCSVLine(line) {
    const result = [];
    let current  = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"')      inQuotes = !inQuotes;
      else if (line[i] === "," && !inQuotes) { result.push(current); current = ""; }
      else current += line[i];
    }
    result.push(current);
    return result;
  }

  // ── Helpers ────────────────────────────────────────────────
  function _loadingHTML(msg) { return `<div class="detail-loading"><div class="spinner"></div><span>${msg}</span></div>`; }
  function _errorHTML(msg)   { return `<div class="detail-error">⚠️ ${_esc(msg)}</div>`; }
  function _esc(s)     { return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }
  function _escAttr(s) { return String(s||"").replace(/'/g,"\\'").replace(/"/g,"&quot;"); }

  // ── Expose cap data to auction module ────────────────────
  // ── Silent preload — loads cap data without touching UI or initToken ──
  // Used by openLeagueDetail so Teams tab has cap data immediately
  async function preloadCap(leagueKey, leagueId, franchiseId) {
    if (_leagueKey === leagueKey && _settings && _rosterData) return;

    const storageKey = leagueKey; // always use leagueKey, not franchiseId
    try {
      const [settings, salaryData] = await Promise.all([
        _loadSettings(storageKey),
        _loadSalaryData(storageKey)
      ]);
      // Only update module state if we're not already initialized for this league
      if (_leagueKey !== leagueKey || !_settings) {
        _leagueKey  = leagueKey;
        _leagueId   = leagueId;
        _storageKey = storageKey;
        _settings   = settings;
        _salaryData = salaryData;
      }
      // Load roster data for cap calculations
      if (leagueId && !_rosterData) {
        const [rosters, users] = await Promise.all([
          SleeperAPI.getRosters(leagueId),
          SleeperAPI.getLeagueUsers(leagueId)
        ]);
        const userMap = {};
        (users||[]).forEach(u => { userMap[u.user_id] = u; });
        _rosterData = (rosters||[]).map(r => {
          const u = userMap[r.owner_id] || {};
          return {
            roster_id: r.roster_id,
            ownerId:   r.owner_id,
            username:  (u.username || u.user_id || `team_${r.roster_id}`).toLowerCase(),
            teamName:  u.metadata?.team_name || u.display_name || u.username || `Team ${r.roster_id}`,
            players:   r.players  || [],
            reserve:   r.reserve  || [],
            taxi:      r.taxi     || [],
            wins:      r.settings?.wins   || 0,
            losses:    r.settings?.losses || 0
          };
        });
      }
    } catch(e) {
      // Silent — preload failure is non-critical
    }
  }

  function getCapData() {
    if (!_settings || !_rosterData) return null;
    const salaryMap = _getSalaryMap();
    const result = {};
    (_rosterData || []).forEach(team => {
      const spent     = _calcCapSpent(team, salaryMap);
      const remaining = _settings.cap - spent;
      result[team.username] = { spent, remaining, cap: _settings.cap };
    });
    return result;
  }

  function getTeamSalaryEntries(username) {
    return (_salaryData[username]?.players || []);
  }

  // ── Ownership transfer (roster changed hands to a new Sleeper user) ────────
  // Root cause this exists for: salary/contract data is stored keyed by the
  // OWNER'S username (_salaryData[username]), not by the stable Sleeper
  // roster_id. That's fine as long as the same person keeps the roster, but
  // Sleeper's roster_id is what actually persists across an ownership change
  // — the username is not. When a league replaces a departed owner with a
  // new manager on the same roster, Sleeper updates owner_id/username on that
  // roster immediately, but nothing here moves the OLD username's salary
  // entries over to the new one — they just sit orphaned under a username
  // that no longer owns anything, while the new owner shows an empty cap.
  //
  // listOrphanedSalaryEntries() finds any _salaryData key that doesn't match
  // a username on any CURRENT roster — usually the departed owner's data —
  // so you don't have to remember their exact username.
  // Console: DLRSalaryCap.listOrphanedSalaryEntries()
  function listOrphanedSalaryEntries() {
    if (!_salaryData || !_rosterData) { console.log("Salary module not loaded for this league yet."); return []; }
    const currentUsernames = new Set(_rosterData.map(r => r.username));
    const orphans = Object.keys(_salaryData).filter(k => !currentUsernames.has(k) && (_salaryData[k]?.players || []).length);
    if (!orphans.length) { console.log("No orphaned salary entries found — every _salaryData key matches a current roster owner."); return []; }
    console.log(`${orphans.length} orphaned salary entr${orphans.length===1?"y":"ies"} (no current roster owns this username):`);
    orphans.forEach(k => console.log(`   "${k}" — ${_salaryData[k].players.length} player(s) with salary data`));
    console.log("Current roster owners for reference:", _rosterData.map(r => `${r.username} (${r.teamName})`));
    return orphans;
  }

  // Fills in salaries for players the new owner CURRENTLY has, using the old
  // (orphaned) owner's data as the source — without transferOwnership's
  // all-or-nothing move. Built for exactly the case where the new owner has
  // already made roster moves since taking over: some inherited players got
  // dropped (their old salary should NOT come back), and some new players
  // got added (those aren't touched — they're not in the old data anyway).
  // Only the intersection — players in the old salary list AND on the new
  // owner's CURRENT roster/IR/taxi — gets a salary written.
  // Console: await DLRSalaryCap.syncInheritedSalaries('old_username', 'new_username')
  //   Pass { overwrite: true } as a 3rd argument to replace a player's salary
  //   even if the new owner already has one entered for them.
  async function syncInheritedSalaries(oldUsername, newUsername, opts) {
    opts = opts || {};
    if (!_salaryData || !_storageKey || !_rosterData) { console.log("Salary module not loaded for this league yet."); return false; }
    const oldKey = String(oldUsername || "").toLowerCase().trim();
    const newKey = String(newUsername || "").toLowerCase().trim();
    if (!oldKey || !newKey) { console.log("Both old and new username are required."); return false; }
    const oldEntry = _salaryData[oldKey];
    if (!oldEntry || !(oldEntry.players || []).length) {
      console.log(`No salary data found under "${oldKey}". Run listOrphanedSalaryEntries() to see what's actually there.`);
      return false;
    }
    const newRoster = _rosterData.find(r => r.username === newKey);
    if (!newRoster) {
      console.log(`No current roster found for "${newKey}". Check the username matches exactly — run listOrphanedSalaryEntries() to see current owners.`);
      return false;
    }
    // Active roster + IR/reserve + taxi — salary cap can apply to all three
    // depending on league settings (irCapPct/taxiCapPct), so a player parked
    // on IR or taxi still counts as "currently on this roster" for matching.
    const currentPlayerIds = new Set([
      ...(newRoster.players || []), ...(newRoster.reserve || []), ...(newRoster.taxi || [])
    ].map(String));

    const prevNewEntry = _salaryData[newKey] ? JSON.parse(JSON.stringify(_salaryData[newKey])) : undefined;
    if (!_salaryData[newKey]) _salaryData[newKey] = { players: [] };
    const newPlayers = [...(_salaryData[newKey].players || [])];
    const existingIds = new Set(newPlayers.map(p => String(p.playerId)));

    const synced = [], skippedDropped = [], skippedAlreadyHasSalary = [];
    oldEntry.players.forEach(p => {
      const pid = String(p.playerId);
      if (!currentPlayerIds.has(pid)) { skippedDropped.push(p); return; } // no longer on this roster — don't re-add
      if (existingIds.has(pid) && !opts.overwrite) { skippedAlreadyHasSalary.push(p); return; } // already has a salary entry — don't clobber unless asked
      const idx = newPlayers.findIndex(np => String(np.playerId) === pid);
      const entry = { ...p, playerId: pid };
      if (idx >= 0) newPlayers[idx] = entry; else newPlayers.push(entry);
      synced.push(p);
    });

    console.log(`Matched ${synced.length} player(s) currently on "${newKey}"'s roster with salary data from "${oldKey}":`);
    synced.forEach(p => console.log(`   ${_playerName(p.playerId)} — $${p.salary} (${p.years||1}yr${p.holdout?", holdout":""})`));
    if (skippedDropped.length) {
      console.log(`${skippedDropped.length} player(s) from the old data are no longer on this roster (already dropped) — left alone:`);
      skippedDropped.forEach(p => console.log(`   ${_playerName(p.playerId)} — was $${p.salary}`));
    }
    if (skippedAlreadyHasSalary.length) {
      console.log(`${skippedAlreadyHasSalary.length} player(s) already had a salary entry under "${newKey}" and were left as-is (pass { overwrite: true } to replace them too):`);
      skippedAlreadyHasSalary.forEach(p => console.log(`   ${_playerName(p.playerId)}`));
    }
    if (!synced.length) { console.log("Nothing to save — no matches found."); return false; }

    let cleaned;
    try {
      cleaned = JSON.parse(JSON.stringify({ players: newPlayers }));
    } catch(e) {
      console.log(`Couldn't prepare data for saving: ${e.message}`);
      return false;
    }
    _salaryData[newKey] = cleaned;
    try {
      await _saveSalaryData();
    } catch(e) {
      if (prevNewEntry) _salaryData[newKey] = prevNewEntry; else delete _salaryData[newKey];
      console.log(`✗ Save failed, nothing was changed: ${e.message || e}`);
      console.log("Full error for debugging:", e);
      return false;
    }
    console.log(`✓ Synced ${synced.length} salary record(s) into "${newKey}" and saved. The old "${oldKey}" entry was left untouched — clean it up separately once you're confident everything transferred correctly.`);
    return true;
  }


  // roster changed hands and the new owner's cap is showing empty.
  // Does NOT touch anything else (transactions, standings, etc.) — only the
  // _salaryData entry this module owns.
  // Console: await DLRSalaryCap.transferOwnership('old_username', 'new_username')
  //   Pass { overwrite: true } as a 3rd argument if the new username already
  //   has some salary data you want replaced rather than merged.
  async function transferOwnership(oldUsername, newUsername, opts) {
    opts = opts || {};
    if (!_salaryData || !_storageKey) { console.log("Salary module not loaded for this league yet."); return false; }
    const oldKey = String(oldUsername || "").toLowerCase().trim();
    const newKey = String(newUsername || "").toLowerCase().trim();
    if (!oldKey || !newKey) { console.log("Both old and new username are required."); return false; }
    if (oldKey === newKey) { console.log("Old and new username are the same — nothing to do."); return false; }
    const oldEntry = _salaryData[oldKey];
    if (!oldEntry || !(oldEntry.players || []).length) {
      console.log(`No salary data found under "${oldKey}". Run listOrphanedSalaryEntries() to see what's actually there.`);
      return false;
    }
    const newEntry = _salaryData[newKey];
    if (newEntry && (newEntry.players || []).length && !opts.overwrite) {
      console.log(`"${newKey}" already has ${newEntry.players.length} player(s) with salary data. ` +
        `Re-run with a 3rd argument { overwrite: true } to replace it, or move the old data to a fresh key if you want to keep both sets.`);
      return false;
    }
    const movedCount = oldEntry.players.length;
    // Keep the previous state so a failed save can be rolled back in memory
    // rather than leaving _salaryData out of sync with what's actually on
    // Firebase.
    const prevNewEntry = newEntry ? { ...newEntry } : undefined;
    const prevOldEntry = { ...oldEntry };
    // Firebase's .set()/.update() rejects any value containing `undefined`
    // anywhere in it — a field that was merely absent when this entry was
    // last read back can still trip that on write. Round-tripping through
    // JSON strips undefined values the same way Firebase would need them
    // stripped, so a save that would otherwise throw a cryptic "contains
    // undefined in property..." error succeeds instead.
    let cleaned;
    try {
      cleaned = JSON.parse(JSON.stringify(oldEntry));
    } catch(e) {
      console.log(`Couldn't prepare "${oldKey}"'s data for saving — it may contain a value Firebase can't store (e.g. a function or circular reference). Error: ${e.message}`);
      return false;
    }
    _salaryData[newKey] = cleaned; // move (not merge) — new owner inherits exactly what the old one had
    delete _salaryData[oldKey];
    try {
      await _saveSalaryData();
    } catch(e) {
      // Roll back the in-memory change so a failed write doesn't leave this
      // session showing data that was never actually persisted.
      _salaryData[oldKey] = prevOldEntry;
      if (prevNewEntry) _salaryData[newKey] = prevNewEntry; else delete _salaryData[newKey];
      console.log(`✗ Save failed, nothing was changed: ${e.message || e}`);
      console.log("Full error for debugging:", e);
      return false;
    }
    console.log(`✓ Moved ${movedCount} player salary record(s) from "${oldKey}" to "${newKey}" and saved.`);
    return true;
  }

  // Returns true if salary data is fully loaded and rendered for this leagueKey.
  // Used by profile.js to skip redundant re-init when the background eager init
  // already completed before the user clicks the Roster tab.
  function isReady(leagueKey) {
    return _leagueKey === leagueKey && !!_settings && !!_rosterData && !!_salaryData;
  }

  return {
    init, preloadCap, reset, setView, setPos, selectTeam,
    isReady,
    openEditModal, savePlayerSalary, addAuctionWin, reconcileAuctionWins, forceRestoreAuctionSalaries,
    saveSettings,
    downloadTemplate, handleFileUpload, processBulkCSV, confirmBulkSave,
    getCapData, getTeamSalaryEntries,
    listOrphanedSalaryEntries, transferOwnership, syncInheritedSalaries,
    applyTransactions: _checkTransactions,  // exposed for manual trigger
  };

})();
