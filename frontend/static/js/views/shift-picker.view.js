// Shift picker for the post/edit/duplicate job modal.
//
// Employers used to type the shift by hand ("5-9 PM", "evenings",
// "17:00-21:00"), which produced inconsistent labels. The picker is
// period select + start/end <input type="time"> (+ Weekend-only
// checkbox) and composes the canonical string the backend stores:
// "Evening (5–9 PM)" / "Weekend Evening (5–9 PM)" / "Flexible".
// backend/shift.py normalize_shift() still runs server-side, so the
// two must agree — parseShift() below mirrors its rules (ambiguous
// bare "5-9" is NOT guessed; "9-1 PM" means 9 AM–1 PM).
//
// Legacy values the picker cannot represent ("Rotational",
// "Mon–Fri 5-9 PM") fall back to a Custom text option that preserves
// the original value, so editing a job never silently drops its
// shift. Custom is only offered when the existing value needs it.

export const SHIFT_PERIODS = ["Morning", "Afternoon", "Evening", "Night"];
const MAX_DURATION_MIN = 16 * 60;

// ---------------------------------------------------------------------------
// Pure helpers (also exercised directly under node in tests)
// ---------------------------------------------------------------------------

export function periodForMinutes(minutes) {
  const hour = Math.floor(((minutes % 1440) + 1440) % 1440 / 60);
  if (hour >= 5 && hour < 12) return "Morning";
  if (hour >= 12 && hour < 17) return "Afternoon";
  if (hour >= 17 && hour < 21) return "Evening";
  return "Night";
}

// "17:00" -> 1020, "" / junk -> null
export function timeToMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

export function minutesToTime(minutes) {
  const total = ((minutes % 1440) + 1440) % 1440;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

// 1020 -> "5 PM", 1050 -> "5:30 PM"; meridiem optional (range start
// drops it when both ends share AM/PM, matching backend _fmt_range).
export function fmtTime(minutes, withMeridiem = true) {
  const total = ((minutes % 1440) + 1440) % 1440;
  const hour24 = Math.floor(total / 60), minute = total % 60;
  const hour12 = hour24 % 12 || 12;
  let text = String(hour12) + (minute ? `:${String(minute).padStart(2, "0")}` : "");
  if (withMeridiem) text += hour24 < 12 ? " AM" : " PM";
  return text;
}

export function fmtRange(startMin, endMin) {
  const sameHalf = (startMin % 1440 < 720) === (endMin % 1440 < 720);
  return `${fmtTime(startMin, !sameHalf)}–${fmtTime(endMin)}`;
}

// Duration in minutes, overnight-aware; 0 when start === end.
export function shiftDurationMin(startMin, endMin) {
  return ((endMin - startMin) % 1440 + 1440) % 1440;
}

const _TIME = String.raw`(\d{1,2})(?:[:.](\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?`;
const _RANGE_RE = new RegExp(_TIME + String.raw`\s*(?:[-–—]|to)\s*` + _TIME, "i");
const _SINGLE_RE = new RegExp(String.raw`(?<![\d:.])` + _TIME + String.raw`(?![\d:])`, "i");
const _PERIOD_RE = /\b(mornings?|afternoons?|evenings?|nights?)\b/i;
const _FILLER = new Set(["shift", "shifts", "timing", "timings", "time",
  "times", "hours", "hour", "from", "daily", "every", "day", "days"]);

function _candidates(hour, minute, meridiem) {
  if (minute > 59 || hour > 23) return [];
  if (meridiem) {
    if (hour < 1 || hour > 12) return [];
    const base = (hour % 12) * 60 + minute;
    return [base + (meridiem.startsWith("p") ? 720 : 0)];
  }
  if (hour === 0 || hour > 12) return [hour * 60 + minute];
  const base = (hour % 12) * 60 + minute;
  return [base, base + 720];
}

// Mirror of backend _parse_range: shortest plausible pairing wins,
// capped at 16h; a range with no am/pm and no 24h clue is ambiguous.
function _parseRange(text) {
  const m = _RANGE_RE.exec(text);
  if (!m) return null;
  const mer = (v) => (v ? v.toLowerCase().replace(/\./g, "") : null);
  const h1 = Number(m[1]), m1 = Number(m[2] || 0), mer1 = mer(m[3]);
  const h2 = Number(m[4]), m2 = Number(m[5] || 0), mer2 = mer(m[6]);
  if (!mer1 && !mer2 && h1 >= 1 && h1 <= 12 && h2 >= 1 && h2 <= 12) return null;
  const starts = _candidates(h1, m1, mer1);
  const ends = _candidates(h2, m2, mer2);
  let best = null;
  for (const start of starts) {
    for (const end of ends) {
      const duration = shiftDurationMin(start, end) || 1440;
      if (duration <= MAX_DURATION_MIN && (!best || duration < best.duration)) {
        best = { duration, start, end };
      }
    }
  }
  return best ? { start: best.start, end: best.end, match: m } : null;
}

function _parseSingle(text) {
  const m = _SINGLE_RE.exec(text);
  if (!m) return null;
  const hour = Number(m[1]), minute = Number(m[2] || 0);
  const mer = m[3] ? m[3].toLowerCase().replace(/\./g, "") : null;
  if (!mer && hour >= 1 && hour <= 12) return null;
  if (!mer && minute === 0 && !m[0].includes(":") && !m[0].includes(".")) return null;
  const values = _candidates(hour, minute, mer);
  return values.length === 1 ? { start: values[0], match: m } : null;
}

// Words around the times that the picker cannot represent. Weekend /
// period / filler words are fine; anything else ("Rotational",
// "Mon-Fri") means the value must stay Custom so nothing is lost.
function _hasUnrepresentableWords(text, match) {
  const rest = match
    ? text.slice(0, match.index) + " " + text.slice(match.index + match[0].length)
    : text;
  const words = rest.replace(_PERIOD_RE, " ").match(/[A-Za-z][A-Za-z/-]*/g) || [];
  return words.some((w) => {
    const low = w.toLowerCase();
    return !_FILLER.has(low) && low !== "weekend" && low !== "weekends";
  });
}

// Parse a stored shift string into picker state:
// { mode: "empty"|"picker"|"flexible"|"custom", period, start, end,
//   weekend, custom, periodOverridden }
// start/end are "HH:MM" for <input type="time"> ("" when unknown).
export function parseShift(value) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  const base = { mode: "empty", period: "", start: "", end: "",
                 weekend: false, custom: "", periodOverridden: false };
  if (!text) return base;
  const weekend = /\bweekends?\b/i.test(text);
  const explicit = _PERIOD_RE.exec(text);
  const explicitPeriod = explicit
    ? explicit[1].toLowerCase().replace(/s$/, "").replace(/^./, (c) => c.toUpperCase())
    : "";
  const range = _parseRange(text);

  if (/\bflexible\b/i.test(text) && !range) {
    // "Flexible" / "Weekend Flexible" only; extra words stay custom.
    const rest = text.replace(/\bflexible\b/i, " ");
    if (!_hasUnrepresentableWords(rest, null)) {
      return { ...base, mode: "flexible", period: "Flexible", weekend };
    }
    return { ...base, mode: "custom", custom: text };
  }
  if (range) {
    if (_hasUnrepresentableWords(text, range.match)) {
      return { ...base, mode: "custom", custom: text };
    }
    const inferred = periodForMinutes(range.start);
    return { ...base, mode: "picker", weekend,
             period: explicitPeriod || inferred,
             periodOverridden: !!explicitPeriod && explicitPeriod !== inferred,
             start: minutesToTime(range.start), end: minutesToTime(range.end) };
  }
  const single = _parseSingle(text);
  if (single) {
    if (_hasUnrepresentableWords(text, single.match)) {
      return { ...base, mode: "custom", custom: text };
    }
    const inferred = periodForMinutes(single.start);
    return { ...base, mode: "picker", weekend,
             period: explicitPeriod || inferred,
             periodOverridden: !!explicitPeriod && explicitPeriod !== inferred,
             start: minutesToTime(single.start) };
  }
  if (explicitPeriod && !_hasUnrepresentableWords(text, null)) {
    // "Evening" / "Night shift" / "Weekend Evening": period preset,
    // employer adds the times (validation asks for them).
    return { ...base, mode: "picker", period: explicitPeriod, weekend,
             periodOverridden: true };
  }
  if (weekend && !_hasUnrepresentableWords(text, null)) {
    return { ...base, mode: "picker", weekend: true };
  }
  return { ...base, mode: "custom", custom: text };
}

// Compose picker state back to the canonical stored string.
// state: { period, start, end, weekend, custom } — period may be
// "", a SHIFT_PERIODS entry, "Flexible" or "Custom".
export function composeShift(state) {
  const weekend = !!state.weekend;
  if (state.period === "Custom") return String(state.custom || "").trim();
  if (state.period === "Flexible") return weekend ? "Weekend Flexible" : "Flexible";
  const start = timeToMinutes(state.start);
  const end = timeToMinutes(state.end);
  if (start !== null && end !== null) {
    const period = state.period || periodForMinutes(start);
    return `${weekend ? "Weekend " : ""}${period} (${fmtRange(start, end)})`;
  }
  if (state.period) return `${weekend ? "Weekend " : ""}${state.period}`;
  if (weekend) return "Weekend";
  return "";
}

// Error string, or null when the state may be submitted. An entirely
// untouched picker (no period, no times, no weekend) means "no
// shift" and is allowed — shift was optional before the picker too.
export function validateShift(state) {
  if (state.period === "Custom") {
    return String(state.custom || "").trim()
      ? null : "Enter the custom shift, or choose a shift type.";
  }
  if (state.period === "Flexible") return null;
  const start = timeToMinutes(state.start);
  const end = timeToMinutes(state.end);
  if (!state.period && start === null && end === null) return null;
  if (start === null || end === null) {
    return "Pick both a start and an end time for the shift (or choose Flexible).";
  }
  if (start === end) return "Shift start and end times cannot be the same.";
  if (shiftDurationMin(start, end) > MAX_DURATION_MIN) {
    return "That shift is longer than 16 hours — check the start and end times.";
  }
  return null;
}

// ---------------------------------------------------------------------------
// Markup + binding
// ---------------------------------------------------------------------------

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

export function shiftPickerHTML(initialValue = "") {
  const s = parseShift(initialValue);
  const period = s.mode === "custom" ? "Custom" : s.period;
  const options = ["", ...SHIFT_PERIODS, "Flexible",
                   ...(s.mode === "custom" ? ["Custom"] : [])];
  const label = (o) => o === "" ? "No shift" : o === "Custom" ? "Custom (existing)" : o;
  const timesDisabled = period === "Flexible" || period === "Custom";
  return `
  <div class="field" style="grid-column:1/-1" data-shift-picker>
    <label>Shift</label>
    <input type="hidden" name="shift" value="${escapeHtml(composeShift({ ...s, period }))}" />
    <div style="display:flex;flex-wrap:wrap;gap:.5rem;align-items:center">
      <select class="select" data-shift-period aria-label="Shift type"
              style="flex:1 1 9rem;min-width:8rem">
        ${options.map((o) => `<option value="${o}" ${o === period ? "selected" : ""}>${label(o)}</option>`).join("")}
      </select>
      <input class="input" type="time" data-shift-start aria-label="Shift start time"
             value="${escapeHtml(s.start)}" ${timesDisabled ? "disabled" : ""}
             style="flex:1 1 7.5rem;min-width:7rem" />
      <span class="text-muted" aria-hidden="true">–</span>
      <input class="input" type="time" data-shift-end aria-label="Shift end time"
             value="${escapeHtml(s.end)}" ${timesDisabled ? "disabled" : ""}
             style="flex:1 1 7.5rem;min-width:7rem" />
      <label style="display:inline-flex;align-items:center;gap:.4rem;font-size:.85rem;font-weight:500;cursor:pointer">
        <input type="checkbox" data-shift-weekend ${s.weekend ? "checked" : ""}
               ${period === "Custom" ? "disabled" : ""} />
        Weekend only
      </label>
    </div>
    <div data-shift-custom-row ${period === "Custom" ? "" : "hidden"} style="margin-top:.5rem">
      <input class="input" data-shift-custom maxlength="60"
             aria-label="Custom shift"
             value="${escapeHtml(s.custom)}" />
      <div class="text-xs text-muted mt-1">This job's existing shift doesn't fit the picker, so it is kept as-is. Choose a shift type above to replace it with picked times.</div>
    </div>
    <div class="text-xs text-muted mt-1" data-shift-preview aria-live="polite"></div>
  </div>`;
}

// Wire the picker inside `container` (the job form). Returns
// { getValue, setValue, validate, focusFirst } — getValue() is the
// canonical string, also mirrored into the hidden name="shift" input
// so FormData and the modal's dirty-check see it.
export function bindShiftPicker(container) {
  const rootEl = container.querySelector("[data-shift-picker]");
  const hidden = rootEl.querySelector('[name="shift"]');
  const periodEl = rootEl.querySelector("[data-shift-period]");
  const startEl = rootEl.querySelector("[data-shift-start]");
  const endEl = rootEl.querySelector("[data-shift-end]");
  const weekendEl = rootEl.querySelector("[data-shift-weekend]");
  const customRow = rootEl.querySelector("[data-shift-custom-row]");
  const customEl = rootEl.querySelector("[data-shift-custom]");
  const previewEl = rootEl.querySelector("[data-shift-preview]");
  // True once the employer picks a period by hand (or the existing
  // value's period disagrees with its start time): start-time
  // changes then stop overriding their choice.
  let periodOverridden = parseShift(hidden.value).periodOverridden;

  const state = () => ({
    period: periodEl.value, start: startEl.value, end: endEl.value,
    weekend: weekendEl.checked, custom: customEl.value,
  });

  function sync() {
    const s = state();
    const isCustom = s.period === "Custom";
    const timesOff = isCustom || s.period === "Flexible";
    startEl.disabled = timesOff;
    endEl.disabled = timesOff;
    weekendEl.disabled = isCustom;
    customRow.hidden = !isCustom;
    hidden.value = composeShift(s);
    const start = timeToMinutes(s.start), end = timeToMinutes(s.end);
    let note = "";
    if (!isCustom && s.period !== "Flexible" && start !== null && end !== null
        && start !== end) {
      const mins = shiftDurationMin(start, end);
      const hrs = mins % 60 ? `${Math.floor(mins / 60)}h ${mins % 60}m` : `${mins / 60}h`;
      note = end < start ? ` · overnight, ends next day (${hrs})` : ` · ${hrs}`;
    }
    previewEl.textContent = hidden.value
      ? `Students will see: ⏰ ${hidden.value}${note}`
      : "Optional — pick a shift type and times, e.g. Evening 5–9 PM.";
  }

  periodEl.addEventListener("change", () => {
    // A hand-picked period sticks (start-time changes stop
    // overriding it). "No shift" clears the whole picker and
    // re-arms auto-detection for the next start time picked.
    periodOverridden = periodEl.value !== "";
    if (periodEl.value === "") {
      startEl.value = "";
      endEl.value = "";
      weekendEl.checked = false;
    }
    sync();
  });
  startEl.addEventListener("input", () => {
    const start = timeToMinutes(startEl.value);
    if (start !== null && !periodOverridden
        && periodEl.value !== "Flexible" && periodEl.value !== "Custom") {
      periodEl.value = periodForMinutes(start);
    }
    sync();
  });
  [endEl, weekendEl, customEl].forEach((el) =>
    el.addEventListener("input", sync));
  weekendEl.addEventListener("change", sync);

  function setValue(value) {
    const s = parseShift(value);
    if (s.mode === "custom"
        && !periodEl.querySelector('option[value="Custom"]')) {
      const opt = document.createElement("option");
      opt.value = "Custom";
      opt.textContent = "Custom (existing)";
      periodEl.appendChild(opt);
    }
    periodEl.value = s.mode === "custom" ? "Custom" : s.period;
    startEl.value = s.start;
    endEl.value = s.end;
    weekendEl.checked = s.weekend;
    if (s.mode === "custom") customEl.value = s.custom;
    periodOverridden = s.periodOverridden;
    sync();
  }

  sync();
  return {
    getValue: () => hidden.value,
    setValue,
    validate: () => validateShift(state()),
    focusFirst() {
      const s = state();
      const target = s.period === "Custom" ? customEl
        : timeToMinutes(s.start) === null ? startEl
        : timeToMinutes(s.end) === null ? endEl : startEl;
      target.focus();
    },
  };
}
