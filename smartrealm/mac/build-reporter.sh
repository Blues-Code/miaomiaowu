#!/bin/sh
set -eu
cd "$(dirname "$0")"
swiftc -module-cache-path /private/tmp/sr-swift-cache selector.swift routeGuard.swift tests/main.swift -o test-picker
./test-picker
swiftc -module-cache-path /private/tmp/sr-swift-cache -emit-executable selector.swift routeGuard.swift reporter.swift -o reporter-scored
