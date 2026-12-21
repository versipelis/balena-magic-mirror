const NodeHelper = require("node_helper");
const { LoxoneConnection, LoginError } = require("./loxone");

const SEND_INTERVAL = 2 * 1000; // Anzeige höchstens alle 2 Sekunden aktualisieren
const RETRY_MIN = 10 * 1000;
const RETRY_MAX = 5 * 60 * 1000;
const RETRY_LOGIN = 30 * 60 * 1000; // nach abgelehnter Anmeldung lange warten, sonst sperrt der Miniserver

module.exports = NodeHelper.create({
    start: function () {
        this.host = null;
        this.connection = null;
        this.nodes = [];
        this.values = {};
        this.status = { connected: false, message: null };
        this.retryDelay = RETRY_MIN;
        this.sendTimer = null;
        this.retryTimer = null;
        this.stopped = false;
        console.log("Starting node helper for: " + this.name);
    },

    stop: function () {
        this.stopped = true;
        clearTimeout(this.retryTimer);
        clearTimeout(this.sendTimer);
        if (this.connection) this.connection.close();
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification !== "LOXONE_SUBSCRIBE") return;
        if (!this.host) {
            this.host = payload.host;
            this.connect();
        }
        this.publish();
    },

    connect: function () {
        // Zugangsdaten nur als Umgebungsvariablen: config.js ist im Heimnetz für jeden lesbar
        const user = process.env.LOXONE_USER;
        const password = process.env.LOXONE_PASSWORD;
        if (!user || !password) {
            this.setStatus(false, "Loxone-Zugangsdaten fehlen");
            return;
        }

        const connection = new LoxoneConnection({ host: this.host, user, password });
        this.connection = connection;
        connection.on("nodes", (nodes) => {
            this.nodes = nodes;
            this.values = {};
            this.watched = new Set(nodes.flatMap((n) => [n.powerState, n.chargeState]).filter(Boolean));
        });
        connection.on("values", (values) => {
            let changed = false;
            Object.keys(values).forEach((uuid) => {
                if (!this.watched || !this.watched.has(uuid) || this.values[uuid] === values[uuid]) return;
                this.values[uuid] = values[uuid];
                changed = true;
            });
            if (!changed) return;
            this.retryDelay = RETRY_MIN;
            this.status = { connected: true, message: null };
            this.schedulePublish();
        });
        connection.on("close", (error) => {
            if (this.stopped) return;
            const login = error instanceof LoginError;
            const delay = login ? RETRY_LOGIN : this.retryDelay;
            if (!login) this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX);
            console.error(`[MMM-LoxoneEnergy] ${error ? error.message : "getrennt"}, neuer Versuch in ${delay / 1000} s`);
            this.setStatus(false, login ? "Loxone: " + error.message : "Miniserver nicht erreichbar");
            this.retryTimer = setTimeout(() => this.connect(), delay);
        });
        connection.open();
    },

    setStatus: function (connected, message) {
        this.status = { connected, message };
        this.publish();
    },

    schedulePublish: function () {
        if (this.sendTimer) return;
        this.sendTimer = setTimeout(() => {
            this.sendTimer = null;
            this.publish();
        }, SEND_INTERVAL);
    },

    publish: function () {
        const read = (uuid) => (uuid && this.values[uuid] !== undefined ? this.values[uuid] : null);
        this.sendSocketNotification("LOXONE_DATA", {
            ...this.status,
            nodes: this.nodes.map((n) => ({ title: n.title, kind: n.kind, power: read(n.powerState), charge: read(n.chargeState) }))
        });
    }
});
