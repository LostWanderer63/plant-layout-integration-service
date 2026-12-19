# The service and its mock systems in one container, for a quick look.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev
COPY scripts ./scripts
COPY data ./data
COPY mocks ./mocks
COPY src ./src
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000 4100 4101 4102 4103 4104
USER node
CMD ["npm", "start"]
