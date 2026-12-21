# One image for every backend role; the ROLE variable picks the process.
FROM node:24.22.1-alpine3.23 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24.22.1-alpine3.23
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# flags of controlled failures; a shared volume is mounted here
RUN mkdir /faults && chown node:node /faults
USER node
EXPOSE 8000
CMD ["node", "dist/main.js"]
