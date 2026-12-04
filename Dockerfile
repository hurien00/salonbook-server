# Production image for the SalonBook Express API.
# Works on Render, Railway, Fly.io, Koyeb, or any Docker host.
FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# The API reads PORT from the environment; hosts such as Render set it.
EXPOSE 5000

CMD ["npm", "start"]
