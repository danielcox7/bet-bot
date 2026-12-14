import React, { useState, useEffect } from "react";
import { getGreyhoundRaces, getMarketBook, getGreyhoundForm } from "./services/betfair";
import RaceMonitor from "./services/RaceMonitor";
import logo from "./assets/bet_bot_logo.jpg";
import packageJson from "../package.json";

const parseRaceMinutes = (timeStr) => {
  const m = timeStr?.match(/(\d+):(\d+)\s*([AP]M)?/i);
  if (!m) return null;
  let hour = parseInt(m[1], 10);
  const minute = parseInt(m[2], 10);
  const meridiem = m[3];
  if (meridiem) {
    const isPM = meridiem.toUpperCase() === "PM";
    if (hour === 12) hour = isPM ? 12 : 0;
    else if (isPM) hour += 12;
  }
  return hour * 60 + minute;
};

const extractTrap2LiveOdds = (marketBook, trap2SelectionId) => {
  if (!marketBook?.runners || !trap2SelectionId) return null;
  const runner = marketBook.runners.find((r) => r.selectionId === trap2SelectionId);
  if (!runner) return null;
  return (
    runner.ex?.availableToLay?.[0]?.price ??
    runner.lastPriceTraded ??
    runner.ex?.availableToBack?.[0]?.price ??
    null
  );
};

const App = () => {
  const TELEGRAM_BOT_TOKEN = import.meta.env.VITE_TELEGRAM_BOT_TOKEN;
  const TELEGRAM_CHAT_ID = import.meta.env.VITE_TELEGRAM_CHAT_ID;

  const sendTelegramAlert = async (message) => {
    if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
      console.warn("Telegram credentials are missing");
      return;
    }
    try {
      const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage?chat_id=${TELEGRAM_CHAT_ID}&text=${encodeURIComponent(message)}`;
      const response = await fetch(url);
      if (!response.ok) {
        const errText = await response.text();
        console.error("Telegram API error:", response.status, errText);
      }
    } catch (err) {
      console.error("Failed to send Telegram alert:", err);
    }
  };

  const [races, setRaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [monitoringMarketId, setMonitoringMarketId] = useState(null);
  const [qualifiedRaces, setQualifiedRaces] = useState(() => {
    try {
      const stored = localStorage.getItem("betbot_qualified_races");
      return stored ? JSON.parse(stored) : [];
    } catch (e) {
      return [];
    }
  });

  const [autoLayEnabled, setAutoLayEnabled] = useState(() =>
    JSON.parse(localStorage.getItem("betbot_autoLayEnabled") || "false")
  );
  const [maxLoss, setMaxLoss] = useState(() =>
    parseFloat(localStorage.getItem("betbot_maxLoss") || "10")
  );
  const [simulationMode, setSimulationMode] = useState(() =>
    JSON.parse(localStorage.getItem("betbot_simulationMode") || "true")
  );

  const handleAutoLayEnabledToggle = (val) => {
    setAutoLayEnabled(val);
    localStorage.setItem("betbot_autoLayEnabled", JSON.stringify(val));
  };

  const handleMaxLossChange = (val) => {
    const num = parseFloat(val);
    setMaxLoss(val);
    if (!isNaN(num) && num > 0) {
      localStorage.setItem("betbot_maxLoss", num.toString());
    }
  };

  const handleSimulationModeChange = (val) => {
    setSimulationMode(val);
    localStorage.setItem("betbot_simulationMode", JSON.stringify(val));
  };

  const [showQualifiedOnly, setShowQualifiedOnly] = useState(false);
  const [formData, setFormData] = useState({});
  const [formLoading, setFormLoading] = useState(false);
  const [formProgress, setFormProgress] = useState({ done: 0, total: 0 });
  const [formSource, setFormSource] = useState(() => {
    try {
      return localStorage.getItem("betbot_form_source") || "rp";
    } catch {
      return "rp";
    }
  });

  const handleFormSourceChange = (val) => {
    const next = val === "gbgb" ? "gbgb" : "rp";
    setFormSource(next);
    setFormData({});
    try {
      localStorage.setItem("betbot_form_source", next);
    } catch (e) {
      console.error("Error saving form source:", e);
    }
  };
  const [liveTrap2Odds, setLiveTrap2Odds] = useState({});
  const [oddsLoading, setOddsLoading] = useState(false);

  const [showRecommendedOnly, setShowRecommendedOnly] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("betbot_show_recommended_only") || "false");
    } catch (e) {
      return false;
    }
  });

  const handleToggleRecommended = (val) => {
    setShowRecommendedOnly(val);
    try {
      localStorage.setItem("betbot_show_recommended_only", JSON.stringify(val));
    } catch (e) {
      console.error("Error saving Recommended toggle:", e);
    }
  };

  const [showTrap1CDOnly, setShowTrap1CDOnly] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("betbot_show_trap1_cd_only") || "false");
    } catch (e) {
      return false;
    }
  });

  const handleToggleTrap1CD = (val) => {
    setShowTrap1CDOnly(val);
    try {
      localStorage.setItem("betbot_show_trap1_cd_only", JSON.stringify(val));
    } catch (e) {
      console.error("Error saving Trap 1 CD toggle:", e);
    }
  };

  const [showTrap1WonOnly, setShowTrap1WonOnly] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("betbot_show_trap1_won_only") || "false");
    } catch (e) {
      return false;
    }
  });

  const handleToggleTrap1Won = (val) => {
    setShowTrap1WonOnly(val);
    try {
      localStorage.setItem("betbot_show_trap1_won_only", JSON.stringify(val));
    } catch (e) {
      console.error("Error saving Trap 1 Won toggle:", e);
    }
  };

  const [showCoreStrategyOnly, setShowCoreStrategyOnly] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("betbot_show_core_strategy") || "false");
    } catch (e) {
      return false;
    }
  });

  const handleToggleCoreStrategy = (val) => {
    setShowCoreStrategyOnly(val);
    try {
      localStorage.setItem("betbot_show_core_strategy", JSON.stringify(val));
    } catch (e) {
      console.error("Error saving Core Strategy toggle:", e);
    }
  };

  const toggleQualified = async (raceId) => {
    const isCurrentlyQualified = qualifiedRaces.includes(raceId);
    if (isCurrentlyQualified) {
      setQualifiedRaces((prev) => prev.filter((id) => id !== raceId));
      localStorage.removeItem(`betbot_alert_sent_${raceId}`);
      return;
    }
    setQualifiedRaces((prev) => [...prev, raceId]);
  };

  // Monitor qualified races and trigger 0-2 minutes before start
  useEffect(() => {
    if (!races || races.length === 0 || qualifiedRaces.length === 0) return;

    const intervalId = setInterval(() => {
      const now = new Date();

      qualifiedRaces.forEach(async (raceId) => {
        if (localStorage.getItem(`betbot_alert_sent_${raceId}`)) return;

        const race = races.find((r) => r.id === raceId);
        if (!race) return;

        const raceMins = parseRaceMinutes(race.time);
        if (raceMins === null) return;

        const raceStartTime = new Date(now);
        raceStartTime.setHours(Math.floor(raceMins / 60), raceMins % 60, 0, 0);

        const diffMs = raceStartTime - now;
        const diffMinutes = Math.floor(diffMs / 60000);

        if (diffMinutes >= 0 && diffMinutes <= 2) {
          localStorage.setItem(`betbot_alert_sent_${raceId}`, "true");

          let msg = `🚨 Qualified Race Starting Soon: ${race.time} ${race.venue} (${race.name})\n`;
          const trap2 = race.runners?.find((r) => r.runnerName.match(/^2\.\s/));
          const raceForm = formData[race.id];

          if (raceForm?.trap2GradeDrop) {
            msg += `\n⚠️ Warning: Trap 2 dropped in grade (${raceForm.trap2LastRace?.raceClass} → ${raceForm.trap2LastRace?.todayClass})`;
          }

          if (autoLayEnabled && trap2) {
            // Check live Trap 2 odds on Betfair before placing lay (skip if < 4.0)
            let liveOdds = null;
            try {
              const mb = await getMarketBook(race.id);
              liveOdds = extractTrap2LiveOdds(mb, trap2.selectionId);
              if (liveOdds !== null) {
                setLiveTrap2Odds((prev) => ({ ...prev, [race.id]: liveOdds }));
              }
            } catch (err) {
              console.warn("Could not check live Trap 2 odds before auto-lay:", err.message);
            }

            if (liveOdds !== null && liveOdds < 4.0) {
              msg += `\n⏭️ Skipped Auto-LAY for Trap 2 (${trap2.runnerName}): Live odds ${liveOdds.toFixed(2)} < 4.0`;
            } else {
              const oddsNote = liveOdds !== null ? ` (Live: ${liveOdds.toFixed(2)})` : "";
              if (simulationMode) {
                msg += `\n🧪 [SIMULATION] Auto-LAY Triggered for Trap 2 (${trap2.runnerName})${oddsNote}\nMax Loss: £${maxLoss}`;
              } else {
                msg += `\n🚀 [LIVE] Placing Auto-LAY for Trap 2 (${trap2.runnerName})${oddsNote}\nMax Loss: £${maxLoss}`;
                try {
                  const res = await fetch("/api/place-sp-bet", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      marketId: race.id,
                      selectionId: trap2.selectionId,
                      maxLoss: maxLoss,
                    }),
                  });
                  if (!res.ok) {
                    msg += `\n❌ Bet Placement Failed: ${res.statusText}`;
                  } else {
                    msg += `\n✅ Bet Placed Successfully!`;
                  }
                } catch (err) {
                  msg += `\n❌ Bet Placement Error: ${err.message}`;
                }
              }
            }
          } else if (autoLayEnabled && !trap2) {
            msg += `\n⚠️ Auto-LAY Failed: Trap 2 not found in this race.`;
          }

          await sendTelegramAlert(msg);
        }
      });
    }, 10000);

    return () => clearInterval(intervalId);
  }, [races, qualifiedRaces, autoLayEnabled, maxLoss, simulationMode, formData]);

  useEffect(() => {
    try {
      localStorage.setItem("betbot_qualified_races", JSON.stringify(qualifiedRaces));
    } catch (e) {
      console.error("Error saving qualified races to localStorage:", e);
    }
  }, [qualifiedRaces]);

  const [selectedTrap, setSelectedTrap] = useState(() => {
    try {
      return localStorage.getItem("betbot_selected_trap") || "ALL";
    } catch (e) {
      return "ALL";
    }
  });

  const [selectedTrack, setSelectedTrack] = useState(() => {
    try {
      return localStorage.getItem("betbot_selected_track") || "ALL";
    } catch (e) {
      return "ALL";
    }
  });

  const handleTrackChange = (val) => {
    setSelectedTrack(val);
    try {
      localStorage.setItem("betbot_selected_track", val);
    } catch (e) {
      console.error("Error saving selected track to localStorage:", e);
    }
  };

  const handleTrapChange = (val) => {
    setSelectedTrap(val);
    try {
      localStorage.setItem("betbot_selected_trap", val);
    } catch (e) {
      console.error("Error saving selected trap to localStorage:", e);
    }
  };

  const fetchRaces = async () => {
    setMonitoringMarketId(null);
    setLoading(true);
    try {
      const data = await getGreyhoundRaces();
      setRaces(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error("Error fetching races:", err);
      setRaces([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRaces();
  }, []);

  // Fetch Trap 1 & Trap 2 GBGB form in small chunks to avoid serverless timeouts
  useEffect(() => {
    if (!races || races.length === 0) return;

    let isMounted = true;
    const fetchForm = async () => {
      try {
        setFormLoading(true);
        const racePayload = races
          .map((r) => {
            const trap1 = r.runners?.find((runner) => runner.runnerName.match(/^1\.\s/));
            const trap2 = r.runners?.find((runner) => runner.runnerName.match(/^2\.\s/));
            const classMatch = r.name?.match(/^([A-Z]+\d+)\b/i);
            return {
              id: r.id,
              time: r.time,
              trap1Dog: trap1?.runnerName || "",
              trap2Dog: trap2?.runnerName || "",
              venue: r.venue,
              distance: r.distance || r.name,
              raceClass: classMatch ? classMatch[1].toUpperCase() : null,
            };
          })
          .filter((r) => r.trap1Dog);

        if (racePayload.length === 0) return;

        setFormProgress({ done: 0, total: racePayload.length });
        const chunkSize = 3;
        const chunks = [];
        for (let i = 0; i < racePayload.length; i += chunkSize) {
          chunks.push(racePayload.slice(i, i + chunkSize));
        }

        // Process 2 chunks at a time so UI updates smoothly and stays within timeouts
        let completed = 0;
        for (let i = 0; i < chunks.length; i += 2) {
          const pair = chunks.slice(i, i + 2);
          const pairResults = await Promise.all(
            pair.map((chunk) =>
              getGreyhoundForm(chunk, formSource).catch((err) => {
                console.error("Form batch error:", err);
                return {};
              })
            )
          );
          if (!isMounted) return;
          const merged = Object.assign({}, ...pairResults);
          completed += pair.reduce((sum, c) => sum + c.length, 0);
          setFormData((prev) => ({ ...prev, ...merged }));
          setFormProgress({ done: completed, total: racePayload.length });
        }
      } catch (err) {
        console.error("Error fetching greyhound form:", err);
      } finally {
        if (isMounted) setFormLoading(false);
      }
    };

    fetchForm();
    return () => {
      isMounted = false;
    };
  }, [races, formSource]);

  // Automatic daily cleanup of stale localStorage entries
  useEffect(() => {
    if (!races?.length) return;

    const todayIds = new Set(races.map((r) => r.id));
    const cleanKey = (prefix) => {
      Object.keys(localStorage).forEach((key) => {
        if (!key.startsWith(prefix)) return;
        const id = key.replace(prefix, "");
        if (!todayIds.has(id)) {
          localStorage.removeItem(key);
        }
      });
    };

    cleanKey("betbot_odds_");
    cleanKey("betbot_alert_sent_");

    const lastClear = localStorage.getItem("betbot_last_clear");
    const today = new Date().toISOString().slice(0, 10);
    if (lastClear !== today) {
      localStorage.setItem("betbot_qualified_races", JSON.stringify([]));
      localStorage.setItem("betbot_last_clear", today);
      setQualifiedRaces([]);
    }
  }, [races]);

  const handleMonitorClick = (raceId) => {
    setMonitoringMarketId((prevId) => (prevId === raceId ? null : raceId));
  };

  // Compute filtered & sorted upcoming races
  const now = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();

  const visibleRaces = races
    .filter((race) => {
      if (selectedTrack !== "ALL" && race.venue !== selectedTrack) return false;
      if (showQualifiedOnly && !qualifiedRaces.includes(race.id)) return false;
      if (showRecommendedOnly && !formData[race.id]?.recommended) return false;
      if (showTrap1CDOnly && !formData[race.id]?.isCDWinner) return false;
      if (showTrap1WonOnly && !formData[race.id]?.trap1Won) return false;
      if (showCoreStrategyOnly && !formData[race.id]?.qualifies) return false;

      const raceMins = parseRaceMinutes(race.time);
      if (raceMins === null) return true;
      return raceMins >= nowMins;
    })
    .sort((a, b) => (parseRaceMinutes(a.time) ?? 0) - (parseRaceMinutes(b.time) ?? 0));

  const checkLiveTrap2Odds = async () => {
    if (visibleRaces.length === 0) return;
    setOddsLoading(true);
    try {
      const targetRaces = visibleRaces.slice(0, 30); // Cap at 30 visible races per click
      const chunkSize = 5;
      for (let i = 0; i < targetRaces.length; i += chunkSize) {
        const chunk = targetRaces.slice(i, i + chunkSize);
        const batchUpdates = {};
        await Promise.all(
          chunk.map(async (race) => {
            const trap2 = race.runners?.find((r) => r.runnerName.match(/^2\.\s/));
            if (!trap2) return;
            try {
              const mb = await getMarketBook(race.id);
              const price = extractTrap2LiveOdds(mb, trap2.selectionId);
              if (price !== null) {
                batchUpdates[race.id] = price;
              }
            } catch (err) {
              console.warn(`Live odds check failed for ${race.id}:`, err.message);
            }
          })
        );
        setLiveTrap2Odds((prev) => ({ ...prev, ...batchUpdates }));
      }
    } finally {
      setOddsLoading(false);
    }
  };

  const formProgressText = formLoading
    ? `(${formProgress.done}/${formProgress.total || "..."})`
    : "";

  return (
    <div style={styles.container} className="app-container">
      <header style={styles.header}>
        <img src={logo} alt="Bet Bot Logo" style={styles.logo} />
        <h1 style={{ margin: "0 0 0.5rem 0", fontSize: "1.5rem" }}>
          Bet Bot{" "}
          <span
            style={{
              fontSize: "0.85rem",
              color: "#6c757d",
              fontWeight: "600",
              backgroundColor: "#e9ecef",
              padding: "2px 8px",
              borderRadius: "12px",
              marginLeft: "6px",
            }}
          >
            v{packageJson.version}
          </span>
        </h1>
        <p style={styles.status}>
          Greyhound Markets:{" "}
          <span style={styles.online}>{loading ? "Syncing..." : "Live"}</span>
          <button
            onClick={fetchRaces}
            style={styles.refreshButton}
            disabled={loading}
          >
            {loading ? "..." : "↻"}
          </button>
        </p>
        <div style={{ display: "flex", gap: "1rem" }}>
          <button
            onClick={() => sendTelegramAlert("Test Telegram alert from Bet Bot")}
            style={styles.button}
          >
            Test Telegram
          </button>
        </div>

        <div
          className="controls-bar"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "center",
            gap: "1rem",
            backgroundColor: "#fff",
            padding: "0.75rem 1.25rem",
            borderRadius: "10px",
            marginTop: "1rem",
            boxShadow: "0 2px 8px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.5rem",
              fontWeight: "600",
              fontSize: "0.9rem",
              cursor: "pointer",
            }}
          >
            <span>Auto-LAY (SP ≥ 4.0):</span>
            <input
              type="checkbox"
              checked={autoLayEnabled}
              onChange={(e) => handleAutoLayEnabledToggle(e.target.checked)}
              style={{ width: "18px", height: "18px", cursor: "pointer" }}
            />
          </label>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem",
              fontSize: "0.85rem",
              fontWeight: "600",
            }}
          >
            Max Loss (£):
            <input
              type="number"
              min="1"
              max="100"
              value={maxLoss}
              onChange={(e) => handleMaxLossChange(e.target.value)}
              style={{
                width: "60px",
                padding: "4px 6px",
                borderRadius: "4px",
                border: "1px solid #ccc",
                textAlign: "center",
                fontWeight: "bold",
              }}
            />
          </label>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem",
              fontSize: "0.85rem",
              fontWeight: "600",
            }}
          >
            Mode:
            <select
              value={simulationMode ? "test" : "live"}
              onChange={(e) => handleSimulationModeChange(e.target.value === "test")}
              style={{
                padding: "4px 8px",
                borderRadius: "4px",
                border: "1px solid #ccc",
                fontWeight: "bold",
                backgroundColor: simulationMode ? "#fff3cd" : "#d1e7dd",
              }}
            >
              <option value="test">🧪 Test / Simulation</option>
              <option value="live">🚀 Live Money</option>
            </select>
          </label>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "0.4rem",
              fontSize: "0.85rem",
              fontWeight: "600",
            }}
          >
            Form API:
            <select
              value={formSource}
              onChange={(e) => handleFormSourceChange(e.target.value)}
              disabled={formLoading}
              aria-label="Form data source"
              style={{
                padding: "4px 8px",
                borderRadius: "4px",
                border: "1px solid #ccc",
                fontWeight: "bold",
                backgroundColor: formSource === "rp" ? "#cfe2ff" : "#e2e3e5",
                cursor: formLoading ? "wait" : "pointer",
              }}
            >
              <option value="rp">📰 Racing Post</option>
              <option value="gbgb">🇬🇧 GBGB API</option>
            </select>
          </label>
        </div>
      </header>

      <main style={styles.content}>
        <section style={styles.card} className="app-card">
          <div style={styles.cardHeader} className="card-header">
            <h2 style={styles.cardTitle}>
              Today's Races ({visibleRaces.length})
            </h2>
            <button
              onClick={checkLiveTrap2Odds}
              disabled={oddsLoading || visibleRaces.length === 0}
              style={{
                ...styles.button,
                backgroundColor: "#198754",
                opacity: oddsLoading || visibleRaces.length === 0 ? 0.6 : 1,
              }}
            >
              {oddsLoading ? "Checking T2 Odds..." : "🔄 Check T2 Live Odds"}
            </button>
          </div>

          <div className="filter-bar">
            <select
              value={selectedTrack}
              onChange={(e) => handleTrackChange(e.target.value)}
              style={styles.trackFilter}
              className="filter-select"
              aria-label="Filter by venue"
            >
              <option value="ALL">All Venues</option>
              {Array.from(new Set(races.map((race) => race.venue))).map((venue) => (
                <option key={venue} value={venue}>
                  {venue}
                </option>
              ))}
            </select>
            <select
              value={selectedTrap}
              onChange={(e) => handleTrapChange(e.target.value)}
              style={styles.trapFilter}
              className="filter-select"
              aria-label="Filter by trap"
            >
              <option value="ALL">All Traps</option>
              <option value="1">Trap 1</option>
              <option value="2">Trap 2</option>
              <option value="3">Trap 3</option>
              <option value="4">Trap 4</option>
              <option value="5">Trap 5</option>
              <option value="6">Trap 6</option>
            </select>
            <label style={styles.checkboxLabel} className="filter-checkbox-label">
              <input
                type="checkbox"
                checked={showQualifiedOnly}
                onChange={() => setShowQualifiedOnly((prev) => !prev)}
                style={styles.checkbox}
              />
              Show Qualified Only
            </label>
            <label
              className="filter-pill"
              style={{
                ...styles.filterPill,
                backgroundColor: showRecommendedOnly ? "#198754" : "#fff",
                color: showRecommendedOnly ? "#fff" : "#0f5132",
                border: "1px solid #198754",
              }}
            >
              <input
                type="checkbox"
                checked={showRecommendedOnly}
                onChange={(e) => handleToggleRecommended(e.target.checked)}
                style={styles.checkbox}
              />
              ⭐ Recommended (T1 C&D + No T2 Drop) {formProgressText}
            </label>
            <label
              className="filter-pill"
              style={{
                ...styles.filterPill,
                backgroundColor: showTrap1CDOnly ? "#d1e7dd" : "#fff",
                color: showTrap1CDOnly ? "#0f5132" : "#333",
                border: showTrap1CDOnly ? "1px solid #198754" : "1px solid #ccc",
              }}
            >
              <input
                type="checkbox"
                checked={showTrap1CDOnly}
                onChange={(e) => handleToggleTrap1CD(e.target.checked)}
                style={styles.checkbox}
              />
              🏆 T1 C&D Winner {formProgressText}
            </label>
            <label
              className="filter-pill"
              style={{
                ...styles.filterPill,
                backgroundColor: showTrap1WonOnly ? "#cff4fc" : "#fff",
                color: showTrap1WonOnly ? "#055160" : "#333",
                border: showTrap1WonOnly ? "1px solid #0dcaf0" : "1px solid #ccc",
              }}
            >
              <input
                type="checkbox"
                checked={showTrap1WonOnly}
                onChange={(e) => handleToggleTrap1Won(e.target.checked)}
                style={styles.checkbox}
              />
              🎯 T1 Won Last {formProgressText}
            </label>
            <label
              className="filter-pill"
              style={{
                ...styles.filterPill,
                backgroundColor: showCoreStrategyOnly ? "#fff3cd" : "#fff",
                color: showCoreStrategyOnly ? "#856404" : "#333",
                border: showCoreStrategyOnly ? "1px solid #ffc107" : "1px solid #ccc",
              }}
            >
              <input
                type="checkbox"
                checked={showCoreStrategyOnly}
                onChange={(e) => handleToggleCoreStrategy(e.target.checked)}
                style={styles.checkbox}
              />
              ⚡ T1 Won + T2 Prev &gt;4 {formProgressText}
            </label>
          </div>

          {loading ? (
            <p style={styles.placeholderText}>Connecting to Betfair Exchange...</p>
          ) : visibleRaces.length > 0 ? (
            <div
              className="table-wrapper"
              tabIndex={0}
              role="region"
              aria-label="Today's greyhound races"
            >
              <table className="races-table">
                <thead>
                  <tr style={styles.tableHeaderRow}>
                    <th style={styles.tableHeader}>Time</th>
                    <th style={styles.tableHeader}>Venue</th>
                    <th style={styles.tableHeader}>Market</th>
                    <th style={styles.tableHeader}>Trap 1 Form</th>
                    <th style={styles.tableHeader}>Trap 2 Info (Lay ≥ 4.0)</th>
                    <th style={styles.tableHeader}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRaces.map((race) => {
                    const rf = formData[race.id];
                    const livePrice = liveTrap2Odds[race.id];
                    const isQualified = qualifiedRaces.includes(race.id);
                    return (
                      <React.Fragment key={race.id}>
                        <tr
                          className={`race-row${isQualified ? " is-qualified" : ""}`}
                          onClick={() => toggleQualified(race.id)}
                        >
                          <th scope="row" style={styles.tableCell} className="race-time-cell">
                            <span>{race.time}</span>
                            {isQualified && (
                              <span
                                style={{
                                  fontSize: "0.72rem",
                                  color: "#0f5132",
                                  backgroundColor: "#badbcc",
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: "600",
                                  marginLeft: "6px",
                                }}
                              >
                                ✓ Qualified
                              </span>
                            )}
                          </th>
                          <td style={styles.tableCell} className="race-venue-cell">{race.venue}</td>
                          <td style={styles.tableCell} className="race-market-cell">{race.name}</td>

                          {/* Trap 1 form cell */}
                          <td style={styles.tableCell} className="race-t1-cell">
                            {rf?.isCDWinner ? (
                              <span
                                style={{
                                  backgroundColor: "#d1e7dd",
                                  color: "#0f5132",
                                  padding: "4px 8px",
                                  borderRadius: "6px",
                                  fontSize: "0.8rem",
                                  fontWeight: "bold",
                                  border: "1px solid #badbcc",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "4px",
                                }}
                              >
                                🏆 C&D Winner ({rf.lastRace?.track} {rf.lastRace?.dist}m)
                              </span>
                            ) : rf?.trap1Won ? (
                              <span
                                style={{
                                  backgroundColor: "#cff4fc",
                                  color: "#055160",
                                  padding: "3px 8px",
                                  borderRadius: "6px",
                                  fontSize: "0.75rem",
                                  fontWeight: "bold",
                                  border: "1px solid #9eeaf9",
                                }}
                              >
                                🎯 Won last ({rf.lastRace?.track} {rf.lastRace?.dist}m)
                              </span>
                            ) : rf?.lastRace ? (
                              <span
                                style={{
                                  backgroundColor: "#f8f9fa",
                                  color: "#6c757d",
                                  padding: "3px 8px",
                                  borderRadius: "6px",
                                  fontSize: "0.75rem",
                                  border: "1px solid #e9ecef",
                                }}
                              >
                                {rf.lastRace.posText || `${rf.lastRace.pos}th`} ({rf.lastRace.track} {rf.lastRace.dist}m)
                              </span>
                            ) : formLoading ? (
                              <span style={{ color: "#adb5bd", fontSize: "0.75rem", fontStyle: "italic" }}>
                                loading...
                              </span>
                            ) : (
                              <span style={{ color: "#ced4da" }}>-</span>
                            )}
                          </td>

                          {/* Trap 2 info cell: live odds today + grade status + previous SP */}
                          <td style={styles.tableCell} className="race-t2-cell">
                            <div className="race-t2-badges">
                              {livePrice != null && (
                                <span
                                  style={{
                                    backgroundColor: livePrice >= 4.0 ? "#d1e7dd" : "#f8d7da",
                                    color: livePrice >= 4.0 ? "#0f5132" : "#842029",
                                    border: livePrice >= 4.0 ? "1px solid #badbcc" : "1px solid #f5c2c7",
                                    padding: "2px 7px",
                                    borderRadius: "6px",
                                    fontSize: "0.78rem",
                                    fontWeight: "bold",
                                  }}
                                >
                                  {livePrice >= 4.0 ? "✅" : "❌"} Live: {livePrice.toFixed(2)}{" "}
                                  {livePrice < 4.0 ? "(Skip <4)" : ""}
                                </span>
                              )}

                              {rf?.trap2GradeDrop ? (
                                <span
                                  style={{
                                    backgroundColor: "#f8d7da",
                                    color: "#842029",
                                    border: "1px solid #f5c2c7",
                                    padding: "2px 6px",
                                    borderRadius: "6px",
                                    fontSize: "0.72rem",
                                    fontWeight: "bold",
                                  }}
                                >
                                  ⚠️ Grade Drop ({rf.trap2LastRace?.raceClass} →{" "}
                                  {rf.trap2LastRace?.todayClass}) — Skip
                                </span>
                              ) : rf?.trap2GradeStatus === "same" || rf?.trap2GradeStatus === "up" ? (
                                <span
                                  style={{
                                    backgroundColor: "#eef6ff",
                                    color: "#0c5460",
                                    border: "1px solid #bee5eb",
                                    padding: "2px 6px",
                                    borderRadius: "6px",
                                    fontSize: "0.72rem",
                                  }}
                                >
                                  Grade: {rf.trap2LastRace?.raceClass} → {rf.trap2LastRace?.todayClass}
                                </span>
                              ) : null}

                              {rf?.trap2LastOdds != null ? (
                                <span
                                  style={{
                                    backgroundColor: rf.trap2OddsOk ? "#fff3cd" : "#f8f9fa",
                                    color: rf.trap2OddsOk ? "#856404" : "#6c757d",
                                    border: rf.trap2OddsOk ? "1px solid #ffc107" : "1px solid #e9ecef",
                                    padding: "2px 7px",
                                    borderRadius: "6px",
                                    fontSize: "0.75rem",
                                    fontWeight: rf.trap2OddsOk ? "bold" : "normal",
                                  }}
                                >
                                  {rf.trap2OddsOk ? "⚡ " : ""}Prev SP: {rf.trap2LastOdds.toFixed(2)}
                                </span>
                              ) : formLoading && !rf ? (
                                <span style={{ color: "#adb5bd", fontSize: "0.75rem", fontStyle: "italic" }}>
                                  loading...
                                </span>
                              ) : !rf?.trap2GradeDrop && livePrice == null ? (
                                <span style={{ color: "#ced4da" }}>-</span>
                              ) : null}
                            </div>
                          </td>

                          <td style={styles.tableCell} className="race-action-cell">
                            <button
                              style={styles.button}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleMonitorClick(race.id);
                              }}
                            >
                              {monitoringMarketId === race.id ? "Close Monitor" : "Monitor"}
                            </button>
                          </td>
                        </tr>
                        {monitoringMarketId === race.id && (
                          <tr style={styles.monitorRow} className="race-monitor-row">
                            <td colSpan="6" style={styles.monitorCell}>
                              <RaceMonitor
                                marketId={race.id}
                                raceName={race.name}
                                runners={race.runners}
                                selectedTrap={selectedTrap}
                              />
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p style={styles.placeholderText}>
              {races.length > 0
                ? "No upcoming races match the active filters."
                : "No greyhound races found for today."}
            </p>
          )}
        </section>
      </main>
    </div>
  );
};

const styles = {
  container: {
    minHeight: "100vh",
    backgroundColor: "#f8f9fa",
    color: "#212529",
    fontFamily: "system-ui, -apple-system, sans-serif",
    padding: "2rem",
  },
  header: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    textAlign: "center",
    marginBottom: "3rem",
  },
  logo: {
    width: "120px",
    height: "120px",
    borderRadius: "24px",
    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.15)",
    marginBottom: "1rem",
  },
  status: {
    fontSize: "0.9rem",
    color: "#6c757d",
    textTransform: "uppercase",
    letterSpacing: "1px",
  },
  online: { color: "#198754", fontWeight: "bold" },
  content: { maxWidth: "980px", margin: "0 auto" },
  card: {
    backgroundColor: "#fff",
    padding: "2rem",
    borderRadius: "12px",
    boxShadow: "0 4px 6px rgba(0,0,0,0.05)",
    border: "1px solid #e9ecef",
  },
  cardTitle: {
    margin: "0",
  },
  cardHeader: {
    display: "flex",
    flexWrap: "wrap",
    gap: "0.75rem",
    justifyContent: "space-between",
    alignItems: "center",
    borderBottom: "2px solid #f8f9fa",
    paddingBottom: "1rem",
    marginBottom: "1rem",
  },
  trapFilter: {
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px solid #ccc",
    fontSize: "0.85rem",
    fontWeight: "600",
    backgroundColor: "#fff",
    color: "#333",
    outline: "none",
    cursor: "pointer",
    boxShadow: "0 2px 4px rgba(0,0,0,0.05)",
  },
  checkbox: {
    margin: "0",
    cursor: "pointer",
  },
  checkboxLabel: {
    fontSize: "0.85rem",
    color: "#212529",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    cursor: "pointer",
  },
  filterPill: {
    fontSize: "0.83rem",
    borderRadius: "6px",
    padding: "4px 10px",
    cursor: "pointer",
    fontWeight: "600",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    boxShadow: "0 2px 4px rgba(0,0,0,0.05)",
  },
  qualifiedRow: {
    backgroundColor: "#eafae8",
  },
  trackFilter: {
    padding: "6px 12px",
    borderRadius: "6px",
    border: "1px solid #ccc",
    fontSize: "0.85rem",
    fontWeight: "600",
    backgroundColor: "#fff",
    color: "#333",
    outline: "none",
    cursor: "pointer",
    boxShadow: "0 2px 4px rgba(0,0,0,0.05)",
  },
  placeholderText: { color: "#adb5bd", fontStyle: "italic" },
  table: { width: "100%", borderCollapse: "collapse", marginTop: "1rem" },
  tableHeaderRow: { textAlign: "left", borderBottom: "1px solid #dee2e6" },
  tableHeader: { padding: "12px", color: "#495057", fontWeight: "600" },
  tableRow: { borderBottom: "1px solid #f8f9fa" },
  tableCell: { padding: "12px", fontSize: "0.95rem" },
  button: {
    backgroundColor: "#0052cc",
    color: "white",
    border: "none",
    padding: "6px 12px",
    borderRadius: "6px",
    cursor: "pointer",
    fontSize: "0.85rem",
  },
  refreshButton: {
    marginLeft: "0.5rem",
    padding: "2px 8px",
    borderRadius: "4px",
    border: "1px solid #ced4da",
    backgroundColor: "#fff",
    cursor: "pointer",
  },
  monitorRow: {
    backgroundColor: "#e9f5ff",
  },
  monitorCell: {
    padding: "0",
    borderTop: "none",
    backgroundColor: "transparent",
  },
};

export default App;
