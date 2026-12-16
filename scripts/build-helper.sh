#!/usr/bin/env bash
# Builds the native recording helper (macOS 14.4+).
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mkdir -p bin
swiftc -O -target "$(uname -m)-apple-macos14.4" \
  -o bin/meeting-recorder-helper native/meeting-recorder-helper.swift
