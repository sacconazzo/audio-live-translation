# Container image for Cloud Run or any container host.
# Nothing to install: the server uses only Node built-ins, and demo mode (mock/) is not shipped.
FROM node:24-slim
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
# Cloud Run sets PORT itself. Binding beyond loopback requires APP_PASSWORD or EDGE_SECRET at runtime.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
USER node
CMD ["node", "server.js"]
