/* Nur lesender Zugriff auf den Loxone Miniserver über dessen WebSocket.
 * Ablauf laut "Communicating with the Miniserver" V17: Schlüsseltausch,
 * verschlüsselte Token-Anmeldung, Strukturdatei, Zustandsmeldungen.
 * Das Passwort verlässt den Spiegel nur als Hash in einem verschlüsselten Befehl. */

const crypto = require("crypto");
const http = require("http");
const { EventEmitter } = require("events");
const WebSocket = require("ws");

const CLIENT_UUID = "6d61676d-6972-726f-7230000000000001";
const PERMISSION_WEB = 2; // kurzlebiges Token
const COMMAND_TIMEOUT = 15 * 1000;
const KEEPALIVE_INTERVAL = 60 * 1000;
const SILENCE_LIMIT = 150 * 1000;

const TYPE_VALUES = 2;
const TYPE_OUT_OF_SERVICE = 5;

class LoginError extends Error {}

function parseUuid(buf, o) {
    const hex = (n, len) => n.toString(16).padStart(len, "0");
    return [hex(buf.readUInt32LE(o), 8), hex(buf.readUInt16LE(o + 4), 4), hex(buf.readUInt16LE(o + 6), 4), buf.toString("hex", o + 8, o + 16)].join("-");
}

// Wertetabelle: je 16 Byte UUID und 8 Byte Zahl
function parseValues(buf) {
    const out = {};
    for (let o = 0; o + 24 <= buf.length; o += 24) out[parseUuid(buf, o)] = buf.readDoubleLE(o + 16);
    return out;
}

// Baut aus der Strukturdatei die Knoten des Energieflussmonitors
function findNodes(structure) {
    const controls = structure.controls || {};
    const monitor = Object.values(controls).find((c) => c.type === "EFM");
    if (!monitor) throw new LoginError("Energieflussmonitor ist für den Benutzer nicht freigegeben");
    const kinds = { Production: "pv", Grid: "grid", Storage: "battery", Wallbox: "wallbox" };
    return (monitor.details.nodes || []).map((n) => {
        const control = controls[n.ctrlUuid];
        let kind = kinds[n.nodeType] || "load";
        if (n.isRest) kind = "rest";
        else if (kind === "load" && /heat/.test(n.icon || "")) kind = "heatpump";
        return {
            title: kind === "battery" ? "Batterie" : n.title,
            kind,
            powerState: n.actualEfmState,
            chargeState: (kind === "battery" && control && control.states && control.states.storage) || null
        };
    });
}

function getJson(host, path) {
    return new Promise((resolve, reject) => {
        const req = http.get({ host, path, timeout: COMMAND_TIMEOUT }, (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (d) => { body += d; });
            res.on("error", reject);
            res.on("end", () => {
                try { resolve(JSON.parse(body)); } catch (e) { reject(new Error("Unerwartete Antwort, HTTP " + res.statusCode)); }
            });
        });
        req.on("timeout", () => req.destroy(new Error("Zeitüberschreitung")));
        req.on("error", reject);
    });
}

/* Ereignisse: "nodes" (Knotenliste), "values" ({uuid: Zahl}), "close" (Fehler oder null, genau einmal) */
class LoxoneConnection extends EventEmitter {
    constructor({ host, user, password }) {
        super();
        Object.assign(this, { host, user, password });
        this.pending = null;
        this.nextType = 0;
        this.closed = false;
    }

    async open() {
        try {
            const answer = await getJson(this.host, "/jdev/sys/getPublicKey");
            const der = Buffer.from(answer.LL.value.replace(/-----[^-]+-----/g, "").replace(/\s/g, ""), "base64");
            this.publicKey = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
            if (this.closed) return;
            await this.connect();
            await this.login();
            const structure = JSON.parse(await this.send("data/LoxAPP3.json"));
            this.emit("nodes", findNodes(structure));
            await this.send("jdev/sps/enablebinstatusupdate");
        } catch (error) {
            this.close(error);
        }
    }

    connect() {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(`ws://${this.host}/ws/rfc6455`, "remotecontrol", { handshakeTimeout: COMMAND_TIMEOUT });
            this.socket = socket;
            this.lastMessage = Date.now();
            socket.on("open", () => {
                this.keepalive = setInterval(() => {
                    if (Date.now() - this.lastMessage > SILENCE_LIMIT) this.close(new Error("Miniserver antwortet nicht mehr"));
                    else socket.send("keepalive");
                }, KEEPALIVE_INTERVAL);
                resolve();
            });
            socket.on("error", (error) => { reject(error); this.close(error); });
            socket.on("close", (code) => {
                const error = code === 4003 ? new LoginError("Zu viele Fehlversuche, Miniserver sperrt vorübergehend") : new Error("Verbindung beendet (" + code + ")");
                reject(error);
                this.close(error);
            });
            socket.on("message", (data, isBinary) => this.receive(data, isBinary));
        });
    }

    receive(data, isBinary) {
        this.lastMessage = Date.now();
        if (!isBinary) return this.answer(data.toString());
        // Jeder Nachricht geht ein 8 Byte langer Kopf voraus, der ihren Typ nennt
        if (data.length === 8 && data[0] === 3) {
            this.nextType = data[1];
            if (this.nextType === TYPE_OUT_OF_SERVICE) this.close(new Error("Miniserver startet neu"));
            return;
        }
        if (this.nextType === TYPE_VALUES) this.emit("values", parseValues(data));
        else if (this.nextType < TYPE_VALUES) this.answer(data.toString("utf8"));
    }

    answer(text) {
        const p = this.pending;
        this.pending = null;
        if (p) { clearTimeout(p.timer); p.resolve(text); }
    }

    send(command) {
        return new Promise((resolve, reject) => {
            if (this.closed) return reject(new Error("Verbindung geschlossen"));
            const timer = setTimeout(() => { this.pending = null; reject(new Error("Zeitüberschreitung")); }, COMMAND_TIMEOUT);
            this.pending = { resolve, reject, timer };
            this.socket.send(command);
        });
    }

    async request(command) {
        const { LL } = JSON.parse(await this.send(command));
        return { code: Number(LL.code || LL.Code), value: LL.value };
    }

    async login() {
        const aesKey = crypto.randomBytes(32);
        const aesIv = crypto.randomBytes(16);
        const session = crypto.publicEncrypt(
            { key: this.publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
            Buffer.from(aesKey.toString("hex") + ":" + aesIv.toString("hex"))
        ).toString("base64");
        const exchange = await this.request("jdev/sys/keyexchange/" + session);
        if (exchange.code !== 200) throw new Error("Schlüsseltausch fehlgeschlagen (" + exchange.code + ")");

        const user = encodeURIComponent(this.user);
        const { value: key } = await this.request("jdev/sys/getkey2/" + user);
        const alg = (key.hashAlg || "SHA1").toLowerCase();
        const passwordHash = crypto.createHash(alg).update(this.password + ":" + key.salt).digest("hex").toUpperCase();
        const hash = crypto.createHmac(alg, Buffer.from(key.key, "hex")).update(this.user + ":" + passwordHash).digest("hex");

        const command = `jdev/sys/getjwt/${hash}/${user}/${PERMISSION_WEB}/${CLIENT_UUID}/magicmirror`;
        const plain = Buffer.from(`salt/${crypto.randomBytes(8).toString("hex")}/${command}\0`);
        const padded = Buffer.concat([plain, Buffer.alloc((16 - (plain.length % 16)) % 16)]);
        const cipher = crypto.createCipheriv("aes-256-cbc", aesKey, aesIv).setAutoPadding(false);
        const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
        const result = await this.request("jdev/sys/enc/" + encodeURIComponent(encrypted));
        if (result.code !== 200 || !result.value.token) throw new LoginError("Anmeldung abgelehnt (" + result.code + ")");
    }

    close(error = null) {
        if (this.closed) return;
        this.closed = true;
        clearInterval(this.keepalive);
        if (this.pending) {
            clearTimeout(this.pending.timer);
            this.pending.reject(error || new Error("Verbindung geschlossen"));
            this.pending = null;
        }
        if (this.socket) this.socket.terminate();
        this.emit("close", error);
    }
}

module.exports = { LoxoneConnection, LoginError, findNodes, parseValues };
