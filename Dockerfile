
FROM node:20-slim

WORKDIR /app

# Installer Deno
COPY --from=denoland/deno:bin /deno /usr/local/bin/deno

# Installer les outils vidéo et Python
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       ffmpeg \
       python3 \
       python3-venv \
       ca-certificates \
    && python3 -m venv /opt/yt-dlp \
    && /opt/yt-dlp/bin/pip install --no-cache-dir --upgrade pip "yt-dlp[default,curl-cffi]" \
    && rm -rf /var/lib/apt/lists/*

# Rendre yt-dlp accessible à server.js
ENV PATH="/opt/yt-dlp/bin:${PATH}"
ENV YT_DLP_PATH="/opt/yt-dlp/bin/yt-dlp"

COPY package*.json ./

RUN npm install --omit=dev

COPY . .

ENV NODE_ENV=production

EXPOSE 3000

CMD ["npm", "start"]
