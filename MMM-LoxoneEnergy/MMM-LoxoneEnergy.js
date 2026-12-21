/* global Module, Log */

Module.register("MMM-LoxoneEnergy", {
    defaults: {
        host: "192.168.178.91",
        offlineAfter: 30 * 1000 // kurze Neuverbindungen nicht anzeigen
    },

    // Symbole, gezeichnet um den Nullpunkt
    icons: {
        wallbox: "M-13 6v-6l4-8h18l4 8v6zM-13 0h26M-8 6v4M8 6v4",
        pv: "M-12 10l4-12h16l4 12zM-10 4h20M0-2v12M0-13v5M-10-10l3 4M10-10l-3 4",
        heatpump: "M0-13c2 7 9 9 9 16a9 9 0 0 1-18 0c0-4 3-5 4-9 2 2 3 3 3 5 2-3 3-7 2-12z",
        grid: "M-9 13L-2-13h4L9 13M-10-5h20M-12 1h24M-6 3L8 13M6 3L-8 13",
        battery: "M-13-7h23v14h-23zM10-3h4v6h-4M0-5l-5 6h5l-2 5",
        rest: "M2-14l-10 16h8l-3 12 11-16h-8z",
        load: "M2-14l-10 16h8l-3 12 11-16h-8z"
    },

    start: function () {
        Log.info("Starting module: " + this.name);
        this.payload = null;
        this.layoutKey = "";
        this.offlineTimer = null;
        this.wrapper = document.createElement("div");
        this.wrapper.className = "eco eco-energy eco-message";
        this.wrapper.innerHTML = "<h2>Energiefluss</h2><div class=\"energy-body\">Verbinde mit Loxone …</div>";
        this.subscribe();
        // Nach einem Neustart des Servers erneut anmelden
        setInterval(() => this.subscribe(), 60 * 1000);
    },

    subscribe: function () {
        this.sendSocketNotification("LOXONE_SUBSCRIBE", { host: this.config.host });
    },

    getStyles: function () {
        return ["MMM-LoxoneEnergy.css"];
    },

    // Das Element bleibt bestehen und wird nur aktualisiert, damit die Punkte ruhig weiterlaufen
    getDom: function () {
        return this.wrapper;
    },

    socketNotificationReceived: function (notification, payload) {
        if (notification !== "LOXONE_DATA") return;
        this.payload = payload;
        this.render();
    },

    render: function () {
        const { connected, message, nodes } = this.payload;
        const body = this.wrapper.querySelector(".energy-body");

        if (connected) {
            clearTimeout(this.offlineTimer);
            this.offlineTimer = null;
            this.setOffline(false);
        } else if (message && !this.offlineTimer) {
            this.offlineTimer = setTimeout(() => this.setOffline(true), this.layoutKey ? this.config.offlineAfter : 0);
        }
        if (!connected || !nodes.length) return;

        const key = nodes.map((n) => n.kind + n.title).join("|");
        if (key !== this.layoutKey) {
            this.layoutKey = key;
            this.wrapper.classList.remove("eco-message");
            body.innerHTML = this.drawing(nodes);
            // Namen kommen aus Loxone, deshalb als Text und nicht als HTML
            body.querySelectorAll(".energy-title").forEach((el, i) => { el.textContent = nodes[i].title; });
        }
        body.querySelectorAll(".energy-node").forEach((el, i) => this.updateNode(el, nodes[i]));
    },

    setOffline: function (offline) {
        this.wrapper.classList.toggle("eco-stale", offline && this.layoutKey !== "");
        this.wrapper.querySelector("h2").textContent = "Energiefluss" + (offline && this.layoutKey ? " · keine Verbindung" : "");
        if (offline && !this.layoutKey) this.wrapper.querySelector(".energy-body").textContent = this.payload.message;
    },

    // Leistung in kW: Netz und Batterie positiv = liefert ins Haus, negativ = nimmt auf
    flow: function (node) {
        const watts = node.power === null ? 0 : Math.round(node.power * 1000);
        if (watts === 0) return "idle";
        const source = node.kind === "pv" || ((node.kind === "grid" || node.kind === "battery") && watts > 0);
        const green = node.kind === "pv" || ((node.kind === "grid" || node.kind === "battery") && watts < 0);
        return (source ? "in " : "out ") + (green ? "green" : "orange");
    },

    format: function (power) {
        if (power === null) return "–";
        const watts = Math.abs(Math.round(power * 1000));
        return watts < 1000 ? watts + " W" : (watts / 1000).toFixed(1).replace(".", ",") + " kW";
    },

    updateNode: function (el, node) {
        const cls = "energy-node " + this.flow(node);
        if (el.getAttribute("class") !== cls) el.setAttribute("class", cls);
        el.querySelector(".energy-power").textContent = this.format(node.power);
        if (node.charge !== null) el.querySelector(".energy-title").textContent = node.title + " " + Math.round(node.charge) + " %";
    },

    drawing: function (nodes) {
        const parts = nodes.map((node, i) => {
            const angle = (2 * Math.PI * i) / nodes.length;
            const x = Math.round(104 * Math.sin(angle));
            const y = Math.round(-128 * Math.cos(angle));
            const left = x < 0;
            const textX = x + (left ? -39 : 39);
            const anchor = left ? "end" : "start";
            return `<g class="energy-node idle">
                <line x2="${x}" y2="${y}"/>
                <circle class="energy-dot" r="5" style="--x:${x}px;--y:${y}px"/>
                <circle class="energy-ring" cx="${x}" cy="${y}" r="30"/>
                <path transform="translate(${x} ${y})" d="${this.icons[node.kind]}"/>
                <text class="energy-power" x="${textX}" y="${y - 1}" text-anchor="${anchor}"></text>
                <text class="energy-title" x="${textX}" y="${y + 17}" text-anchor="${anchor}"></text>
            </g>`;
        });
        return `<svg viewBox="-232 -160 464 320">${parts.join("")}<circle class="energy-hub" r="8"/></svg>`;
    }
});
