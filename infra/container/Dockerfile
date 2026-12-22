# The one image used by infra/aws: web service, scheduled jobs and migration. Build from the repository root:
#   docker buildx build --platform linux/arm64 -f infra/container/Dockerfile -t <repository>:<commit> .
# The base image is pinned by version. Pin it by digest as well when the first real image is built.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN node scripts/build-server.mjs && node scripts/build.mjs && npm prune --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /app
#checkov:skip=CKV_DOCKER_4:COPY cannot fetch a URL. This is Amazon's published certificate list, fetched over HTTPS
#checkov:skip=CKV_DOCKER_2:ECS ignores HEALTHCHECK; the load balancer checks /healthz instead
# Amazon's certificate authorities. The app verifies the database certificate, and Node does not trust these by default.
ADD --chmod=444 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds-global-bundle.pem
ENV NODE_ENV=production NODE_EXTRA_CA_CERTS=/etc/ssl/rds-global-bundle.pem
COPY --from=build /app/package.json /app/vercel.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/api ./api
COPY --from=build /app/server ./server
COPY --from=build /app/shared ./shared
COPY --from=build /app/db ./db
COPY --from=build /app/scripts ./scripts
# Added to every evidence package (server/evidence/package.js).
COPY --from=build /app/public/verify-evidence.sh ./public/verify-evidence.sh
COPY --from=build /app/dist ./dist
COPY --from=build /app/infra/container ./infra/container
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["node"]
CMD ["infra/container/server.mjs"]
