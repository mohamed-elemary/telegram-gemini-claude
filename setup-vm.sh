#!/usr/bin/env bash
# One-shot setup for a fresh Ubuntu 22.04/24.04 server (Oracle Always Free, Hetzner, etc).
# Run from inside the cloned repo folder:  sudo bash setup-vm.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Run it with sudo: sudo bash setup-vm.sh"
  exit 1
fi

APP_DIR=/opt/tgbot
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> 1/6 system packages"
apt-get update -y
apt-get install -y curl ca-certificates git

echo "==> 2/6 Node.js 22"
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -c2-3)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v

echo "==> 3/6 Claude Code CLI"
if ! command -v claude >/dev/null 2>&1; then
  curl -fsSL https://claude.ai/install.sh | bash || npm install -g @anthropic-ai/claude-code@latest
fi
if [ -x /root/.local/bin/claude ]; then
  install -m 755 /root/.local/bin/claude /usr/local/bin/claude
fi
command -v claude && claude --version || echo "WARN: claude not on PATH yet, check /root/.local/bin"

echo "==> 4/6 bot files in $APP_DIR"
id -u tgbot >/dev/null 2>&1 || useradd --system --create-home --home-dir "$APP_DIR" --shell /usr/sbin/nologin tgbot
mkdir -p "$APP_DIR"
cp "$SRC_DIR"/bot.js "$SRC_DIR"/package.json "$APP_DIR"/
if [ ! -f "$APP_DIR/.env" ]; then
  cp "$SRC_DIR"/.env.example "$APP_DIR"/.env
  echo "    wrote $APP_DIR/.env - fill it in with:  sudo nano $APP_DIR/.env"
fi
chown -R tgbot:tgbot "$APP_DIR"
chmod 600 "$APP_DIR/.env"

echo "==> 5/6 systemd service"
cp "$SRC_DIR"/telegram-bot.service /etc/systemd/system/telegram-bot.service
systemctl daemon-reload
systemctl enable telegram-bot

echo "==> 6/6 done"
cat <<'NEXT'

Next:
  1. sudo nano /opt/tgbot/.env        (paste the 3 values)
  2. sudo systemctl start telegram-bot
  3. sudo journalctl -u telegram-bot -f
     you should see: bot: @your_bot_name
  4. send /status in Telegram
NEXT
