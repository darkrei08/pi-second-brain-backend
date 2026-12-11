# pi-second-brain-backend

The standalone HTTP gateway and PostgreSQL/pgvector storage layer for Pi Second Brain. It owns ingestion, retrieval, citations, migrations, and grounded answers.

## Architecture

![Diagram of the second-brain gateway: HTTP callers reach the gateway, which authenticates the bearer token before routing, then serves retrieval, citation, ingestion and answer routes backed by a PostgreSQL/pgvector store, with an optional embedding provider and a chat provider.](docs/archify/second-brain-backend.svg)

The gateway is one Node process that authenticates every data route before routing and keeps every read owner-scoped. Retrieval is lexical by default and hybrid when an embedder plus a registered embedding model are configured; answers are built only from the retrieved evidence, and each citation is re-checked against the stored text hashes before it is returned.

## Quick start

Requirements: Node.js 22+ and PostgreSQL with the `vector` extension (the CI service uses `pgvector/pgvector:pg17`).

```sh
npm ci
DATABASE_URL=postgres://127.0.0.1:5432/second_brain npm run migrate
npm test
TEST_DATABASE_URL=postgres://127.0.0.1:5432/second_brain npm run test:integration
```

Start the gateway after configuring its required environment variables:

```sh
npm start
```

The liveness endpoint is `GET /healthz`. Data routes require the configured gateway credentials and a migrated database. The migration command applies the SQL files in `docker/postgres/init/` exactly once.

## Layout

- `src/`: gateway, storage, ingestion, retrieval, and provider adapters
- `test/`: unit and integration tests
- `scripts/migrate.mjs`: PostgreSQL migration entrypoint
- `docker/postgres/init/`: ordered schema and extension migrations
- `odd/`: backend design and delivery records

The repository is intentionally independent of the documentation repository and does not read `.scratch/` or files outside this checkout.
