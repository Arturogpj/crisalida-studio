// panels/air.js: the block "Fog and haze" of the Masks tab. Fog and haze in the air of the shot (look params air.*): thicker
// far away when the shot has distances (worked out by the AI, maskjobs.js), even everywhere when it does not.
import { h, fill, currentLook, explainReady, clamp } from "./ui.js";
import { bindSlider } from "./slider.js";
import * as JOBS from "./maskjobs.js";

export function mount(el, store) {
  const offs = [];
  let sliders = [], sig = "";
  const box = h("section.pn-air");
  el.append(box);

  function render(force) {
    const L = currentLook(store), has = JOBS.shotHasDepth(store), job = JOBS.jobOf("depth");
    JOBS.status(false).then(st => {
      const s = [has, !!job, st.depth, st.reached].join();
      if (!force && s === sig) { for (const x of sliders) x.refresh(currentLook(store)); return; }
      sig = s; sliders = ["air.fog", "air.fogStart", "air.fogWarm", "air.haze"].map(p => bindSlider(store, p, currentLook(store)));
      const parts = [h("p.pn-sub", { text: "Fog and haze" }), sliders[0].el, sliders[1].el, sliders[2].el, sliders[3].el];
      if (job) parts.push(h("div.pn-job", { "data-job": "depth" },
        h("div.pn-job-line", h("i", { style: { width: Math.round(clamp(job.progress, 0, 1) * 100) + "%" } })),
        h("div.pn-row", h("span.pn-job-t", { text: job.text }), h("button.pn-link", { type: "button", text: "Stop", "data-help": "Stops the AI. Nothing is kept for this shot.", on: { click: () => JOBS.stop("depth") } }))));
      else parts.push(h("div.pn-row", h("button.pn-link", { type: "button", text: has ? "Work out distances in this shot again" : "Work out distances in this shot", disabled: !st.depth,
        title: st.depth ? "" : JOBS.why(st), "data-help": "The AI works out how far away everything in this shot is, so the fog thickens with distance. It runs inside WanGP.", "data-help-label": "Work out distances", on: { click: () => JOBS.depth(store) } })));
      parts.push(h("p.pn-note", { text: has ? "This shot has distances: the fog thickens far away." : "Without distances, fog covers everything evenly, like Mist in Film." }));
      if (!st.depth) parts.push(h("p.pn-note", { text: JOBS.why(st) }));
      fill(box, parts);
    });
  }

  (async () => { await explainReady(); render(true); })();
  if (store.on) {
    offs.push(store.on("look", () => render(false)));
    offs.push(store.on("project", () => render(false)));
    offs.push(store.on("shot", () => render(false)));
    offs.push(store.on("maskjob", d => {
      if (!d || d.key !== "depth") return;
      const row = box.querySelector(".pn-job");
      if (row && d.job) { row.querySelector(".pn-job-t").textContent = d.job.text; row.querySelector(".pn-job-line i").style.width = Math.round(clamp(d.job.progress, 0, 1) * 100) + "%"; return; }
      render(true);
    }));
  }
  return { destroy() { offs.forEach(f => typeof f === "function" && f()); box.remove(); } };
}
