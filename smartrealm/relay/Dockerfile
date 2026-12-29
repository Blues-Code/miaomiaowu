FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum* ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -ldflags="-s -w" -o /cloudrealm-relay .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY --from=build /cloudrealm-relay /usr/local/bin/cloudrealm-relay
EXPOSE 8090
ENV RELAY_LISTEN=:8090
ENV RELAY_STATE=/data/host-bindings.json
VOLUME /data
ENTRYPOINT ["/usr/local/bin/cloudrealm-relay"]
