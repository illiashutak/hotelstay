.PHONY: deps lint test contracts build up stand-test verify down

.env:
	cp .env.example .env

deps:
	cd backend && npm ci --no-fund --no-audit

lint:
	cd backend && npm run -s typecheck && npm run -s lint

test:
	cd backend && npm test

contracts:
	cd backend && npm run -s contracts

build:
	cd backend && npm run -s build

up: .env
	docker compose up -d --build --wait

stand-test:
	cd backend && npm run -s test:stand

verify: deps lint test contracts build up stand-test

down:
	docker compose down
