// Cloudbeds rate + availability proxy for the booking widget calendar.
//
// GET /api/rates?start=YYYY-MM-DD&end=YYYY-MM-DD&roomId=<optional accommodation_types value>
//
// Returns: { start, end, roomId, days: { "YYYY-MM-DD": {
//   rate: number|null, available: boolean,
//   closedToArrival: boolean, closedToDeparture: boolean, minLos: number
// } } }
//
// - available: true if the night itself has real, unblocked inventory —
//   independent of closedToArrival/closedToDeparture (a night can be fully
//   stayable while closed to NEW arrivals or departures, e.g. a holiday
//   blackout on just the ends of a stay).
// - rate: the cheapest nightly rate among rooms with real inventory for
//   that night, regardless of closedToArrival — a CTA night still has a
//   real price, a guest just can't start a stay there. Not necessarily the
//   same rate plan that drives minLos below.
// - closedToArrival / closedToDeparture: Cloudbeds' own per-date arrival/
//   departure restrictions. Only matter for picking THIS date as a check-in
//   or check-out respectively — never for a date a stay merely passes
//   through.
// - minLos: Cloudbeds' own minimum-length-of-stay if checking in on this
//   date (e.g. a 2-night minimum on weekend arrivals).
// - roomId omitted/empty -> property-wide: each field aggregated across every
//   room type (available if ANY room has inventory; closed flags only hold
//   if EVERY room agrees; rate is the cheapest among rooms with inventory;
//   minLos is the best among arrival-usable rooms).
// - roomId given -> scoped to that one room type only (same accommodation_types
//   value the widget already sends to Cloudbeds' reservation form).
//
// Requires env vars (set in Vercel -> Project -> Settings -> Environment Variables):
//   CLOUDBEDS_API_KEY     - self-service API key (Account > Apps & Marketplace >
//                            API Credentials on your Cloudbeds account)
//   CLOUDBEDS_PROPERTY_ID - this property's Cloudbeds property ID
//
// Until both are set, every request returns 503 { code: "NOT_CONFIGURED" } so the
// widget can fall back to plain date selection instead of breaking — UNLESS the
// request explicitly adds &mock=1, which returns deterministic fake rate/
// availability data instead of the 503. This is opt-in and requires an explicit
// query param specifically so a real site visitor's normal request can never
// trigger it by accident — only code that deliberately asks for it (the local
// prototype's widget does this automatically on localhost; nothing else should).
//
// Caching: in-memory per warm serverless instance, 20 minutes per (roomId, month).
// One visitor "warms" a month for everyone after them. Fine at this property's
// traffic; if that ever changes, swap the Map below for Vercel KV or Upstash
// without touching anything else in this file.

const CLOUDBEDS_BASE = "https://api.cloudbeds.com/api/v1.3/getRatePlans";
const CLOUDBEDS_ROOM_TYPES_BASE = "https://api.cloudbeds.com/api/v1.3/getRoomTypes";
const CACHE_TTL_MS = 20 * 60 * 1000;
// Room photos change far less often than rates/availability, so this gets
// its own long-TTL cache rather than riding the 20-minute one above.
const ROOM_TYPES_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const cache = new Map();
var roomTypesCache = null; // { expires, byId: Map<roomTypeID, {name, thumbnailUrl}> }

function cacheKey(start, end, roomId) {
  return start + "|" + end + "|" + (roomId || "all");
}

// Fetches Cloudbeds' own room-type list (name + photos) once per TTL window
// and indexes it by roomTypeID — the same ID the widget already sends as
// roomId, so the booking panel's room chip can show a thumbnail without a
// separate Webflow CMS lookup. Fails silently (returns null) on any error:
// a missing thumbnail degrades gracefully, it shouldn't break rates.
async function fetchRoomTypesMap() {
  if (roomTypesCache && roomTypesCache.expires > Date.now()) {
    return roomTypesCache.byId;
  }

  var apiKey = process.env.CLOUDBEDS_API_KEY;
  var propertyId = process.env.CLOUDBEDS_PROPERTY_ID;
  if (!apiKey || !propertyId) return null;

  try {
    var params = new URLSearchParams({ propertyIDs: propertyId });
    var response = await fetch(CLOUDBEDS_ROOM_TYPES_BASE + "?" + params.toString(), {
      headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" }
    });
    var body = await response.json();
    if (!response.ok || body.success === false) return null;

    var byId = new Map();
    (body.data || []).forEach(function (roomType) {
      var photos = roomType.roomTypePhotos || [];
      byId.set(roomType.roomTypeID, {
        name: roomType.roomTypeName || null,
        thumbnailUrl: photos[0] || null
      });
    });

    roomTypesCache = { expires: Date.now() + ROOM_TYPES_CACHE_TTL_MS, byId: byId };
    return byId;
  } catch (e) {
    return null;
  }
}

// Cloudbeds' getRatePlans treats endDate as exclusive — a request for
// start=2027-01-01&end=2027-01-31 comes back with data through 2027-01-30
// only, silently dropping the actual last day of whatever range is asked
// for (confirmed by querying this endpoint directly: every month's own
// final day was missing, including ones with no month-boundary/mock
// involvement at all). Asking Cloudbeds for one extra day past `end`
// compensates for that; shapeDays() below still only gets used for dates
// this function's caller cares about, so the harmless extra day is simply
// never looked up.
function addDaysISO(isoDate, days) {
  const d = new Date(isoDate + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function fetchCloudbedsRatePlans(start, end, roomId) {
  const apiKey = process.env.CLOUDBEDS_API_KEY;
  const propertyId = process.env.CLOUDBEDS_PROPERTY_ID;

  if (!apiKey || !propertyId) {
    const err = new Error("Cloudbeds credentials are not configured yet");
    err.code = "NOT_CONFIGURED";
    throw err;
  }

  const params = new URLSearchParams({
    propertyIDs: propertyId,
    startDate: start,
    endDate: addDaysISO(end, 1),
    detailedRates: "true"
  });
  if (roomId) params.set("roomTypeID", roomId);

  // NOTE: auth header confirmed against Cloudbeds' docs as Bearer-token style
  // self-service API key auth. Verify this against a real request once the key
  // exists — if Cloudbeds expects a different header name, this is the one line
  // to change.
  const response = await fetch(CLOUDBEDS_BASE + "?" + params.toString(), {
    headers: {
      Authorization: "Bearer " + apiKey,
      Accept: "application/json"
    }
  });

  const body = await response.json();
  if (!response.ok || body.success === false) {
    const err = new Error(body.message || ("Cloudbeds API error (" + response.status + ")"));
    err.code = "UPSTREAM_ERROR";
    throw err;
  }
  return body.data || [];
}

// Deterministic fake data for building/testing the widget before real
// credentials exist. Same (start, roomId) always produces the same numbers,
// so the UI doesn't flicker between reloads during development.
//
// The two rooms on this demo property, used only to build the "general"
// (no roomId) mock response as a real union of both rooms — see
// mockGeneralDays. Matches the actual room pages' data-room-id values.
var MOCK_ROOM_IDS = ["118854202368251", "118857280032901"];

// Each room's own sold-out pattern is independently hash-derived (below),
// so two rooms' sold-out days won't reliably coincide within any given
// month — which means the general view's "every room is booked" case
// might never actually show up in a demo. Forcing the 15th of every month
// sold out for BOTH rooms guarantees at least one such day always exists,
// without needing to touch the per-room pattern logic at all.
var FORCED_SOLDOUT_DAY_OF_MONTH = 15;

// Mirrors the real 86 Cannon Dec-25-2026 case this proxy was built to
// handle: a day with real inventory that's closed to BOTH arrival and
// departure (a holiday blackout on the ends of a stay, not the whole
// day) — confirmed live via /api/explore?endpoint=getRatePlans. Lets that
// exact scenario be exercised against mock data without hitting
// Cloudbeds. A different day-of-month than the forced sold-out one above
// so the two don't mask each other in a demo.
var FORCED_CTA_CTD_DAY_OF_MONTH = 25;

// Mirrors 86 Cannon's real Cloudbeds minimum-length-of-stay setting
// (confirmed live: Thu/Fri/Sat arrivals require 2 nights) — see
// mockRoomDays below.
var MIN_STAY_WEEKDAYS = [4, 5, 6]; // Thu, Fri, Sat (0=Sun)
var WEEKEND_MIN_LOS = 2;

function hashString(str) {
  var hash = 0;
  for (var i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return hash;
}

// One room's fake rates/availability. Base rate AND sold-out pattern both
// derive from the room's own id, so two different rooms never coincidentally
// look identical — each gets its own rhythm of sold-out days, not just a
// different price.
function mockRoomDays(start, end, roomId) {
  var hash = hashString(roomId);
  var baseRate = 180 + (hash % 150);
  var soldOutOffset = hash % 11;
  var soldOutPeriod = 9 + (hash % 5); // 9–13 days between sellouts, varies per room

  var days = {};
  var cursor = new Date(start + "T00:00:00Z");
  var endDate = new Date(end + "T00:00:00Z");
  var i = 0;

  while (cursor <= endDate) {
    var iso = cursor.toISOString().slice(0, 10);
    var weekday = cursor.getUTCDay();
    var isWeekend = weekday === 5 || weekday === 6;
    var soldOut = (i + soldOutOffset) % soldOutPeriod === 0
      || cursor.getUTCDate() === FORCED_SOLDOUT_DAY_OF_MONTH;
    var ctaCtd = !soldOut && cursor.getUTCDate() === FORCED_CTA_CTD_DAY_OF_MONTH;
    var minLos = MIN_STAY_WEEKDAYS.indexOf(weekday) !== -1 ? WEEKEND_MIN_LOS : 1;

    days[iso] = soldOut
      ? { rate: null, available: false, closedToArrival: true, closedToDeparture: true, minLos: 1 }
      : {
          rate: baseRate + (isWeekend ? 60 : 0) + ((i * 37) % 50),
          available: true,
          closedToArrival: ctaCtd,
          closedToDeparture: ctaCtd,
          minLos: minLos
        };

    cursor.setUTCDate(cursor.getUTCDate() + 1);
    i++;
  }

  return days;
}

// The property-wide view a day is only "sold out" here if EVERY known room
// is sold out that day — same rule shapeDays() applies to real Cloudbeds
// data (available if ANY room type has inventory), so mock and real behave
// identically once credentials are live. Rate shown is the cheapest of
// whichever room(s) are actually available.
function mockGeneralDays(start, end) {
  var perRoom = MOCK_ROOM_IDS.map(function (id) { return mockRoomDays(start, end, id); });
  var days = {};

  Object.keys(perRoom[0]).forEach(function (iso) {
    var best = null;
    var available = false;
    var closedToArrival = true;
    var closedToDeparture = true;
    var minLos = null;

    perRoom.forEach(function (roomDays) {
      var info = roomDays[iso];
      if (!info) return;
      if (info.available) {
        available = true;
        if (!info.closedToArrival) {
          closedToArrival = false;
          if (best === null || info.rate < best) best = info.rate;
          if (minLos === null || info.minLos < minLos) minLos = info.minLos;
        }
      }
      if (!info.closedToDeparture) closedToDeparture = false;
    });

    days[iso] = {
      rate: available ? best : null,
      available: available,
      closedToArrival: closedToArrival,
      closedToDeparture: closedToDeparture,
      minLos: minLos === null ? 1 : minLos
    };
  });

  return days;
}

function mockDays(start, end, roomId) {
  return roomId ? mockRoomDays(start, end, roomId) : mockGeneralDays(start, end);
}

// Collapses Cloudbeds' per-rate-plan response into one entry per date.
//
// `available` means only "does this night have real, unblocked inventory" —
// i.e. can a stay actually occupy this night. `closedToArrival` and
// `closedToDeparture` are tracked separately and no longer folded into
// `available`: a day can be fully available to STAY THROUGH while still
// being closed to NEW arrivals or departures (e.g. a holiday blackout on
// the ends of a stay, not the whole day) — confirmed live for 86 Cannon's
// Dec 25, 2026 (roomsAvailable > 0, closedToArrival: true, closedToDeparture:
// true). The old version of this function folded closedToArrival into
// `available`, which made that kind of day look fully sold out and broke
// any stay meant to pass through it — see cloudbeds-bridge.js's day-info
// consumers for how each flag is actually applied (checkin-only,
// checkout-only, or blocks-the-night-outright).
//
// `minLos` is Cloudbeds' own per-arrival-date minimum-length-of-stay rule
// (e.g. a 2-night minimum on Thu/Fri/Sat arrivals) — previously not pulled
// in at all.
//
// For the "general" (no roomId) view, availability/departure are
// aggregated across every room type so the search stays as permissive as
// whichever single room would actually allow: a night counts as available
// if ANY room has inventory; closed-to-arrival/departure only hold if
// EVERY room agrees.
//
// Within a room type, Cloudbeds can return SEVERAL rate plans for the same
// date (confirmed live at 86 Cannon: a standard rate, a promotional rate,
// and a third plan that waives the minimum-stay requirement — 3 plans per
// room type, 7 room types, 21 total entries for one week) — each with its
// own minLos/closedToArrival/closedToDeparture. Picking the cheapest
// usable RATE from one plan while picking the lowest MINLOS from a
// different, unrelated plan would show a price and a stay-length rule that
// don't actually belong to the same bookable offer. To stay internally
// consistent, each room+date first picks a single winning entry — the
// cheapest one that's both in-stock and open to arrival — and that
// entry's own minLos travels with its rate; only availability and
// closedToDeparture are judged independently (neither depends on which
// rate plan a guest ends up booking).
function shapeDays(ratePlans) {
  var byRoomDate = {}; // "<roomTypeID>|<date>" -> { date, bestArrival, bestAny, hasAnyInventory, closedToDeparture }

  ratePlans.forEach(function (plan) {
    (plan.roomRateDetailed || []).forEach(function (entry) {
      var key = plan.roomTypeID + "|" + entry.date;
      if (!byRoomDate[key]) {
        byRoomDate[key] = {
          date: entry.date,
          bestArrival: null,
          bestAny: null,
          hasAnyInventory: false,
          closedToDeparture: true
        };
      }
      var row = byRoomDate[key];
      var hasInventory = entry.roomsAvailable > 0 && !entry.blocked;

      if (hasInventory) row.hasAnyInventory = true;
      // Departure doesn't consume that night's inventory, so it's judged
      // across every rate plan regardless of hasInventory.
      if (!entry.closedToDeparture) row.closedToDeparture = false;

      // bestAny drives the displayed price for the night regardless of
      // arrival eligibility — a CTA night (e.g. a holiday blackout) still
      // has a real nightly rate, a guest just can't START their stay there.
      if (hasInventory && (!row.bestAny || entry.totalRate < row.bestAny.totalRate)) {
        row.bestAny = entry;
      }

      // bestArrival drives closedToArrival/minLos — only entries a guest
      // could actually arrive into. On an exact rate tie between two plans
      // (seen live: a promo plan and a minimum-stay-waived plan both
      // landing on the same price), keep the plan with the STRICTER
      // (higher) minLos — showing too short a minimum stay is the riskier
      // mistake, since it's a promise Cloudbeds' own checkout might not
      // honor.
      if (hasInventory && !entry.closedToArrival && (!row.bestArrival ||
          entry.totalRate < row.bestArrival.totalRate ||
          (entry.totalRate === row.bestArrival.totalRate && entry.minLos > row.bestArrival.minLos))) {
        row.bestArrival = entry;
      }
    });
  });

  var days = {};
  Object.keys(byRoomDate).forEach(function (key) {
    var row = byRoomDate[key];
    if (!days[row.date]) {
      days[row.date] = {
        rate: null,
        available: false,
        // Default blocked; cleared the moment any one room type proves
        // otherwise. A date no room ever clears stays blocked here, but
        // that's moot once `available` is false anyway.
        closedToArrival: true,
        closedToDeparture: true,
        minLos: null
      };
    }
    var day = days[row.date];

    if (row.hasAnyInventory) day.available = true;
    if (!row.closedToDeparture) day.closedToDeparture = false;
    if (row.bestAny && (day.rate === null || row.bestAny.totalRate < day.rate)) {
      day.rate = row.bestAny.totalRate;
    }
    if (row.bestArrival) {
      day.closedToArrival = false;
      if (day.minLos === null || row.bestArrival.minLos < day.minLos) {
        day.minLos = row.bestArrival.minLos;
      }
    }
  });

  Object.keys(days).forEach(function (date) {
    if (days[date].minLos === null) days[date].minLos = 1;
  });

  return days;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (req.method !== "GET") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  var start = req.query.start;
  var end = req.query.end;
  var roomId = req.query.roomId;
  var mock = req.query.mock === "1";

  if (!start || !end || !DATE_RE.test(start) || !DATE_RE.test(end)) {
    res.status(400).json({ error: "start and end are required, as YYYY-MM-DD" });
    return;
  }

  if (mock) {
    // Deliberately not cached: it's already instant, and caching it
    // separately would just be one more code path to keep in sync with
    // the real one for no benefit.
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      start: start,
      end: end,
      roomId: roomId || null,
      mock: true,
      days: mockDays(start, end, roomId || null)
    });
    return;
  }

  var key = cacheKey(start, end, roomId);
  var cached = cache.get(key);
  if (cached && cached.expires > Date.now()) {
    res.setHeader("Cache-Control", "public, max-age=60");
    res.status(200).json(cached.data);
    return;
  }

  try {
    var ratePlans = await fetchCloudbedsRatePlans(start, end, roomId || null);
    var days = shapeDays(ratePlans);
    var payload = { start: start, end: end, roomId: roomId || null, days: days };

    // Pulled in the same call the widget already uses to check availability,
    // rather than a separate request — only when scoped to one room, since
    // the general "all rooms" view has no single thumbnail to show.
    if (roomId) {
      var roomTypes = await fetchRoomTypesMap();
      var roomInfo = roomTypes && roomTypes.get(roomId);
      if (roomInfo) {
        payload.roomName = roomInfo.name;
        payload.thumbnailUrl = roomInfo.thumbnailUrl;
      }
    }

    cache.set(key, { expires: Date.now() + CACHE_TTL_MS, data: payload });

    res.setHeader("Cache-Control", "public, max-age=60");
    res.status(200).json(payload);
  } catch (err) {
    if (err.code === "NOT_CONFIGURED") {
      res.status(503).json({ error: err.message, code: err.code });
      return;
    }
    console.error("Cloudbeds proxy error:", err);
    res.status(502).json({ error: "Failed to fetch rates from Cloudbeds", code: err.code || "UNKNOWN" });
  }
}
