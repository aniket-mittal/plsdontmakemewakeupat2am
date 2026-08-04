# Playwright's own image already carries Chromium and every system library it
# needs. Installing Chromium onto a bare node image is the usual way this
# deployment fails — missing libnss3/libatk and a dozen others.
FROM mcr.microsoft.com/playwright:v1.62.1-noble

WORKDIR /app

# Install deps first so code changes do not re-run npm install.
COPY package*.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY booking-config.defaults.json rooms.json allowlist.txt ./
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# Booking state lives here. Mount a volume so registered people, the queue and
# their browser profiles survive a redeploy — otherwise everyone re-registers.
#
# A mounted volume replaces this directory and arrives owned by root, so the
# entrypoint fixes ownership at runtime; doing it at build time would be
# overwritten by the mount.
RUN mkdir -p /data && chown pwuser:pwuser /data
ENV ROOMBOT_DATA=/data

# Timezone matters: rooms open at 00:00 PACIFIC. A UTC container would fire
# seven hours early and find nothing.
ENV TZ=America/Los_Angeles

ENV HOST=0.0.0.0
ENV PORT=5173
EXPOSE 5173

# Starts as root only to chown the mounted volume, then drops to pwuser.
# See entrypoint.sh — this must not keep running as root.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "src/server.js"]
