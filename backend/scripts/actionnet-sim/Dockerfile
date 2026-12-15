# Action.NET OPC UA simulator (test only). Built by docker-compose.sim.yml.
FROM node:20-alpine
WORKDIR /sim
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY sim.mjs ./
RUN mkdir -p /sim/pki && chown -R node:node /sim
USER node
ENV SIM_PKI_DIR=/sim/pki SIM_HTTP_HOST=0.0.0.0
EXPOSE 4840 4841
CMD ["node", "sim.mjs"]
