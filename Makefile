.DEFAULT_GOAL := check

NODE_IMAGE := node:$(shell sed 's/^v//' .nvmrc)

# The image receives a Git-selected snapshot as its only source mount.
USER_ID := $(shell id -u)
GROUP_ID := $(shell id -g)
DOCKER_RUN := docker run --rm --cpus 4 --memory 4g --pids-limit 512 \
	--user $(USER_ID):$(GROUP_ID) --read-only --cap-drop ALL --security-opt no-new-privileges \
	--mount type=bind,src="$$snapshot",dst=/source,readonly \
	--tmpfs /work:exec,size=3g,uid=$(USER_ID),gid=$(GROUP_ID) \
	--tmpfs /tmp:exec,size=1g,mode=1777 --env HOME=/tmp
# `check` reads documentation at HEAD, so the copy is committed to a scratch repository.
NODE_RUN = $(DOCKER_RUN) --env NODE_OPTIONS=--no-experimental-sqlite --workdir /work $(NODE_IMAGE) sh -ec '\
	cp -a /source/. .; \
	git init -q -b main; git add -A; \
	git -c user.name=check -c user.email=check@example.invalid commit -q -m snapshot; \
	npm ci --ignore-scripts --no-audit --no-fund; \
	npm --prefix tests/contract ci --ignore-scripts --no-audit --no-fund; \
	$(1)'

LINT := npm run check && npm run lint:node && npm run lint:markdown && npm run lint:docs
TEST := npm run build && npm test && npm run contract
BUILD := npm run build && npm run package:check

define VERIFY
	@set -eu; snapshot=$$(mktemp -d); trap 'rm -rf -- "$$snapshot"' EXIT; \
	node scripts/check-source.ts "$$snapshot"; \
	$(call NODE_RUN,$(1))
endef

.PHONY: check lint test build
check:
	$(call VERIFY,$(LINT) && $(TEST) && npm run package:check)
lint:
	$(call VERIFY,$(LINT))
test:
	$(call VERIFY,$(TEST))
build:
	$(call VERIFY,$(BUILD))
