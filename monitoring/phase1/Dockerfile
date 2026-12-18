FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PULSE_INTERNAL_PILOT=1
COPY package.json ./
COPY monitoring/server.js monitoring/p0-proxy.js monitoring/signoz.js monitoring/demo-data.js ./monitoring/
COPY monitoring/public ./monitoring/public
USER node
EXPOSE 4173
CMD ["node", "monitoring/server.js"]
