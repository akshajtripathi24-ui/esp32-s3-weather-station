// The ESP32-S3 Weather Station in JavaScript, for the project page's simulator.
//  - World:   the room the sensors measure (you change it with the scenes and sliders)
//  - Station: the firmware (firmware/weather_station/weather_station.ino), copied function by function,
//             with small stand-ins for the sensors, the Wi-Fi radio and the PMS5003's serial port
//  - Link:    the dashboard's WebSocket connection (firmware/weather_station/dashboard.h): ping, stall check, backoff
//  - Sim:     runs all three on one virtual clock in 10 ms steps, so tests can run minutes in milliseconds
(function (root) {
  "use strict";

  // the firmware's settings, same names and values
  const C = {
    DHT_INTERVAL: 2000, BMP_INTERVAL: 1000, BMP_RETRY_INTERVAL: 10000, MQ_SAMPLE_INTERVAL: 10, MQ_SAMPLES: 32,
    PMS_STALE_AFTER: 10000, BROADCAST_INTERVAL: 1000, WIFI_RETRY_INTERVAL: 15000, WIFI_GIVE_UP_LED: 20000,
    LOG_INTERVAL: 5000, DHT_MAX_FAILS: 3,
    SENSOR_VCC: 5.0, DIVIDER: 1.0, RL: 20000.0, RO: 31645.37, ATMO_CO2: 420.0, MQ_CURVE_B: -2.769034857,
  };
  const IP = "192.168.1.42";

  function rng(seed) {   // small seeded random numbers, so a test run is the same every time
    let s = (seed >>> 0) || 1;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  }

  // ---------------------------------------------------------------- the room
  // dust = how much bigger PM10 is than PM2.5
  const SCENES = {
    normal:  { t: 23.5, h: 48, p: 1013, ratio: 1.0, pm25: 8, dust: 1.5 },
    cooking: { t: 25.5, h: 64, p: 1013, ratio: 0.8, pm25: 140, dust: 1.4 },
    candles: { t: 24.5, h: 50, p: 1013, ratio: 0.5, pm25: 42, dust: 1.2 },
    storm:   { t: 21, h: 89, p: 982, ratio: 1.0, pm25: 6, dust: 1.5 },
    heat:    { t: 47, h: 17, p: 1008, ratio: 0.95, pm25: 22, dust: 2.4 },
    freezer: { t: -12, h: 72, p: 1013, ratio: 1.05, pm25: 2, dust: 1.5 },
  };
  function World(seed) {
    this.r = rng(seed || 7);
    this.target = Object.assign({}, SCENES.normal);
    Object.assign(this, SCENES.normal);
  }
  World.prototype.scene = function (name) { Object.assign(this.target, SCENES[name]); };
  World.prototype.set = function (k, v) { this.target[k] = v; };
  World.prototype.step = function (dt) {   // dt in ms: drift toward the targets, with a little natural wobble
    const s = dt / 1000, T = this.target, wob = () => (this.r() - 0.5) * Math.sqrt(s);
    const a = (this.age = (this.age || 0) + s);   // a real room is never perfectly still: slow ups and downs over a few minutes
    const wander = { t: 0.3 * Math.sin(a / 41) + 0.1 * Math.sin(a / 13 + 1), h: 1.6 * Math.sin(a / 53 + 2) + 0.6 * Math.sin(a / 17), p: 0.4 * Math.sin(a / 97 + 0.5) };
    const go = (k, rate, noise) => { this[k] += (T[k] + (wander[k] || 0) - this[k]) * Math.min(1, rate * s) + wob() * noise; };
    go("t", 0.22, 0.06); go("h", 0.28, 0.4); go("p", 0.07, 0.06); go("ratio", 0.35, 0.012); go("pm25", 0.45, 1.6); go("dust", 0.5, 0);
    this.h = Math.min(100, Math.max(0, this.h)); this.ratio = Math.max(0.2, this.ratio); this.pm25 = Math.max(0, this.pm25);
  };

  // ---------------------------------------------------------------- the board and its firmware
  // out: { log(line), led(color), frame(json, n), pmsFrame(bytes, ok) }
  function Station(world, out) {
    this.w = world; this.out = out || {}; this.r = rng(11);
    this.parts = { dht: true, bmp: true, pms: true, noise: false, router: true };
    this.powered = false; this.clients = []; this.now = 0;
  }
  const S = Station.prototype;
  S.log = function (line) { if (this.out.log) this.out.log(line, this.m); };
  S.boot = function (now) {   // power on, or the RST button
    this.clients.forEach((c) => c.serverGone && c.serverGone());
    Object.assign(this, {
      t0: now, now, m: 0, powered: true,
      live: { tempC: NaN, humidity: NaN, pressure: NaN, ratio: NaN, ppm: NaN, pm1: NaN, pm25: NaN, pm10: NaN, pmsAt: 0 },
      bmpOk: false, wifiUp: false, pmsGood: 0, pmsBad: 0, mqRs: NaN, ledFlashUntil: 0, clients: [], frames: 0,
      // the "static" variables inside each function start at 0, like in C
      dhtLast: 0, dhtFails: 0, bmpLast: 0, bmpRetry: 0, mqLast: 0, mqSum: 0, mqCount: 0, mqSmooth: -1,
      wasUp: false, mdns: false, wifiAttempt: 0, bcLast: 0, ledShown: null, everConnected: false, logLast: 0,
      frame: [], pos: 0, serial1: [], pmsNext: 1000, assoc: false, joinAt: null, lastFrame: null,
    });
    // setup()
    this.updateLedColor("red");
    this.bmpOk = this.beginBMP();
    if (!this.bmpOk) this.log("BMP280 not found on 0x76 or 0x77, retrying in 10 s");
    this.log("Connecting to Wi-Fi...");
  };
  S.powerOff = function () { this.powered = false; this.clients = []; this.updateLedColor("off"); };

  // ---- stand-ins for the hardware (not part of the sketch) ----
  S.radio = function (m) {   // the ESP32's Wi-Fi radio: joins about 2.5 s after the router is reachable
    if (!this.parts.router) { this.assoc = false; this.joinAt = null; return; }
    if (this.assoc) return;
    if (this.joinAt === null) this.joinAt = m + 2500;
    if (m >= this.joinAt) { this.assoc = true; this.joinAt = null; }
  };
  S.pmsSensor = function (m) {   // the PMS5003: one 32-byte frame about once a second
    if (!this.parts.pms || m < this.pmsNext) return;
    this.pmsNext = m + 1000;
    const w = this.w, n = () => (this.r() - 0.5);
    const pm25 = Math.max(0, Math.round(w.pm25 + n() * 2)), pm1 = Math.round(pm25 * 0.68), pm10 = Math.round(pm25 * w.dust + 2 + n() * 2);
    const words = [pm1, pm25, pm10, pm1, pm25, pm10, pm25 * 110 + 300, pm25 * 33 + 90, pm25 * 6 + 12, pm25, Math.round(pm10 / 4), Math.round(pm10 / 12), 0x9700];
    const f = [0x42, 0x4d, 0x00, 0x1c];
    words.forEach((v) => { v = Math.min(65535, Math.max(0, Math.round(v))); f.push(v >> 8, v & 255); });
    let sum = 0; for (let k = 0; k < 30; k++) sum += f[k];
    f.push((sum >> 8) & 255, sum & 255);
    if (this.parts.noise && this.r() < 0.6) { const i = 2 + Math.floor(this.r() * 30); f[i] ^= 1 << Math.floor(this.r() * 8); }   // a flipped bit on the RX wire
    this.serial1.push(...f);
  };
  S.analogReadMilliVolts = function () {   // the MQ-135 module's AO voltage, read by the 12-bit ADC (11 dB: up to ~3.1 V)
    const rs = this.w.ratio * C.RO * (1 + (this.r() - 0.5) * 0.04);
    const v = C.SENSOR_VCC * C.RL / (C.RL + rs) / C.DIVIDER;
    return Math.min(3100, Math.round(v * 1000));
  };
  S.readTemperature = function () { return this.parts.dht ? Math.round((this.w.t + (this.r() - 0.5) * 0.1) * 10) / 10 : NaN; };
  S.readHumidity = function () { return this.parts.dht ? Math.round((this.w.h + (this.r() - 0.5) * 0.3) * 10) / 10 : NaN; };
  S.readPressure = function () { return this.parts.bmp ? this.w.p * 100 + (this.r() - 0.5) * 6 : NaN; };
  S.beginBMP = function () {
    if (!this.parts.bmp) return false;
    this.log("BMP280 found at 0x76"); return true;
  };

  // ---- the sketch, function by function ----
  const num = (v, d) => (isNaN(v) ? "null" : v.toFixed(d));
  S.buildJson = function () {
    const r = this.live, m = this.m;
    const pmsFresh = r.pmsAt !== 0 && m - r.pmsAt < C.PMS_STALE_AFTER;
    const tempF = isNaN(r.tempC) ? NaN : r.tempC * 1.8 + 32;
    return '{"tempC":' + num(r.tempC, 2) + ',"tempF":' + num(tempF, 2) + ',"humidity":' + num(r.humidity, 2) + ',"pressure":' + num(r.pressure, 2) +
      ',"ratio":' + num(r.ratio, 3) + ',"ppm":' + num(r.ppm, 0) +
      ',"pm1":' + num(pmsFresh ? r.pm1 : NaN, 0) + ',"pm25":' + num(pmsFresh ? r.pm25 : NaN, 0) + ',"pm10":' + num(pmsFresh ? r.pm10 : NaN, 0) +
      ',"uptime":' + Math.floor(m / 1000) + ',"rssi":' + (this.wifiUp ? Math.round(-58 + (this.r() - 0.5) * 6) : 0) + ',"clients":' + this.clients.length + "}";
  };
  S.pollPMS5003 = function () {   // byte-by-byte state machine, never waits
    let budget = 64;
    while (this.serial1.length && budget-- > 0) {
      const byteIn = this.serial1.shift();
      if (this.pos === 0 && byteIn !== 0x42) continue;
      if (this.pos === 1 && byteIn !== 0x4d) { this.pos = byteIn === 0x42 ? 1 : 0; continue; }
      this.frame[this.pos++] = byteIn;
      if (this.pos < 32) continue;
      this.pos = 0;
      const f = this.frame, length = (f[2] << 8) | f[3];
      let sum = 0; for (let k = 0; k < 30; k++) sum += f[k];
      const checksum = (f[30] << 8) | f[31];
      const ok = length === 28 && (sum & 0xffff) === checksum;
      this.lastFrame = { bytes: f.slice(), ok, sum: sum & 0xffff, checksum };
      if (this.out.pmsFrame) this.out.pmsFrame(this.lastFrame);
      if (!ok) { this.pmsBad++; continue; }
      this.live.pm1 = (f[10] << 8) | f[11];      // atmospheric-environment values, bytes 10-15
      this.live.pm25 = (f[12] << 8) | f[13];
      this.live.pm10 = (f[14] << 8) | f[15];
      this.live.pmsAt = this.m;
      this.pmsGood++;
    }
  };
  S.pollMQ135 = function (now) {   // one sample per tick, averaged in batches of 32
    if (now - this.mqLast < C.MQ_SAMPLE_INTERVAL) return;
    this.mqLast = now;
    this.mqSum += this.analogReadMilliVolts();
    if (++this.mqCount < C.MQ_SAMPLES) return;
    let vOut = (this.mqSum / C.MQ_SAMPLES) * C.DIVIDER / 1000;
    this.mqSum = 0; this.mqCount = 0;
    if (vOut < 0.01) return;
    if (vOut > C.SENSOR_VCC - 0.01) vOut = C.SENSOR_VCC - 0.01;
    const rs = C.RL * ((C.SENSOR_VCC - vOut) / vOut);
    const r = rs / C.RO;
    this.mqSmooth = this.mqSmooth < 0 ? r : 0.9 * this.mqSmooth + 0.1 * r;
    this.mqRs = rs;
    this.live.ratio = this.mqSmooth;
    this.live.ppm = C.ATMO_CO2 * Math.pow(this.mqSmooth, C.MQ_CURVE_B);   // CO2-equivalent estimate
  };
  S.pollDHT = function (now) {
    if (now - this.dhtLast < C.DHT_INTERVAL) return;
    this.dhtLast = now;
    const t = this.readTemperature(), h = this.readHumidity();
    const ok = !isNaN(t) && !isNaN(h);
    if (ok) this.dhtFails = 0;
    else if (this.dhtFails < C.DHT_MAX_FAILS) this.dhtFails++;
    if (!ok && this.dhtFails < C.DHT_MAX_FAILS) return;   // ride out an occasional bad read
    this.live.tempC = ok ? t : NaN;
    this.live.humidity = ok ? h : NaN;
  };
  S.pollBMP = function (now) {
    if (!this.bmpOk) {
      if (now - this.bmpRetry < C.BMP_RETRY_INTERVAL) return;
      this.bmpRetry = now;
      this.bmpOk = this.beginBMP();
      if (!this.bmpOk) this.log("BMP280 not found on 0x76 or 0x77, retrying in 10 s");
      return;
    }
    if (now - this.bmpLast < C.BMP_INTERVAL) return;
    this.bmpLast = now;
    const pa = this.readPressure();
    const valid = !isNaN(pa) && pa > 30000 && pa < 120000;
    this.live.pressure = valid ? pa / 100 : NaN;
    if (!valid) this.bmpOk = false;   // re-detect on the next retry
  };
  S.pollWiFi = function (now) {
    this.wifiUp = this.assoc;
    if (this.wifiUp && !this.wasUp) {
      this.log("Connected! IP Address: http://" + IP + "  (or http://weather.local)");
      if (!this.mdns) this.mdns = true;
    }
    if (!this.wifiUp && this.wasUp) {
      this.log("Wi-Fi lost, reconnecting...");
      this.wifiAttempt = now;
      this.clients = [];   // the server drops its WebSocket clients; the browsers don't know yet
    }
    if (!this.wifiUp && now - this.wifiAttempt >= C.WIFI_RETRY_INTERVAL) this.wifiAttempt = now;   // WiFi.reconnect()
    this.wasUp = this.wifiUp;
  };
  S.broadcast = function (now) {
    if (now - this.bcLast < C.BROADCAST_INTERVAL) return;
    this.bcLast = now;
    if (this.clients.length === 0) return;
    const json = this.buildJson();
    this.frames++;
    if (this.out.frame) this.out.frame(json, this.frames);
    this.clients.slice().forEach((c) => c.message(json, this.now));
  };
  S.updateLedColor = function (color) { if (color === this.ledShown) return; this.ledShown = color; if (this.out.led) this.out.led(color); };
  S.updateLed = function (now) {   // red: connecting, purple: Wi-Fi down, green: online, blue flash: dashboard served
    let color;
    if (this.wifiUp) { this.everConnected = true; color = this.ledFlashUntil - now > 0 ? "blue" : "green"; }
    else if (!this.everConnected && now < C.WIFI_GIVE_UP_LED) color = "red";
    else color = "purple";
    this.updateLedColor(color);
  };
  S.logStatus = function (now) {
    if (now - this.logLast < C.LOG_INTERVAL) return;
    this.logLast = now;
    const r = this.live, f = (v, d) => (isNaN(v) ? "nan" : v.toFixed(d));
    this.log("T=" + f(r.tempC, 1) + "C H=" + f(r.humidity, 1) + "% P=" + f(r.pressure, 1) + "hPa | MQ Rs=" + f(this.mqRs, 0) + " ratio=" + f(r.ratio, 2) +
      " ~" + f(r.ppm, 0) + "ppm | PM1=" + f(r.pm1, 0) + " PM2.5=" + f(r.pm25, 0) + " PM10=" + f(r.pm10, 0) +
      " (frames ok=" + this.pmsGood + " bad=" + this.pmsBad + ") | WiFi=" + (this.wifiUp ? "up" : "down") + " clients=" + this.clients.length);
  };
  S.loop = function (now) {
    if (!this.powered) return;
    this.now = now;
    const m = (this.m = now - this.t0);
    this.radio(m); this.pmsSensor(m);
    this.pollWiFi(m); this.pollPMS5003(); this.pollMQ135(m); this.pollDHT(m); this.pollBMP(m);
    this.broadcast(m); this.updateLed(m); this.logStatus(m);
  };
  // the web server: GET / flashes the LED blue; a WebSocket client gets data straight away
  S.serveDashboard = function () { if (this.powered && this.wifiUp) this.ledFlashUntil = this.m + 150; };
  S.accept = function (client) {
    if (!this.powered || !this.wifiUp) return false;
    this.clients.push(client);
    client.message(this.buildJson(), this.now);
    return true;
  };
  S.drop = function (client) { this.clients = this.clients.filter((c) => c !== client); };

  // ---------------------------------------------------------------- the dashboard's connection (dashboard.h)
  // out: { data(obj, now) }
  function Link(station, out) {
    this.st = station; this.out = out || {};
    this.state = "connecting"; this.retry = 0; this.retryAt = 0; this.rtt = null; this.lastMsg = 0; this.lastData = 0;
    this.open = false; this.attempt = null; this.reconnectAt = 0; this.lastPing = 0; this.pong = null;
  }
  const L = Link.prototype;
  L.connect = function (now) {
    this.state = "connecting"; this.open = false;
    this.attempt = now + (this.st.wifiUp && this.st.powered ? 60 : 1500);   // an unreachable board fails after a moment
  };
  L.onopen = function (now) { this.retry = 0; this.state = "live"; this.lastMsg = now; this.open = true; this.ping(now); };
  L.onclose = function (now) {
    const delay = Math.min(10000, 1000 * Math.pow(2, this.retry++));
    this.state = "reconnecting"; this.retryAt = now + delay; this.rtt = null; this.open = false; this.reconnectAt = now + delay;
    this.st.drop(this);
  };
  L.message = function (json, now) { this.lastMsg = now; this.lastData = now; if (this.out.data) this.out.data(JSON.parse(json), now); };
  L.ping = function (now) {
    if (!this.open) return;
    if (this.st.powered && this.st.wifiUp && this.st.clients.includes(this)) this.pong = { at: now + 15 + Math.floor(this.st.r() * 15), sent: now };
  };
  L.tick = function (now) {
    if (this.attempt !== null && now >= this.attempt) {
      this.attempt = null;
      if (this.st.accept(this)) this.onopen(now); else this.onclose(now);
    }
    if (this.reconnectAt && now >= this.reconnectAt) { this.reconnectAt = 0; this.connect(now); }
    if (this.pong && now >= this.pong.at) { this.lastMsg = now; this.rtt = now - this.pong.sent; this.pong = null; }
    if (this.state === "live" && now - this.lastMsg > 6000) this.onclose(now);   // stream stalled: force a reconnect
    if (now - this.lastPing >= 5000) { this.lastPing = now; this.ping(now); }
  };
  L.status = function (now) {   // the pill's text, like renderStatus()
    if (this.state === "live") return { cls: "live", text: "Live" + (this.rtt != null ? " · " + this.rtt + " ms" : "") };
    if (this.state === "reconnecting") {
      const s = Math.max(0, Math.ceil((this.retryAt - now) / 1000));
      return { cls: this.retry >= 3 ? "offline" : "", text: (this.retry >= 3 ? "Offline" : "Reconnecting") + " · retry in " + s + "s" };
    }
    return { cls: "", text: "Connecting…" };
  };

  // ---------------------------------------------------------------- everything on one clock
  function Sim(o) {
    o = o || {};
    this.now = 0;
    this.world = new World(o.seed);
    this.st = new Station(this.world, o.station);
    this.link = new Link(this.st, o.dash);
    this.st.boot(0);
    this.openAt = o.openAt === undefined ? 3000 : o.openAt;   // when you open the dashboard in the browser
  }
  Sim.prototype.advance = function (ms) {
    const end = this.now + ms;
    while (this.now < end) {
      this.now += 10;
      if (this.now % 100 === 0) this.world.step(100);
      if (this.openAt !== null && this.now >= this.openAt) { this.openAt = null; this.st.serveDashboard(); this.link.connect(this.now); }
      this.st.loop(this.now);
      if (this.openAt === null) this.link.tick(this.now);
    }
  };
  Sim.prototype.reset = function () { this.st.boot(this.now); };   // the RST button
  Sim.prototype.reload = function () { this.openAt = this.now; this.link.attempt = null; this.link.reconnectAt = 0; this.link.retry = 0; this.st.drop(this.link); };

  const api = { C, SCENES, World, Station, Link, Sim, rng };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.WxSim = api;
})(this);
