FROM node:22-bookworm-slim
# ffmpeg cuts and burns captions, yt-dlp fetches links, fonts-inter is the caption font
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip ca-certificates fonts-inter \
 && pip install --no-cache-dir --break-system-packages yt-dlp 'opencv-python-headless<5' numpy \
 && rm -rf /var/lib/apt/lists/*
# Optional offline speech-to-text: docker build --build-arg LOCAL_WHISPER=1 .
ARG LOCAL_WHISPER=0
RUN if [ "$LOCAL_WHISPER" = "1" ]; then pip install --no-cache-dir --break-system-packages faster-whisper; fi
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV PORT=3000 KLICK_TMP=/tmp/klick-work
EXPOSE 3000
CMD ["node", "server.js"]
