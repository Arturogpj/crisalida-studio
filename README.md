# Helicon

![Helicon: Calliope, Euterpe, Morpho and Iris](card.webp)

Four free tools for making a film on your own computer, by [Crisálida Pictures](https://crisalida.pictures).
They run on the WanGP you already have.

**[Website](https://crisalida.pictures/tools/)** · **[Magazine](https://crisalida.pictures/magazine/)** ·
**[YouTube](https://www.youtube.com/@holyfstudios)** · **[X](https://x.com/arturogpola)**

| Tool | What it does | Watch it work |
|---|---|---|
| **Calliope** | Write the film, then turn its lines into shots. | [Film, 1:59](https://crisalida.pictures/tools/calliope/) |
| **Euterpe** | Write the music to the picture, then record it. | [Film, 2:16](https://crisalida.pictures/tools/euterpe/) |
| **Morpho** | Add real detail to a finished shot, calm or moving. | [Film, 1:50](https://crisalida.pictures/tools/morpho/) |
| **Iris** | Give a shot the look of a film, then change it. | [Film, 1:33](https://crisalida.pictures/tools/iris/) |

Each film is the real app on a real scene, with the waiting cut out.

## What is sent where

| What | Where it goes |
|---|---|
| Your scripts, songs, shots and projects | Stay on your computer. They are saved as files you choose. |
| The tool pages | Load from crisalida.pictures, then talk to WanGP on your own computer. That is why your browser asks to reach your local network. |
| The AI helper | Only to the AI you pick (see "Choose your AI"). Your keys stay on your computer. |
| The craft books | A short craft topic goes to Crisálida's server (see "The craft books" below). Never your script. |
| Model downloads | A tool's own model downloads from its makers the first time you use it (see "Downloads"). |

Helicon works with [WanGP](https://github.com/deepbeepmeep/Wan2GP), made by DeepBeepMeep. Helicon is made by
Crisálida Pictures and is not affiliated with, or endorsed by, WanGP.

## Install

Needs WanGP 20.40 or newer (21.20 or newer for ACE Music in Euterpe, 24.10 or newer for TaoMate in Morpho).

1. In WanGP, open **Apps & PlugIn Manager**.
2. Under **Install from URL**, paste this into **GitHub URL**:
   ```
   https://github.com/Arturogpj/crisalida-studio
   ```
   and press **Download and Install from URL**.
3. When it says it is installed, switch **Helicon** on in the list, then restart WanGP.
4. Open **https://studio.crisalida.pictures** in a browser on the same computer, and pick a tool. If your browser asks to
   reach your local network, allow it: that is how the page talks to your WanGP.

That's all: there is nothing to pair and no address to paste. If a tool says it can't reach WanGP, check that WanGP is
running and that you restarted it after installing.

## Choose your AI

Press **AI** on the start page. One choice serves every tool: WanGP's own model, LM Studio, Claude Code, your OpenRouter or
OpenCode key, or **Your AI**: the Claude app, OpenCode or any AI app with the connector (below), paired with the 4-digit code
the menu shows (write "pair with Helicon" and the code in a chat there, and leave it open). Keys are kept on your computer only.

That AI is **Marty**, the helper in every tool. In Euterpe, Morpho and Iris, press his face in the corner and tell him what
you want: he makes the changes in front of you, a gold pointer shows where, and Undo takes any of it back. Anything that
uses your graphics card waits for you to press **Yes, go**. If you also use Claude Code, OpenCode or another AI with the
`crisalida` command, its commands show in Marty's panel with its name. In Calliope's studio, Marty's chat can build too: ask for a
new prompt with its cards and he makes it on the canvas; a render, a delete or a preset change waits for your **Yes, go**.

## Connect your own AI

Your own AI can also work in the studio for you, live in your open tab: you watch every change, and Undo takes it back.
Anything that uses your graphics card waits for your yes, every time.

- **The Claude app:** at the bottom of the start page press **Connect your AI** and download the connector. In the Claude app open
  **Settings**, then **Extensions** (in the newer layout: **Desktop app**, then **Manage** next to Extensions), then **Advanced
  settings** and **Install Extension…**, and pick the file. Then ask Claude, in any chat, what is open in the studio.
- **Claude Code or OpenCode:** run this once from this plugin's folder, then start your AI again:
  `node cli/crisalida.mjs connect claude-code` (or `connect opencode`). On Windows `cli\crisalida.cmd connect claude-code` works too.
- **Any other app that takes an MCP server** (Cursor, VS Code, Gemini CLI and others): `node cli/crisalida.mjs connect` shows the
  command to give it.

WanGP must be running while your AI works.

## Downloads

Nothing extra to install. A tool that needs its own AI model downloads it the first time you use it, and only then: splitting a
song (2.1 GB), distances in Iris (1.3 GB), clicking and following a person (1.4 GB), Ripple (0.7 GB). If it is stopped, the
next try continues where it left off. In Calliope, the starting presets use the model you last used in WanGP; if a preset
needs a model that is not on your PC yet, Calliope says so and asks before anything downloads (possibly several GB): use a
model already on this PC, download it and render, or cancel.

Morpho's **Speed**, in step 04 Quality: **Fast** (the default) makes a half-size draft first and finishes it at full size;
**Full** does every step at full size, the way Morpho worked before. On an RTX 4080 Super, 128 frames of a wide shot took 4 and a half to 5 and a half minutes
the fast way (2176 x 896) and 13 min 4 s the full way (2240 x 960).

Morpho makes a clip bigger in two ways, and you choose in step 02 What to do. **LTX** is for shots where little moves: it works
square by square, and each thing you mark gets its own words and photo. **TaoMate** (TaoMate-RefVSR, new in WanGP 24.10) is for
shots that move a lot: add up to 6 photos of what is in the shot, write one or two words under each, and it copies their detail
onto the whole video, with no squares and no boxes. **Extra detail on faces**, in step 04, finds each face, follows it, draws it
again much bigger and puts it back. Under More settings you can choose your own MiniMax H3 fine-tune (made from H3 Ref2VA) and a
LoRA. LTX has the same under **Your own model and LoRA**: a model made from LTX 2.5 Distilled, and one LoRA. Both lists show what WanGP shows:
models you added there from a link, and every LoRA in its folder for that model, also inside folders. Does a model of yours not work, for example because its .json file has a mistake? Morpho says why, under the list. The first time, Morpho says how much it has to download and waits for your press: about 2 GB for TaoMate, and about 39 GB
more if you have no H3 Ref2VA model and text reader yet. With an older WanGP the TaoMate choice is grey and everything else works
as before. TaoMate and MiniMax H3 have their own licences: TaoMate is marked for research and demonstration, and the H3 licence
is not for every country. Read them before you use the result in paid work.

**Real skin**, also in step 04 Quality, puts the pores and fine lines of a real, scanned person on the faces in your video, as the
last step after the upscale. It starts soft, and you can change it on one picture: whose skin, the sharpness of the skin in your video, the pores and their size, fine lines, freckles
and shine, each with its own slider, and a seed that puts them all in other places. No AI draws anything, so the face stays the same. It needs no download, no extra Python package and no special card. There are ten
skins, of people from 21 to 64 years old. It needs a face it can see: one turned fully to the side is not found, and dark skin, full beards and glasses are not tried yet. **Show face net** draws the lines Morpho follows the face with, also while the video plays. The scans are from HSRD-100 by Digital Reality Lab (CC BY 4.0), and the face
is followed with Google's MediaPipe models (Apache 2.0).

Morpho's finish steps, in step 04 Quality, are NVIDIA's tools run by Morpho's own code: **Bigger with DLSS** (NVIDIA DLSS,
any RTX card) and **Fast HDR** (NVIDIA TrueHDR, HDR10 out). They need NVIDIA's files once: press **Agree and download**
there and Morpho fetches them straight from NVIDIA (the DLSS file, about 60 MB, checked by its hash, and TrueHDR, about
870 MB, which needs Python 3.12 from python.org) into its own folder on your computer, never into this plugin. They stay
under NVIDIA's licences, and nothing downloads without your press. **Neural DLSS** needs no download: it runs through
NVIDIA's graphics driver, so its tick wakes up on a PC whose driver offers it. Which HDR to pick: Fast HDR is a quick,
gentle lift (the brightest lights rise a little, every pixel of the refine stays); Convert to HDR by LTX takes longer
and redraws the picture, but its lights go far past normal white, so pick it when lamps, headlights or sun matter.

## The music models

In Euterpe, YuE2 writes the melody, and [ACE Music](https://acemusic.ai) or YuE2 records the final song. ACE Music needs
WanGP 21.20 or newer. Each model has its own licence from its makers: ACE Music allows paid work with limits, and YuE2 is for
non-commercial use only (CC BY-NC 4.0). Please read them before you sell a song.

**Exact instrument timing** (under More in Euterpe, off by default) records each section on its own with the words you wrote
for it, so its instruments come in exactly where the section starts; YuE2 then plays all of them as one song, so the sound
is YuE2's. It takes about 4 times longer, it is for instrumentals, and it needs a WanGP where ACE Music saves its audio codes
and YuE2 can play them. Without that, Record works the normal way and says so.

## The craft books

In the chat, Marty checks your pages against the main lessons of four screenwriting books, built into the plugin, and
labels each note with its book. For edits and drafts he asks Crisálida's server for short passages from those books. Only
the craft topic is sent (subtext, structure and so on), or your question when no topic fits. Your script is never sent there.
