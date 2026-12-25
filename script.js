/*
  CHARTLESS: learn a route once, then drive it from memory.

  How this file is organised:
    1. Settings        numbers you can tune after a test drive
    2. Saved data      places and scores kept in this browser
    3. Geometry        distances, directions, finding your spot on a route
    4. Scoring         turns a recorded trip into points out of 100
    5. Directions      asks a free routing server for the way there
    6. Captain         Blackbeard's voice and the "Blackbeard, help" commands
    7. Running a trip  what happens each time a new GPS point arrives
    8. Simulated trips a pretend traveller, always labelled as simulated
    9. Screens         home, plan, place, ready, run and result
*/

"use strict";

/* ==================== 1. SETTINGS ==================== */

const ARRIVE_METRES = 50;        // this close to the destination counts as arrived
const ON_ROUTE_METRES = 30;      // this close to the learned route counts as on course
const DRIFT_ALERT_METRES = 45;   // fade runs: speak up when this far off
const LOST_ALERT_METRES = 150;   // recall runs: offer help when this far off
const START_METRES = 300;        // how near the start you must be to begin
const DETOUR_ALLOWANCE = 1.1;    // another way still counts if it is up to 10% longer
const MASTERY_SCORE = 80;        // a "Captain" score
const MASTERY_RUNS = 3;          // Captain recall runs needed to master a place
const REVISIT_DAYS = 7;          // suggest a revisit after this many days
const PARKED_SECONDS = 12;       // standing still this long after arriving means parked

const SIM_METRES_PER_SECOND = { car: 12, bike: 5, foot: 1.4 };

// The help fades from one kind of run to the next.
const RUN_KINDS = {
  learn:  { name: "Learn run",       about: "The captain gives full directions by voice." },
  turns:  { name: "Turns only",      about: "The captain speaks once at each turn, using your landmarks." },
  drift:  { name: "Drift only",      about: "The captain speaks only if you leave the route." },
  recall: { name: "From memory",     about: "Silence. Only a call for help, or getting very lost, wakes the captain." },
};

/* ==================== 2. SAVED DATA ==================== */

const STORAGE_KEY = "chartless.v1";
let places = loadPlaces();

function loadPlaces() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || [];
  } catch (error) {
    console.warn("Could not read saved places:", error);
    return [];
  }
}

// Returns true if the save worked. Storage can be full or switched off.
function savePlaces() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(places));
    return true;
  } catch (error) {
    console.warn("Could not save:", error);
    return false;
  }
}

// Simulated runs on a real place are for show, so they never count as progress.
function countedRuns(place) {
  return place.runs.filter((run) => run.simulated === place.simulated);
}

function captainRuns(place) {
  return countedRuns(place).filter((run) => run.kind === "recall" && run.score >= MASTERY_SCORE).length;
}

function isMastered(place) {
  return captainRuns(place) >= MASTERY_RUNS;
}

// Learn -> turns only -> drift only -> from memory.
function suggestedKind(place) {
  const finished = (kind) => countedRuns(place).some((run) => run.kind === kind && run.arrived);
  if (finished("recall")) return "recall";
  if (!finished("turns")) return "turns";
  if (!finished("drift")) return "drift";
  return "recall";
}

/* ==================== 3. GEOMETRY ==================== */
// A point is [latitude, longitude]. A path is a list of points.

const METRES_PER_DEGREE = 111320;
const toRadians = (degrees) => (degrees * Math.PI) / 180;

// Position of b as metres east (x) and north (y) of a. Accurate enough within a city.
function offset(a, b) {
  return {
    x: (b[1] - a[1]) * METRES_PER_DEGREE * Math.cos(toRadians(a[0])),
    y: (b[0] - a[0]) * METRES_PER_DEGREE,
  };
}

function distance(a, b) {
  const { x, y } = offset(a, b);
  return Math.hypot(x, y);
}

// Compass direction from a to b: 0 is north, 90 is east.
function bearing(a, b) {
  const { x, y } = offset(a, b);
  return (Math.atan2(x, y) * 180) / Math.PI;
}

// How far you turn from one bearing to another: negative is left, positive is right.
function turnAngle(from, to) {
  return ((to - from + 540) % 360) - 180;
}

function movePoint(point, direction, metres) {
  const angle = toRadians(direction);
  return [
    point[0] + (metres * Math.cos(angle)) / METRES_PER_DEGREE,
    point[1] + (metres * Math.sin(angle)) / (METRES_PER_DEGREE * Math.cos(toRadians(point[0]))),
  ];
}

// A "track" is a path plus the distance travelled at each of its points.
function makeTrack(points) {
  const along = [0];
  for (let i = 1; i < points.length; i++) {
    along.push(along[i - 1] + distance(points[i - 1], points[i]));
  }
  return { points, along, length: along[along.length - 1] };
}

function pointAt(track, metres) {
  const { points, along } = track;
  if (metres <= 0) return points[0];
  for (let i = 1; i < points.length; i++) {
    if (along[i] >= metres) {
      const share = (metres - along[i - 1]) / (along[i] - along[i - 1] || 1);
      return [
        points[i - 1][0] + (points[i][0] - points[i - 1][0]) * share,
        points[i - 1][1] + (points[i][1] - points[i - 1][1]) * share,
      ];
    }
  }
  return points[points.length - 1];
}

// Find where `point` sits on the track.
// `expected` is roughly how far along we should be. We look near there first, so a
// route that crosses or doubles back on itself doesn't confuse us.
function locate(track, point, expected) {
  const nearby = search(expected - 150, expected + 400);
  if (nearby && nearby.off <= ON_ROUTE_METRES) return nearby;
  return search(-Infinity, Infinity);

  function search(from, to) {
    let best = null;
    for (let i = 1; i < track.points.length; i++) {
      if (track.along[i] < from || track.along[i - 1] > to) continue;
      const a = offset(point, track.points[i - 1]);
      const b = offset(point, track.points[i]);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lengthSquared = dx * dx + dy * dy;
      // Closest spot on this piece of the route: 0 is its start, 1 is its end.
      const share = lengthSquared
        ? Math.min(1, Math.max(0, -(a.x * dx + a.y * dy) / lengthSquared))
        : 0;
      const off = Math.hypot(a.x + dx * share, a.y + dy * share);
      const at = track.along[i - 1] + (track.along[i] - track.along[i - 1]) * share;
      const cost = off + 0.05 * Math.abs(at - expected);
      if (!best || cost < best.cost) best = { at, off, cost };
    }
    return best;
  }
}

// Match every point of a trip to the learned route.
function matchPath(track, path) {
  let expected = 0;
  return path.map((point) => {
    const match = locate(track, point, expected);
    if (match.off <= ON_ROUTE_METRES) expected = match.at;
    return match;
  });
}

// Find turns from the shape of the path alone, for when we have no directions.
function findTurns(track) {
  const turns = [];
  for (let at = 30; at < track.length - 30; at += 10) {
    const here = pointAt(track, at);
    const angle = turnAngle(
      bearing(pointAt(track, at - 30), here),
      bearing(here, pointAt(track, at + 30))
    );
    if (Math.abs(angle) < 45) continue;
    const previous = turns[turns.length - 1];
    if (previous && at - previous.at < 60) {
      // Same corner: keep the sharpest spot.
      if (Math.abs(angle) > Math.abs(previous.angle)) Object.assign(previous, { at, angle });
    } else {
      turns.push({ at, angle });
    }
  }
  return turns.map((turn) => ({
    at: turn.at,
    text: turn.angle < 0 ? "turn left" : "turn right",
    landmark: "",
  }));
}

/* ==================== 4. SCORING ==================== */
// No AI here: the same trip always earns the same score.

function scoreRun(track, path, matches, arrived, rescues) {
  let travelled = 0;      // total metres moved
  let onCourse = 0;       // metres on the route, or on a fair alternative
  let counted = 0;        // metres moved since first joining the route
  let furthest = 0;       // how far along the route we got
  let last = null;        // where we were last on the route
  let away = 0;           // metres moved since leaving the route
  const wrongTurns = [];

  // Leaving the route and rejoining it further ahead is fair if it wasn't much
  // longer. Coming back to where you left is a wrong turn.
  // The extra 40 m forgives GPS wobble.
  const isFair = (skipped) => away <= Math.max(skipped * DETOUR_ALLOWANCE, skipped + 40);

  for (let i = 0; i < path.length; i++) {
    const step = i > 0 ? distance(path[i - 1], path[i]) : 0;
    travelled += step;
    if (last !== null) counted += step;

    if (matches[i].off <= ON_ROUTE_METRES) {
      if (away > 0) {
        away += step;
        if (isFair(matches[i].at - last)) onCourse += away;
        else wrongTurns.push(last);
        away = 0;
      } else if (last !== null) {
        onCourse += step;
      }
      last = matches[i].at;
      furthest = Math.max(furthest, last);
    } else if (last !== null) {
      away += step;
    }
  }

  // The trip ended while off the route.
  if (away > 0) {
    if (arrived && isFair(track.length - last)) onCourse += away;
    else if (away > 100) wrongTurns.push(last);
  }

  const progress = arrived ? 1 : Math.min(1, furthest / track.length);
  const share = counted > 0 ? onCourse / counted : 0;
  const ratio = travelled / track.length;

  // If you didn't arrive, you earn these points only for the part you covered.
  const points = {
    arrived: arrived ? 40 : 0,
    course: Math.round(25 * share * progress),
    turns: Math.round(Math.max(0, 15 - 5 * wrongTurns.length) * progress),
    distance: arrived ? Math.round(Math.min(10, Math.max(0, 10 - (ratio - DETOUR_ALLOWANCE) * 20))) : 0,
    rescues: Math.round(Math.max(0, 10 - 5 * rescues) * progress),
  };
  const total = Object.values(points).reduce((sum, value) => sum + value, 0);

  return { total, points, wrongTurns, share, ratio, progress };
}

function rankFor(score) {
  if (score >= MASTERY_SCORE) return "Captain";
  if (score >= 50) return "Navigator";
  return "Deckhand";
}

/* ==================== 5. DIRECTIONS ==================== */
// Uses the free OSRM server run by FOSSGIS. No key needed, at most one request a second.

async function getDirections(start, end, mode) {
  const coordinates = `${start[1]},${start[0]};${end[1]},${end[0]}`;
  const url = `https://routing.openstreetmap.de/routed-${mode}/route/v1/driving/${coordinates}` +
    "?overview=full&geometries=geojson&steps=true";

  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Routing server answered ${response.status}`);
  const data = await response.json();
  if (!data.routes || !data.routes.length) throw new Error("No route found");

  const route = data.routes[0];
  const track = makeTrack(route.geometry.coordinates.map(([lon, lat]) => [lat, lon]));
  if (track.length < 150) throw new Error("Too short");

  const steps = route.legs.flatMap((leg) => leg.steps);
  const turns = [];
  let soFar = 0;
  for (const step of steps) {
    const text = describeStep(step);
    if (text) {
      const [lon, lat] = step.maneuver.location;
      turns.push({ at: locate(track, [lat, lon], soFar).at, text, landmark: "" });
    }
    soFar += step.distance;
  }
  return { track, turns, firstRoad: steps[0].name || "" };
}

// Turn one routing step into words. Returns "" for steps that need no action.
function describeStep(step) {
  const { type, modifier = "", exit } = step.maneuver;
  const road = step.name ? ` onto ${step.name}` : "";
  const side = modifier.includes("left") ? "left" : "right";

  if (["depart", "arrive", "new name", "notification", "exit roundabout", "exit rotary"].includes(type)) return "";
  if (type === "roundabout" || type === "rotary") {
    return exit ? `at the roundabout, take exit ${exit}${road}` : `go into the roundabout${road}`;
  }
  if (modifier === "straight" || modifier === "") return "";
  if (modifier === "uturn") return `make a U-turn${road}`;
  if (type === "fork") return `keep ${side}${road}`;
  if (type === "merge") return `merge ${side}${road}`;
  if (type === "on ramp" || type === "off ramp") return `take the ramp on the ${side}${road}`;
  if (modifier.startsWith("slight")) return `bear ${side}${road}`;
  if (modifier.startsWith("sharp")) return `turn sharp ${side}${road}`;
  return `turn ${side}${road}`;
}

/* ==================== 6. THE CAPTAIN ==================== */

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let recogniser = null;
let quietUntil = 0;        // ignore the microphone while the captain talks
let awakeUntil = 0;        // after hearing "Blackbeard", accept a command for a few seconds

function say(text) {
  $("run-caption").textContent = text;
  if (!("speechSynthesis" in window)) return;

  speechSynthesis.cancel();
  const speech = new SpeechSynthesisUtterance(text);
  speech.lang = "en-GB";
  speech.pitch = 0.6;      // low and gravelly
  speech.rate = 0.95;
  quietUntil = Date.now() + 1500 + text.length * 80;
  speech.onend = () => { quietUntil = Date.now() + 400; };
  speechSynthesis.speak(speech);
}

function startListening() {
  if (!Recognition) return;
  const mine = new Recognition();
  recogniser = mine;
  mine.continuous = true;
  mine.lang = "en-US";

  mine.onresult = (event) => {
    if (Date.now() < quietUntil) return;
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) hear(event.results[i][0].transcript);
    }
  };
  mine.onerror = (event) => {
    if (event.error === "not-allowed" || event.error === "service-not-allowed") {
      stopListening();
      $("run-caption").textContent = "Voice commands are off because the microphone is blocked. A passenger can use the button.";
    }
  };
  // Browsers stop listening after a silence, so start again.
  mine.onend = () => {
    setTimeout(() => {
      if (recogniser !== mine) return;
      try { mine.start(); } catch (error) { console.warn("Could not restart listening:", error); }
    }, 500);
  };
  mine.start();
}

function stopListening() {
  const old = recogniser;
  recogniser = null;
  if (old) old.stop();
}

// Simple keyword matching. This is where an AI captain could plug in later.
function hear(words) {
  if (!trip) return;
  const text = words.toLowerCase();
  const named = /black\s?beard/.test(text);
  if (!named && Date.now() > awakeUntil) return;
  awakeUntil = 0;

  if (/help|lost|where|next/.test(text)) {
    giveHelp();
  } else if (/close|far|long|near/.test(text)) {
    say(distanceLeft());
  } else if (/end|stop|parked|finish/.test(text)) {
    finishTrip();
  } else if (named) {
    awakeUntil = Date.now() + 8000;
    say("Aye? Say help, how far, or end the run.");
  }
}

function distanceLeft() {
  if (!trip.track) return `About ${spokenDistance(distance(trip.position, trip.destination))} in a straight line.`;
  return `About ${spokenDistance(trip.track.length - trip.progress)} to go.`;
}

function spokenDistance(metres) {
  if (metres >= 950) {
    const km = (metres / 1000).toFixed(1).replace(".0", "");
    return `${km} ${km === "1" ? "kilometre" : "kilometres"}`;
  }
  return `${Math.max(10, metres >= 100 ? Math.round(metres / 50) * 50 : Math.round(metres / 10) * 10)} metres`;
}

/* ==================== 7. RUNNING A TRIP ==================== */

let trip = null;       // the run happening now, or null
let gpsWatch = null;
let wakeLock = null;

// plan = { kind, place, name, mode, destination, track, turns, firstRoad, simulated }
function beginTrip(plan) {
  trip = {
    ...plan,
    path: [],              // where we went
    progress: 0,           // metres along the route
    position: null,
    speed: 0,
    lastTime: 0,
    lastMoved: Date.now(),
    rescues: 0,
    gaps: 0,               // times the GPS dropped out
    offCount: 0,           // points in a row spent off the route
    alerted: false,
    spoken: {},            // which turns have been announced
    rerouted: false,
    lastReroute: 0,
    arrived: false,
  };
  document.body.classList.add("running");
  showScreen("run");
  $("run-sim-label").hidden = !plan.simulated;
  $("run-title").textContent = plan.simulated ? RUN_KINDS[plan.kind].name : "Eyes on the road";
  $("run-message").textContent = plan.simulated
    ? "This is a computer moving along the map, not a real trip."
    : "Blackbeard is with you. There's nothing to see here.";
  $("run-end").textContent = plan.simulated ? "End the simulation" : "I've parked, end the run";
  // Real trips never show a map: the whole point is to keep your eyes up.
  $("run-map").hidden = !plan.simulated;
  if (plan.simulated) drawRunMap();

  if (plan.kind === "learn" && plan.track) {
    const compass = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
    const heading = bearing(plan.track.points[0], pointAt(plan.track, 40));
    const direction = compass[Math.round(((heading + 360) % 360) / 45) % 8];
    say(`Set off heading ${direction}${plan.firstRoad ? ` on ${plan.firstRoad}` : ""}.`);
  } else if (plan.kind === "learn") {
    say("I have no directions, so follow a passenger's. I'll record the way.");
  } else {
    say({
      turns: "I'll speak only at the turns.",
      drift: "I'll speak only if ye drift off course.",
      recall: "Ye have the helm. If ye need me, say my name and ask for help.",
    }[plan.kind]);
  }
}

// Called for every new position, from the real GPS or the simulator.
function onPosition(point, accuracy, time) {
  if (!trip || accuracy > 50) return;        // ignore very blurry GPS readings

  const previous = trip.path[trip.path.length - 1];
  if (previous) {
    const step = distance(previous, point);
    // Standing still, GPS wobbles by a few metres. Skip those tiny moves.
    if (step < Math.max(5, Math.min(15, accuracy / 2))) return;
    const seconds = Math.max(0.1, (time - trip.lastTime) / 1000);
    trip.speed = step / seconds;
    if (step > 200 && !trip.arrived) trip.gaps++;
    trip.heading = bearing(previous, point);
  }
  trip.lastTime = time;
  trip.position = point;
  if (!previous || distance(trip.movedFrom, point) > 15) {
    trip.movedFrom = point;
    trip.lastMoved = Date.now();
  }
  if (trip.arrived) return;                  // just waiting for you to park

  trip.path.push(point);
  if (trip.track) {
    const match = locate(trip.track, point, trip.progress);
    trip.off = match.off;
    if (match.off <= ON_ROUTE_METRES) trip.progress = match.at;
    guide();
  }
  if (trip.simulated) updateRunMap();
  checkArrival();
}

// Decide what, if anything, the captain says now.
function guide() {
  if (trip.off <= ON_ROUTE_METRES) {
    trip.offCount = 0;
    trip.alerted = false;
    if (trip.kind === "learn" || trip.kind === "turns") announceTurns();
    return;
  }

  // Off the route. Wait for 3 points in a row, in case it's only a GPS wobble.
  const limit = trip.kind === "recall" ? LOST_ALERT_METRES : DRIFT_ALERT_METRES;
  if (trip.off < limit) return;
  trip.offCount++;
  if (trip.offCount < 3) return;

  if (trip.kind === "learn") {
    reroute();
  } else if (!trip.alerted) {
    trip.alerted = true;
    say(trip.kind === "recall"
      ? "Ye be a long way off course. Say Blackbeard, help, if ye want me."
      : `Off course. ${wayBack()}`);
  }
}

function announceTurns() {
  const index = trip.turns.findIndex((turn) => turn.at > trip.progress);
  if (index < 0) return;
  const turn = trip.turns[index];
  const ahead = turn.at - trip.progress;
  // The faster you go, the earlier the captain speaks.
  const nowDistance = Math.min(150, Math.max(30, trip.speed * 5));
  const earlyDistance = Math.min(400, Math.max(80, trip.speed * 18));

  if (ahead <= nowDistance && trip.spoken[index] !== "now") {
    trip.spoken[index] = "now";
    say(turnWords(turn));
  } else if (trip.kind === "learn" && ahead <= earlyDistance && ahead > nowDistance * 1.5 && !trip.spoken[index]) {
    trip.spoken[index] = "early";
    say(`In ${spokenDistance(ahead)}, ${turn.text}.`);
  }
}

function turnWords(turn) {
  const words = turn.landmark ? `By ${turn.landmark}, ${turn.text}.` : `${turn.text}.`;
  return words[0].toUpperCase() + words.slice(1);
}

function wayBack() {
  const back = pointAt(trip.track, locate(trip.track, trip.position, trip.progress).at);
  const angle = turnAngle(trip.heading || 0, bearing(trip.position, back));
  let side = "behind ye";
  if (Math.abs(angle) < 45) side = "ahead";
  else if (Math.abs(angle) < 135) side = angle < 0 ? "to your left" : "to your right";
  return `The route is ${spokenDistance(distance(trip.position, back))} ${side}. Turn only when it's safe.`;
}

function giveHelp() {
  if (!trip || trip.arrived) return;
  if (!trip.position) return say("I don't have your position yet.");
  if (!trip.track) return say("I have no directions on this run. I'm only recording the way.");
  if (trip.kind !== "learn") trip.rescues++;
  if (trip.off > ON_ROUTE_METRES) return say(wayBack());

  const turn = trip.turns.find((item) => item.at > trip.progress);
  if (!turn) return say(`No more turns. ${distanceLeft()}`);
  say(`In ${spokenDistance(turn.at - trip.progress)}: ${turnWords(turn)}`);
}

// Learn runs only: you left the planned route, so ask for new directions.
async function reroute() {
  if (Date.now() - trip.lastReroute < 15000) return;
  const current = trip;
  current.lastReroute = Date.now();
  say("New course coming. Keep going for now.");
  try {
    const fresh = await getDirections(current.position, current.destination, current.mode);
    if (trip !== current || current.arrived) return;
    Object.assign(current, { track: fresh.track, turns: fresh.turns, progress: 0, spoken: {}, offCount: 0, rerouted: true });
    guide();
  } catch (error) {
    console.warn("Reroute failed:", error);
    if (trip === current) say("I couldn't get new directions. Head back to the route when it's safe.");
  }
}

function checkArrival() {
  if (distance(trip.position, trip.destination) > ARRIVE_METRES) return;
  // On a loop, the start can be close to the end. Make sure we actually travelled.
  if (trip.track && makeTrack(trip.path).length < trip.track.length / 2 && !trip.rerouted) return;

  trip.arrived = true;
  trip.lastMoved = Date.now();
  if (trip.simulated) {
    say("Land ho! Ye have arrived.");
    stopSimulator();
    const current = trip;
    setTimeout(() => { if (trip === current) finishTrip(); }, 2500);
  } else {
    say("Land ho! Ye have arrived. Park somewhere safe and I'll tell ye how ye did.");
  }
}

// Once arrived, wait until you have stopped moving before giving the score.
setInterval(() => {
  if (trip && trip.arrived && !trip.simulated && Date.now() - trip.lastMoved > PARKED_SECONDS * 1000) finishTrip();
}, 1000);

function finishTrip() {
  if (!trip) return;
  const done = trip;
  trip = null;
  stopSimulator();
  stopListening();
  stopGps();
  document.body.classList.remove("running");

  const path = done.path.map((point) => point.map((value) => Number(value.toFixed(5))));
  if (done.kind === "learn") finishLearnRun(done, path);
  else finishScoredRun(done, path);
}

function finishLearnRun(done, path) {
  if (!done.arrived || path.length < 2) {
    showScreen("result");
    showResultHeader("Course not finished", done.simulated);
    $("result-debrief").textContent =
      "Ye stopped before the destination, so this place stays locked. Try the learn run again.";
    $("result-map").hidden = true;
    $("result-done").onclick = () => showHome();
    say("Ye stopped early, so this place stays locked.");
    return;
  }

  // Recording stops on arrival, about 50 m early, so finish the line at the destination.
  path.push(done.destination);

  // Keep the turns from the directions if we followed them.
  // If we wandered, work the turns out from the path we really took.
  const track = makeTrack(path);
  let turns = findTurns(track);
  if (done.track && !done.rerouted) {
    let expected = 0;
    turns = done.turns.map((turn) => {
      expected = locate(track, pointAt(done.track, turn.at), expected || turn.at).at;
      return { ...turn, at: expected };
    });
  }

  const place = {
    id: String(Date.now()),
    name: done.name,
    mode: done.mode,
    simulated: done.simulated,
    destination: done.destination,
    route: path,
    turns,
    learnedAt: Date.now(),
    runs: [],
  };
  places.push(place);
  const saved = savePlaces();

  showScreen("result");
  showResultHeader(`${place.name} unlocked`, place.simulated);
  $("result-debrief").textContent = saved
    ? `The course is ${spokenDistance(track.length)} with ${turns.length} ${turns.length === 1 ? "turn" : "turns"}. ` +
      "Next, write down a landmark for each turn while ye still remember it."
    : "The place is unlocked, but this browser's storage is full or blocked, so it will be lost when ye close the page.";
  drawResultMap(place, null);
  $("result-done").onclick = () => showPlace(place);
  say(`${place.name} is on your map, matey.`);
}

function finishScoredRun(done, path) {
  const place = done.place;
  if (path.length < 2) {      // nothing recorded, so there is nothing to score
    showPlace(place);
    return;
  }
  const result = scoreRun(done.track, path, matchPath(done.track, path), done.arrived, done.rescues);
  const run = {
    kind: done.kind,
    date: Date.now(),
    simulated: done.simulated,
    arrived: done.arrived,
    rescues: done.rescues,
    gaps: done.gaps,
    score: result.total,
    path,
  };
  const wasMastered = isMastered(place);
  place.runs.push(run);
  // Old paths take up space, so keep only the newest five for replay.
  place.runs.slice(0, -5).forEach((old) => { delete old.path; });
  savePlaces();

  showResult(place, run);
  const mastered = !wasMastered && isMastered(place) ? ` ${place.name} is mastered. The treasure is yours!` : "";
  say(`${result.total} points. ${rankFor(result.total)}. ${debrief(place, run, result)}${mastered}`);
}

// A short spoken review, built from the score.
function debrief(place, run, result) {
  const parts = [];
  if (!run.arrived) {
    parts.push(`Ye covered ${Math.round(result.progress * 100)} percent of the way.`);
  } else if (!result.wrongTurns.length && !run.rescues) {
    parts.push("Straight there, with no wrong turns and no help.");
  } else {
    parts.push("Ye made it.");
  }
  if (result.wrongTurns.length) {
    const spot = result.wrongTurns[0];
    const turn = [...place.turns].sort((a, b) => Math.abs(a.at - spot) - Math.abs(b.at - spot))[0];
    if (turn && Math.abs(turn.at - spot) < 150) parts.push(`The one to remember: ${turnWords(turn)}`);
    else parts.push(`Ye left the route ${spokenDistance(spot)} from the start.`);
  }
  if (run.rescues) parts.push(`Ye called for help ${run.rescues === 1 ? "once" : `${run.rescues} times`}.`);
  return parts.join(" ");
}

/* ---------- Real GPS ---------- */

function currentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("This browser can't share its location."));
    navigator.geolocation.getCurrentPosition(
      (position) => resolve([position.coords.latitude, position.coords.longitude]),
      (error) => reject(new Error(gpsMessage(error))),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
    );
  });
}

function gpsMessage(error) {
  if (!window.isSecureContext) return "Location only works on an https:// address or on localhost.";
  if (error.code === 1) return "Location is blocked. Allow it for this site in your browser settings, then try again.";
  return "Couldn't find your location. Go outside or near a window, then try again.";
}

function startGps() {
  gpsWatch = navigator.geolocation.watchPosition(
    (position) => onPosition(
      [position.coords.latitude, position.coords.longitude],
      position.coords.accuracy,
      position.timestamp
    ),
    (error) => { $("run-caption").textContent = gpsMessage(error); },
    { enableHighAccuracy: true, maximumAge: 0 }
  );
  keepAwake();
}

function stopGps() {
  if (gpsWatch !== null) navigator.geolocation.clearWatch(gpsWatch);
  gpsWatch = null;
  if (wakeLock) wakeLock.release();
  wakeLock = null;
}

// Web pages lose GPS when the phone locks, so ask the phone to stay awake.
async function keepAwake() {
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (gpsWatch === null) lock.release();   // the run ended while we were asking
    else wakeLock = lock;
  } catch (error) {
    $("run-message").textContent = "This phone may go to sleep. Turn off auto-lock before ye set off.";
  }
}
document.addEventListener("visibilitychange", () => {
  if (gpsWatch !== null && document.visibilityState === "visible") keepAwake();
});

/* ==================== 8. SIMULATED TRIPS ==================== */

let simulator = null;

function startSimulator(points, mode, timesFaster) {
  const track = makeTrack(points);
  const speed = SIM_METRES_PER_SECOND[mode] * timesFaster;
  const begin = Date.now();
  let sent = 0;                 // metres already reported

  simulator = setInterval(() => {
    const target = Math.min(track.length, ((Date.now() - begin) / 1000) * speed);
    // Report a point every 10 m, with a little wobble like a real GPS.
    while (trip && !trip.arrived && sent <= target) {
      const wobble = () => (Math.random() - 0.5) * 3;
      const point = movePoint(movePoint(pointAt(track, sent), 0, wobble()), 90, wobble());
      onPosition(point, 5, begin + (sent / speed) * 1000);
      sent += 10;
    }
    if (trip && !trip.arrived && sent > track.length) finishTrip();
  }, 100);
}

function stopSimulator() {
  clearInterval(simulator);
  simulator = null;
}

// Copy of the route where the traveller misses the sharpest turn, carries straight
// on for 160 m, then comes back.
function withMissedTurn(track, turns) {
  const inside = turns.filter((turn) => turn.at > 60 && turn.at < track.length - 100);
  const sharpness = (turn) => Math.abs(turnAngle(
    bearing(pointAt(track, turn.at - 40), pointAt(track, turn.at - 5)),
    bearing(pointAt(track, turn.at + 5), pointAt(track, turn.at + 40))
  ));
  const missed = inside.sort((a, b) => sharpness(b) - sharpness(a))[0];
  const at = missed ? missed.at : track.length / 2;
  const corner = pointAt(track, at);
  // With no turn to miss, wander off sideways instead.
  const heading = bearing(pointAt(track, at - 40), pointAt(track, at - 5)) + (missed ? 0 : 90);

  return [
    ...track.points.filter((_, i) => track.along[i] < at),
    corner,
    movePoint(corner, heading, 160),
    corner,
    ...track.points.filter((_, i) => track.along[i] > at),
  ];
}

/* ==================== 9. SCREENS ==================== */

const $ = (id) => document.getElementById(id);
const SCREENS = ["home", "plan", "place", "ready", "run", "result"];

function showScreen(name) {
  stopReplay();
  SCREENS.forEach((screen) => { $(`screen-${screen}`).hidden = screen !== name; });
  window.scrollTo(0, 0);
}

function showError(id, message) {
  $(id).textContent = message;
  $(id).hidden = !message;
}

/* ---------- Maps ---------- */

const maps = {};

// Make a map the first time it's needed, and clear old drawings after that.
function getMap(id) {
  if (!window.L) {
    $(id).textContent = "The map couldn't load. Check your internet connection and refresh.";
    return null;
  }
  if (!maps[id]) {
    const map = L.map(id).setView([20, 10], 2);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors | ' +
        'Routes: <a href="https://routing.openstreetmap.de/about.html">FOSSGIS OSRM</a> | ' +
        '<a href="https://www.openstreetmap.org/fixthemap">Fix the map</a>',
    }).addTo(map);
    maps[id] = { map, layer: L.layerGroup().addTo(map) };
  }
  maps[id].layer.clearLayers();
  maps[id].map.invalidateSize();     // the map was hidden, so let it measure itself again
  return maps[id];
}

function pin(point, symbol, label, className = "") {
  return L.marker(point, {
    icon: L.divIcon({ className: `pin ${className}`, html: symbol, iconSize: [30, 30] }),
    title: label,
    alt: label,
  });
}

const cssColour = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const learnedLine = (points) => L.polyline(points, { color: cssColour("--sea"), weight: 8, opacity: 0.6 });
const runLine = (points) => L.polyline(points, { color: cssColour("--red"), weight: 4 });

/* ---------- Home ---------- */

function showHome() {
  showScreen("home");
  $("no-places").hidden = places.length > 0;
  $("place-list").replaceChildren(...places.map((place) =>
    listButton(place.name, placeSummary(place), isMastered(place) ? "Mastered" : "", () => showPlace(place))
  ));

  const home = getMap("home-map");
  if (!home || !places.length) return;
  places.forEach((place) => {
    pin(place.destination, isMastered(place) ? "★" : "✕", place.name)
      .on("click", () => showPlace(place))
      .addTo(home.layer);
  });
  home.map.fitBounds(places.map((place) => place.destination), { padding: [40, 40], maxZoom: 14 });
}

function listButton(title, detail, right, onClick) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  const left = document.createElement("span");
  const strong = document.createElement("strong");
  const small = document.createElement("small");
  const end = document.createElement("span");
  strong.textContent = title;       // textContent keeps typed names from running as code
  small.textContent = detail;
  end.textContent = right;
  left.append(strong, small);
  button.append(left, end);
  button.onclick = onClick;
  item.append(button);
  return item;
}

function placeSummary(place) {
  const runs = countedRuns(place);
  const lastVisit = runs.length ? runs[runs.length - 1].date : place.learnedAt;
  const days = Math.floor((Date.now() - lastVisit) / 86400000);
  const text = days >= REVISIT_DAYS
    ? `Last visited ${days} days ago. Go again before ye forget the way.`
    : `Next: ${RUN_KINDS[suggestedKind(place)].name.toLowerCase()}`;
  return (place.simulated ? "Simulated. " : "") + text;
}

/* ---------- Plan a new course ---------- */

const EXAMPLE = {              // central London
  name: "St Paul's Cathedral",
  start: [51.5080, -0.1281],
  end: [51.5138, -0.0984],
};
let planStart = null;
let planEnd = null;

function showPlan() {
  showScreen("plan");
  planStart = planEnd = null;
  $("plan-name").value = "";
  $("plan-simulate").checked = false;
  showError("plan-error", "");
  const plan = getMap("plan-map");
  if (plan && !plan.ready) {
    plan.ready = true;
    plan.map.on("click", (event) => choosePoint([event.latlng.lat, event.latlng.lng]));
  }
  updatePlan();
  // Move the map to where you are, if the browser allows it.
  currentPosition()
    .then((here) => { if (plan && !planEnd && !planStart) plan.map.setView(here, 15); })
    .catch((error) => { if (!$("plan-simulate").checked) showError("plan-error", error.message); });
}

function choosePoint(point) {
  if ($("plan-simulate").checked && !planStart) planStart = point;
  else planEnd = point;
  updatePlan();
}

function updatePlan() {
  const simulated = $("plan-simulate").checked;
  $("plan-example").hidden = !simulated;
  if (simulated && !planStart) $("plan-hint").textContent = "Tap the map where the simulated trip starts.";
  else if (!planEnd) $("plan-hint").textContent = "Tap the map to mark your destination.";
  else $("plan-hint").textContent = "Destination marked. Tap again to move it.";

  const plan = getMap("plan-map");
  if (!plan) return;
  if (simulated && planStart) pin(planStart, "●", "Start", "start").addTo(plan.layer);
  if (planEnd) pin(planEnd, "✕", "Destination").addTo(plan.layer);
}

$("plan-simulate").onchange = () => {
  planStart = planEnd = null;
  showError("plan-error", "");
  updatePlan();
};

$("plan-example").onclick = () => {
  planStart = EXAMPLE.start;
  planEnd = EXAMPLE.end;
  $("plan-name").value = EXAMPLE.name;
  updatePlan();
  if (maps["plan-map"]) maps["plan-map"].map.fitBounds([planStart, planEnd], { padding: [40, 40] });
};

$("plan-next").onclick = () => {
  const simulated = $("plan-simulate").checked;
  const name = $("plan-name").value.trim();
  if (!name) return showError("plan-error", "Give this place a name first.");
  if (simulated && !planStart) return showError("plan-error", "Tap the map to mark where the trip starts.");
  if (!planEnd) return showError("plan-error", "Tap the map to mark your destination.");
  showReady({
    kind: "learn", place: null, name, mode: $("plan-mode").value,
    start: planStart, destination: planEnd, simulated,
  });
};

/* ---------- One place ---------- */

let currentPlace = null;

function showPlace(place) {
  currentPlace = place;
  showScreen("place");
  $("place-name").textContent = place.name;
  const wins = Math.min(captainRuns(place), MASTERY_RUNS);
  $("place-status").textContent = (place.simulated ? "Simulated place. " : "") + (isMastered(place)
    ? "Mastered. The treasure is yours."
    : `${wins} of ${MASTERY_RUNS} Captain runs from memory. Score ${MASTERY_SCORE} or more to earn one.`);

  // Which run next? The suggested one is already picked.
  const suggested = suggestedKind(place);
  $("run-choices").replaceChildren(...["turns", "drift", "recall"].map((kind) => {
    const label = document.createElement("label");
    label.className = "choice";
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "run-kind";
    radio.value = kind;
    radio.checked = kind === suggested;
    const words = document.createElement("span");
    words.textContent = RUN_KINDS[kind].name + (kind === suggested ? " (suggested)" : "");
    const about = document.createElement("small");
    about.textContent = RUN_KINDS[kind].about;
    words.append(about);
    label.append(radio, words);
    return label;
  }));
  if (!place.simulated) {
    const label = document.createElement("label");
    label.className = "check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = "place-simulate";
    label.append(box, "Simulate this run (won't count toward mastery)");
    $("run-choices").append(label);
  }

  $("landmark-list").replaceChildren(...place.turns.map((turn) => {
    const item = document.createElement("li");
    const label = document.createElement("label");
    const input = document.createElement("input");
    label.textContent = turnWords({ ...turn, landmark: "" });
    input.placeholder = "the red church";
    input.maxLength = 60;
    input.value = turn.landmark;
    input.onchange = () => { turn.landmark = input.value.trim(); savePlaces(); };
    label.append(input);
    item.append(label);
    return item;
  }));

  $("no-runs").hidden = place.runs.length > 0;
  $("run-list").replaceChildren(...[...place.runs].reverse().map((run) =>
    listButton(
      `${run.score} points, ${rankFor(run.score)}`,
      `${run.simulated ? "Simulated. " : ""}${RUN_KINDS[run.kind].name}, ${new Date(run.date).toLocaleString()}`,
      run.path ? "Replay" : "",
      () => { if (run.path) showResult(place, run); }
    )
  ));
}

$("place-start").onclick = () => {
  const place = currentPlace;
  const simulateBox = $("place-simulate");
  showReady({
    kind: document.querySelector('input[name="run-kind"]:checked').value,
    place,
    name: place.name,
    mode: place.mode,
    destination: place.destination,
    track: makeTrack(place.route),
    turns: place.turns,
    simulated: place.simulated || Boolean(simulateBox && simulateBox.checked),
  });
};

$("place-delete").onclick = () => {
  if (!confirm(`Delete ${currentPlace.name} and all its runs?`)) return;
  places = places.filter((place) => place !== currentPlace);
  savePlaces();
  showHome();
};

/* ---------- Get ready ---------- */

let nextTrip = null;

function showReady(plan) {
  nextTrip = plan;
  showScreen("ready");
  $("ready-title").textContent = `${RUN_KINDS[plan.kind].name}: ${plan.name}`;
  $("ready-text").textContent = RUN_KINDS[plan.kind].about;
  $("ready-safety").hidden = plan.simulated;
  $("listen-row").hidden = !Recognition;
  $("ready-listen").checked = !plan.simulated;
  $("sim-options").hidden = !plan.simulated;
  // On a learn run the simulated traveller always follows the directions.
  $("sim-driver").parentElement.hidden = plan.kind === "learn";
  $("ready-record").hidden = true;
  $("ready-start").textContent = plan.simulated ? "Start the simulation" : "Start the run";
  showError("ready-error", "");
}

$("ready-back").onclick = () => {
  if (nextTrip.place) showPlace(nextTrip.place);
  else showScreen("plan");
};
$("ready-start").onclick = () => startRun(true);
$("ready-record").onclick = () => startRun(false);

async function startRun(wantDirections) {
  const plan = nextTrip;
  const buttons = [$("ready-start"), $("ready-record"), $("ready-back")];
  buttons.forEach((button) => { button.disabled = true; });
  showError("ready-error", "");
  say("Aye, one moment.");     // phones only allow speech that starts from a tap

  try {
    const here = plan.simulated ? null : await currentPosition();

    if (plan.kind === "learn") {
      plan.track = null;
      plan.turns = [];
      plan.firstRoad = "";
      if (wantDirections) {
        try {
          const found = await getDirections(here || plan.start, plan.destination, plan.mode);
          Object.assign(plan, found);
          // Aim for where the road ends, not a pin in the middle of a building.
          plan.destination = found.track.points[found.track.points.length - 1];
        } catch (error) {
          console.warn("Directions failed:", error);
          $("ready-record").hidden = plan.simulated;
          throw new Error(error.message === "Too short"
            ? "That destination is too close. Pick somewhere at least 150 metres away."
            : "Couldn't get directions. Check your internet connection and try again.");
        }
      } else if (distance(here, plan.destination) < 150) {
        throw new Error("That destination is too close. Pick somewhere at least 150 metres away.");
      }
    } else if (here && distance(here, plan.track.points[0]) > START_METRES) {
      const away = spokenDistance(distance(here, plan.track.points[0]));
      throw new Error(`Ye are ${away} from where this course starts. Go to the start first.`);
    }

    beginTrip(plan);
    if (Recognition && $("ready-listen").checked) startListening();
    if (plan.simulated) {
      const missTurn = plan.kind !== "learn" && $("sim-driver").value === "mistake";
      startSimulator(
        missTurn ? withMissedTurn(plan.track, plan.turns) : plan.track.points,
        plan.mode,
        Number($("sim-speed").value)
      );
    } else {
      startGps();
    }
  } catch (error) {
    showError("ready-error", error.message);
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

/* ---------- Run screen ---------- */

let runDrawing = null;

function drawRunMap() {
  const run = getMap("run-map");
  runDrawing = null;
  if (!run) return;
  learnedLine(trip.track.points).addTo(run.layer);
  pin(trip.destination, "✕", "Destination").addTo(run.layer);
  runDrawing = {
    line: runLine([]).addTo(run.layer),
    dot: pin(trip.track.points[0], "●", "Traveller", "start").addTo(run.layer),
  };
  run.map.fitBounds(trip.track.points, { padding: [30, 30] });
}

function updateRunMap() {
  if (!runDrawing) return;
  runDrawing.line.addLatLng(trip.position);
  runDrawing.dot.setLatLng(trip.position);
}

$("run-help").onclick = giveHelp;
$("run-end").onclick = finishTrip;

/* ---------- Result and replay ---------- */

let replayTimer = null;

function showResultHeader(title, simulated) {
  $("result-title").textContent = title;
  $("result-sim-label").hidden = !simulated;
  $("result-score-box").hidden = true;
  $("result-table").hidden = true;
  $("result-replay").hidden = true;
  $("result-map").hidden = false;
  document.querySelector(".legend").hidden = true;
}

function showResult(place, run) {
  const track = makeTrack(place.route);
  const matches = matchPath(track, run.path);
  const result = scoreRun(track, run.path, matches, run.arrived, run.rescues);

  showScreen("result");
  showResultHeader(`${RUN_KINDS[run.kind].name}: ${place.name}`, run.simulated);
  $("result-score-box").hidden = false;
  $("result-table").hidden = false;
  $("result-replay").hidden = false;
  document.querySelector(".legend").hidden = false;
  $("result-debrief").textContent = debrief(place, run, result) + (run.gaps
    ? " The GPS dropped out during this run, so the score may be off."
    : "");

  drawResultMap(place, run);
  showScore(result, run);
  $("result-replay").onclick = () => replay(place, run, track, matches);
  $("result-done").onclick = () => showPlace(place);
}

function showScore(result, run) {
  $("result-score").textContent = result.total;
  $("result-rank").textContent = rankFor(result.total);
  const { points, wrongTurns, share, ratio } = result;
  const rows = [
    ["Arrived", points.arrived, 40, points.arrived ? `Within ${ARRIVE_METRES} m of the destination` : "Not there yet"],
    ["On course", points.course, 25, `${Math.round(share * 100)}% of the trip on the route or a fair shortcut`],
    ["Wrong turns", points.turns, 15, wrongTurns.length ? `${wrongTurns.length} counted, 5 points each` : "None"],
    ["Distance", points.distance, 10, `${Math.round(ratio * 100)}% of the learned distance`],
    ["No rescues", points.rescues, 10, run.rescues ? `${run.rescues} ${run.rescues === 1 ? "call" : "calls"} for help, 5 points each` : "No help used"],
  ];
  $("result-parts").replaceChildren(...rows.map(([part, got, most, why]) => {
    const row = document.createElement("tr");
    [part, `${got} / ${most}`, why].forEach((text) => {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    });
    return row;
  }));
}

function drawResultMap(place, run) {
  const result = getMap("result-map");
  if (!result) return null;
  learnedLine(place.route).addTo(result.layer);
  pin(place.destination, "✕", place.name).addTo(result.layer);
  const line = run ? runLine(run.path).addTo(result.layer) : null;
  result.map.fitBounds([...place.route, ...(run ? run.path : [])], { padding: [30, 30] });
  return line;
}

// Play a saved run back in about ten seconds, with the score building as it goes.
function replay(place, run, track, matches) {
  stopReplay();
  const line = drawResultMap(place, run);
  $("result-replay").textContent = "Replaying...";
  const frames = 100;
  let frame = 0;
  replayTimer = setInterval(() => {
    frame++;
    const count = Math.max(2, Math.ceil((run.path.length * frame) / frames));
    const finished = frame === frames;
    if (line) line.setLatLngs(run.path.slice(0, count));
    showScore(
      scoreRun(track, run.path.slice(0, count), matches.slice(0, count), finished && run.arrived, run.rescues),
      run
    );
    if (finished) stopReplay();
  }, 100);
}

function stopReplay() {
  clearInterval(replayTimer);
  $("result-replay").textContent = "Replay this run";
}

/* ---------- Start the app ---------- */

$("new-voyage").onclick = showPlan;
document.querySelectorAll('[data-go="home"]').forEach((button) => { button.onclick = showHome; });
$("file-warning").hidden = location.protocol !== "file:";
showHome();
