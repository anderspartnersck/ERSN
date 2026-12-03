/* ER$N ENGINE — async, agent-driven JS engine (v2).
   Faithful to engine.py's balance (meters, collapse, Juice/movement loop, victory + Final
   Favor) but every decision now flows through a per-player `agent`, so a human seat and the
   reaction/targeting/asset-modifier systems (P2) can pause resolution mid-turn.

   - BotAgent reproduces the headless sim's RNG behavior → bot-only games keep the validated balance.
   - HumanAgent (set by the UI) returns Promises resolved by player clicks.
   - Lineup entries are objects {card, up, dirty, mods:[]}; mods are place-on-top retags with timers.

   Runs in the browser (attaches to window) and under Node (attaches to globalThis) for the
   headless harness in scripts/. */
(function (global) {
  'use strict';

  // ---- seedable RNG (mulberry32) with a Python-random-ish surface ----
  function makeRng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    function next() {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    return {
      random: next,
      randint: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),     // inclusive
      randrange: (n) => Math.floor(next() * n),
      choice: (arr) => arr[Math.floor(next() * arr.length)],
      shuffle(arr) { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1));[arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; },
      sample(arr, k) { const c = arr.slice(); this.shuffle(c); return c.slice(0, k); },
    };
  }

  const MAX_HYPE = 8;
  const BURNOUT_RISK = 8;   // "If your Risk reaches 8: … you BURN OUT" (RULES.md)

  // ---- CANONICAL BOARD TRACK ---------------------------------------------------
  // Re-scoped to the PRINTED GOLDEN board (golden2 art, retired 2026-10-13 — the track it fixed stays) — now the canonical
  // truth. 12-position ring traced in path order from the START button (bottom-left):
  //   0-3  LEFT column bottom->top   : MARKET($) · ASSET(Ae) · SEC(shield+eye) · MARKET($)
  //   4    TOP-RIGHT "TO MARKET" door (blank gold — NOT a deck space, can't end on it)
  //   5-8  RIGHT column top->bottom  : MARKET($) · MARKET($) · SEC(shield) · MARKET($)
  //   9-11 BOTTOM inner turn R->L    : SEC(GLOBAL DECK) · ASSET · MARKET(MARKET DECK)
  // The printed MARKET/SEC/ASSET rhythm is THEME, not literal mod-3 -> EXPLICIT per-index
  // deck table (read off the tile faces). Distribution over the 11 deck tiles:
  // MARKET x6, SEC x3, ASSET x2. See docs/BOARD-SPACES.md. (Mirrors reference/engine.py.)
  const LOOP_N = 12;
  const DOOR_SPACES = new Set([4]);
  const LOUNGE_EXITS = new Set([3, 5]);   // the two tower-top tiles flanking the door — UI/board hint only
  const DECK_BY_INDEX = {
    0: 'Market', 1: 'Asset', 2: 'SEC', 3: 'Market',
    /* 4 = TO MARKET door, no deck */
    5: 'Market', 6: 'Market', 7: 'SEC', 8: 'Market',
    9: 'SEC', 10: 'Asset', 11: 'Market',
  };
  // ---- THE PRINTED CORE TRACK (Joe 2026-11-02: "make the video game match the rules") -------------
  // Read off the printed CORE board (PDF FOR PRINT CORE / assets/board/coreprint.png): 12 squares +
  // the TO MARKET door crossing the top of the Tower. Path order from the START CIRCLE (bottom-left):
  //   0-4   LEFT column bottom->top : $ · SEC · ASSET · $ · SEC
  //   5     TO MARKET door over the Tower top (no deck, can't end on it — same door rule as above)
  //   6-10  RIGHT column top->bottom: SEC · $ · ASSET · SEC · $
  //   11-12 BOTTOM row right->left  : ASSET · SEC   (then back past START to 0)
  // Distribution over the 12 printed squares: MARKET x4, SEC x5, ASSET x3.
  // START is its own space (the printed circle), not square 0: from START a step forward lands on 0, a
  // step back on 12. Golden Staircases per the rule sheet = the START CIRCLE + the MARKET VIP STAIRCASE
  // (the right-column top square, 6, under the gold fan stair and its TO EXECUTIVE LOUNGE sign).
  // A Benchmark knob (printedTrack); Classic keeps the GOLDEN track above byte-for-byte.
  const TRACKS = {
    golden:  { name: 'golden', n: LOOP_N, doors: DOOR_SPACES, exits: LOUNGE_EXITS, deck: DECK_BY_INDEX, startOwnSpace: false },
    printed: { name: 'printed', n: 13, doors: new Set([5]), exits: new Set([6]), startOwnSpace: true,
               deck: { 0: 'Market', 1: 'SEC', 2: 'Asset', 3: 'Market', 4: 'SEC', /* 5 = TO MARKET door */
                       6: 'SEC', 7: 'Market', 8: 'Asset', 9: 'SEC', 10: 'Market', 11: 'Asset', 12: 'SEC' } },
  };
  // LEVELS (Benchmark knob, default OFF — docs/BENCHMARK-LEVELS.md): THE TOWER'S TIERS between the Market
  // Loop and the Executive Lounge — the painted REGULATION band ('F0') and the CORRUPTION band ('F1') above it.
  // Joe 2026-11-02: "you climb those into the tower and then you start drawing SEC cards … on the corruption
  // and regulation tiers you should have to trust check AND roll SEC rolls."
  //   • a Golden Staircase puts you on REGULATION; a Trust Check (1 Juice) climbs a tier; at CORRUPTION the
  //     same check is the ANDERS APPROVED TRUST CHECK plaque into the Lounge;
  //   • every turn you end in the tower you roll the SEC ROLL: 1-2 on REGULATION, 1-3 on CORRUPTION draws a
  //     Shadow SEC card on you (the Shadow SEC deck lives in the tower; Adv Asset / Adv Market stay on the loop);
  //   • from the loop, an SEC draw can be turned on a tier resident instead (TIP OFF THE SEC: +1 Risk to you,
  //     they pass a Trust Check or fall a tier).
  const FLOORS = { n: 2, cost: 1, bands: ['REGULATION', 'CORRUPTION'], secOn: [2, 3] };

  // ---- EDITIONS ----------------------------------------------------------------
  // 'classic'  = faithful to the printed product. FROZEN reference. Do not add rule changes here.
  // 'benchmark'= tunable lane for minor, reversible balance adjustments (see docs/ERRATA-EXTENDED.md §6).
  const VERSION = 'Classic 1.0';
  // Benchmark = the tunable lane. Same satire ("you can't win at fraud"), fairer fight:
  // collapse becomes self-inflicted (L2), leading carries danger by RULE (L3 rubber-band),
  // and rock-bottom gets a floor so doom-loops don't compound (L4). All reversible knobs; Classic frozen.
  const EDITIONS = {
    classic:   { shadowOnRisk: false, shadowRiskThreshold: 6, tallPoppy: false, tallPoppyAt: 8, floor: false, blackHoleFloor: false,
                 stampScoresFF: false, hypeExitFF: false, hypeExitAt: MAX_HYPE, hypeExitJuiceCap: null, cleanestSurvives: false,
                 charAwareTrust: true, faithfulCards: true, printedTrack: true, levels: false,
                 // PRINT RULES (1112, Joe: "classic mode plays exactly as the original version and rules state").
                 // docs/CLASSIC-FIDELITY-1112.md lists every change with the printed text behind it.
                 staircaseEntry: true, collapseRounds: true, repeatBurnout: true, doughOwnTurns: true, assetEffects: true, ffCleanDirty: 1, ffBurn8: 'move' },
    // PARITY KNOBS (benchmark only — the FF axis that historically locked out Mark/Vonda).
    // Final Favor decides ~99% of games but scores only doors/theft/survive-round/clean-count — never Hype,
    // and Vonda's Stamp is invisible to it. Re-baselined for the canonical 12-tile track (scripts/_parity_ab.js):
    //   • hypeExitFF NOW ON — gives Mark (the bagholder believer) his OWN Hype→Lounge Final Favor lane.
    //     The original (hype>=MAX, no Juice cap) perversely paid Danny, whose Doughmination Juice-spike is the
    //     only thing that reliably reaches MAX Hype; lowering the bar to 5 ("riding the bubble") + a Juice
    //     cap (the believer did NOT cash out) re-aims it at Mark — and as a bonus restores Vonda's modest-Juice
    //     ride. Re-baselined 4p/6p, every character lands ~13-23%. See begin_collapse for the two-guard scoping.
    //   • cleanestSurvives ON (tiebreak aligns with the "least-dirty-at-collapse" thesis).
    //   • stampScoresFF still OFF (no-op: the Stamp rarely qualifies at collapse). Flip via opts.ruleOverrides
    //     to re-experiment. Classic stays frozen (all parity knobs OFF there).
    //   • blackHoleFloor ON (L4) — the 90M Black Hole floors a 0-Asset target at 0 instead of DOUBLING a
    //     negative deficit; "$90 million disappeared" stays a joke without compounding into "$90 trillion."
    //   • charAwareTrust ON — the Lounge/eviction Trust Checks (WHY ASK?, Palace in the Sky, collapse
    //     eviction) run through the SAME machinery as every other Trust Check: the threshold honors
    //     Class Ring (pass on 2+) and The Safe (must roll 6) via effPassOn, a failed WHY ASK?/Palace can
    //     be met with the reroll / Phantom Holdings reactions, and the fail penalty picks up Raptor Leasing
    //     (+2 Risk) + the Benchmark floor. Classic keeps the frozen raw >=5/>=4 rolls (print-faithful lock).
    //   • faithfulCards ON — restores printed card clauses the engine dropped/mis-implemented (see
    //     docs/verify/FIDELITY-AUDIT-2026-07-11.md): missing riders (Mark-to-* post-collapse +2 Risk,
    //     Martyrdom +2 Hype), unpaid costs (Golden Parachute), missing conditions (What the Hell Bribe
    //     clause, Favor Squeeze tie), and over-charges (Raptor Implosion initial play). Rolled out in
    //     verified batches; Classic keeps the frozen (imperfect) behavior.
    benchmark: { shadowOnRisk: true,  shadowRiskThreshold: 6, tallPoppy: true,  tallPoppyAt: 8, floor: true, blackHoleFloor: true,
                 stampScoresFF: false, hypeExitFF: true, hypeExitAt: 5, hypeExitJuiceCap: 25, cleanestSurvives: true,
                 charAwareTrust: true, faithfulCards: true, printedTrack: true, levels: false, levelsPlaqueClean: false, levelsTrustEase: true, levelsTipOff: false, levelsTipRisk: 1, levelsTipTop: false, levelsChain: true, levelsLastElevator: false, levelsClimbRisk: true, levelsFF: 0, levelsTieTier: 0,
                 assetFlow: 0, camperCards: 0, doughExposure: 0, assetSquareKeep: false, benchmarkDeck: null, benchmarkChars: null,
                 ffSecWilling: 0, ffBurn8: 0, ffCleanDirty: 0 },
  };
  // BENCHMARK_PLAY — THE Benchmark as shipped (web default, headless --benchmark, parity 'benchmark+play' lines).
  // EDITIONS.benchmark stays the pre-v4 base (every A/B script layers on it); this package is layered by ruleOverrides.
  //   v4 (1112 a.m.): LEVELS tower + Package B scaled + the v4 deck + v4 characters + Clean→Dirty FF line.
  //   1112 (Joe: "new benchmark build"): print rules kept (staircase entry, repeat burnout, Danny's own-turn cadence, Asset
  //   EFFECTS, Burned 8+ on movement); SEC meter made interactive (BURY a file for +1 Risk, LOBBY with a Bribe, LEAK from
  //   the Lounge); THE RAID (collapse = 3 player-turns, every Lounge resident checks, survive FF only on a passed check);
  //   CASTLE DOCTRINE = tower checks pass on 2+ and Benny may SIC THE SEC on a loop player (2 Juice + 1 Risk).
  //   docs/BENCHMARK-1112-WHAT-CHANGED.md has the paired-seed numbers behind every knob.
  const BENCHMARK_PLAY = {
    levels: true, levelsTrustEase: 2,
    levelsClimbRisk: { byPlayers: { 2: false, 3: false, 4: false, default: true } },   // 1124 pc: E-4012 (Joe's default from Order 10 E-4006): a missed climb costs +1 Risk only at 5-6 players, as the Benchmark sheet says (was also on at 2p)
    levelsLastElevator: { byPlayers: { 3: true, 4: true, default: false } },
    benchmarkDeck: 'v4', benchmarkChars: 'v4', ffCleanDirty: 1,
    staircaseEntry: true, repeatBurnout: true, doughOwnTurns: true, assetEffects: true, ffBurn8: 'move',
    charDanny: { byPlayers: { 3: 3, 4: 2, default: 1 } },
    secBury: 2, secLobby: true, secLeak: true,
    collapseRounds: 'turns', raidAll: true, ffSurvive: 'check',
    bennyCastle: 'ease2+sic', bennySicCost: 2, bennySicRisk: 1,
    charClaudiaTrust: 0,   // v4 gave Claudia +1 starting Trust at 5p+; under 1112 it over-feeds her (6p 22% -> 17%)
  };
  // BENCHMARK_LOUNGE (1113) — THE LOUNGE GAUNTLET, layered on BENCHMARK_PLAY (Joe 11/13: "lean on classic to build what we
  // discussed with the new tiers into the exec lounge and several rounds of survival and SEC checks where you are forced and
  // under scrutiny trying to make it out with great stats and at least 2 clean assets … keep rolling juice or offsetting
  // other's stats with hype or trust"). docs/BENCHMARK-LOUNGE-1113.md has the rules + the paired-seed numbers.
  //   • THE HEARING: every turn you are in the Lounge (you don't move) is a SCRUTINY CHECK — 1 die + Trust − Risk vs the HEAT
  //     (gHeatBase + half the Global SEC meter; gHeatCollapse in the collapse). Before you roll: LAWYER UP (gLawyer Juice = +1)
  //     or SPIN (gSpin Hype = +1), up to gBoostMax; or spend a Bribe to pass outright (+2 Risk). A natural 1 always fails.
  //     Fail before the collapse: +gFailRisk Risk and the SEC opens a file on you (a tower SEC card). Fail in the collapse:
  //     Security escorts you out (START).
  //   • POINT THE FINGER (gFinger): once a turn, spend gFinger Hype (they lose 1 Trust) or gFinger Trust (they take +1 Risk)
  //     against an executive in the tower or the Lounge.
  //   • MAKE IT OUT (pre-collapse, the rare clean exit): pass gExit hearings IN A ROW and hold 2+ Clean Assets.
  //   • THE COLLAPSE (Classic): 3 full rounds; turn 1 everyone answers an SEC card; tier residents are SUBPOENAED up into the
  //     Lounge (gSubpoena); the building is SEALED (gSealed — nobody new gets in). Held the Lounge every round + 2+ Clean = out.
  //     Otherwise THE RECKONING (gReckon): executives still in the Lounge outrank everyone outside it, then Final Favor.
  const BENCHMARK_LOUNGE = Object.assign({}, BENCHMARK_PLAY, {
    gauntlet: true,
    // the hearing: 1 die + (Trust − Risk, capped ±3) + boosts vs HEAT 2 + ⌊Global SEC / 3⌋ (2–4); HEAT 3 in the collapse
    gEdgeCap: 3, gHeatBase: 2, gHeatStep: 3, gHeatCollapse: 3,
    gLawyer: 2, gLawyerMax: 9, gSpin: 2, gSpinMax: 2, gBoostMax: 9,   // LAWYER UP 2 Juice = +1 (no cap) · SPIN 2 Hype = +1 (max +2)
    gFailRisk: 1, gFinger: 2, gFingerInside: true,                    // a failed hearing: +1 Risk + an SEC file · FINGER costs 2, from inside the tower only
    gHearingTC: true,                                                 // the hearing counts as a Trust Check for every card that names one
    gExit: 4, gDeal: 0, gPerk: true,                                  // MAKE IT OUT = 4 hearings in a row + 2+ Clean · each tier passed draws an Asset (the floor's perks)
    gSubpoena: true, gSealed: true, gReckon: 2, tableRiskRound: true, gWhyAsk: true,
    collapseRounds: true, raidAll: false, levelsLastElevator: false,  // Classic's 3-round collapse; the hearing replaces the raid check
    // characters under the gauntlet (BENCHMARK only)
    charDanny: 0, charBenny: 0, bennySicRisk: 0, gBennyHeld: true, gWuFadeLoop: true, gClaudiaTrace: true,
    // ── PASS 2 (1113 late: "make the stats all sing") ──
    // Juice and Hype are two pockets that COMPLEMENT, not substitute: LAWYER UP once a hearing (2 Juice = +1), SPIN up to 3
    // times (1 Hype = +1 each). Trust − Risk edge capped ±4 (Trust buys more). THE FINGER hits both ways (−1 Trust AND +1 Risk,
    // 2 Hype or 2 Trust) and breaks the target's run of held hearings. Small-table character trims: Danny's Doughmination
    // +2 Risk at 2p / +1 at 3p; Benny's ORDER +1 Risk at 2–3p.
    gLawyerMax: 1, gSpin: 1, gSpinMax: 3, gEdgeCap: 4, gFingerBoth: true, gFingerStreak: true,
    charDanny: { byPlayers: { 2: 2, 3: 1, default: 0 } }, bennySicRisk: { byPlayers: { 2: 1, 3: 1, default: 0 } },
    // ── 1116 "every ability fires and matters" (scripts/_ability_matter.js; docs/BENCHMARK-LOUNGE-1113.md PASS 3) ──
    // Mark's whole kit measured ZERO under the gauntlet (he lives in the tower, so Hype-Man's Market plays dried up and his Hype goes
    // to SPIN, so Bubble Math / Too Loud never fire). HYPE-MAN now also fires on a held hearing (+1 Hype — the believers rally), and
    // its exposure tax starts at 5 Hype. Vonda's NOTARY ALIBI cost 2 Trust for 1 Risk — a net LOSS of edge at a hearing (Trust − Risk);
    // it costs 1 Trust at 4p+. Danny's DOUGHMINATION gift grows with the table (5 Juice at 5p, 6 at 6p: the 5–6p spread, Q799a).
    gMarkRally: 1, gMarkRallyTax: true, charMark: 5,
    gVondaAlibi: { byPlayers: { 2: 2, 3: 2, default: 1 } },
    gDannyGift: { byPlayers: { 5: 5, 6: 6, default: 4 } },    // ── 1202 Joe's Q2 + Q4 (PC 88/188 batteries): A1 BURY costs the burier no Risk · B1 a missed climb in the tower is free at
    // every count · Benny's bot waits for the SUBPOENA at 6p only (B1 alone left Benny 6p at 0.72; PC 192 20k: waiting at 5p too overshot him to 1.18).
    buryNoRisk: true, climbFree: true, botBennyWait: { byPlayers: { 6: true, default: false } },
  });
  // Benchmark CARD OVERRIDES — same card name, sharper job (effect + on-card text). Read only when
  // edition==='benchmark'; Classic never sees these. fx swaps route through resolve_card; text feeds the UI.
  const BENCHMARK_FX = {
    'The Benchmark': 'MANUAL_BENCHMARK_RB',   // becomes a pure leader-cutdown (rubber band), not a single-target poke
  };
  // LEVELS card text (shown only when the levels knob is on): the desperation knock-out lives on CARDS, not a rule
  // (Joe 2026-11-02: Benchmark = the same board + "tweak cards for Benchmark Core and Benchmark Anders Expansion").
  const LEVELS_TEXT = {
    'Token Diversion': 'Shift 1 Risk from yourself to another player. If that player is IN THE TOWER, they must pass a Trust Check or fall one tier. If you have 0 Bribes, lose -1 Trust.',
    'Anonymous Board Letter': 'All players lose -1 Juice AND must roll a Trust Check. Players who fail ALSO lose -2 Hype plus normal failure penalties. Anyone IN THE TOWER who fails falls one tier.',
  };
  // ASSET FLOW (open call E2) — a Benchmark Core CARD rewrite behind the `assetFlow` knob (default 0 = off).
  // The table starves: ~1.7 Asset draws a 4p game, 76% of seats end with an empty Lineup, and a dozen Market cards
  // that act on Assets resolve to nothing. The rewrite is card text only (no new rule, no new board element):
  //   tier 1 "NO DEAL?" — a card with no Asset to act on draws you 1 Asset card instead of fizzling;
  //   tier 2 adds two DEALS that move Assets every time (Juice Split Agreement: you and your partner each draw one;
  //          Offshore Entity: the shell spins up another shell).
  // dead(g, p, others) is read BEFORE the card resolves; the draw lands in hand after it resolves.
  const NO_DEAL = ' NO DEAL? If this card has nothing to act on, draw 1 Asset card instead.';
  const ASSET_FLOW = {
    'Bulls Get Rich':                 { tier: 1, dead: (g, p) => p.asset_count() < 2 },
    'Bears Get Rich':                 { tier: 1, dead: (g, p) => p.facedown_count() < 2 },
    "We're Gonna Get the Stock Back!": { tier: 1, dead: g => !g.discards.Asset.some(c => c.ctype === 'Clean') },
    'Walking the Walk':               { tier: 1, dead: (g, p, o) => !o.some(q => q.facedown_count() > 0) },
    'Compliance Dividend':            { tier: 1, dead: (g, p, o) => !o.some(q => q.lineup.some(t => t.up)) },
    'Executive Retreat':              { tier: 1, dead: (g, p, o) => !o.some(q => q.faceup_dirty().length) },
    'Pump & Ditch':                   { tier: 1, dead: (g, p) => !p.lineup.length },
    'Hype Loop':                      { tier: 1, dead: (g, p) => !p.asset_count() },
    'Temporary Optics':               { tier: 1, dead: (g, p) => !p.faceup_dirty().length },
    'Mark to Mission Statement':      { tier: 1, dead: (g, p) => !p.faceup_dirty().length },
    'Strategic Undervaluation':       { tier: 1, dead: g => !g.alive_players().some(q => q.lineup.length) },
    'Juice Split Agreement':          { tier: 2, fx: 'JUICE_SPLIT_DEAL', text: 'Choose 1 opponent. You each gain +1 Juice AND each draw 1 Asset card.' },
    'Offshore Entity':                { tier: 2, always: true, text: 'Gain +1 Juice. Draw 1 Asset card (shells spin up shells).' },
  };
  // CAMPER CARDS (decision 5c) — Benchmark Core rewrites aimed at the low-Risk player who never leaves the loop
  // (the 4p never-doubling Danny wins 48% under LEVELS by camping: doors + believer's exit + the low-Risk tiebreak).
  // Knob camperCards is a bitmask: 1 = Senate Hearing, 2 = Mark to Misfit, 4 = Off-Record Testimony. Default 0.
  // "On the loop" = not in the tower and not in the Lounge.
  const CAMPER = {
    'Senate Hearing':               { bit: 1, fx: 'SENATE_CAMPER', text: 'Any player who has 3 or more in-play Assets gains +3 Risk. If no one does, the Senate calls its cleanest witness: the player(s) ON THE LOOP with the LOWEST Risk gain +2 Risk.' },
    'Mark to Misfit':               { bit: 2, fx: 'MISFIT_CAMPER', text: 'Any player with 2+ in-play Assets loses -2 Hype. If this loss brings any player to 0 Hype, they must discard an in-play Asset. If no one has 2+ Assets, every player ON THE LOOP with 5+ Hype loses -2 Hype instead.' },
    'Off-Record Testimony Emerges': { bit: 4, fx: 'OFFRECORD_CAMPER', text: 'The highest Trust player ON THE LOOP must skip their next turn. (Executives in the tower or the Lounge are on the record.)' },
  };
  // ===================================================================
  //  BENCHMARK DECK v4 (docs/BENCHMARK-CARD-REVIEW.md) — knob benchmarkDeck: 'v4' (default off).
  //  Same 117 cards, same decks, same counts: text rewritten 1:1 for the tier structure
  //  (staircase -> REGULATION -> CORRUPTION -> the TRUST CHECK plaque -> the Lounge).
  //  Each entry: kind 'mech' (changes play) or 'text' (wording only) · e2 (could carry to the 2nd print) ·
  //  text (the new card text) and ONE of: fx (a new resolution), dead+fb (a fallback when the card has
  //  nothing to act on: 'asset' draw 1 Asset · 'assetRisk' draw 1 Asset +1 Risk · 'towerAll' everyone IN
  //  THE TOWER passes a Trust Check or falls a tier · 'towerOne' one opponent in the tower does), after (a rider).
  // ===================================================================
  const ND = ' NO DEAL? If this card has nothing to act on, draw 1 Asset card instead.';
  const loopOnly = (g, q) => !q.in_lounge && g.floorOf(q) === null;
  const BENCH_V4 = {
    // ---- core SEC ----
    'Fake Receipts':        { kind: 'mech', e2: true, after: 'towerLowTrust', text: 'Any player with 0 or less Trust gains +3 Risk. Anyone IN THE TOWER with 1 or less Trust falls one tier.' },
    'Mark to Misfit':       { kind: 'mech', e2: true, fx: 'MISFIT_CAMPER', text: CAMPER['Mark to Misfit'].text },
    'Off-Record Testimony Emerges': { kind: 'mech', e2: true, fx: 'OFFRECORD_CAMPER', text: CAMPER['Off-Record Testimony Emerges'].text },
    'Senate Hearing':       { kind: 'mech', e2: true, fx: 'SENATE_CAMPER', text: CAMPER['Senate Hearing'].text },
    'What the Hell Is He Building in There?': { kind: 'mech', e2: true, dead: (g, p) => !p.faceup_dirty().length, fb: 'towerAll',
      text: 'You gain +1 Risk for every face-up Dirty Asset in your Lineup (+2 per Asset if you have used a Bribe). If you have none, the SEC looks UP: everyone IN THE TOWER must pass a Trust Check or fall one tier.' },
    // ---- core Asset ----
    'Offshore Entity':      { kind: 'mech', e2: true, always: 'asset', text: 'Gain +1 Juice. Draw 1 Asset card (shells spin up shells).' },
    'The Safe':             { kind: 'mech', e2: true, fx: 'THE_SAFE_V4', text: 'Target an opponent on a Golden Staircase OR IN THE TOWER. They must roll a 6 to pass any Trust Check until their next turn ends.' },
    'Strategic Partnership MOU': { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.faceup_clean().length), fb: 'asset', text: null },
    'Employee Recognition Suite': { kind: 'mech', e2: true, text: 'EFFECT If you hold 2 or more Assets, gain +1 Hype at end of your turn.' },
    // ---- core Market ----
    'Bulls Get Rich':       { kind: 'mech', e2: true, dead: (g, p) => p.asset_count() < 2, fb: 'asset' },
    'Bears Get Rich':       { kind: 'mech', e2: true, dead: (g, p) => p.facedown_count() < 2, fb: 'asset' },
    "We're Gonna Get the Stock Back!": { kind: 'mech', e2: true, dead: g => !g.discards.Asset.some(c => c.ctype === 'Clean'), fb: 'asset' },
    'Walking the Walk':     { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.facedown_count() > 0), fb: 'asset' },
    'Compliance Dividend':  { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.lineup.some(t => t.up)), fb: 'asset' },
    'Pump & Ditch':         { kind: 'mech', e2: true, dead: (g, p) => !p.lineup.length, fb: 'asset' },
    'Mark to Mission Statement': { kind: 'mech', e2: true, dead: (g, p) => !p.faceup_dirty().length, fb: 'asset' },
    'Mark to Magic':        { kind: 'mech', e2: true, dead: (g, p) => p.lineup.length < 3, fb: 'asset' },
    'Juice Split Agreement': { kind: 'mech', e2: true, fx: 'JUICE_SPLIT_DEAL', text: 'Choose 1 opponent. You each gain +1 Juice AND each draw 1 Asset card.' },
    'Pigs Get Slaughtered': { kind: 'mech', e2: true, fx: 'PIGS_V4', text: 'The player(s) holding the MOST in-play Assets (2 or more) discard 1 (a face-up CLEAN Asset first) and lose -1 Trust. If no one holds 2, the pig is you: lose -1 Trust.' },
    'Tower Tour (by Invitation Only)': { kind: 'mech', e2: true, fx: 'TOWER_TOUR_V4', text: 'On the loop: step straight onto the REGULATION tier (no Juice, no check). Already IN THE TOWER: gain +1 Trust (the tour guide vouches for you).' },
    // ---- Shadow SEC (the tower deck) ----
    'Offshore Shell Game':  { kind: 'mech', e2: true, dead: (g, p) => !p.lineup.some(x => x.up && g.effDirtyOrCond(p, x)), fb: 'assetRisk', text: null, nd: ' NOTHING TO HIDE? Draw 1 Asset card and gain +1 Risk (a fresh shell).' },
    'Plausible Deniability': { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.faceup_clean().length), fb: 'towerOne', text: null, nd: ' NO CLEAN ASSET TO SMEAR? Smear a person: 1 opponent IN THE TOWER must pass a Trust Check or fall one tier.' },
    'Pull the Tape':        { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.facedown_count() > 0), fb: 'towerOne', text: null, nd: ' NOTHING ON TAPE? Roll it anyway: 1 opponent IN THE TOWER must pass a Trust Check or fall one tier.' },
    'On a Technicality':    { kind: 'mech', e2: false, keepInHand: true, text: null, nd: ' (Drawn by an SEC roll or an SEC square, it goes to your hand: it waits for its trigger.)' },
    // ---- Advanced Asset ----
    'Shadow Merger':        { kind: 'mech', e2: true, dead: (g, p) => p.faceup_dirty().length < 2, fb: 'asset' },
    'Raptor Implosion':     { kind: 'mech', e2: true, fx: 'RAPTOR_IMPLODE_V4', text: 'When first played to your Lineup, pick 1 opponent. You gain +1 Juice per in-play Asset they hold (minimum +2). YOU gain +1 Risk each time it is used again.' },
    'Palace in the Sky':    { kind: 'text', e2: true, text: 'Move to the VIP Golden Staircase. You may pay 0 Juice to climb NOW: onto REGULATION from the loop, or straight to the Executive Lounge if you are already IN THE TOWER. Under threshold, the Trust Check passes on 4+.' },
    // ---- Advanced Market ----
    'Executive Retreat':    { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.faceup_dirty().length), fb: 'asset' },
    'Temporary Optics':     { kind: 'mech', e2: true, dead: (g, p) => !p.faceup_dirty().length, fb: 'asset' },
    'Strategic Undervaluation': { kind: 'mech', e2: true, dead: g => !g.alive_players().some(q => q.lineup.length), fb: 'asset' },
    'Hype Loop':            { kind: 'mech', e2: true, dead: (g, p) => !p.asset_count(), fb: 'asset' },
    "It Wasn't Signed":     { kind: 'mech', e2: true, dead: (g, p, o) => !p.lineup.length || !o.some(q => q.lineup.length), fb: 'asset' },
    // ---- Round 6: the last 8 dead cards (reveals, rare constants, a scoring-time card, a start-of-turn MAY) ----
    'Cloak of Moral Rectitude': { kind: 'mech', e2: true, fx: 'CLOAK_V4', text: 'EFFECT Target 1 opponent. They must show you their face-down Assets and hand. They gain +1 Risk for each Dirty Asset you see (max +2). If you see none, YOU gain +1 Trust (next to them, you look spotless).' },
    'Controlled Burn':      { kind: 'mech', e2: true, then: 'burnPlay', text: 'EFFECT When played, gain +1 Hype and shift 1 Risk to an opponent. Turn face-up the moment you would lose a Dirty Asset from in-play OR fall a tier. INSTEAD gain +1 Hype AND give the Dirty Asset (on a fall: this Asset) to an opponent in their Lineup; you hold your tier. 1 use effects may not be used again.' },
    'Hostile Takeover':     { kind: 'mech', e2: true, then: 'hostileBid', text: 'EFFECT When played, take 2 Juice from the opponent with the most Juice (a hostile bid). If another player discards a Clean Asset OR falls a tier for any reason, you gain +1 Juice.' },
    'Iron-Clad Purchase Agreement': { kind: 'mech', e2: true, then: 'ironClad', text: 'EFFECT When played, gain +1 Trust (the paperwork is airtight). If you are targeted by an opponent card effect, you gain +1 Juice. If you fall a tier, you gain +2 Juice (the contract pays out).' },
    'Accounting Whisper':   { kind: 'mech', e2: true, then: 'whisper', text: 'When played, lose -1 Risk (a word in the right ear); at 0 Risk, gain +1 Trust instead. If this Asset is in your Lineup at Final Favor AND Shadow SEC Meter is UNDER 6, your Risk may count as 0 when determining a winner.' },
    'Feeding the Raptors':  { kind: 'mech', e2: true, text: '1 use only. If this card is in your Lineup at the start of your turn, you may transfer 2 Juice, up to 3 Risk, and this Asset in-play to any opponent. This Asset cannot be discarded, even by BURNOUT.' },
    'Rank and Yank':        { kind: 'mech', e2: true, fx: 'RANK_YANK_V4', text: 'Choose 1 opponent. They must reveal ALL face-down Assets in their Lineup; each Dirty one stays face-up (yanked). If they have nothing to reveal, they lose -2 Hype (ranked last). If this effect is used again, you must give chosen opponent 2 Hype.' },
    'Raptor Leasing Group': { kind: 'mech', e2: true, then: 'raptorLease', text: 'When played, gain +2 Juice (the lease pays up front). If you fail any Trust Check roll, gain +2 Risk instead of normal penalty.' },
    'Mandatory Clause':     { kind: 'mech', e2: true, dead: (g, p, o) => !o.some(q => q.lineup.length || q.hand.some(c => c.deck === 'Market' || c.deck === 'AdvMarket')), fb: 'towerOne', text: null, nd: ' NO CLAUSE TO ENFORCE? 1 opponent IN THE TOWER must pass a Trust Check or fall one tier.' },
  };
  // 1113 LOUNGE GAUNTLET card text (shown when the gauntlet knob is on; mechanics live in hearing()/THE_SAFE_V4): the cards that
  // name a Trust Check now reach the hearing, so they say so.
  const LOUNGE_TEXT = {
    'The Safe': 'Target an opponent on a Golden Staircase, IN THE TOWER or IN THE LOUNGE. They must roll a 6 to pass any Trust Check — a HEARING counts — until their next turn ends.',
    'Class Ring': 'Your Trust Checks — a HEARING counts — pass on a 2+ until end of your next turn.',
    'Raptor Leasing Group': 'When played, gain +2 Juice (the lease pays up front). If you fail any Trust Check roll — a HEARING counts — gain +2 Risk instead of normal penalty.',
    'Dual-Layered Instrument': 'EFFECT Discard this card to re-roll a failed Trust Check — a HEARING counts. If this Asset is ever passed to another player, they must discard this card AND lose -2 Trust.',
    'Phantom Holdings Portfolio': 'EFFECT Flip face-up if you fail a Trust Check — a HEARING counts. Gain +2 Juice, ignore related Risk penalty, then discard this card.',
  };
  const BENCH_V4_TEXT = {};
  for (const c of (global.CARDS || [])) { const a = BENCH_V4[c.name]; if (a) BENCH_V4_TEXT[c.name] = a.text || (c.text + (a.nd || ND)); }
  const ASSET_FLOW_TEXT = {};
  for (const c of (global.CARDS || [])) { const a = ASSET_FLOW[c.name]; if (a) ASSET_FLOW_TEXT[c.name] = a.text || (c.text + NO_DEAL); }
  const BENCHMARK_TEXT = {
    'The Benchmark': 'THE BENCHMARK — the table is measured against its loudest. The player with the most Hype is cut down to size: −3 Hype (you, if you set the bar). No bailouts.',
    '90 Million Dollar Black Hole': 'Choose the EXEC. LOUNGE, START CIRCLE, or ANY space. Any players on that space must discard an in-play Asset of their choice. If a player has 0 Assets in-play, that account goes straight to ZERO Juice. (No doubling-the-deficit spiral.)',
  };

  // ===================================================================
  //  AGENTS — answer the engine's decision requests.
  //  decide(req, game, self) -> value (sync or Promise). See Game.decide for req kinds.
  // ===================================================================
  class BotAgent {
    // Reproduces the sim's built-in random policy. Pure RNG so balance == the validated headless sim.
    decide(req, game, p) {
      const R = game.rng, others = req.others || [];
      switch (req.kind) {
        case 'bribe':       return (game.collapsed || p.juice >= 6) && (R.random() < 0.5);
        case 'steps':       return p.juice > 0 ? Math.min(p.juice, R.randint(0, 2)) : 0;
        case 'door':        return R.random() < 0.4;
        case 'enterLounge': return R.random() < 0.5;
        case 'climbTier':   return R.random() < 0.6;
        case 'tipOff':      return (req.candidates.length && R.random() < 0.5) ? R.choice(req.candidates) : null;
        case 'climbLounge': return true;
        case 'keepAsset':   return req.candidates[0];   // random bots keep the first (no RNG)
        case 'bribeClimb':  return false;
        case 'play':        { const c = req.candidates || p.hand; return (c.length && R.random() < 0.8) ? R.choice(c) : null; }
        case 'target':      return req.candidates.length ? R.choice(req.candidates) : null;
        case 'asset':       return req.candidates.length ? R.choice(req.candidates) : null;
        case 'hand':        return req.candidates.length ? R.choice(req.candidates) : null;
        case 'choice':      return req.options.length ? R.choice(req.options) : null;
        // reactions: play a beneficial reaction most of the time (bots aren't perfectly optimal)
        case 'react':       return (R.random() < 0.7) ? req.card : null;
        case 'giveHype':    // a 3rd party deciding whether to bail out a Benchmark target
                            return R.random() < 0.25;
        case 'ability':     return req.ability === 'LeakyBucket';  // random bots only cling on; skip optional spends
        default:            return null;
      }
    }
  }

  // ===================================================================
  //  CHARACTER AI — bots play their kit, per "Sharky's Disgusting Cubicle" (the rules-sheet strategy).
  //  Sharky's creed (shared): embrace collapse, bait SEC, track who holds what, target the leader,
  //  let politicians spin out while you eat up. Each character then leans into their own escalation.
  // ===================================================================
  const MARKET_DECKS = new Set(['Market', 'AdvMarket']);
  // disruptive fx Wu favors — "break open someone else's books"
  const DISRUPT_FX = new Set(['RANK_YANK', 'WALKING_WALK', 'PULL_TAPE', 'LIMITED_HANGOUT', 'PARKING_LOT',
    'KAHLEEFORNYUH', 'SHORT_SELLER', 'EXEC_RETREAT', 'MANUAL_BRIEFCASE', 'MANUAL_WASNT_SIGNED',
    'MANUAL_RAPTOR_IMPLODE', 'MANUAL_SHADOW_MERGER', 'SHREDDED_AUDIT']);

  // per-character knobs. playScore(card) ranks hand options; the rest tune the loop decisions.
  const PERSONA = {
    'Benny Boye': {   // rush + camp the Lounge, protect the 2-Clean, force collapse on your terms
      playRate: .8, bribe: p => p.juice >= 3, steps: () => 0, door: () => false,
      enterLounge: () => true, reactRate: .7,
      playScore: c => (c.ctype === 'Clean' ? 4 : c.ctype === 'Dirty' ? -2 : 1),
    },
    'Claudia Numbers': {  // calculated long game: protect Trust, play Clean, AVOID Hype (Cooked)
      playRate: .75, bribe: p => p.juice >= 3 && p.trust < 4, steps: p => Math.min(p.juice, 1),
      door: () => false, enterLounge: p => p.trust >= 4, reactRate: .9,
      playScore: c => (c.ctype === 'Clean' ? 4 : c.ctype === 'Dirty' ? -1 : (MARKET_DECKS.has(c.deck) ? -1 : 1)),
    },
    'Vonda Vouch': {  // launder dirty as clean (the Stamp); patient exit
      playRate: .85, bribe: p => p.juice >= 4, steps: p => Math.min(p.juice, 1),
      door: g => false, enterLounge: p => (p.trust >= 4 || p.hype >= 8), reactRate: .8,
      playScore: c => (c.ctype === 'Dirty' ? 3 : c.ctype === 'Clean' ? 2 : 1),
    },
    'Danny Dough': {  // hoard/chase Juice, protect the doubling spiral — don't spend down early
      playRate: .85, bribe: p => p.juice >= 9, steps: p => Math.min(p.juice, 2),
      door: p => p.juice >= 5, enterLounge: p => (p.trust >= 4 || p.hype >= 8), reactRate: .7,
      playScore: c => (MARKET_DECKS.has(c.deck) ? 3 : c.ctype === 'Clean' ? 2 : 1),
    },
    'Wu Drainer': {   // mobile disruptor, box out, break open others' books; burns hot (not a door-farmer)
      playRate: .9, bribe: p => p.juice >= 6, steps: p => Math.max(1, Math.min(p.juice, 2)),
      door: (p, g) => g.rng.random() < 0.45, enterLounge: p => (p.trust >= 4 || p.hype >= 8), reactRate: .75,
      playScore: c => (DISRUPT_FX.has(c.fx) ? 4 : c.ctype === 'Clean' ? 2 : 1),
    },
    'Mark Markit': {  // BRANDING: pump Hype to the bubble, ride the Hype→Lounge bridge (it's on fire)
      playRate: .92, bribe: p => p.juice >= 7, steps: p => Math.min(p.juice, 2),
      door: () => false, enterLounge: p => p.hype >= 8, reactRate: .55,
      playScore: c => (MARKET_DECKS.has(c.deck) ? 4 : c.ctype === 'Clean' ? 2 : 1),
    },
  };

  // threat score for "target the leader" — closeness to a clean Lounge win dominates
  function threat(g, q) { return (q.in_lounge ? 6 : 0) + (g.floorOf(q) !== null ? 3 : 0) + q.clean_count() * 2 + q.trust * 0.3 + q.hype * 0.12 + q.juice * 0.1 - q.risk * 0.2; }
  // botNotary (1126 PC order 88, bot habit, default OFF): the own-Asset NOTARY PUBLIC is worth 2 Trust only to strike an Asset that is hurting
  // Vonda: one charging her Risk every turn; a 3rd Clean where the win needs EXACTLY 2 (not the gauntlet); or, under the printed Stamp, the one
  // face-down Asset that blocks it while she holds 2+ face-up Dirty. Same policy as POLICY.NOTARY_OWN in scripts/fable1126/task1.js. No RNG.
  function notaryWant(g, p) { const L = p.lineup;
    const up = L.find(t => t.mods.some(m => m.riskPerTurn && (m.turns === Infinity || m.turns > 0))); if (up) return up;
    if (!g.rules.gauntlet && p.clean_count() > 2) return L.find(t => p.effClean(t));
    if (g._cv('charVonda', 3) < 2 && p.facedown_count() === 1 && p.faceup_dirty().length >= 2 && p.clean_count() < 2) return L.find(t => !t.up);
    return null; }

  // 1113 GAUNTLET bot policy. HEARING: buy +1s until the die needs 3+ (a 67% hearing) — or 2+ in the collapse, where a fail is
  // the end — paying from whichever pocket the character can spare (Mark/Claudia spend Hype first: Mark has it, Claudia is
  // Cooked at Hype 4+; Danny keeps his Juice for the doubling), and keep 1 Juice for next turn. Bribe only when the dice can't
  // be fixed and the +2 Risk won't burn you out.
  const HYPE_FIRST = new Set(['Mark Markit', 'Claudia Numbers', 'Danny Dough']);
  function gauntletHearing(req, g, p) {
    const want = req.collapsed ? 2 : 3, need = req.need;   // need = the die face that passes right now
    if (need <= want) return 'roll';
    const o = req.options, hypeFirst = HYPE_FIRST.has(p.name);
    const canJ = o.includes('juice') && p.juice - g.rules.gLawyer >= (req.collapsed ? 0 : 1);
    const sc = req.spinCost || g.rules.gSpin, hRes = (p.name === 'Mark Markit' && !req.collapsed ? 3 : 0);
    const canH = o.includes('hype') && (p.hype - sc >= hRes);
    if (hypeFirst && canH) return 'hype';
    if (canH && canJ && (p.hype - hRes) / sc > (p.juice - 1) / g.rules.gLawyer + 1) return 'hype';   // pass 2: spend from the deeper pocket
    if (canJ) return 'juice';
    if (canH) return 'hype';
    // can't buy the odds: a Bribe passes outright — worth it when the hearing is near-hopeless or the collapse would evict you
    if (o.includes('bribe') && p.risk + 2 < BURNOUT_RISK && (req.collapsed || need >= 6 || (req.streak >= (req.exitAt || 3) - 1 && g.cleanOk(p)))) return 'bribe';
    return 'roll';
  }
  // FINGER: point at the most dangerous rival in the tower/Lounge whose hearing edge beats yours — spend Hype if you can spare it
  // (keep 2), else Trust only from a Trust surplus (you need Trust at your own hearing). Skip if nobody is ahead of you.
  function gauntletFinger(req, g, p) {
    const cs = req.candidates; if (!cs.length) return null;
    const score = x => threat(g, x) + g.edge(x) + 2 * Math.max(0, (x._gStreak || 0) - 1);   // the closer they are to walking out, the louder you point
    const t = cs.reduce((m, x) => score(x) > score(m) ? x : m), lead = score(t) - score(p) - (g.rules.gClaudiaTrace && t.abilityName === 'Claudia Numbers' ? 2 : 0);   // pointing at Claudia costs you a Risk
    if (lead < 0) return null;                                                                  // nobody in the room is ahead of you
    if (g.rules.gFingerBot === 'threat' && !((t._gStreak || 0) >= (g.rules.gExit || 3) - 2 || lead >= 3)) return null;   // pass 2: only at a real threat
    if (req.options.includes('hype') && p.hype - req.cost >= (p.name === 'Mark Markit' ? 4 : 2)) return { target: t, via: 'hype' };
    if (req.options.includes('trust') && p.trust - req.cost >= 4 && (lead >= 3 || (t._gStreak || 0) >= (g.rules.gExit || 3) - 1)) return { target: t, via: 'trust' };   // testimony costs your own name: only against a real threat
    return null;
  }

  class CharacterAgent {
    constructor() { this.bot = new BotAgent(); }
    decide(req, game, p) {
      const R = game.rng, persona = PERSONA[p.name];
      if (!persona) return this.bot.decide(req, game, p);
      switch (req.kind) {
        case 'bribe':       return persona.bribe(p, game);
        case 'steps':       { const s = game._stairSteps(p, ((p.trust >= 4 || p.hype >= 8) && persona.enterLounge(p, game)) || (game.rules.gWhyAsk && !game.collapsed && p.juice >= 3 && p.risk <= 5)); return s !== null ? s : persona.steps(p, game); }   // 1113: under the gauntlet everyone heads for a staircase
        case 'door':        return persona.door(p, game);
        case 'enterLounge': return game.rules.gWhyAsk ? true : persona.enterLounge(p, game);   // 1113: under the gauntlet every bot takes the tower (pass 2 fix: a seat that QUALIFIED used to fall back to its persona — Mark at Trust 4+ refused)
        case 'climbTier':   return !(game.rules.botBennyWait && p.name === 'Benny Boye');   // up is the only way to the Lounge. botBennyWait (1126 PC order 88, bot habit, default OFF; byPlayers-scalable, spec: 6p only): Benny's bot waits on REGULATION for the SUBPOENA
        case 'tipOff': {    // desperation: snitch on a tower resident only when they're beating you and you can carry the Risk
          const cs = req.candidates; if (!cs || !cs.length || p.risk > 5) return null;
          const t = cs.reduce((m, x) => threat(game, x) > threat(game, m) ? x : m);
          return threat(game, t) > threat(game, p) ? t : null;
        }
        case 'climbLounge': return true;                                              // only offered when eligible
        case 'bury': {      // sharks embrace collapse: bury the file when you're positioned (tower / Lounge) or when it would burn you
          if (game.global_sec >= 7 && !(p.in_lounge || game.floorOf(p) !== null)) return false;   // don't pull the pin while you're still on the loop
          return p.in_lounge || game.floorOf(p) !== null || p.risk >= 4;
        }
        case 'lobby':       return game.global_sec >= 6 && !p.in_lounge && game.floorOf(p) === null && p.risk + 2 < 8;   // buy time while you're out of position
        case 'leak': {      // pull the pin when you're holding the best books in the room
          if (p.risk > (game.rules.gauntlet ? 2 : 4)) return false; const mine = game.ff(p);
          return game.others_of(p).every(q => game.ff(q) <= mine);
        }
        case 'assetEffect': {   // re-fire an in-play Asset effect (print ASSET EFFECTS) only when it plainly helps you or hurts a rival
          if (R.random() >= persona.playRate) return null;
          const opps = game.others_of(p).length;
          const val = c => ({ SELF_JUICE1: 2, JUICE_TANKER: 3, STAKEHOLDER_SUMMIT: opps ? 2 : 0, JUNK_VEHICLE: opps ? 1.5 : 0, THE_SAFE: 1, RANK_YANK: 1, TARGET_REVEAL: 0.5,
            FOUND_FAMILY: p.asset_count() <= 2 && p.trust < 4 ? 2 : 0, MANUAL_BENCHMARK: opps ? 1.5 : 0,
            MYASS_HOLDINGS: p.risk >= 2 && p.juice >= 4 ? 2 : 0, MANUAL_RAPTOR_IMPLODE: p.risk <= 4 ? 1.5 : 0 })[c.fx] || 0;
          let best = null, bv = 0; for (const c of req.candidates) { const v = val(c); if (v > bv) { bv = v; best = c; } }
          return best;
        }
        case 'bribeClimb':  return game.rules.gauntlet ? false : (!!req.toLounge && p.trust < 4);   // v4: buy past the plaque only when your name won't carry you; 1113: keep it for the hearing
        case 'bribeEntry':  return false;                                               // 1113 (gauntlet only): roll WHY ASK? — the Bribe is worth more at a hearing
        case 'hearing':     return gauntletHearing(req, game, p);                     // 1113: lawyer up / spin / bribe / roll
        case 'finger':      return gauntletFinger(req, game, p);                      // 1113: drag a rival's stats down
        case 'keepAsset':   return req.candidates.reduce((m, x) => persona.playScore(x) > persona.playScore(m) ? x : m);   // keep the one your kit wants
        case 'react':       return (R.random() < persona.reactRate) ? req.card : null;
        case 'play': {
          const cs = req.candidates || p.hand;
          if (!cs.length || R.random() >= persona.playRate) return null;
          // weighted pick by playScore (+ jitter so bots aren't deterministic/exploitable)
          let best = null, bestW = -Infinity;
          for (const c of cs) { const w = persona.playScore(c) + R.random(); if (w > bestW) { bestW = w; best = c; } }
          return best;
        }
        case 'target': {    // Sharky: target the leader (most threatening opponent)
          const cs = req.candidates; if (!cs || !cs.length) return null;
          return cs.reduce((m, x) => threat(game, x) > threat(game, m) ? x : m);
        }
        case 'ability':     // in-character use of the printed secondary abilities
          if (req.ability === 'Unimpeachable') return p.trust < 4 && p.juice >= (req.juiceCost || 5) + 2;  // only buy Trust to clear the Lounge bar, and only with spare Juice
          if (req.ability === 'Doughmination') return p.juice >= 10 && p.hype >= 2; // Danny converts a Juice surplus to a Hype spike
          if (req.ability === 'Notary') return !!(game.rules.botNotary && p.trust >= 4 && notaryWant(game, p));   // Vonda keeps her Assets (the Stamp wants them); botNotary: strike the one that hurts her, keeping 2+ Trust
          if (req.ability === 'PrivateDance') { const os = game.others_of(p), top = os.length ? os.reduce((m, x) => threat(game, x) > threat(game, m) ? x : m) : null;   // wuDance: the first turn the top threat sits in the tower/Lounge with a face-down Asset (no RNG)
            return !!(top && req.candidates && req.candidates.includes(top) && (top.in_lounge || game.floorOf(top) !== null)); }
          if (req.ability === 'NotaryAlibi') return game._cv('charVonda', 3) >= 2 ? (p.risk >= 2 && p.trust >= 3) : (p.risk >= 3 && p.trust >= 4);   // v4: buy down Risk only with Trust to spare (v2 kit: a looser notary)
          if (req.ability === 'LeakyBucket') return true;                   // Vonda always clings to the Lounge
          if (req.ability === 'CastleOrder') return p.risk <= (game.rules.gauntlet ? 3 : 5);   // Benny orders the help around while he can carry the Risk (1113: Risk is his hearing edge now)
          if (req.ability === 'CastleDefend') return p.risk <= 5;            // his building, his Security — while he can carry the Risk
          if (req.ability === 'FeedRaptors') return game._v4Deck() && p.risk >= 2;   // v4 Round 6: feed the raptors to dump Risk (pre-v4 bots never fed: the card was dead)
          return false;
        case 'asset':       if (game.rules.botNotary && req.ctx === 'notary') { const a = notaryWant(game, p); if (a) return a; }   // botNotary: discard the Asset that hurts her
                            return this.bot.decide(req, game, p);
        default:            return this.bot.decide(req, game, p);   // asset/hand/choice/giveHype
      }
    }
  }

  class Player {
    constructor(cd) {
      this.cd = cd; this.name = cd.name;
      this.abilityName = cd.name;   // which character's ABILITIES this seat uses (Executive Shuffling swaps it)
      this.juice = cd.juice; this.trust = cd.trust; this.hype = cd.hype;
      this.risk = 0; this.bribes = 0;
      this.hand = [];        // Card[]
      this.lineup = [];      // [{card, up, dirty, mods:[]}]
      this.pos = 'START';    // 'START' | int 0..11 | 'LOUNGE'  (canonical 12-space track; 4 = door, never a resting space)
      this.in_lounge = false;
      this._stamped = false; // faithful pre-collapse victory: books stamped via a passed Trust Check
      this.skip_next = false;
      this.lounge_streak = 0;
      this.maxhype_streak = 0;
      this.alive = true;
      this.burned = false;
      this.policy = null;
      this.sec_immunity = 0;
      this.grace_immunity = false;   // Regulatory Grace Period
      this.swap_with = null;         // Executive Shuffling (ability swap next turn)
      this.private_dance_used = false;
      this.isHuman = false;
      this.agent = new BotAgent();
      this.color = cd.color || '#c89a3c';
      // Final Favor tallies
      this.ff_bribe_used = 0; this.ff_clean_turned_dirty = 0; this.ff_burnout = 0;
      this.ff_entered_sec_willingly = 0; this.ff_survived_collapse_round = 0;
      this.ff_burned_8plus_juice = 0; this.ff_passed_to_market = 0; this.ff_stole_asset = 0;
      this.peak_level = 0;           // LEVELS: highest level reached (1 = the Floors, 2 = the Lounge) — feeds levelsFF
      this.ff_hype_exit = 0;         // BENCHMARK: banked at collapse if riding MAX Hype (the believer's exit)
      this.acct_whisper = false;     // MANUAL_ACCT_WHISPER (Risk counts 0 if Shadow<6 at scoring)
    }
    // ---- lineup helpers (mods are place-on-top retags with turn timers) ----
    asset_count() { return this.lineup.length; }
    facedown_count() { return this.lineup.filter(t => !t.up).length; }
    topMod(t) { for (let i = t.mods.length - 1; i >= 0; i--) if (t.mods[i].turns !== 0) return t.mods[i]; return null; }
    effDirty(t) { const m = this.topMod(t); if (m && m.tag === 'clean') return false; if (m && m.tag === 'dirty') return true; if (m && m.tag === 'conditional') return false; return t.dirty; }
    noEffect(t) { const m = this.topMod(t); return !!(m && (m.noeffect || (m.tag === 'conditional' && !m.keepEffects))); }
    hasConstant(fx) { return this.lineup.some(t => t.card.fx === fx && t.up && !this.noEffect(t)); }
    faceup_clean() { return this.lineup.filter(t => t.up && !this.effDirty(t)); }
    faceup_dirty() { return this.lineup.filter(t => t.up && this.effDirty(t)); }
    // Does this entry count as a CLEAN Asset? Dirty never does — and neither does CONDITIONAL.
    // RULING (Joe, 2026-09-01): "conditional assets can only count as clean if a card or character
    // ability allows it." A laundering card grants that permission by pushing an explicit tag:'clean'
    // mod; character abilities fold in one level up, at victoryCleanCount(). Absent either, a
    // Conditional Asset is its own type and scores nothing — which is what makes Compliance Dividend,
    // Strategic Partnership MOU and Strategic Undervaluation actual sabotage rather than a no-op.
    effClean(t) {
      const m = this.topMod(t);
      if (m && m.tag === 'clean') return true;                        // a card explicitly allowed it
      if (m && (m.tag === 'dirty' || m.tag === 'conditional')) return false;
      return !t.dirty && t.card.ctype !== 'Conditional';
    }
    clean_count() { return this.lineup.filter(t => this.effClean(t)).length; }   // victory clean count
    final_favor() {
      let positives = this.ff_entered_sec_willingly + this.ff_survived_collapse_round +
        this.ff_burned_8plus_juice + this.ff_passed_to_market + this.ff_stole_asset;
      if (this.clean_count() === 2) positives += 1;   // exactly-2-Clean bonus
      const penalties = this.ff_bribe_used + this.ff_clean_turned_dirty + this.ff_burnout;
      return positives - penalties;   // Accounting Whisper's Risk->0 affects tie-break ordering, see Game.effRisk
    }
    tickMods(log) {
      for (const t of this.lineup) {
        for (const m of t.mods) {
          if (m.turns > 0 && m.turns !== Infinity) m.turns -= 1;
        }
        t.mods = t.mods.filter(m => m.turns === Infinity || m.turns > 0);
      }
    }
  }

  // reaction triggers -> which card fx can respond
  const REACTS = {
    playCleanAsset:   ['MANUAL_INTERCEPT', 'MANUAL_COUNTERPARTY'],
    wouldLoseTrust:   ['MANUAL_TRUSTFALL', 'MANUAL_RESTRUCTURE'],
    failedTrustCheck: ['MANUAL_REROLL', 'MANUAL_PHANTOM'],
    targeted:         ['MANUAL_TECHNICALITY', 'MANUAL_REVERSE'],
    wouldLoseDirty:   ['MANUAL_CONTROLLED_BURN'],
  };
  // reaction cards held in hand must NOT be spent by the proactive play step (they wait for a trigger).
  // Face-up/face-down reaction assets ARE played proactively (into the lineup) and react from there.
  const HOLD_IN_HAND = new Set(['MANUAL_TECHNICALITY', 'ENDGAME_STOCK_BUY']);
  function proactivelyPlayable(c) { return !(HOLD_IN_HAND.has(c.fx) && c.play === 'KeepInHand'); }

  class Game {
    constructor(opts) {
      opts = opts || {};
      this.rng = makeRng(opts.seed);
      this.edition = EDITIONS[opts.edition] ? opts.edition : 'classic';
      // 1118 (Joe: "we are not adding decks of cards other than what is in core for the benchmark edition, the only additions the
      // rules MUST now contend with are the tiers into the exec lounge"): BENCHMARK = the CORE decks only (SEC 23 · Asset 25 ·
      // Market 25), no Shadow SEC meter, no SEC Immunity; its tier SEC draws come off the core SEC deck. The Anders Expansion on a
      // Benchmark table is the explicit BENCH+EXPANSION config: pass expansion:true (the pre-1118 default). Classic keeps its old
      // default (expansion on unless expansion:false). Every harness that passes `expansion` explicitly is unchanged.
      this.expansion = opts.expansion == null ? this.edition !== 'benchmark' : opts.expansion !== false;
      // edition knobs; classic = print-faithful. opts.ruleOverrides lets a balance harness A/B single knobs.
      this.rules = opts.ruleOverrides ? Object.assign({}, EDITIONS[this.edition], opts.ruleOverrides) : EDITIONS[this.edition];
      // player-count-scaled knobs: an override may be { byPlayers: { 3: v, 4: v, default: v } } (e.g. Package B at 3–4p only)
      { const np = (opts.characters && opts.characters.length) || opts.n_players || 4;
        if (Object.values(this.rules).some(v => v && typeof v === 'object' && v.byPlayers)) this.rules = Object.assign({}, this.rules);   // never write into EDITIONS
        for (const k of Object.keys(this.rules)) { const v = this.rules[k];
          if (v && typeof v === 'object' && v.byPlayers) this.rules[k] = (np in v.byPlayers) ? v.byPlayers[np] : v.byPlayers.default; } }
      // 1201 PC order 188 — Fable's two Task 1 proposals as SWITCHES, both OFF by default (absent = off: nothing here runs at
      // defaults, so the shipped game is byte-identical). Joe decides adoption (Q2 / Q4). Byplayers-scalable like any knob.
      //   buryNoRisk (A1, Q2): BURY THE FILE no longer costs the burier +1 Risk (secBury 2 -> 1). The Global SEC +1 stays.
      //   climbFree  (B1, Q4, E-4012): a missed climb in the tower costs no Risk at EVERY player count (levelsClimbRisk -> false;
      //              today it is already free at 2–4p, so only 5–6p change).
      // Page: ?ro={"buryNoRisk":1} / ?ro={"climbFree":1} (or both).
      if (this.rules.buryNoRisk && this.rules.secBury >= 2) this.rules = Object.assign({}, this.rules, { secBury: 1 });
      if (this.rules.climbFree && this.rules.levelsClimbRisk !== false) this.rules = Object.assign({}, this.rules, { levelsClimbRisk: false });
      this.track =this.rules.printedTrack ? TRACKS.printed : TRACKS.golden;   // the loop this game is played on
      this.loglines = [];
      this.events = [];          // structured events for the UI animator
      const chosenDefs = opts.characters
        ? opts.characters
        : this.rng.sample(global.CHARACTERS, opts.n_players || 4);
      this.players = chosenDefs.map(c => new Player(c));
      // v4 Round 4 A/B knobs: a starting-Trust bump for one seat (charWuTrust / charClaudiaTrust; byPlayers-scalable). Benchmark only, no RNG.
      // v4 default: Claudia starts with +1 Trust in a 5+ player game (the big table's tower is crowded).
      if (this.edition === 'benchmark') for (const p of this.players) { const k = p.name === 'Wu Drainer' ? 'charWuTrust' : p.name === 'Claudia Numbers' ? 'charClaudiaTrust' : p.name === 'Vonda Vouch' ? 'charVondaTrust' : null;   // charVondaTrust: Round 8 Package S A/B only
        const bump = k && this._cv(k, k === 'charClaudiaTrust' && this.players.length >= 5 ? 1 : 0); if (bump) p.trust += bump;
        if (p.name === 'Wu Drainer' && this.rules.charWuJuice) p.juice += this.rules.charWuJuice; }
      if (opts.humanSeats) this.players.forEach((p, i) => { p.isHuman = !!opts.humanSeats[i]; });
      // bots play their character by default ("Sharky's Cubicle" policies); 'random' keeps the old pure-RNG bot
      this.botStyle = opts.botStyle || 'character';
      if (this.botStyle === 'character') for (const p of this.players) p.agent = new CharacterAgent();
      this.global_sec = 0; this.shadow_sec = 0;
      this.collapsed = false; this.collapse_turns_left = null;
      this.consecutive_assets = 0;
      this.turn = 0; this.winner = null; this.end_reason = null;
      this.order = this.players.map((_, i) => i);
      // Rule sheet: "Each player will roll off, highest roll leads off, game continuing clockwise."
      // [BENCHMARK] deterministic per seed; Classic keeps the frozen seat order (parity-locked).
      if (this.rules.faithfulCards) {
        // Joe 1123 Q3700: TIES RE-ROLL. Only the tied seats roll again, as many times as needed (highest group first).
        // OBSERVER (CLARITY 1123, no log): rolloffRounds = every throw in the order it happened, [0] = all seats in seat
        // order, then one round per tie re-roll ({tieOf: the value they tied on}); rolloff = round 0, for the UI's throw.
        const rounds = [];
        const settle = (seats, tieOf) => {
          const rolls = seats.map(i => ({ i, r: this.rng.randint(1, 6) }));
          rounds.push(Object.assign(rolls.map(x => ({ seat: x.i, roll: x.r })), tieOf == null ? {} : { tieOf }));
          const vals = [...new Set(rolls.map(x => x.r))].sort((a, b) => b - a), out = [];
          for (const v of vals) { const g = rolls.filter(x => x.r === v).map(x => x.i); out.push(...(g.length > 1 ? settle(g, v) : g)); }
          return out;
        };
        this.order = settle(this.order, null);
        this.rolloffRounds = rounds; this.rolloff = rounds[0];
        this.log(`    Roll-off for turn order: ${this.order.map(i => this.players[i].name.split(' ')[0]).join(' -> ')}`);
      }
      // Round 7 A/B knobs (default OFF, not in v4; no RNG): seat-order catch-up. seatJuice: the k-th seat in turn order starts with
      // +k*seatJuice Juice (seat 1 +0). seatJuiceWho: limit it to one character's seat (e.g. 'Danny Dough'), whose Final Favor lane is time-sensitive.
      if (this.edition === 'benchmark' && this.rules.seatJuice) this.order.forEach((pi, k) => { const q = this.players[pi];
        if (!this.rules.seatJuiceWho || q.name === this.rules.seatJuiceWho) q.juice += k * this.rules.seatJuice; });
      this.idx = 0; this.done = false;
      this.maxTurns = opts.maxTurns || 120;
      // logRiskWhy: observer-only switch (see add_risk). opts.logRiskWhy, or ruleOverrides { logRiskWhy: true } (web: ?ro=). Default OFF.
      this.logRiskWhy = !!(opts.logRiskWhy || this.rules.logRiskWhy);
      // decks
      this.seen = new Map();   // hidden-info knowledge: playerName -> Map<card, holder>  (see knows/learn)
      this.decks = {}; this.discards = {};
      const map = { SEC: 'ShadowSEC', Asset: 'AdvAsset', Market: 'AdvMarket' };
      this.floorDecks = !!(this.rules.levels && this.expansion && !this.rules.levelsShadowLoop);   // A/B: levelsShadowLoop keeps Shadow SEC on the loop (tower draws core SEC)   // LEVELS: the Shadow SEC deck lives in the tower (FSEC)
      for (const key of ['SEC', 'Asset', 'Market']) {
        let base = (global.DECK_OF[key] || []).slice();
        if (this.expansion && !(this.floorDecks && key === 'SEC')) base = base.concat((global.DECK_OF[map[key]] || []).slice());
        this.rng.shuffle(base);
        this.decks[key] = base; this.discards[key] = [];
      }
      if (this.floorDecks) {
        const base = (global.DECK_OF.ShadowSEC || []).slice();
        this.rng.shuffle(base);
        this.decks.FSEC = base; this.discards.FSEC = [];
      }
      for (const p of this.players) p.sec_immunity = this.expansion ? 1 : 0;
    }

    log(s) { this.loglines.push(s); }
    emit(type, data) {
      // LEVELS: the old "walk into the Lounge" sites still announce enter_lounge after _ascend; when the gate
      // only lifted the player onto the Floors (enter_floors already went out), that announcement is false.
      if (type === 'enter_lounge' && this.rules.levels) { const q = this.players.find(x => x.name === data.player); if (q && !q.in_lounge) return; }
      this.events.push(Object.assign({ type, turn: this.turn }, data || {}));
    }

    // route a decision to the acting player's agent (sync bot or async human)
    decide(p, req) { return Promise.resolve(p.agent.decide(req, this, p)); }

    mkEntry(card, up, dirty) { return { card, up, dirty: !!dirty, mods: [] }; }

    // ── HIDDEN INFORMATION ────────────────────────────────────────────────────────────────
    // A card is HIDDEN while it sits in a hand or face-down in a Lineup. Its holder always
    // knows it; nobody else does until a reveal effect shows it to them — and that knowledge
    // then PERSISTS. That's the digital stand-in for the table act the rules ask for
    // ("Track who holds what. Remember the reveals." — Sharky's Cubicle): at a table a human
    // remembers; here the game remembers for them.
    //
    // Knowledge is bound to the pair (card, holder), so it expires on its own the moment the
    // card moves — discarded, stolen, passed — and draw() forgets a card outright, so one that
    // cycles back through the deck comes back genuinely unknown. No call-site bookkeeping.
    //
    // This layer is a pure OBSERVER: it records, it never feeds a decision. Bot play and the
    // golden-master are untouched (it writes events, never loglines). The human UI reads it to
    // decide which cards it is allowed to draw face-up.
    _seen(obs) { let m = this.seen.get(obs.name); if (!m) this.seen.set(obs.name, m = new Map()); return m; }
    _forget(card) { if (card) for (const m of this.seen.values()) m.delete(card); }
    holderOf(card) {
      if (!card) return null;
      for (const q of this.players) { if (q.hand.indexOf(card) >= 0) return q; for (const t of q.lineup) if (t.card === card) return q; }
      return null;
    }
    /** Does `obs` know what this card is? (holders always do; others only via a reveal that still binds.) */
    knows(obs, card, holder) {
      if (!obs || !card) return false;
      const h = holder || this.holderOf(card);
      if (!h) return false;                       // in a deck/discard — not held by anyone
      return h === obs || this._seen(obs).get(card) === h;
    }
    /** Show `cards` (held by `holder`) to `obs`. Idempotent; emits 'learn' for the UI dossier. */
    learn(obs, cards, holder, src) {
      if (!obs || !holder || obs === holder) return;
      const m = this._seen(obs), got = [];
      for (const c of (Array.isArray(cards) ? cards : [cards])) if (c && m.get(c) !== holder) { m.set(c, holder); got.push(c.name); }
      if (got.length) this.emit('learn', { by: obs.name, from: holder.name, cards: got, src: src || '' });
    }
    /** A table-wide reveal — every other player sees it. */
    learnAll(cards, holder, src) { for (const q of this.players) if (q !== holder) this.learn(q, cards, holder, src); }
    /** "MUST reveal 1 card from their hand" (Hot Mic / Whispers). A rational reveal avoids a
     *  Dirty Asset, which is exactly the branch the effects below already price in. */
    revealFromHand(q, src) {
      if (!q.hand.length) return null;
      const c = q.hand.find(x => x.ctype !== 'Dirty') || q.hand[0];
      this.learnAll(c, q, src);
      this.emit('handReveal', { who: q.name, card: c.name, ctype: c.ctype, src });
      return c;
    }

    draw(key) {
      if (!this.decks[key].length) {
        this.decks[key] = this.discards[key]; this.discards[key] = [];
        this.rng.shuffle(this.decks[key]);
        if (!this.decks[key].length) return null;
      }
      const drawn = this.decks[key].pop();
      this._forget(drawn);   // fresh from the deck: nobody has seen it (kills stale knowledge after a reshuffle)
      return drawn;
    }

    // ASSET FLOW: a card hands q one Asset card (to hand, like an ASSET square). Not a loop draw, so it doesn't feed
    // the "3 Assets drawn consecutively" Global SEC rule.
    _assetFlowDraw(q, why) {
      const c = this.draw('Asset'); if (!c) return;
      q.hand.push(c); this.log(`    ${why}: ${q.name} draws Asset: ${c.name}`);
      this.emit('draw', { player: q.name, deck: 'Asset', card: c.name, via: why });
    }

    // ── LEVELS (knob) ─────────────────────────────────────────────────────────────────────
    floorOf(p) { return (typeof p.pos === 'string' && p.pos[0] === 'F') ? +p.pos.slice(1) : null; }
    // Every "walk into the Lounge" site routes here. Knob OFF: exactly the old two assignments.
    // Knob ON: a gate lifts you ONE level — Loop -> the Floors (bottom space), Floors -> the Lounge.
    // After the collapse the Floors are rubble, so a staircase goes straight to the Lounge again.
    _ascend(p) {
      if (this.rules.gSealed && this.collapsed && !p.in_lounge) { this.log(`    the building is SEALED — ${p.name} can't get in now`); return 'sealed'; }
      if (this.rules.levels && !this.collapsed && this.floorOf(p) === null && !p.in_lounge) {
        p.pos = 'F0'; p.peak_level = Math.max(p.peak_level, 1); this.log(`    ${p.name} climbs into the tower (${FLOORS.bands[0]})`); this.emit('enter_floors', { player: p.name });
        return 'floors';
      }
      p.in_lounge = true; p.pos = 'LOUNGE'; if (this.rules.levels) p.peak_level = 2;
      return 'lounge';
    }
    // log label for where a gate just put you (LEVELS: the tower's bottom tier, not the Lounge). Knob off: always the Lounge.
    _where(p) { return p.in_lounge ? 'Executive Lounge' : `the tower (${FLOORS.bands[0]})`; }
    // BENCHMARK v4 fallbacks (see BENCH_V4): what a rewritten card does when it has nothing to act on
    async _v4Fallback(fb, p, others, card) {
      if (fb === 'asset') return this._assetFlowDraw(p, `${card.name} — NO DEAL`);
      if (fb === 'assetRisk') { this._assetFlowDraw(p, `${card.name} — a fresh shell`); return this.add_risk(p, 1, card.name); }
      const tower = this.alive_players().filter(q => this.floorOf(q) !== null && (fb === 'towerAll' || q !== p));
      if (!tower.length) return;
      const hit = fb === 'towerAll' ? tower : [await this.pick_target(p, tower, undefined, card)].filter(Boolean);
      for (const q of hit) await this._towerAudit(q, card.name, p);
    }
    // a card-driven knock-out: a tower resident passes a Trust Check (no fail Risk) or falls one tier
    async _towerAudit(q, why, by) {
      if (this.floorOf(q) === null) return;
      const held = this.rules.charAwareTrust ? await this.charTrustResolve(q, 5, null, false, `hold your tier · ${why}`, 'fall') : (this.rng.randint(1, 6) >= 5);
      this.emit('tipoff', { player: by ? by.name : q.name, target: q.name, card: why });
      if (held) this.log(`    ${q.name} holds their tier (${why})`); else this._knockDown(q, why);
    }
    _v4Deck() { return this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4'; }
    // v4 Round 6 on-play riders (BENCH_V4 .then): the dead constants / scoring cards get a bite the moment they land
    async _v4Then(k, p, others, card) {
      const live = others.filter(q => q.alive);
      if (k === 'burnPlay') { p.hype += 1; if (p.risk > 0 && live.length) { const t = await this.pick_target(p, live, undefined, card); if (t) { this.add_risk(p, -1); this.add_risk(t, 1, card.name); this.log(`    Controlled Burn: the smoke drifts to ${t.name}`); } } }
      else if (k === 'hostileBid') { const rich = live.filter(q => q.juice > 0).sort((a, b) => b.juice - a.juice)[0]; if (rich) { const j = Math.min(2, rich.juice); rich.juice -= j; p.juice += j; this.log(`    Hostile Takeover: ${p.name} bids ${j} Juice out of ${rich.name}`); } }
      else if (k === 'ironClad') this.gainTrust(p, 1);
      else if (k === 'whisper') { if (p.risk > 0) this.add_risk(p, -1); else this.gainTrust(p, 1); }
      else if (k === 'raptorLease') p.juice += 2;
    }
    // v4 Round 6: Controlled Burn also answers a FALL (sync, automatic: "the moment you would"). True = the fall is cancelled.
    _v4BurnFall(q, why) {
      if (!this._v4Deck() || why === 'burnout' || this.collapsed) return false;   // the collapse is not a fall you can burn your way out of (the tower is rubble)
      const t = q.lineup.find(x => x.card.fx === 'MANUAL_CONTROLLED_BURN'); if (!t) return false;
      const opps = this.others_of(q); if (!opps.length) return false;
      const tgt = opps.reduce((m, x) => threat(this, x) > threat(this, m) ? x : m);
      q.lineup.splice(q.lineup.indexOf(t), 1); q.hype += 1; tgt.lineup.push(this.mkEntry(t.card, true, false));
      this.log(`    ${q.name} reacts with Controlled Burn: holds the tier, +1 Hype, the Asset lands on ${tgt.name} (${why})`);
      this.emit('react', { player: q.name, card: t.card.name, trigger: 'fall' }); return true;
    }
    // v4 Round 6: falls pay the predators (Hostile Takeover) and the insured (Iron-Clad Purchase Agreement)
    _v4AfterFall(q) {
      if (!this._v4Deck()) return;
      for (const r of this.alive_players()) if (r !== q && r.hasConstant('CONSTANT_OPP_DISCARD_CLEAN_JUICE1')) { r.juice += 1; this.emit('cardFire', { player: r.name, card: 'Hostile Takeover' }); }
      if (q.hasConstant('CONSTANT_TARGETED_JUICE1')) { q.juice += 2; this.emit('cardFire', { player: q.name, card: 'Iron-Clad Purchase Agreement' }); }
    }
    _v4Keep(c) { return this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4' && BENCH_V4[c.name] && BENCH_V4[c.name].keepInHand; }
    // BENCHMARK chars v4 sub-knobs: an explicit rule wins, else benchmarkChars:'v4' supplies the v4 value, else off.
    _cv(key, v4val) { if (this.edition !== 'benchmark') return 0; const r = this.rules[key]; return r !== undefined ? r : (this.rules.benchmarkChars === 'v4' ? v4val : 0); }
    _onLoop(q) { return !q.in_lounge && this.floorOf(q) === null; }   // CAMPER cards: not in the tower, not in the Lounge
    // Vonda v2 — Leaky Bucket: leaving the tower or the Lounge? discard an Asset OR pay 2 Juice to stay put (bots: always, if able)
    _leakyBucket(q, what) {
      if (q.abilityName !== 'Vonda Vouch' || this._cv('charVonda', 3) < 2) return false;
      if (q.juice >= 2) { q.juice -= 2; this.log(`    Vonda Leaky Bucket: pays 2 Juice and holds (${what})`); }
      else if (q.lineup.length) { this._discard_asset(q, q.lineup[0]); this.log(`    Vonda Leaky Bucket: discards an Asset and holds (${what})`); }
      else return false;
      this.emit('leakyBucket', { player: q.name, what }); return true;
    }
    _dropToLoop(p, why) { if (this._v4BurnFall(p, why)) return; if (why !== 'burnout' && this._leakyBucket(p, why)) return; p.pos = 'START'; this.log(`    ${p.name} falls out of the tower -> START (${why})`); this.emit('fall', { player: p.name, why, to: 'START' }); this._v4AfterFall(p); }
    // The tower Trust Check's pass-on: 5+, or 4+ at Trust 4+ (levelsTrustEase). levelsTrustEase: 2 grades it one more
    // step — Trust 6+ passes on 3+ ("a spotless name is the elevator pass"): an A/B lever for the high-Trust climbers.
    _towerPassOn(p) {
      // 1112 CASTLE DOCTRINE (bennyCastle): it's his building — Benny's tower Trust Checks pass on 3+
      if (this._castle('ease2') && p.abilityName === 'Benny Boye') return 2;
      if (this._castle('ease') && p.abilityName === 'Benny Boye') return 3;
      const e = this.rules.levelsTrustEase;
      if (e >= 2 && p.trust >= 6) return 3;
      return (e && p.trust >= 4) ? 4 : 5;
    }
    // knocked DOWN one tier: CORRUPTION -> REGULATION, REGULATION -> out to the START circle
    _knockDown(q, why) {
      const f = this.floorOf(q); if (f === null) return;
      if (f === 0) return this._dropToLoop(q, why);
      if (this._v4BurnFall(q, why)) return;
      if (this._leakyBucket(q, why)) return;
      q.pos = 'F' + (f - 1); this.log(`    ${q.name} knocked down to ${FLOORS.bands[f - 1]} (${why})`); this.emit('fall', { player: q.name, why, to: q.pos }); this._v4AfterFall(q);
    }
    // One turn in the tower: (1) MAY climb — 1 Juice + a Trust Check (Trust 4+ passes on 4, else 5); on
    // CORRUPTION that check is the ANDERS APPROVED TRUST CHECK plaque into the Lounge. (2) Still in the tower?
    // Roll the SEC ROLL. Returns true if the player climbed.
    async floors_turn(p) {
      const top = (this.rules.levelsTiers || FLOORS.n) - 1;
      let climbed = false;
      // levelsChain (momentum): pass a check and you MAY try the next one this same turn (each check costs its Juice)
      for (let tries = 0; tries <= top; tries++) {
        const at = this.floorOf(p); if (at === null || p.in_lounge) break;
        const toLounge = (at === top), band = FLOORS.bands[at];
        const eligible = !toLounge || !this.rules.levelsPlaqueClean || this.victoryCleanCount(p) === 2 || (p.abilityName === 'Mark Markit' && p.hype >= 8);
        if (!(p.juice >= FLOORS.cost && eligible && await this.decide(p, { kind: 'climbTier', at, top, toLounge, cost: FLOORS.cost, again: tries > 0 }))) break;
        p.juice -= FLOORS.cost; p._spent = (p._spent || 0) + FLOORS.cost;
        const base = this._towerPassOn(p);
        const what = toLounge ? 'the TRUST CHECK plaque' : `the ${FLOORS.bands[at + 1]} Trust Check`;
        // levelsClimbRisk false: a missed climb just leaves you where you are (no +1 Risk) — A/B lever for Claudia's lane
        const failRisk = this.rules.levelsClimbRisk !== false;
        // v4 rule (levelsBribe): a Bribe buys you past a TOWER check too, exactly as at the staircase (+2 Risk, -1 FF)
        const bribed = this._cv('levelsBribe', 1) && p.bribes > 0 && await this.decide(p, { kind: 'bribeClimb', toLounge, at });
        if (bribed) { this.spendBribe(p); this.emit('spendBribe', { player: p.name }); this.log(`    ${p.name} spends a Bribe past ${what}`); }
        const auto = !bribed && this._castle('auto') && p.abilityName === 'Benny Boye';   // CASTLE DOCTRINE: "No Trust Check. No die roll. Ever." — inside his own tower too
        if (auto) { this.log(`    Benny CASTLE DOCTRINE: walks past ${what} — no check`); if (this.rules.bennyAutoRisk) this.add_risk(p, this.rules.bennyAutoRisk, 'Castle Doctrine (the free pass is noticed)'); }
        const tcWhat = toLounge ? 'into the Lounge' : `climb to ${FLOORS.bands[at + 1]}`;   // 1124 pc: log label (observer-only)
        const ok = bribed || auto || (this.rules.charAwareTrust ? await this.charTrustResolve(p, base, `failed ${what}`, failRisk, tcWhat, failRisk ? null : (this.players.length <= 4 ? 'climb24' : 'climb')) : (failRisk ? await this.trust_check(p, base, tcWhat) : this.rng.randint(1, 6) >= this.effPassOn(p, base)));
        if (!ok) { this.log(`    ${p.name} fails ${what} (stays on ${band})`); break; }
        if (this.floorOf(p) !== at) break;   // a reaction moved them
        if (toLounge) { this._ascend(p); if (this.rules.gPerk) this._assetFlowDraw(p, "the Lounge's welcome package"); this.log(`    ${p.name} passes the ANDERS APPROVED TRUST CHECK -> Executive Lounge`); this.emit('enter_lounge', { player: p.name }); await this._bennyDefends(p, top); return true; }
        p.pos = 'F' + (at + 1); climbed = true;
        if (this.rules.gPerk) this._assetFlowDraw(p, `the ${FLOORS.bands[at + 1]} floor's perks`);
        this.log(`    ${p.name} passes ${what} -> climbs to ${FLOORS.bands[at + 1]}`); this.emit('move', { player: p.name, to: p.pos }); this.emit('climb', { player: p.name, band: FLOORS.bands[at + 1] });
        if (!this.rules.levelsChain) break;
      }
      if (this.floorOf(p) !== null && !p.in_lounge) await this.sec_roll(p);
      return climbed;
    }
    // THE SEC ROLL: the higher you are, the likelier the SEC opens a file on you (a Shadow SEC card, resolved on you).
    async sec_roll(p) {
      // levelsSecDraws (1116, default OFF — Joe's described tiers: "drawing of 1 sec card per round in the regulation tier and 2 in
      // the corruption tier"): no die — every turn you end on a tier the SEC opens [REGULATION, CORRUPTION] files on you. The count
      // is fixed by the tier you are on when the draws begin; if a card moves you off that tier (knocked down / out) the draws stop.
      const fixed = this.rules.levelsSecDraws;
      if (fixed) {
        const t0 = this.floorOf(p), n = fixed[t0] || 0;
        this.log(`    SEC DRAWS on ${FLOORS.bands[t0]}: the SEC opens ${n} file(s) on ${p.name}`);
        this.emit('secRoll', { player: p.name, band: FLOORS.bands[t0], fixed: n, hit: n > 0 });
        for (let k = 0; k < n && p.alive && !p.in_lounge && this.floorOf(p) === t0; k++) await this._secRollFile(p);
        return;
      }
      const t = this.floorOf(p), hitOn = (this.rules.levelsSecOn || FLOORS.secOn)[t],   // levelsSecOn: A/B override of the hit bands
            roll = this.rng.randint(1, 6), hit = roll <= hitOn;
      this.log(`    SEC ROLL on ${FLOORS.bands[t]}: ${p.name} rolls ${roll} (${hit ? 'the SEC opens a file' : 'clear'}, 1-${hitOn} hits)`);
      this.emit('secRoll', { player: p.name, band: FLOORS.bands[t], roll, hitOn, hit });
      if (!hit) return;
      return this._secRollFile(p);
    }
    // one SEC-roll file on a tier resident (the d6 SEC ROLL's hit, or one of the levelsSecDraws fixed draws)
    async _secRollFile(p) {
      if (this.edition === 'benchmark' && this.rules.ffSecWilling === 'tower' && !p.ff_entered_sec_willingly) p.ff_entered_sec_willingly = 1;   // FF reading: the SEC opened a file on you because you chose to stay in the tower (once)
      const key = this.floorDecks ? 'FSEC' : 'SEC', c = this.draw(key);
      if (!c) return;
      this.log(`    draws ${key}: ${c.name}`);
      this.emit('draw', { player: p.name, deck: key, card: c.name });
      const pile = this.discards[this._discard_key(c)];
      if (await this._buryOffer(p, c)) return;
      if (this._v4Keep(c)) { p.hand.push(c); this.log(`    ${p.name} keeps ${c.name} in hand (it waits for its trigger)`); }
      else if (p.sec_immunity > 0) { p.sec_immunity -= 1; this.log(`    ${p.name} uses SEC Immunity (ignores ${c.name})`); this.emit('secImmunity', { player: p.name, card: c.name, left: p.sec_immunity }); pile.push(c); }
      else if (p.grace_immunity) { this.log(`    ${p.name} immune (Grace Period) — ignores ${c.name}`); pile.push(c); }
      else { await this.resolve_card(c, p, this.others_of(p)); this.after_sec_draw(c); this._discardLoose(c); }
    }
    // TIP OFF THE SEC (from the loop): the SEC card you just drew goes after a tier resident instead of you.
    // You take +1 Risk (now the SEC knows your name too); they pass a Trust Check or get knocked down a tier.
    async tip_off(p, q, c) {
      this.discards[this._discard_key(c)].push(c);
      this.log(`    ${p.name} TIPS OFF THE SEC about ${q.name} (${c.name})`);
      this.emit('tipoff', { player: p.name, target: q.name, card: c.name });
      this.add_risk(p, this.rules.levelsTipRisk, 'tipped off the SEC');
      const ok = this.rules.charAwareTrust ? await this.charTrustResolve(q, 5, null, false, 'hold your tier · SEC tip-off', 'fall') : (this.rng.randint(1, 6) >= 5);
      if (ok) this.log(`    ${q.name} holds their floor`);
      else this._knockDown(q, `${p.name} tipped off the SEC`);
    }

    raise_global_sec(amt, why, by) {
      amt = amt || 1;
      if (this.global_sec >= 8) return;
      this.global_sec = Math.min(8, this.global_sec + amt);
      this.log(`    [Global SEC +${amt} -> ${this.global_sec}] ${why || ''}`);
      this.emit('globalsec', by ? { value: this.global_sec, why, by: by.name, delta: amt } : { value: this.global_sec, why });
      if (this.global_sec >= 8 && !this.collapsed) this.begin_collapse('Global SEC reached 8');
    }
    raise_shadow_sec(amt, why) {
      amt = amt || 1;
      if (!this.expansion) return;
      this.shadow_sec = Math.min(8, this.shadow_sec + amt);
      this.log(`    [Shadow SEC +${amt} -> ${this.shadow_sec}] ${why || ''}`);
      this.emit('shadowsec', { value: this.shadow_sec, why });
      if (this.shadow_sec >= 8 && !this.collapsed) {
        this.begin_collapse('Shadow SEC reached 8');
        this.collapse_turns_left = 1;
      }
    }
    begin_collapse(reason) {
      if (this.collapsed) return;
      this.collapsed = true;
      // the tiers go first. levelsLastElevator: everyone still in the tower gets ONE last Trust Check (a plain roll —
      // no reactions mid-collapse): pass = they make the Lounge before the floors give way; fail = out to START.
      if (this.rules.levels) for (const q of this.alive_players()) if (this.floorOf(q) !== null) {
        if (this.rules.gSubpoena) { const band = FLOORS.bands[this.floorOf(q)]; q.pos = 'LOUNGE'; q.in_lounge = true; q.peak_level = 2; q._gStreak = 0; this.log(`    SUBPOENA: ${q.name} is hauled up from ${band} into the hearing room`); this.emit('enter_lounge', { player: q.name, via: 'subpoena' }); continue; }
        if (this.rules.levelsLastElevator) {
          const need = this._towerPassOn(q), roll = this.rng.randint(1, 6);
          this.emit('trustCheck', { player: q.name, roll, pass: roll >= need, need, what: 'the last elevator' });
          this._tcClose(this._tcOpen(q), q, 'the last elevator', roll, need, roll >= need, roll >= need ? null : 'start');   // 1124 pc: log line (observer-only)
          if (roll >= need) { this._ascend(q); this.log(`    THE LAST ELEVATOR: ${q.name} rolls ${roll} — makes the Lounge as the tower comes down`); this.emit('enter_lounge', { player: q.name }); continue; }
        }
        if (q.abilityName === 'Vonda Vouch' && this._cv('charVonda', 3) >= 2 && this._leakyBucket(q, 'the tower comes down')) { this._ascend(q); this.log(`    ${q.name} rides the bucket up into the Lounge`); continue; }
        this._dropToLoop(q, 'the tower comes down — the tiers go first');
      }
      // BENCHMARK "believer's exit" (L3 parity): a true believer riding the bubble when it pops got out
      // before the music stopped — bank +1 Final Favor. This is the FF line Hype never had; it gives Mark
      // (the bagholder believer) his OWN competent Final Favor lane without handing everyone Wu's doors.
      // SCOPED so it can't just feed the cynical hoarder — TWO guards (measured at scripts/_parity_ab.js):
      //   1) hype >= hypeExitAt (5, "riding the bubble") — NOT exactly MAX, which only Danny's Doughmination
      //      Juice-spike reliably hits, so a MAX bar perversely paid the hoarder, not the believer.
      //   2) juice <= hypeExitJuiceCap — the believer DIDN'T cash out. At collapse, high-Hype players split by
      //      Juice: Mark ~14 (the believer) vs Danny ~74 (bought his exit). The cap excludes Danny's war-chest
      //      exit while leaving Mark/Vonda's modest-Juice ride eligible.
      // The sole Juice leader is also excluded (belt + suspenders). Classic FF is frozen (knob OFF there).
      if (this.rules.hypeExitFF) {
        const field = this.alive_players();
        let mx = -Infinity, second = -Infinity;
        for (const q of field) { if (q.juice > mx) { second = mx; mx = q.juice; } else if (q.juice > second) second = q.juice; }
        const cap = this.rules.hypeExitJuiceCap;
        for (const q of field) {
          const soleJuiceLeader = (q.juice === mx && mx > second);   // the lone richest seat = the hoarder
          const cashedOut = (cap != null && q.juice > cap);          // sat on a Juice war chest = not a believer
          if (q.hype >= this.rules.hypeExitAt && !soleJuiceLeader && !cashedOut) q.ff_hype_exit = 1;
        }
      }
      if (this.collapse_turns_left === null) this.collapse_turns_left = 3;
      this.end_reason = `COLLAPSE: ${reason}`;
      this.log(`  *** COLLAPSE BEGINS: ${reason} ***`);
      this.emit('collapse', { reason });
    }

    // ---- Trust loss routed through the reaction window (Trust Fall / Restructuring) ----
    async lose_trust(p, amt, cause, byOpp) {
      if (amt <= 0) { p.trust -= amt; return; }
      const reacted = await this.offerReaction('wouldLoseTrust', { player: p, amount: amt, cause, byOpp });
      if (reacted) return;          // negated
      p.trust -= amt;
    }

    // Class Ring (pass on 2+) buff and The Safe (must roll 6) debuff override the threshold.
    effPassOn(p, base) {
      let v = base || 5;
      if (p._ringTurns > 0) v = Math.min(v, 2);
      if (p._forcePassOn) v = Math.max(v, p._forcePassOn);
      return v;
    }
    // Pooled Leadership Model: when a player gains Trust, opponents holding it gain +1 Juice.
    gainTrust(p, amt) {
      if (amt <= 0) { p.trust += amt; return; }
      p.trust += amt;
      for (const r of this.alive_players()) if (r !== p && r.hasConstant('CONSTANT_OPP_GAIN_TRUST_JUICE1')) r.juice += 1;
    }
    // Effective Clean count for victory, folding in character/scoring abilities.
    victoryCleanCount(p) {
      let base = p.clean_count();
      // Vonda Vouch — The Stamp: 2 face-up Dirty count as 1 Clean, IF no face-down Assets in the lineup.
      if (p.abilityName === 'Vonda Vouch' && this._cv('charVonda', 3) >= 2) base += Math.floor(p.lineup.filter(t => p.effDirty(t)).length / 2);   // Vonda v2: ANY 2 Dirty (face-down too) count as 1 Clean
      else if (p.abilityName === 'Vonda Vouch' && p.facedown_count() === 0) base += Math.floor(p.faceup_dirty().length / 2);
      // Endgame Stock Buy: at scoring, a lone Clean counts as 2 if you hold the card and have <3 Risk.
      if (base === 1 && p.risk < 3 && p.hand.some(c => c.fx === 'ENDGAME_STOCK_BUY')) return 2;
      return base;
    }

    // what: a plain-words label for the log ("Danny Reflux", "stamp the books", a card name ...): observer-only (1124 pc, E-4005)
    async trust_check(p, pass_on, what = null) {
      pass_on = this.effPassOn(p, pass_on || 5);
      let roll = this.rng.randint(1, 6);
      let ok = roll >= pass_on;
      const tc = this._tcOpen(p), done = (pass, note) => { this._tcClose(tc, p, what, roll, pass_on, pass, note); return pass; };
      if (!ok) {
        // failed-trust-check reactions (re-roll / phantom)
        const r = await this.offerReaction('failedTrustCheck', { player: p, pass_on });
        if (r === 'reroll') { roll = this.rng.randint(1, 6); ok = roll >= pass_on; if (ok) return done(true, 'reroll'); }
        else if (r === 'phantom') { p.juice += 2; this.log(`    ${p.name} Phantom Holdings: +2 Juice, ignores the Risk`); return done(false, 'phantom'); }
        // Benchmark floor (L4): rock-bottom (Juice ≤ 0) gets one Grace per turn so a fail can't compound you into burnout
        if (this.rules.floor && p.juice <= 0 && !p._graceUsed) { p._graceUsed = true; this.log(`    Grace Period (Benchmark): ${p.name} is already in the hole — failed check adds no Risk`); return done(false, 'grace'); }
        this.add_risk(p, 1, 'failed Trust Check');
        if (p.hasConstant('CONSTANT_FAIL_TRUSTCHECK_RISK2')) this.add_risk(p, 1, 'Toxic Asset (extra Risk on fail)');
        return done(false, r === 'reroll' ? 'reroll' : null);
      }
      return done(ok);
    }

    // 1124 pc (E-4005): observer-only bookkeeping so the log can say what a Trust Check ACTUALLY did. No RNG, no game
    // state: _tcOpen starts counting the Risk that lands on p (add_risk feeds it), _tcClose emits `trustCheckDone`
    // { what, roll (the final die), need, pass, risk (the real Risk change, 0 for GRACE / a 2–4p climb / Phantom), note, burnout }.
    // The golden master hashes the log lines, not events, so engine outcomes are untouched.
    _tcOpen(p) { const prev = this._tcAcc || null; this._tcAcc = { p, risk: 0, ffb: p.ff_burnout || 0, prev }; return this._tcAcc; }
    _tcClose(acc, p, what, roll, need, pass, note) {
      if (this._tcAcc === acc) this._tcAcc = acc.prev;
      this.emit('trustCheckDone', { player: p.name, what: what || null, roll, need, pass: !!pass, risk: acc.risk, note: note || null, burnout: (p.ff_burnout || 0) > acc.ffb });
    }

    // Character/ability-aware Lounge & eviction Trust Check (Benchmark charAwareTrust). Mirrors trust_check's
    // roll + failure machinery — effPassOn (Class Ring pass-on-2 / The Safe roll-6), the reroll / Phantom
    // Holdings reactions, the Benchmark floor grace, and the Raptor Leasing +2 fail penalty — but leaves the
    // SUCCESS action (enter the Lounge / stay) to the caller so each site keeps its own consequence.
    // applyFailRisk=false: the caller's fail consequence is NOT a Risk hit (collapse eviction boots to START),
    // so skip the +1 Risk / Raptor / floor and just report the pass/fail of the roll (still honoring effPassOn
    // + a reroll reaction). Returns true iff the check passes.
    // what: plain-words label for the log (observer-only, 1124 pc E-4005). noRiskNote: why a miss costs no Risk here
    // (e.g. '2–4 players' for a climb), shown in the log when applyFailRisk is false.
    async charTrustResolve(p, base_pass_on, failCause, applyFailRisk = true, what = null, noRiskNote = null) {
      const pass_on = this.effPassOn(p, base_pass_on);
      let roll = this.rng.randint(1, 6);
      this.emit('trustCheck', { player: p.name, roll, pass: roll >= pass_on, need: pass_on, what });
      const tc = this._tcOpen(p), done = (pass, note) => { this._tcClose(tc, p, what, roll, pass_on, pass, note); return pass; };
      if (roll >= pass_on) return done(true);
      const r = await this.offerReaction('failedTrustCheck', { player: p, pass_on });
      if (r === 'reroll') { roll = this.rng.randint(1, 6); if (roll >= pass_on) return done(true, 'reroll'); }
      else if (r === 'phantom') { p.juice += 2; this.log(`    ${p.name} Phantom Holdings: +2 Juice, ignores the penalty`); return done(false, 'phantom'); }
      if (!applyFailRisk) return done(false, noRiskNote || (r === 'reroll' ? 'reroll' : null));
      if (this.rules.floor && p.juice <= 0 && !p._graceUsed) { p._graceUsed = true; this.log(`    Grace Period (Benchmark): ${p.name} is already in the hole — failed check adds no Risk`); return done(false, 'grace'); }
      this.add_risk(p, 1, failCause);
      if (p.hasConstant('CONSTANT_FAIL_TRUSTCHECK_RISK2')) this.add_risk(p, 1, 'Toxic Asset (extra Risk on fail)');
      return done(false, r === 'reroll' ? 'reroll' : null);
    }

    add_risk(p, amt, why) {
      if (amt <= 0) { p.risk = Math.max(0, p.risk + amt); return; }
      p.risk += amt;
      // logRiskWhy (1126 PC order 80, OBSERVER-ONLY, default OFF): write the reason for every Risk gain to the log, so a log-reading
      // tool can see Risk the log never named (Tall Poppy). One log line, no RNG, no state. OFF = byte-identical log.
      if (this.logRiskWhy) this.log(`    [Risk +${amt} -> ${p.risk}] ${p.name}: ${why || '(no reason given)'}`);
      for (let a = this._tcAcc; a; a = a.prev) if (a.p === p) { a.risk += amt; break; }   // 1124 pc: observer-only Risk tally for the Trust Check log
      if (p.hasConstant('CONSTANT_RISK_GIVES_HYPE')) {
        p.hype += amt;
        this.log(`    ${p.name} Toxic Merger: +${amt} Hype from risk gain`);
      }
      if (p.risk >= BURNOUT_RISK) this.burnout(p);
    }
    // Spending a Bribe ALWAYS costs the user +2 Risk (rule sheet BRIBES: "...BUT add +2 Risk"). Lore-driven:
    // even one Bribe pushes your threshold toward being "discovered," so burnout looms — the desperate /
    // lean-into-crime play. [BENCHMARK] faithfulCards; Classic keeps the frozen (risk-free) reference.
    // (Buying a Bribe for 3 Juice is Risk-free — the Risk lands when you USE it. Cards that redirect the
    // Bribe's penalty, e.g. Asset in Transit, handle their own Risk and don't route through here.)
    spendBribe(p) { p.bribes -= 1; p.ff_bribe_used += 1; if (this.rules.faithfulCards) this.add_risk(p, 2, 'used a Bribe (+2 Risk)'); }
    burnout(p) {
      if (p.burned && !this.rules.repeatBurnout) return;   // print: "If your Risk reaches 8" — every time, not once a game
      p.burned = true; p.ff_burnout += 1;
      p.lineup = p.lineup.filter(t => t.card.undiscardable);
      p.trust = 0; p.bribes = 0; p.risk = 5; p.juice = 1;
      if (this.rules.levels && this.floorOf(p) !== null) this._dropToLoop(p, 'burnout');
      if (this.rules.gauntlet && p.in_lounge) { p.in_lounge = false; p.pos = 'START'; p.lounge_streak = 0; p._gStreak = 0; this.log(`    ${p.name} burns out in the Lounge -> START`); this.emit('evict', { player: p.name, why: 'burnout' }); }
      this.log(`    !! BURNOUT ${p.name} -> risk 5, juice 1, assets/trust/bribes wiped (undiscardables kept)`);
      this.emit('burnout', { player: p.name });
    }

    alive_players() { return this.players.filter(p => p.alive); }
    others_of(p) { return this.alive_players().filter(x => x !== p); }
    highest_trust() { const a = this.alive_players(); if (!a.length) return null; return a.reduce((m, x) => x.trust > m.trust ? x : m); }
    highest_juice() { const a = this.alive_players(); if (!a.length) return []; const m = Math.max(...a.map(x => x.juice)); return a.filter(x => x.juice === m); }

    async pick_target(actor, others, ctx, hostileSrc) {
      if (!others.length) return null;
      const tgt = await this.decide(actor, { kind: 'target', candidates: others, others, ctx });
      if (!tgt) return null;
      // faithful: a HOSTILE targeted effect opens the 'targeted' reaction window — Friendly Audit (reverse)
      // and On a Technicality (ignore) can ward it off. Returning null wards the effect (callers guard on it).
      if (hostileSrc && this.rules.faithfulCards) {
        const res = await this.checkTargeted(tgt, hostileSrc, actor);
        if (res === 'ignored' || res === 'reversed') {
          if (res === 'reversed') this.add_risk(actor, 1, `${hostileSrc.name} reversed onto its source`);   // Friendly Audit turns it back on you
          if (res === 'ignored') await this.technicalityPrice(actor, hostileSrc);                            // On a Technicality: the source pays
          return null;
        }
      }
      // Iron-Clad Purchase Agreement: gain +1 Juice whenever targeted by an opponent's effect.
      if (tgt !== actor && tgt.hasConstant('CONSTANT_TARGETED_JUICE1')) tgt.juice += 1;
      return tgt;
    }
    /** Ask a HUMAN which Asset an effect lands on; bots keep the legacy [0] pick.
     *  Parity-safe by construction: no decide() call happens unless a human is seated, so bot games
     *  and the golden master are untouched. `actor` is whoever the printed text says chooses — which
     *  is not always the owner (Walking the Walk: "of YOUR choice" = the caster). */
    async pickOrDefault(actor, pool, ctx) {
      if (!pool.length) return null;
      if (!(this.rules.faithfulCards && actor.isHuman)) return pool[0];
      return (await this.pick_asset(actor, pool, ctx)) || pool[0];
    }
    async pick_asset(actor, candidates, ctx) {
      if (!candidates.length) return null;
      return await this.decide(actor, { kind: 'asset', candidates, ctx });
    }

    _discard_asset(q, tup) {
      const i = q.lineup.indexOf(tup);
      if (i >= 0 && !tup.card.undiscardable) {
        q.lineup.splice(i, 1);
        this.discards[this._discard_key(tup.card)].push(tup.card);
        if (!q.effDirty(tup)) {
          for (const r of this.alive_players())
            if (r !== q && r.hasConstant('CONSTANT_OPP_DISCARD_CLEAN_JUICE1')) r.juice += 1;
        }
        return true;
      }
      return false;
    }
    _discard_key(c) { return ({ AdvMarket: 'Market', AdvAsset: 'Asset', ShadowSEC: this.floorDecks ? 'FSEC' : 'SEC' })[c.deck] || c.deck; }
    after_sec_draw(card) {
      if (this.expansion && card.deck === 'ShadowSEC') this.raise_shadow_sec(1, `Shadow SEC card drawn (${card.name})`);
    }

    // ============== REACTION STACK ==============
    // Offer a window to any player holding a card that responds to `trigger`. Resolve inner-first
    // (we offer in turn order from the trigger; first responder resolves, then we re-scan).
    async offerReaction(trigger, ctx) {
      const fxs = REACTS[trigger]; if (!fxs) return false;
      const order = this.alive_players();
      for (const q of order) {
        if (ctx.player === q && (trigger === 'wouldLoseTrust' || trigger === 'failedTrustCheck' || trigger === 'wouldLoseDirty')) {
          // self-reactions are valid for these
        } else if (trigger === 'targeted' && q !== ctx.player) {
          continue;  // only the targeted player may use targeted reactions
        } else if ((trigger === 'wouldLoseTrust' || trigger === 'failedTrustCheck' || trigger === 'wouldLoseDirty') && q !== ctx.player) {
          continue;  // these protect the affected player only
        }
        // find an eligible card in hand or lineup
        const fromHand = q.hand.find(c => fxs.includes(c.fx));
        const fromLine = q.lineup.find(t => fxs.includes(t.card.fx));
        const card = fromHand || (fromLine && fromLine.card);
        if (!card) continue;
        const want = await this.decide(q, { kind: 'react', card, trigger, ctx });
        if (!want) continue;
        // consume the card
        if (fromHand) q.hand.splice(q.hand.indexOf(card), 1);
        else this._discard_asset_entry_silent(q, fromLine);
        this.discards[this._discard_key(card)].push(card);
        this.log(`    ${q.name} reacts with ${card.name}`);
        this.emit('react', { player: q.name, card: card.name, trigger });
        const res = await this._applyReaction(card.fx, q, ctx);
        return res === undefined ? true : res;
      }
      return false;
    }
    _discard_asset_entry_silent(q, tup) { const i = q.lineup.indexOf(tup); if (i >= 0) q.lineup.splice(i, 1); }

    async _applyReaction(fx, q, ctx) {
      switch (fx) {
        case 'MANUAL_TRUSTFALL':       if (ctx.byOpp) { ctx.byOpp.hype = 0; this.log(`    Trust Fall: ${ctx.byOpp.name} dropped to 0 Hype`); } return true;
        case 'MANUAL_RESTRUCTURE':     { const c = this.draw('Market'); if (c) q.hand.push(c); return this.rules.faithfulCards ? false : true; }   // faithful: "SUBTRACT the Trust, draw a Market card" — the loss still happens (return false = not negated)
        case 'MANUAL_REROLL':          return 'reroll';
        case 'MANUAL_PHANTOM':         return 'phantom';
        case 'MANUAL_TECHNICALITY':    ctx.ignored = true; return true;     // effect source pays (handled by caller)
        case 'MANUAL_REVERSE':         ctx.reversed = true; return true;
        case 'MANUAL_CONTROLLED_BURN': {  // +1 Hype; the threatened Dirty leaves you and lands on an opponent
          q.hype += 1; ctx.kept = true;
          if (ctx.asset) {
            const i = q.lineup.indexOf(ctx.asset); if (i >= 0) q.lineup.splice(i, 1);
            const opps = this.others_of(q);
            if (opps.length) { const tgt = await this.pick_target(q, opps, 'controlled-burn'); tgt.lineup.push(this.mkEntry(ctx.asset.card, true, true)); }
          }
          return true;
        }
        case 'MANUAL_INTERCEPT': {  // steal the clean asset to hand, +2 Risk (Bribe shifts to opp)
          if (ctx.asset && ctx.actor) {
            const i = ctx.actor.lineup.indexOf(ctx.asset);
            if (i >= 0) ctx.actor.lineup.splice(i, 1);
            q.hand.push(ctx.asset.card); q.ff_stole_asset += 1; ctx.intercepted = true;
            if (q.bribes > 0) { q.bribes -= 1; q.ff_bribe_used += 1; this.add_risk(ctx.actor, 2, 'Asset in Transit (bribe-shifted)'); }
            else this.add_risk(q, 2, 'Asset in Transit');
          }
          return true;
        }
        case 'MANUAL_COUNTERPARTY': {  // opp discards the clean asset + draws SEC
          if (ctx.asset && ctx.actor) {
            this._discard_asset(ctx.actor, ctx.asset); ctx.intercepted = true;
            const c = this.draw('SEC'); if (c) { await this.resolve_card(c, ctx.actor, this.others_of(ctx.actor)); this.after_sec_draw(c); }
          }
          return true;
        }
        default: return true;
      }
    }

    // Discard a Dirty asset, first offering its owner the Controlled Burn reaction window.
    async loseDirtyAsset(q, t) {
      if (!t) return;
      const ctx = { player: q, asset: t };
      await this.offerReaction('wouldLoseDirty', ctx);
      if (ctx.kept) return;            // Controlled Burn rerouted it to an opponent
      this._discard_asset(q, t);
    }

    // A targeted MANUAL effect calls this first; returns 'ok' | 'ignored' | 'reversed'.
    // On a Technicality's second sentence: "If the effect was initiated by a PLAYER-CONTROLLED ASSET,
    // controlling player must discard that Asset OR gain +2 Risk." So it only bites when the effect came
    // off an Asset sitting in the actor's Lineup — a card played straight from hand isn't player-controlled
    // in play, and costs its caster nothing. The actor chooses which way to pay.
    async technicalityPrice(actor, srcCard) {
      if (!actor || !srcCard || !this.rules.faithfulCards) return;
      const entry = actor.lineup.find(t => t.card === srcCard);
      if (!entry) return;                       // not an in-play Asset — no price to pay
      if (entry.card.undiscardable) { this.add_risk(actor, 2, `${srcCard.name} ignored on a technicality`); return; }
      const pick = await this.decide(actor, { kind: 'chooseOr', title: 'On a Technicality',
        a: `Discard ${srcCard.name}`, b: 'Take +2 Risk', bCls: 'no' });
      if (pick === 'b') { this.add_risk(actor, 2, `${srcCard.name} ignored on a technicality`); }
      else { this._discard_asset(actor, entry); this.log(`    On a Technicality: ${actor.name} discards ${srcCard.name}`); }
    }

    async checkTargeted(target, srcCard, actor) {
      const ctx = { player: target, srcCard, actor };
      await this.offerReaction('targeted', ctx);
      if (ctx.ignored) { this.log(`    ${target.name} ignores ${srcCard.name} on a technicality`); return 'ignored'; }
      if (ctx.reversed) { this.log(`    ${target.name} reverses ${srcCard.name} (Friendly Audit)`); return 'reversed'; }
      return 'ok';
    }

    // ============== CARD RESOLUTION ==============
    async resolve_card(card, p, others) {
      // 1112 SEC (secFizzle): an SEC file that lands on nothing STAYS OPEN — Global SEC +1 (the deck now feeds the meter)
      if (this.rules.secFizzle && (card.deck === 'SEC' || card.deck === 'ShadowSEC') && !this._inFizzle) {
        const snap = () => JSON.stringify(this.players.map(q => [q.juice, q.trust, q.hype, q.risk, q.bribes, q.pos, q.skip_next, q.hand.length, q.lineup.map(t => [t.up, t.dirty, t.mods.length])]).concat([this.global_sec, this.shadow_sec]));
        const before = snap(); this._inFizzle = true;
        let r; try { r = await this._resolveCC(card, p, others); } finally { this._inFizzle = false; }
        if (snap() === before && !this.collapsed) this.raise_global_sec(1, `the file stays open (${card.name} found nothing)`, { name: '(the deck)' });
        return r;
      }
      return this._resolveCC(card, p, others);
    }
    async _resolveCC(card, p, others) {
      // FF reading 'Clean turned Dirty' (knob ffCleanDirty): a card leaves one of YOUR Clean Lineup Assets Dirty → −1 Final Favor
      if (!this.rules.ffCleanDirty) return this._resolveDeck(card, p, others);
      const snap = new Map(this.players.map(q => [q, q.lineup.filter(t => !q.effDirty(t))]));
      const r = await this._resolveDeck(card, p, others);
      for (const [q, clean] of snap) { const n = clean.filter(t => q.lineup.includes(t) && q.effDirty(t)).length; if (n) { q.ff_clean_turned_dirty += n; this.log(`    ${q.name}: a Clean Asset turned Dirty (−${n} Final Favor)`); } }
      return r;
    }
    async _resolveDeck(card, p, others) {
      // BENCHMARK DECK v4 (knob benchmarkDeck:'v4'): the rewritten deck — supersedes assetFlow / camperCards
      const v4 = this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4' ? BENCH_V4[card.name] : null;
      if (v4 && !v4.fx) {
        const fire = v4.dead && v4.dead(this, p, others || []);
        const r = await this._resolveCore(card, p, others);
        if (v4.always === 'asset') this._assetFlowDraw(p, card.name);
        if (fire) await this._v4Fallback(v4.fb, p, others || [], card);
        if (v4.after === 'towerLowTrust') for (const q of this.alive_players()) if (this.floorOf(q) !== null && q.trust <= 1) this._knockDown(q, card.name);
        if (v4.then) await this._v4Then(v4.then, p, others || [], card);
        return r;
      }
      if (this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4') return this._resolveCore(card, p, others);
      // ASSET FLOW (Benchmark Core rewrite, knob assetFlow): NO DEAL? draws an Asset when the card had nothing to act on
      const af = (this.edition === 'benchmark' && this.rules.assetFlow && ASSET_FLOW[card.name]) || null;
      if (af && af.tier <= this.rules.assetFlow) {
        const fire = af.always || (af.dead && af.dead(this, p, others || []));
        const r = await this._resolveCore(card, p, others);
        if (fire) this._assetFlowDraw(p, af.always ? card.name : `${card.name} — NO DEAL`);
        return r;
      }
      return this._resolveCore(card, p, others);
    }
    async _resolveCore(card, p, others) {
      // Benchmark edition may give a card a sharper job (Classic always uses the printed fx)
      const v4fx = this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4' && BENCH_V4[card.name] && BENCH_V4[card.name].fx;
      const cc = !v4fx && this.edition === 'benchmark' && this.rules.camperCards && CAMPER[card.name];
      const fx = v4fx || (cc && (this.rules.camperCards & cc.bit) && cc.fx) ||
                 (this.edition === 'benchmark' && this.rules.assetFlow >= 2 && ASSET_FLOW[card.name] && ASSET_FLOW[card.name].fx) ||
                 (this.edition === 'benchmark' && BENCHMARK_FX[card.name]) || card.fx;
      const R = this.rng;
      const alive = () => this.alive_players();
      const D = (q, t) => this._discard_asset(q, t);
      const lt = (q, amt, why, by) => this.lose_trust(q, amt, why, by);
      if (fx.startsWith('MANUAL')) return await this._resolveManual(card, p, others);
      switch (fx) {
        case 'ALL_JUICE-1_TRUSTCHECK_FAILHYPE': for (const q of alive()) { q.juice -= 1; if (!(await this.trust_check(q, undefined, card.name))) { q.hype -= 2; if (this.rules.levels && this.floorOf(q) !== null) this._knockDown(q, 'Anonymous Board Letter'); } } break;   // LEVELS card: a fail in the tower also falls a tier
        case 'ALL_DISCARD_ELSE_RISK1': for (const q of alive()) { if (q.hand.length) q.hand.splice(R.randrange(q.hand.length), 1); else this.add_risk(q, 1, 'Audit Panic'); } break;
        case 'ROLL_SELF_OR_ALL_TRUST2': if (R.randint(1, 6) <= 3) await lt(p, 2, 'CEO Forfeits'); else for (const q of alive()) await lt(q, 2, 'CEO Forfeits'); break;
        case 'ALL_HYPE-2_DIRTY_DISCARD': for (const q of alive()) { q.hype -= 2; if (q.faceup_dirty().length) { if (this.rules.faithfulCards && q.isHuman) { const a = await this.pick_asset(q, q.lineup.slice(), 'compliance-sweep'); if (a) this._discard_asset(q, a); else await this.loseDirtyAsset(q, q.faceup_dirty()[0]); } else await this.loseDirtyAsset(q, q.faceup_dirty()[0]); } } break;   // faithful: discard an Asset of THEIR choice
        case 'ALL_REVEAL_0ASSET_RISK-1': for (const q of alive()) { this.learnAll(q.lineup.filter(t => !t.up).map(t => t.card), q, 'Counting Sheep'); if (q.asset_count() === 0) this.add_risk(q, -1); } break;   // the reveal is the card's whole first sentence
        case 'RISK3PLUS_JUICE-3': for (const q of alive()) if (q.risk >= 3) q.juice -= 3; break;
        case 'TRUST0_RISK+3': for (const q of alive()) if (q.trust <= 0) this.add_risk(q, 3, 'Fake Receipts'); break;
        case 'ALL_DISCARD_ELSE_TRUST-1': for (const q of alive()) { if (q.hand.length) q.hand.splice(R.randrange(q.hand.length), 1); else await lt(q, 1, 'Document Request'); } break;
        case 'ALL_DRAW_SEC': { let ord = alive(); if (this.rules.faithfulCards) { const b = alive(), si = b.indexOf(p); if (si > 0) ord = b.slice(si).concat(b.slice(0, si)); } for (const q of ord) { const c = this.draw('SEC'); if (c) { await this.resolve_card(c, q, alive().filter(x => x !== q)); this.after_sec_draw(c); } } break; }   // faithful: initiate with the drawer
        case 'ALL_JUICE-2': for (const q of alive()) q.juice -= 2; break;
        case 'ALL_HYPE+2': for (const q of alive()) q.hype += 2; break;
        case 'HYPE4_TRUST-2_ELSE_DISCARD_OR_RISK2': for (const q of alive()) { if (q.hype >= 4) await lt(q, 2, 'Mark to Mayhem'); else if (this.rules.faithfulCards && q.isHuman && q.lineup.length) { const pick = await this.decide(q, { kind: 'chooseOr', title: 'Mark to Mayhem', a: 'Discard an in-play Asset', b: 'Take +2 Risk', bCls: 'no' }); if (pick === 'b') this.add_risk(q, 2, 'Mark to Mayhem'); else { const a = await this.pick_asset(q, q.lineup.slice(), 'mayhem'); if (a) D(q, a); else this.add_risk(q, 2, 'Mark to Mayhem'); } } else { if (q.lineup.length) D(q, q.lineup[0]); else this.add_risk(q, 2, 'Mark to Mayhem'); } } break;
        case 'ASSET2_HYPE-2_THEN_0DISCARD': for (const q of alive()) if (q.asset_count() >= 2) { const h0 = q.hype; q.hype -= 2; const brought = this.rules.faithfulCards ? (h0 > 0 && q.hype <= 0) : (q.hype <= 0); if (brought && q.lineup.length) D(q, q.lineup[0]); } break;   // faithful: "if this loss BRINGS any player to 0 Hype" — it must CROSS, not already be there
        case 'CLEAN_DISCARD_ELSE_0ASSET_HYPE2': for (const q of alive()) { if (q.faceup_clean().length) { if (this.rules.faithfulCards && q.isHuman && q.hand.length) { const pick = await this.decide(q, { kind: 'chooseOr', title: 'Marked Livestock', a: 'Discard a card from hand', b: 'Discard an in-play Clean Asset' }); if (pick === 'b') D(q, q.faceup_clean()[0]); else { const c = q.hand.splice(0, 1)[0]; this.discards[this._discard_key(c)].push(c); } } else if (q.hand.length) q.hand.splice(R.randrange(q.hand.length), 1); else D(q, q.faceup_clean()[0]); } else if (q.asset_count() === 0) q.hype += 2; } break;
        case 'THE_SAFE_V4': { const pool = others.filter(q => q.pos === 'START' || this.track.exits.has(q.pos) || this.floorOf(q) !== null || (this.rules.gauntlet && q.in_lounge)); /* 1113: the Lounge is the top of the tower */ if (pool.length) { const tgt = await this.pick_target(p, pool, undefined, card); if (tgt) { tgt._safe_pending = 6; this.log(`    The Safe: ${tgt.name} must roll a 6 to pass any Trust Check next turn`); } } break; }
        case 'PIGS_V4': { const field = alive(), mx = Math.max(...field.map(q => q.asset_count()));
          if (mx >= 2) { for (const q of field.filter(q => q.asset_count() === mx)) { const tgt = q.faceup_clean().length ? q.faceup_clean()[0] : q.lineup[0]; D(q, tgt); await lt(q, 1, 'Pigs Get Slaughtered'); } }
          else await lt(p, 1, 'Pigs Get Slaughtered (the pig is you)'); break; }
        case 'TOWER_TOUR_V4': { if (this.rules.levels && !this.collapsed && !p.in_lounge && this.floorOf(p) === null) { this._ascend(p); this.log(`    Tower Tour: ${p.name} steps onto ${FLOORS.bands[0]}`); }
          else if (this.floorOf(p) !== null || p.in_lounge) this.gainTrust(p, 1);
          else { p.pos = 'START'; p.in_lounge = false; } break; }
        case 'RAPTOR_IMPLODE_V4': { const tgt = others.length ? await this.pick_target(p, others, undefined, card) : null; if (tgt) p.juice += Math.max(2, tgt.lineup.length); break; }
        case 'SENATE_CAMPER': { const big = alive().filter(q => q.asset_count() >= 3); if (big.length) { for (const q of big) this.add_risk(q, 3, 'Senate Hearing'); break; }
          const loop = alive().filter(q => this._onLoop(q)); if (!loop.length) break; const lo = Math.min(...loop.map(q => q.risk));
          for (const q of loop) if (q.risk === lo) { this.log(`    Senate Hearing: ${q.name} is called as the cleanest witness`); this.add_risk(q, 2, 'Senate Hearing (cleanest witness)'); } break; }
        case 'MISFIT_CAMPER': { const two = alive().filter(q => q.asset_count() >= 2);
          if (two.length) { for (const q of two) { const h0 = q.hype; q.hype -= 2; if (h0 > 0 && q.hype <= 0 && q.lineup.length) D(q, q.lineup[0]); } }
          else for (const q of alive()) if (this._onLoop(q) && q.hype >= 5) { q.hype -= 2; this.log(`    Mark to Misfit: ${q.name} (on the loop, riding Hype) -2 Hype`); } break; }
        case 'OFFRECORD_CAMPER': { const loop = alive().filter(q => this._onLoop(q)); if (loop.length) { const t = loop.reduce((m, x) => x.trust > m.trust ? x : m); t.skip_next = true; this.log(`    Off-Record Testimony: ${t.name} skips their next turn`); } break; }
        case 'HIGHEST_TRUST_SKIP': { const t = this.highest_trust(); if (t) t.skip_next = true; break; }
        case 'ALL_RISK1_UNLESS_MARKET_DISCARD': for (const q of alive()) { const md = q.hand.filter(c => c.deck === 'Market' || c.deck === 'AdvMarket'); if (md.length) q.hand.splice(q.hand.indexOf(md[0]), 1); else this.add_risk(q, 1, 'Regulatory Blitz'); if (q.hype >= 4) this.add_risk(q, 1, 'Blitz hype'); } break;
        case 'SELF_0FACEDOWN_RISK-1': if (p.facedown_count() === 0) this.add_risk(p, -1); break;
        case 'ALL_JUICE2_RISK2': for (const q of alive()) { q.juice += 2; const bb = q.ff_burnout; this.add_risk(q, 2, 'Rolling Blackouts'); if (this.rules.faithfulCards && q.ff_burnout > bb) q.juice = 2; } break;   // faithful: if this causes BURNOUT, start with 2 Juice (not 1)
        case 'HIGHEST_TRUST_DISCARD_CLEAN_ELSE_SKIP_OTHERS_RISK-1': { const t = this.highest_trust(); if (t) { if (t.faceup_clean().length) D(t, t.faceup_clean()[0]); else t.skip_next = true; for (const q of alive()) if (q !== t) this.add_risk(q, -1); } break; }
        case 'ASSET3_RISK+3': for (const q of alive()) if (q.asset_count() >= 3) this.add_risk(q, 3, 'Senate Hearing'); break;
        case 'ALL_ROLL_DISCARD_HAND_OR_ASSET': for (const q of alive()) if (q.hand.length) { if (R.randint(1, 6) <= 4) q.hand.splice(R.randrange(q.hand.length), 1); else if (q.lineup.length) D(q, q.lineup[0]); else if (q.asset_count() === 0) this.add_risk(q, 2, 'Spreadsheet'); } break;
        case 'SHIFT_RISK_ELSE_TRUST-1': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { if (this.rules.faithfulCards) { const shift = Math.min(1, Math.max(0, p.risk)); this.add_risk(p, -shift); this.add_risk(tgt, shift, 'Token Diversion'); } else { this.add_risk(p, -1); this.add_risk(tgt, 1, 'Token Diversion'); }
            // LEVELS card (Benchmark Core): diverting it onto someone IN THE TOWER is a tip-off — they pass a Trust Check or fall a tier
            if (this.rules.levels && this.floorOf(tgt) !== null) { const held = this.rules.charAwareTrust ? await this.charTrustResolve(tgt, 5, null, false, `hold your tier · ${card.name}`, 'fall') : (R.randint(1, 6) >= 5);
              this.emit('tipoff', { player: p.name, target: tgt.name, card: card.name }); if (held) this.log(`    ${tgt.name} holds their floor`); else this._knockDown(tgt, `${p.name}'s Token Diversion`); } } } if (p.bribes === 0) await lt(p, 1, 'Token Diversion'); break;   // faithful: SHIFT risk (don't create it) + wardable
        case 'SELF_RISK_PER_DIRTY': { const per = (this.rules.faithfulCards && p.ff_bribe_used > 0) ? 2 : 1; this.add_risk(p, p.faceup_dirty().length * per, 'What the Hell'); break; }   // faithful: +2/Asset if you have used a Bribe
        case 'SELF_JUICE1': p.juice += 1; break;
        case 'GOLDEN_PARACHUTE': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { if (this.rules.faithfulCards) p.juice -= 3; tgt.juice += 3; const gone = await this.pickOrDefault(tgt, tgt.lineup.slice(), 'golden-parachute'); if (gone) D(tgt, gone); } } break;   // printed: "discard an Asset of THEIR choice"   // faithful: YOU give them the 3 Juice
        case 'JUICE_TANKER': { const roll = R.randint(1, 6); p.juice += roll; if (roll <= 2) { for (const t of p.lineup) if (t.card === card) { t.up = true; t.dirty = true; t._broken = true; } this.log(`    Juice Tanker broke (rolled ${roll}) -> dead Dirty Asset`); } break; }
        case 'JUNK_VEHICLE': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { tgt._junk_tax_pending = true; this.log(`    Junk Vehicle Trust: ${tgt.name} pays 2 Juice/space on their next turn`); } } break;
        case 'STAKEHOLDER_SUMMIT': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { if (tgt.hype > 0) { tgt.hype -= 1; p.hype += 1; } else this.add_risk(tgt, 1, 'Stakeholder Summit'); } } break;
        case 'THE_SAFE': { const stair = others.filter(q => q.pos === 'START' || this.track.exits.has(q.pos)); const pool = this.rules.faithfulCards ? stair : others; if (pool.length) { const tgt = await this.pick_target(p, pool, undefined, card); if (tgt) { tgt._safe_pending = 6; this.log(`    The Safe: ${tgt.name} must roll a 6 to pass any Trust Check next turn`); } } break; }   // faithful: only an opponent ON a Golden Staircase
        case 'BEARS': { if (p.facedown_count() >= 2) p.juice += 3; const cl = p.hand.filter(c => c.ctype === 'Clean'); if (cl.length) { this.add_risk(p, 2, 'Bears'); p.hand.splice(p.hand.indexOf(cl[0]), 1); } break; }
        case 'BULLS': if (p.asset_count() >= 2) { p.juice += 3; if (p.juice >= 8) { const c = this.draw('SEC'); if (c) { await this.resolve_card(c, p, others); this.after_sec_draw(c); } } } break;
        case 'EXEC_BACKPAT': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { if (tgt.trust > 0) { await lt(tgt, 1, 'Exec Back-Pat', p); this.gainTrust(p, 1); } if (tgt.hype > 0) { tgt.hype -= 1; p.hype += 1; } } } break;
        case 'JUICE_SPLIT_DEAL': { const tgt = others.length ? await this.pick_target(p, others) : null; p.juice += 1; this._assetFlowDraw(p, 'Juice Split Agreement'); if (tgt) { tgt.juice += 1; this._assetFlowDraw(tgt, 'Juice Split Agreement'); } break; }   // ASSET FLOW tier 2: the deal moves Assets to both sides
        case 'JUICE_SPLIT': if (others.length) (await this.pick_target(p, others)).juice += 1; p.juice += 1; break;
        case 'LATE_DISCLOSURE': this.learnAll(p.hand, p, 'Late Disclosure'); if (p.hand.length === 0) for (const q of others) this.add_risk(q, 1, 'Late Disclosure'); break;   // you show your whole hand — that IS the card
        case 'PIGS': if (p.asset_count() >= 3) { const tgt = p.faceup_clean().length ? p.faceup_clean()[0] : p.lineup[0]; D(p, tgt); await lt(p, 1, 'Pigs Get Slaughtered'); } break;
        case 'PUMP_DITCH': if (p.lineup.length) { D(p, p.lineup[0]); p.hype += 3; } break;
        case 'SHORT_SELLER': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { tgt.juice -= 1; p.juice += 1; if (!(await this.trust_check(tgt, undefined, card.name))) this.add_risk(tgt, 2, 'Short-Seller'); } } break;
        case 'STOCK_INFLATE': p.hype *= 2; await lt(p, 1, 'Stock Inflation'); break;
        case 'TOWER_TOUR': p.pos = 'START'; p.in_lounge = false; break;
        case 'TRADING_WEATHER': if (R.randint(1, 6) >= 4) for (const q of alive()) q.juice += 2; else for (const q of alive()) this.add_risk(q, 1, 'Trading Weather'); break;
        case 'TRUST_OPTION_ROLLOVER': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { const shift = this.rules.faithfulCards ? Math.min(1, Math.max(0, p.risk)) : 1; this.add_risk(p, -shift); this.add_risk(tgt, shift, 'Rollover'); } } break;   // faithful: TRANSFER Risk, same as Token Diversion
        case 'WALKING_WALK': { const fd = others.filter(q => q.facedown_count() > 0); if (fd.length) { const tgt = await this.pick_target(p, fd, undefined, card); if (tgt) { const a = await this.pickOrDefault(p, tgt.lineup.filter(t => !t.up), 'walking-walk'); if (a) D(tgt, a); } } break; }   // "of YOUR choice" — the CASTER picks, blind unless they've seen it
        case 'STOCK_BACK': { const dpile = this.discards['Asset']; const cleans = dpile.filter(c => c.ctype === 'Clean'); if (cleans.length) { const c = cleans[cleans.length - 1]; dpile.splice(dpile.indexOf(c), 1); p.hand.push(c); this.log(`    We're Gonna Get the Stock Back! recovers ${c.name}`); } break; }
        case 'CLASS_RING': p._ringTurns = 2; this.log(`    Class Ring: your Trust Checks pass on 2+ (this turn + your next)`); break;
        case 'ENDGAME_STOCK_BUY': break;  // scoring card — stays in hand (HOLD_IN_HAND); see victoryCleanCount
        case 'COMPLIANCE_DIVIDEND': { if (this.rules.faithfulCards) { const victims = others.filter(q => q.lineup.some(t => t.up)); if (victims.length) { const tgt = await this.pick_target(p, victims, undefined, card); if (tgt) { const fu = tgt.lineup.filter(t => t.up); const a = (await this.pick_asset(p, fu, 'compliance-dividend')) || fu[0]; if (a) { a.mods.push({ tag: 'conditional', noeffect: true, turns: Infinity, src: card.name }); this.log(`    Compliance Dividend: ${tgt.name}'s Asset is now Conditional (effects off)`); } } } } else { const t = p.faceup_dirty()[0]; if (t) { t.mods.push({ tag: 'clean', noeffect: true, turns: Infinity, src: card.name }); this.log(`    Compliance Dividend: a Dirty Asset now counts Clean (effects off)`); } } break; }   // faithful: sabotage an OPPONENT'S Asset (Conditional), not launder your own; printed "CHOOSE 1 opponent-held Asset" -> the CASTER picks
        case 'BUZZ_BOMB': p.hype += 3; if (p.hype >= MAX_HYPE) { const c = this.draw('SEC'); if (c) { await this.resolve_card(c, p, others); this.after_sec_draw(c); } } break;
        case 'MOTHBALL': { p.hype += 2; if (this.rules.faithfulCards) { const pool = []; for (const q of alive()) for (const t of q.lineup) if (t.up) pool.push(t); if (pool.length) { const pick = await this.decide(p, { kind: 'asset', candidates: pool, ctx: 'mothball' }); const a = pool.includes(pick) ? pick : pool[0]; a.mods.push({ tag: 'dirty', turns: Infinity, src: card.name }); this.log(`    Int'l Moth-Ball: an Asset now counts DIRTY (effects still on)`); } } break; }   // faithful: +2 Hype AND mark any face-up Asset Dirty
        case 'FAVOR_SQUEEZE': { const t = this.highest_trust(); if (t) { if (this.rules.faithfulCards) { const top = this.alive_players().filter(q => q.trust === t.trust); for (const q of top) q.juice -= 1; if (top.length > 1) for (const q of top) q.trust -= 1; } else t.juice -= 1; } break; }   // faithful: on a tie, tied leaders ALSO lose -1 Trust
        case 'HOT_MIC': for (const q of alive()) { if (!q.hand.length) this.add_risk(q, 1, 'Hot Mic'); else if ((this.revealFromHand(q, 'Hot Mic'), this.rules.faithfulCards && q.hand.every(c => c.ctype === 'Dirty'))) { const d = q.hand[0]; q.hand.splice(0, 1); this.discards[this._discard_key(d)].push(d); this.log(`    Hot Mic: ${q.name} can only reveal a Dirty Asset -> discarded`); } } break;   // faithful: a revealed Dirty Asset must be discarded (a rational reveal avoids it unless all-Dirty)
        case 'KAHLEEFORNYUH': for (const q of alive()) { const had = q.lineup.length; let wasDirty = false; if (had) { const t = await this.pickOrDefault(q, q.lineup.slice(), 'kah-lee-for-nyuh'); wasDirty = q.effDirty(t); D(q, t); } if (this.rules.faithfulCards && (!had || wasDirty)) { const sc = this.draw('SEC'); if (sc) { await this.resolve_card(sc, q, alive().filter(x => x !== q)); this.after_sec_draw(sc); } } } break;   // faithful: discard Dirty or no Asset -> draw+resolve an SEC card
        case 'LIMITED_HANGOUT': if (p.hype >= 4 && others.length) { p.hype -= 4; const tgt = await this.pick_target(p, others, undefined, card); if (tgt) {
          const cleans = tgt.faceup_clean();
          let takeTrust = !cleans.length;
          if (cleans.length && this.rules.faithfulCards && tgt.isHuman) {
            const pick = await this.decide(tgt, { kind: 'chooseOr', title: 'Limited Hangout', a: 'Discard a Clean Asset', b: 'Lose 2 Trust', bCls: 'no' });
            takeTrust = (pick === 'b');
          }
          if (takeTrust) await lt(tgt, 2, 'Limited Hangout', p);
          else { const a = await this.pickOrDefault(tgt, cleans, 'limited-hangout'); if (a) D(tgt, a); }
        } } break;
        // printed: "They must give you a Clean Asset from their hand to yours. OR They lose -2 Trust
        // and IMMEDIATELY must draw and resolve an SEC card." The TARGET picks which fate; it was an
        // automatic branch on whether they happened to hold a Clean card.
        case 'PARKING_LOT': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) {
          const ch = tgt.hand.filter(c => c.ctype === 'Clean');
          let handOver = ch.length > 0;
          if (handOver && this.rules.faithfulCards && tgt.isHuman) {
            const pick = await this.decide(tgt, { kind: 'chooseOr', title: 'The Parking Lot Encounter',
              a: 'Hand over a Clean Asset', b: 'Lose 2 Trust + draw an SEC card', bCls: 'no' });
            handOver = (pick !== 'b');
          }
          if (handOver) { const give = ch[0]; tgt.hand.splice(tgt.hand.indexOf(give), 1); p.hand.push(give); }
          else { await lt(tgt, 2, 'Parking Lot', p); const c = this.draw('SEC'); if (c) { await this.resolve_card(c, tgt, alive().filter(x => x !== tgt)); this.after_sec_draw(c); } }
        } } break;
        case 'PULL_TAPE': { const fd = others.filter(q => q.facedown_count() > 0); if (fd.length) { const tgt = await this.pick_target(p, fd, undefined, card); if (tgt) { const a = await this.pickOrDefault(tgt, tgt.lineup.filter(t => !t.up), 'pull-the-tape'); if (a) D(tgt, a); } } break; }   // no "of your choice" on this one — the TARGET picks which to lose (cf. Walking the Walk)
        case 'REG_CAPTURE': if (this.collapsed) { const c = this.draw('SEC'); if (c) { await this.resolve_card(c, p, others); this.after_sec_draw(c); } } else this.global_sec = Math.max(0, this.global_sec - 1); break;
        case 'THROW_UNDER_BUS': for (const q of others) { q.hype += 2; if (q.hype >= MAX_HYPE) this.gainTrust(q, 1); } break;
        case 'WHISPERS_ELEVATOR': for (const q of alive()) { if (!q.hand.length) this.add_risk(q, 1, 'Whispers'); else if ((this.revealFromHand(q, 'Whispers in the Elevator'), this.rules.faithfulCards && q.hand.every(c => c.ctype === 'Dirty'))) this.add_risk(q, 1, 'Whispers (forced to reveal a Dirty Asset)'); } this.raise_shadow_sec(1, 'Whispers in the Elevator (+1 Shadow)'); break;   // faithful: reveal a Dirty Asset -> +1 Risk too
        case 'BACKDATED_GOODWILL': p.hype += 1; for (const q of others) await lt(q, 1, 'Backdated Goodwill', p); break;
        case 'MEMORY_HOLE': if (p.hand.length) { if (this.rules.faithfulCards) for (const hc of p.hand) this.discards[this._discard_key(hc)].push(hc); p.hand = []; } else p.hype -= 2; break;   // faithful: dumped hand returns to the discard piles
        case 'EXEC_RETREAT': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) this.add_risk(tgt, tgt.faceup_dirty().length, 'Exec Retreat'); } break;
        case 'HYPE_LOOP': { const h0 = p.hype; p.hype += p.asset_count(); const crossed = this.rules.faithfulCards ? (h0 < 8 && p.hype >= 8) : (p.hype >= 8); if (crossed) p.juice += 2; this.raise_shadow_sec(1, 'Hype Loop (+1 Shadow)'); break; }   // faithful: "if THIS CARD results in 8+ Hype" — not if you were already there (with 0 Assets it does nothing at all)
        case 'INHOUSE_AUDIT': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) tgt.skip_next = true; } break;
        case 'LEADERSHIP_THEATRE': for (const q of others) await lt(q, 1, 'Leadership Theatre', p); p.juice += 1; p.hype += 1; break;
        case 'MANDATORY_CLAUSE': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) {
          const discardAsset = () => { const t = tgt.lineup[0]; if (tgt.effDirty(t)) this.gainTrust(p, 1); D(tgt, t); };
          const discardMkt = () => { const md = tgt.hand.filter(c => c.deck === 'Market' || c.deck === 'AdvMarket'); if (md.length) tgt.hand.splice(tgt.hand.indexOf(md[0]), 1); };
          const hasMkt = tgt.hand.some(c => c.deck === 'Market' || c.deck === 'AdvMarket');
          if (this.rules.faithfulCards && tgt.isHuman && hasMkt && tgt.lineup.length) {   // the TARGET chooses which to shed
            const pick = await this.decide(tgt, { kind: 'chooseOr', title: 'Mandatory Clause', a: 'Discard a Market card from hand', b: 'Discard an in-play Asset' });
            if (pick === 'b') discardAsset(); else discardMkt();
          } else if (hasMkt) discardMkt(); else if (tgt.lineup.length) discardAsset();
        } } break;
        case 'NARRATIVE_RESTATEMENT': for (const q of others) { const h0 = q.hype; q.hype -= 3; const brought = this.rules.faithfulCards ? (h0 > 0 && q.hype <= 0) : (q.hype <= 0); if (brought) p.juice += 3; } break;   // faithful: "if this RESULTS IN a player going to 0 or negative" — must cross. (Open: printed reads singular "a player"; we still pay PER opponent brought down — see the audit doc.)
        case 'REDACTED_EARNINGS': for (const q of alive()) { const dirties = this.rules.faithfulCards ? q.lineup.filter(t => q.effDirty(t)) : q.faceup_dirty(); if (dirties.length) await this.loseDirtyAsset(q, dirties[0]); else q.juice += 2; } this.raise_shadow_sec(1, 'Redacted Earnings Memo (+1 Shadow)'); break;   // faithful: a face-DOWN Dirty also counts (only Clean/0 Assets gets the +2 Juice)
        case 'LIQUIDITY_SINK': for (const q of this.highest_juice()) this.add_risk(q, 2, 'Liquidity Sink'); break;
        // ---- assume-stubs finished with targeting prompts ----
        case 'FOUND_FAMILY': if (p.asset_count() <= 2 && others.length) { const tgt = await this.pick_target(p, others); this.gainTrust(p, 1); this.gainTrust(tgt, 1); this.log(`    Found Family Fund: ${p.name} and ${tgt.name} both +1 Trust`); } break;
        case 'TARGET_REVEAL': if (others.length) { const tgt = await this.pick_target(p, others); this.log(`    ${card.name}: ${tgt.name} reveals to ${p.name}`);
          const fdown = tgt.lineup.filter(t => !t.up);
          this.learn(p, tgt.hand.concat(fdown.map(t => t.card)), tgt, card.name);   // PERSISTENT — you remember what you were shown
          // and show a HUMAN viewer the actual cards
          if (p.isHuman) this.emit('reveal', { by: p.name, target: tgt.name, card: card.name, hand: tgt.hand.map(c => c.name), facedown: fdown.map(t => t.card.name) }); } break;
        case 'CLOAK_V4': if (others.length) { const tgt = await this.pick_target(p, others); if (tgt) { this.log(`    ${card.name}: ${tgt.name} reveals to ${p.name}`);
          const fdown = tgt.lineup.filter(t => !t.up); this.learn(p, tgt.hand.concat(fdown.map(t => t.card)), tgt, card.name);
          if (p.isHuman) this.emit('reveal', { by: p.name, target: tgt.name, card: card.name, hand: tgt.hand.map(c => c.name), facedown: fdown.map(t => t.card.name) });
          const dirty = Math.min(2, fdown.filter(t => tgt.effDirty(t)).length);
          if (dirty) this.add_risk(tgt, dirty, card.name); else { this.gainTrust(p, 1); this.log(`    ${card.name}: nothing dirty to see — ${p.name} +1 Trust`); } } } break;
        case 'RANK_YANK_V4': if (others.length) { const tgt = await this.pick_target(p, others); if (tgt) {
          const fdy = tgt.lineup.filter(t => !t.up); this.learn(p, fdy.map(t => t.card), tgt, 'Rank and Yank');
          if (p.isHuman) this.emit('reveal', { by: p.name, target: tgt.name, card: 'Rank and Yank', hand: [], facedown: fdy.map(t => t.card.name) });
          if (fdy.length) { for (const t of fdy) if (tgt.effDirty(t)) t.up = true; this.log(`    Rank and Yank: ${tgt.name} reveals ${fdy.length} face-down Asset(s)`); }
          else { tgt.hype -= 2; this.log(`    Rank and Yank: ${tgt.name} has nothing to show — ranked last, -2 Hype`); }
          this._rankYankCount = (this._rankYankCount || 0) + 1; if (this._rankYankCount > 1) { tgt.hype += 2; this.log(`    Rank and Yank used again: ${tgt.name} +2 Hype`); } } } break;
        case 'RANK_YANK': if (others.length) { const tgt = await this.pick_target(p, others);
          if (this.rules.faithfulCards) { this.log(`    Rank and Yank: ${tgt.name} reveals ALL face-down Assets to ${p.name}`);
            const fdy = tgt.lineup.filter(t => !t.up);
            this.learn(p, fdy.map(t => t.card), tgt, 'Rank and Yank');
            if (p.isHuman) this.emit('reveal', { by: p.name, target: tgt.name, card: 'Rank and Yank', hand: [], facedown: fdy.map(t => t.card.name) });
            this._rankYankCount = (this._rankYankCount || 0) + 1; if (this._rankYankCount > 1) { tgt.hype += 2; this.log(`    Rank and Yank used again: ${tgt.name} +2 Hype`); } }
          else { if (tgt.lineup.length) D(tgt, tgt.lineup[0]); await lt(tgt, 1, 'Rank and Yank', p); } } break;   // faithful: it's a REVEAL (+2 Hype to target on re-use), not a discard
        case 'SHREDDED_AUDIT':
          if (this.rules.faithfulCards) { if (others.length) { const tgt = await this.pick_target(p, others); this.add_risk(tgt, tgt.faceup_clean().length, 'Shredded Audit'); } for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { p.lineup.splice(i, 1); this.discards[this._discard_key(card)].push(card); break; } }
          else { for (const q of alive()) { const fd = q.lineup.filter(t => !t.up); if (fd.length) D(q, fd[0]); } }
          break;   // faithful: 1 opponent gains +1 Risk per face-up CLEAN Asset, then discard this card
        case 'FRESH_OFFSHORE': {   // "reveal and DISCARD this card to STEAL a face-down Asset from any opponent"
          for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { p.lineup.splice(i, 1); if (this.rules.faithfulCards) this.discards[this._discard_key(card)].push(card); break; }   // the play-path put a copy in your lineup; discard it (faithful: to the pile, not void)
          const victims = others.filter(q => q.lineup.some(t => !t.up));
          if (victims.length) { const tgt = await this.pick_target(p, victims, undefined, card); if (tgt) { const fd = tgt.lineup.filter(t => !t.up);
            const a = (await this.pick_asset(p, fd, 'fresh-offshore')) || fd[0]; const i = tgt.lineup.indexOf(a);   // the THIEF chooses (blind unless they've seen it) — printed: "steal a face-down Asset"
            if (i >= 0) { tgt.lineup.splice(i, 1); p.lineup.push(a); p.ff_stole_asset += 1; this.log(`    Fresh Offshore Vehicle: ${p.name} steals a face-down Asset from ${tgt.name}`); } } }
          return;
        }
        case 'PALACE_SKY': {   // VIP staircase: enter for 0 Juice; if under threshold the Trust Check passes on 4+ (fail = +1 Risk)
          if (p.trust >= 4 || p.hype >= 8) { this._ascend(p); this.log(`    Palace in the Sky: ${p.name} strides into ${this._where(p)}`); this.emit('enter_lounge', { player: p.name }); }
          else if (this.rules.charAwareTrust) {   // Benchmark: the printed "passes on 4+, fail penalties still apply" as a real Trust Check
            if (await this.charTrustResolve(p, 4, 'Palace in the Sky failed check', true, 'Palace in the Sky')) { this._ascend(p); this.log(`    Palace in the Sky: ${p.name} passes the check -> Lounge`); this.emit('enter_lounge', { player: p.name }); }
            else this.log(`    Palace in the Sky: ${p.name} fails the check -> +1 Risk`); }
          else { const roll = R.randint(1, 6), pass = roll >= 4; this.emit('trustCheck', { player: p.name, roll, pass, need: 4, what: 'Palace in the Sky' }); const tcP = this._tcOpen(p);   // 1124 pc: log line (observer-only)
            if (pass) this._tcClose(tcP, p, 'Palace in the Sky', roll, 4, true);
            if (pass) { this._ascend(p); this.log(`    Palace in the Sky: ${p.name} passes the 4+ check (${roll}) -> Lounge`); this.emit('enter_lounge', { player: p.name }); }
            else { this.add_risk(p, 1, 'Palace in the Sky failed check'); this.log(`    Palace in the Sky: ${p.name} fails the 4+ check (${roll}) -> +1 Risk`); this._tcClose(tcP, p, 'Palace in the Sky', roll, 4, false); } }
          break;
        }
        case 'QUICK_RINSE': { const t = await this.pickOrDefault(p, p.faceup_dirty(), 'quick-rinse'); if (t) { t.mods.push({ tag: 'clean', turns: Infinity, src: card.name }); this.log(`    Quick Rinse: a Dirty Asset now counts CLEAN`); } if (this.rules.faithfulCards) { for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { p.lineup.splice(i, 1); this.discards[this._discard_key(card)].push(card); break; } } break; }   // faithful: Quick Rinse is a retag overlay, not a duplicate Asset
        case 'LEGAL_OPINION': {   // "Discard this card to make 1 opponent discard 1 face-down in-play Asset of YOUR choice"
          for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { p.lineup.splice(i, 1); if (this.rules.faithfulCards) this.discards[this._discard_key(card)].push(card); break; }   // discard this card (faithful: to the pile, not void)
          const victims = others.filter(q => q.lineup.some(t => !t.up));
          if (victims.length) { const tgt = await this.pick_target(p, victims, undefined, card); if (tgt) { const fd = tgt.lineup.filter(t => !t.up);
            // "of YOUR choice" — the CASTER picks, blind unless they've seen it (was: the victim chose)
            const a = (await this.pick_asset(p, fd, 'legal-opinion')) || fd[0];
            if (a) { this._discard_asset(tgt, a); this.log(`    Legal Opinion Shopping: ${tgt.name} discards a face-down Asset`); } } }
          break;
        }
        case 'MYASS_HOLDINGS': if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { p.juice -= 2; tgt.juice += 2; const shift = this.rules.faithfulCards ? Math.min(2, Math.max(0, p.risk)) : 2; this.add_risk(p, -shift); this.add_risk(tgt, shift, 'M. Yass Holdings'); } } break;   // faithful: TRANSFER Risk (shift what you have) — don't mint it out of nothing
        case 'BLACK_HOLE': {
          // Target a SPACE and swallow EVERY opponent on it. Every space holds at most one pawn EXCEPT
          // the two stacking spaces (EXEC LOUNGE / START CIRCLE), so the kill move is nuking the whole
          // Lounge (everyone who made it in) or the Start-Circle huddle waiting to enter the tower; on
          // any other space it's a normal single hit. Each victim discards an in-play Asset (0 -> ZERO
          // Juice). Caster excluded — you nail your rivals, not yourself.
          const foes = this.alive_players().filter(q => q !== p);
          if (!foes.length) break;
          const bySpace = {}; for (const q of foes) { const k = String(q.pos); (bySpace[k] = bySpace[k] || []).push(q); }
          const spaces = Object.keys(bySpace);
          // caster picks the space; bots take the one whose occupants carry the most total threat
          // (so they naturally favour a stacked Lounge / Start huddle when one exists).
          let key = p.isHuman ? await this.decide(p, { kind: 'space', candidates: spaces.map(k => ({ space: k, players: bySpace[k] })) }) : null;
          if (key == null || !bySpace[key]) key = spaces.reduce((b, k) => { const s = bySpace[k].reduce((a, q) => a + threat(this, q), 0); return s > b.s ? { k, s } : b; }, { k: spaces[0], s: -1 }).k;
          const hit = bySpace[key] || [];
          this.log(`    90M Black Hole -> space ${key}: ${hit.map(q => q.name).join(', ')}`);
          for (const q of hit) {
            if (q.lineup.length) { const a = await this.pick_asset(q, q.lineup, 'black-hole'); if (a) this._discard_asset(q, a); }
            else { q.juice = this.rules.blackHoleFloor ? 0 : (q.juice >= 0 ? 0 : q.juice * 2); }
          }
          break;
        }
        case 'MARK_TO_MARKET': if (p.hype >= 3 && others.length) { p.hype -= 3; const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { const roll = R.randint(1, 6); const j0 = tgt.juice; const take = Math.min(roll, Math.max(0, tgt.juice)); tgt.juice -= take; p.juice += take; const broughtToZero = this.rules.faithfulCards ? (j0 > 0 && tgt.juice <= 0) : (tgt.juice <= 0); if (broughtToZero) { if (tgt.lineup.length) this._discard_asset(tgt, tgt.lineup[0]); else if (tgt.hand.length) tgt.hand.splice(R.randrange(tgt.hand.length), 1); } } if (this.collapsed) this.add_risk(p, 2, 'Mark to Market post-collapse'); } break;
        case 'MARK_TO_MOOD': { const lvl = await this.decide(p, { kind: 'choice', options: [0, 3, 5, 7] }); p.trust = (lvl === null ? 5 : lvl); if (this.collapsed) this.add_risk(p, 2, 'Mark to Mood post-collapse'); break; }
        // ---- constants: passive; handled where they apply ----
        case 'CONSTANT_3ASSET_HYPE1': case 'CONSTANT_OPP_DISCARD_CLEAN_JUICE1': case 'CONSTANT_TARGETED_JUICE1':
        case 'CONSTANT_EXACTLY1OTHER_JUICE1': case 'CONSTANT_OPP_GAIN_TRUST_JUICE1': case 'CONSTANT_PLAY_ASSET_JUICE1':
        case 'CONSTANT_FAIL_TRUSTCHECK_RISK2': case 'CONSTANT_RISK_GIVES_HYPE': break;
        case 'DISCARD_CLEAN_OR_RISK2':
          if (this.rules.faithfulCards && p.isHuman && p.faceup_clean().length) { const pick = await this.decide(p, { kind: 'chooseOr', title: 'Adjusted Expectations', a: 'Discard a Clean Asset', b: 'Take +2 Risk', bCls: 'no' }); if (pick === 'b') this.add_risk(p, 2, 'Adjusted Expectations'); else D(p, p.faceup_clean()[0]); }
          else if (p.faceup_clean().length) D(p, p.faceup_clean()[0]); else this.add_risk(p, 2, 'Adjusted Expectations');
          break;
        default: break;
      }
    }

    // ============== MANUAL (interactive / targeting / asset-modifier) ==============
    async _resolveManual(card, p, others) {
      const fx = card.fx, R = this.rng;
      const lt = (q, amt, why, by) => this.lose_trust(q, amt, why, by);
      // Every MANUAL_* targeting card routes through here, and none of them opened the 'targeted'
      // reaction window — so On a Technicality / Friendly Audit were never offered against Unmarked
      // Briefcase, It Wasn't Signed, Shadow Merger, Raptor Implosion, M. Yass International, the MOU,
      // Executive Shuffling and the rest. Both cards read unrestricted ("when targeted by a card
      // effect" / "penalized from a player-targeted card-effect"). Every caller already guards on a
      // null target, which is how a warded effect reports itself.
      const target = async (pool) => (pool || others).length ? await this.pick_target(p, pool || others, undefined, card) : null;
      switch (fx) {
        // --- reaction-window cards: passive in lineup/hand until their trigger fires ---
        case 'MANUAL_INTERCEPT': case 'MANUAL_COUNTERPARTY': case 'MANUAL_TRUSTFALL':
        case 'MANUAL_RESTRUCTURE': case 'MANUAL_REROLL': case 'MANUAL_PHANTOM':
        case 'MANUAL_TECHNICALITY': case 'MANUAL_REVERSE': case 'MANUAL_CONTROLLED_BURN':
          // These were played to the lineup/hand by take_turn; they sit and wait for a trigger.
          return;
        case 'MANUAL_GRACE_PERIOD': p.skip_next = true; p.grace_immunity = true; this.log(`    ${p.name} takes a Regulatory Grace Period (skip + immunity)`); return;

        // --- targeting / interactive ---
        case 'MANUAL_MOU': { const tgt = await target(); if (tgt) { const c = tgt.faceup_clean()[0]; if (c) { c.mods.push({ tag: 'conditional', keepEffects: this.rules.faithfulCards, turns: Infinity, src: card.name }); this.log(`    MOU: ${tgt.name}'s Clean Asset is now Conditional${this.rules.faithfulCards ? ' (Lineup Effects still usable)' : ''}`); } } return; }
        case 'MANUAL_BRIEFCASE': {
          if (this.rules.faithfulCards) {   // self-sacrifice extortion: discard YOUR OWN Asset, an opponent pays you 3 Juice
            // printed: "Discard an Asset from Lineup OR HAND". Only the Lineup was ever inspected, so a
            // player holding Assets in hand but with an empty Lineup was wrongly routed into the
            // penalty branch and gave away 3 Juice they should have been extorting.
            const handAssets = p.hand.filter(c => ['Clean', 'Dirty', 'Conditional'].includes(c.ctype));
            if (p.lineup.length || handAssets.length) {
              let discarded = false;
              if (p.lineup.length) { const a = await this.pick_asset(p, p.lineup.slice(), 'briefcase-self'); if (a) { this._discard_asset(p, a); discarded = true; } }
              if (!discarded && handAssets.length) {   // nothing in play (or it was undiscardable) — pay out of hand
                const c = handAssets[0]; p.hand.splice(p.hand.indexOf(c), 1); this.discards[this._discard_key(c)].push(c);
                this.log(`    Unmarked Briefcase: ${p.name} discards ${c.name} from hand`);
              }
              if (others.length) { const tgt = await this.pick_target(p, others, undefined, card); if (tgt) { const give = Math.min(3, Math.max(0, tgt.juice)); tgt.juice -= give; p.juice += give; } } }
            else if (others.length) { const tgt = await this.pick_target(p, others); const give = Math.min(3, Math.max(0, p.juice)); p.juice -= give; tgt.juice += give; }   // truly 0 Assets anywhere -> INSTEAD give an opponent 3 Juice
            if (p.juice <= 0) p.hype -= 1;   // Juice <= 0 following -> -1 Hype
          } else { const tgt = await target(); if (tgt) { const pool = tgt.lineup.slice(); if (pool.length) { const a = await this.pick_asset(p, pool, 'briefcase'); if (a) this._discard_asset(tgt, a); } const give = Math.min(3, tgt.juice); tgt.juice -= give; p.juice += give; } }
          return;
        }
        case 'MANUAL_SHADOW_MERGER': { const dirty = p.faceup_dirty(); if (dirty.length >= 2) { const tgt = await target(); if (tgt && tgt.faceup_clean().length) { const a = await this.pickOrDefault(p, tgt.faceup_clean(), 'shadow-merger'); const i = tgt.lineup.indexOf(a); tgt.lineup.splice(i, 1); if (this.rules.faithfulCards) { for (const d of dirty.slice(0, 2)) this._discard_asset(p, d); for (let k = p.lineup.length - 1; k >= 0; k--) if (p.lineup[k].card === card) { p.lineup.splice(k, 1); this.discards[this._discard_key(card)].push(card); break; } p.hand.push(a.card); } else { p.lineup.push(this.mkEntry(a.card, true, false)); } p.ff_stole_asset += 1; } } return; }   // faithful: pay the 2 Dirty + this card, steal the Clean TO HAND
        case 'MANUAL_BENCHMARK': { const tgt = await target(); if (!tgt) return; const third = this.others_of(p).filter(x => x !== tgt); let saved = false; for (const x of third) { if (x.hype > 0 && await this.decide(x, { kind: 'giveHype', target: tgt })) { x.hype -= 1; tgt.hype += 1; saved = true; break; } } if (saved) { if (this.rules.faithfulCards) { const e = p.lineup.find(t => t.card === card); if (e) { e.up = true; e.dirty = true; } else p.lineup.push(this.mkEntry(card, true, true)); } else p.lineup.push(this.mkEntry(card, true, true)); this.log(`    The Benchmark inverts to The Baseline (Dirty, no effect)`); } else { await lt(tgt, 1, 'The Benchmark', p); } return; }   // faithful: invert THIS card in place, not a second copy
        // Benchmark edition: The Benchmark becomes a pure rubber band — the hype LEADER is cut down (L3)
        case 'MANUAL_BENCHMARK_RB': { const field = alive(); let lead = field[0]; for (const q of field) if (q.hype > lead.hype) lead = q; const before = lead.hype; lead.hype = Math.max(0, lead.hype - 3); this.log(`    THE BENCHMARK: ${lead.name} set the bar at Hype ${before} and is cut to ${lead.hype} (−${before - lead.hype})`); return; }
        case 'MANUAL_LAST_ENCHILADA': { const tgt = await target(); if (tgt) { const clean = tgt.hand.find(c => c.ctype === 'Clean'); if (clean) { tgt.hand.splice(tgt.hand.indexOf(clean), 1); this.discards['Asset'].push(clean); } else tgt.hype = 0; } p._enchilada_clause = true; return; }
        case 'MANUAL_MARTYRDOM': { const d = p.faceup_dirty()[0]; if (d) this._discard_asset(p, d); if (this.rules.faithfulCards) p.hype += 2; for (const q of others) { await lt(q, 1, 'Mark to Martyrdom', p); if (q.trust <= 0) this.burnout(q); } p._martyr_clause = true; return; }   // faithful: +2 Hype self-gain
        case 'MANUAL_WASNT_SIGNED': { const mine = p.lineup.slice(); if (!mine.length) return; const tgt = await target(); if (!tgt || !tgt.lineup.length) return; const give = await this.pick_asset(p, mine, 'wasnt-signed-cost'); if (give) this._discard_asset(p, give); if (tgt.bribes > 0) { this.spendBribe(tgt); this.log(`    It Wasn't Signed blocked by ${tgt.name}'s Bribe`); } else { const a = await this.pick_asset(p, tgt.lineup, 'wasnt-signed-pick'); if (a) this._discard_asset(tgt, a); } return; }
        case 'MANUAL_RAPTOR_IMPLODE': { const tgt = await target(); if (tgt) { p.juice += tgt.faceup_clean().length + tgt.faceup_dirty().length; if (!this.rules.faithfulCards) this.add_risk(p, 1, 'Raptor Implosion'); } return; }   // faithful: initial play costs 0 Risk (+1 only per RE-use, after initial)
        case 'MANUAL_MYASS_INTL': { const tgt = await target(); if (tgt) { const amt = tgt.juice; tgt.juice = 0;
          let moved = null; for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { moved = p.lineup.splice(i, 1)[0]; break; }   // PASS the asset (don't keep a copy)
          if (moved) moved.up = true; tgt.lineup.push(moved || this.mkEntry(card, true, true)); this.log(`    M. Yass International: passed to ${tgt.name}, who loses ${amt} Juice`); } return; }
        case 'MANUAL_FEED_RAPTORS': { if (this.rules.faithfulCards) return;   // faithful: NOT on play — it's a MAY, recurring at the START of your turn while in your Lineup (see startAbilities)
          const tgt = await target(); if (tgt) { const j = Math.min(4, p.juice); p.juice -= j; tgt.juice += j; const r = Math.min(3, p.risk); this.add_risk(p, -r); this.add_risk(tgt, r, 'Feeding the Raptors');
          let moved = null; for (let i = p.lineup.length - 1; i >= 0; i--) if (p.lineup[i].card === card) { moved = p.lineup.splice(i, 1)[0]; break; }   // TRANSFER the asset itself (not a duplicate)
          tgt.lineup.push(moved || this.mkEntry(card, false, true)); } return; }
        case 'MANUAL_EXEC_SHUFFLE': { const tgt = await target(); if (tgt) { if (this.rules.faithfulCards) { const an = p.abilityName, bn = tgt.abilityName; p.abilityName = bn; tgt.abilityName = an; this._pendingUnswap = { a: p, b: tgt, aName: an, bName: bn, atTurn: this.turn + this.alive_players().length }; this.log(`    Executive Shuffling: ${p.name} <-> ${tgt.name} SWAP abilities (reverts after this round)`); } else { p.swap_with = tgt; this.log(`    Executive Shuffling: ${p.name} <-> ${tgt.name} ability swap pending`); } } return; }
        case 'MANUAL_MARK_MAGIC': { if (p.lineup.length >= 3) { for (let k = 0; k < 3; k++) { const a = await this.pickOrDefault(p, p.lineup.slice(), 'mark-to-magic'); if (a) this._discard_asset(p, a); } await lt(p, 1, 'Mark to Magic'); const e = this.mkEntry(card, true, false); if (this.rules.faithfulCards) e.mods.push({ tag: 'clean', noeffect: true, turns: Infinity, src: card.name });   // printed: "as a face-up CLEAN Asset with NO LINEUP EFFECT"
          p.lineup.push(e); if (this.rules.faithfulCards && this.collapsed) this.add_risk(p, 2, 'Mark to Magic post-collapse'); } return; }

        // --- asset-modifier (place-on-top retag with timers) ---
        case 'MANUAL_SHELL_GAME': { const t = await this.pickOrDefault(p, p.lineup.filter(x => x.up && this.effDirtyOrCond(p, x)), 'offshore-shell-game'); if (t) { t.up = false; t.mods.push({ tag: 'clean', turns: Infinity, src: card.name, riskPerTurn: true }); this.log(`    Offshore Shell Game: an Asset flips face-down, counts Clean (+1 Risk/turn)`); } return; }
        case 'MANUAL_PLAUSIBLE': { const tgt = await target(); if (tgt) { const c = tgt.faceup_clean()[0]; if (c) { const only = this.rules.faithfulCards ? (tgt.lineup.filter(t => t.up).length === 1) : (tgt.faceup_clean().length === 1); c.mods.push({ tag: 'dirty', turns: only ? 3 : 2, src: card.name }); this.log(`    Plausible Deniability: ${tgt.name}'s Clean Asset is Dirty for ${only ? 3 : 2} turns`); } } return; }   // faithful: "only face-up Asset" = 1 total face-up (not 1 Clean)
        case 'MANUAL_MARK_MISSION': { const t = await this.pickOrDefault(p, p.faceup_dirty(), 'mark-to-mission'); if (t) { t.mods.push({ tag: 'clean', turns: 2, src: card.name }); this.log(`    Mark to Mission: a Dirty Asset counts Clean for 2 turns`); } if (this.rules.faithfulCards && this.collapsed) this.add_risk(p, 2, 'Mark to Mission post-collapse'); return; }
        case 'MANUAL_TEMP_OPTICS': { const t = await this.pickOrDefault(p, p.faceup_dirty(), 'temporary-optics'); if (t) { t.mods.push({ tag: 'clean', turns: this.rules.faithfulCards ? 2 : 1, src: card.name }); this.log(`    Temporary Optics: a Dirty Asset counts Clean until end of next turn`); } return; }   // faithful: "until end of your NEXT turn" = 2 owner-turn ticks
        case 'MANUAL_HYPO_FUTURE': {
          const doHypo = () => { p.hype -= 4; const e = this.mkEntry(card, true, false); e.mods.push({ tag: 'clean', noeffect: true, turns: 3, src: card.name }); p.lineup.push(e); };
          if (this.rules.faithfulCards) {   // you CHOOSE to spend; refusing (or being unable) costs -2 Trust
            const canAfford = p.hype >= 4 && p.trust >= 2;
            const doIt = canAfford && await this.decide(p, { kind: 'ability', ability: 'HypoFuture', cost: 'spend 4 Hype + 2 Trust -> Clean/no-effect 3 turns' });
            if (doIt) { doHypo(); await lt(p, 2, 'Hypothetical Future Value'); }
            else await lt(p, 2, 'Hypothetical Future Value (refused)');
          } else if (p.hype >= 4 && p.trust >= 2) { doHypo(); await lt(p, 2, 'Hypothetical Future Value'); }
          return;
        }
        case 'MANUAL_UNDERVALUATION': { const pool = []; for (const q of this.alive_players()) for (const t of q.lineup) pool.push({ q, t }); if (pool.length) { const pick = await this.decide(p, { kind: 'asset', candidates: pool.map(x => x.t), ctx: 'undervaluation' }); const hit = pool.find(x => x.t === pick) || pool[0]; hit.t.mods.push({ tag: 'conditional', turns: Infinity, src: card.name }); this.log(`    Strategic Undervaluation: an Asset is now Conditional/no-effect for the game`); } return; }

        // --- scoring-time ---
        case 'MANUAL_ACCT_WHISPER': p.acct_whisper = true; return;
        default: return;
      }
    }
    effDirtyOrCond(p, t) { return p.effDirty(t) || (t.card.ctype === 'Conditional'); }

    // bennyCastle is a '+'-joined set: ease (tower checks pass on 3+) · auto (NO tower Trust Check: his name is the check) ·
    // order (hand his SEC file to an opponent) · defend (call Security on a new Lounge arrival) · both = order+defend
    // the ability lines a character sheet shows for THIS game (the printed card, with Benchmark rule changes folded in)
    // 1127: this is ALSO the print errata's source for the character cards (src/errata.js kitCard -> tools/build_errata.py).
    abilitiesText(p, base) {
      if (this.edition === 'benchmark') base = this._benchKitText(p, base);
      if (this.rules.gauntlet) base = this._gauntletAbilityText(p, base);
      if (p.abilityName !== 'Benny Boye' || !this.rules.bennyCastle) return base;
      const ease = this._castle('ease2') ? 2 : this._castle('ease') ? 3 : 0, sic = this._castle('sic');
      const cost = this.rules.bennySicCost != null ? this.rules.bennySicCost : 2, rk = this.rules.bennySicRisk != null ? this.rules.bennySicRisk : 1;
      const extra = [ease ? `Your Trust Checks in THE TOWER pass on a roll of ${ease} or more.` : '', sic ? `Before the collapse, at the start of your turn in THE TOWER or THE LOUNGE, you may pay ${cost} Juice${rk ? ` and gain ${rk} Risk` : ''} to make a player on THE LOOP draw an SEC card.` : ''].filter(Boolean).join(' ');
      return base.map(a => /^Castle Doctrine/.test(a) ? `${a.replace(/\.?$/, '.')} ${extra}` : a);   // 1127 card-text pass: whole sentences
    }
    // 1113: the character lines the gauntlet changes (the rest of each card stands as printed / v4)
    _gauntletAbilityText(p, base) {
      const r = this.rules, n = p.abilityName;
      return base.map(a => {
        // 1127 card-text pass (docs/CARD-TEXT-1127.md): whole sentences, WHO/WHEN first; same rules, same knobs
        if (n === 'Claudia Numbers' && r.gClaudiaTrace && /^Audit Trace/.test(a)) return 'Audit Trace: When anyone POINTS THE FINGER at you, they gain 1 Risk.';
        if (n === 'Wu Drainer' && r.gWuFadeLoop && /^Strategic Fade/.test(a))   // take_turn end (Wu): no fade in the Lounge
          return /^Strategic Fade: At the end/.test(a) ? `${a} It does not work in THE LOUNGE.` : 'Strategic Fade: At the end of your turn, if you did not move, remove 1 Risk. It does not work in THE LOUNGE.';
        if (n === 'Benny Boye' && r.gBennyHeld && /^Castle Doctrine/.test(a)) return 'Castle Doctrine: If you end your turn in THE LOUNGE after holding 3 HEARINGS in a row, the collapse begins.';
        if (n === 'Danny Dough' && r.gDannyGift && /^Doughmination/.test(a))   // 1127: also at 4 Juice, so every table size reads the same sentence
          return /^Doughmination: At the start/.test(a) ? a.replace(/\b4 Juice/, `${r.gDannyGift} Juice`) : `Doughmination: At the start of your turn, you may give ${r.gDannyGift} Juice to an opponent to double your Hype.`;
        if (n === 'Mark Markit' && r.gMarkRally && /^Hype-Man/.test(a)) return `Hype-Man: When you play a Market card or pass a HEARING roll, gain ${r.gMarkRally} Hype.${r.gMarkRallyTax ? ` Then, if you have ${this._cv('charMark', 7)} or more Hype, gain 1 Risk.` : ''}`;
        if (n === 'Vonda Vouch' && r.gVondaAlibi && r.gVondaAlibi !== 2 && /^Notary Public/.test(a) && !/ALIBI/.test(a)) return a.replace(/spend 2 Trust/, `spend 2 Trust (or ${r.gVondaAlibi} Trust to notarize an ALIBI: −1 Risk)`);
        return a; });
    }
    // 1127: the Benchmark character KIT (benchmarkChars v4 + the 1112 knobs) — rules this engine already runs that the sheet never
    // said. TEXT ONLY: nothing reads this but the character sheet and the print errata. Each line reads the SAME knob, with the
    // SAME default, as the code that runs it (cited); a knob at its printed value leaves the printed line alone.
    _benchKitText(p, base) {
      const r = this.rules, n = p.abilityName, np = this.players.length;
      const wuFade = this._cv('charWuFade', np >= 5 ? 2 : 0);                      // take_turn end (Wu): charWuFade 2 = every turn, 1 = also a turn ended in the tower
      const vonda = this._cv('charVonda', 3);                                        // victoryCleanCount (Stamp) · startAbilities (alibi) · _leakyBucket · ffExtras
      const va = r.gVondaAlibi || 2;                                                 // startAbilities: the alibi's Trust cost
      const dx = r.doughExposure || this._cv('charDanny', np <= 3 ? 2 : 1);          // startAbilities: Doughmination exposure Risk
      const uc = this._cv('charClaudia', 3) || 5;                                    // take_turn: Unimpeachable's Juice
      const br = this._cv('charBenny', 1);                                           // take_turn: Golden Walk Risk (LEVELS only)
      return base.map(a => {
        if (n === 'Wu Drainer' && /^Strategic Fade/.test(a)) {
          if (wuFade >= 2) return 'Strategic Fade: At the end of each of your turns, moved or not, remove 1 Risk.';
          if (wuFade) return 'Strategic Fade: At the end of your turn, if you did not move or you are in THE TOWER, remove 1 Risk.';
        }
        if (n === 'Vonda Vouch' && vonda >= 2 && /^The Stamp/.test(a))
          return 'The Stamp: Every 2 Dirty Assets in your Lineup, face-up or face-down, count as 1 Clean Asset.' + (vonda >= 3 ? ' At Final Favor, every 2 Dirty Assets in your Lineup also score 1 Final Favor.' : '');
        if (n === 'Vonda Vouch' && vonda && /^Notary Public/.test(a))
          return `Notary Public: At the start of your turn, you may do one: spend 2 Trust to discard 1 of your own Assets in play, or spend ${va} Trust to remove 1 Risk (an ALIBI).`;
        if (n === 'Vonda Vouch' && vonda >= 2 && /^Leaky Bucket/.test(a))
          return 'Leaky Bucket: When you would leave THE TOWER or THE LOUNGE, pay 2 Juice and stay. If you can\'t, discard an Asset and stay. When THE TOWER comes down, pay the same way to move up into THE LOUNGE. It does not stop a BURNOUT.';
        if (n === 'Danny Dough' && dx && /^Doughmination/.test(a)) return `Doughmination: At the start of your turn, you may give 4 Juice to an opponent to double your Hype. If you do, gain ${dx} Risk.`;   // "4 Juice": _gauntletAbilityText swaps in gDannyGift
        if (n === 'Claudia Numbers' && uc !== 5 && /^Unimpeachable/.test(a)) return `Unimpeachable: Before you roll to move, you may give ${uc} Juice to an opponent. If you do, gain 1 Trust.`;
        if (n === 'Benny Boye' && r.levels && /^The Golden Walk/.test(a))
          return `The Golden Walk: At the start of your turn, if you are on a Golden Staircase, you may climb free onto REGULATION, the bottom tier of THE TOWER. It costs no Juice and no Trust Check.${br ? ` Gain ${br} Risk.` : ''}`;
        return a; });
    }
    _castle(t) { const m = this.rules.bennyCastle; if (!m) return false; const set = String(m).split('+'); return set.includes(t) || (m === 'both' && (t === 'order' || t === 'defend')); }
    // 1112 SEC METER — BURY THE FILE (secBury): an SEC card that lands on you (loop square or tower SEC ROLL) may be BURIED
    // instead — it never resolves on you, the Global SEC meter takes it (+1). secBury 2: burying also costs you +1 Risk.
    async _buryOffer(p, c) {
      if (!this.rules.secBury || this.collapsed || this.global_sec >= 8 || this._v4Keep(c)) return false;
      if (!(await this.decide(p, { kind: 'bury', card: c, options: ['BURY'] }))) return false;
      this.discards[this._discard_key(c)].push(c);
      this.log(`    ${p.name} BURIES ${c.name} — the SEC meter takes it`); this.emit('bury', { player: p.name, card: c.name });
      if (this.rules.secBury >= 2) this.add_risk(p, 1, 'buried an SEC file');
      this.raise_global_sec(1, `${p.name} buried ${c.name}`, p);
      return true;
    }
    // 1112 CASTLE DOCTRINE (bennyCastle 'order'): at the start of his turn in the tower or the Lounge, Benny may ORDER an
    // opponent to carry his Risk — up to 2 Risk moves to them, and he pays them bennyOrderCost (default 1) Juice per Risk moved.
    async _bennyOrders(p) {
      if (this._castle('sic')) return this._bennySics(p);
      if (!this._castle('order') || p.abilityName !== 'Benny Boye' || this.collapsed || p.risk <= 0) return;
      if (!(p.in_lounge || this.floorOf(p) !== null)) return;
      const cost = this.rules.bennyOrderCost || 1, n = Math.min(this.rules.bennyOrderMax || 2, p.risk, Math.floor(p.juice / cost)); if (n <= 0) return;
      const opps = this.others_of(p); if (!opps.length) return;
      if (!(await this.decide(p, { kind: 'ability', ability: 'CastleOrder', cost: `order an opponent to carry ${n} of your Risk (pay them ${n * cost} Juice)` }))) return;
      const tgt = await this.pick_target(p, opps, undefined, null); if (!tgt) return;
      p.juice -= n * cost; tgt.juice += n * cost; this.add_risk(p, -n); this.add_risk(tgt, n, 'Castle Doctrine (carrying Benny\'s Risk)');
      this.log(`    Benny CASTLE DOCTRINE: orders ${tgt.name} to carry ${n} Risk (pays ${n * cost} Juice)`); this.emit('castleOrder', { player: p.name, target: tgt.name, n });
    }
    // 1112 CASTLE DOCTRINE (bennyCastle 'sic'): from the tower or the Lounge, at the start of his turn Benny may ORDER an
    // opponent on the loop to answer to the SEC — he pays bennySicCost Juice (default 2) and takes bennySicRisk (default 1);
    // they draw an SEC card and resolve it (or bury it, if burying is in play).
    async _bennySics(p) {
      if (p.abilityName !== 'Benny Boye' || this.collapsed || !(p.in_lounge || this.floorOf(p) !== null)) return;
      const cost = this.rules.bennySicCost != null ? this.rules.bennySicCost : 2, rk = this.rules.bennySicRisk != null ? this.rules.bennySicRisk : 1;
      if (p.juice < cost) return;
      const pool = this.others_of(p).filter(q => this._onLoop(q)); if (!pool.length) return;
      if (!(await this.decide(p, { kind: 'ability', ability: 'CastleOrder', cost: `pay ${cost} Juice${rk ? ` + take ${rk} Risk` : ''}: order an opponent on the loop to draw an SEC card` }))) return;
      const tgt = await this.pick_target(p, pool, undefined, null); if (!tgt) return;
      p.juice -= cost; if (rk) this.add_risk(p, rk, 'Castle Doctrine (the order is on record)');
      const c = this.draw('SEC'); if (!c) return;
      this.log(`    Benny CASTLE DOCTRINE: orders ${tgt.name} to answer to the SEC (${c.name})`); this.emit('castleOrder', { player: p.name, target: tgt.name, card: c.name });
      this.emit('draw', { player: tgt.name, deck: 'SEC', card: c.name, via: 'Castle Doctrine' });
      if (await this._buryOffer(tgt, c)) return;
      if (this._v4Keep(c)) { tgt.hand.push(c); return; }
      if (tgt.sec_immunity > 0) { tgt.sec_immunity -= 1; this.discards[this._discard_key(c)].push(c); return; }
      await this.resolve_card(c, tgt, this.others_of(tgt)); this.after_sec_draw(c); this._discardLoose(c);
    }
    // 1112 CASTLE DOCTRINE (bennyCastle 'defend' | 'both'): someone else reaches the Lounge while Benny is in the tower or the
    // Lounge — Benny may call Security (+1 Risk to Benny): they pass a Trust Check or fall back to CORRUPTION.
    async _bennyDefends(q, top) {
      if (!this._castle('defend') || this.collapsed || q.abilityName === 'Benny Boye') return;
      const b = this.alive_players().find(x => x.abilityName === 'Benny Boye' && (x.in_lounge || this.floorOf(x) !== null)); if (!b) return;
      if (!(await this.decide(b, { kind: 'ability', ability: 'CastleDefend', cost: `call Security on ${q.name} (+1 Risk to you)`, target: q }))) return;
      this.add_risk(b, 1, 'Castle Doctrine (called Security)');
      const held = await this.charTrustResolve(q, 5, null, false, 'hold the Lounge · Castle Doctrine', 'fall');
      this.emit('tipoff', { player: b.name, target: q.name, card: 'Castle Doctrine' });
      if (held) { this.log(`    Benny calls Security on ${q.name} — they hold the Lounge`); return; }
      q.in_lounge = false; q.pos = 'F' + top; q.lounge_streak = 0; this.log(`    Benny calls Security on ${q.name} — escorted back down to ${FLOORS.bands[top]}`); this.emit('fall', { player: q.name, why: 'Castle Doctrine', to: q.pos });
    }
    // ── 1113 THE LOUNGE GAUNTLET (knob gauntlet; BENCHMARK_LOUNGE) ─────────────────────────────────────────────
    // HEAT = how hard the SEC is looking. Before the collapse it climbs with the Global SEC meter; in the collapse it is fixed high.
    heat() { const r = this.rules; return this.collapsed ? r.gHeatCollapse : r.gHeatBase + Math.floor(this.global_sec / (r.gHeatStep || 2)); }
    // a seat's standing edge at a hearing: the stats themselves (Trust helps, Risk hurts) — no boosts; capped at ±gEdgeCap
    edge(p) { const c = this.rules.gEdgeCap || 99; return Math.max(-c, Math.min(c, p.trust - p.risk)); }
    // "2 Clean Assets": Classic/1112 = exactly 2; the gauntlet = at least 2 (Joe 11/13: "at least 2 clean assets")
    cleanOk(p) { const n = this.victoryCleanCount(p); return this.rules.gauntlet ? n >= 2 : n === 2; }
    // THE HEARING — one Lounge turn under scrutiny. Returns true if the executive held.
    async hearing(p) {
      const r = this.rules, heat = this.heat(), col = this.collapsed;
      const tc = !!r.gHearingTC, ring = tc && p._ringTurns > 0, safe = tc && p._forcePassOn >= 6;   // a card has fixed the die you need
      const fixed = safe ? 6 : ring ? 2 : null;
      let boost = 0, juiceIn = 0, hypeIn = 0, jB = 0, hB = 0;
      const jMax = r.gLawyerMax != null ? r.gLawyerMax : r.gBoostMax, hMax = r.gSpinMax != null ? r.gSpinMax : r.gBoostMax;   // per-pocket caps (default: one shared cap)
      for (let k = 0; k < 12; k++) {
        const opts = [];
        if (fixed === null && boost < r.gBoostMax && jB < jMax && p.juice >= r.gLawyer) opts.push('juice');   // lawyers can't beat The Safe (or help a Class Ring)
        const spinCost = r.gSpin + (r.gSpinStep || 0) * hB;   // gSpinStep (1113 pass 2): each extra spin in the same hearing costs more
        if (fixed === null && boost < r.gBoostMax && hB < hMax && p.hype >= spinCost) opts.push('hype');
        if (p.bribes > 0) opts.push('bribe');
        if (!opts.length) break;
        opts.push('roll');
        const pick = await this.decide(p, { kind: 'hearing', heat, edge: this.edge(p), boost, need: fixed !== null ? fixed : Math.max(2, heat - this.edge(p) - boost), fixed, options: opts, collapsed: col, streak: p._gStreak || 0, exitAt: r.gExit, spinCost: r.gSpin + (r.gSpinStep || 0) * hB, lawyerCost: r.gLawyer });
        if (pick === 'juice') { p.juice -= r.gLawyer; p._spent = (p._spent || 0) + r.gLawyer; boost += 1; jB += 1; juiceIn += r.gLawyer; p._gJuice = (p._gJuice || 0) + r.gLawyer; }
        else if (pick === 'hype') { const c = r.gSpin + (r.gSpinStep || 0) * hB; p.hype -= c; boost += 1; hB += 1; hypeIn += c; p._gHype = (p._gHype || 0) + c; }
        else if (pick === 'bribe') {
          this.spendBribe(p); this.emit('spendBribe', { player: p.name });
          this.log(`    HEARING: ${p.name} pays off the committee (Bribe) — holds the Lounge`);
          this.emit('hearing', { player: p.name, heat, bribed: true, pass: true, collapsed: col });
          if (!p.in_lounge) return false;   // the Bribe's +2 Risk burned them out
          return this._hearingHeld(p, 'bribe');
        }
        else break;
      }
      if (hB && r.gSpinSec && !col) this.raise_global_sec(r.gSpinSec === 'spin' ? hB : 1, `${p.name} SPINS the press (the SEC reads it too)`, p);   // gSpinSec (1113 pass 2): spin is loud
      if (juiceIn || hypeIn) this.log(`    ${p.name} prepares for the hearing:${juiceIn ? ` LAWYERS UP (−${juiceIn} Juice)` : ''}${hypeIn ? ` SPINS (−${hypeIn} Hype)` : ''} → +${boost}`);
      // the hearing IS a Trust Check for every card that names one (gHearingTC): Class Ring passes it on 2+, The Safe needs a 6,
      // a failed hearing opens the reroll / Phantom Holdings reactions, and Raptor Leasing / Toxic Asset add their fail Risk.
      const judge = d => d !== 1 && (safe ? d >= 6 : ring ? d >= 2 : d + this.edge(p) + boost >= heat);   // a natural 1 always fails: nobody is untouchable
      let roll = this.rng.randint(1, 6), pass = judge(roll), phantom = false;
      if (!pass && tc) { const re = await this.offerReaction('failedTrustCheck', { player: p, pass_on: heat });
        if (re === 'reroll') { roll = this.rng.randint(1, 6); pass = judge(roll); } else if (re === 'phantom') { p.juice += 2; phantom = true; this.log(`    ${p.name} Phantom Holdings: +2 Juice, the failed hearing costs no Risk`); } }
      const edge = this.edge(p), total = roll + edge + boost;
      this.log(`    HEARING (heat ${heat}): ${p.name} rolls ${roll} ${edge >= 0 ? '+' : '−'} ${Math.abs(edge)} (Trust ${p.trust} − Risk ${p.risk})${boost ? ` + ${boost}` : ''} = ${total}${ring ? ' [Class Ring: 2+]' : safe ? ' [The Safe: needs a 6]' : ''} → ${pass ? 'HOLDS' : 'FAILS'}`);
      this.emit('hearing', { player: p.name, heat, roll, edge, boost, total, pass, collapsed: col, juice: juiceIn, hype: hypeIn, card: ring ? 'Class Ring' : safe ? 'The Safe' : undefined });
      if (pass) return this._hearingHeld(p, 'check');
      p._gStreak = 0; p._gFails = (p._gFails || 0) + 1;
      if (col) {   // the collapse: a failed hearing is the end of your tenure
        if (this._leakyBucket(p, 'the hearing')) return true;
        p.in_lounge = false; p.pos = 'START'; p.lounge_streak = 0; p._stamped = false;
        this.log(`    COLLAPSE HEARING: ${p.name} fails — Security escorts them to the START CIRCLE`); this.emit('evict', { player: p.name });
        return false;
      }
      if (!phantom) { this.add_risk(p, r.gFailRisk, 'failed the hearing');
        if (tc && p.hasConstant('CONSTANT_FAIL_TRUSTCHECK_RISK2')) this.add_risk(p, 1, 'Toxic Asset (extra Risk on a failed hearing)'); }
      if (p.in_lounge) await this._secFile(p, 'the hearing');
      return false;
    }
    _hearingHeld(p, how) {
      p._gStreak = (p._gStreak || 0) + 1; p._gPasses = (p._gPasses || 0) + 1;
      if (this.rules.gMarkRally && p.abilityName === 'Mark Markit' && how === 'check' && !(this.collapsed && this.rules.gMarkRallyPre)) {   // gMarkRally (1116): HYPE-MAN — the believers rally behind a held hearing
        p.hype += this.rules.gMarkRally; this.log(`    Mark HYPE-MAN: he held the hearing — the believers rally (+${this.rules.gMarkRally} Hype)`); this.emit('cardFire', { player: p.name, card: 'Hype-Man' });
        const mr = this.rules.gMarkRallyTax ? this._cv('charMark', this.players.length === 4 ? 6 : 7) : 0; if (mr && p.hype >= mr) this.add_risk(p, 1, 'Hype-Man (the bubble draws the eye)'); }
      if (this.rules.gDeal && !this.collapsed && how === 'check') return this._dealFlow(p).then(() => true);   // the Lounge is where the deals are
      if (this.collapsed) p._gHeld = (p._gHeld || 0) + 1;   // collapse hearings held (THE RECKONING reads it, gReckon 2)
      if (this.collapsed && (this.rules.ffSurvive !== 'check' || how === 'check')) p.ff_survived_collapse_round += 1;
      return true;
    }
    // DEAL FLOW (gDeal): a held hearing brings a deal — 1: draw 1 Asset card; 2: draw 2 Asset cards, keep 1 (the other is discarded)
    async _dealFlow(p) {
      const c = this.draw('Asset'); if (!c) return;
      let keep = c;
      if (this.rules.gDeal >= 2) { const c2 = this.draw('Asset');
        if (c2) { const pick = await this.decide(p, { kind: 'keepAsset', candidates: [c, c2], via: 'deal' }); keep = pick === c2 ? c2 : c; const toss = keep === c ? c2 : c; this.discards[this._discard_key(toss)].push(toss); } }
      p.hand.push(keep); this.log(`    DEAL FLOW: ${p.name} held the hearing — a deal comes in (${keep.name})`);
      this.emit('draw', { player: p.name, deck: 'Asset', card: keep.name, via: 'deal flow' });
    }
    // the SEC opens a file on you: a tower SEC card (Shadow SEC lives in the tower), buryable as everywhere else
    async _secFile(p, why) {
      const key = this.floorDecks ? 'FSEC' : 'SEC', c = this.draw(key); if (!c) return;
      this.log(`    the SEC opens a file on ${p.name} (${why}): ${c.name}`); this.emit('draw', { player: p.name, deck: key, card: c.name, via: why });
      if (await this._buryOffer(p, c)) return;
      if (this._v4Keep(c)) { p.hand.push(c); return; }
      if (p.sec_immunity > 0) { p.sec_immunity -= 1; this.emit('secImmunity', { player: p.name, card: c.name, left: p.sec_immunity }); this.discards[this._discard_key(c)].push(c); return; }
      if (p.grace_immunity) { this.discards[this._discard_key(c)].push(c); return; }
      await this.resolve_card(c, p, this.others_of(p)); this.after_sec_draw(c); this._discardLoose(c);
    }
    // POINT THE FINGER — once a turn: spend Hype (they lose 1 Trust: the press turns on them) or Trust (they take +1 Risk: your
    // testimony) against an executive in the tower or the Lounge. Offsetting a rival's stats is how you beat a better hearing.
    async _finger(p) {
      const cost = this.rules.gFinger; if (!cost) return;
      if (this.rules.gFingerInside && !(p.in_lounge || this.floorOf(p) !== null)) return;   // you have to be in the room to point
      const pool = this.others_of(p).filter(q => q.in_lounge || this.floorOf(q) !== null); if (!pool.length) return;
      const via = []; if (p.hype >= cost) via.push('hype'); if (p.trust >= cost) via.push('trust'); if (!via.length) return;
      const pick = await this.decide(p, { kind: 'finger', candidates: pool, options: via, cost });
      if (!pick || !pick.target || pool.indexOf(pick.target) < 0 || via.indexOf(pick.via) < 0) return;
      const q = pick.target;
      if (pick.via === 'hype') p.hype -= cost; else p.trust -= cost;
      if (pick.via === 'hype' || this.rules.gFingerBoth) await this.lose_trust(q, 1, 'pointed at (the press)', p);   // gFingerBoth (1113 pass 2): either pocket does both
      if (pick.via === 'trust' || this.rules.gFingerBoth) this.add_risk(q, 1, `${p.name} testified`);
      if (this.rules.gFingerSteal) {   // gFingerSteal (1113 pass 2): the whistle pays — Hype: you look clean next to them (+1 Trust); Trust: the blame moves (−1 Risk)
        if (pick.via === 'hype') p.trust += 1; else if (p.risk > 0) p.risk -= 1; }
      if (this.rules.gFingerStreak && q._gStreak) { q._gStreak = 0; this.log(`    ${q.name}'s run of held hearings is broken (the committee reopens the file)`); }   // gFingerStreak (1113 pass 2)
      if (this.rules.gClaudiaTrace && q.abilityName === 'Claudia Numbers') { this.add_risk(p, 1, 'Audit Trace (Claudia traces it back)'); this.log(`    Claudia AUDIT TRACE: the finger traces back to ${p.name} (+1 Risk)`); this.emit('cardFire', { player: q.name, card: 'Audit Trace' }); }   // 1113 Claudia card
      p._gFinger = (p._gFinger || 0) + 1; p['_gFinger_' + pick.via] = (p['_gFinger_' + pick.via] || 0) + cost; q._gFingered = (q._gFingered || 0) + 1;
      this.log(`    ${p.name} POINTS THE FINGER at ${q.name} (−${cost} ${pick.via === 'hype' ? 'Hype' : 'Trust'} → ${this.rules.gFingerBoth ? 'they lose 1 Trust and take +1 Risk' : pick.via === 'hype' ? 'they lose 1 Trust' : 'they take +1 Risk'})`);
      this.emit('finger', { player: p.name, target: q.name, via: pick.via, cost });
    }
    // ASSET EFFECTS (rule sheet, MARKET LOOP): "You may play 1 effect from an in-play Asset per turn INSTEAD of playing a card —
    // no rewinds for CONSTANTS or card management." Knob assetEffects. Re-usable = an in-play Asset with an active EFFECT that is
    // not a CONSTANT, not a reaction (those fire on their trigger), not "1 use only", not a broken Juice Tanker.
    _reusable(p) {
      const react = new Set([].concat(...Object.values(REACTS)));
      const NOT = new Set(['MANUAL_FEED_RAPTORS', 'MANUAL_ACCT_WHISPER', 'MANUAL_MYASS_INTL', 'MANUAL_LAST_ENCHILADA', 'MANUAL_MOU', 'GOLDEN_PARACHUTE', 'FRESH_OFFSHORE', 'LEGAL_OPINION', 'SHREDDED_AUDIT']);
      return p.lineup.filter(t => !p.noEffect(t) && !t._broken && t.card.fx && !/^CONSTANT/.test(t.card.fx) && !react.has(t.card.fx) && !NOT.has(t.card.fx) && !/1 use/i.test(t.card.text || '') && t.card.play !== 'Immediate' && t.card.play !== 'KeepInHand');
    }
    async _assetEffect(p) {
      const pool = this._reusable(p); if (!pool.length) return;
      const pick = await this.decide(p, { kind: 'assetEffect', options: pool.map(t => t.card), candidates: pool.map(t => t.card) });
      const t = pool.find(x => x.card === pick); if (!t) return;
      this.log(`    uses an in-play Asset EFFECT: ${t.card.name}`);
      this.emit('assetEffect', { player: p.name, card: t.card.name });
      if (t.card.fx === 'MANUAL_RAPTOR_IMPLODE') this.add_risk(p, 1, 'Raptor Implosion (re-use)');   // printed: "+1 Risk per use after initial play"
      await this.resolve_card(t.card, p, this.others_of(p));
    }
    // GOLDEN STAIRCASES (rule sheet): "There are 2 GOLDEN STAIRCASES — the START CIRCLE and the MARKET VIP STAIRCASE."
    _onStair(p) { return p.pos === 'START' || this.track.exits.has(p.pos); }
    // BOT POLICY under staircaseEntry (not a rule): a bot that wants the Lounge walks to the nearest Golden Staircase it can
    // reach this turn with 1 Juice left for the PARKING MACHINE FEE (0 steps if it is already standing on one). null = no plan.
    _stairSteps(p, wants) {
      if (!this.rules.staircaseEntry || p.in_lounge || this.floorOf(p) !== null || !wants) return null;
      const T = this.track;
      if (this._onStair(p)) return p.juice >= 1 ? 0 : null;
      const from = typeof p.pos === 'number' ? p.pos : 0;
      for (let d = 1; d <= Math.min(p.juice - 1, T.n); d++) {
        const nx = (from + d) % T.n;
        if (!T.exits.has(nx)) continue;
        if (p.abilityName !== 'Wu Drainer' && this.alive_players().some(q => q !== p && q.pos === nx)) return null;   // someone is standing on it
        return d;
      }
      return null;
    }
    async enter_tower(p) {
      if (p.juice < 1) return false;
      p.juice -= 1; p._spent = (p._spent || 0) + 1;   // parking fee, paid whether or not the check passes
      // QUALIFIED — Trust >=4 or Hype >=8: walk straight in (no roll). Byte-identical to the locked build.
      if (p.trust >= 4 || p.hype >= 8) { this._ascend(p); this.log(`    ${p.name} enters ${this._where(p)}`); this.emit('enter_lounge', { player: p.name }); return true; }
      // UNDER THRESHOLD — the WHY ASK? Trust Check. HUMANS choose Bribe vs roll and SEE the result;
      // bots fall through to the parity-locked auto path below (unchanged).
      if (p.isHuman) {
        if (p.bribes > 0 && await this.decide(p, { kind: 'bribeEntry' })) {
          this.spendBribe(p); this._ascend(p);
          this.emit('spendBribe', { player: p.name });
          this.log(`    ${p.name} spends a Bribe to enter ${this._where(p)}`); this.emit('enter_lounge', { player: p.name }); return true;
        }
        // Benchmark: the WHY ASK? gamble is a real Trust Check — threshold + reactions + fail penalty all
        // honor the player's cards/abilities (Class Ring, The Safe, reroll/Phantom, Raptor, the floor).
        if (this.rules.charAwareTrust) {
          if (await this.charTrustResolve(p, 5, 'failed Why Ask? roll', true, 'staircase · WHY ASK?')) {
            this._ascend(p); this.log(`    ${p.name} passes the Why Ask? check -> ${this._where(p)}`); this.emit('enter_lounge', { player: p.name }); return true; }
          this.log(`    ${p.name} fails the Why Ask? check -> +1 Risk`); return false;
        }
        const roll = this.rng.randint(1, 6), pass = roll >= 5;
        this.emit('trustCheck', { player: p.name, roll, pass, need: 5, what: 'staircase · WHY ASK?' }); const tcW = this._tcOpen(p);   // 1124 pc: log line (observer-only)
        if (pass) this._tcClose(tcW, p, 'staircase · WHY ASK?', roll, 5, true);
        if (pass) { this._ascend(p); this.log(`    ${p.name} passes the Why Ask? check (rolled ${roll}) -> ${this._where(p)}`); this.emit('enter_lounge', { player: p.name }); return true; }
        this.log(`    ${p.name} fails the Why Ask? check (rolled ${roll}) -> +1 Risk`); this.add_risk(p, 1, 'failed Why Ask? roll'); this._tcClose(tcW, p, 'staircase · WHY ASK?', roll, 5, false); return false;
      }
      // BOTS: bribe if held, else the WHY ASK? roll. Classic path is parity-locked (raw 5+); Benchmark
      // routes the roll through the character-aware check so bot Class Ring / The Safe / Raptor also apply.
      if (p.bribes > 0 && !(this.rules.gauntlet && !(await this.decide(p, { kind: 'bribeEntry' })))) { this.spendBribe(p); this._ascend(p); return true; }   // 1113: a gauntlet bot may keep its Bribe for the hearings
      if (this.rules.charAwareTrust) {
        if (await this.charTrustResolve(p, 5, 'failed Why Ask? roll', true, 'staircase · WHY ASK?')) { this._ascend(p); return true; }
        return false;
      }
      if (this.rng.randint(1, 6) >= 5) { this._ascend(p); return true; }
      this.add_risk(p, 1, 'failed Why Ask? roll'); return false;
    }

    check_table_risk() {
      const tot = this.alive_players().reduce((s, p) => s + Math.max(0, p.risk), 0);
      const thresh = this.players.length < 4 ? 6 : 8;
      if (tot >= thresh) this.raise_global_sec(1, `table Risk ${tot} >= ${thresh}`);
    }

    // start-of-turn character abilities (the printed secondary abilities). Optional ones route
    // through decide({kind:'ability'}); triggered ones (Reflux) fire automatically.
    async startAbilities(p) {
      const opps = this.others_of(p);
      const weakest = () => opps.length ? opps.reduce((m, x) => threat(this, x) < threat(this, m) ? x : m) : null;
      const hypeAtStart = p.hype;   // Reflux triggers off the Hype you STARTED the turn with, before Doughmination doubles it
      // (Claudia — Unimpeachable fires PRE-roll, in take_turn — "before rolling to move")
      // Danny — Doughmination: give 4 Juice to an opponent, DOUBLE current Hype
      const dg = this.rules.gDannyGift || 4;   // gDannyGift (1116): Doughmination's gift (printed 4 Juice)
      if (p.abilityName === 'Danny Dough' && p.juice >= dg && p.hype > 0 && opps.length &&
        await this.decide(p, { kind: 'ability', ability: 'Doughmination', cost: `give ${dg} Juice → double Hype` })) {
        const t = weakest(); p.juice -= dg; p._spent = (p._spent || 0) + dg; p._gift = (p._gift || 0) + dg; t.juice += dg; const b = p.hype; p.hype *= 2;
        this.log(`    Danny Doughmination: ${dg} Juice to ${t.name}, Hype ${b}->${p.hype}`);
        // BENCHMARK character-card lever (decision 5c): the Hype spike is EXPOSURE — +doughExposure Risk (default 0). Per the June ruling, exposure not shutdown.
        const dx = this.rules.doughExposure || this._cv('charDanny', this.players.length <= 3 ? 2 : 1);   // benchmarkChars v4: Doughmination +1 Risk (+2 at 3p, where Danny's spiral runs longest). Round 6: the 6p exemption (Round 5) is back to +1, paired with the 6p cadence fix
        if (dx) this.add_risk(p, dx, 'Doughmination (the spike draws the eye)');
      }
      // Danny — Reflux: START a turn with 7+ Hype → highest-Trust player(s) roll a Trust Check (triggered)
      if (p.abilityName === 'Danny Dough' && hypeAtStart >= 7) {
        const hi = this.highest_trust();
        if (hi && hi !== p) { const top = this.alive_players().filter(q => q !== p && q.trust === hi.trust);
          for (const q of top) { this.log(`    Danny Reflux: ${q.name} (top Trust) must roll a Trust Check`); await this.trust_check(q, undefined, 'Danny Reflux'); } }
      }
      // Vonda — Notary Public: spend 2 Trust to discard 1 of your own played Assets
      // chars v4 (charVonda): Notary Public can notarize an ALIBI instead — spend 2 Trust to remove -1 Risk
      const va = this.rules.gVondaAlibi || 2;   // gVondaAlibi (1116): under the gauntlet the hearing reads Trust − Risk, so 2 Trust for 1 Risk LOST edge; 1 Trust = an even trade that keeps her out of burnout
      if (p.abilityName === 'Vonda Vouch' && this._cv('charVonda', 3) && p.trust >= va && p.risk > 0 &&
        await this.decide(p, { kind: 'ability', ability: 'NotaryAlibi', cost: `spend ${va} Trust → remove -1 Risk`, trustCost: va })) {
        p.trust -= va; this.add_risk(p, -1); this.log(`    Vonda Notary Public: -${va} Trust, notarizes an alibi (-1 Risk)`);
      } else
      if (p.abilityName === 'Vonda Vouch' && p.trust >= 2 && p.lineup.length &&
        await this.decide(p, { kind: 'ability', ability: 'Notary', cost: 'spend 2 Trust → discard a played Asset' })) {
        const a = await this.pick_asset(p, p.lineup, 'notary');
        if (a) { p.trust -= 2; this._discard_asset(p, a); this.log(`    Vonda Notary Public: -2 Trust, discards ${a.card.name}`); }
      }
      // Feeding the Raptors (faithful): while it's in your Lineup, you MAY at the START of your turn transfer
      // 4 Juice + up to 3 Risk + the Asset itself to an opponent (a recurring option, not an on-play effect).
      if (this.rules.faithfulCards) {
        const feed = p.lineup.find(t => t.card.fx === 'MANUAL_FEED_RAPTORS' && !(this._v4Deck() && t._fed));   // v4: "1 use only" holds (the fed Asset can't be fed back)
        if (feed && opps.length && await this.decide(p, { kind: 'ability', ability: 'FeedRaptors', cost: 'give 4 Juice + up to 3 Risk + this Asset to an opponent' })) {
          const t = weakest() || opps[0];
          const j = Math.min(this._v4Deck() ? 2 : 4, p.juice); p.juice -= j; t.juice += j;   // v4 Round 6: the feed costs 2 Juice, not 4
          const r = Math.min(3, p.risk); this.add_risk(p, -r); this.add_risk(t, r, 'Feeding the Raptors');
          const i = p.lineup.indexOf(feed); if (i >= 0) { p.lineup.splice(i, 1); t.lineup.push(feed); }
          if (this._v4Deck()) feed._fed = true;
          if (this._v4Deck()) this.emit('cardFire', { player: p.name, card: 'Feeding the Raptors' });
          this.log(`    Feeding the Raptors: ${p.name} feeds ${t.name} — ${j} Juice, ${r} Risk, + the Asset`);
        }
      }
      // Wu — PRIVATE DANCE (wuDance, 1126 PC order 88, default OFF; printed: "1 use per game, name a player. They must show Wu their whole
      // Asset Lineup"). Once a game, at the start of his turn before he moves, Wu names one other player and is shown every Asset in their
      // Lineup; he keeps knowing each card while it stays in that Lineup (the knowledge layer, knows/learn). Nobody else sees them, no
      // meter moves, no RNG is drawn. Not a hostile card effect: no reaction window, no Iron-Clad Juice. Bots never act on what they saw.
      // "1 use per game" belongs to the ability, not the seat: if Executive Shuffling lends Wu's abilities out, the borrower shares the one use.
      const wuSeat = this.players.find(q => q.name === 'Wu Drainer');
      if (this.rules.wuDance && p.abilityName === 'Wu Drainer' && !this._privateDanceUsed && !p.private_dance_used) {
        const shown = opps.filter(q => q.facedown_count());
        if (shown.length && await this.decide(p, { kind: 'ability', ability: 'PrivateDance', cost: 'once a game: name a player, they show you their whole Asset Lineup', candidates: shown })) {
          const tgt = await this.decide(p, { kind: 'target', candidates: shown, others: shown, ctx: 'private-dance' });
          if (tgt && shown.includes(tgt)) {
            p.private_dance_used = true; this._privateDanceUsed = true; if (wuSeat) wuSeat.private_dance_used = true;   // the sheet's USED tag reads the Wu seat
            this.learn(p, tgt.lineup.filter(t => !t.up).map(t => t.card), tgt, 'Private Dance');
            this.log(`    Wu Private Dance: ${tgt.name} shows ${p.name} their whole Asset Lineup (${tgt.facedown_count()} face-down; only ${p.name} sees them)`);
            this.emit('cardFire', { player: p.name, card: 'Private Dance', target: tgt.name });
            if (p.isHuman) this.emit('reveal', { by: p.name, target: tgt.name, card: 'Private Dance', hand: [], facedown: tgt.lineup.filter(t => !t.up).map(t => t.card.name) });   // the page's existing reveal panel (showReveal), as Cloak / Rank and Yank
          }
        }
      }
    }

    async take_turn(p) {
      const r = await this._takeTurnCore(p);
      // FF reading 'Burned 8+ Juice' (knob ffBurn8): you spent 8+ of your own Juice in one turn
      // 'move' (the printed meter: "Burn 8+ Juice in one MOVE"): only the Juice spent moving (steps + the TO MARKET door)
      const burnt = this.rules.ffBurn8 === 'move' ? (p._moveSpent || 0) : (p._spent || 0) - (this.rules.ffBurn8 === 'bank' ? (p._gift || 0) : 0);   // 'bank': only Juice lost to the bank, not gifts to rivals
      if (this.rules.ffBurn8 && burnt >= 8) { p.ff_burned_8plus_juice += 1; this.log(`    ${p.name} burned ${burnt} Juice this turn (+1 Final Favor)`); }
      return r;
    }
    async _takeTurnCore(p) {
      if (!p.alive) return;
      // Executive Shuffling: the ability swap reverts once a full round has passed
      if (this._pendingUnswap && this.turn >= this._pendingUnswap.atTurn) { const s = this._pendingUnswap; s.a.abilityName = s.aName; s.b.abilityName = s.bName; this._pendingUnswap = null; this.log(`    Executive Shuffling: abilities revert`); }
      p._graceUsed = false;   // Benchmark floor resets each turn
      p._spent = 0; p._gift = 0; p._moveSpent = 0;   // FF reading 'burned 8+ Juice': Juice you spent yourself this turn
      if (p.skip_next) { p.skip_next = false; this.log(`  ${p.name} skips this turn`); if (p.grace_immunity) p.grace_immunity = false; return; }
      this.log(`  -- ${p.name}'s turn (J${p.juice} T${p.trust} H${p.hype} R${p.risk} pos=${p.pos} lounge=${p.in_lounge}) --`);
      // Claudia — Unimpeachable: "BEFORE rolling to move", may give 5 Juice to an opponent for +1 Trust (printed timing)
      if (p.abilityName === 'Claudia Numbers' && !(this.rules.gClaudiaLoop && p.in_lounge)) { const opps = this.others_of(p);   // gClaudiaLoop (1113): "before rolling to MOVE" — in the Lounge you face a hearing, you don't move
        const uc = this._cv('charClaudia', 3) || 5;   // benchmarkChars v4: Unimpeachable costs 3 Juice
        if (p.juice >= uc && opps.length && await this.decide(p, { kind: 'ability', ability: 'Unimpeachable', cost: `give ${uc} Juice → +1 Trust`, juiceCost: uc })) {
          const t = opps.reduce((m, x) => threat(this, x) < threat(this, m) ? x : m); p.juice -= uc; p._spent = (p._spent || 0) + uc; p._gift = (p._gift || 0) + uc; t.juice += uc; this.gainTrust(p, 1);
          this.log(`    Claudia Unimpeachable: gives ${uc} Juice to ${t.name}, +1 Trust (pre-roll)`); } }
      const R = this.rng;
      const roll = R.randint(1, 6); p.juice += roll;
      this.lastRoll = roll;
      this.emit('roll', { player: p.name, roll, juice: p.juice });
      this.log(`    rolls ${roll} -> Juice ${p.juice}`);

      // consume one-turn timers that target THIS player
      const junkTax = !!p._junk_tax_pending; p._junk_tax_pending = false;          // Junk Vehicle Trust: 2 Juice/space
      if (p._safe_pending) { p._forcePassOn = p._safe_pending; p._safe_pending = 0; } // The Safe: must roll 6

      // Benny — The Golden Walk (printed ability): MAY enter the Lounge FREE *at a Golden Staircase*
      // (START CIRCLE or the MARKET VIP STAIRCASE). BOTS keep the aggressive auto-camp — that path is
      // byte-identical to before, so the bots-only parity proof + validated balance are untouched. A
      // HUMAN now gets the CHOICE, and only while actually standing on a Golden Staircase, so a human
      // Benny can decline and play the board instead of being teleported into the Lounge every turn.
      // (The bug: forced + position-independent => a human Benny could NEVER move.)
      if (p.abilityName === 'Benny Boye') {
        if (!p.isHuman) { if (!(this.rules.levels && (p.in_lounge || this.floorOf(p) !== null)) && !(this.rules.staircaseEntry && (p.in_lounge || this.floorOf(p) !== null || !this._onStair(p)))) { const gw = this._ascend(p); if (gw === 'lounge') this.log('    Benny: Golden Walk -> Executive Lounge (free)');
          const br = this._cv('charBenny', 1); if (br && this.rules.levels && gw) this.add_risk(p, br, 'Golden Walk (the free ride is noticed)'); } }
        else if (!p.in_lounge && this.floorOf(p) === null && (p.pos === 'START' || this.track.exits.has(p.pos)) && await this.decide(p, { kind: 'goldenWalk' })) {
          this._ascend(p); this.log('    Benny: Golden Walk -> Executive Lounge (free)'); this.emit('enter_lounge', { player: p.name });
          const br = this._cv('charBenny', 1); if (br && this.rules.levels) this.add_risk(p, br, 'Golden Walk (the free ride is noticed)');
        }
      }
      // Danny — The Dough-Man Cometh: DOUBLE current Juice. CLASSIC (frozen): keyed off the global turn
      // counter, so the cadence is SEAT-DEPENDENT — the tuned quirk, intentionally LEFT AS-IS (user decision).
      // BENCHMARK proposal (see docs/BENCHMARK.md §B): switch to literal "every other OWN turn" for a
      // seat-independent rule — faithful to the card, but it starves Danny in short games, so it's a knob.
      // v4 Round 6 knob charDannyCadence (byPlayers-scalable, default off): N = double on every Nth OWN turn
      // (2 = the card's literal "every other OWN turn": Danny's 2nd, 4th, 6th... turn). At an even table (4p, 6p) the global-turn quirk locks Danny's seat into
      // doubling EVERY turn or NEVER; at 6p that split was 5% vs 20% win by seat.
      const dc = p.abilityName === 'Danny Dough' && (this.rules.doughOwnTurns ? 2 : this._cv('charDannyCadence', this.players.length >= 6 ? 2 : 0));   // doughOwnTurns (print): "starting turn 2, DOUBLE every other turn" = Danny's own 2nd, 4th, 6th... turn   // v4: the literal cadence at 6p
      if (dc) { p._doughTurns = (p._doughTurns || 0) + 1; if (p._doughTurns % dc === 0) { const b = p.juice; p.juice *= 2; this.log(`    Danny: Dough-Man doubles Juice ${b}->${p.juice}`); } }
      else if (p.abilityName === 'Danny Dough' && this.turn >= 2 && this.turn % 2 === 0) { const b = p.juice; p.juice *= 2; this.log(`    Danny: Dough-Man doubles Juice ${b}->${p.juice}`); }

      await this._bennyOrders(p);
      await this.startAbilities(p);   // printed secondary abilities (Unimpeachable / Doughmination / Reflux / Notary)

      // 1112 SEC METER — LOBBY (secLobby): before moving, spend a Bribe (its usual +2 Risk / -1 Final Favor) to pull Global SEC down 1
      if (this.rules.secLobby && p.bribes > 0 && this.global_sec > 0 && !this.collapsed && await this.decide(p, { kind: 'lobby' })) {
        this.spendBribe(p); this.global_sec -= 1; this.log(`    ${p.name} LOBBIES the SEC with a Bribe [Global SEC -1 -> ${this.global_sec}]`);
        this.emit('globalsec', { value: this.global_sec, why: `${p.name} lobbied (Bribe)`, by: p.name, delta: -1 }); this.emit('spendBribe', { player: p.name });
      }
      if (p.juice >= 3 && (p.bribes === 0 || (this.rules.faithfulCards && p.isHuman))) {   // print sets no Bribe cap; bots keep their one-at-a-time policy
        if (await this.decide(p, { kind: 'bribe' })) { p.juice -= 3; p._spent = (p._spent || 0) + 3; p.bribes += 1; this.log(`    ${p.name} buys a Bribe (-3 Juice)`); this.emit('bribe', { player: p.name }); }
      }

      // 1113 GAUNTLET: POINT THE FINGER (once a turn, before you move / face your hearing)
      if (this.rules.gauntlet) await this._finger(p);
      // The edition's track (this.track: Classic = the golden 12, Benchmark = the printed 13 — TRACKS up top).
      let moved = false;
      if (p.in_lounge && this.rules.gauntlet) await this.hearing(p);   // 1113: a Lounge turn is a hearing (you don't move)
      else if (!p.in_lounge && this.rules.levels && this.floorOf(p) !== null) moved = await this.floors_turn(p);
      else if (!p.in_lounge) {
        const T = this.track, LOOP_N = T.n, DOOR_SPACES = T.doors, DECK_BY_INDEX = T.deck;
        let want = await this.decide(p, { kind: 'steps' });
        const wu_free = (p.abilityName === 'Wu Drainer');
        if (wu_free && want === 0 && !this.rules.faithfulCards) want = 1;   // print: Floorplan Master "MAY move 1 space with 0 Juice" — Wu may also stand still (Strategic Fade)
        let steps = 0;
        const dir = want < 0 ? -1 : 1, count = Math.abs(want);   // HUMAN may move BACKWARD (negative want); bots only ever pass >=0, so parity is untouched
        // the golden track counts START as space 0; the printed START CIRCLE sits between 12 and 0
        let cur = (typeof p.pos === 'number') ? p.pos : (T.startOwnSpace ? (dir > 0 ? -1 : LOOP_N) : 0);
        for (let k = 0; k < count; k++) {
          const free_step = (wu_free && steps === 0 && (p.juice < 1 || this._cv('charWu', 0)));   // charWu (A/B only, v4 leaves it off: a free first step HURT Wu, 21 -> 16% at 4p)
          if (p.juice < 1 && !free_step) break;
          const nxt = ((cur + dir) % LOOP_N + LOOP_N) % LOOP_N;
          // Wu — Floorplan Master: ignores anything that would stop movement (walks through occupied spaces)
          // Round 7 A/B knob blockRule (default OFF; Benchmark only): 'start' = leaving the START CIRCLE ignores occupied spaces this move
          // (the late seats were walled in at START); 'pass' = you may pass through an occupied space but not stop on one.
          const br7 = this.edition === 'benchmark' ? this.rules.blockRule : null;
          // the TO MARKET door is pass-through, so the space you would really stand on is the one beyond it (faithful: check THAT one —
          // "No 2 players may occupy the same space"; the door crossing used to drop you onto an occupied MARKET VIP STAIRCASE)
          const land = (this.rules.faithfulCards && DOOR_SPACES.has(nxt)) ? ((nxt + dir) % LOOP_N + LOOP_N) % LOOP_N : nxt;
          const occ = !wu_free && this.alive_players().some(q => q !== p && typeof q.pos === 'number' && q.pos === land);
          if (occ && !(br7 === 'start' && p.pos === 'START') && !(br7 === 'pass' && k < count - 1)) { this.log(`    ${p.name} blocked: space ${nxt} occupied`); break; }
          if (!free_step) { p.juice -= 1; p._spent = (p._spent || 0) + 1; p._moveSpent += 1; }
          if (!free_step && junkTax) { p.juice -= 1; p._moveSpent += 1; }   // Junk Vehicle Trust: 2 Juice per space this turn
          cur = nxt; steps += 1;
          if (DOOR_SPACES.has(cur)) {
            // Index 4 is the blank TO MARKET door — can't end on it; it's pass-through BOTH ways.
            // The +1 Final Favor only applies crossing FORWARD into Market; backward just passes through.
            if (dir > 0 && p.juice >= 1 && await this.decide(p, { kind: 'door', at: cur })) { p.juice -= 1; p._spent = (p._spent || 0) + 1; p._moveSpent += 1; cur = ((cur + dir) % LOOP_N + LOOP_N) % LOOP_N; if (!(this.edition === 'benchmark' && this.rules.doorFFOnce && p.ff_passed_to_market >= 1)) p.ff_passed_to_market += 1;   /* Round 7 A/B knob doorFFOnce: the door scores once a game */ this.log(`    ${p.name} takes TO MARKET door -> ${cur} [+1 Final Favor]`); this.emit('door', { player: p.name, to: cur, took: true }); }
            else { cur = ((cur + dir) % LOOP_N + LOOP_N) % LOOP_N; this.log(`    ${p.name} crosses the TO MARKET door (no rest) -> ${cur}`); this.emit('door', { player: p.name, to: cur, took: false }); }
          }
        }
        if (steps > 0 || !T.startOwnSpace) p.pos = cur;   // printed: 0 steps leaves you ON the START circle (golden keeps its frozen START->0)
        moved = steps > 0;
        if (moved) {
          this.emit('move', { player: p.name, to: cur });
          const key = DECK_BY_INDEX[cur];
          let c = this.draw(key);
          // assetSquareKeep (decision 7, a RULE not a card, default off): the ASSET square draws 2, you keep 1, the other is discarded
          if (c && key === 'Asset' && this.edition === 'benchmark' && this.rules.assetSquareKeep) {
            const c2 = this.draw(key);
            if (c2) { const pick = await this.decide(p, { kind: 'keepAsset', candidates: [c, c2] }); const keep = (pick === c2) ? c2 : c;
              const toss = keep === c ? c2 : c; this.discards[this._discard_key(toss)].push(toss);
              this.log(`    ASSET square: draws 2, keeps 1 (discards ${toss.name})`); c = keep; }
          }
          if (c) {
            this.log(`    lands on loop ${cur}, draws ${key}: ${c.name}`);
            this.emit('draw', { player: p.name, deck: key, card: c.name });
            if (key === 'Asset') { this.consecutive_assets += 1; if (this.consecutive_assets >= 3) { this.raise_global_sec(1, '3 Assets drawn consecutively'); this.consecutive_assets = 0; } }
            else this.consecutive_assets = 0;
            if (key === 'SEC') {
              if (this.edition === 'benchmark' && this.rules.ffSecWilling && this.rules.ffSecWilling !== 'tower' && (this.rules.ffSecWilling !== 'once' || !p.ff_entered_sec_willingly)) p.ff_entered_sec_willingly += 1;   // FF reading: you walked onto the SEC square
              const tower = (this.rules.levels && this.rules.levelsTipOff) ? this.others_of(p).filter(q => this.floorOf(q) !== null && (!this.rules.levelsTipTop || this.floorOf(q) === FLOORS.n - 1)) : [];   // levelsTipTop: only someone one check from the Lounge
              const tipped = tower.length ? await this.decide(p, { kind: 'tipOff', card: c, candidates: tower }) : null;
              if (tipped && tower.indexOf(tipped) >= 0) await this.tip_off(p, tipped, c);
              else if (await this._buryOffer(p, c)) { /* buried: the meter took it */ }
              else if (this._v4Keep(c)) { p.hand.push(c); this.log(`    ${p.name} keeps ${c.name} in hand (it waits for its trigger)`); }
              else if (p.sec_immunity > 0) { p.sec_immunity -= 1; this.log(`    ${p.name} uses SEC Immunity (ignores ${c.name})`); this.emit('secImmunity', { player: p.name, card: c.name, left: p.sec_immunity }); this.discards['SEC'].push(c); }
              else if (p.grace_immunity) { this.log(`    ${p.name} immune (Grace Period) — ignores ${c.name}`); this.discards['SEC'].push(c); }
              else { await this.resolve_card(c, p, this.others_of(p)); this.after_sec_draw(c); this._discardLoose(c); }
            }
            else p.hand.push(c);
          }
        }
        // ---- ENTER THE EXECUTIVE LOUNGE ----
        // BOTS keep the locked build EXACTLY (offered whenever they qualify, from anywhere): the validated
        // balance + golden-master parity depend on this precise gate/RNG, so this branch must not change.
        // HUMANS get the full printed rule: you climb in from a GOLDEN STAIRCASE (the tower-top tiles the
        // SPIRAL LIFT marks — LOUNGE_EXITS 3/5). Qualify (Trust >=4 or Hype >=8) -> walk straight in; UNDER
        // threshold -> the WHY ASK? Trust Check gamble (spend a Bribe, or roll 5+; a failed roll = +1 Risk).
        const qualifies = (p.trust >= 4 || p.hype >= 8);
        if (p.isHuman) {
          if (p.juice >= 1 && (this.track.exits.has(p.pos) || (this.track.startOwnSpace && p.pos === 'START')) &&
              await this.decide(p, { kind: 'enterLounge', qualifies, gamble: !qualifies, bribes: p.bribes })) {
            await this.enter_tower(p);
          }
        } else if ((qualifies || (this.rules.gWhyAsk && !this.collapsed && p.juice >= 2 && p.risk <= 5)) && (!this.rules.staircaseEntry || this._onStair(p)) && await this.decide(p, { kind: 'enterLounge', qualifies })) {   // gWhyAsk (1113): the Lounge is the only way out — bots gamble the WHY ASK? roll   // staircaseEntry (print): bots too climb in only at a GOLDEN STAIRCASE
          await this.enter_tower(p);
        }
      }
      if (p.abilityName === 'Wu Drainer' && !(this.rules.gWuFadeLoop && p.in_lounge) && !(this.rules.gWuFadeTower && this.floorOf(p) !== null) && (!moved || this._cv('charWuFade', this.players.length >= 5 ? 2 : 0) >= 2 || (this._cv('charWuFade', this.players.length >= 5 ? 2 : 0) && this.floorOf(p) !== null))) this.add_risk(p, -1);   // charWuFade 1: also on any turn you END in the tower; 2 (v4 at 5p+): every turn

      // play 1 card (reaction cards held in hand are excluded — they wait for their trigger)
      const playable = p.hand.filter(proactivelyPlayable);
      const chosen = await this.decide(p, { kind: 'play', candidates: playable });
      if (chosen && p.hand.indexOf(chosen) >= 0) {
        const c = chosen; p.hand.splice(p.hand.indexOf(c), 1);
        this.log(`    plays from hand: ${c.name}`);
        this.emit('play', { player: p.name, card: c.name });
        if (p.abilityName === 'Mark Markit' && (c.deck === 'Market' || c.deck === 'AdvMarket')) { p.hype += 1; const mr = this._cv('charMark', this.players.length === 4 ? 6 : 7); if (mr && p.hype >= mr) this.add_risk(p, 1, 'Hype-Man (the bubble draws the eye)'); }   // chars v4: at 7+ Hype, Hype-Man also costs +1 Risk
        const others = this.others_of(p);
        if (['Clean', 'Dirty', 'Conditional'].includes(c.ctype) && ['FaceUp', 'FaceDown', 'KeepInHand'].includes(c.play)) {
          const fu = (c.play === 'FaceUp'); const isdirty = (c.ctype === 'Dirty');
          const entry = this.mkEntry(c, fu, isdirty);
          p.lineup.push(entry);
          if (p.hasConstant('CONSTANT_PLAY_ASSET_JUICE1')) p.juice += 1;
          // reaction window: opponents may intercept a freshly-played Clean Asset
          let intercepted = false;
          if (fu && !isdirty) {
            const ctx = { actor: p, asset: entry };
            await this.offerReaction('playCleanAsset', ctx);
            intercepted = !!ctx.intercepted;
          }
          // faithful: an intercepted/countered Asset was stolen or discarded before it took effect — don't resolve its on-play effect for the original player
          if (!(this.rules.faithfulCards && intercepted)) await this.resolve_card(c, p, others);
        } else {
          await this.resolve_card(c, p, others);
          if (!(this.rules.faithfulCards && this.holderOf(c))) this.discards[this._discard_key(c)].push(c);   // faithful: a card that put ITSELF in play (Hypothetical Future Value) isn't also discarded
        }
      } else if (this.rules.assetEffects) await this._assetEffect(p);   // print: an in-play Asset's EFFECT INSTEAD of playing a card

      // end of turn
      if (p.hasConstant('CONSTANT_3ASSET_HYPE1') && p.asset_count() >= (this.edition === 'benchmark' && this.rules.benchmarkDeck === 'v4' ? 2 : 3)) p.hype += 1;
      if (p.hasConstant('CONSTANT_EXACTLY1OTHER_JUICE1') && p.asset_count() === 2) p.juice += 1;  // Leverage Loop (once/turn)
      if (p.abilityName === 'Mark Markit' && p.hype >= MAX_HYPE) { p.juice += 1; p.trust -= 1; p.maxhype_streak += 1; }
      else if (p.abilityName === 'Mark Markit') p.maxhype_streak = 0;
      if (p.abilityName === 'Mark Markit' && p.maxhype_streak >= 3) {   // Too Loud to Fail — may Bribe to avert the SEC bump
        if (p.bribes > 0 && await this.decide(p, { kind: 'ability', ability: 'TooLoudAvert', cost: 'spend a Bribe to avert Global SEC +1 (Bribe = +2 Risk)' })) { this.spendBribe(p); this.log(`    Mark bribes to avert 'Too Loud to Fail'`); }
        else this.raise_global_sec(1, "Mark 'Too Loud to Fail'");
        p.maxhype_streak = 0;
      }
      if (p.abilityName === 'Claudia Numbers' && p.hype >= (this._cv('charClaudiaCooked', 0) || 4)) {   // Cooked — may Bribe to avert the -1 Trust (charClaudiaCooked: the Hype bar, default 4)
        if (p.bribes > 0 && await this.decide(p, { kind: 'ability', ability: 'CookedAvert', cost: 'spend a Bribe to keep your Trust (Bribe = +2 Risk)' })) { this.spendBribe(p); this.log(`    Claudia bribes to avert 'Cooked'`); }
        else p.trust -= 1;
      }

      // Offshore Shell Game: +1 Risk/turn while the flipped asset is held
      for (const t of p.lineup) if (t.mods.some(m => m.riskPerTurn && (m.turns === Infinity || m.turns > 0))) this.add_risk(p, 1, 'Offshore Shell Game upkeep');

      if (p._ringTurns > 0) p._ringTurns -= 1;   // Class Ring buff counts down (this turn + next)
      p._forcePassOn = 0;                         // The Safe debuff was only for this turn

      // BENCHMARK edition only: ending a turn deep in Risk feeds the Shadow meter (self-inflicted collapse)
      if (this.rules.shadowOnRisk && p.risk >= this.rules.shadowRiskThreshold - (this.rules.levels && this.floorOf(p) !== null ? 2 : 0))
        this.raise_shadow_sec(1, `${p.name} ended a turn at Risk ${p.risk} (Benchmark: Shadow +1)`);

      // BENCHMARK Tall Poppy (L3 rubber band): the conspicuous sole Juice leader draws scrutiny → +1 Risk
      if (this.rules.tallPoppy) {
        const field = this.alive_players(); let mx = -Infinity, second = -Infinity;
        for (const q of field) { if (q.juice > mx) { second = mx; mx = q.juice; } else if (q.juice > second) second = q.juice; }
        if (p.juice === mx && mx >= this.rules.tallPoppyAt && mx > second)
          this.add_risk(p, 1, `Tall Poppy (Benchmark): Juice ${mx} draws the eye`);
      }

      // 1112 SEC METER — LEAK (secLeak): end your turn in the Executive Lounge? You may leak to the press: +1 Risk, Global SEC +1
      if (this.rules.secLeak && p.in_lounge && !this.collapsed && await this.decide(p, { kind: 'leak' })) {
        this.add_risk(p, 1, 'leaked to the press'); this.raise_global_sec(1, `${p.name} LEAKED to the press`, p); }
      if (p.in_lounge) { p.lounge_streak += 1;
        const pin = this.rules.gBennyHeld ? (p._gStreak || 0) : p.lounge_streak;   // gBennyHeld (1113): the pin counts HELD hearings in a row — he has to survive the scrutiny
        if (p.abilityName === 'Benny Boye' && pin >= 3 && !this.collapsed) this.begin_collapse(`Benny Castle Doctrine (3 ${this.rules.gBennyHeld ? 'hearings held' : 'turns ended'} in Lounge)`); }
      else { p.lounge_streak = 0; p._stamped = false; }

      // STAMP THE BOOKS (faithful, pre-collapse): a Lounge resident holding the 2-Clean win shape must
      // PASS a Trust Check after a full turn before the win counts (rule sheet: "After 1 full turn, pass
      // a TRUST CHECK"). One attempt per qualifying turn-end; a fail carries the standard +1 Risk.
      if (this.rules.faithfulCards && !this.rules.gauntlet && p.in_lounge && !this.collapsed && !p._stamped &&
          this.victoryCleanCount(p) === 2 && p.lounge_streak >= 1) {
        if (await this.trust_check(p, undefined, 'stamp the books')) { p._stamped = true; this.log(`    ${p.name} STAMPS THE BOOKS (Trust Check passed) — victory pending`); }
      }

      // DURING COLLAPSE (print): "On collapse turn 1 each player MUST draw and resolve a SEC Card to end their turn (if any remain)"
      if (this.rules.collapseRounds && this.collapsed && this._cTurn != null && this._cRound === 1) await this._collapseSecDraw(p);

      p.tickMods();          // count down asset-modifier timers
      // 1113 tableRiskRound: the table-Risk trigger is read once a ROUND (at the end of the last seat's turn), not every turn
      if (!this.rules.tableRiskRound || (this.idx % this.order.length) === this.order.length - 1) this.check_table_risk();

      if (!this.rules.collapseRounds && this.collapsed && this.collapse_turns_left !== null && this.collapse_turns_left <= 2) {
        for (const q of this.alive_players()) if (q.in_lounge) {
          const under = (q.trust < 4 && q.hype < 8);
          if (under && q.bribes > 0) {
            // the printed choice. A human is asked; a bot takes the Bribe unless paying its +2 Risk
            // would burn it out, in which case it would rather roll. No RNG either way.
            const wouldBurn = this.rules.faithfulCards && (q.risk + 2) >= BURNOUT_RISK;
            let useBribe = !wouldBurn;
            if (q.isHuman) {
              const pick = await this.decide(q, { kind: 'chooseOr', title: 'Security is clearing the Lounge',
                a: `Spend a Bribe to stay${this.rules.faithfulCards ? ' (+2 Risk)' : ''}`, b: 'Take the Trust Check instead', bCls: 'no' });
              useBribe = (pick !== 'b');
            }
            if (useBribe) { this.spendBribe(q); continue; }
          }
          const pass_on = under ? 5 : 4;
          // Benchmark charAwareTrust: the eviction check honors effPassOn (Class Ring / The Safe) + a reroll
          // reaction (fail = booted to START, so no Risk penalty). Classic keeps the frozen raw roll.
          let r, survived;
          if (this.rules.charAwareTrust) { survived = await this.charTrustResolve(q, pass_on, null, false, 'stay in the Lounge · eviction', 'start'); }
          else { r = R.randint(1, 6); survived = r >= pass_on; }
          if (survived) { q.ff_survived_collapse_round += 1; continue; }
          // Vonda — Leaky Bucket: stay anyway by discarding an Asset AND passing a (fee-free) Trust Check
          const lbv2 = this._cv('charVonda', 3) >= 2;
          if (q.abilityName === 'Vonda Vouch' && (q.lineup.length || (lbv2 && q.juice >= 2)) &&
            await this.decide(q, { kind: 'ability', ability: 'LeakyBucket', cost: lbv2 ? 'discard an Asset OR pay 2 Juice + pass a Trust Check to STAY' : 'discard an Asset + pass a Trust Check to STAY' })) {
            const a = (lbv2 && q.juice >= 2) ? null : await this.pick_asset(q, q.lineup, 'leaky-bucket'); if (a) this._discard_asset(q, a); else if (lbv2) q.juice -= 2;
            if (await this.trust_check(q, undefined, 'stay in the Lounge · Leaky Bucket')) { q.ff_survived_collapse_round += 1; this.log(`    Vonda Leaky Bucket: discards ${a ? a.card.name : 'an Asset'}, passes — STAYS in the Lounge`); continue; }
          }
          q.in_lounge = false; q.pos = 'START'; q.lounge_streak = 0; this.log(`    COLLAPSE EVICTION: ${q.name} failed check${r !== undefined ? ` (rolled ${r})` : ''}, booted to START`); this.emit('evict', { player: q.name });
        }
      }
    }

    // collapse round 1: the forced SEC draw. "if any remain" = no reshuffle of the SEC discards.
    async _collapseSecDraw(p) {
      if (!p.alive || !this.decks.SEC.length) return;
      const c = this.decks.SEC.pop(); this._forget(c);
      this.log(`    collapse turn 1: ${p.name} must draw SEC: ${c.name}`);
      this.emit('draw', { player: p.name, deck: 'SEC', card: c.name, via: 'collapse turn 1' });
      if (this._v4Keep(c)) { p.hand.push(c); return; }
      if (p.sec_immunity > 0) { p.sec_immunity -= 1; this.log(`    ${p.name} uses SEC Immunity (ignores ${c.name})`); this.emit('secImmunity', { player: p.name, card: c.name, left: p.sec_immunity }); this.discards[this._discard_key(c)].push(c); return; }
      if (p.grace_immunity) { this.log(`    ${p.name} immune (Grace Period) — ignores ${c.name}`); this.discards[this._discard_key(c)].push(c); return; }
      await this.resolve_card(c, p, this.others_of(p)); this.after_sec_draw(c); this._discardLoose(c);
    }
    // faithfulCards: a resolved SEC card goes to its discard pile (it used to vanish, so the SEC deck slowly emptied)
    _discardLoose(c) { if (!this.rules.faithfulCards || !c || this.holderOf(c)) return; const pile = this.discards[this._discard_key(c)]; if (!pile.includes(c)) pile.push(c); }
    // the END of a collapse round. Rounds 2-3: "players under the Hype or Trust thresholds must use a Bribe or pass an Anders
    // Approved TRUST CHECK to stay in the EXECUTIVE LOUNGE. If failed, move to the START CIRCLE." Anyone still in the Lounge has
    // survived a Tower round during collapse (+1 Final Favor). After the last round: VICTORY POST-COLLAPSE (SPIRALING) = in the
    // Lounge with 2 Clean, having maintained that status for every collapse round; several -> Final Favor; none -> the books close.
    async _collapseRoundEnd(r) {
      this.log(`  *** end of collapse round ${r}/${this._cRounds} ***`);
      for (const q of this.alive_players()) {
        if (!q.in_lounge) { q._cLoungeRounds = 0; continue; }
        const under = q.trust < 4 && q.hype < 8;   // raidAll (Benchmark SEC): the raid checks EVERYONE in the Lounge — qualified pass on 4+, under on 5+
        let res = null;
        if (this.rules.gauntlet) { q._cLoungeRounds = (q._cLoungeRounds || 0) + 1; continue; }   // 1113: the per-turn hearing is the check (and scores the FF line)
        if (r >= 2 && (under || this.rules.raidAll)) { res = await this._evictionCheck(q, under ? 5 : 4); if (!res) { q._cLoungeRounds = 0; continue; } }
        // ffSurvive 'check' (Benchmark): the Final Favor line goes only to a resident who PASSED a raid check (a Bribe or no check = no line)
        if (this.rules.ffSurvive !== 'check' || res === 'passed') q.ff_survived_collapse_round += 1;
        q._cLoungeRounds = (q._cLoungeRounds || 0) + 1;
      }
      if (r < this._cRounds) return;
      this._endgameEnchilada();
      const won = this.alive_players().filter(q => q.in_lounge && q._cLoungeRounds >= this._cRounds && this.cleanOk(q));
      if (won.length) { this.winner = won.length === 1 ? won[0] : this.resolve_final_favor(won); this.end_reason = (this.end_reason || '') + ' (SPIRALING: held the Lounge + 2 Clean through the collapse)'; }
      else { this.winner = this.score_on_timeout(); this.end_reason = (this.end_reason || '') + ' (resolved on collapse timeout)'; }
      this.done = true;
    }
    // one under-threshold Lounge resident at an eviction: Bribe, or the Trust Check (5+), or Vonda's Leaky Bucket. true = stays.
    async _evictionCheck(q, passOn = 5) {
      if (q.bribes > 0 && (q.isHuman || passOn >= 5)) {   // a qualified bot (raidAll, 4+) rolls rather than burn a Bribe
        const wouldBurn = (q.risk + 2) >= BURNOUT_RISK; let useBribe = !wouldBurn;
        if (q.isHuman) { const pick = await this.decide(q, { kind: 'chooseOr', title: 'Security is clearing the Lounge', a: 'Spend a Bribe to stay (+2 Risk)', b: 'Take the Trust Check instead', bCls: 'no' }); useBribe = (pick !== 'b'); }
        if (useBribe) { this.spendBribe(q); this.log(`    ${q.name} bribes Security and stays`); return 'bribed'; }
      }
      let r, ok;
      if (this.rules.charAwareTrust) ok = await this.charTrustResolve(q, passOn, null, false, 'stay in the Lounge · eviction', 'start'); else { r = this.rng.randint(1, 6); ok = r >= passOn; }
      if (ok) return 'passed';
      if (q.abilityName === 'Vonda Vouch' && q.lineup.length && await this.decide(q, { kind: 'ability', ability: 'LeakyBucket', cost: 'discard an Asset + pass a Trust Check to STAY' })) {
        const a = await this.pick_asset(q, q.lineup, 'leaky-bucket'); if (a) this._discard_asset(q, a);
        if (await this.trust_check(q, undefined, 'stay in the Lounge · Leaky Bucket')) { this.log(`    Vonda Leaky Bucket: discards ${a ? a.card.name : 'an Asset'}, passes — STAYS in the Lounge`); return 'passed'; }
      }
      q.in_lounge = false; q.pos = 'START'; q.lounge_streak = 0; q._stamped = false;
      this.log(`    COLLAPSE EVICTION: ${q.name} failed the check${r !== undefined ? ` (rolled ${r})` : ''} — Security escorts them to the START CIRCLE`); this.emit('evict', { player: q.name });
      return false;
    }
    meets_victory(p) {
      if (!(p.in_lounge && this.cleanOk(p))) return false;
      if (this.collapsed) return this.rules.collapseRounds ? false : p.ff_survived_collapse_round >= 1;   // collapseRounds: judged at the END of the collapse (_collapseRoundEnd)
      if (this.rules.gauntlet) return (p._gStreak || 0) >= this.rules.gExit;   // 1113 MAKE IT OUT: gExit hearings in a row
      // faithful: pre-collapse win also requires the Books to be STAMPED (a passed Trust Check).
      return p.lounge_streak >= 1 && (!this.rules.faithfulCards || p._stamped);
    }
    // faithful: "The Last Enchilada — if this Asset is in your hand at Final Favor, lose -2 Trust."
    _endgameEnchilada() {
      if (!this.rules.faithfulCards || this._enchiladaDone) return; this._enchiladaDone = true;
      for (const q of this.alive_players()) if (q.hand.some(c => c.fx === 'MANUAL_LAST_ENCHILADA')) { q.trust -= 2; this.log(`    The Last Enchilada: ${q.name} still held it at Final Favor -> -2 Trust`); }
    }
    check_victory() {
      const q = this.alive_players().filter(p => this.meets_victory(p));
      if (!q.length) return null;
      this._endgameEnchilada();
      if (q.length === 1) return q[0];
      return this.resolve_final_favor(q);
    }
    // Final Favor lines BEYOND the printed checklist (Player.final_favor), as [label, value] rows — the UI ledger and the
    // game-over scoreboard read these so the number they show is the number that decides the game (1112 metric-drift fix).
    ffExtras(p) {
      const x = [];
      // BENCHMARK parity bonuses (edition knobs; all OFF in Classic).
      if (this.rules.stampScoresFF && this.victoryCleanCount(p) === 2 && p.clean_count() !== 2) x.push(['The Stamp scores 2 Clean', 1]);
      if (this.rules.hypeExitFF && p.ff_hype_exit) x.push(["Believer's exit (rode the bubble)", p.ff_hype_exit]);
      // Vonda v3 kit (charVonda 3): The Stamp vouches at the reckoning too: every 2 Dirty Assets in your Lineup = +1 Final Favor
      if (p.abilityName === 'Vonda Vouch' && this._cv('charVonda', 3) >= 3) { const n = Math.floor(p.lineup.filter(t => p.effDirty(t)).length / 2); if (n) x.push(['The Stamp vouches (2 Dirty = +1)', n]); }
      // LEVELS experiment: "made the Lounge" as a Final Favor line (levelsFF = points for having reached it)
      if (this.rules.levels && this.rules.levelsFF && p.peak_level >= 2) x.push(['Made the Lounge', this.rules.levelsFF]);
      return x;
    }
    ff(p) {
      // Accounting Whisper (Risk->0 if Shadow<6) feeds tie-break ordering via effRisk, not the FF total.
      return p.final_favor() + this.ffExtras(p).reduce((s, r) => s + r[1], 0);
    }
    resolve_final_favor(contenders) {
      const best = Math.max(...contenders.map(c => this.ff(c)));
      let top = contenders.filter(c => this.ff(c) === best);
      if (top.length === 1) return top[0];
      while (top.length > 1) {
        const rolls = new Map(top.map(c => [c, this.rng.randint(1, 6)]));
        const hi = Math.max(...rolls.values());
        for (const [c, r] of rolls) if (r < hi) this.add_risk(c, 1, 'Why Ask? roll-off loss');
        top = top.filter(c => rolls.get(c) === hi);
      }
      return top[0];
    }
    effRisk(p) { const active = this.rules.faithfulCards ? p.lineup.some(t => t.card.fx === 'MANUAL_ACCT_WHISPER' && !p.noEffect(t)) : p.acct_whisper; return (active && this.shadow_sec < 6) ? 0 : p.risk; }   // faithful: the Asset must STILL be in your Lineup at scoring
    score_on_timeout() {
      this._endgameEnchilada();
      const q = this.alive_players().filter(p => this.meets_victory(p));
      if (q.length) return this.resolve_final_favor(q);
      // Classic: highest [FF, Juice, -Risk] — but Juice-as-tiebreak rewards the RICHEST, which lets the
      // Juice-hoarder run away with collapses. BENCHMARK aligns the tiebreak with the design thesis
      // ("least-dirty-at-collapse is the real scoreboard"): the CLEANEST survivor wins — [FF, -Risk, Clean, Juice].
      // LEVELS levelsTieTier: on an FF tie the tower counts BEFORE Risk — how high you got (peak_level: 1 = the tiers,
      // 2 = the Lounge) outranks how clean you stayed. A/B lever for the loop-camper edge (docs/BENCHMARK-LEVELS.md).
      return this.alive_players().slice().sort((a, b) => {
        const ka = this.standingKey(a), kb = this.standingKey(b);
        for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i];
        return 0;
      })[0];
    }
    // The order the books close in when nobody met a victory condition (score_on_timeout sorts on it, highest first).
    // Pure: no RNG, no log. The UI reads it for IF IT FELL NOW (1124); ffOverride = the Final Favor the viewer can see.
    standingKey(p, ffOverride) {
      const ff = ffOverride != null ? ffOverride : this.ff(p);
      const tier = (this.rules.levels && this.rules.levelsTieTier) ? (p.peak_level >= this.rules.levelsTieTier ? p.peak_level : 0) : 0;
      const inL = this.rules.gReckon ? (p.in_lounge ? 100 : 0) + (this.rules.gReckon >= 2 ? (p._gHeld || 0) : 0) : 0;   // 1113 THE RECKONING: still in the Lounge outranks outside; gReckon 2: then the longest-held tenure
      return this.rules.cleanestSurvives
        ? [inL, ff, tier, -this.effRisk(p), this.victoryCleanCount(p), p.juice]
        : [ff, p.juice, -this.effRisk(p)];
    }

    // step ONE player's turn (async); returns the player who just acted (for the UI animator)
    async step() {
      if (this.done) return null;
      this.turn += 1;
      const p = this.players[this.order[this.idx % this.order.length]];
      this.activePlayer = p;
      this.log(`[Turn ${this.turn}] global_sec=${this.global_sec} shadow_sec=${this.shadow_sec} collapsed=${this.collapsed}`);
      this.emit('turn_start', { player: p.name, n: this.turn });
      // collapseRounds (print): "Collapse begins next turn" and "a collapsed game will end in 3 turns" — a collapse turn is a
      // full table ROUND (on collapse turn 1 EACH player draws an SEC card). Round 1 starts with the turn after the trigger.
      if (this.rules.collapseRounds && this.collapsed) {
        // collapseRounds 'turns' (Benchmark SEC — THE RAID): the SEC moves fast; a collapse "turn" is ONE player's turn (3 turns, not 3 rounds)
        if (this._cTurn == null) { this._cTurn = 0; this._cRounds = this.collapse_turns_left || 3; this._cN = this.rules.collapseRounds === 'turns' ? 1 : this.order.length; this.log(`  *** COLLAPSE: ${this._cRounds} round(s) of ${this._cN} turns ***`); }
        this._cTurn += 1; this._cRound = Math.ceil(this._cTurn / this._cN);
      }
      await this.take_turn(p);
      const w = this.check_victory();
      if (w) { this.winner = w; this.end_reason = this.end_reason || 'Victory conditions met'; this.done = true; }
      else if (this.collapsed && this.rules.collapseRounds) { if (this._cTurn != null && this._cTurn % this._cN === 0) await this._collapseRoundEnd(this._cRound); }
      else if (this.collapsed) {
        this.collapse_turns_left -= 1;
        if (this.collapse_turns_left <= 0) { this.winner = this.score_on_timeout(); this.end_reason = (this.end_reason || '') + ' (resolved on collapse timeout)'; this.done = true; }
      }
      if (this.done) this.emit('gameover', { winner: this.winner ? this.winner.name : null, reason: this.end_reason });
      else if (this.turn >= this.maxTurns) { this.winner = this.score_on_timeout(); this.end_reason = this.end_reason || 'max turns reached'; this.done = true; this.emit('gameover', { winner: this.winner ? this.winner.name : null, reason: this.end_reason }); }
      this.idx += 1;
      return p;
    }
    // run a whole game headlessly (bots only, or scripted agents)
    async run() { while (!this.done) await this.step(); return this.winner; }
  }

  global.makeRng = makeRng;
  global.ERSNGame = Game;
  global.ERSNPlayer = Player;
  global.ERSNBotAgent = BotAgent;
  global.ERSNCharacterAgent = CharacterAgent;
  global.ERSN_VERSION = VERSION;
  global.ERSN_EDITIONS = EDITIONS;
  global.ERSN_BENCHMARK_PLAY = BENCHMARK_PLAY;   // 1112 Benchmark (?b1113=0 in the browser)
  global.ERSN_BENCHMARK_LOUNGE = BENCHMARK_LOUNGE;   // 1113 Benchmark: THE LOUNGE GAUNTLET (web default)
  global.ERSN_TRACKS = TRACKS;                   // UI reads the loop (length / door / exits / deck per space) from here
  global.ERSN_FLOORS = FLOORS;                   // LEVELS knob: the tower's tiers (UI pawn spots read n/bands)
  global.ERSN_REACTS = REACTS;                   // UI reads this for the passive "⚡ can react" cue
  global.ERSN_BENCHMARK_TEXT = BENCHMARK_TEXT;
  global.ERSN_ASSET_FLOW_TEXT = ASSET_FLOW_TEXT;
  global.ERSN_CAMPER = CAMPER;
  global.ERSN_V4 = BENCH_V4; global.ERSN_V4_TEXT = BENCH_V4_TEXT;   // UI + docs: the v4 deck rewrite (benchmarkDeck:'v4')                    // UI: on-card text for the CAMPER rewrites (camperCards bitmask)   // UI: on-card text for the ASSET FLOW rewrite (assetFlow knob)
  global.ERSN_LEVELS_TEXT = LEVELS_TEXT;
  global.ERSN_LOUNGE_TEXT = LOUNGE_TEXT;         // UI: 1113 gauntlet card text (null = printed/v4 text + "a HEARING counts as a Trust Check")         // UI: on-card text for the LEVELS tower riders   // UI shows these on-card in Benchmark edition
  if (typeof module !== 'undefined' && module.exports) module.exports = { makeRng, Game, Player, BotAgent, CharacterAgent, VERSION, EDITIONS, BENCHMARK_PLAY, BENCHMARK_LOUNGE, TRACKS, FLOORS, BENCHMARK_FX, BENCHMARK_TEXT };
})(typeof window !== 'undefined' ? window : globalThis);
