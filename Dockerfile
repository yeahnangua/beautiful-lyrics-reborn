FROM node:24-bookworm-slim AS build
WORKDIR /app/Server
COPY Server/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts
COPY Universal/Modules/ ../Universal/Modules/
COPY Server/src/ src/
RUN npm run build
COPY Extension/Tasks/ReleaseFiles.mjs ../Extension/Tasks/
COPY Server/Tasks/VerifyAssets.mjs Tasks/
COPY Extension/Builds/Release/ ../Extension/Builds/Release/
RUN node Tasks/VerifyAssets.mjs

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/yeahnangua/beautiful-lyrics-reborn"
WORKDIR /app/Server
ENV NODE_ENV=production DATA_DIR=/data PORT=8787
RUN mkdir /data && chown node:node /data
COPY LICENSE NOTICE.md /app/
COPY LICENSES/ /app/LICENSES/
COPY Extension/Folia/vendor/LICENSE /app/LICENSES/Folia-AGPL.txt
COPY Extension/Folia/vendor/src/components/visualizer/nebbia/nebbiaRaindrop.LICENSE.txt /app/LICENSES/
COPY --from=build /app/Server/node_modules/pako/LICENSE /app/LICENSES/pako.txt
COPY --from=build /app/Server/node_modules/@xmldom/xmldom/LICENSE /app/LICENSES/xmldom.txt
COPY --from=build /app/Server/node_modules/opencc-js/LICENSE /app/LICENSES/opencc-js.txt
COPY --from=build /app/Server/node_modules/opencc-js/THIRD_PARTY_LICENSES.md /app/LICENSES/opencc-third-party.md
COPY Server/migrations/ migrations/
COPY --from=build /app/Server/dist/ dist/
COPY --from=build /app/Extension/Builds/Release/ ../Extension/Builds/Release/
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "dist/server.mjs"]
