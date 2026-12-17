FROM node:24-alpine
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY server.mjs ./
USER node
ENV LOOTBAG_DATA=/data HOST=0.0.0.0
ENTRYPOINT ["node","server.mjs"]
