FROM node:20-alpine

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev && npm cache clean --force
COPY src ./src
RUN npm run check && test -s src/assets/friday-x2-banner.webp && test -s src/assets/wipe-track.png

ENV NODE_ENV=production
ENV BOT_BUILD=1.0.0
EXPOSE 3000
CMD ["npm", "start"]
