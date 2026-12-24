# mega_wifi_radar web client: the static client embedded in a small Go server that also passes /v1/ on to the
# relay (web/main.go). Static binary on distroless, like the relay's image. Build context: web/.
#   docker build -t mwradar-web web && docker run -p 8081:8080 -e RELAY_URL=http://relay-host.example.lan:8080 mwradar-web
# Cross-compiles on the build host's platform, so multi-arch builds don't emulate the Go toolchain.
FROM --platform=$BUILDPLATFORM docker.io/library/golang:1.26-bookworm AS build
ARG TARGETOS
ARG TARGETARCH
ARG VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY static ./static
RUN go vet ./... && go test ./... \
 && CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-$(go env GOARCH)} go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" -o /mwradar-web .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /mwradar-web /mwradar-web
EXPOSE 8080
USER nonroot
ENTRYPOINT ["/mwradar-web"]
