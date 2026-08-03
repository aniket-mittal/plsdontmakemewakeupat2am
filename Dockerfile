# Playwright's own image already carries Chromium and every system library it
# needs. Installing Chromium onto a bare node image is the usual way this
# deployment fails — missing libnss3/libatk and a dozen others.
FROM mcr.microsoft.com/playwright:v1.62.1-noble

WORKDIR /app

# Install deps first so code changes do not re-run npm install.
COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src

# Booking state lives here. Mount a volume so registered people, the queue and
# their browser profiles survive a redeploy — otherwise everyone re-registers.
RUN mkdir -p /data/profiles /data/screenshots
ENV ROOMBOT_DATA=/data

# Timezone matters: rooms open at 00:00 PACIFIC. A UTC container would fire
# seven hours early and find nothing.
ENV TZ=America/Los_Angeles

ENV HOST=0.0.0.0
ENV PORT=5173
EXPOSE 5173

# Not root — this browses the web with other people's credentials.
USER pwuser

CMD ["node", "src/server.js"]
