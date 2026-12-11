# Mira ✿ (mira-devopsagent)

**A DevOps agent for scrap PCs and budget phone servers.**

Mira turns hardware you already have into a self-healing server you can talk to: an old Android phone in a drawer, a ₹5,000 second-hand office PC, a laptop with a broken screen. She watches your services, restarts what dies, tells you on WhatsApp or Telegram when something's wrong, and fixes things when you ask.

She was built for a student startup that couldn't pay for cloud hosting, so it served its website from two old phones on a desk. Everything here has run on that setup 24/7: an Oppo A9 running Termux, with an old Moto G as the AI gateway.

## Why budget hardware?

- **It costs nothing, or close to it.** An old phone draws about 2–5 W, and a used mini PC 10–20 W. That's tens of rupees a month in electricity, not a cloud bill.
- **A phone has a built-in UPS.** Its battery keeps the server up through short power cuts.
- **She's light.** Mira is mostly standard-library Python in one file and sleeps most of the time. She runs comfortably on a 3 GB RAM phone next to a web server, a tunnel and n8n.
- **Cheap hardware fails, so she heals it.** Services get health checks every minute and are restarted after 3 failures. The AI connection is tested every 10 minutes. Floods and scans in your access log are flagged. Disk and RAM are watched.
- **No public IP needed.** Put a Cloudflare Tunnel (free) in front of your web server and the site is reachable from anywhere, even from a phone on home Wi-Fi.

### Hardware that works well

| Hardware | Good for | Notes |
|---|---|---|
| Old Android phone (Android 7+, 2 GB+ RAM) | Mira, a small website, the WhatsApp bridge | Install Termux from F-Droid. Keep it on a proper wall charger: a laptop's USB port (500 mA) can drain it under load. Swollen or old batteries cause random reboots, so replace them. |
| Second phone | Your AI gateway (e.g. 9Router), or a hot standby | Splitting jobs across two phones means one crash doesn't take everything down. |
| Used office mini PC (OptiPlex Micro, ThinkCentre Tiny, EliteDesk Mini) | Everything at once, plus room to grow | Around 10–20 W, silent, SSD. Set "power on after AC loss" in the BIOS so it boots by itself after a power cut. |
| Old laptop | Everything | Its battery works as a UPS. Run it with the lid closed and set lid-close to "do nothing". |
| Raspberry Pi / SBC | Mira + small services | Use an SSD over USB rather than an SD card for anything that writes often. |

**Tip:** a ₹1,500 mini DC UPS for your Wi-Fi router keeps the internet up during power cuts. Otherwise the server stays on, but no one can reach it.

## What she does

She grew into two things:

- **An ops agent for the owner.** She checks services every minute and restarts the ones that die. She reads the web server's access log (visitor analytics, scan and flood detection). She has a shell, writes and publishes web pages, drives n8n workflows, remembers decisions in a long-term memory, and searches and reads the web.
- **A WhatsApp personality for everyone else.** In a community she answers members with read-only facts. In a friends' group she's just one of the gang: funny, mostly Hinglish, follows the chat, and never mentions the server. She sees photos (and videos, with OpenRouter) and can send generated images or website screenshots.

Mira is mostly standard-library Python, in one file. The WhatsApp side is a small Node bridge built on [Baileys](https://github.com/WhiskeySockets/Baileys).

## How it fits together

```
WhatsApp ⇄ bridge/wa-bridge.js (Node, 127.0.0.1:8788)
                 │  POST /in  (shared token)
                 ▼
           mira/mira.py serve  (127.0.0.1:8789 inbound, 127.0.0.1:7777 chat)
                 │  OpenAI-compatible API
                 ▼
           any LLM gateway (9Router, OpenRouter, LiteLLM, Ollama, ...)
```

- `mira/mira.py`: the agent (`python mira.py serve`).
- `mira/mira_chat.py`: a tiny terminal chat window that talks to the running agent.
- `bridge/`: the WhatsApp companion-device bridge.
- `services/`: endless-loop launchers, so each process comes back if it crashes.
- `secrets.example/`: the format of every config file Mira reads. The real ones live in `~/.secrets/`, never in this repo.

## Install (Termux on an Android phone, or any Linux PC)

You need **Python 3.10+**, **Node 18+** and **git**.

```bash
# Termux only:
pkg install python nodejs git

git clone https://github.com/ashu90-prog/mira-devopsagent.git
cd mira-devopsagent

mkdir -p ~/ops ~/services ~/wa-bridge ~/.secrets
cp mira/*.py ~/ops/
cp bridge/* ~/wa-bridge/
cp services/*.sh ~/services/ && chmod +x ~/services/*.sh
cp -n secrets.example/* ~/.secrets/ && chmod 700 ~/.secrets && chmod 600 ~/.secrets/*

cd ~/wa-bridge && npm install
```

## Configure

Edit the files in `~/.secrets/`. Each one is a single line.

| File | Contents |
|---|---|
| `ai` | `BASE_URL API_KEY MODEL`: any OpenAI-compatible endpoint, e.g. `https://openrouter.ai/api/v1 sk-or-... some/model` |
| `whatsapp` | `OWNER_NUMBER BOT_NUMBER TOKEN`: numbers with country code and no `+`. TOKEN is any long random string, shared by the bridge and Mira. |
| `whatsapp_group` | the exact name of the WhatsApp community (or group) Mira lives in |
| `whatsapp_extra_groups` | optional, one per line: `Group name \| friends`, a plain group where she uses the friend persona |
| `telegram` | optional: `BOT_TOKEN CHAT_ID` for alerts and commands |
| `openrouter` | optional: an OpenRouter key for photo and video understanding |

Settings at the top of `mira/mira.py` you'll probably want to change:

- `SERVICES`: which local services to watch (name → launcher script and health URL). Remove the ones you don't run (`n8n`, `tunnel`, ...).
- `SITE`: your website's public address.
- `SHELL_CONFIRM`: **`True` by default**, so Mira asks you before she runs any shell command. Set it to `False` only on a box you're happy to give her.
- `IDENTITY`, `COMMUNITY_PERSONA` and `FRIENDS_PERSONA`: her personality and what she knows about your setup. Rewrite them for yours.

## Run

```bash
nohup ~/services/mira.sh >/dev/null 2>&1 &
nohup ~/services/wa-bridge.sh > ~/wa-bridge/bridge.log 2>&1 &
python ~/ops/mira_chat.py          # chat with her in the terminal
```

On Termux, run `termux-wake-lock` and turn off battery optimisation for Termux, or Android will put her to sleep. `termux-services` or a `~/.termux/boot` script can start everything at boot.

## Connect WhatsApp

Use a **spare number**, not your personal one. Mira is linked as a companion device, like WhatsApp Web.

1. Put that spare number second in `~/.secrets/whatsapp`, then start the bridge.
2. The bridge writes an 8-digit pairing code to `~/.wa-auth/pairing-code.txt` (`cat` it).
3. On the spare phone, open WhatsApp → **Linked devices** → **Link a device** → **Link with phone number instead**, and type the code.
4. Add the spare number to your community or group, and to any extra group you listed.
5. Say "Mira" in the group. She answers when someone tags her, replies to her, or says her name.

Your own number (the first one in `~/.secrets/whatsapp`) is the **owner**. You get the full agent with tools in your private chat with her and in the community. Everyone else gets chat only: no tools, and nothing secret.

## Safety notes

- Everything listens on `127.0.0.1` only. The bridge's HTTP endpoints need the shared token.
- Even with full control, `SHELL_BLOCK` hard-blocks dangerous commands (wiping home, reading `~/.secrets`, killing her own processes, ...). Mira can't write to her own code or to your key folders.
- Members never get tools. Their replies are told never to share keys, IPs, paths or phone numbers.
- Baileys is an **unofficial** WhatsApp client. WhatsApp can ban numbers that use it, so use a spare number and don't spam.
- Mira dodges "are you a bot?" jokes, but she is written never to claim to be human. Please keep it that way.

## License

MIT
