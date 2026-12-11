#!/usr/bin/env sh
# Mira, the ops agent. Runs forever; restarts itself if it ever crashes.
while true; do python $HOME/ops/mira.py serve >/dev/null 2>&1; sleep 10; done
