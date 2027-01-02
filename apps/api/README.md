roisalen
========

roisalen is a simple app for managing large meetings. This package holds the node backend for roisalen.

## Run and test (from the repo root)

1. `npm ci`
2. `npm test` (Jest; starts a throwaway `mongod`, or uses `MONGO_TEST_URI` if set)

## Run the backend with Docker

`docker compose up` (from the repo root) brings up MongoDB 8.0 in one container and the API in another.

## Run the backend on your own machine

You need MongoDB running locally (or `docker compose up mongo`).

1. Copy `.env.example` to `.env` in this folder and adjust it (`MONGO_URI`, `PORT`, `ALLOWED_ORIGINS`, `ROISALEN_ADMIN_SECRET`).
2. `npm run dev -w @roisalen/api` (from the repo root)

## Speaker queues

Live queues are kept in memory and saved to the collection `speakerQueues` after every change (one document per organisation, removed when the queue is empty). The API loads them when it starts, and saves what is left when it gets `SIGTERM` or `SIGINT`. Reading a queue never touches the database.

- Run exactly one instance. Two would each have their own queues and overwrite each other's.
- If the database is away, a running meeting goes on and the changes are saved when it is back. If the API starts without the database, `/speakerList` answers 503 until the saved queues can be loaded.
- The meeting's subject and message are only in memory, and are cleared by a restart.
