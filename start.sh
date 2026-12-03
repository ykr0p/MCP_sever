#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$SCRIPT_DIR"

node_major() {
  node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo "0"
}

NEED_NODE=0
if ! command -v node >/dev/null 2>&1; then
  NEED_NODE=1
else
  MAJOR=$(node_major)
  if [ "$MAJOR" -lt 22 ]; then
    echo "[Setup] Found Node.js v$MAJOR, but v22+ is required for the built-in HTTPS tunnel."
    NEED_NODE=1
  fi
fi

if [ "$NEED_NODE" -eq 1 ]; then
  OS=$(uname -s)
  echo "[Setup] Node.js 22+ is missing. Attempting automatic installation for $OS..."

  if [ "$OS" = "Darwin" ]; then
    if command -v brew >/dev/null 2>&1; then
      brew install node@22 || brew install node
      if [ -d "/opt/homebrew/opt/node@22/bin" ]; then
        PATH="/opt/homebrew/opt/node@22/bin:$PATH"
      elif [ -d "/usr/local/opt/node@22/bin" ]; then
        PATH="/usr/local/opt/node@22/bin:$PATH"
      fi
      export PATH
    else
      echo "[Error] Homebrew not found. Install Node.js 22+ from https://nodejs.org/ or install Homebrew first."
      exit 1
    fi
  elif [ "$OS" = "Linux" ]; then
    if command -v curl >/dev/null 2>&1; then
      if command -v apt-get >/dev/null 2>&1 && [ "$(id -u)" -eq 0 ]; then
        curl -fsSL https://deb.nodesource.com/setup_22.x | sh -
        apt-get install -y nodejs
      elif command -v apt-get >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
        curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E sh -
        sudo apt-get install -y nodejs
      elif command -v dnf >/dev/null 2>&1 && command -v sudo >/dev/null 2>&1; then
        sudo dnf module enable -y nodejs:22 || true
        sudo dnf install -y nodejs npm
      elif command -v apk >/dev/null 2>&1; then
        apk add --no-cache nodejs npm
      else
        echo "[Error] Unsupported package manager. Please install Node.js 22+ from https://nodejs.org/."
        exit 1
      fi
    else
      echo "[Error] curl not found. Please install Node.js 22+ from https://nodejs.org/."
      exit 1
    fi
  else
    echo "[Error] Unsupported OS ($OS). Please install Node.js 22+ from https://nodejs.org/."
    exit 1
  fi
fi

if [ ! -d "node_modules/@modelcontextprotocol/sdk" ]; then
  echo "[Setup] Installing dependencies..."
  npm install --no-audit --no-fund
fi

exec node start.js "$@"
