// shared/activity.js: the studio's activity line (owner, 11 Dec: "the user should never feel stuck, in whatever app it
// happens, at whatever moment"). The hub puts this script on every page it serves (hub/app.py, _static). A small bar at the
// bottom of the screen appears whenever WanGP works on anything — a render from any tool, Calliope, WanGP's own screen, or
// the studio's AI (Improve prompt, Calliope's assistant, Euterpe's AI) — and says, in plain words, what runs, what it is
// doing, how far it is and about how long is left. It hides itself when WanGP is idle. It reads GET /api/hub/activity
// (hub/activity.py) and never changes anything. Off the studio (a hosted page with no WanGP) it stays hidden and quiet.

const URL_ = new URL("../api/hub/activity", import.meta.url);
const FAST = 1000, SLOW = 4000, AWAY = 30000;

function clock(s) {
  if (!Number.isFinite(s) || s < 0) return "";
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** One item -> { head, line, share } in plain words. */
function words(it) {
  const head = it.what || "WanGP";
  const bits = [it.text || "Working"];
  if (it.part) bits.push(it.part);
  let share = null;
  if (it.unit === "tokens") {           // writing: the total is only a limit, the answer usually stops well before it
    if (it.done) bits.push(`${it.done} words written` + (it.perSecond ? `, ${it.perSecond} a second` : ""));
  } else if (it.done != null && it.total) {
    share = Math.max(0, Math.min(1, it.done / it.total));
    const unit = it.unit === "steps" || !it.unit ? "" : it.unit === "items" ? "" : " " + it.unit;
    bits.push(`${it.done} of ${it.total}${unit}`);
  }
  if (it.left != null && it.left > 0) bits.push(it.unit === "tokens" ? `at most ${clock(it.left)} left` : `about ${clock(it.left)} left`);
  else if (it.phaseSeconds > 4 && share == null) bits.push(clock(it.phaseSeconds) + " so far");
  if (it.waiting) bits.push(`${it.waiting} more waiting`);
  return { head, line: bits.join(" · "), share };
}

function build() {
  const css = document.createElement("style");
  css.textContent = `
.cr-act{position:fixed;left:50%;bottom:calc(14px + var(--cr-bottom-note, 0px));transform:translate(-50%,12px);z-index:2147483000;opacity:0;pointer-events:none;
 transition:opacity .25s ease,transform .25s ease;max-width:min(720px,calc(100vw - 24px));min-width:280px;
 background:rgba(7,7,7,.94);border:1px solid rgba(237,230,214,.18);border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.5);
 font:400 13.5px/1.35 var(--cr-ui,system-ui,sans-serif);color:#EDE6D6;padding:9px 14px 10px;backdrop-filter:blur(6px)}
.cr-act.on{opacity:1;transform:translate(-50%,0);pointer-events:auto}
.cr-act-row{display:flex;align-items:baseline;gap:8px;white-space:nowrap;overflow:hidden}
.cr-act-dot{width:7px;height:7px;border-radius:50%;background:#5FD4E8;flex:none;align-self:center;animation:cr-act-p 1.6s ease-in-out infinite}
.cr-act-h{color:#C9A55A;flex:none}
.cr-act-t{color:rgba(237,230,214,.8);overflow:hidden;text-overflow:ellipsis}
.cr-act-more{color:rgba(237,230,214,.52);font-size:12.5px;margin:3px 0 0 15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cr-act-bar{height:2px;margin:8px 0 0;background:rgba(237,230,214,.12);border-radius:2px;overflow:hidden}
.cr-act-bar i{display:block;height:100%;width:0;background:#C9A55A;transition:width .6s ease}
.cr-act-bar.busy i{width:30%;animation:cr-act-s 1.6s ease-in-out infinite}
@keyframes cr-act-p{50%{opacity:.35}}
@keyframes cr-act-s{0%{transform:translateX(-100%)}100%{transform:translateX(340%)}}
@media (prefers-reduced-motion:reduce){.cr-act-dot,.cr-act-bar.busy i{animation:none}}`;
  document.head.append(css);
  const box = document.createElement("div");
  box.className = "cr-act"; box.setAttribute("role", "status"); box.setAttribute("aria-label", "What WanGP is doing");
  box.innerHTML = `<div class="cr-act-row"><span class="cr-act-dot"></span><b class="cr-act-h"></b><span class="cr-act-t"></span></div>
<div class="cr-act-more" hidden></div><div class="cr-act-bar"><i></i></div>`;
  document.body.append(box);
  return { box, head: box.querySelector(".cr-act-h"), text: box.querySelector(".cr-act-t"), more: box.querySelector(".cr-act-more"),
    bar: box.querySelector(".cr-act-bar"), fill: box.querySelector(".cr-act-bar i") };
}

let ui = null, misses = 0, timer = 0;
function show(snap) {
  const items = (snap && snap.items) || [];
  if (!items.length) { if (ui) ui.box.classList.remove("on"); return false; }
  if (!ui) ui = build();
  const first = words(items[0]);
  ui.head.textContent = first.head;
  ui.text.textContent = first.line;
  ui.box.title = items.map(i => { const w = words(i); return w.head + ": " + w.line; }).join("\n");
  const rest = items.slice(1).map(i => { const w = words(i); return w.head + ": " + w.line; });
  ui.more.hidden = !rest.length; ui.more.textContent = rest.join("   ");
  ui.bar.classList.toggle("busy", first.share == null);
  ui.fill.style.width = first.share == null ? "" : Math.round(first.share * 100) + "%";
  ui.box.classList.add("on");
  return true;
}

async function tick() {
  clearTimeout(timer);
  let busy = false;
  try {
    const r = await fetch(URL_, { cache: "no-store" });
    if (!r.ok) throw new Error(String(r.status));
    busy = show(await r.json()); misses = 0;
  } catch (e) {
    misses++; show(null);
  }
  const wait = misses >= 3 ? AWAY : document.hidden ? SLOW * 2 : busy ? FAST : SLOW;
  timer = setTimeout(tick, wait);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
// a page that starts AI work can ask for an immediate look: window.dispatchEvent(new Event("crisalida:activity"))
window.addEventListener("crisalida:activity", () => setTimeout(tick, 300));
if (!window.__crActivity) { window.__crActivity = true; tick(); }
