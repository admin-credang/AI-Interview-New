/*
 * v121: small console helpers
 *  1. Meeting preview (candidate monitor): Maximize (full screen) / Minimize / Restore
 *  2. The speech language choice (English / Tamil + English) is remembered
 */
(function () {
  // ---------- 1. candidate monitor: maximize / minimize ----------
  const css = document.createElement("style");
  css.textContent = `
    .lg-mon-bar{display:flex;align-items:center;gap:6px;justify-content:space-between;margin:0 0 6px}
    .lg-mon-bar .lg-mon-btns{display:flex;gap:6px}
    .lg-mon-bar button{padding:5px 11px;font-size:12px;border-radius:9px;cursor:pointer}
    #wrap.lg-min #prev{display:none !important}
    #wrap.lg-min > p.muted{display:none}
    #wrap:fullscreen{background:#05040a;padding:10px 14px;border-radius:0;display:flex !important;flex-direction:column}
    #wrap:fullscreen .lg-mon-bar b{color:#fff}
    #wrap:fullscreen > p.muted{display:none}
    #wrap:fullscreen #prev{width:100% !important;height:calc(100vh - 60px) !important;max-height:none !important;object-fit:contain;border-radius:8px}
    #wrap:-webkit-full-screen #prev{width:100% !important;height:calc(100vh - 60px) !important;max-height:none !important;object-fit:contain}
  `;
  document.head.appendChild(css);

  function setup() {
    const wrap = document.getElementById("wrap");
    const prev = document.getElementById("prev");
    if (!wrap || !prev || document.getElementById("monMax")) return !!document.getElementById("monMax");
    const title = wrap.querySelector(":scope > b");
    const bar = document.createElement("div");
    bar.className = "lg-mon-bar";
    bar.innerHTML = `<b>Meeting preview</b><span class="lg-mon-btns">
      <button type="button" class="secondary" id="monMin" title="Hide the preview (the guard keeps watching)">&#8212; Minimize</button>
      <button type="button" class="secondary" id="monMax" title="Show the candidate on the full screen (Esc to exit)">&#x26F6; Maximize</button></span>`;
    if (title) title.replaceWith(bar); else wrap.prepend(bar);

    const btnMax = document.getElementById("monMax");
    const btnMin = document.getElementById("monMin");
    const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
    const refresh = () => {
      const full = fsEl() === wrap;
      const min = wrap.classList.contains("lg-min");
      btnMax.innerHTML = full ? "&#x2715; Exit full screen" : "&#x26F6; Maximize";
      btnMin.innerHTML = min ? "&#x25A2; Restore" : "&#8212; Minimize";
      btnMin.style.display = full ? "none" : "";
    };
    btnMax.onclick = async () => {
      try {
        if (fsEl() === wrap) await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
        else {
          wrap.classList.remove("lg-min");
          await (wrap.requestFullscreen || wrap.webkitRequestFullscreen).call(wrap);
        }
      } catch (e) {
        alert("Full screen is blocked here. Open the console with 'New tab' and try again.");
      }
      refresh();
    };
    btnMin.onclick = () => {
      wrap.classList.toggle("lg-min");
      try { localStorage.setItem("lg.monitor.min", wrap.classList.contains("lg-min") ? "1" : "0"); } catch (e) { /* ignore */ }
      refresh();
    };
    document.addEventListener("fullscreenchange", refresh);
    document.addEventListener("webkitfullscreenchange", refresh);
    try { if (localStorage.getItem("lg.monitor.min") === "1") wrap.classList.add("lg-min"); } catch (e) { /* ignore */ }
    refresh();
    return true;
  }

  // ---------- 2. remember the speech language ----------
  function rememberLang() {
    const sel = document.getElementById("lang");
    if (!sel || sel.dataset.lgRemember) return !!sel;
    sel.dataset.lgRemember = "1";
    try {
      const v = localStorage.getItem("lg.speech.lang");
      if (v && [...sel.options].some((o) => o.value === v)) sel.value = v;
    } catch (e) { /* ignore */ }
    sel.addEventListener("change", () => { try { localStorage.setItem("lg.speech.lang", sel.value); } catch (e) { /* ignore */ } });
    return true;
  }

  // ---------- 3. remember the ID proof switch (OFF stays OFF after a reload) ----------
  function rememberIdSwitch() {
    const sw = document.getElementById("idAuto");
    if (!sw || sw.dataset.lgRemember) return !!sw;
    sw.dataset.lgRemember = "1";
    try {
      const v = localStorage.getItem("lg.idcheck.on");
      if (v === "0" || v === "1") {
        const want = v === "1";
        if (sw.checked !== want) { sw.checked = want; sw.dispatchEvent(new Event("change")); }
      }
    } catch (e) { /* ignore */ }
    sw.addEventListener("change", () => { try { localStorage.setItem("lg.idcheck.on", sw.checked ? "1" : "0"); } catch (e) { /* ignore */ } });
    return true;
  }

  let n = 0;
  const t = setInterval(() => { const a = setup(), b = rememberLang(), c = rememberIdSwitch(); if ((a && b && c) || ++n > 40) clearInterval(t); }, 250);
})();
