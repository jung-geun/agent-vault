#!/bin/bash
# Build coreai-embed, export EmbeddingGemma 2 for the Neural Engine and run it as a per-user LaunchAgent
# on http://127.0.0.1:11435. Agent Vault's auto detection finds it there.
#
#   integrations/coreai-embed/install.sh [--coreai-models DIR] [--overwrite-bundle]
#   integrations/coreai-embed/install.sh --uninstall
#
# Needs macOS 27+, Xcode 27 command line tools, uv, and Hugging Face access to the gated
# google/embeddinggemma-2 (hf auth login after accepting its license).
set -euo pipefail

REVISION=505a54a4f578ad91c98be20f0570266178692d77   # keep equal to Package.swift
LABEL=com.agent-vault.coreai-embed
MODEL_NAME=embeddinggemma-2-coreai-ane
PORT=11435
HERE="$(cd "$(dirname "$0")" && pwd)"
DATA="$HOME/Library/Application Support/agent-vault/coreai-embed"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
COREAI_MODELS="${COREAI_MODELS_DIR:-$HOME/code/coreai-models}"
OVERWRITE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --coreai-models) COREAI_MODELS="$2"; shift 2 ;;
    --overwrite-bundle) OVERWRITE="--overwrite"; shift ;;
    --uninstall)
      launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      rm -f "$PLIST"
      echo "Stopped and removed $LABEL. The bundle stays in $DATA; delete it yourself if you no longer need it."
      exit 0 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

[ "$(sw_vers -productVersion | cut -d. -f1)" -ge 27 ] || { echo "coreai-embed needs macOS 27 or later." >&2; exit 1; }
command -v uv >/dev/null || { echo "uv is required (brew install uv)." >&2; exit 1; }

if [ ! -d "$COREAI_MODELS/.git" ]; then
  git clone https://github.com/apple/coreai-models.git "$COREAI_MODELS"
fi
if [ "$(git -C "$COREAI_MODELS" rev-parse HEAD)" != "$REVISION" ]; then
  echo "$COREAI_MODELS is not at $REVISION. Check it out there (git -C '$COREAI_MODELS' fetch && git -C '$COREAI_MODELS' checkout $REVISION) and run again." >&2
  exit 1
fi

mkdir -p "$DATA/bin"
echo "Building coreai-embed..."
# Build outside the repository: Agent Vault's installer copies this tree and refuses the symlinks SwiftPM leaves in .build.
swift build -c release --package-path "$HERE" --scratch-path "$DATA/build"
install -m 0755 "$DATA/build/release/coreai-embed" "$DATA/bin/coreai-embed"

BUNDLE="$DATA/embeddinggemma-2-ios-text"
if [ ! -f "$BUNDLE/metadata.json" ] || [ -n "$OVERWRITE" ]; then
  echo "Exporting EmbeddingGemma 2 for the Neural Engine (downloads the checkpoint once)..."
  (cd "$COREAI_MODELS" && uv run python "$HERE/export_ane.py" --output-dir "$DATA" $OVERWRITE)
fi

mkdir -p "$(dirname "$PLIST")"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$DATA/bin/coreai-embed</string>
    <string>--bundle</string><string>$BUNDLE</string>
    <string>--model-name</string><string>$MODEL_NAME</string>
    <string>--port</string><string>$PORT</string>
    <string>--warm</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$DATA/coreai-embed.log</string>
  <key>StandardErrorPath</key><string>$DATA/coreai-embed.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# bootout returns before the old job is gone; bootstrap fails with error 5 until it is.
for _ in $(seq 1 50); do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.2; done
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Started $LABEL. The first start compiles the Neural Engine programs (a few minutes, cached afterwards)."
echo "Ready when: curl -s http://127.0.0.1:$PORT/v1/models   Log: $DATA/coreai-embed.log"
