# v0.10.1 — Erreichbarkeit über IPv6 im Heimnetz

Kleines Korrektur-Release zu v0.10.0.

**Update:** Installer-Befehl erneut ausführen; gespeicherte Einstellungen (Netzfreigabe, Passwort), Drucker und Kopplung bleiben erhalten.

```bash
# macOS und Linux (Raspberry Pi: mit sudo)
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
```

## Behoben

- **`http://<name>.local:7432` war aus dem Browser nicht erreichbar** („Die Website ist nicht erreichbar“, `ERR_ADDRESS_UNREACHABLE`), obwohl die Bridge mit `FLOWNT_BRIDGE_HOST=0.0.0.0` freigegeben war. Ursache: Namen wie `flownt-bridge.local` oder `flownt-bridge.fritz.box` lösen im Heimnetz auch auf die IPv6-Adresse des Pi auf, die Bridge lauschte aber nur auf IPv4; Chrome weicht in dem Fall nicht auf IPv4 aus. `0.0.0.0` bindet jetzt zusätzlich IPv6. Der Aufruf über die IP-Adresse (`http://192.168.…:7432`) funktionierte schon vorher.

Dateien dieses Releases: `flownt-bridge-macos-arm64`, `flownt-bridge-macos-x64`, `flownt-bridge-win-x64.exe`, `flownt-bridge-linux-arm64`, `flownt-bridge-linux-x64`, `SHA256SUMS`.
