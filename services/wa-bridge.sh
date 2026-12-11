#!/usr/bin/env sh
# Mira's WhatsApp companion bridge (Baileys). Keeps running; restarts if it crashes.
# On Termux, set PATH explicitly so it also starts from a bare environment (boot scripts, SSH).
if [ -n "$PREFIX" ] && [ -d "$PREFIX/bin" ]; then
  export PATH="$PREFIX/bin:$PATH"
  [ -f "$PREFIX/lib/libtermux-exec-ld-preload.so" ] && export LD_PRELOAD="$PREFIX/lib/libtermux-exec-ld-preload.so"
fi
cd "$HOME/wa-bridge" || exit 1
while true; do node wa-bridge.js; sleep 10; done
