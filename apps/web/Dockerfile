FROM oven/bun:1.4.4
WORKDIR /app
COPY package.json bun.lock tsconfig.base.json ./
COPY packages/health-code/package.json packages/health-code/
COPY apps/cli/package.json apps/cli/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile
COPY packages/health-code packages/health-code
COPY apps/web apps/web
RUN bun run --cwd packages/health-code build && bun run --cwd apps/web build
RUN mkdir -p /data && chown bun:bun /data
USER bun
ENV NODE_ENV=production
EXPOSE 3000
# run the server as PID 1 so it receives the platform's SIGTERM
WORKDIR /app/apps/web
CMD ["bun","src/server/server.ts"]
