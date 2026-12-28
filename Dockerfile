FROM golang:1.25-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd/relay ./cmd/relay
COPY public ./public
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/relay ./cmd/relay

FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/relay /usr/local/bin/relay
USER 10001:10001
ENV HOST=0.0.0.0 PORT=4174
EXPOSE 4174
ENTRYPOINT ["/usr/local/bin/relay"]
