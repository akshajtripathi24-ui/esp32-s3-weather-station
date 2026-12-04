// The Weather Station page: the simulator (room controls, the board, its dashboard, serial monitor, JSON and PMS5003 frames),
// the hero card, and the code viewer.
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const { Sim, SCENES, C } = window.WxSim;

  // ---------------------------------------------------------------- the dashboard (same cards, alerts and AQI as dashboard.h)
  const aqi = (v) => v == null ? "" : v <= 9 ? "AQI: Good" : v <= 35.4 ? "AQI: Moderate" : v <= 55.4 ? "AQI: Sensitive groups" : v <= 125.4 ? "AQI: Unhealthy" : v <= 225.4 ? "AQI: Very unhealthy" : "AQI: Hazardous";
  const M = [
    { k: "tempC", l: "Temperature", u: "°C", d: 1, c: "#38bdf8", n: (x) => x.tempF == null ? "" : x.tempF.toFixed(1) + " °F", bad: (v) => v > 45 || v < 0 },
    { k: "humidity", l: "Humidity", u: "%", d: 1, c: "#fb923c", n: () => "relative", bad: (v) => v > 85 || v < 20 },
    { k: "pressure", l: "Pressure", u: "hPa", d: 1, c: "#a78bfa", n: () => "barometric", bad: (v) => v < 550 || v > 1400 },
    { k: "ppm", l: "Air quality", u: "ppm", d: 0, c: "#4ade80", n: (x) => x.ratio == null ? "CO₂-equivalent" : "CO₂-eq · Rs/Ro " + x.ratio.toFixed(2), bad: (v) => v > 1600 },
    { k: "pm1", l: "PM1.0", u: "µg/m³", d: 0, c: "#facc15", n: () => "ultrafine", bad: () => false },
    { k: "pm25", l: "PM2.5", u: "µg/m³", d: 0, c: "#f472b6", n: (x) => aqi(x.pm25), bad: (v) => v > 65 },
    { k: "pm10", l: "PM10", u: "µg/m³", d: 0, c: "#2dd4bf", n: () => "coarse dust", bad: (v) => v > 150 },
  ];
  const HIST = 300;
  let hist = {}, sel = 0, last = null, lastAlertKey = "";
  const grid = $("dGrid");
  M.forEach((m, i) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "dcard" + (i === 0 ? " sel" : ""); b.style.setProperty("--c", m.c);
    b.setAttribute("aria-pressed", i === 0 ? "true" : "false");
    b.innerHTML = '<span class="dl">' + m.l + "<em>alert</em></span><span class=\"dv\">--</span><span class=\"dn\"></span><svg class=\"spark\" aria-hidden=\"true\"><path fill=\"none\" stroke=\"" + m.c + "\" stroke-width=\"1.6\"/></svg>";
    b.addEventListener("click", () => {
      sel = i;
      grid.querySelectorAll(".dcard").forEach((c, j) => { c.classList.toggle("sel", j === i); c.setAttribute("aria-pressed", j === i ? "true" : "false"); });
      drawChart();
    });
    grid.appendChild(b); m.el = b;
  });
  const clearHist = () => { hist = {}; M.forEach((m) => { hist[m.k] = []; }); };
  clearHist();

  function path(arr, w, h, pad) {
    const pts = arr.filter((v) => v != null);
    if (pts.length < 2) return null;
    let lo = Math.min(...pts), hi = Math.max(...pts);
    if (hi - lo < 1e-6) { hi += 1; lo -= 1; }
    const n = arr.length; let d = "", started = false;
    arr.forEach((v, i) => {
      if (v == null) { started = false; return; }
      const x = (i / (n - 1)) * w, y = pad + (1 - (v - lo) / (hi - lo)) * (h - 2 * pad);
      d += (started ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1); started = true;
    });
    return { d, lo, hi };
  }
  const size = (svg) => { const w = Math.max(10, Math.round(svg.clientWidth)), h = Math.max(10, Math.round(svg.clientHeight)); svg.setAttribute("viewBox", "0 0 " + w + " " + h); return [w, h]; };
  function drawChart() {
    const m = M[sel], svg = $("dChart"), [w, h] = size(svg), p = path(hist[m.k], w, h, 10);
    $("dChartTitle").textContent = m.l + " (" + m.u + ")";
    const line = $("dLine"), area = $("dArea");
    line.setAttribute("stroke", m.c); area.setAttribute("fill", m.c);
    if (!p) { line.setAttribute("d", ""); area.setAttribute("d", ""); $("dMax").textContent = ""; $("dMin").textContent = ""; return; }
    line.setAttribute("d", p.d);
    const simple = p.d.indexOf("M", 1) < 0;   // only fill under an unbroken line
    area.setAttribute("d", simple ? p.d + "L" + w + " " + h + "L" + p.d.slice(1, p.d.indexOf(" ")) + " " + h + "Z" : "");
    $("dMax").textContent = p.hi.toFixed(m.d); $("dMin").textContent = p.lo.toFixed(m.d);
  }
  // the dashboard's alert beep
  let audio = null, soundOn = false;
  $("dSound").addEventListener("click", () => {
    soundOn = !soundOn; $("dSound").setAttribute("aria-pressed", soundOn);
    if (soundOn && !audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { audio = null; } }
  });
  function beep() {
    if (!soundOn || !audio) return;
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = 880; g.gain.value = 0.08; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.3);
  }
  const fmtUptime = (s) => { const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return (d ? d + "d " : "") + (d || h ? h + "h " : "") + m + "m"; };
  let drawPending = false;
  function onData(x) {
    last = x;
    const alerts = [];
    M.forEach((m) => {
      let v = x[m.k]; v = typeof v === "number" ? v : null;
      hist[m.k].push(v); if (hist[m.k].length > HIST) hist[m.k].shift();
      const bad = v != null && m.bad(v); if (bad) alerts.push(m.l);
      m.v = v; m.bad_ = bad; m.note = v == null ? "no reading" : m.n(x);
    });
    const key = alerts.join(); if (key && key !== lastAlertKey) beep(); lastAlertKey = key;
    last.alerts = alerts;
    drawPending = true;
  }
  function render() {   // drawing is batched: at 10x speed, data arrives faster than the screen updates
    if (!drawPending || !last) return;
    drawPending = false;
    M.forEach((m) => {
      m.el.querySelector(".dv").innerHTML = m.v == null ? "--" : m.v.toFixed(m.d) + "<small>" + m.u + "</small>";
      m.el.querySelector(".dn").textContent = m.note;
      m.el.classList.toggle("alert", m.bad_);
      const svg = m.el.querySelector(".spark"), [w, h] = size(svg), p = path(hist[m.k].slice(-60), w, h, 3);
      svg.querySelector("path").setAttribute("d", p ? p.d : "");
    });
    const b = $("dBanner");
    if (last.alerts.length) { b.textContent = "⚠ Abnormal readings: " + last.alerts.join(", "); b.classList.add("show"); } else b.classList.remove("show");
    $("dUptime").textContent = "Uptime " + fmtUptime(last.uptime);
    $("dRssi").textContent = "Wi-Fi " + (last.rssi ? last.rssi + " dBm" : "--");
    $("dClients").textContent = "Viewers " + last.clients;
    drawChart();
    hero();
  }

  // ---------------------------------------------------------------- the serial monitor, JSON frame, PMS5003 frame, LED
  const serial = [];
  let serialDirty = false;
  const LED = { red: ["#ef4444", "Red: connecting to Wi-Fi"], purple: ["#a855f7", "Purple: no Wi-Fi, retrying"], green: ["#22c55e", "Green: online"], blue: ["#3b82f6", "Blue flash: dashboard served"], off: ["#1e293b", "Off"] };
  let frameJson = "", frameN = 0, pmsF = null;
  const sim = new Sim({
    station: {
      log: (line, ms) => { serial.push([ms, line]); if (serial.length > 80) serial.shift(); serialDirty = true; },
      led: (c) => { const [col, txt] = LED[c] || LED.off; $("rgb").style.setProperty("--led", col); $("rgb").classList.toggle("lit", c !== "off"); $("rgbTxt").textContent = txt; },
      frame: (json, n) => { frameJson = json; frameN = n; },
      pmsFrame: (f) => { pmsF = f; },
    },
    dash: { data: onData },
  });
  function renderSide() {
    if (serialDirty) {
      serialDirty = false;
      const box = $("serial"), atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 30;
      box.innerHTML = "";
      serial.forEach(([ms, line]) => {
        const d = document.createElement("div"), t = document.createElement("span");
        t.textContent = (ms / 1000).toFixed(1).padStart(7) + " s  "; d.append(t, line); box.appendChild(d);
      });
      if (atEnd) box.scrollTop = box.scrollHeight;
    }
    if (frameJson) {
      $("jsonN").textContent = "frame #" + frameN;
      $("json").textContent = JSON.stringify(JSON.parse(frameJson), null, 2);
      const api = $("apiJson"); if (api) api.textContent = JSON.stringify(JSON.parse(frameJson), null, 2);
    }
    if (pmsF) {
      const cells = $("hex").children;
      pmsF.bytes.forEach((b, i) => { cells[i].textContent = b.toString(16).toUpperCase().padStart(2, "0"); });
      $("hex").classList.toggle("bad", !pmsF.ok);
      const v = (i) => (pmsF.bytes[i] << 8) | pmsF.bytes[i + 1];
      $("hexInfo").innerHTML = pmsF.ok
        ? "PM1.0 <b>" + v(10) + "</b> · PM2.5 <b>" + v(12) + "</b> · PM10 <b>" + v(14) + "</b> µg/m³ · checksum <b class=\"ok\">✓ 0x" + pmsF.checksum.toString(16).toUpperCase().padStart(4, "0") + "</b>"
        : "<b class=\"no\">✗ checksum doesn't match</b> (added up 0x" + pmsF.sum.toString(16).toUpperCase().padStart(4, "0") + ", frame says 0x" + pmsF.checksum.toString(16).toUpperCase().padStart(4, "0") + "): thrown away";
    }
    const st = sim.st, s = sim.link.status(sim.now);
    $("dPill").className = "dpill " + s.cls; $("dPillTxt").textContent = s.text;
    $("dAge").textContent = sim.link.lastData ? "Updated " + Math.round((sim.now - sim.link.lastData) / 1000) + "s ago" : "No data yet";
    $("bUp").textContent = st.powered ? fmtUptime(Math.floor(st.m / 1000)) + " " + (Math.floor(st.m / 1000) % 60) + "s" : "off";
    $("bWifi").textContent = st.wifiUp ? "Connected (192.168.1.42)" : st.parts.router ? "Joining…" : "Down, retrying";
    $("bPms").textContent = "ok " + st.pmsGood + " · bad " + st.pmsBad;
    $("bBmp").textContent = st.bmpOk ? "Found at 0x76" : "Missing, retry every 10 s";
    $("bDht").textContent = st.dhtFails ? st.dhtFails + " bad read" + (st.dhtFails > 1 ? "s" : "") + " in a row" : "OK";
    $("bClients").textContent = st.clients.length;
  }

  // ---------------------------------------------------------------- the room's controls
  const ppmToRatio = (ppm) => Math.pow(ppm / C.ATMO_CO2, 1 / C.MQ_CURVE_B);
  const ratioToPpm = (r) => C.ATMO_CO2 * Math.pow(r, C.MQ_CURVE_B);
  const sliders = {
    sT: { k: "t", fmt: (v) => v.toFixed(1) + " °C" },
    sH: { k: "h", fmt: (v) => Math.round(v) + " %" },
    sP: { k: "p", fmt: (v) => Math.round(v) + " hPa" },
    sG: { k: "ratio", fmt: (v) => "~" + Math.round(v) + " ppm", to: ppmToRatio, from: ratioToPpm },
    sD: { k: "pm25", fmt: (v) => Math.round(v) + " µg/m³" },
  };
  const showSlider = (id) => { const s = sliders[id], el = $(id); $(id + "v").textContent = s.fmt(+el.value); };
  const syncSliders = () => Object.keys(sliders).forEach((id) => {
    const s = sliders[id], v = sim.world.target[s.k]; $(id).value = s.from ? s.from(v) : v; showSlider(id);
  });
  Object.keys(sliders).forEach((id) => $(id).addEventListener("input", () => {
    const s = sliders[id], v = +$(id).value; sim.world.set(s.k, s.to ? s.to(v) : v); showSlider(id);
    document.querySelectorAll("[data-scene]").forEach((b) => b.setAttribute("aria-pressed", "false"));
  }));
  document.querySelectorAll("[data-scene]").forEach((b) => b.addEventListener("click", () => {
    sim.world.scene(b.dataset.scene); syncSliders();
    document.querySelectorAll("[data-scene]").forEach((x) => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
  }));
  document.querySelectorAll("[data-part]").forEach((cb) => cb.addEventListener("change", () => {
    const k = cb.dataset.part; sim.st.parts[k] = k === "noise" ? cb.checked : !cb.checked;   // the boxes say "unplug …"
  }));
  $("rst").addEventListener("click", () => { sim.reset(); serial.push([0, "--- RST pressed ---"]); serialDirty = true; });
  $("reload").addEventListener("click", () => { clearHist(); last = null; frameJson = ""; sim.reload(); M.forEach((m) => { m.el.querySelector(".dv").textContent = "--"; m.el.querySelector(".dn").textContent = ""; m.el.querySelector(".spark path").setAttribute("d", ""); }); drawChart(); });
  let speed = 1;
  document.querySelectorAll("[data-speed]").forEach((b) => b.addEventListener("click", () => {
    speed = +b.dataset.speed;
    document.querySelectorAll("[data-speed]").forEach((x) => x.setAttribute("aria-pressed", x === b ? "true" : "false"));
  }));

  // ---------------------------------------------------------------- the hero card
  const heroSpark = $("heroSpark");
  function hero() {
    if (!last) return;
    $("heroTemp").textContent = last.tempC == null ? "--" : last.tempC.toFixed(1);
    $("heroHum").textContent = last.humidity == null ? "--" : Math.round(last.humidity) + "%";
    $("heroPm").textContent = last.pm25 == null ? "--" : last.pm25;
    $("heroPress").textContent = last.pressure == null ? "--" : Math.round(last.pressure);
    const [w, h] = size(heroSpark), p = path(hist.tempC.slice(-90), w, h, 6);
    heroSpark.querySelector("path").setAttribute("d", p ? p.d : "");
    $("heroMood").textContent = last.alerts && last.alerts.length ? "⚠ " + last.alerts.join(", ") : "All readings normal";
    $("heroMood").classList.toggle("bad", !!(last.alerts && last.alerts.length));
  }

  // ---------------------------------------------------------------- run it
  // the board has been running for a few minutes, so the charts already have something in them
  const hexBox = $("hex");
  for (let i = 0; i < 32; i++) {
    const s = document.createElement("span");
    s.className = i < 2 ? "h" : i < 4 ? "n" : i >= 10 && i < 16 ? "p" : i >= 30 ? "c" : "";
    hexBox.appendChild(s);
  }
  syncSliders();
  sim.advance(240000);
  render(); renderSide();
  let t = performance.now();
  setInterval(() => {
    const now = performance.now(), dt = Math.min(1500, now - t); t = now;
    sim.advance(Math.round(dt * speed / 10) * 10);
    render(); renderSide();
  }, reduced ? 250 : 100);
  setInterval(() => { $("heroClock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }, 1000);
  let rz = 0; window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { drawPending = true; render(); }, 120); });

  // ---------------------------------------------------------------- the code, straight from GitHub
  const RAW = "https://raw.githubusercontent.com/akshajtripathi24-ui/esp32-s3-weather-station/main/firmware/weather_station/";
  document.querySelectorAll("code[data-src]").forEach((el) => {
    fetch(RAW + el.dataset.src, { cache: "no-cache" }).then((r) => (r.ok ? r.text() : Promise.reject(r.status))).then((txt) => {
      el.textContent = txt.replace(/\s+$/, "");
      const info = document.querySelector('[data-lines="' + el.id + '"]');
      if (info) info.textContent = txt.split("\n").length + " lines";
      if (window.Prism) Prism.highlightElement(el);
    }).catch(() => { el.textContent = "// Couldn't load the code here. It's on GitHub:\n// https://github.com/akshajtripathi24-ui/esp32-s3-weather-station/tree/main/firmware/weather_station"; });
  });
  document.querySelectorAll("[data-copy]").forEach((btn) => btn.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText($(btn.dataset.copy).textContent); btn.textContent = "Copied ✓"; } catch (e) { btn.textContent = "Select it"; }
    setTimeout(() => { btn.textContent = "Copy"; }, 1600);
  }));
  if (window.Prism) document.querySelectorAll("pre.snip code").forEach((el) => Prism.highlightElement(el));
  window.wxSim = sim;   // handy for poking at it in the browser console
})();
