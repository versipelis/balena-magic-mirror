/* global Module, Log, SunCalc */

Module.register("MMM-EcowittLocal", {
    defaults: {
        stationUrl: "http://192.168.178.98/get_livedata_info",
        updateInterval: 30 * 1000,
        displayMode: "outdoor", // "outdoor", "indoor", "pressure", "wind", "rain", "solar", "sky"
        timezone: "Europe/Berlin",
        latitude: null, // nur für "sky": Sonnenauf- und -untergang
        longitude: null,
        staleAfter: 5 * 60 * 1000 // danach gelten Werte als veraltet
    },

    tiles: {
        outdoor: "outdoorTile",
        indoor: "indoorTile",
        pressure: "pressureTile",
        wind: "windTile",
        rain: "rainTile",
        solar: "solarTile",
        sky: "skyTile"
    },

    start: function () {
        Log.info("Starting module: " + this.name);
        this.snapshot = null;
        this.error = null;
        this.subscribe();
        // Regelmäßig erneut anmelden: nach einem Neustart des Servers kennt er uns nicht mehr
        setInterval(() => {
            this.subscribe();
            this.updateDom();
        }, 60 * 1000);
    },

    subscribe: function () {
        this.sendSocketNotification("ECOWITT_SUBSCRIBE", {
            url: this.config.stationUrl,
            updateInterval: this.config.updateInterval,
            timezone: this.config.timezone
        });
    },

    getStyles: function () {
        return ["MMM-EcowittLocal.css"];
    },

    getScripts: function () {
        return ["suncalc.js"];
    },

    socketNotificationReceived: function (notification, payload) {
        if (payload.url !== this.config.stationUrl) return;
        if (notification === "ECOWITT_DATA") {
            const known = this.snapshot && this.snapshot.time === payload.time;
            this.snapshot = payload;
            this.error = null;
            if (!known) this.updateDom();
        } else if (notification === "ECOWITT_ERROR") {
            this.error = payload.message;
            if (!this.snapshot) this.updateDom();
        }
    },

    getDom: function () {
        const mode = this.config.displayMode;
        const wrapper = document.createElement("div");
        wrapper.className = "eco eco-" + mode;

        if (!this.tiles[mode]) {
            wrapper.textContent = "Unbekannter displayMode: " + mode;
            return wrapper;
        }
        if (mode === "sky") {
            wrapper.innerHTML = this.skyTile();
            return wrapper;
        }
        if (!this.snapshot) {
            wrapper.textContent = this.error ? "Wetterstation nicht erreichbar" : "Lade Wetterdaten …";
            wrapper.classList.add("eco-message");
            return wrapper;
        }

        wrapper.innerHTML = this[this.tiles[mode]](this.snapshot);
        if (Date.now() - this.snapshot.time > this.config.staleAfter) {
            wrapper.classList.add("eco-stale");
            const title = wrapper.querySelector("h2");
            if (title) title.textContent += " · Stand " + this.clock(this.snapshot.time);
        }
        return wrapper;
    },

    /* ---------- Formatierung ---------- */

    num: function (value, digits) {
        if (value === null || value === undefined) return "–";
        const text = value.toFixed(digits);
        return (Number(text) === 0 ? text.replace("-", "") : text.replace("-", "−")).replace(".", ",");
    },

    clock: function (time) {
        if (!time) return "–";
        return new Date(time).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: this.config.timezone });
    },

    maxMin: function (name, digits, unit) {
        const e = this.snapshot.extremes[name] || {};
        return `<div class="eco-pair">
            <div><div class="eco-max">↑ ${this.num(e.max, digits)}${unit}</div><div class="eco-time">${this.clock(e.maxAt)}</div></div>
            <div><div class="eco-min">↓ ${this.num(e.min, digits)}${unit}</div><div class="eco-time">${this.clock(e.minAt)}</div></div>
        </div>`;
    },

    trend: function (value, unit) {
        if (value === null || value === undefined) return `<div class="eco-dim">Trend –</div>`;
        const rounded = Math.round(value * 10) / 10;
        const arrow = rounded > 0 ? `<span class="eco-max">↗</span> ` : rounded < 0 ? `<span class="eco-min">↘</span> ` : "";
        return `<div>${arrow}${this.num(Math.abs(rounded), 1)} <span class="eco-dim">${unit}</span></div>`;
    },

    big: function (label, value, unit) {
        return `<div class="eco-dim">${label}</div><div class="eco-big">${value}${unit ? ` <small>${unit}</small>` : ""}</div>`;
    },

    line: function (label, value) {
        return `<div class="eco-line"><span class="eco-dim">${label}</span> <span class="eco-ok">${value}</span></div>`;
    },

    /* ---------- Kacheln ---------- */

    outdoorTile: function (s) {
        const v = s.values;
        return `<h2>Außen</h2><div class="eco-two">
            <div>${this.big("Temperatur", this.num(v.outTemp, 1), "°C")}${this.trend(s.trends.outTemp, "°C/h")}
                ${this.maxMin("outTemp", 1, "°")}${this.line("VPD", this.num(v.vpd, 3) + " kPa")}</div>
            <div>${this.big("Luftfeuchte", this.num(v.outHumidity, 0), "%")}${this.maxMin("outHumidity", 0, " %")}
                ${this.line("Gefühlt", this.num(v.feelsLike, 1) + " °C")}${this.line("Taupunkt", this.num(v.dewPoint, 1) + " °C")}</div>
        </div>`;
    },

    indoorTile: function (s) {
        const v = s.values;
        return `<h2>Innen</h2><div class="eco-two">
            <div>${this.big("Temperatur", this.num(v.inTemp, 1), "°C")}${this.maxMin("inTemp", 1, "°")}</div>
            <div>${this.big("Luftfeuchte", this.num(v.inHumidity, 0), "%")}${this.maxMin("inHumidity", 0, " %")}</div>
        </div>`;
    },

    pressureTile: function (s) {
        return `<h2>Luftdruck</h2><div class="eco-two eco-middle">
            <div><span class="eco-medium">${this.num(s.values.pressure, 1)}</span> <span class="eco-dim">hPa</span>
                ${this.trend(s.trends.pressure, "hPa/h")}</div>
            ${this.maxMin("pressure", 1, "")}
        </div>`;
    },

    windTile: function (s) {
        const v = s.values;
        const speed = s.extremes.windSpeed || {};
        const gust = s.gustMax || {};
        const side = (label, value, max, at) => `<div>${this.big(label, this.num(value, 1))}
            <div class="eco-max">↑ ${this.num(max, 1)} km/h</div><div class="eco-time">${this.clock(at)}</div></div>`;
        return `<h2>Wind</h2><div class="eco-wind-grid">
            ${side("Wind", v.windSpeed, speed.max, speed.maxAt)}
            ${this.compass(v.windDir, v.windDirAvg)}
            ${side("Böe", v.gust, gust.value, gust.at)}
        </div>`;
    },

    compass: function (direction, average) {
        const known = (d) => d !== null && d !== undefined;
        const names = ["N", "NNO", "NO", "ONO", "O", "OSO", "SO", "SSO", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
        let svg = `<circle r="88" class="eco-ring"/>`;
        for (let deg = 0; deg < 360; deg += 10) {
            const major = deg % 30 === 0;
            svg += `<path transform="rotate(${deg})" d="M0-86v${major ? 10 : 4}" class="${major ? "eco-tick-major" : "eco-tick"}"/>`;
            if (major) {
                const rad = deg * Math.PI / 180;
                svg += `<text x="${(66 * Math.sin(rad)).toFixed(1)}" y="${(4 - 66 * Math.cos(rad)).toFixed(1)}" class="eco-deg">${deg}</text>`;
            }
        }
        // Der Pfeil sitzt dort, wo der Wind herkommt, und zeigt nach innen
        const arrow = (deg, cls) => known(deg) ? `<path transform="rotate(${deg})" d="M0-84l-10-24 10 6 10-6z" class="${cls}"/>` : "";
        svg += arrow(average, "eco-arrow-avg") + arrow(direction, "eco-arrow");
        svg += `<text y="4" class="eco-dir">${known(direction) ? names[Math.round(direction / 22.5) % 16] : "–"}</text>`;
        svg += `<text y="30" class="eco-dir-deg">${known(direction) ? direction + "°" : ""}</text>`;
        return `<svg class="eco-compass" viewBox="-115 -115 230 230">${svg}</svg>`;
    },

    rainTile: function (s) {
        const v = s.values;
        const mm = (x) => this.num(x, 1) + " mm";
        let state = "–";
        if (v.rainState > 0 || v.rainRate > 0) state = "Regen";
        else if (v.rainState === 0) state = "Kein Regen";
        const rows = [
            ["Zustand", state], ["Ereignis", mm(v.rainEvent)], ["Stunde", mm(s.rainHour)], ["24 Stunden", mm(v.rain24h)],
            ["Woche", mm(v.rainWeek)], ["Monat", mm(v.rainMonth)], ["Jahr", mm(v.rainYear)]
        ];
        return `<h2>Regen</h2><div class="eco-rain-grid">
            <div>${this.big("Rate mm/h", this.num(v.rainRate, 1))}<div class="eco-gap"></div>${this.big("Heute mm", this.num(v.rainDay, 1))}</div>
            <div>${rows.map((r) => `<div class="eco-row"><span class="eco-dim">${r[0]}</span><span class="eco-ok">${r[1]}</span></div>`).join("")}</div>
        </div>`;
    },

    solarTile: function (s) {
        const v = s.values;
        const max = (name, digits) => this.num((s.extremes[name] || {}).max, digits);
        return `<h2>Sonne</h2><div class="eco-two">
            <div><div class="eco-dim">Helligkeit</div><div class="eco-small">${this.num(v.solar, 1)} <span class="eco-dim">klx</span></div><div class="eco-max">↑ ${max("solar", 1)}</div></div>
            <div><div class="eco-dim">UV-Index</div><div class="eco-small">${this.num(v.uv, 0)}</div><div class="eco-max">↑ ${max("uv", 0)}</div></div>
        </div>`;
    },

    // Sonnenzeiten und Mond für die Kopfzeile
    skyTile: function () {
        const now = new Date();
        const { latitude, longitude } = this.config;
        const sunIcon = (arrow) => `<svg class="eco-sun-icon" viewBox="0 0 32 32"><path d="M3 25h26M8 25a8 8 0 0 1 16 0M4 16l3 2M28 16l-3 2"/><path d="${arrow}"/></svg>`;
        const item = (icon, label, value) => `<div class="eco-sky-item">${icon}<div><div class="eco-time">${label}</div><div>${value}</div></div></div>`;

        let html = "";
        if (latitude !== null && longitude !== null) {
            const times = SunCalc.getTimes(now, latitude, longitude);
            html += item(sunIcon("M16 13V4M12 8l4-4 4 4"), "Aufgang", this.clock(times.sunrise));
            html += item(sunIcon("M16 4v9M12 9l4 4 4-4"), "Untergang", this.clock(times.sunset));
        }
        const phase = SunCalc.getMoonIllumination(now).phase;
        const names = ["Neumond", "Zunehmend", "Halbmond", "Zunehmend", "Vollmond", "Abnehmend", "Halbmond", "Abnehmend"];
        return html + item(this.moonIcon(phase), "Mond", names[Math.round(phase * 8) % 8]);
    },

    // phase: 0 = Neumond, 0.5 = Vollmond. Zunehmend ist die rechte Seite hell.
    moonIcon: function (phase) {
        const half = phase <= 0.5 ? phase : 1 - phase;
        const rx = (13 * Math.abs(Math.cos(2 * Math.PI * half))).toFixed(2);
        const lit = `M0-13A13 13 0 0 1 0 13A${rx} 13 0 0 ${half < 0.25 ? 0 : 1} 0-13z`;
        return `<svg class="eco-moon-icon" viewBox="-16 -16 32 32"><circle r="13"/><path d="${lit}"${phase > 0.5 ? ' transform="scale(-1 1)"' : ""}/></svg>`;
    }
});
