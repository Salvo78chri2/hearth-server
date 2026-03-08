# Stage 1: Build
FROM node:22-alpine AS builder
WORKDIR /app

# Install build dependencies for argon2 native bindings on Alpine
# argon2 npm package has C bindings requiring python3, make, and g++
# See: PITFALLS.md - argon2 on Alpine Linux
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# Stage 2: Production
FROM node:22-alpine AS production
WORKDIR /app
ENV NODE_ENV=production

# argon2 also needs to be built in production stage since node_modules
# are installed fresh with --omit=dev
RUN apk add --no-cache python3 make g++

COPY package*.json ./
RUN npm ci --omit=dev

# Remove build tools after npm ci to reduce image size
RUN apk del python3 make g++

# Copy compiled JavaScript and migration files
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/drizzle ./drizzle

COPY start.sh ./
RUN chmod +x start.sh

RUN mkdir -p /data/uploads/avatars /data/uploads/voice /data/uploads/images

EXPOSE 3000
CMD ["./start.sh"]
