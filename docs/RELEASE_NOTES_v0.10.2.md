# v0.10.2 — Seriennummer bleibt beim Koppeln erhalten

Kleines Korrektur-Release zu v0.10.1.

**Update:** Installer-Befehl erneut ausführen; Einstellungen, Drucker und Kopplung bleiben erhalten.

```bash
# macOS und Linux (Raspberry Pi: mit sudo)
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
```

## Behoben

- **Drucker nach dem Koppeln „Offline“ mit „Seriennummer fehlt in der Konfiguration“.** Wer einen Bambu-Drucker schon vor dem Koppeln in der Bridge eingetragen hatte (mit Token, Adresse, Seriennummer und Access Code) und ihn danach in Flownt der Bridge zuordnet, bekam beim ersten Abgleich die lokale Seriennummer gelöscht, wenn Flownt für den Drucker keine kennt. Die Bridge behält jetzt die vorhandene Seriennummer; sobald in Flownt eine eingetragen ist, gilt diese.
  Betroffene Installationen reparieren sich nach dem Update beim nächsten Abgleich nicht von selbst, weil die Nummer lokal bereits gelöscht ist: einmal in Flownt unter **Drucker & Geräte → Drucker bearbeiten → Bridge → Seriennummer** eintragen (steht am Druckerdisplay unter Einstellungen → Gerät), oder in der Bridge unter **Bearbeiten** nachtragen.

## Hinweis zur Kamera

- Für X1-, P2-, H2- und X2-Drucker wandelt die Bridge den Videostrom mit FFmpeg um. Auf dem Raspberry Pi vorher `sudo apt update && sudo apt install -y ffmpeg` ausführen (ohne `apt update` scheitert die Installation oft mit 404-Fehlern für veraltete Paketversionen). Am Drucker muss „LAN Mode Liveview“ eingeschaltet sein; die Bridge übernimmt eine Änderung dieser Einstellung spätestens mit der nächsten vollständigen Statusabfrage (bis zu 10 Minuten) oder nach Aus- und Einschalten des Schalters.

Dateien dieses Releases: `flownt-bridge-macos-arm64`, `flownt-bridge-macos-x64`, `flownt-bridge-win-x64.exe`, `flownt-bridge-linux-arm64`, `flownt-bridge-linux-x64`, `SHA256SUMS`.
