.PHONY: deps lint test contracts build client up integration-test stand-test verify reports down

.env:
	cp .env.example .env

deps:
	cd backend && npm ci --no-fund --no-audit

lint:
	cd backend && npm run -s typecheck && npm run -s lint
	cd backend && npx prettier --config .prettierrc --check ../experiments

test:
	cd backend && npm test

contracts:
	cd backend && npm run -s contracts

build:
	cd backend && npm run -s build

client:
	cd frontend && export NEXT_TELEMETRY_DISABLED=1 && npm ci --no-fund --no-audit && \
		npm run -s typecheck && npm run -s lint && npm test && npm run -s build

up: .env
	docker compose up -d --build --wait

# needs PostgreSQL and Kafka of the stand; works in its own database app_test and topics
integration-test:
	cd backend && npm run -s test:integration

stand-test:
	cd backend && npm run -s test:stand

verify: deps lint test contracts build client up integration-test stand-test

# all reports with content, or one: make reports LAB=web-1
reports:
	tools/reports/build.sh $(LAB)

down:
	docker compose down
