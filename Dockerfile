FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git \
 && rm -rf /var/lib/apt/lists/*

# Claude Code CLI (native binary; falls back to npm if the installer fails)
RUN (curl -fsSL https://claude.ai/install.sh | bash) \
 || npm install -g @anthropic-ai/claude-code@latest
ENV PATH="/root/.local/bin:${PATH}"

WORKDIR /app
COPY package.json ./
COPY bot.js ./

ENV PORT=8080
EXPOSE 8080
CMD ["node", "bot.js"]
