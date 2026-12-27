# syntax=docker/dockerfile:1

# Builder: compiles the single achilles-server binary. The cache mounts keep the cargo registry and
# the target directory between builds; the binary is copied out of the cache mount in the same step
# because cache mounts are not part of the image layer.
FROM rust:1.97-slim-bookworm AS builder
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
# Path dependencies point into it, and cargo does not load the workspace without them.
COPY vendor ./vendor
# sqlx::migrate! embeds migrations/ at compile time, so the image's binary cannot drift from its
# schema; the runtime image carries them inside the binary.
COPY migrations ./migrations
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p achilles-server \
    && cp target/release/achilles-server /usr/local/bin/achilles-server

# Runtime: the binary, CA certificates and curl (used by the compose healthcheck). No toolchain.
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 10001 achilles \
    && useradd --system --uid 10001 --gid achilles --no-create-home --shell /usr/sbin/nologin achilles
COPY --from=builder /usr/local/bin/achilles-server /usr/local/bin/achilles-server

USER 10001:10001
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/achilles-server"]
