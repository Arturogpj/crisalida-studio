# Crisálida Studio

A WanGP plugin by [Crisálida Pictures](https://crisalida.pictures). Write the film, score it, refine and grade the shots,
using the WanGP on your own computer.

## Install

1. In WanGP, open the **Plugins** tab.
2. Paste `https://github.com/Arturogpj/crisalida-studio` and press install.
3. Switch it on and restart WanGP.
4. Open **https://studio.crisalida.pictures** on the same computer. If your browser asks to reach your local network, allow it.

Needs WanGP 20.40 or newer.

## Choose your AI

Press **AI** on the start page. One choice serves every tool: WanGP's own model, LM Studio, Claude Code, the opencode app,
or your OpenRouter or OpenCode key. Keys are kept on your computer only.

## The craft books

The script helper asks Crisálida's server for short passages from screenwriting books. Only the craft topic is sent
(subtext, structure and so on), or your question when no topic fits. Your script is never sent there.

## Let your AI help you in the studio

Claude Code, Gemini CLI, OpenCode, Antigravity or any AI that can run commands can work beside you in the tool you
have open. Every command runs in your open page, so you see each change and can undo it.

1. Open a tool (for example https://euterpe.crisalida.pictures) with WanGP running.
2. Give your AI the folder `skill/crisalida-studio` from this plugin. It teaches it the commands and the rules
   (look first, one change at a time, ask before any render).
3. The command is `node "<WanGP>/app/plugins/crisalida-studio/cli/crisalida.mjs"` (Node 18 or newer).
   Try `… status`, then `… score help`.
