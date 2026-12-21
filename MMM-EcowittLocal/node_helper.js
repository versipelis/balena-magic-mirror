const NodeHelper = require("node_helper");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const { parse, Tracker } = require("./station");

const DATA_DIR = process.env.ECOWITT_DATA_DIR || path.join(__dirname, "data");
const REQUEST_TIMEOUT = 10 * 1000;
const MIN_INTERVAL = 10 * 1000;
const SAVE_INTERVAL = 5 * 60 * 1000; // schont die SD-Karte

module.exports = NodeHelper.create({
    start: function () {
        // Eine Abfrage pro Station, egal wie viele Kacheln sie anzeigen
        this.stations = {};
        console.log("Starting node helper for: " + this.name);
    },

    stop: function () {
        Object.values(this.stations).forEach((station) => {
            clearInterval(station.timer);
            this.save(station);
        });
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification !== "ECOWITT_SUBSCRIBE") return;

        let station = this.stations[payload.url];
        if (station) {
            if (station.snapshot) this.sendSocketNotification("ECOWITT_DATA", station.snapshot);
            return;
        }

        station = {
            url: payload.url,
            file: path.join(DATA_DIR, payload.url.replace(/[^a-zA-Z0-9.]+/g, "_") + ".json"),
            busy: false,
            savedAt: Date.now(),
            snapshot: null
        };
        station.tracker = new Tracker(payload.timezone, this.load(station.file));
        this.stations[payload.url] = station;

        const interval = Math.max(Number(payload.updateInterval) || 0, MIN_INTERVAL);
        station.timer = setInterval(() => this.poll(station), interval);
        this.poll(station);
    },

    poll: async function (station) {
        if (station.busy) return;
        station.busy = true;
        try {
            const values = parse(JSON.parse(await this.request(station.url)));
            const now = Date.now();
            station.tracker.update(values, now);
            station.snapshot = Object.assign({ url: station.url }, station.tracker.snapshot(values, now));
            this.sendSocketNotification("ECOWITT_DATA", station.snapshot);
            if (now - station.savedAt >= SAVE_INTERVAL) this.save(station);
        } catch (error) {
            console.error("[MMM-EcowittLocal] Abfrage fehlgeschlagen: " + error.message);
            this.sendSocketNotification("ECOWITT_ERROR", { url: station.url, message: error.message });
        } finally {
            station.busy = false;
        }
    },

    request: function (url) {
        return new Promise((resolve, reject) => {
            const client = url.startsWith("https") ? https : http;
            const req = client.get(url, (res) => {
                let body = "";
                res.setEncoding("utf8");
                res.on("data", (chunk) => { body += chunk; });
                res.on("error", reject);
                res.on("end", () => {
                    if (res.statusCode === 200) resolve(body);
                    else reject(new Error("HTTP " + res.statusCode));
                });
            });
            // Gesamtzeit begrenzen, damit eine hängende Station die Abfrage nicht blockiert
            const timer = setTimeout(() => req.destroy(new Error("Zeitüberschreitung")), REQUEST_TIMEOUT);
            req.on("error", reject);
            req.on("close", () => {
                clearTimeout(timer);
                reject(new Error("Verbindung abgebrochen")); // ohne Wirkung, wenn schon erledigt
            });
        });
    },

    load: function (file) {
        try {
            return JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (error) {
            if (error.code !== "ENOENT") console.error("[MMM-EcowittLocal] Tageswerte nicht lesbar: " + error.message);
            return null;
        }
    },

    save: function (station) {
        station.savedAt = Date.now();
        try {
            fs.mkdirSync(path.dirname(station.file), { recursive: true });
            // Erst daneben schreiben, dann umbenennen: ein Stromausfall zerstört die Datei nicht
            fs.writeFileSync(station.file + ".tmp", JSON.stringify(station.tracker.state));
            fs.renameSync(station.file + ".tmp", station.file);
        } catch (error) {
            console.error("[MMM-EcowittLocal] Tageswerte nicht gespeichert: " + error.message);
        }
    }
});
