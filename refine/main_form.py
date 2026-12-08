"""Morpho: the old plugin.py, minus its own tab. What stays is WanGP's main-form accordion (Tiles, Phase 1 draft,
Face reference, Refine a still) and the preset install; the hub plugin calls init / post_ui_setup below with itself as
``host``, so ``self`` of the old class became ``host``. Imported only inside WanGP (it needs gradio)."""
import json
import os
import shutil
import traceback

import gradio as gr

from .ltx_tiled import CONFIG_PATH, DATA_DIR, LOG, STILL_MARKER, _load_config

TILE_CHOICES = [
    ("Quality (slowest)", "quality"),
    ("Balanced", "balanced"),
    ("Fast", "fast"),
]


PHASE1_CHOICES = [
    ("One window (faster)", "fast"),
    ("Tiled (slower)", "tiled"),
]

PANEL_CSS = """<style>
#ltx_tiled_refine .ltr-hint p { font-size: 12px; line-height: 1.35; opacity: .7; margin: 2px 0 0; }
#ltx_tiled_refine .ltr-hint { min-height: 0; padding: 0; }
</style>"""


def _save_setting(key, value):
    config = _load_config()
    config[key] = value
    with open(CONFIG_PATH, "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=4)
    print(f"{LOG} {key} set to {value} (used from the next render that starts)")


def _save_tiles(mode):
    _save_setting("tiles", mode)


def _save_phase1(choice):
    _save_setting("phase1_single_window", choice != "tiled")


REFERENCE_DIR = os.path.join(DATA_DIR, "_reference")  # Morpho: ~/.crisalida/refine/_reference


def _saved_reference():
    path = _load_config().get("reference_image")
    return path if path and os.path.isfile(path) else None


def _save_reference(image_path):
    """Reference image box -> config.json. The picture is copied next to the plugin: Gradio's upload folder is temporary."""
    config = _load_config()
    current = config.get("reference_image")
    if not image_path:
        if current:
            config.pop("reference_image", None)
            with open(CONFIG_PATH, "w", encoding="utf-8") as handle:
                json.dump(config, handle, indent=4)
            print(f"{LOG} reference image removed (from the next render that starts)")
            gr.Info("Reference image removed.")
        return
    try:
        if current and os.path.isfile(current) and os.path.samefile(image_path, current):
            return
        os.makedirs(REFERENCE_DIR, exist_ok=True)
        target = os.path.join(REFERENCE_DIR, "reference" + (os.path.splitext(image_path)[1].lower() or ".png"))
        shutil.copyfile(image_path, target)
    except Exception as error:
        gr.Warning(f"Could not keep the reference image: {error}")
        return
    _save_setting("reference_image", target.replace("\\", "/"))
    gr.Info("Reference image set. It is used on every Refine Details render until you remove it.")


def init(host):
    """The old plugin's __init__ requests, made on the hub plugin (WanGP sets them on it later)."""
    host.request_component("guidance_phases")
    host.request_component("model_choice")
    host.request_component("video_guide")
    host.request_component("state")  # the tabs start renders through WanGP's own queue, which needs the live session
    host.request_global("get_lora_dir")
    host.request_global("get_base_model_type")


def _install_presets(host):
    """Copy the bundled presets into WanGP's LTX-2 LoRA folder once; never overwrite a user's copy."""
    source = os.path.join(os.path.dirname(os.path.abspath(__file__)), "presets")
    if not os.path.isdir(source):
        return
    try:
        get_lora_dir = getattr(host, "get_lora_dir", None)
        target = get_lora_dir("ltx2_25_22B_distilled") if callable(get_lora_dir) else os.path.join("loras", "ltx2")
    except Exception:
        target = os.path.join("loras", "ltx2")
    os.makedirs(target, exist_ok=True)
    for name in sorted(os.listdir(source)):
        destination = os.path.join(target, name)
        if not name.endswith(".json"):
            continue
        if not os.path.exists(destination):
            shutil.copyfile(os.path.join(source, name), destination)
            print(f"{LOG} added preset '{name[:-5]}' to {target}")
        else:
            _keep_source_audio(destination)


def _keep_source_audio(path):
    """Presets from 1.3.0 and older let LTX invent a new soundtrack; switch them to the source clip's own audio."""
    try:
        with open(path, "r", encoding="utf-8") as handle:
            settings = json.load(handle)
        if settings.get("postprocess_audio", None) != "":
            return
        settings["postprocess_audio"] = "control"
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(settings, handle, indent=4)
        print(f"{LOG} preset '{os.path.basename(path)[:-5]}' now keeps the source video's audio")
    except Exception:
        traceback.print_exc()


def _is_ltx(host, model_type):
    try:
        base = host.get_base_model_type(model_type) if callable(getattr(host, "get_base_model_type", None)) else model_type
    except Exception:
        base = model_type
    return "ltx2" in str(base or model_type or "")


def image_to_still_clip(image_path):
    """A still image -> 17-frame 24 fps clip (+ silent audio) that WanGP accepts as a Control Video. Path or None.
    Morpho: also used by the page's "Refine a still" (no gradio needed there, so it lives in stills.py too)."""
    from .stills import still_clip
    return still_clip(image_path)


def _image_to_still_clip(image_path):
    if not image_path:
        return gr.update()
    try:
        target = image_to_still_clip(image_path)
    except Exception as error:
        gr.Warning(f"Could not turn the image into a clip: {error}")
        return gr.update()
    gr.Info("Image loaded as the Control Video. Pick your Refine preset and press Generate; the refined image is saved as a PNG in your outputs folder.")
    return target


def post_ui_setup(host, components: dict) -> dict:
    try:
        _install_presets(host)
    except Exception:
        traceback.print_exc()
    try:
        model_choice = components.get("model_choice")
        video_guide = components.get("video_guide")

        def create_panel():
            config = _load_config()
            start_visible = _is_ltx(host, getattr(model_choice, "value", None)) if model_choice is not None else True
            with gr.Accordion("LTX Tiled Refine", open=False, visible=start_visible, elem_id="ltx_tiled_refine") as panel:
                gr.HTML(PANEL_CSS)
                with gr.Row(equal_height=False):  # one wide row: settings | face reference | still
                    with gr.Column(min_width=150):
                        dropdown = gr.Dropdown(choices=TILE_CHOICES, value=config["tiles"], label="Tiles", interactive=True)
                        gr.Markdown("More tiles = cleaner joins, slower. Used at 1080p and above.", elem_classes="ltr-hint")
                        phase1 = gr.Dropdown(choices=PHASE1_CHOICES, value="fast" if config.get("phase1_single_window", True) else "tiled",
                                             label="Phase 1 draft", interactive=True)
                        gr.Markdown("Only with 2 Phases. The final pass is always tiled.", elem_classes="ltr-hint")
                    with gr.Column(min_width=150):
                        reference = gr.Image(type="filepath", value=_saved_reference(), sources=["upload", "clipboard"], height=170,
                                             label="Face reference")
                        gr.Markdown("Grey frame with face crops over each face. Used on every Refine Details render until removed.",
                                    elem_classes="ltr-hint")
                    with gr.Column(min_width=150, visible=video_guide is not None):
                        image = gr.Image(type="filepath", label="Refine a still", sources=["upload", "clipboard"], height=170)
                        gr.Markdown("Drop a picture to refine it instead of a video, then Generate.", elem_classes="ltr-hint")
            reference.change(_save_reference, inputs=[reference], outputs=None, show_progress="hidden")
            dropdown.change(_save_tiles, inputs=[dropdown], outputs=None, show_progress="hidden")
            phase1.change(_save_phase1, inputs=[phase1], outputs=None, show_progress="hidden")
            if video_guide is not None:
                image.upload(_image_to_still_clip, inputs=[image], outputs=[video_guide], show_progress="hidden")
            if model_choice is not None:
                model_choice.change(lambda model_type: gr.update(visible=_is_ltx(host, model_type)), inputs=[model_choice],
                                    outputs=[panel], show_progress="hidden")
            return panel

        if "guidance_phases" in components:
            host.insert_after(target_component_id="guidance_phases", new_component_constructor=create_panel)
    except Exception:
        traceback.print_exc()
    return {}
