(() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const STORAGE_KEY = "wellnessData_v1";
  const SETTINGS_KEY = "wellnessSettings_v1";
  const STEP_LENGTH_KM = 0.00070; // broad estimate; actual stride varies
  const ACTIVE_STEP_THRESHOLD = 12;
  let data = loadData();
  let settings = loadSettings();
  let deferredInstallPrompt = null;
  let motionHandler = null;
  let tracking = false;
  let paused = false;
  let wakeLock = null;
  let lastPeakAt = 0;
  let filteredMagnitude = 0;
  let previousFiltered = 0;
  let activeSecondAccumulator = 0;
  let activeTimer = null;
  let waterUndoStack = [];
  let toastTimer = null;
  let eyeTimer = null;
  let eyeRemaining = 1200;
  let breathTimer = null;
  let breathRunning = false;
  let audioContext = null;
  let micStream = null;
  let micContext = null;
  let micFrame = null;
  let micAnalyser = null;
  let reportCheckDay = "";
  let lastDailyDate = localDateKey(new Date());

  function localDateKey(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  function loadData() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch { return {}; }
  }
  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") || {}; }
    catch { return {}; }
  }
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch { showToast("Storage is unavailable or full. Your browser may not save new logs."); }
  }
  function dayRecord(key = localDateKey(new Date())) {
    if (!data.days) data.days = {};
    if (!data.days[key]) data.days[key] = { date: key, steps: 0, distance: 0, activeSeconds: 0, waterMl: 0, waterEntries: [] };
    return data.days[key];
  }
  function showToast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }
  function fmtDate(date) {
    return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function render() {
    const today = dayRecord();
    $("todayLabel").textContent = fmtDate(new Date());
    $("stepsValue").textContent = today.steps.toLocaleString();
    $("distanceValue").textContent = (today.steps * STEP_LENGTH_KM).toFixed(2);
    $("activeValue").textContent = Math.floor(today.activeSeconds / 60);
    $("waterValue").textContent = today.waterMl.toLocaleString();
    $("waterLarge").textContent = today.waterMl.toLocaleString();
    $("stepProgress").style.width = `${Math.min(100, today.steps / 6000 * 100)}%`;
    $("stepStatus").textContent = tracking && !paused ? "Tracking movement" : (paused ? "Tracking paused" : "Sensor not started");
    $("sensorBadge").textContent = tracking && !paused ? "TRACKING" : paused ? "PAUSED" : "NOT ACTIVE";
    $("sensorBadge").classList.toggle("active", tracking && !paused);
    $("startSteps").textContent = tracking && !paused ? "Step tracking enabled" : paused ? "Resume step tracking" : "Enable step tracking";
    $("startSteps").disabled = tracking && !paused;
    $("pauseSteps").disabled = !tracking || paused;
    renderChart();
  }
  function recentRecords(count = 7) {
    const out = [];
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = localDateKey(d);
      out.push(data.days?.[key] || { date: key, steps: 0, waterMl: 0, activeSeconds: 0 });
    }
    return out;
  }
  function renderChart() {
    const canvas = $("historyChart");
    const ctx = canvas.getContext("2d");
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const width = canvas.clientWidth || 600;
    const height = 210;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const records = recentRecords();
    const max = Math.max(1000, ...records.map(r => r.steps || 0));
    const pad = { left: 34, right: 10, top: 12, bottom: 30 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;
    ctx.font = "10px DM Sans, Arial";
    ctx.textAlign = "right";
    ctx.fillStyle = "#94a3b8";
    [0, .5, 1].forEach(frac => {
      const y = pad.top + plotH * frac;
      ctx.strokeStyle = "#edf1f5";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(width - pad.right, y); ctx.stroke();
      ctx.fillText(Math.round(max * (1 - frac) / 1000) + "k", pad.left - 8, y + 3);
    });
    const slot = plotW / records.length;
    records.forEach((r, i) => {
      const barW = Math.min(26, slot * .48);
      const barH = Math.max(2, ((r.steps || 0) / max) * plotH);
      const x = pad.left + i * slot + (slot - barW) / 2;
      const y = pad.top + plotH - barH;
      ctx.fillStyle = i === records.length - 1 ? "#0d9488" : "#9bded6";
      roundRect(ctx, x, y, barW, barH, 5);
      ctx.fill();
      ctx.textAlign = "center";
      ctx.fillStyle = "#8a97a9";
      const date = new Date(`${r.date}T12:00:00`);
      ctx.fillText(date.toLocaleDateString(undefined, { weekday: "short" }), x + barW / 2, height - 9);
    });
    const total = records.reduce((s, r) => s + (r.steps || 0), 0);
    const dist = total * STEP_LENGTH_KM;
    const water = records.reduce((s, r) => s + (r.waterMl || 0), 0);
    $("weekSteps").textContent = total.toLocaleString();
    $("weekDistance").textContent = `${dist.toFixed(2)} km`;
    $("weekWater").textContent = `${water.toLocaleString()} ml`;
  }
  function roundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y); ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius); ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius); ctx.closePath();
  }

  async function requestMotionPermission() {
    if (typeof DeviceMotionEvent === "undefined") {
      throw new Error("This browser or device does not expose a motion sensor.");
    }
    if (typeof DeviceMotionEvent.requestPermission === "function") {
      const result = await DeviceMotionEvent.requestPermission();
      if (result !== "granted") throw new Error("Motion permission was not granted.");
    }
    settings.motionGranted = true;
    save();
  }
  async function acquireWakeLock() {
    if (!("wakeLock" in navigator) || document.visibilityState !== "visible") return;
    try { wakeLock = await navigator.wakeLock.request("screen"); }
    catch { /* Wake Lock is optional and browser-controlled. */ }
  }
  async function startTracking() {
    try {
      await requestMotionPermission();
      if (!motionHandler) {
        motionHandler = handleMotion;
        window.addEventListener("devicemotion", motionHandler, { passive: true });
      }
      tracking = true; paused = false;
      await acquireWakeLock();
      if (!activeTimer) {
        activeTimer = setInterval(() => {
          if (!tracking || paused) return;
          activeSecondAccumulator++;
          if (activeSecondAccumulator >= 60) {
            const r = dayRecord();
            r.activeSeconds = (r.activeSeconds || 0) + 60;
            activeSecondAccumulator = 0;
            save(); render();
          }
        }, 1000);
      }
      $("sensorMessage").textContent = "Step tracking is active while this page is running and visible. Keep your phone with you as you walk.";
      render();
      showToast("Step tracking enabled on this device.");
    } catch (err) {
      $("sensorMessage").textContent = err.message + " Try a supported mobile browser over HTTPS.";
      showToast(err.message);
    }
  }
  function handleMotion(event) {
    if (!tracking || paused || document.visibilityState !== "visible") return;
    const a = event.accelerationIncludingGravity || event.acceleration;
    if (!a || !Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) return;
    const magnitude = Math.sqrt(a.x*a.x + a.y*a.y + a.z*a.z);
    // Smooth noisy sensor readings, then detect a rising peak with a refractory period.
    filteredMagnitude = filteredMagnitude * 0.82 + magnitude * 0.18;
    const now = Date.now();
    const rising = filteredMagnitude > previousFiltered;
    const threshold = 1.15; // approximate g variation; device-specific calibration is imperfect
    if (rising && filteredMagnitude > threshold && now - lastPeakAt > 330) {
      lastPeakAt = now;
      const r = dayRecord();
      r.steps = (r.steps || 0) + 1;
      r.distance = r.steps * STEP_LENGTH_KM;
      save(); render();
    }
    previousFiltered = filteredMagnitude;
  }
  function pauseTracking() {
    paused = true;
    if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
    render();
  }
  async function resumeIfAllowed() {
    if (tracking && !paused) await acquireWakeLock();
    // Browsers do not expose a reliable persistent permission state for every sensor.
    // Do not silently request a fresh iOS permission without a user gesture.
  }

  async function fetchEnvironment() {
    if (!navigator.geolocation) { showToast("Geolocation is not supported by this browser."); return; }
    $("envAdvice").textContent = "Getting your location…";
    navigator.geolocation.getCurrentPosition(async position => {
      const { latitude, longitude } = position.coords;
      try {
        const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${latitude}&longitude=${longitude}&current=pm2_5,us_aqi&timezone=auto`;
        const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,uv_index&timezone=auto`;
        const [airRes, weatherRes] = await Promise.all([fetch(url), fetch(weatherUrl)]);
        if (!airRes.ok || !weatherRes.ok) throw new Error("Weather service unavailable.");
        const [air, weather] = await Promise.all([airRes.json(), weatherRes.json()]);
        const aqi = air.current?.us_aqi;
        const pm = air.current?.pm2_5;
        const uv = weather.current?.uv_index;
        const temp = weather.current?.temperature_2m;
        $("aqiValue").textContent = Number.isFinite(aqi) ? Math.round(aqi) : "—";
        $("aqiLabel").textContent = aqiLabel(aqi);
        $("pmValue").textContent = Number.isFinite(pm) ? Number(pm).toFixed(1) : "—";
        $("uvValue").textContent = Number.isFinite(uv) ? Number(uv).toFixed(1) : "—";
        $("uvLabel").textContent = uvLabel(uv);
        $("tempValue").textContent = Number.isFinite(temp) ? Math.round(temp) : "—";
        let advice = "Check local guidance and how you feel before heading outdoors.";
        if (Number.isFinite(aqi) && aqi > 100) advice = "Air quality is unhealthy for sensitive groups or worse. Consider reducing prolonged or strenuous outdoor activity.";
        else if (Number.isFinite(aqi) && aqi > 50) advice = "Air quality is moderate. People sensitive to air pollution may prefer lighter or shorter outdoor activity.";
        else if (Number.isFinite(uv) && uv >= 6) advice = "UV is high. Seek shade, cover up and use suitable sun protection.";
        else if (Number.isFinite(aqi) && aqi <= 50) advice = "Air quality is currently in the good range. Continue to use normal sun and weather precautions.";
        $("envAdvice").textContent = advice;
        $("envUpdated").textContent = `Updated ${new Date().toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})} · Open-Meteo`;
      } catch (error) {
        $("envAdvice").textContent = error.message + " Try again when you have an internet connection.";
      }
    }, error => {
      $("envAdvice").textContent = error.code === 1 ? "Location permission was denied. Allow location access in browser settings to check local conditions." : "Could not get your location. Check device location services and try again.";
    }, { enableHighAccuracy: false, timeout: 12000, maximumAge: 10 * 60 * 1000 });
  }
  function aqiLabel(v) {
    if (!Number.isFinite(v)) return "Unavailable";
    if (v <= 50) return "Good";
    if (v <= 100) return "Moderate";
    if (v <= 150) return "Unhealthy for sensitive groups";
    if (v <= 200) return "Unhealthy";
    if (v <= 300) return "Very unhealthy";
    return "Hazardous";
  }
  function uvLabel(v) {
    if (!Number.isFinite(v)) return "Unavailable";
    if (v < 3) return "Low";
    if (v < 6) return "Moderate";
    if (v < 8) return "High";
    if (v < 11) return "Very high";
    return "Extreme";
  }

  function addWater(ml) {
    const r = dayRecord();
    r.waterEntries = r.waterEntries || [];
    r.waterEntries.push({ ml, at: Date.now() });
    r.waterMl = (r.waterMl || 0) + ml;
    waterUndoStack.push({ date: r.date, ml });
    save(); render();
  }
  function undoWater() {
    const item = waterUndoStack.pop();
    if (item) {
      const r = data.days?.[item.date];
      if (r) {
        r.waterMl = Math.max(0, (r.waterMl || 0) - item.ml);
        r.waterEntries = (r.waterEntries || []).slice(0, -1);
        save(); render();
      }
    } else showToast("No recent water entry to undo in this session.");
  }

  function drawTone(frequency = 440, duration = .12) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioContext) audioContext = new AudioCtx();
      if (audioContext.state === "suspended") audioContext.resume();
      const osc = audioContext.createOscillator();
      const gain = audioContext.createGain();
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(.0001, audioContext.currentTime);
      gain.gain.exponentialRampToValueAtTime(.07, audioContext.currentTime + .02);
      gain.gain.exponentialRampToValueAtTime(.0001, audioContext.currentTime + duration);
      osc.connect(gain); gain.connect(audioContext.destination);
      osc.start(); osc.stop(audioContext.currentTime + duration + .02);
    } catch {}
  }
  function startBreathing() {
    if (breathRunning) { stopBreathing(); return; }
    breathRunning = true;
    $("breathBtn").textContent = "Stop exercise";
    const phases = [
      { name: "Breathe in", cls: "inhale", seconds: 4, hz: 440 },
      { name: "Hold", cls: "hold", seconds: 7, hz: 520 },
      { name: "Breathe out", cls: "exhale", seconds: 8, hz: 360 }
    ];
    let phase = 0, remaining = phases[0].seconds;
    const showPhase = () => {
      const p = phases[phase];
      $("breathPhase").textContent = p.name;
      $("breathCircle").className = `breath-circle ${p.cls}`;
      $("breathStatus").textContent = `${remaining} seconds`;
      drawTone(p.hz, .10);
    };
    showPhase();
    breathTimer = setInterval(() => {
      remaining--;
      if (remaining <= 0) {
        phase = (phase + 1) % phases.length;
        remaining = phases[phase].seconds;
        showPhase();
      } else $("breathStatus").textContent = `${remaining} seconds`;
    }, 1000);
  }
  function stopBreathing() {
    breathRunning = false; clearInterval(breathTimer);
    $("breathBtn").textContent = "Start breathing";
    $("breathCircle").className = "breath-circle";
    $("breathPhase").textContent = "Ready";
    $("breathStatus").textContent = "Pause if uncomfortable. No need to force your breath.";
  }

  function updateEyeDisplay() {
    const m = Math.floor(eyeRemaining / 60), s = eyeRemaining % 60;
    $("eyeTimer").textContent = `${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}`;
  }
  function startEyeTimer() {
    if (eyeTimer) { clearInterval(eyeTimer); eyeTimer = null; $("eyeStart").textContent = "Start"; return; }
    if (eyeRemaining <= 0) eyeRemaining = 1200;
    $("eyeStart").textContent = "Pause";
    eyeTimer = setInterval(() => {
      eyeRemaining--;
      updateEyeDisplay();
      if (eyeRemaining <= 0) {
        clearInterval(eyeTimer); eyeTimer = null;
        $("eyeStart").textContent = "Start";
        $("eyeStatus").textContent = "Time for a 20-second distance break.";
        showToast("Eye break: look into the distance for 20 seconds.");
        eyeRemaining = 1200; updateEyeDisplay();
      }
    }, 1000);
  }
  function resetEyeTimer() {
    clearInterval(eyeTimer); eyeTimer = null; eyeRemaining = 1200;
    $("eyeStart").textContent = "Start"; $("eyeStatus").textContent = "A reminder timer for screen breaks.";
    updateEyeDisplay();
  }

  async function toggleNoiseMeter() {
    if (micStream) { stopNoiseMeter(); return; }
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast("Microphone access requires a supported browser and secure HTTPS connection."); return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      micContext = new AudioCtx();
      const source = micContext.createMediaStreamSource(micStream);
      micAnalyser = micContext.createAnalyser();
      micAnalyser.fftSize = 2048;
      source.connect(micAnalyser);
      const buffer = new Uint8Array(micAnalyser.fftSize);
      $("noiseBtn").textContent = "Stop microphone meter";
      $("noiseStatus").textContent = "Listening locally — no audio is recorded.";
      const draw = () => {
        if (!micAnalyser) return;
        micAnalyser.getByteTimeDomainData(buffer);
        let sum = 0;
        for (let i = 0; i < buffer.length; i++) {
          const v = (buffer[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / buffer.length);
        const dbfs = rms > 0 ? 20 * Math.log10(rms) : -100;
        const shown = Math.max(-90, Math.min(0, dbfs));
        $("noiseValue").textContent = `${Math.round(shown)}`;
        $("noiseBar").style.width = `${Math.max(0, (shown + 90) / 90 * 100)}%`;
        micFrame = requestAnimationFrame(draw);
      };
      draw();
    } catch (error) {
      showToast(error.name === "NotAllowedError" ? "Microphone permission was denied." : "Could not start the microphone meter.");
      stopNoiseMeter();
    }
  }
  function stopNoiseMeter() {
    if (micFrame) cancelAnimationFrame(micFrame);
    micFrame = null; micAnalyser = null;
    if (micStream) micStream.getTracks().forEach(track => track.stop());
    micStream = null;
    if (micContext) micContext.close().catch(() => {});
    micContext = null;
    $("noiseBtn").textContent = "Enable microphone meter";
    $("noiseValue").textContent = "—"; $("noiseBar").style.width = "0%";
    $("noiseStatus").textContent = "Microphone is off.";
  }

  function renderSleepTimes() {
    const value = $("wakeTime").value || "07:00";
    const [h, m] = value.split(":").map(Number);
    const wake = new Date(); wake.setHours(h, m, 0, 0);
    const options = [10, 9, 8].map(hours => {
      const bed = new Date(wake.getTime() - hours * 3600000);
      return `<div><strong>${bed.toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})}</strong> <span>for about ${hours} hours</span></div>`;
    });
    $("sleepResults").innerHTML = options.join("");
  }

  function weekKey(date) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const day = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - day);
    return localDateKey(d);
  }
  function dateRangeLabel(start, end) {
    return `${fmtDate(new Date(`${start}T12:00:00`))} – ${fmtDate(new Date(`${end}T12:00:00`))}`;
  }
  function getReportData(type) {
    if (type === "daily") {
      const key = localDateKey(new Date());
      const r = data.days?.[key] || { date: key, steps: 0, waterMl: 0, activeSeconds: 0 };
      return { title: "DAILY WELLNESS", range: fmtDate(new Date(`${key}T12:00:00`)), records: [r], steps: r.steps || 0, water: r.waterMl || 0, active: Math.floor((r.activeSeconds || 0)/60) };
    }
    const records = recentRecords(7);
    const start = records[0].date, end = records[6].date;
    return {
      title: "WEEKLY WELLNESS", range: dateRangeLabel(start, end), records,
      steps: records.reduce((s,r)=>s+(r.steps||0),0),
      water: records.reduce((s,r)=>s+(r.waterMl||0),0),
      active: Math.floor(records.reduce((s,r)=>s+(r.activeSeconds||0),0)/60)
    };
  }
  function generateSummaryImage(type) {
    const report = getReportData(type);
    const canvas = document.createElement("canvas");
    canvas.width = 1080; canvas.height = 1350;
    const ctx = canvas.getContext("2d");
    const grad = ctx.createLinearGradient(0,0,1080,1350);
    grad.addColorStop(0,"#f0fdfa"); grad.addColorStop(1,"#f8fafc");
    ctx.fillStyle = grad; ctx.fillRect(0,0,1080,1350);
    ctx.fillStyle = "#0d9488"; roundRect(ctx,70,70,76,76,22); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.font = "bold 54px Arial"; ctx.fillText("✦",91,128);
    ctx.fillStyle = "#172033"; ctx.font = "bold 54px Arial"; ctx.fillText("wellness",170,126);
    ctx.fillStyle = "#0d9488"; ctx.font = "bold 22px Arial"; ctx.fillText(report.title,75,235);
    ctx.fillStyle = "#64748b"; ctx.font = "26px Arial"; ctx.fillText(report.range,75,280);
    ctx.fillStyle = "#fff"; roundRect(ctx,65,330,950,330,30); ctx.fill();
    ctx.fillStyle = "#64748b"; ctx.font = "bold 24px Arial"; ctx.fillText("TOTAL STEPS",110,405);
    ctx.fillStyle = "#172033"; ctx.font = "bold 100px Arial"; ctx.fillText(report.steps.toLocaleString(),105,525);
    ctx.fillStyle = "#0d9488"; ctx.font = "bold 25px Arial"; ctx.fillText("Movement logged on this device",110,585);
    const metrics = [
      ["DISTANCE", `${(report.steps * STEP_LENGTH_KM).toFixed(2)} km`],
      ["ACTIVE TIME", `${report.active} min`],
      ["WATER LOGGED", `${report.water.toLocaleString()} ml`]
    ];
    metrics.forEach((item,i)=>{
      const x=65+i*325;
      ctx.fillStyle="#fff";roundRect(ctx,x,700,295,190,24);ctx.fill();
      ctx.fillStyle="#8290a3";ctx.font="bold 19px Arial";ctx.fillText(item[0],x+25,755);
      ctx.fillStyle="#172033";ctx.font="bold 39px Arial";ctx.fillText(item[1],x+25,825);
    });
    ctx.fillStyle="#172033";ctx.font="bold 27px Arial";ctx.fillText("YOUR ACTIVITY",75,970);
    const records=report.records; const max=Math.max(1000,...records.map(r=>r.steps||0));
    const chartX=85,chartY=1030,chartW=900,chartH=165,slot=chartW/records.length;
    ctx.strokeStyle="#dce5ec";ctx.lineWidth=2;ctx.beginPath();ctx.moveTo(chartX,chartY+chartH);ctx.lineTo(chartX+chartW,chartY+chartH);ctx.stroke();
    records.forEach((r,i)=>{
      const bh=Math.max(4,(r.steps||0)/max*chartH);
      const bw=Math.min(70,slot*.5);const x=chartX+i*slot+(slot-bw)/2;
      ctx.fillStyle="#0d9488";roundRect(ctx,x,chartY+chartH-bh,bw,bh,9);ctx.fill();
      ctx.fillStyle="#718096";ctx.font="18px Arial";ctx.textAlign="center";
      const dt=new Date(`${r.date}T12:00:00`);
      ctx.fillText(dt.toLocaleDateString(undefined,{weekday:"short"}),x+bw/2,chartY+chartH+34);
    });
    ctx.textAlign="left";ctx.fillStyle="#8290a3";ctx.font="18px Arial";
    ctx.fillText("Estimates are approximate. Not a medical report.",75,1280);
    ctx.fillText("Your data stays on your device.",75,1312);
    const link=document.createElement("a");
    link.download=`wellness-${type}-${localDateKey(new Date())}.png`;
    link.href=canvas.toDataURL("image/png");
    link.click();
    showToast(`Your ${type === "daily" ? "Daily" : "Weekly"} Health Summary Image has been downloaded!`);
    return true;
  }
  function checkAutomaticReports() {
    // Automatic exports are intentionally not forced: browsers often block downloads
    // without a user gesture. The app records the rollover and offers one-tap exports.
    const today = localDateKey(new Date());
    const previous = settings.lastSeenDate;
    if (previous && previous !== today) {
      settings.pendingDailyReport = previous;
      settings.pendingWeeklyReport = weekKey(new Date(`${previous}T12:00:00`));
      save();
      showToast("A new day has started. Your previous activity report is ready to export.");
    }
    settings.lastSeenDate = today;
    save();
  }

  function isAppInstalled() {
    return window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      navigator.standalone === true;
  }

  function openInstallHelp() {
    const modal = $("installModal");
    const instructions = $("installInstructions");
    const message = $("installModalMessage");
    const action = $("installModalAction");
    const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

    action.hidden = !deferredInstallPrompt;
    instructions.innerHTML = "";

    if (isAppInstalled()) {
      $("installModalTitle").textContent = "Wellness is already installed";
      message.textContent = "You are using the installed app. You can open it from your device's home screen or app library.";
    } else if (deferredInstallPrompt) {
      $("installModalTitle").textContent = "Install Wellness";
      message.textContent = "Install the app for quick access from your home screen.";
      const p = document.createElement("p");
      p.textContent = "Choose “Install App” below and confirm the browser's installation prompt.";
      instructions.appendChild(p);
    } else if (ios) {
      $("installModalTitle").textContent = "Add Wellness to your Home Screen";
      message.textContent = "Safari on iPhone and iPad does not support the automatic install prompt. You can add this website manually:";
      const ol = document.createElement("ol");
      ["Open this page in Safari.", "Tap the Share button.", "Scroll down and choose “Add to Home Screen”.", "Tap “Add” to finish."].forEach(item => {
        const li = document.createElement("li");
        li.textContent = item;
        ol.appendChild(li);
      });
      instructions.appendChild(ol);
    } else {
      $("installModalTitle").textContent = "Install from your browser";
      message.textContent = "Your browser has not offered the automatic install prompt yet. You can usually install the app from its menu:";
      const ol = document.createElement("ol");
      ["Open your browser menu (⋮ or ⋯).", "Choose “Install app” or “Add to Home screen”.", "Follow the browser's confirmation steps."].forEach(item => {
        const li = document.createElement("li");
        li.textContent = item;
        ol.appendChild(li);
      });
      instructions.appendChild(ol);
      const note = document.createElement("p");
      note.className = "install-modal-note";
      note.textContent = "If the install option is missing, open the site over HTTPS in a supported browser and check that the app is not already installed.";
      instructions.appendChild(note);
    }

    modal.hidden = false;
    $("closeInstallModal").focus();
  }

  function closeInstallHelp() {
    $("installModal").hidden = true;
  }

  function initInstall() {
    // Keep the header action visible so users can always find install guidance.
    $("installTop").hidden = false;

    window.addEventListener("beforeinstallprompt", event => {
      event.preventDefault();
      deferredInstallPrompt = event;
    });

    window.addEventListener("appinstalled", () => {
      deferredInstallPrompt = null;
      closeInstallHelp();
      showToast("Wellness has been installed.");
    });
  }

  async function installApp() {
    if (!deferredInstallPrompt) {
      openInstallHelp();
      return;
    }

    const installEvent = deferredInstallPrompt;
    deferredInstallPrompt = null;
    closeInstallHelp();

    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      if (choice?.outcome === "accepted") {
        showToast("Thanks for installing Wellness.");
      } else {
        showToast("Installation was cancelled.");
      }
    } catch (error) {
      console.warn("Install prompt could not be opened:", error);
      openInstallHelp();
    }
  }

  function handleDayRollover() {
    const today = localDateKey(new Date());
    if (today !== lastDailyDate) {
      lastDailyDate = today;
      render();
      checkAutomaticReports();
    }
  }
  function bindEvents() {
    $("startSteps").addEventListener("click", startTracking);
    $("pauseSteps").addEventListener("click", pauseTracking);
    $("refreshEnv").addEventListener("click", fetchEnvironment);
    document.querySelectorAll(".water-add").forEach(btn => btn.addEventListener("click", () => addWater(Number(btn.dataset.ml))));
    $("undoWater").addEventListener("click", undoWater);
    $("breathBtn").addEventListener("click", startBreathing);
    $("eyeStart").addEventListener("click", startEyeTimer);
    $("eyeReset").addEventListener("click", resetEyeTimer);
    $("noiseBtn").addEventListener("click", toggleNoiseMeter);
    $("wakeTime").addEventListener("change", renderSleepTimes);
    $("dailyReport").addEventListener("click", () => generateSummaryImage("daily"));
    $("weeklyReport").addEventListener("click", () => generateSummaryImage("weekly"));
    $("installTop").addEventListener("click", installApp);
    $("installModalAction").addEventListener("click", installApp);
    $("closeInstallModal").addEventListener("click", closeInstallHelp);
    $("installModalDone").addEventListener("click", closeInstallHelp);
    $("installModal").addEventListener("click", event => {
      if (event.target === $("installModal")) closeInstallHelp();
    });
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && !$("installModal").hidden) closeInstallHelp();
    });
    $("installCard").hidden = true;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        handleDayRollover();
        resumeIfAllowed();
      } else if (wakeLock) {
        wakeLock.release().catch(()=>{}); wakeLock = null;
      }
    });
    window.addEventListener("resize", renderChart);
    window.addEventListener("pageshow", () => { handleDayRollover(); resumeIfAllowed(); });
    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(err => console.warn("Service worker registration failed:", err)));
    }
  }

  function init() {
    bindEvents();
    initInstall();
    render();
    renderSleepTimes();
    updateEyeDisplay();
    checkAutomaticReports();
    setInterval(handleDayRollover, 30000);
    if (settings.motionGranted) {
      $("sensorMessage").textContent = "Motion access was previously enabled on this device. Tap Resume if the browser requires a fresh user gesture.";
    }
    // Do not request permissions on page load; browsers require explicit user intent.
  }
  init();
})();