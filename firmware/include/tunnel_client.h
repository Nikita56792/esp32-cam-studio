#pragma once

#include <Arduino.h>

// Outbound TLS WebSocket Reverse-Tunnel Client (bypasses School Wi-Fi AP/Client Isolation!)
// Connects outbound over port 443 (WSS) to the Mac Bridge's Cloudflare Quick Tunnel
// discovered automatically via the public GitHub Gist rendezvous.

void tunnelClientInit();
void tunnelClientStartTask();
bool tunnelClientIsConnected();
String tunnelClientGetHost();
