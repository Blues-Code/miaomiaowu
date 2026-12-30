FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /sr-signal .

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
COPY --from=build /sr-signal /usr/local/bin/sr-signal
VOLUME /data
ENTRYPOINT ["/usr/local/bin/sr-signal", "-listen", "127.0.0.1:18985"]
