"""The studio's one AI choice, used by every tool.

The choice and the keys live on this PC in ~/.crisalida/ai.json. Pages are told which model is chosen and whether a key is saved,
never the key itself. A tool's request reaches its server code (the Node side-process) with the chosen model filled in here.

    main      the model every tool uses
    prompts   optional: another one for video prompts (Calliope's canvas Run / Refine / Fix / Check)

OpenRouter and OpenCode are called by the tool's own server code, exactly as before. LM Studio, WanGP's own model, Claude Code and
the opencode app and an AI app paired through the connector are reached through this file (route(role) points the tool at /api/hub/ai/v1/<role>/chat/completions with a key made new at every start).

WanGP is only imported inside the functions that need it, so the preview still runs without it.
"""
from __future__ import annotations

import json
import os
import queue
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

import httpx

from . import activity, paths

ROLES = ("main", "prompts")
PROVIDERS = ("wangp", "lmstudio", "claude", "openrouter", "opencode", "opencodeapp", "paired")
APPS = {"claude": "Claude Code", "opencodeapp": "opencode", "paired": "Your AI"}   # answer with their own login: programs on this PC, or an app paired through the connector
PROMPT_MODES = {"craft", "refine", "fix", "check"}   # Calliope's modes that write video prompts
TOKEN = secrets.token_hex(24)                        # proves a call to the local gateway comes from this studio
DEFAULT_LMSTUDIO = "http://127.0.0.1:1234"
OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions"
OPENCODE_URL = {"zen": "https://opencode.ai/zen/v1/chat/completions", "go": "https://opencode.ai/zen/go/v1/chat/completions"}
# The OpenCode models that speak plain chat-completions (the same list the script app kept in src/lib/aiUrls.ts).
OPENCODE_MODELS = {
    "zen": ["mimo-v2.6-flash-free", "mimo-v2.5-free", "deepseek-v4-flash-free", "ling-3.0-flash-fin-free", "nemotron-3-ultra-free",
            "nemotron-3.5-lightning-free", "jev-1.13-free", "deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-v4-flash",
            "deepseek-v4-flash-vision-exp", "glm-5.3-flash", "glm-5.3", "glm-5.2", "glm-5.1", "glm-5", "minimax-m3", "minimax-m2.7",
            "minimax-m2.5", "kimi-k3", "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5", "qwen3.8-flash", "qwen3.6-plus", "qwen3.5-plus",
            "jev-1.13", "big-pickle"],
    "go": ["kimi-k3", "kimi-k2.7-code", "kimi-k2.6", "kimi-k2.5", "longcat-2.0", "glm-5.3-flash", "glm-5.3", "glm-5.2", "glm-5.1",
           "glm-5", "deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4.1-flash", "deepseek-flash", "deepseek-v4-flash-vision-exp",
           "qwen3.8-flash", "mimo-v2-pro", "mimo-v2-omni", "mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.5-pro", "mimo-v2.5",
           "hy4-preview", "hy3", "hy3-preview", "grok-4.7", "grok-4.6", "grok-4.5", "omen-alpha"],
}
NOT_CHOSEN = "No AI is chosen yet. Press AI on the studio's start page and pick one."

_lock = threading.Lock()
_catalog: dict = {}   # OpenRouter's public model list, kept for a while
_app_models: dict = {}


class AIError(Exception):
    """A plain sentence for the person using the page."""


class CannotRead(AIError):
    """This model cannot take what was sent; a smaller form of it may do."""


# ── the saved choice ─────────────────────────────────────────────────────────────────────────────────────────────────────────
def _file():
    return paths.data_dir() / "ai.json"


def load() -> dict:
    try:
        data = json.loads(_file().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _env_key(name: str) -> str:
    """A key already written in ~/.crisalida/secrets.env keeps working."""
    if name != "openrouter":
        return ""
    from . import sidecar
    return sidecar.read_secrets().get("OPENROUTER_API_KEY", "")


def key_for(provider: str, data: dict | None = None) -> str:
    data = load() if data is None else data
    return str((data.get("keys") or {}).get(provider) or "") or _env_key(provider)


def lmstudio_base(data: dict | None = None) -> str:
    data = load() if data is None else data
    return str(data.get("lmstudio_url") or DEFAULT_LMSTUDIO)


def _clean_lmstudio(raw: str) -> str:
    """Only an LM Studio on this PC: a page must not be able to point the studio at any other machine."""
    raw = (raw or "").strip().rstrip("/")
    if not raw:
        return DEFAULT_LMSTUDIO
    if "://" not in raw:
        raw = "http://" + raw
    parts = urlsplit(raw)
    if parts.scheme != "http" or parts.hostname not in ("127.0.0.1", "localhost") or parts.username:
        raise AIError("The LM Studio address has to be on this computer, for example http://127.0.0.1:1234")
    return f"http://{parts.hostname}:{parts.port or 1234}"


def _clean_choice(value) -> dict | None:
    if not value:
        return None
    if not isinstance(value, dict) or value.get("provider") not in PROVIDERS:
        raise AIError("That is not a choice the studio knows.")
    provider = value["provider"]
    model = str(value.get("model") or "").strip()[:200]
    if provider == "wangp":
        return {"provider": provider, "model": ""}
    if provider in APPS:
        # it ends up on a command line: letters, digits and . _ / : - only, and never something that reads as an option
        if model and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/:-]*", model):
            raise AIError("That is not a model name.")
        return {"provider": provider, "model": model}
    if not model:
        raise AIError("Pick a model.")
    choice = {"provider": provider, "model": model}
    if provider == "opencode":
        choice["plan"] = "go" if value.get("plan") == "go" else "zen"
    return choice


def save(change: dict) -> None:
    with _lock:
        data = load()
        for role in ROLES:
            if role in change:
                data[role] = _clean_choice(change[role])
        if isinstance(change.get("keys"), dict):
            keys = dict(data.get("keys") or {})
            for name, value in change["keys"].items():
                if name not in ("openrouter", "opencode"):
                    continue
                value = str(value or "").strip()
                if value and (len(value) < 8 or len(value) > 400 or any(c.isspace() for c in value)):
                    raise AIError("That does not look like a key.")
                if value:
                    keys[name] = value
                else:
                    keys.pop(name, None)
            data["keys"] = keys
        if "lmstudio_url" in change:
            data["lmstudio_url"] = _clean_lmstudio(change["lmstudio_url"])
        part = _file().with_suffix(".part")
        part.write_text(json.dumps(data, indent=1), encoding="utf-8")
        os.replace(part, _file())


# ── WanGP's own model ────────────────────────────────────────────────────────────────────────────────────────────────────────
def _wgp_config() -> dict:
    for name in ("__main__", "wgp"):
        config = getattr(sys.modules.get(name), "server_config", None)
        if isinstance(config, dict):
            return config
    return {}


def wangp_state() -> dict:
    """{"ready", "name", "detail"}"""
    if not paths.INSIDE_WANGP:
        return {"ready": False, "name": "", "detail": "WanGP is not attached."}
    engine = str((_wgp_config().get("llm_engines") or {}).get("deepy") or "")
    words = engine.replace("qwen3_5", "Qwen 3.5").replace("gemma4", "Gemma 4").replace("qwen4", "Qwen 4").replace("qwen3", "Qwen 3").replace("_a3b", "").split("_")
    name = " ".join(w.upper() if w[:-1].isdigit() and w.endswith("b") else w[:1].upper() + w[1:] for w in words if w)
    try:
        from shared.deepy.plugin_jobs import DeepyClient
        from shared.prompt_enhancer import in_process
        DeepyClient("crisalida-studio")
        if not in_process.available():
            return {"ready": False, "name": name, "detail": "Switch on the prompt enhancer in WanGP (Configuration), then come back."}
    except Exception as error:
        return {"ready": False, "name": name, "detail": f"WanGP's model cannot be reached: {error}"}
    return {"ready": True, "name": name or "WanGP's model", "detail": "Runs on your graphics card. It waits for renders to finish."}


def _run_on_wangp(texts: list[str], instructions: str, max_tokens: int, pictures: list | None = None) -> list[str]:
    """One turn on the graphics card: wait for what is running, answer, give the card back."""
    import shared.api as wangp_api
    from shared.deepy.plugin_jobs import DeepyClient
    from shared.utils.process_locks import acquire_GPU_ressources, release_GPU_ressources
    deepy = DeepyClient("crisalida-studio")
    activity.ai_begin("Studio AI")          # the activity line: waiting, loading, looking, writing (hub/activity.py)
    try:
        with deepy.turn():                      # behind Deepy and the generation queue
            with wangp_api._GENERATION_LOCK:    # behind renders started by the studio's own tools
                state = deepy._service._state
                acquire_GPU_ressources(state, "crisalida_ai", "Crisálida AI")
                try:
                    activity.ai_say("Getting the model ready")
                    answers = _answer(texts, instructions, max_tokens, pictures)
                finally:
                    release_GPU_ressources(state, "crisalida_ai")
    finally:
        activity.ai_end()
    _keep_warm()
    return [str(a or "") for a in answers]


# ── keeping the model on the card between answers (owner, 17 Dec 2026) ──
# Loading it takes about 40 s and an answer 2-5 s, so a chat with Marty spent most of its time loading. After an answer the model
# now stays on the graphics card for KEEP_WARM seconds; each new answer starts the clock again. WanGP's memory manager still
# moves it out if a render needs the room (it is loaded with residencyClass=1: it gives way before the video model), and when
# the time is up it leaves the card the same way as before, taking its turn behind Deepy and the renders.
KEEP_WARM = 240
_warm = {"until": 0.0, "loaded": False, "timer": None}


def _keep_warm() -> None:
    with _lock:
        _warm["until"] = time.monotonic() + KEEP_WARM
        if _warm["timer"] is None and _warm["loaded"]:
            _warm["timer"] = threading.Thread(target=_cool_down, name="crisalida-ai-warm", daemon=True)
            _warm["timer"].start()


def _cool_down() -> None:
    while True:
        with _lock:
            left = _warm["until"] - time.monotonic()
        if left > 0:
            time.sleep(min(left, 30))
            continue
        try:
            import shared.api as wangp_api
            from shared.deepy.plugin_jobs import DeepyClient
            deepy = DeepyClient("crisalida-studio")
            with deepy.turn():
                with wangp_api._GENERATION_LOCK:
                    with _lock:
                        if _warm["until"] - time.monotonic() > 0:   # a new answer came while waiting for the turn
                            continue
                        _warm["loaded"] = False
                    from shared.utils.process_locks import acquire_GPU_ressources, release_GPU_ressources
                    wgp = next(m for m in (sys.modules.get("__main__"), sys.modules.get("wgp")) if hasattr(m, "release_prompt_enhancer"))
                    state = deepy._service._state
                    acquire_GPU_ressources(state, "crisalida_ai", "Crisálida AI")
                    try:
                        wgp.release_prompt_enhancer()
                    finally:
                        release_GPU_ressources(state, "crisalida_ai")
        except Exception:
            import traceback
            traceback.print_exc()
        with _lock:
            _warm["timer"] = None
        return


LOOK = ("Describe this picture for a film director who cannot see it: who and what is in it, the framing and lens, where the light comes from, "
        "the colours, the setting, and any writing you can read. Say only what you see.")


def _answer(texts: list[str], instructions: str, max_tokens: int, pictures: list | None) -> list[str]:
    """The same calls WanGP makes for its own prompt writing (its plugin shortcut in_process.enhance, and with pictures its
    picture-aware writing: the model looks at every picture, then answers with what it saw in front of it), with WanGP's
    own progress hooks handed in, so the activity line shows the model loading, the pictures being read and the words
    being written, as WanGP's own progress bar does."""
    from shared.prompt_enhancer.images import ImageContext
    from shared.remote_llm.config import is_remote_engine, resolve_role_engine
    wgp = next(m for m in (sys.modules.get("__main__"), sys.modules.get("wgp")) if hasattr(m, "process_prompt_enhancer"))
    local = not is_remote_engine(resolve_role_engine(wgp.server_config, "prompt_enhancer"))
    seen = ImageContext(images=pictures, labels=[f"Picture {n}" for n in range(1, len(pictures) + 1)]) if pictures else None
    from shared.prompt_enhancer.progress import EnhancementProgress
    calls = {"stop_requested": lambda: False, "enhancement_progress": EnhancementProgress(activity.ai_step)}
    try:
        if local:
            if wgp.offloadobj is not None:
                wgp.offloadobj.unload_all()
            wgp.offload_registry.unload_vram()   # the enhancer is not in this registry, so a warm model stays
            wgp.ensure_prompt_enhancer_loaded(progress=activity.ai_step)
        if not pictures:
            return wgp.process_prompt_enhancer("", {}, "T", texts, None, None, False, False, 0, prompt_enhancer_instructions=instructions,
                                               text_encoder_max_tokens=max_tokens, enhancer_kwargs={"generation_callbacks": calls})
        model_def = {"image_prompt_enhancer_vision_instructions": LOOK, "image_prompt_enhancer_vision_max_tokens": 400, "prompt_enhancer_video_duration": False}
        return wgp.process_prompt_enhancer("", model_def, "TI", texts, None, None, False, False, 0, prompt_enhancer_instructions=instructions,
                                           text_encoder_max_tokens=max_tokens, enhancer_kwargs={"image_contexts": [seen] * len(texts), "generation_callbacks": calls})
    except BaseException:
        if local:
            wgp.release_prompt_enhancer()   # something went wrong: give the card back at once, as before
            local = False                   # so the finally below does not mark it warm
            with _lock:
                _warm["loaded"] = False
        raise
    finally:
        if local and KEEP_WARM <= 0:
            wgp.release_prompt_enhancer()
        elif local:
            with _lock:
                _warm["loaded"] = True


_jobs: queue.Queue = queue.Queue()
_worker: list = []


def _work() -> None:
    held: list = []
    while True:
        first = held.pop(0) if held else _jobs.get()
        time.sleep(0.4)   # rewrites come three at a time: take them together, so the model is loaded once
        while not _jobs.empty():
            held.append(_jobs.get())
        same = lambda j: (j["instructions"], j["max_tokens"]) == (first["instructions"], first["max_tokens"]) and not j["pictures"] and not first["pictures"]
        batch = [first] + [j for j in held if same(j)]
        held = [j for j in held if all(j is not b for b in batch)]
        activity.ai_queued(-len(batch))
        try:
            for job, answer in zip(batch, _run_on_wangp([j["text"] for j in batch], first["instructions"], first["max_tokens"], first["pictures"])):
                job["answer"] = answer
        except Exception as error:
            import traceback
            traceback.print_exc()
            for job in batch:
                job["error"] = f"WanGP's model could not answer: {error}"
        for job in batch:
            job["done"].set()


def _plain(content) -> str:
    if isinstance(content, list):
        return "\n".join(str(p.get("text") or "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    return str(content or "")


def pictures_in(messages: list) -> list:
    """The pictures of a chat, newest last, at most eight. Anything else (a video, a link) raises, and the tool's server code
    then tries again with the clip's stills or with the file itself."""
    import base64
    import io

    from PIL import Image
    found = []
    for message in messages:
        for part in message.get("content") if isinstance(message.get("content"), list) else []:
            kind = part.get("type") if isinstance(part, dict) else None
            if kind in (None, "text"):
                continue
            url = str((part.get("image_url") or {}).get("url") or "")
            if kind != "image_url" or not url.startswith("data:image/") or "," not in url:
                raise CannotRead("WanGP's model reads pictures, not this kind of file.")
            try:
                picture = Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1])))
                picture.load()
            except Exception:
                raise CannotRead("One of the pictures could not be read.")
            found.append(picture.convert("RGB"))
    return found[-8:]


def wangp_job(messages: list, max_tokens: int) -> dict:
    """Queue a chat for WanGP's model. Returns a job: wait on job["done"], then read job["answer"] or job["error"].
    WanGP's model takes one instruction and one text, so an earlier conversation is written out inside the text."""
    state = wangp_state()
    if not state["ready"]:
        raise AIError(state["detail"])
    instructions = "\n\n".join(_plain(m.get("content")) for m in messages if m.get("role") == "system")
    talk = [(m.get("role"), _plain(m.get("content"))) for m in messages if m.get("role") != "system"]
    if len(talk) == 1:
        text = talk[0][1]
    else:
        earlier = "\n\n".join(f"{'You' if role == 'assistant' else 'Writer'}: {words}" for role, words in talk[:-1])
        text = f"The conversation so far:\n\n{earlier}\n\nThe writer now says:\n\n{talk[-1][1] if talk else ''}"
    job = {"text": text, "instructions": instructions, "max_tokens": max(64, min(int(max_tokens or 2048), 8192)), "pictures": pictures_in(messages), "done": threading.Event()}
    with _lock:
        if not _worker:
            _worker.append(threading.Thread(target=_work, name="crisalida-ai", daemon=True))
            _worker[0].start()
    _jobs.put(job)
    activity.ai_queued(+1)
    return job


# ── Claude Code and the opencode app ─────────────────────────────────────────────────────────────────────────────────────────
def find_app(provider: str) -> str:
    name = "claude" if provider == "claude" else "opencode"
    found = shutil.which(name)
    if found:
        return found
    appdata = os.environ.get("APPDATA") or os.path.join(os.path.expanduser("~"), "AppData", "Roaming")
    for folder in (os.path.join(appdata, "npm"), os.path.join(os.path.expanduser("~"), ".local", "bin")):
        for ending in (".exe", ".cmd", ""):
            candidate = os.path.join(folder, name + ending)
            if os.path.isfile(candidate):
                return candidate
    return ""


def app_state(provider: str) -> dict:
    if provider == "paired":
        return pair_state()
    name = APPS[provider]
    ready_ = bool(find_app(provider))
    return {"ready": ready_, "name": name, "detail": "" if ready_ else f"{name} was not found on this computer. Install it and sign in once, then open this menu again."}


def _ask_app(provider: str, model: str, text: str) -> str:
    """One question to the program, in an empty folder, with nothing it can change."""
    program = find_app(provider)
    if not program:
        raise AIError(app_state(provider)["detail"])
    with tempfile.TemporaryDirectory(prefix="crisalida-ai-") as folder:
        if provider == "claude":
            command = [program, "-p", "--output-format", "text", "--tools", "", "--strict-mcp-config"] + (["--model", model] if model else [])
            options = {"input": text}
        else:
            request = os.path.join(folder, "request.md")
            with open(request, "w", encoding="utf-8") as file:
                file.write(text)
            # the message goes first: -f takes everything after it as another file
            command = [program, "run", "Answer the request in the attached file. Reply with the answer only.", "--agent", "plan"]
            command += (["-m", model] if model else []) + ["-f", request]
            options = {"stdin": subprocess.DEVNULL}
        done = subprocess.run(command, cwd=folder, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), **options)
    words = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", done.stdout or "").strip()
    if done.returncode != 0 or not words:
        why = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", done.stderr or done.stdout or "").strip()[-300:]
        raise AIError(f"{APPS[provider]} did not answer: {why or 'no output'}")
    return words


def app_job(messages: list, choice: dict) -> dict:
    """The same kind of job as wangp_job, answered by a program. These take words only."""
    if choice.get("provider") == "paired":
        return pair_job(messages)
    head = "Answer the way the SYSTEM part says. Do not use tools and do not create files. Reply with the answer only.\n\n"
    text = head + "\n\n".join(f"### {str(m.get('role') or 'user').upper()}\n{_plain(m.get('content'))}" for m in messages)
    job = {"done": threading.Event()}

    def run():
        try:
            job["answer"] = _ask_app(choice["provider"], choice.get("model") or "", text)
        except Exception as error:
            job["error"] = str(error)
        job["done"].set()

    threading.Thread(target=run, name="crisalida-ai-app", daemon=True).start()
    return job


# ── your own AI app, paired through the connector (owner, 18 Dec 2026) ──────────────────────────────────────────────────────
# Any AI app with the studio's connector (cli/mcp.mjs) can be Marty's model: the menu shows a short code, the person tells their
# app the code once, and from then on the app takes each of Marty's turns (`next`) and gives the answer back (`answer`). Marty's
# own code does the rest, so every tool, the canvas modes and the animations stay exactly as with any other model.
# Nothing here is reachable by a web page (the routes in app.py refuse browsers); the code only proves the person saw the menu.
PAIR_ALIVE = 75          # seconds since the app last asked for work, after which it counts as gone
_pair = {"code": "", "token": "", "name": "", "seen": 0.0, "jobs": [], "waiting": {}, "sent_system": "", "cond": threading.Condition()}


def pair_code() -> str:
    """The code the menu shows; a new one only after it was used or on a new start."""
    with _pair["cond"]:
        if not _pair["code"]:
            _pair["code"] = f"{secrets.randbelow(9000) + 1000}"
        return _pair["code"]


def pair_state() -> dict:
    alive = bool(_pair["token"]) and time.time() - _pair["seen"] < PAIR_ALIVE
    if alive:   # a code all the same, so another chat can take over
        return {"ready": True, "name": _pair["name"] or "Your AI", "detail": "", "code": pair_code()}
    return {"ready": False, "name": "Your AI", "code": pair_code(),
            "detail": f"Not connected. In your AI app (with the Crisálida Studio connector) write: pair with Helicon {pair_code()}"}


def pair_claim(code: str, name: str) -> str:
    with _pair["cond"]:
        if not _pair["code"] or str(code).strip() != _pair["code"]:
            raise AIError("That code is not the one in Marty's AI menu. Open the menu, pick Your AI, and use the code shown there.")
        _pair.update(token=secrets.token_hex(24), name=str(name or "Your AI")[:60], seen=time.time(), code="", sent_system="")
        _pair["cond"].notify_all()
        return _pair["token"]


def _pair_check(token: str) -> None:
    if not token or not secrets.compare_digest(str(token), _pair["token"] or "-"):
        raise AIError("This chat is not paired with Helicon any more. Pair it again with the code in Marty's AI menu.")


def pair_next(token: str, wait: float = 40) -> dict | None:
    """The oldest turn nobody took yet, or None after `wait` seconds. Instructions are sent whole only when they changed."""
    _pair_check(token)
    end = time.time() + wait
    with _pair["cond"]:
        while True:
            _pair["seen"] = time.time()
            if _pair["jobs"]:
                job = _pair["jobs"].pop(0)
                _pair["waiting"][job["id"]] = job
                system = job["system"]
                same = bool(system) and system == _pair["sent_system"]
                _pair["sent_system"] = system or _pair["sent_system"]
                return {"id": job["id"], "instructions": "(the same as the last turn)" if same else system, "conversation": job["talk"]}
            left = end - time.time()
            if left <= 0:
                return None
            _pair["cond"].wait(min(left, 5))


def pair_answer(token: str, job_id: str, text: str) -> None:
    _pair_check(token)
    with _pair["cond"]:
        _pair["seen"] = time.time()
        job = _pair["waiting"].pop(str(job_id), None)
    if not job:
        raise AIError("That turn is not waiting for an answer (it was answered already, or Marty gave up on it).")
    job["answer"] = str(text or "")
    job["done"].set()


def pair_job(messages: list) -> dict:
    state = pair_state()
    if not state["ready"]:
        raise AIError(state["detail"])
    system = "\n\n".join(_plain(m.get("content")) for m in messages if m.get("role") == "system")
    talk = [{"from": "you (Marty)" if m.get("role") == "assistant" else "writer", "says": _plain(m.get("content"))} for m in messages if m.get("role") != "system"]
    job = {"id": secrets.token_hex(4), "system": system, "talk": talk, "done": threading.Event()}
    with _pair["cond"]:
        _pair["jobs"].append(job)
        _pair["cond"].notify_all()

    def give_up():   # an app that left mid-turn: Marty gets a plain sentence instead of waiting for ever
        while not job["done"].wait(15):
            if time.time() - _pair["seen"] > PAIR_ALIVE:
                with _pair["cond"]:
                    _pair["waiting"].pop(job["id"], None)
                    if job in _pair["jobs"]:
                        _pair["jobs"].remove(job)
                job["error"] = f"{_pair['name'] or 'Your AI'} stopped answering. Check its chat is still open, or pair it again."
                job["done"].set()

    threading.Thread(target=give_up, name="crisalida-ai-pair", daemon=True).start()
    return job


# ── what a page may see ──────────────────────────────────────────────────────────────────────────────────────────────────────
def lmstudio_models(base: str) -> list[dict]:
    try:
        answer = httpx.get(f"{base}/v1/models", timeout=2.5)
        answer.raise_for_status()
        return [{"id": m["id"], "name": m["id"]} for m in answer.json().get("data", []) if "embed" not in m["id"].lower()]
    except Exception:
        return []


def models(provider: str) -> list[dict]:
    """[{id, name, plan?, free?, sees?}]"""
    if provider == "paired":
        return []
    if provider == "claude":
        return [{"id": "", "name": "Its own choice"}] + [{"id": m, "name": m} for m in ("sonnet", "opus", "haiku")]
    if provider == "opencodeapp":
        if _app_models.get("at", 0) < time.time() - 600:
            listed = []
            try:
                done = subprocess.run([find_app(provider), "models"], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60,
                                      stdin=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                listed = [line.strip() for line in done.stdout.splitlines() if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]*/[A-Za-z0-9._/:-]+", line.strip())]
            except Exception:
                pass
            _app_models.update(at=time.time(), models=[{"id": "", "name": "Its own choice"}] + [{"id": m, "name": m, "free": m.endswith("free")} for m in listed])
        return _app_models["models"]
    if provider == "lmstudio":
        return lmstudio_models(lmstudio_base())
    if provider == "opencode":
        return [{"id": m, "name": m, "plan": plan, "free": m.endswith("-free")} for plan, listed in OPENCODE_MODELS.items() for m in listed]
    if provider == "openrouter":
        if _catalog.get("at", 0) < time.time() - 3600:
            try:
                answer = httpx.get("https://openrouter.ai/api/v1/models", timeout=15)
                answer.raise_for_status()
                found = [{"id": m["id"], "name": m.get("name") or m["id"], "free": m["id"].endswith(":free"),
                          "sees": "image" in ((m.get("architecture") or {}).get("input_modalities") or [])} for m in answer.json().get("data", [])]
                _catalog.update(at=time.time(), models=sorted(found, key=lambda m: (not m["free"], m["name"].lower())))
            except Exception:
                if not _catalog.get("models"):
                    raise AIError("OpenRouter's model list did not load. Check your internet connection.")
        return _catalog["models"]
    return []


def ready(choice: dict | None, data: dict | None = None) -> tuple[bool, str]:
    """(can it answer, what is missing)"""
    data = load() if data is None else data
    if not choice:
        return False, NOT_CHOSEN
    provider = choice["provider"]
    if provider == "wangp":
        state = wangp_state()
        return state["ready"], "" if state["ready"] else state["detail"]
    if provider in APPS:
        state = app_state(provider)
        return state["ready"], state["detail"]
    if provider in ("openrouter", "opencode") and not key_for(provider, data):
        return False, f"Add your {'OpenRouter' if provider == 'openrouter' else 'OpenCode'} key: press AI on the studio's start page."
    return True, ""


def public() -> dict:
    data = load()
    base = lmstudio_base(data)
    local = lmstudio_models(base)
    wangp = wangp_state()
    keys = {name: key_for(name, data) for name in ("openrouter", "opencode")}
    ok, missing = ready(data.get("main"), data)
    return {
        "main": data.get("main"), "prompts": data.get("prompts"), "ready": ok, "missing": missing,
        "label": label(data.get("main")), "prompts_label": label(data.get("prompts")),
        "providers": {
            "wangp": wangp,
            **{name: app_state(name) for name in APPS},
            "lmstudio": {"ready": bool(local), "url": base, "count": len(local)},
            **{name: {"ready": bool(key), "ends": key[-4:] if key else ""} for name, key in keys.items()},
        },
    }


def label(choice: dict | None) -> str:
    if not choice:
        return ""
    if choice["provider"] == "wangp":
        return wangp_state()["name"] or "WanGP's model"
    if choice["provider"] == "paired":
        return pair_state()["name"]
    return choice["model"] or APPS.get(choice["provider"], "")


# ── pointing a tool at the choice ────────────────────────────────────────────────────────────────────────────────────────────
def gateway_base() -> str:
    from . import serve
    return os.environ.get("CRISALIDA_AI_URL") or f"http://127.0.0.1:{serve.PORT}/api/hub/ai/v1/"


def route(role: str) -> dict:
    """The fields a tool's server code needs: {model, userApiKey, userApiUrl}. Raises AIError with a plain sentence."""
    data = load()
    if role == "prompts" and not data.get("prompts"):
        role = "main"
    choice = data.get(role)
    ok, missing = ready(choice, data)
    if not ok:
        raise AIError(missing)
    provider = choice["provider"]
    if provider == "openrouter":
        return {"model": choice["model"], "userApiKey": key_for(provider, data), "userApiUrl": OPENROUTER_URL}
    if provider == "opencode":
        return {"model": choice["model"], "userApiKey": key_for(provider, data), "userApiUrl": OPENCODE_URL[choice.get("plan", "zen")]}
    model = choice["model"] or (provider if provider in APPS else "wangp-" + (str((_wgp_config().get("llm_engines") or {}).get("deepy") or "model")))
    return {"model": model, "userApiKey": TOKEN, "userApiUrl": f"{gateway_base()}{role}/chat/completions"}
