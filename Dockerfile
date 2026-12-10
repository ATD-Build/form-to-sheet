# Google's own mirror of the official Node image.
FROM mirror.gcr.io/library/node:22-slim
WORKDIR /app
COPY package.json index.js server.js ./
ENV NODE_ENV=production
USER node
CMD ["node", "index.js"]
