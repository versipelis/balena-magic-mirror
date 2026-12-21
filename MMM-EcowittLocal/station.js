/* Auswertung der Ecowitt-Daten: Parsen, Tagesextreme, Trends, Stundenregen.
 * Enthält bewusst keinen Netzwerk- oder Dateizugriff. */

const COMMON_IDS = {
    "0x02": "outTemp",
    "0x07": "outHumidity",
    "3": "feelsLike",
    "5": "vpd",
    "0x03": "dewPoint",
    "0x0B": "windSpeed",
    "0x0C": "gust",
    "0x19": "gustMaxDay",
    "0x15": "solar",
    "0x17": "uv",
    "0x0A": "windDir",
    "0x6D": "windDirAvg"
};

const RAIN_IDS = {
    "srain_piezo": "rainState",
    "0x0D": "rainEvent",
    "0x0E": "rainRate",
    "0x7C": "rain24h",
    "0x10": "rainDay",
    "0x11": "rainWeek",
    "0x12": "rainMonth",
    "0x13": "rainYear"
};

// Größen, für die Tagesmaximum und -minimum mitgeschrieben werden
const TRACKED = ["outTemp", "outHumidity", "inTemp", "inHumidity", "pressure", "windSpeed", "solar", "uv"];

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TREND_TOLERANCE = 5 * MINUTE;
const MAX_CLOCK_SKIPS = 20;

function toNumber(value) {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : null;
}

function parse(raw) {
    const out = {};
    const read = (list, ids) => (Array.isArray(list) ? list : []).forEach((item) => {
        const name = ids[item.id];
        if (name) out[name] = toNumber(item.val);
    });
    read(raw.common_list, COMMON_IDS);
    read(raw.piezoRain, RAIN_IDS);

    const indoor = Array.isArray(raw.wh25) ? raw.wh25[0] : null;
    if (indoor) {
        out.inTemp = toNumber(indoor.intemp);
        out.inHumidity = toNumber(indoor.inhumi);
        out.pressure = toNumber(indoor.rel);
    }
    if (Object.values(out).every((v) => v === null)) {
        throw new Error("Antwort der Station enthält keine bekannten Messwerte");
    }
    return out;
}

function dayKey(time, timezone) {
    // sv-SE liefert JJJJ-MM-TT
    return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date(time));
}

class Tracker {
    constructor(timezone, state) {
        this.timezone = timezone;
        this.skipped = 0;
        const valid = state && typeof state === "object" && Array.isArray(state.samples) && state.extremes;
        this.state = valid ? state : this.emptyState();
    }

    emptyState() {
        return { day: null, extremes: {}, gustMax: null, samples: [], last: 0 };
    }

    update(values, now) {
        const s = this.state;

        // Der Raspberry hat keine Uhr mit Batterie. Nach dem Start kann die Zeit
        // kurz in der Vergangenheit liegen, dann wird nichts mitgeschrieben.
        if (now < s.last - MINUTE) {
            this.skipped++;
            if (this.skipped < MAX_CLOCK_SKIPS) return;
            this.state = this.emptyState();
            this.skipped = 0;
            this.update(values, now);
            return;
        }
        this.skipped = 0;

        const day = dayKey(now, this.timezone);
        if (day !== s.day) {
            s.day = day;
            s.extremes = {};
        }

        TRACKED.forEach((name) => {
            const v = values[name];
            if (v === null || v === undefined) return;
            const e = s.extremes[name] || (s.extremes[name] = { max: v, maxAt: now, min: v, minAt: now });
            if (v > e.max) { e.max = v; e.maxAt = now; }
            if (v < e.min) { e.min = v; e.minAt = now; }
        });

        // Das Böenmaximum führt die Station selbst. Die Uhrzeit ist nur bekannt,
        // wenn wir die Änderung ohne Messlücke miterlebt haben.
        const gustMax = values.gustMaxDay;
        if (gustMax !== null && gustMax !== undefined && (!s.gustMax || s.gustMax.value !== gustMax)) {
            const witnessed = s.gustMax && now - s.last < TREND_TOLERANCE;
            s.gustMax = { value: gustMax, at: witnessed ? now : null };
        }

        const prev = s.samples[s.samples.length - 1];
        if (!prev || now - prev.t >= MINUTE - 1000) {
            s.samples.push({ t: now, outTemp: values.outTemp, pressure: values.pressure, rainYear: values.rainYear });
        }
        s.samples = s.samples.filter((x) => now - x.t <= HOUR + TREND_TOLERANCE);
        s.last = now;
    }

    // Messwert von vor einer Stunde, sonst null
    hourAgo(name, now) {
        let best = null;
        this.state.samples.forEach((x) => {
            const off = Math.abs(now - x.t - HOUR);
            if (off <= TREND_TOLERANCE && x[name] !== null && x[name] !== undefined && (!best || off < best.off)) {
                best = { off, value: x[name], t: x.t };
            }
        });
        return best;
    }

    change(name, values, now) {
        const old = this.hourAgo(name, now);
        return old && values[name] !== null && values[name] !== undefined ? values[name] - old.value : null;
    }

    rainHour(values, now) {
        if (values.rain24h === 0) return 0;
        const old = this.hourAgo("rainYear", now);
        if (!old || values.rainYear === null || values.rainYear === undefined) return null;
        // Zuwächse summieren, damit der Jahreswechsel (Zähler springt auf 0) nicht stört
        let sum = 0;
        let last = old.value;
        this.state.samples.filter((x) => x.t > old.t).map((x) => x.rainYear).concat(values.rainYear).forEach((v) => {
            if (v === null || v === undefined) return;
            sum += v >= last ? v - last : v;
            last = v;
        });
        return sum;
    }

    snapshot(values, now) {
        // Bei falsch gehender Uhr passen die gespeicherten Werte nicht zum "heute"
        const clockOk = this.skipped === 0;
        return {
            time: now,
            values,
            extremes: clockOk ? this.state.extremes : {},
            gustMax: this.state.gustMax,
            trends: {
                outTemp: clockOk ? this.change("outTemp", values, now) : null,
                pressure: clockOk ? this.change("pressure", values, now) : null
            },
            rainHour: clockOk ? this.rainHour(values, now) : null
        };
    }
}

module.exports = { parse, Tracker, dayKey };
