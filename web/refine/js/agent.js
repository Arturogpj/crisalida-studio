// Morpho · the AI link. `crisalida refine <command…>` runs here, in the open page, through the same functions the buttons use,
// so the user watches every change happen. Morpho has no Undo button of its own, so this link keeps its own list of what the
// AI changed: `crisalida refine undo` takes the last change back (newest first). Changes made by hand are not on that list.
import { linkTool } from '../../shared/agent-link.js';
import { get, put, post, fileUrl, hubJSON } from './api.js';
import { thingCentre } from './geometry.js';

const MODES = { upscale: 'Upscale and enhance', objects: 'Refine objects', hdr: 'Convert to HDR' };
const SIZES = { fullhd: 'Full HD', '2k': '2K' };
const SPEEDS = { fast: 'Fast', full: 'Full (slower)' };
const ENGINES = { ltx: 'LTX', taomate: 'TaoMate' };
const HOWS = { one: 'One whole video', apart: 'Each shot its own file' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => JSON.parse(JSON.stringify(v));
const pct = (job) => `${Math.round((job.progress || 0) * 100)}%`;
const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const live = (job) => job && ['queued', 'running'].includes(job.state);

export function linkAgent(app) {
  const { state } = app;
  const undos = [];   // { what, run }   newest last
  const remember = (what, run) => { undos.push({ what, run }); if (undos.length > 100) undos.shift(); };

  /* ── helpers ── */
  // Run a page action; the page shows its own failures as a toast, and the same sentence becomes the command's error.
  async function act(fn) {
    const before = app.failures();
    const out = await fn();
    if (app.failures() > before) throw new Error(app.lastError());
    return out;
  }
  // Notes are written to disk a moment after each change (the page waits 350 ms for more typing): wait for that.
  // A save that fails while we wait makes the command fail with the page's own sentence.
  async function settle() {
    const before = app.failures();
    await sleep(420);
    await app.saving();
    if (app.failures() > before) throw new Error(`Not saved: ${app.lastError()}`);
  }
  function needVideo() {
    if (!state.source || !state.notes) throw new Error('No video is open. Open one with: open <n> (see: videos), or add --file <path>.');
  }
  function needIdle() {
    if (live(state.job)) throw new Error('A render is running. Wait for it, or stop it with: stop');
  }
  /* TaoMate: its photos and settings */
  function needTao() {
    if (!app.hasTao()) throw new Error('The Helicon running in WanGP is older and has no TaoMate. Update the plugin and restart WanGP.');
    if (state.taoInfo && !state.taoInfo.ok) throw new Error(state.taoInfo.why);
  }
  // A LoRA by its full name in the list, or by its file name alone when only one file has that name.
  function findLora(list, value) {
    const bare = (x) => x.toLowerCase().replace(/\.(safetensors|sft)$/, ''), want = bare(String(value).replaceAll('\\', '/'));
    const same = list.filter((x) => bare(x) === want), inside = list.filter((x) => bare(x.split('/').pop()) === want);
    return same[0] || (inside.length === 1 ? inside[0] : undefined);
  }
  const notWorking = (info) => [...(info.others || []).map((m) => `  Does not fit   ${m.id}${m.why ? `: ${m.why}` : ''}`), ...(info.trouble || []).map((t) => `  Not working    ${t.file}: ${t.why}`), info.model_folder ? `  Model files    ${info.model_folder}` : ''];
  function needTaoOn() { needTao(); if (!app.taoOn()) throw new Error('This belongs to TaoMate. Switch with: mode upscale, then engine taomate'); }
  async function settleTao() {
    const before = app.failures();
    await sleep(420);
    await app.taoSaving();
    if (app.failures() > before) throw new Error(`Not saved: ${app.lastError()}`);
  }
  const photoRow = (p, i) => {
    const shot = p.only === null || p.only === undefined ? 0 : state.source.shots.findIndex((s) => s.start === p.only) + 1;
    return { n: i + 1, text: p.text, photo: p.photo, shot: shot || null };
  };
  const photoLine = (r) => `  photo ${r.n}  ${r.text || '(no words)'}${r.shot ? `  (only shot ${r.shot})` : ''}`;
  function photoAt(v) {
    const n = intArg(v, 'The photo number'), photo = state.taoNotes.photos[n - 1];
    if (!photo) throw new Error(`There is no photo ${n}. See: photos`);
    return { photo, n };
  }
  function rememberPhotos(what) {
    const kept = clone({ photos: state.taoNotes.photos, text: state.taoNotes.text }), source = state.source.source, name = state.source.name;
    remember(what, async () => {
      if (state.source?.source !== source) throw new Error(`Those photos belong to ${name}. Open it first, then undo.`);
      Object.assign(state.taoNotes, clone(kept));
      app.commitTao(); app.renderDescribe(); app.renderQuality();
      await settleTao();
      return `Put TaoMate's photos back as they were (${kept.photos.length}).`;
    });
  }
  async function photosChanged() { app.commitTao(); app.renderDescribe(); app.openStep(3, { keep: true }); await settleTao(); }
  const intArg = (v, what) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error(`${what} must be a whole number.`);
    return n;
  };
  const shotLabel = () => `shot ${state.shot + 1} of ${state.source.shots.length}`;
  const where = () => `${state.source.name}, ${shotLabel()}`;

  /* notes: what one shot holds, and taking it back */
  function notesSnap() { return { clip: state.clip, mode: state.mode, notes: clone(state.notes), where: where() }; }
  function rememberNotes(what) {
    const snap = notesSnap();
    remember(what, async () => {
      if (state.clip === snap.clip && state.mode === snap.mode) {
        state.notes = clone(snap.notes);
        if (state.sel?.kind === 'thing' && !state.notes.things.some((t) => t.id === state.sel.id)) state.sel = null;
        app.commitNotes();
        app.renderDescribe();
        app.openStep(3, { keep: true });
        await settle();
        return `Put back how ${snap.where} was.`;
      }
      // that shot is not on screen any more: write it back on disk (it shows when that shot is opened again)
      await put('notes', { clip: snap.clip, mode: snap.mode, squares: snap.notes.squares, things: snap.notes.things });
      return `Put back how ${snap.where} was (${MODES[snap.mode]}). It shows when you open that shot again.`;
    });
  }

  const squareNumber = (key) => { const [c, r] = key.split(',').map(Number); return r * state.notes.cols + c + 1; };
  function squareKey(n) {
    const total = state.notes.cols * state.notes.rows;
    const k = intArg(n, 'The square number');
    if (k < 1 || k > total) throw new Error(`This shot has squares 1 to ${total} (${state.notes.cols} across, ${state.notes.rows} down, numbered left to right, top to bottom).`);
    return { key: `${(k - 1) % state.notes.cols},${Math.floor((k - 1) / state.notes.cols)}`, col: (k - 1) % state.notes.cols, row: Math.floor((k - 1) / state.notes.cols), n: k };
  }
  function findThing(id) {
    const t = state.notes.things.find((x) => x.id === String(id))
      || state.notes.things.find((x) => x.name.toLowerCase() === String(id).toLowerCase());
    if (!t) throw new Error(`There is no thing "${id}" in this shot. See: notes`);
    return t;
  }
  function selectThing(t) {
    app.setPick('things');
    state.sel = { kind: 'thing', id: t.id };
    app.stage.drawOverlay();
    app.renderDescribe();
    app.openStep(3, { keep: true });
  }
  function thingRow(t) {
    const [x, y] = thingCentre(t, state.frame);
    return {
      id: t.id, name: t.name, text: t.text, photo: t.photo || '', size: t.size, trust: t.trust, moves: t.moves,
      places: Object.keys(t.keys).length, at: { frame: state.frame, x: +(x / state.clipInfo.w).toFixed(3), y: +(y / state.clipInfo.h).toFixed(3) },
    };
  }
  function share(v, what) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${what} must be a share of the picture from 0 to 1 (0.5 is the middle).`);
    return n;
  }
  const textOf = (flags, words) => (typeof flags.text === 'string' ? flags.text : words.join(' ')).trim();

  /* shots */
  async function goShot(index) {
    if (index !== state.shot) await act(() => app.openShot(index));
  }
  const shotAt = (abs) => state.source.shots.find((s) => abs >= s.start && abs < s.end);

  async function pickFile(files, fetchFile, what) {
    if (!files.length) throw new Error(`Name the ${what} with --file <path>.`);
    return fetchFile(files[0]);
  }

  function jobText(job) {
    if (!job) return 'No render since WanGP started.';
    return [
      `${job.id}  ${job.state}${live(job) ? ` ${pct(job)}` : ''}  ${MODES[job.mode] || job.mode || ''}`,
      job.source ? `  Video   ${job.source}` : '',
      job.stage && job.state !== 'done' ? `  Now     ${job.shot && !/^shot /i.test(job.stage) ? `shot ${job.shot[0]} of ${job.shot[1]}: ` : ''}${job.stage}` : '',
      job.error ? `  Error   ${job.error}` : '',
      job.message ? `  Note    ${job.message}` : '',
      ...(job.files || []).map((f) => `  Result  ${f}`),
    ].filter(Boolean).join('\n');
  }

  /* ── the finish steps: helpers ── */
  const skinWords = (s) => (s.who === 'none' ? 'no skin' : `${app.skinPeople().find((p) => p.id === s.who)?.name || s.who} (${s.who}), sharpness ${Math.round((s.sharp ?? 0) * 100)}%, pores ${Math.round(s.strength * 100)}%, pore size ${Math.round((s.pores ?? 1) * 100)}%, fine lines ${Math.round((s.lines ?? 0) * 100)}%, freckles ${Math.round((s.freckles ?? 0) * 100)}%, seed ${s.seed}, shine ${Math.round(s.shine * 100)}%`);
  function skinText() {
    const ve = veNow(), own = app.skinOwnHere(), shown = app.skinShown();
    return [`  Real skin        ${ve.skin ? 'on' : 'off'}  ${skinWords({ who: ve.skin_who, sharp: ve.skin_sharp, strength: ve.skin_strength, pores: ve.skin_pores, lines: ve.skin_lines, freckles: ve.skin_freckles, seed: ve.skin_seed, shine: ve.skin_shine })}`,
      ...own.map((o) => `    its own skin   the face at ${Math.round(o.x * 100)}% across, frames ${o.first} to ${o.last}: ${skinWords(o)}`),
      ...(shown && state.view === 'skin' ? [`    on show        face ${shown.face + 1} of ${shown.faces.length} in frame ${state.frame}${shown.own >= 0 ? ', with its own skin' : ''}`] : [])].join('\n');
  }
  function needSkin() {
    if (!app.hasSkin()) throw new Error('Real skin needs the newest Helicon in WanGP: update it, then restart WanGP.');
  }
  // the Skin view with a fresh picture: the commands that work on one face need it
  async function skinView() {
    needSkin();
    if (!state.clip) throw new Error('Open a video first (videos, then open <n>).');
    if (!veNow().skin) throw new Error('Real skin is off. Turn it on with: skin on');
    if (!app.skinOn()) throw new Error('Real skin cannot run with HDR by LTX, or on a video that is already HDR.');
    app.setView('skin');
    for (let i = 0; i < 400; i += 1) { if (!app.skinBusy()) break; await new Promise((r) => setTimeout(r, 100)); }
    if (!app.skinShown()) throw new Error(app.skinWhy() || 'No face is big enough in this picture. Move to a moment where a face is closer: frame <n>');
    return app.skinShown();
  }
  const veNow = () => state.ve || {};
  function veText() {
    const ve = veNow(), st = state.veStatus;
    const on = (v) => (v ? 'on' : 'off');
    const lines = [
      `  Neural DLSS      ${on(ve.neural)}  style ${ve.nr_style}, intensity ${ve.nr_intensity}, passes ${ve.nr_passes}, tone ${ve.nr_tone}, structure ${ve.nr_structure}${ve.nr_automask ? `, skin ${ve.nr_skin} + automatic mask` : ''}${ve.nr_mask ? ', custom mask set' : ''}, optical flow ${ve.nr_flow || 'high'}, depth ${ve.nr_depth ? ve.nr_depth_res : 'off'}`,
      `  Bigger with DLSS ${on(ve.dlss)}  ${ve.dlss_mode}, preset ${ve.dlss_preset}`,
      ...(app.hasSkin() ? [skinText()] : []),
      state.mode === 'hdr'
        ? `  HDR by           ${ve.hdr_engine === 'fast' ? 'Fast (NVIDIA)' : 'LTX (AI, slow)'}`
        : `  Fast HDR         ${on(ve.fast_hdr)}`,
      `  Fast HDR values  contrast ${ve.hdr_contrast}, saturation ${ve.hdr_saturation}, middle gray ${ve.hdr_middle_gray}, peak ${ve.hdr_peak} nits (packed 10-bit)`,
      `  Fast finish only ${on(ve.fast_finish)}  (skip the LTX refine)`,
    ];
    if (st) {
      lines.push(`  On this PC       Neural DLSS ${st.neural ? 'ready' : 'not offered'}, DLSS ${st.dlss ? 'ready' : 'not ready'}, Fast HDR ${st.fast_hdr ? 'ready' : 'not ready'}${st.download?.running ? ' (downloading…)' : ''}`);
      for (const [name, key] of [['Neural DLSS', 'neural'], ['DLSS', 'dlss']]) if (st.why?.[key]) lines.push(`  ${name.padEnd(16)} ${st.why[key]}`);
      if (st.needs_download) lines.push('  Download         ve-download --agree fetches the missing NVIDIA files (once).');
    }
    return lines.join('\n');
  }
  async function setVeCmd(patch, what) {
    const before = clone(veNow());
    app.setVe(patch);
    await act(() => app.saveVe());
    app.openStep(4, { keep: true });
    remember(what, async () => { app.setVe(before); await act(() => app.saveVe()); return 'Finish steps back to how they were.'; });
  }
  async function setSkinCmd(patch, what) {   // like setVeCmd, for the face that is shown or for every face
    const before = clone(veNow());
    app.setSkin(patch);
    await act(() => app.saveVe());
    app.openStep(4, { keep: true });
    remember(what, async () => { app.setVe(before); await act(() => app.saveVe()); return 'Real skin back to how it was.'; });
  }
  const onOff = (v, what) => {
    const s = String(v || '').toLowerCase();
    if (['on', 'yes', 'true', '1'].includes(s)) return true;
    if (['off', 'no', 'false', '0'].includes(s)) return false;
    throw new Error(`${what} needs on or off.`);
  };
  const veNum = (v, low, high, what) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < low || n > high) throw new Error(`${what} goes from ${low} to ${high}.`);
    return n;
  };
  function finishCommands() {
    return [
      {
        usage: 'finish',
        text: 'The finish steps: Neural DLSS, Bigger with DLSS, Real skin and Fast HDR (ticks, every value, the HDR engine, Fast finish only), and whether this PC can run each one.',
        run: async () => {
          const d = await get('ve/status').catch(() => null);
          if (d) state.veStatus = d;
          return { data: { ve: veNow(), files: state.veStatus }, text: veText() };
        },
      },
      {
        usage: 'neural [on|off]',
        text: 'Neural DLSS tick: on or off. It runs through NVIDIA\'s graphics driver, so it can be ticked only where the driver offers it. No value shows its settings. Undo puts the old settings back.',
        run: async ({ args }) => {
          if (args[0] === undefined) return { data: veNow(), text: veText() };
          await setVeCmd({ neural: onOff(args[0], 'Neural DLSS') }, `neural ${args[0]}`);
          return { data: veNow(), text: `Neural DLSS ${veNow().neural ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 'neural-style <0|1|2>',
        text: 'Neural DLSS style: 0, 1 or 2 (Visual Enhancer\'s NR Style).',
        run: async ({ args, need }) => {
          need(1);
          const n = intArg(args[0], 'The style');
          if (![0, 1, 2].includes(n)) throw new Error('The style must be 0, 1 or 2.');
          await setVeCmd({ nr_style: n }, `neural-style ${n}`);
          return { data: veNow(), text: `Neural style ${n}.` };
        },
      },
      {
        usage: 'neural-value <intensity|passes|tone|structure|skin> <number>',
        text: 'One Neural DLSS fine control: intensity 0-2 (above 1 pushes the look further), passes 1-4, tone/structure/skin 0-1. Skin is used with Automatic Mask on.',
        run: async ({ args, need }) => {
          need(2);
          const keys = { intensity: ['nr_intensity', 0, 2, 'Intensity'], passes: ['nr_passes', 1, 4, 'Passes'],
            tone: ['nr_tone', 0, 1, 'Local Tone Strength'], structure: ['nr_structure', 0, 1, 'Local Structure Strength'],
            skin: ['nr_skin', 0, 1, 'Skin Structure Strength'] };
          const spec = keys[String(args[0]).toLowerCase()];
          if (!spec) throw new Error('The control must be intensity, passes, tone, structure or skin.');
          const [key, low, high, what] = spec;
          const v = veNum(args[1], low, high, what);
          await setVeCmd({ [key]: key === 'nr_passes' ? Math.round(v) : Math.round(v * 1000) / 1000 }, `neural-value ${args[0]} ${v}`);
          return { data: veNow(), text: `${what} ${v}.` };
        },
      },
      {
        usage: 'neural-automask [on|off]',
        text: 'Neural Automatic Mask: on or off (no value shows it). A custom mask turns it off. Skin Structure Strength shows with it on.',
        run: async ({ args }) => {
          if (args[0] === undefined) return { data: veNow(), text: `Automatic Mask ${veNow().nr_automask ? 'on' : 'off'}.` };
          await setVeCmd({ nr_automask: onOff(args[0], 'Automatic Mask') }, `neural-automask ${args[0]}`);
          return { data: veNow(), text: `Automatic Mask ${veNow().nr_automask ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 'neural-mask --file <picture> | neural-mask off',
        text: 'The Neural Custom Control Mask: a picture (red intensity, green tone, blue structure; grey drives all three). No file and no off shows it. Undo puts the old one back.',
        run: async ({ args, flags, files, fetchFile }) => {
          if (String(args[0] || '').toLowerCase() === 'off' || flags.off) {
            await setVeCmd({ nr_mask: '' }, 'neural-mask off');
            return { data: veNow(), text: 'Custom mask removed.' };
          }
          if (!files.length && !flags.file) return { data: veNow(), text: veNow().nr_mask ? `Custom mask: ${veNow().nr_mask}` : 'No custom mask. Set one with: neural-mask --file <picture>' };
          const file = await pickFile(files, fetchFile, 'mask picture');
          const kept = await post('photo', file, { name: file.name });
          await setVeCmd({ nr_mask: kept.photo, nr_automask: false }, 'neural-mask');
          return { data: veNow(), text: `Custom mask set from ${file.name} (Automatic Mask turned off).` };
        },
      },
      {
        usage: 'neural-flow <high|medium|low>',
        text: 'Neural DLSS Optical Flow Quality: High, Medium or Low (how carefully Morpho works out the motion it hands to NVIDIA; Low is faster).',
        run: async ({ args, need }) => {
          need(1);
          const v = String(args[0]).toLowerCase();
          if (!['high', 'medium', 'low'].includes(v)) throw new Error('Optical Flow Quality must be High, Medium or Low.');
          await setVeCmd({ nr_flow: v }, `neural-flow ${v}`);
          return { data: veNow(), text: `Optical Flow Quality ${v[0].toUpperCase()}${v.slice(1)}.` };
        },
      },
      {
        usage: 'neural-depth <on|off|full|half|quarter>',
        text: 'Neural DLSS depth guide: on/off, or its resolution Full/Half/Quarter (from WanGP\'s Depth Anything model, the one Iris uses). Off by default. on uses Full unless a resolution was picked.',
        run: async ({ args, need }) => {
          need(1);
          const v = String(args[0]).toLowerCase();
          const patch = ['full', 'half', 'quarter'].includes(v) ? { nr_depth: true, nr_depth_res: v }
            : { nr_depth: onOff(v, 'Depth guide') };
          await setVeCmd(patch, `neural-depth ${v}`);
          return { data: veNow(), text: veNow().nr_depth ? `Depth guide on at ${veNow().nr_depth_res}.` : 'Depth guide off.' };
        },
      },
      {
        usage: 'dlss [on|off]',
        text: 'Bigger with DLSS (DLSS upscale) tick: on or off. No value shows its mode and preset. Undo puts the old settings back.',
        run: async ({ args }) => {
          if (args[0] === undefined) return { data: veNow(), text: veText() };
          await setVeCmd({ dlss: onOff(args[0], 'Bigger with DLSS') }, `dlss ${args[0]}`);
          return { data: veNow(), text: `Bigger with DLSS ${veNow().dlss ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 'dlss-mode <DLAA|Quality|Balanced|Performance|Ultra Performance>',
        text: 'DLSS upscale mode: DLAA (x1), Quality (x1.5), Balanced (x1.724), Performance (x2) or Ultra Performance (x3).',
        run: async ({ args, need }) => {
          need(1);
          const want = args.join(' ').toLowerCase();
          const modes = { dlaa: 'DLAA', quality: 'Quality', balanced: 'Balanced', performance: 'Performance', 'ultra performance': 'Ultra Performance', ultraperformance: 'Ultra Performance', ultra: 'Ultra Performance' };
          const mode = modes[want] || modes[want.replace(/\s+/g, '')];
          if (!mode) throw new Error('The DLSS mode must be DLAA, Quality, Balanced, Performance or Ultra Performance.');
          await setVeCmd({ dlss_mode: mode }, `dlss-mode ${mode}`);
          return { data: veNow(), text: `DLSS mode ${mode}.` };
        },
      },
      {
        usage: 'dlss-preset <Default|J|K|L|M>',
        text: 'DLSS upscale preset: Default, J, K, L or M, set per mode as NVIDIA\'s parameters require.',
        run: async ({ args, need }) => {
          need(1);
          const v = String(args[0]).toLowerCase() === 'default' ? 'Default' : String(args[0]).toUpperCase();
          if (!['Default', 'J', 'K', 'L', 'M'].includes(v)) throw new Error('The DLSS preset must be Default, J, K, L or M.');
          await setVeCmd({ dlss_preset: v }, `dlss-preset ${v}`);
          return { data: veNow(), text: `DLSS preset ${v}.` };
        },
      },
      {
        usage: 'skin [on|off]',
        text: 'Real skin tick (the last step before HDR): the pores of a real, scanned person on every face in the video, lit by the light of the shot. The face underneath stays the same, and everything outside the faces stays as it was. No value shows its settings. Not with HDR by LTX. Undo puts the old settings back.',
        run: async ({ args }) => {
          needSkin();
          if (args[0] === undefined) return { data: { ve: veNow(), people: app.skinPeople(), shown: app.skinShown() }, text: `${skinText()}\n  Skins            ${app.skinPeople().map((p) => `${p.id} (${p.name})`).join(', ')}` };
          await setVeCmd({ skin: onOff(args[0], 'Real skin') }, `skin ${args[0]}`);
          return { data: veNow(), text: `Real skin ${veNow().skin ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 'skin-who <person|none>',
        text: 'Whose skin goes on the faces, one of ten scanned people from 21 to 64 years old: woman-21, woman-22, woman-23, man-24, person-25, woman-41, man-50, woman-60, man-62 or man-64 (skin lists them). Only the pores, lines and shine are theirs: the skin colour in the video stays as it is. When the Skin view shows a face with its own skin, only that face changes, and there none = no skin on it.',
        run: async ({ args, need }) => {
          needSkin(); need(1);
          const v = String(args[0]).toLowerCase(), own = app.skinShown()?.own >= 0;
          if (!app.skinPeople().some((p) => p.id === v) && !(v === 'none' && own)) throw new Error(`Pick one of: ${app.skinPeople().map((p) => p.id).join(', ')}.`);
          await setSkinCmd({ who: v }, `skin-who ${v}`);
          return { data: veNow(), text: skinText() };
        },
      },
      {
        usage: 'skin-value <sharpness|pores|size|lines|freckles|shine|seed> <number>',
        text: 'One Real skin setting: sharpness (makes the skin that is already in the video crisper), pores (how strong they are), size (of the pores), lines (thin creases), freckles and shine 0-2, seed 0-9999. Each one changes only its own thing. It starts soft: pores and sharpness at 0.3, size and shine at 1, lines and freckles at 0. 2 is the top, and shine above 1 is oily skin. Every seed puts the pores and freckles in other places. It changes the face with its own skin when the Skin view shows one, else every face.',
        run: async ({ args, need }) => {
          needSkin(); need(2);
          const key = { sharpness: 'sharp', sharp: 'sharp', pores: 'strength', strength: 'strength', size: 'pores', lines: 'lines', freckles: 'freckles', seed: 'seed', shine: 'shine' }[String(args[0]).toLowerCase()];
          if (!key) throw new Error('The skin setting must be sharpness, pores, size, lines, freckles, shine or seed.');
          if (!('skin_' + key in veNow())) throw new Error('This setting needs a newer Helicon plugin in WanGP.');
          const v = veNum(args[1], 0, key === 'seed' ? 9999 : 2, `Skin ${key}`);
          await setSkinCmd({ [key]: key === 'seed' ? Math.round(v) : Math.round(v * 100) / 100 }, `skin-value ${key} ${v}`);
          return { data: veNow(), text: skinText() };
        },
      },
      {
        usage: 'skin-face [n] [own|every]',
        text: 'Opens the Skin view (before and after on the frame on screen) and shows face n, counted from the biggest. own gives that face its own skin in this shot, so skin-who and skin-value change only that face; every puts it back on the skin of every face.',
        run: async ({ args }) => {
          let shown = await skinView();
          const n = args.find((a) => /^\d+$/.test(a)), what = args.find((a) => /^(own|every)$/i.test(a));
          if (args.length && !n && !what) throw new Error('Say a face number, own or every. For example: skin-face 2 own');
          if (n) {
            if (!shown.faces[n - 1]) throw new Error(`There ${shown.faces.length === 1 ? 'is 1 face' : `are ${shown.faces.length} faces`} in this picture.`);
            app.skinFace(n - 1);
            shown = await skinView();
          }
          if (what) {
            const before = clone(veNow());
            if (app.setSkinFor(what.toLowerCase() === 'own' ? 'one' : 'all')) {
              await act(() => app.saveVe());
              remember(`skin-face ${args.join(' ')}`, async () => { app.setVe(before); await act(() => app.saveVe()); return 'Real skin back to how it was.'; });
            }
          }
          return { data: { shown, ve: veNow() }, text: skinText() };
        },
      },
      {
        usage: 'face-net [on|off]',
        text: 'Shows or hides the face net: the gold lines and dots Morpho follows a face with. It moves with the face in the Picture view (press play) and lies still in the Skin view. Only to look at: it changes nothing and is never in the finished video. Real skin must be on.',
        run: async ({ args }) => {
          needSkin();
          if (!app.netReady()) throw new Error('The face net needs the newest Helicon in WanGP: update it, then restart WanGP.');
          if (args[0] !== undefined) {
            const on = onOff(args[0], 'The face net');
            if (on && !state.clip) throw new Error('Open a video first (videos, then open <n>).');
            if (on && !app.skinOn()) throw new Error('The face net shows with Real skin on. Turn it on with: skin on');
            const before = app.netOn();
            app.setNet(on);
            if (before !== on) remember(`face-net ${args[0]}`, async () => { app.setNet(before); return `Face net ${before ? 'on' : 'off'} again.`; });
          }
          return { data: { net: app.netOn(), says: app.netSays() }, text: `Face net ${app.netOn() ? 'on' : 'off'}.${app.netSays() ? ` ${app.netSays()}` : ''}` };
        },
      },
      {
        usage: 'fast-hdr [on|off]',
        text: 'Fast HDR tick (in Upscale and enhance and Refine objects): refine normally, then convert with NVIDIA TrueHDR. A gentle lift: only the brightest lights rise a little; for lights that really shine, use Convert to HDR with hdr-engine ltx. No value shows it. In Convert to HDR, use hdr-engine instead.',
        run: async ({ args }) => {
          if (args[0] === undefined) return { data: veNow(), text: veText() };
          await setVeCmd({ fast_hdr: onOff(args[0], 'Fast HDR') }, `fast-hdr ${args[0]}`);
          return { data: veNow(), text: `Fast HDR ${veNow().fast_hdr ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 'hdr-engine <ltx|fast>',
        text: 'HDR engine for Convert to HDR: LTX (AI, slow, refines while converting) or Fast (NVIDIA TrueHDR after the refine). Default LTX. Which to pick: LTX when bright lights matter (they go far past normal white and keep their colour when darkened in Iris); Fast for a quick, gentle lift that keeps the refine as it is (Contrast and Peak move the lights only a little). Fast lifts the LTX restrictions (things, shot ticks, one/apart).',
        run: async ({ args, need }) => {
          need(1);
          const v = String(args[0]).toLowerCase();
          if (!['ltx', 'fast'].includes(v)) throw new Error('The HDR engine must be LTX or Fast.');
          await setVeCmd({ hdr_engine: v }, `hdr-engine ${v}`);
          return { data: veNow(), text: `HDR by ${v === 'fast' ? 'Fast (NVIDIA)' : 'LTX (AI, slow)'}.` };
        },
      },
      {
        usage: 'hdr-value <contrast|saturation|middle-gray|peak> <number>',
        text: 'One Fast HDR slider: contrast 0-200, saturation 0-200, middle gray 10-100, peak 400-2000 nits in steps of 50 (default 1000, not NVIDIA\'s 650). Packed 10-bit only.',
        run: async ({ args, need }) => {
          need(2);
          const keys = { contrast: ['hdr_contrast', 0, 200, 'Contrast'], saturation: ['hdr_saturation', 0, 200, 'Saturation'],
            'middle-gray': ['hdr_middle_gray', 10, 100, 'Middle Gray'], middlegray: ['hdr_middle_gray', 10, 100, 'Middle Gray'],
            peak: ['hdr_peak', 400, 2000, 'Peak Luminance'] };
          const spec = keys[String(args[0]).toLowerCase()];
          if (!spec) throw new Error('The HDR slider must be contrast, saturation, middle-gray or peak.');
          const [key, low, high, what] = spec;
          let v = veNum(args[1], low, high, what);
          if (key === 'hdr_peak') v = Math.round(v / 50) * 50;
          await setVeCmd({ [key]: Math.round(v) }, `hdr-value ${args[0]} ${v}`);
          return { data: veNow(), text: `${what} ${v}.` };
        },
      },
      {
        usage: 'fast-finish [on|off]',
        text: 'Fast finish only: on skips the LTX refine and runs the ticked finish steps on the source clip (ticked shots, one whole video or each shot its own file). No value shows it.',
        run: async ({ args }) => {
          if (args[0] === undefined) return { data: veNow(), text: veText() };
          await setVeCmd({ fast_finish: onOff(args[0], 'Fast finish only') }, `fast-finish ${args[0]}`);
          return { data: veNow(), text: `Fast finish only ${veNow().fast_finish ? 'on' : 'off'}.` };
        },
      },
      {
        usage: 've-download [--agree]',
        text: 'Show whether this PC can run each finish step. With --agree it starts the one-time download of NVIDIA\'s own files (DLSS about 60 MB from NVIDIA\'s DLSS kit, TrueHDR about 870 MB from NVIDIA\'s package server) into Morpho\'s folder on this computer, the same as the Download button in step 04. Nothing downloads without --agree. Neural DLSS needs no download: it comes with NVIDIA\'s driver.',
        run: async ({ flags }) => {
          if (!flags.agree) {
            const d = await get('ve/status').catch(() => null);
            if (d) state.veStatus = d;
            return { data: state.veStatus, text: veText() };
          }
          const started = await post('ve/download', { agree: true });
          return { data: started, text: 'Downloading NVIDIA\'s files into Morpho\'s folder on this computer. Watch step 04 Quality: DLSS and Fast HDR un-grey when their files arrive.' };
        },
      },
    ];
  }

  const speedNow = () => (app.hasSpeed() ? state.speed : 'full');   // an older Helicon in WanGP always renders the full way

  /* ── the commands ── */
  const commands = [
    /* reading */
    {
      usage: 'status',
      text: 'What is open: the video, the shot and frame on screen, what to do (and with LTX or TaoMate), size, speed, and whether a render is running.',
      run: async () => {
        const s = state.source;
        const data = {
          preview: state.preview, video: s ? { name: s.name, path: s.source } : null, shot: s ? state.shot + 1 : null, shots: s ? s.shots.length : 0,
          frame: state.clip ? state.frame : null, frames: state.clip ? state.frames : null, mode: state.mode, engine: app.taoOn() ? 'taomate' : 'ltx', photos: app.taoOn() ? state.taoNotes.photos.length : undefined, faces: app.taoOn() ? state.tao.faces : undefined,
          size: state.size, speed: speedNow(), how: state.how,
          project: state.project.name || null, unsaved: state.dirty, view: state.view, job: state.job, undo: undos.length, ve: veNow(),
        };
        const lines = [
          `Morpho${state.preview ? ' (preview: renders are simulated)' : ''}`,
          s ? `  Video    ${s.name}` : '  Video    none open (see: videos, open <n>, add --file <path>)',
          s ? `  On show  shot ${state.shot + 1} of ${s.shots.length}, frame ${state.frame} of ${state.frames - 1}` : '',
          `  Do       ${MODES[state.mode]}${app.taoOn() ? ` with TaoMate (${state.taoNotes.photos.length} photo${state.taoNotes.photos.length === 1 ? '' : 's'}${state.tao.faces ? ', extra detail on faces' : ''})` : ''}${state.mode !== 'objects' ? ` at ${SIZES[state.size]}` : ''}${app.speedCounts() ? `, speed ${SPEEDS[state.speed]}` : ''}${s && s.shots.length > 1 && !(state.mode === 'hdr' && veNow().hdr_engine !== 'fast') ? ` · ${HOWS[state.how]}` : ''}`,
          `  Finish   Neural ${veNow().neural ? 'on' : 'off'} · DLSS ${veNow().dlss ? 'on' : 'off'}${app.hasSkin() ? ` · Real skin ${app.skinOn() ? 'on' : 'off'}` : ''} · ${state.mode === 'hdr' ? `HDR by ${veNow().hdr_engine}` : `Fast HDR ${veNow().fast_hdr ? 'on' : 'off'}`}${veNow().fast_finish ? ' · Fast finish only' : ''} (see: finish)`,
          `  Project  ${state.project.name || 'not saved yet'}${state.dirty ? ' (changed since saved)' : ''}`,
          `  Render   ${live(state.job) ? `${state.job.state} ${pct(state.job)}: ${state.job.stage || ''}` : state.job ? `last one ${state.job.state}` : 'nothing running'}`,
          `  Undo     ${undos.length ? `${undos.length} AI change${undos.length > 1 ? 's' : ''} can be taken back (last: ${undos[undos.length - 1].what})` : 'nothing to take back'}`,
        ].filter(Boolean);
        return { data, text: lines.join('\n') };
      },
    },
    {
      usage: 'videos [--last N]',
      text: 'Videos Morpho can use (recent WanGP renders and the ones you added), newest first, numbered for open <n>.',
      run: async ({ flags }) => {
        await act(() => app.loadVideos());
        const rows = state.videos.slice(0, Number(flags.last) || 30);
        return {
          data: rows.map((v, i) => ({ n: i + 1, ...v, open: state.source?.source === v.path })),
          text: rows.map((v, i) => `  ${String(i + 1).padStart(2)}  ${state.source?.source === v.path ? '*' : ' '} ${v.name}   (${v.where}, ${new Date(v.modified).toLocaleString('sv-SE').slice(0, 16)})`).join('\n')
            || 'No videos yet. Add one with: add --file <path>',
        };
      },
    },
    {
      usage: 'shots',
      text: 'The shots of the open video (its cuts): number, frames, seconds, ticked or not, and which is on screen.',
      run: async () => {
        needVideo();
        const s = state.source;
        const rows = s.shots.map((x) => ({ n: x.index + 1, start: x.start, end: x.end, frames: x.frames, seconds: x.seconds, ticked: x.ticked, onScreen: x.index === state.shot }));
        return {
          data: { video: s.name, how: state.how, shots: rows },
          text: `${s.name} · ${s.info.w}x${s.info.h} · ${s.info.fps} fps · ${s.shots.length} shot${s.shots.length > 1 ? 's' : ''}${s.shots.length > 1 ? ` · ${HOWS[state.how]}` : ''}\n`
            + rows.map((r) => `  ${r.onScreen ? '>' : ' '} ${String(r.n).padStart(2)}  ${r.ticked ? '[x]' : '[ ]'}  frames ${r.start}-${r.end - 1}  ${r.seconds} s`).join('\n')
            + (s.shots.length > 1 ? '' : '\n  (one shot: ticks and "how" only matter with two or more)'),
        };
      },
    },
    {
      usage: 'notes',
      text: 'What is set up for the shot on screen: the words of each square and every thing (its words, box, photo).',
      run: async () => {
        needVideo();
        const n = state.notes;
        const squares = Object.entries(n.squares).filter(([, t]) => t.trim()).map(([key, words]) => ({ n: squareNumber(key), words }))
          .sort((a, b) => a.n - b.n);
        const things = n.things.map(thingRow);
        const sqOn = state.mode !== 'objects', thOn = state.mode !== 'hdr';
        const lines = [`${where()} · ${MODES[state.mode]} · ${n.cols} x ${n.rows} squares (1 to ${n.cols * n.rows}, left to right, top to bottom)`];
        if (sqOn) lines.push(...(squares.length ? squares.map((s) => `  square ${s.n}  ${oneLine(s.words)}`) : ['  No square has words yet.']));
        else lines.push('  (Refine objects does not use the squares.)');
        if (thOn) {
          lines.push(...(things.length ? things.map((t) => `  thing ${t.id}  ${t.name}${t.text ? `: ${oneLine(t.text)}` : ''}\n           box ${t.size} at x ${t.at.x}, y ${t.at.y} · stick ${t.trust}${t.moves ? ` · moves (${t.places} place${t.places === 1 ? '' : 's'})` : ''}${t.photo ? ' · has a photo' : ''}`)
            : ['  No things marked in this shot yet.']));
        } else lines.push('  (Convert to HDR does not use things.)');
        return { data: { video: state.source.name, shot: state.shot + 1, mode: state.mode, frame: state.frame, cols: n.cols, rows: n.rows, squares, things }, text: lines.join('\n') };
      },
    },
    {
      usage: 'known',
      text: 'Things described before (in any video), by name: use one again with: thing <id> use <name>.',
      run: async () => {
        const d = await get('known').catch(() => null);
        if (d) state.known = d.things || [];
        return { data: state.known, text: state.known.map((k) => `  ${k.name}${k.text ? `: ${oneLine(k.text)}` : ''}${k.photo ? '  (has a photo)' : ''}`).join('\n') || 'No things described before.' };
      },
    },
    {
      usage: 'settings',
      text: 'Size, speed, what you get, and the LTX Tiled Refine settings shared with WanGP\'s form (tiles, phase 1, face reference).',
      run: async () => {
        const s = state.settings || {};
        return {
          data: { mode: state.mode, size: state.size, speed: speedNow(), how: state.how, tiles: s.tiles, phase1: s.phase1, reference: s.reference || null, render: state.layout?.render || null, ve: veNow() },
          text: [`  Do         ${state.mode} (${MODES[state.mode]})`, `  Size       ${state.size} (${SIZES[state.size]})${state.layout?.render ? `, this shot renders at ${state.layout.render.w} x ${state.layout.render.h}` : ''}`,
            `  Speed      ${app.hasSpeed() ? `${state.speed} (${SPEEDS[state.speed]})${app.speedCounts() ? '' : ', not used by what is set now'}` : 'full (the Helicon running in WanGP is older: restart WanGP to choose)'}`,
            `  You get    ${state.how} (${HOWS[state.how]})`, `  Tiles      ${s.tiles || '?'}   (WanGP's form)`, `  Phase 1    ${s.phase1 || '?'}   (WanGP's form)`,
            `  Face ref.  ${s.reference || 'none'}   (WanGP's form)`,
            `  Neural     ${veNow().neural ? 'on' : 'off'} style ${veNow().nr_style} intensity ${veNow().nr_intensity} passes ${veNow().nr_passes}   (see: finish)`,
            `  DLSS       ${veNow().dlss ? 'on' : 'off'} ${veNow().dlss_mode} preset ${veNow().dlss_preset}   (see: finish)`,
            `  Fast HDR   ${state.mode === 'hdr' ? `HDR by ${veNow().hdr_engine}` : `${veNow().fast_hdr ? 'on' : 'off'}`} contrast ${veNow().hdr_contrast} saturation ${veNow().hdr_saturation} middle gray ${veNow().hdr_middle_gray} peak ${veNow().hdr_peak}${veNow().fast_finish ? ' · Fast finish only' : ''}`].join('\n'),
        };
      },
    },
    {
      usage: 'job [id]',
      text: 'The render that is running, or the last one: how far it is and where the result is.',
      run: async ({ args }) => {
        const d = await get(args[0] ? `job/${encodeURIComponent(args[0])}` : 'job');
        return { data: d.job, text: jobText(d.job) };
      },
    },
    {
      usage: 'results',
      text: 'Finished renders still on disk, newest first, numbered for: view compare <n>.',
      run: async () => {
        await app.loadResults();
        return {
          data: state.results.map((r, i) => ({ n: i + 1, ...r })),
          text: state.results.map((r, i) => `  ${String(i + 1).padStart(2)}  ${new Date(r.created * 1000).toLocaleString('sv-SE').slice(0, 16)}  ${r.file}`).join('\n') || 'No results yet.',
        };
      },
    },
    {
      usage: 'projects',
      text: 'Saved Morpho projects in the Refine projects folder.',
      run: async () => {
        const d = await hubJSON('GET', 'files/refine');
        const files = (d.files || []).filter((f) => /\.(morpho|json)$/i.test(f.name));
        return { data: { dir: d.dir, files }, text: files.map((f) => `  ${f.name}   ${new Date(f.modified).toLocaleString('sv-SE').slice(0, 16)}`).join('\n') || `No saved projects yet${d.dir ? ` in ${d.dir}` : ''}.` };
      },
    },

    /* the video */
    {
      usage: 'open <n|name|path> [--shot N]',
      text: 'Put a video on screen: a number or name from videos, or a full path. Undo goes back to the video before.',
      run: async ({ args, flags, need }) => {
        need(1);
        await act(() => app.loadVideos());
        const want = args.join(' ');
        const low = want.toLowerCase().replace(/\\/g, '/');
        let path = null;
        if (/^\d+$/.test(want)) {
          const v = state.videos[Number(want) - 1];
          if (!v) throw new Error(`There is no video ${want}. See: videos (${state.videos.length} listed).`);
          path = v.path;
        } else {
          const hit = state.videos.find((v) => v.path.toLowerCase() === low) || state.videos.find((v) => v.name.toLowerCase() === low)
            || state.videos.find((v) => v.name.toLowerCase().startsWith(low));
          path = hit ? hit.path : (/[\\/]/.test(want) ? want.replace(/\\/g, '/') : null);
        }
        if (!path) throw new Error(`No video called "${want}". See: videos (or add one with: add --file <path>)`);
        const before = state.source ? { path: state.source.source, shot: state.shot, frame: state.frame, name: state.source.name } : null;
        await act(() => app.chooseSource(path, { shot: flags.shot ? intArg(flags.shot, '--shot') - 1 : 0 }));
        if (!state.source || state.source.source !== path) throw new Error(`Could not open ${want}.`);
        remember(`open ${state.source.name}`, async () => {
          if (!before) throw new Error('There was no video open before, so there is nothing to go back to.');
          await act(() => app.chooseSource(before.path, { shot: before.shot, frame: before.frame }));
          return `Back to ${before.name}, shot ${before.shot + 1}.`;
        });
        return { data: { video: state.source.name, path: state.source.source, shot: state.shot + 1, shots: state.source.shots.length }, text: `Opened ${state.source.name}: ${shotLabel()}.` };
      },
    },
    {
      usage: 'add --file <path>',
      text: 'Bring a video (or a picture, which becomes a short still clip) from this computer into Morpho and open it. The copy stays on disk; undo only goes back to the video before.',
      run: async ({ files, fetchFile, progress }) => {
        const file = await pickFile(files, fetchFile, 'video or picture');
        if (/\.(morpho|json)$/i.test(file.name)) throw new Error('That is a project file. Open it with: open-project <name>');
        const before = state.source ? { path: state.source.source, shot: state.shot, frame: state.frame, name: state.source.name } : null;
        progress(`bringing in ${file.name}`);
        await act(() => app.uploadSource(file));
        if (!state.source) throw new Error(`Could not open ${file.name}.`);
        remember(`add ${file.name}`, async () => {
          if (!before) throw new Error('There was no video open before. The added video stays on disk either way.');
          await act(() => app.chooseSource(before.path, { shot: before.shot, frame: before.frame }));
          return `Back to ${before.name}. (${file.name} stays in Morpho's videos.)`;
        });
        return { data: { video: state.source.name, path: state.source.source, shots: state.source.shots.length }, text: `Added and opened ${state.source.name} (${state.source.shots.length} shot${state.source.shots.length > 1 ? 's' : ''}).\n  ${state.source.source}` };
      },
    },
    {
      usage: 'shot <n>',
      text: 'Put shot n on screen (its own squares and things show). Not an edit, so nothing to undo.',
      run: async ({ args, need }) => {
        need(1);
        needVideo();
        const n = intArg(args[0], 'The shot');
        if (n < 1 || n > state.source.shots.length) throw new Error(`This video has shots 1 to ${state.source.shots.length}.`);
        await goShot(n - 1);
        return { data: { shot: state.shot + 1, frames: state.frames }, text: `On screen: ${shotLabel()} (${state.frames} frames).` };
      },
    },
    {
      usage: 'frame <n>',
      text: 'Go to frame n of the shot on screen (0 is its first frame, as the page counts). Not an edit.',
      run: async ({ args, need }) => {
        need(1);
        needVideo();
        const n = intArg(args[0], 'The frame');
        if (n < 0 || n > state.frames - 1) throw new Error(`This shot has frames 0 to ${state.frames - 1}.`);
        app.stage.pause();
        app.stage.setFrame(n);
        return { data: { frame: state.frame }, text: `Frame ${state.frame} of ${state.frames - 1}.` };
      },
    },

    /* shots */
    {
      usage: 'cut [frame]',
      text: 'Cut the shot on screen so that frame (default: the one on screen) starts a new shot, like Cut here. Undo joins them again.',
      run: async ({ args }) => {
        needVideo(); needIdle();
        if (args[0] !== undefined) {
          const f = intArg(args[0], 'The frame');
          if (f < 0 || f > state.frames - 1) throw new Error(`This shot has frames 0 to ${state.frames - 1}.`);
          app.stage.setFrame(f);
        }
        await act(() => app.cutHere());
        const abs = state.source.shots[state.shot].start;
        remember(`cut at frame ${abs} of the video`, async () => {
          const s = state.source.shots.find((x) => x.start === abs);
          if (!s || s.index === 0) throw new Error('The shots changed since that cut, so it cannot be joined back here.');
          await goShot(s.index);
          await act(() => app.joinBefore());
          return `Joined shots ${s.index} and ${s.index + 1} again.`;
        });
        return { data: { shot: state.shot + 1, shots: state.source.shots.length, startsAt: abs }, text: `Cut. Shot ${state.shot + 1} (of ${state.source.shots.length}) now starts at frame ${abs} of the video.` };
      },
    },
    {
      usage: 'join [n]',
      text: 'Join shot n (default: the one on screen) with the shot before it. Undo cuts it again at the same frame.',
      run: async ({ args }) => {
        needVideo(); needIdle();
        const n = args[0] !== undefined ? intArg(args[0], 'The shot') : state.shot + 1;
        if (n < 2 || n > state.source.shots.length) throw new Error(n === 1 ? 'Shot 1 has no shot before it.' : `This video has shots 1 to ${state.source.shots.length}.`);
        const abs = state.source.shots[n - 1].start;
        await goShot(n - 1);
        await act(() => app.joinBefore());
        remember(`join shots ${n - 1} and ${n}`, async () => {
          const s = shotAt(abs);
          if (!s || s.start === abs) throw new Error('The shots changed since that join, so it cannot be cut back here.');
          await goShot(s.index);
          app.stage.setFrame(abs - s.start);
          await act(() => app.cutHere());
          return `Cut again at frame ${abs} of the video.`;
        });
        return { data: { shot: state.shot + 1, shots: state.source.shots.length }, text: `Joined. Shots ${n - 1} and ${n} are one shot now (${state.source.shots.length} in all).` };
      },
    },
    {
      usage: 'ticks <all|none|n…>',
      text: 'Choose exactly which shots get refined (the tick boxes under the shots), e.g. ticks 1 3. Undo puts the old ticks back.',
      run: async ({ args, need }) => {
        need(1);
        needVideo();
        const shots = state.source.shots;
        if (shots.length < 2) throw new Error('This video has one shot: there is nothing to tick. Cut it first if it has several.');
        let want;
        if (args[0] === 'all') want = shots.map((s) => s.index);
        else if (args[0] === 'none') want = [];
        else want = args.flatMap((a) => a.split(',')).filter(Boolean).map((a) => {
          const n = intArg(a, 'Each shot');
          if (n < 1 || n > shots.length) throw new Error(`This video has shots 1 to ${shots.length}.`);
          return n - 1;
        });
        const before = shots.filter((s) => s.ticked).map((s) => s.index);
        const source = state.source.source;
        await act(() => app.setTicks([...new Set(want)].sort((a, b) => a - b)));
        remember('ticks', async () => {
          if (state.source?.source !== source) throw new Error('A different video is open now. Open the earlier one first, then undo.');
          await act(() => app.setTicks(before));
          return `Ticks back to: ${before.map((i) => i + 1).join(', ') || 'none'}.`;
        });
        const now = state.source.shots.filter((s) => s.ticked).map((s) => s.index + 1);
        return { data: { ticked: now }, text: `Ticked shots: ${now.join(', ') || 'none'} (the video has ${shots.length}).` };
      },
    },

    /* what to do */
    {
      usage: 'mode <upscale|objects|hdr>',
      text: 'What to do (step 2): upscale = Upscale and enhance, objects = Refine objects, hdr = Convert to HDR (experimental). Each keeps its own notes.',
      run: async ({ args, need }) => {
        need(1);
        const m = String(args[0]).toLowerCase();
        if (!MODES[m]) throw new Error('The mode must be upscale, objects or hdr.');
        const before = state.mode;
        if (m === before) return { data: { mode: m }, text: `Already ${MODES[m]}.` };
        await act(() => app.setMode(m));
        app.openStep(2, { keep: true });
        remember(`mode ${m}`, async () => { await act(() => app.setMode(before)); return `Back to ${MODES[before]}.`; });
        return { data: { mode: m }, text: `${MODES[m]}.` };
      },
    },
    {
      usage: 'engine <ltx|taomate>',
      text: 'How Upscale and enhance makes the picture bigger (step 2): ltx = for calm shots, with squares and things (the default); taomate = TaoMate-RefVSR, for shots that move: it copies real detail from your photos onto the whole video, with no boxes. TaoMate needs WanGP 24.10 or newer.',
      run: async ({ args, need }) => {
        need(1);
        const e = String(args[0]).toLowerCase();
        if (!['ltx', 'taomate'].includes(e)) throw new Error('The engine must be ltx or taomate.');
        needTao();
        if (state.mode !== 'upscale') throw new Error('LTX or TaoMate is a choice of Upscale and enhance. Switch with: mode upscale');
        const before = state.engine;
        if (e === before) return { data: { engine: e }, text: `Already ${ENGINES[e]}.` };
        await act(() => app.setEngine(e));
        app.openStep(2, { keep: true });
        remember(`engine ${e}`, async () => { await act(() => app.setEngine(before)); return `Back to ${ENGINES[before]}.`; });
        return { data: { engine: e }, text: e === 'taomate' ? 'TaoMate. Add photos with: photo-add --file <picture> --text "her face"' : 'LTX.' };
      },
    },
    {
      usage: 'photos',
      text: 'The photos TaoMate copies detail from, for the open video: number, words, and the shot each one is for. Also the sentence Morpho writes for TaoMate from them.',
      run: async () => {
        needVideo(); needTao();
        const rows = state.taoNotes.photos.map(photoRow);
        return { data: { photos: rows, sentence: state.taoNotes.sentence, own: state.taoNotes.text || null }, text: (rows.map(photoLine).join('\n') || '  No photos yet. Add one with: photo-add --file <picture> --text "her face"') + `\n  sentence  ${oneLine(state.taoNotes.text || state.taoNotes.sentence)}${state.taoNotes.text ? '  (your own)' : ''}` };
      },
    },
    {
      usage: 'photo-add --file <picture> [--text "her face"]',
      text: 'Add a photo for TaoMate to copy detail from, with one or two words that say what it shows. Up to 6. A clear, close photo works best.',
      run: async ({ args, flags, files, fetchFile }) => {
        needVideo(); needTaoOn();
        const file = await pickFile(files, fetchFile, 'photo');
        const words = textOf(flags, args), count = state.taoNotes.photos.length;
        rememberPhotos('photo-add');
        await act(() => app.addTaoPhotos([file], words));
        if (state.taoNotes.photos.length === count) { undos.pop(); throw new Error(app.lastError() || 'The photo could not be added.'); }
        app.openStep(3, { keep: true });
        await settleTao();
        const row = photoRow(state.taoNotes.photos[count], count);
        return { data: row, text: `Added photo ${row.n}${row.text ? `: ${row.text}` : ' (no words yet: photo-words ' + row.n + ' her face)'}.` };
      },
    },
    {
      usage: 'photo-words <n> [words…]',
      text: 'Say what TaoMate\'s photo n shows, in one or two words ("her face", "the shawl"). Words or --text; no words empties it.',
      run: async ({ args, flags, need }) => {
        need(1); needVideo(); needTaoOn();
        const { photo, n } = photoAt(args[0]), words = textOf(flags, args.slice(1));
        rememberPhotos(`photo-words ${n}`);
        photo.text = words;
        await photosChanged();
        return { data: photoRow(photo, n - 1), text: `Photo ${n}: ${words || '(no words)'}` };
      },
    },
    {
      usage: 'photo-shot <n> <every|this>',
      text: 'Use TaoMate\'s photo n in every shot, or only in the shot on screen.',
      run: async ({ args, need }) => {
        need(2); needVideo(); needTaoOn();
        const { photo, n } = photoAt(args[0]), w = String(args[1]).toLowerCase();
        if (!['every', 'this'].includes(w)) throw new Error('It must be every (every shot) or this (only the shot on screen).');
        rememberPhotos(`photo-shot ${n}`);
        photo.only = w === 'this' ? state.source.shots[state.shot].start : null;
        await photosChanged();
        return { data: photoRow(photo, n - 1), text: `Photo ${n} is used ${w === 'this' ? `only in ${shotLabel()}` : 'in every shot'}.` };
      },
    },
    {
      usage: 'photo-remove <n>',
      text: 'Take TaoMate\'s photo n away. The picture file itself stays where it is.',
      run: async ({ args, need }) => {
        need(1); needVideo(); needTaoOn();
        const { photo, n } = photoAt(args[0]);
        rememberPhotos(`photo-remove ${n}`);
        app.removeTaoPhoto(photo.id);
        app.openStep(3, { keep: true });
        await settleTao();
        return { data: { removed: n, left: state.taoNotes.photos.length }, text: `Photo ${n} is gone. ${state.taoNotes.photos.length} left.` };
      },
    },
    {
      usage: 'faces <on|off>',
      text: 'Extra detail on faces (step 4, TaoMate only): Morpho finds each face and follows it, draws it again much bigger with more detail in the skin, and puts it back. Takes longer.',
      run: async ({ args, need }) => {
        need(1); needTaoOn();
        const v = String(args[0]).toLowerCase();
        if (!['on', 'off'].includes(v)) throw new Error('It must be on or off.');
        const before = state.tao.faces;
        await act(() => app.setTao({ faces: v === 'on' }));
        app.openStep(4, { keep: true });
        remember(`faces ${v}`, async () => { await act(() => app.setTao({ faces: before })); return `Extra detail on faces is ${before ? 'on' : 'off'} again.`; });
        return { data: { faces: state.tao.faces }, text: `Extra detail on faces: ${v}.${v === 'on' && state.taoInfo?.download ? ` ${state.taoInfo.download.words}` : ''}` };
      },
    },
    {
      usage: 'taomate [model|lora|lora-strength|repaint|sentence] [value]',
      text: 'TaoMate\'s "More settings" (step 4). Alone it shows them, with the H3 models and LoRAs WanGP has, your own ones too (a LoRA inside a folder is written folder/file). model <id>, lora <file name|none|auto> (auto = the realism slider when it is there), lora-strength <0-4>, repaint <20-90> in percent, sentence <your own words, or nothing for Morpho\'s>.',
      run: async ({ args, flags }) => {
        needTao();
        await app.loadTaoInfo();
        const info = state.taoInfo || { models: [], loras: [], use: {} };
        const field = args[0] === undefined ? '' : String(args[0]).toLowerCase(), value = textOf(flags, args.slice(1));
        if (!field) {
          const u = info.use || {};
          return {
            data: { ...info, sentence: state.taoNotes.text || state.taoNotes.sentence },
            text: info.ok ? [`  Model          ${u.model}`, `  LoRA           ${u.lora ? `${u.lora} at ${u.lora_strength}` : 'none'}`, `  Repaints       ${Math.round(u.repaint * 100)}%`, `  Faces          ${u.faces ? 'extra detail on' : 'off'}`,
              `  Models here    ${info.models.map((m) => m.id + (m.here ? '' : ' (not on this computer)')).join(', ')}`, `  LoRAs here     ${info.loras.join(', ') || 'none'}`, ...notWorking(info), info.download ? `  First time     ${info.download.words}` : ''].filter(Boolean).join('\n') : `  ${info.why}`,
          };
        }
        needTaoOn();
        if (field === 'sentence') {
          needVideo();
          rememberPhotos('taomate sentence');
          state.taoNotes.text = value;
          app.commitTao(); app.renderQuality();
          await settleTao();
          return { data: { sentence: value || state.taoNotes.sentence }, text: value ? 'TaoMate gets your own sentence now.' : 'Morpho writes the sentence again.' };
        }
        const change = {};
        if (field === 'model') {
          const m = info.models.find((x) => x.id === value || x.name.toLowerCase() === value.toLowerCase());
          if (!m) throw new Error(`TaoMate can use: ${info.models.map((x) => x.id).join(', ')}`);
          change.model = m.id;
        } else if (field === 'lora') {
          const low = value.toLowerCase(), found = findLora(info.loras, value);
          if (!found && !['none', 'auto'].includes(low)) throw new Error('That LoRA is not here. See: taomate');
          change.lora = found || (low === 'none' ? '' : null);
        } else if (field === 'lora-strength' || field === 'repaint') {
          const n = Number(value.replace('%', '')), [low, high] = field === 'repaint' ? [20, 90] : [0, 4];
          if (value === '' || !Number.isFinite(n) || n < low || n > high) throw new Error(`${field} goes from ${low} to ${high}.`);
          change[field === 'repaint' ? 'repaint' : 'lora_strength'] = field === 'repaint' ? n / 100 : n;
        } else throw new Error('What to change: model, lora, lora-strength, repaint or sentence.');
        const before = clone(state.tao);
        await act(() => app.setTao(change));
        app.openStep(4, { keep: true });
        remember(`taomate ${field}`, async () => { await act(() => app.setTao(before)); return `TaoMate's ${field} is back as it was.`; });
        return { data: state.tao, text: `TaoMate: ${field} is ${value}.${state.taoInfo?.download ? ` ${state.taoInfo.download.words}` : ''}` };
      },
    },
    {
      usage: 'ltx [model|lora|lora-strength] [value]',
      text: 'Your own model and LoRA for LTX Refine Details (step 4). Alone it shows them, with the models and LoRAs that fit, and what is wrong with a model file (.json) of yours that does not work. model <id|default> (one made from LTX 2.5 Distilled; one that is not on this computer yet is downloaded at the first render, 20 GB or more), lora <file name|none> (made for LTX 2.5; inside a folder it is written folder/file), lora-strength <0-2>. For Upscale and Refine objects; not for LTX\'s own HDR.',
      run: async ({ args, flags }) => {
        if (!app.hasLtxOwn()) throw new Error('This needs a newer Helicon plugin in WanGP. Update it, then restart WanGP.');
        await app.loadLtxInfo();
        const info = state.ltxInfo || { models: [], others: [], loras: [], use: {} };
        const field = args[0] === undefined ? '' : String(args[0]).toLowerCase(), value = textOf(flags, args.slice(1));
        if (!field) {
          const u = info.use || {};
          return {
            data: info,
            text: [`  Model          ${u.model}`, `  LoRA           ${u.lora ? `${u.lora} at ${u.lora_strength}` : 'none'}`, `  Models         ${info.models.map((m) => m.id + (m.here ? '' : ' (not on this computer yet)')).join(', ')}`,
              `  LoRAs here     ${info.loras.join(', ') || 'none'}`, ...notWorking(info)].filter(Boolean).join('\n'),
          };
        }
        const change = {}, low = value.toLowerCase();
        if (field === 'model') {
          const m = low === 'default' ? { id: '' } : info.models.find((x) => x.id === value || x.name.toLowerCase() === low);
          if (!m) throw new Error(`LTX can use: ${info.models.map((x) => x.id).join(', ')}`);
          change.model = m.id;
        } else if (field === 'lora') {
          const found = findLora(info.loras, value);
          if (!found && low !== 'none') throw new Error('That LoRA is not here. See: ltx');
          change.lora = found || '';
        } else if (field === 'lora-strength') {
          const n = Number(value);
          if (value === '' || !Number.isFinite(n) || n < 0 || n > 2) throw new Error('lora-strength goes from 0 to 2.');
          change.lora_strength = n;
        } else throw new Error('What to change: model, lora or lora-strength.');
        const before = clone(state.ltx);
        await act(() => app.setLtx(change));
        app.openStep(4, { keep: true });
        remember(`ltx ${field}`, async () => { await act(() => app.setLtx(before)); return `LTX's ${field} is back as it was.`; });
        return { data: state.ltx, text: `LTX: ${field} is ${value}.` };
      },
    },
    {
      usage: 'size <fullhd|2k>',
      text: 'Render size (step 4): Full HD or 2K. Refine objects keeps the video\'s own size.',
      run: async ({ args, need }) => {
        need(1);
        const s = String(args[0]).toLowerCase();
        if (!SIZES[s]) throw new Error('The size must be fullhd or 2k.');
        const before = state.size;
        await act(() => app.setSize(s));
        app.openStep(4, { keep: true });
        remember(`size ${s}`, async () => { await act(() => app.setSize(before)); return `Size back to ${SIZES[before]}.`; });
        return { data: { size: s, render: state.layout?.render || null }, text: `${SIZES[s]}${state.layout?.render ? `: this shot renders at ${state.layout.render.w} x ${state.layout.render.h}` : ''}${state.mode === 'objects' ? ' (Refine objects keeps its own size, so this only counts for the other modes)' : ''}.` };
      },
    },
    {
      usage: 'speed <fast|full>',
      text: 'Speed of the whole-picture refine (step 4): fast = a half-size draft, then the finish at full size (the default); full = every step at full size, about three times as long in our test. Not used by TaoMate, Refine objects, HDR by LTX or finish steps only.',
      run: async ({ args, need }) => {
        need(1);
        const s = String(args[0]).toLowerCase();
        if (!SPEEDS[s]) throw new Error('The speed must be fast or full.');
        if (!app.hasSpeed()) throw new Error('The Helicon running in WanGP is older and always renders the full way. Update the plugin and restart WanGP to choose the speed.');
        const before = state.speed;
        const unused = app.speedCounts() ? '' : ' (not used by what is set now: it counts for the whole-picture refine)';
        if (s === before) return { data: { speed: s }, text: `Already ${SPEEDS[s]}${unused}.` };
        await act(() => app.setSpeed(s));
        app.openStep(4, { keep: true });
        remember(`speed ${s}`, async () => { await act(() => app.setSpeed(before)); return `Speed back to ${SPEEDS[before]}.`; });
        return { data: { speed: s }, text: `Speed: ${SPEEDS[s]}${unused}.` };
      },
    },
    {
      usage: 'how <one|apart>',
      text: 'What you get with several shots: one = One whole video, apart = Each shot its own file.',
      run: async ({ args, need }) => {
        need(1);
        const h = String(args[0]).toLowerCase();
        if (!HOWS[h]) throw new Error('It must be one (one whole video) or apart (each shot its own file).');
        const before = state.how;
        app.setHow(h);
        remember(`how ${h}`, async () => { app.setHow(before); return `Back to: ${HOWS[before]}.`; });
        return { data: { how: h }, text: `${HOWS[h]}${state.source && state.source.shots.length < 2 ? ' (only matters with two or more shots)' : ''}.` };
      },
    },

    /* squares */
    {
      usage: 'square <n> [words…]',
      text: 'Write what is in square n of the shot on screen (numbered left to right, top to bottom; see notes). Words or --text; no words empties it.',
      run: async ({ args, flags, need }) => {
        need(1);
        needVideo();
        if (state.mode === 'objects') throw new Error('Refine objects does not use the squares. Switch with: mode upscale');
        const { key, col, row, n } = squareKey(args[0]);
        const words = textOf(flags, args.slice(1));
        rememberNotes(`square ${n}`);
        app.setPick('squares');
        state.sel = { kind: 'square', col, row };
        if (words) state.notes.squares[key] = words; else delete state.notes.squares[key];
        app.commitNotes();
        app.renderDescribe();
        app.openStep(3, { keep: true });
        await settle();
        return { data: { square: n, words }, text: words ? `Square ${n} of ${shotLabel()}: ${oneLine(words)}` : `Square ${n} of ${shotLabel()} is empty now.` };
      },
    },

    /* things */
    {
      usage: 'add-thing [x y] [--name …] [--text …]',
      text: 'Give a thing (a face, an object) its own box in the shot on screen. x y = its centre as shares of the picture (0.5 0.5 = middle, the default); --frame N places it on that frame.',
      run: async ({ args, flags }) => {
        needVideo();
        if (state.mode === 'hdr') throw new Error('Convert to HDR uses the squares only. Switch with: mode upscale');
        if (flags.frame !== undefined) {
          const f = intArg(flags.frame, '--frame');
          if (f < 0 || f > state.frames - 1) throw new Error(`This shot has frames 0 to ${state.frames - 1}.`);
          app.stage.setFrame(f);
        }
        const x = args[0] !== undefined ? share(args[0], 'x') : 0.5;
        const y = args[1] !== undefined ? share(args[1], 'y') : 0.5;
        rememberNotes('add-thing');
        const count = state.notes.things.length;
        app.addThing();   // the page's own "Add another thing": a box in the middle, selected
        const t = state.notes.things[state.notes.things.length - 1];
        if (state.notes.things.length === count || !t) { undos.pop(); throw new Error('Could not add a thing.'); }
        app.setPlace(t, [x * state.clipInfo.w, y * state.clipInfo.h]);
        if (typeof flags.name === 'string' && flags.name.trim()) t.name = flags.name.trim().slice(0, 60);
        if (typeof flags.text === 'string') t.text = flags.text;
        app.commitNotes();
        selectThing(t);
        await settle();
        return { data: thingRow(t), text: `Added thing ${t.id} (${t.name}) at x ${x}, y ${y} on frame ${state.frame} of ${shotLabel()}.` };
      },
    },
    {
      usage: 'thing <id> [what] [value…]',
      text: 'Change one thing: name <words>, text <words>, size <0.08-0.6>, stick <0.4-1> (stick to the original), moves on|off, place <x> <y> [--frame N], photo --file <pic> | photo off, use <known name>. Just <id> shows it.',
      run: async ({ args, flags, files, fetchFile, need }) => {
        need(1);
        needVideo();
        if (state.mode === 'hdr') throw new Error('Convert to HDR does not use things. Switch with: mode upscale');
        const t = findThing(args[0]);
        const field = String(args[1] || '').toLowerCase();
        const rest = args.slice(2);
        if (!field) { selectThing(t); const r = thingRow(t); return { data: r, text: `thing ${r.id}  ${r.name}\n  text   ${oneLine(r.text) || '(none)'}\n  box    ${r.size} at x ${r.at.x}, y ${r.at.y} (frame ${r.at.frame})\n  stick  ${r.trust}\n  moves  ${r.moves ? `yes, ${r.places} places` : 'no'}\n  photo  ${r.photo || 'none'}` }; }
        selectThing(t);
        let said;
        if (field === 'name') {
          const v = textOf(flags, rest);
          if (!v) throw new Error('Give the name: thing <id> name <words>');
          rememberNotes(`thing ${t.id} name`);
          t.name = v.slice(0, 60);
          said = `Thing ${t.id} is called ${t.name}.`;
        } else if (field === 'text' || field === 'words') {
          const v = textOf(flags, rest);
          rememberNotes(`thing ${t.id} text`);
          t.text = v;
          said = v ? `Thing ${t.id} (${t.name}): ${oneLine(v)}` : `Thing ${t.id} has no words now.`;
        } else if (field === 'size') {
          const v = Number(rest[0]);
          if (!(v >= 0.08 && v <= 0.6)) throw new Error('The box size goes from 0.08 to 0.6 (its width as a share of the picture).');
          rememberNotes(`thing ${t.id} size`);
          t.size = Math.round(v * 100) / 100;
          said = `Thing ${t.id} box size ${t.size}.`;
        } else if (field === 'stick' || field === 'trust') {
          const v = Number(rest[0]);
          if (!(v >= 0.4 && v <= 1)) throw new Error('Stick to the original goes from 0.4 to 1 (1 = keep the original most).');
          rememberNotes(`thing ${t.id} stick`);
          t.trust = Math.round(v * 100) / 100;
          said = `Thing ${t.id} sticks to the original at ${t.trust}.`;
        } else if (field === 'moves') {
          const v = String(rest[0] || '').toLowerCase();
          if (!['on', 'off', 'yes', 'no'].includes(v)) throw new Error('Use: thing <id> moves on|off');
          rememberNotes(`thing ${t.id} moves ${v}`);
          app.setMoves(t, v === 'on' || v === 'yes');   // on: like the tick box, it jumps to the last frame so the box can be placed there
          said = t.moves ? `Thing ${t.id} moves now. On screen: the last frame (${state.frame}); place its box there with: thing ${t.id} place <x> <y>` : `Thing ${t.id} stays still now, where it is on frame ${state.frame}.`;
        } else if (field === 'place') {
          if (flags.frame !== undefined) {
            const f = intArg(flags.frame, '--frame');
            if (f < 0 || f > state.frames - 1) throw new Error(`This shot has frames 0 to ${state.frames - 1}.`);
            app.stage.setFrame(f);
          }
          const x = share(rest[0], 'x'), y = share(rest[1], 'y');
          rememberNotes(`thing ${t.id} place`);
          app.setPlace(t, [x * state.clipInfo.w, y * state.clipInfo.h]);
          said = `Thing ${t.id} box at x ${x}, y ${y} on frame ${state.frame}${t.moves ? ` (${Object.keys(t.keys).length} places now)` : ''}.`;
        } else if (field === 'photo') {
          if (String(rest[0] || '').toLowerCase() === 'off' || flags.off) {
            rememberNotes(`thing ${t.id} photo off`);
            t.photo = '';
            said = `Thing ${t.id} has no photo now.`;
          } else {
            const file = await pickFile(files, fetchFile, 'photo');
            const kept = await post('photo', file, { name: file.name });
            rememberNotes(`thing ${t.id} photo`);
            t.photo = kept.photo;
            said = `Thing ${t.id} has the photo ${file.name}.`;
          }
        } else if (field === 'use') {
          const name = textOf(flags, rest).toLowerCase();
          const k = state.known.find((x) => x.name.toLowerCase() === name) || state.known.find((x) => x.name.toLowerCase().startsWith(name));
          if (!name || !k) throw new Error(`No thing called "${name}" was described before. See: known`);
          rememberNotes(`thing ${t.id} use ${k.name}`);
          Object.assign(t, { name: k.name, text: k.text, photo: k.photo || '' });
          said = `Thing ${t.id} is now ${k.name}, with its words${k.photo ? ' and photo' : ''}.`;
        } else throw new Error('What to change: name, text, size, stick, moves, place, photo or use.');
        app.commitNotes();
        selectThing(t);
        await settle();
        return { data: thingRow(t), text: said };
      },
    },
    {
      usage: 'remove-thing <id>',
      text: 'Remove a thing from the shot on screen (its box and words). Undo brings it back.',
      run: async ({ args, need }) => {
        need(1);
        needVideo();
        const t = findThing(args[0]);
        rememberNotes(`remove-thing ${t.id}`);
        app.removeThing(t);
        await settle();
        return { data: { removed: t.id }, text: `${t.name} (thing ${t.id}) removed from ${shotLabel()}.` };
      },
    },

    /* WanGP's form settings */
    {
      usage: 'setting <tiles|phase1> <value>',
      text: 'LTX Tiled Refine settings shared with WanGP\'s form: tiles quality|balanced|fast, phase1 fast|tiled. Undo puts the old value back.',
      run: async ({ args, need }) => {
        need(2);
        const key = String(args[0]).toLowerCase(), v = String(args[1]).toLowerCase();
        const ok = { tiles: ['quality', 'balanced', 'fast'], phase1: ['fast', 'tiled'] };
        if (!ok[key]) throw new Error('The setting must be tiles or phase1.');
        if (!ok[key].includes(v)) throw new Error(`${key} must be ${ok[key].join(', ')}.`);
        const before = state.settings?.[key];
        await act(() => app.saveSettings({ [key]: v }));
        app.renderQuality();
        app.openStep(4, { keep: true });
        if (before && before !== v) remember(`setting ${key}`, async () => { await act(() => app.saveSettings({ [key]: before })); app.renderQuality(); return `${key} back to ${before}.`; });
        return { data: state.settings, text: `${key}: ${v}. Used from the next render that starts.` };
      },
    },
    {
      usage: 'reference --file <picture> | --off',
      text: 'The face reference for WanGP\'s Refine Details renders (a grey frame with face crops). Undo puts the earlier one back while this page stays open.',
      run: async ({ flags, files, fetchFile }) => {
        const old = state.settings?.reference || null;
        // keep the earlier picture in memory, so undo can bring it back (the new one may overwrite its file)
        const oldBlob = old ? await fetch(fileUrl(old)).then((r) => (r.ok ? r.blob() : null)).catch(() => null) : null;
        const oldName = old ? old.split('/').pop() : '';
        if (flags.off) {
          if (!old) return { data: state.settings, text: 'There is no face reference.' };
          await act(() => app.removeReference());
          remember('reference off', async () => {
            if (!oldBlob) throw new Error('The earlier face reference could not be kept, so it cannot come back.');
            await act(() => app.setReference(new File([oldBlob], oldName, { type: oldBlob.type })));
            return 'The face reference is back.';
          });
          app.openStep(4, { keep: true });
          return { data: state.settings, text: 'Face reference removed.' };
        }
        const file = await pickFile(files, fetchFile, 'face reference picture');
        await act(() => app.setReference(file));
        remember('reference', async () => {
          if (!old) { await act(() => app.removeReference()); return 'No face reference again.'; }
          if (!oldBlob) throw new Error('The earlier face reference could not be kept, so it cannot come back.');
          await act(() => app.setReference(new File([oldBlob], oldName, { type: oldBlob.type })));
          return 'The earlier face reference is back.';
        });
        app.openStep(4, { keep: true });
        return { data: state.settings, text: `Face reference set from ${file.name}.` };
      },
    },

    /* the three finish steps (Neural DLSS, Bigger with DLSS, Fast HDR) */
    ...finishCommands(),

    /* looking */
    {
      usage: 'view <picture|skin|compare> [n]',
      text: 'Show the picture, Real skin on that picture (before and after), or compare before and after: the last result of this video, or result n from results.',
      run: async ({ args, need }) => {
        need(1);
        const v = String(args[0]).toLowerCase();
        if (v === 'picture') { app.setView('picture'); return { data: { view: 'picture' }, text: 'Showing the picture.' }; }
        if (v === 'skin') { const shown = await skinView(); return { data: { view: 'skin', shown }, text: skinText() }; }
        if (v !== 'compare') throw new Error('Use: view picture, view skin, or view compare [n]');
        if (args[1] !== undefined) {
          await app.loadResults();
          const r = state.results[intArg(args[1], 'The result') - 1];
          if (!r) throw new Error(`There is no result ${args[1]}. See: results`);
          state.result = { file: r.file, before: r.before, spots: r.spots || [] };
        }
        if (!state.result) throw new Error('There is no result for this video yet. See: results, then view compare <n>.');
        app.showCompare();
        return { data: { view: 'compare', result: state.result }, text: `Comparing before and after: ${state.result.file}` };
      },
    },

    /* projects */
    {
      usage: 'save [name] [--force]',
      text: 'Save the project (.morpho) in the Refine projects folder, under its name or a new one. Writes a file: undo does not take it back. --force saves over another project of that name.',
      run: async ({ args, flags }) => {
        needVideo();
        const name = args.join(' ').trim().replace(/[\\/:*?"<>|]+/g, '_').replace(/\.morpho$/i, '');
        if (!name && !state.project.name) throw new Error('This project has no name yet: save <name>');
        if (name && name !== state.project.name) {
          const d = await hubJSON('GET', 'files/refine').catch(() => ({ files: [] }));
          const ext = state.brand?.tools?.refine?.ext || '.morpho';
          if ((d.files || []).some((f) => f.name.toLowerCase() === (name + ext).toLowerCase()) && !flags.force) {
            throw new Error(`There is already a project called ${name}. Pick another name, or add --force to save over it.`);
          }
          app.setProjectName(name);
          state.project.modified = null;
        }
        await act(() => app.save());
        if (state.dirty) throw new Error(app.lastError() || 'It was not saved.');
        return { data: { project: state.project.name }, text: `Saved as ${state.project.name}${state.brand?.tools?.refine?.ext || '.morpho'}.` };
      },
    },
    {
      usage: 'open-project <name>',
      text: 'Open a saved project (see projects). It sets the cuts, ticks and notes of its video back to what was saved: undo does not take that back.',
      run: async ({ args, need }) => {
        need(1);
        needIdle();
        const d = await hubJSON('GET', 'files/refine');
        const want = args.join(' ').toLowerCase();
        const f = (d.files || []).find((x) => x.name.toLowerCase() === want) || (d.files || []).find((x) => x.name.toLowerCase().replace(/\.(morpho|json)$/, '') === want)
          || (d.files || []).find((x) => x.name.toLowerCase().startsWith(want));
        if (!f) throw new Error(`No project called "${args.join(' ')}". See: projects`);
        const text = await hubJSON('GET', 'files/refine/' + encodeURIComponent(f.name));
        await act(() => app.openProjectText(typeof text === 'string' ? text : JSON.stringify(text), f.name, true));
        if (!state.source) throw new Error(`Could not open ${f.name}.`);
        return { data: { project: state.project.name, video: state.source.name }, text: `Opened ${f.name}: ${state.source.name}, ${shotLabel()}.` };
      },
    },

    /* running */
    {
      usage: 'render [--wait] [--mode M] [--size S] [--each|--whole] [--agree]',
      text: 'Press the render button (it uses the GPU on WanGP). --mode, --size, --each or --whole change those choices first, as if clicked. --wait follows it to the end. When TaoMate has to download its files first, it says how big they are and stops: --agree says yes to that. Cannot be undone: stop it with stop.',
      run: async ({ flags, progress }) => {
        needVideo(); needIdle();
        if (flags.mode !== undefined) await commands.find((c) => c.usage.startsWith('mode ')).run({ args: [String(flags.mode)], need: () => {} });
        if (flags.size !== undefined) await commands.find((c) => c.usage.startsWith('size ')).run({ args: [String(flags.size)], need: () => {} });
        if (flags.each || flags.whole) await commands.find((c) => c.usage.startsWith('how ')).run({ args: [flags.each ? 'apart' : 'one'], need: () => {} });
        if (app.taoOn() && state.taoInfo?.download && !flags.agree) throw new Error(`${state.taoInfo.download.words} Ask the person first, then: render --agree`);
        let job = await act(() => app.startRender());
        if (!job) throw new Error(app.lastError() || 'The render did not start.');
        if (!flags.wait) return { data: job, text: `Started ${job.id}: ${MODES[job.mode] || state.mode}${job.engine === 'taomate' ? ' with TaoMate' : ''}. Follow it with: job   Stop it with: stop` };
        let last = '';
        while (live(state.job)) {
          const j = state.job;
          const line = j ? `${pct(j)}  ${j.shot && !/^shot /i.test(j.stage || '') ? `shot ${j.shot[0]} of ${j.shot[1]}: ` : ''}${j.stage || ''}` : '';
          if (line && line !== last) { progress(line); last = line; }
          await sleep(700);
        }
        job = state.job;
        if (job.state === 'error') throw new Error(job.error || 'The render failed.');
        return { data: job, text: jobText(job) };
      },
    },
    {
      usage: 'stop',
      text: 'Press Stop on the render that is running.',
      run: async () => {
        if (!live(state.job)) {
          const d = await get('job').catch(() => null);
          if (!live(d?.job)) return { data: { stopping: false }, text: 'Nothing is rendering.' };
          state.job = d.job;
        }
        await act(() => app.stopRender());
        return { data: { stopping: true, job: state.job }, text: 'Stopping it.' };
      },
    },

    /* the safety net */
    {
      usage: 'undo',
      text: 'Take back the last change the AI made here (newest first). Renders, saved files and opened projects are not on this list.',
      run: async () => {
        const last = undos.pop();
        if (!last) throw new Error('There is nothing the AI changed here to take back.');
        try {
          const said = await last.run();
          return { data: { undone: last.what, left: undos.length }, text: `Undone: ${last.what}. ${said || ''}`.trim() };
        } catch (e) {
          throw new Error(`Could not undo ${last.what}: ${e.message}`);
        }
      },
    },
    {
      usage: 'history',
      text: 'The AI changes that undo can take back, newest last.',
      run: async () => ({ data: undos.map((u, i) => ({ n: i + 1, what: u.what })), text: undos.map((u, i) => `  ${i + 1}  ${u.what}`).join('\n') || 'Nothing to take back.' }),
    },
  ];

  return linkTool('refine', commands, {
    describe: () => (state.source ? `${state.source.name} · shot ${state.shot + 1} of ${state.source.shots.length}` : ''),
  });
}
