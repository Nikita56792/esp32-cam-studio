#pragma once

#include <Arduino.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// ============================================================================
// Dual High-Performance ESP-IDF HTTP Server Subsystem
// ----------------------------------------------------------------------------
// Port 80 (apiServer):
//   - Control / REST API / SD File Browser & Chunked Download / Rescue HTML UI
//   - Wildcard CORS preflight (OPTIONS /* -> 204 No Content) & CORS headers on
//     every response (including Private Network Access)
//   - Core 0, 10 KB stack, 32 URI handlers, LRU socket purge
//
// Port 81 (streamServer):
//   - GET /stream    : Async non-blocking MJPEG multipart stream via Frame
//                      Broker (allows simultaneous WebSocket audio & /jpg)
//   - GET /jpg       : Single latest JPEG snapshot with CORS
//   - WS  /ws/audio  : Binary 8-bit unsigned PCM -> HW-508 ring buffer,
//                      text "STOP" command, and RFC6455 ping/pong handling
//   - Core 0, 8 KB stack, 8 URI handlers, LRU socket purge
// ============================================================================

/// Initialize and start both HTTP servers (Port 80 API/UI and Port 81 Stream/WS).
/// Alias for webServerStart() so main.cpp can call either name.
bool webServerInit();

/// Start both HTTP servers (Port 80 API/UI and Port 81 Stream/WebSocket).
/// Safe to call once network is initialized (idempotent if already running).
bool webServerStart();

/// Stop both HTTP servers and signal any active async MJPEG stream tasks to exit.
void webServerStop();

/// Returns true if both Port 80 and Port 81 servers are currently running.
bool webServerIsRunning();

/// Individual server status accessors.
bool webServerIsApiRunning();
bool webServerIsStreamRunning();

/// Returns number of active asynchronous MJPEG stream worker tasks.
uint32_t webServerActiveStreamCount();
