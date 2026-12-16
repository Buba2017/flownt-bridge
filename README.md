# Flownt Bridge

Die Flownt Bridge verbindet 3D-Drucker im lokalen Netzwerk mit [Flownt](https://flownt.app):
Live-Status, Temperaturen, Fortschritt, AMS-Belegung und automatische Drucklogs mit
Materialverbrauch. Zusätzlich kann sie Etiketten auf einem lokalen Dymo-Drucker ausgeben und
Bambu-Kameras in Flownt anzeigen.

Die Bridge läuft auf einem Rechner im selben Netzwerk wie die Drucker (Mac, Windows-PC,
Raspberry Pi, Linux-Server) und baut alle Verbindungen zu Flownt selbst auf. Am Router muss
kein Port geöffnet werden.

## Unterstützte Drucker

| Drucker | Anbindung |
|---|---|
| Bambu Lab | MQTT und FTPS im LAN, mit Access Code |
| Klipper / Moonraker | Moonraker-HTTP-API |
| Prusa Link | Prusa-Link-HTTP-API, nur lesend |

Technische Details zur Bambu-Anbindung stehen in [docs/BAMBU_LAN.md](docs/BAMBU_LAN.md).

---

## Installation

### Variante A – Installer (empfohlen)

Der Installer erkennt Betriebssystem und Architektur, lädt die passende fertige Binary aus
den [Releases](https://github.com/Buba2017/flownt-bridge/releases/latest), prüft sie gegen
die `SHA256SUMS` des Releases, richtet den Autostart ein und startet die Bridge. Node.js wird
nicht benötigt. Erneutes Ausführen aktualisiert auf die neueste Version.

Unterstützt werden nur 64-Bit-Systeme (`arm64`/`aarch64` und `x86_64`/`amd64`). Ein
32-Bit-Betriebssystem wird abgelehnt, auch auf einem 64-Bit-Prozessor: Ein 32-Bit-Raspberry-Pi-OS
auf einem Pi 4 oder 5 meldet zwar einen 64-Bit-Kernel, kann die Binary aber nicht starten. Der
Installer prüft das (`getconf LONG_BIT`, `dpkg --print-architecture`) und bricht mit „64-Bit-
Betriebssystem nötig“ ab; dann Raspberry Pi OS (64-bit) installieren. Nach dem Start prüft der
Installer außerdem, ob der Dienst wirklich läuft, und zeigt sonst die letzten Log-Zeilen.

**macOS und Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
```

**Windows** (PowerShell):
```powershell
irm https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.ps1 | iex
```

Was der Installer einrichtet:

| System | Installationsort | Autostart |
|---|---|---|
| macOS | `~/.flownt-bridge/` | launchd-Agent `app.flownt.bridge` (startet bei Anmeldung) |
| Linux, mit `sudo` | `/opt/flownt-bridge/` | systemd-System-Dienst `flownt-bridge` |
| Linux, ohne `sudo` | `~/.flownt-bridge/` | systemd-User-Dienst `flownt-bridge` (läuft dank „linger“ auch ohne Anmeldung) |
| Windows | `%LOCALAPPDATA%\flownt-bridge\` | geplante Aufgabe `FlowntBridge` bei Anmeldung, sonst Verknüpfung im Autostart-Ordner |

Für einen dauerhaften Betrieb auf einem Raspberry Pi oder Server den Installer mit `sudo`
ausführen:

```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | sudo bash
```

Mit `sudo` auf einem Debian-basierten System (Raspberry Pi OS, Ubuntu) installiert der Installer
außerdem FFmpeg über `apt` (für die Kamera von X1, P2, H2 und X2, siehe [CAMERA.md](CAMERA.md))
und richtet [automatische Updates](#automatische-updates) ein. Beides fragt er nicht ab,
schlägt die FFmpeg-Installation fehl, läuft die Bridge trotzdem.

Weitere Installer-Optionen:

- `FLOWNT_VERSION=v<x.y.z>` installiert ein bestimmtes Release.
- `FLOWNT_SKIP_CHECKSUM=1` überspringt die Prüfsumme. Nur für ältere Releases gedacht, die ohne
  `SHA256SUMS` veröffentlicht wurden.
- `FLOWNT_SKIP_FFMPEG=1` lässt FFmpeg weg (nur Linux mit `sudo`).
- `FLOWNT_AUTO_UPDATE=0` richtet keine automatischen Updates ein bzw. schaltet sie wieder ab;
  `FLOWNT_AUTO_UPDATE=1` schaltet sie ohne Rückfrage ein (nur Linux mit `sudo`). Die Antwort wird
  in `flownt-bridge.env` gespeichert und beim nächsten Lauf nicht erneut gefragt.
- Unter Linux übernimmt der Installer Einstellungen für den Dienst, siehe
  [Betrieb auf einem Server](#betrieb-auf-einem-server-und-eigene-flownt-instanz).

### Update

Denselben Installer-Befehl erneut ausführen. Drucker, Kopplung und Access Codes bleiben
erhalten, unter Linux auch die Einstellungen in `flownt-bridge.env`.

#### Automatische Updates

Auf einem Raspberry Pi oder Linux-Server (Installation mit `sudo`) fragt der Installer einmal,
ob die Bridge sich selbst aktuell halten soll; ohne Terminal richtet er es ein und sagt das.
Dann prüft ein systemd-Timer (`flownt-bridge-update.timer`) täglich zwischen 4 und 6 Uhr, ob
es ein neueres Release gibt. Das Update-Skript `/opt/flownt-bridge/update.sh`:

- vergleicht die laufende Version (`/healthz`) mit dem neuesten Release und tut sonst nichts;
- **wartet, solange ein Druck läuft oder pausiert ist**, und versucht es am nächsten Tag wieder,
  damit der Neustart weder die Überwachung noch einen offenen Kamera-Stream unterbricht;
- lädt die Binary und prüft sie gegen die `SHA256SUMS` des Releases, bei Abweichung ändert es nichts;
- startet den Dienst neu und prüft zweimal, ob er läuft. Startet die neue Version nicht, stellt es
  die vorherige Binary wieder her (`flownt-bridge.prev`) und meldet das im Log.

```bash
systemctl list-timers flownt-bridge-update.timer      # nächster Lauf
journalctl -u flownt-bridge-update -n 30              # was die letzten Läufe getan haben
sudo systemctl start flownt-bridge-update.service     # jetzt prüfen und ggf. aktualisieren
```

Abschalten: den Installer mit `FLOWNT_AUTO_UPDATE=0` erneut ausführen (entfernt Timer und Skript),
einschalten mit `FLOWNT_AUTO_UPDATE=1`. Für macOS, Windows und Linux-Installationen ohne `sudo`
gibt es keine automatischen Updates; dort den Installer erneut ausführen.

**Raspberry Pi und Linux-Server, Update von 0.9.x:** Seit 0.10.0 ist die Web-Oberfläche
standardmäßig nur noch auf dem Gerät selbst erreichbar (`127.0.0.1`), nicht mehr im ganzen
Netzwerk. Findet der Installer eine bestehende Installation ohne gespeicherte Bind-Adresse,
fragt er im Terminal, ob die Bridge weiterhin aus dem Netzwerk erreichbar sein soll, und
verlangt dafür ein Admin-Passwort (mindestens 8 Zeichen). Ohne Terminal, oder um die Frage
zu überspringen, beide Werte direkt mitgeben; sie werden in `flownt-bridge.env` gespeichert:

```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh \
  | sudo FLOWNT_BRIDGE_HOST=0.0.0.0 FLOWNT_BRIDGE_ADMIN_PASSWORD='ein-langes-passwort' bash
```

Die Oberfläche fragt danach beim Aufruf aus dem Netzwerk das Passwort ab. `FLOWNT_BRIDGE_HOST`
ohne Passwort lehnt der Installer ab.

**Gespeicherte Einstellung wieder entfernen** (z. B. zurück auf „nur dieses Gerät“): die
betreffende Zeile aus `/opt/flownt-bridge/flownt-bridge.env` löschen (User-Dienst:
`~/.flownt-bridge/flownt-bridge.env`) und den Dienst neu starten:

```bash
sudo nano /opt/flownt-bridge/flownt-bridge.env     # Zeile FLOWNT_BRIDGE_HOST=… löschen
sudo systemctl restart flownt-bridge
```

Der Installer schreibt nur Werte, die ihm übergeben werden; bereits gespeicherte Zeilen lässt
er unverändert.

### Variante B – Binary manuell

Die Datei für dein System aus den
[Releases](https://github.com/Buba2017/flownt-bridge/releases/latest) laden:

| System | Datei |
|---|---|
| Mac (Apple Silicon) | `flownt-bridge-macos-arm64` |
| Mac (Intel) | `flownt-bridge-macos-x64` |
| Windows | `flownt-bridge-win-x64.exe` |
| Linux / Raspberry Pi (64-Bit, ARM) | `flownt-bridge-linux-arm64` |
| Linux (64-Bit, x86) | `flownt-bridge-linux-x64` |

**Mac:** einmalig ausführbar machen und die Quarantäne entfernen:
```bash
chmod +x flownt-bridge-macos-arm64 && xattr -d com.apple.quarantine flownt-bridge-macos-arm64
```

**Windows:** die `.exe` doppelklicken. Bei einer SmartScreen-Warnung **„Weitere Informationen“
→ „Trotzdem ausführen“** wählen.

Eine manuell gestartete Binary läuft nur, solange das Fenster offen ist. Wer sie dauerhaft
betreiben will, nimmt Variante A oder einen Prozessmanager wie `pm2`:

```bash
npm install -g pm2
pm2 start ./flownt-bridge-macos-arm64 --name flownt-bridge
pm2 save && pm2 startup
```

### Variante C – Aus dem Quellcode

Benötigt Node.js 18 oder neuer.

```bash
git clone https://github.com/Buba2017/flownt-bridge.git
cd flownt-bridge && npm install && npm start
```

---

## Einrichtung

Die Web-Oberfläche der Bridge läuft unter **http://localhost:7432**. Beim Start öffnet die
Bridge sie automatisch im Browser, solange noch kein Drucker eingerichtet ist (unter Linux
nur, wenn eine grafische Oberfläche vorhanden ist).

Beim ersten Aufruf wählst du die Rolle dieser Bridge: **Drucker überwachen**, **Etiketten
drucken** oder **Beides**. Die Rolle lässt sich jederzeit ändern.

### Kopplung mit Flownt (empfohlen)

1. In Flownt unter **„Drucker & Geräte“ → „Bridge koppeln“** einen Kopplungscode erzeugen.
2. In der Bridge unter **„Mit Flownt koppeln“** den Code und optional einen Namen für diese
   Bridge eingeben.

Danach kommen Drucker und Access Codes automatisch aus Flownt, und die Bridge gleicht sich
regelmäßig mit Flownt ab. In der Bridge muss nichts weiter eingetragen werden.

Access Codes verschlüsselt Flownt für den Schlüssel dieser Bridge (`bridge-key.pem`). Kann die
Bridge einen gelieferten Code nicht entschlüsseln (z. B. nach einer Neuinstallation mit neuem
Schlüssel), bestätigt sie ihn nicht — Flownt behält ihn —, zeigt auf der Statusseite den Hinweis
„Zugangscodes konnten nicht entschlüsselt werden“ und meldet die Anzahl unter `/healthz`
(`link.undecryptable_secrets`). Abhilfe: die Bridge in Flownt neu koppeln.

Auf einem Rechner ohne Browser (z. B. Server) koppelt die Bridge beim Start einmalig über die
Umgebungsvariable `FLOWNT_PAIRING_CODE`, optional mit `FLOWNT_BRIDGE_NAME`.

### Access Codes für Bambu-Drucker

Ohne Access Code kann die Bridge keine Verbindung zu einem Bambu-Drucker aufbauen. Fehlt ein
Code, zeigt die Statusseite einen Hinweis mit zwei Wegen:

- **Mit Bambu Cloud anmelden:** Die Bridge meldet sich einmalig bei deinem Bambu-Lab-Konto an
  (mit E-Mail-Bestätigungscode bzw. Zwei-Faktor-Code) und übernimmt die Access Codes der
  Drucker, deren Seriennummer übereinstimmt. Passwort und Anmelde-Token werden nicht
  gespeichert; die Verbindung zu den Druckern läuft danach nur lokal.
- **Codes manuell eingeben:** Der Access Code steht am Druckerdisplay unter
  **Einstellungen → Netzwerk** (bzw. WLAN).

### Drucker manuell einrichten (ohne Kopplung)

Ohne Kopplung legst du jeden Drucker in der Bridge an und trägst das Token aus Flownt ein
(**Drucker & Geräte** → Drucker bearbeiten → **Bridge** → Token kopieren).

**Bambu Lab:** IP-Adresse, Seriennummer und Access Code, alle drei am Druckerdisplay unter
**Einstellungen → Netzwerk**. Der Drucker muss dafür nicht im LAN-only-Modus sein und kann mit
der Bambu-App verbunden bleiben.

> Pause, Fortsetzen und Stopp aus Flownt funktionieren bei Bambu nur, wenn am Drucker
> **LAN-only-Modus und Developer Mode** aktiv sind. Sonst lehnt der Drucker die Befehle ab, und
> die Bridge meldet `command_rejected`. Status, AMS, Druckdateien und Kamera funktionieren in
> jedem Modus. Details in [docs/BAMBU_LAN.md](docs/BAMBU_LAN.md).

**Filamentverbrauch.** Die Bridge bucht den Verbrauch eines Druckauftrags aus der ersten Quelle,
die etwas liefert:

1. **Druckdatei** (Slicer-Gewichte je Filament) von der SD-Karte, während des Drucks oder bis zu
   30 Minuten nach Druckende.
2. **Bambu-Cloud-Auftragsverlauf** (Slicer-Gewichte je AMS-Slot), wenn die Druckdatei nicht
   lesbar ist, etwa bei H2C/X2D-Aufträgen im internen Speicher. Dafür in Flownt unter
   **Drucker & Geräte → Mit Bambu Lab anmelden** die Option „Cloud-Verlauf für die
   Materialbuchung nutzen“ wählen. Flownt verschlüsselt die Cloud-Sitzung mit dem Schlüssel
   dieser Bridge; die Bridge erneuert sie selbst (siehe
   [Bambu-Cloud-Sitzung auf dem Gerät](#bambu-cloud-sitzung-auf-dem-gerät)). Bambu-Zugangsdaten
   werden in der Bridge nicht mehr eingetragen oder gespeichert.
3. **Früherer gleicher Auftrag:** das Slicer-Gewicht eines früheren Laufs derselben Platte auf
   demselben Drucker (gleicher Name, Planzeit ±10 %), aus dem Cloud-Verlauf oder aus Flownt.
4. **Schätzung aus der RFID-Restmenge** (nur Bambu-Spulen). Sie ist grob und dient nur, wenn
   nichts anderes vorliegt.

Liefert keine Quelle etwas, meldet die Bridge den Auftrag als „Material fehlt“; in Flownt lässt
sich das Material dann im Drucklog nachtragen.

**Klipper / Moonraker:** Drucker-URL (z. B. `http://192.168.1.100`) und, falls in Moonraker
eingerichtet, ein API-Key.

**Prusa Link:** Drucker-URL und API-Key (am Druckerdisplay unter **Einstellungen → Netzwerk →
PrusaLink**). Prusa Link wird nur gelesen: Live-Status, Fortschritt, Temperaturen, Restzeit
und Drucklogs mit Filamentverbrauch, der nach bestem Bemühen aus der Druckdatei
(`.gcode` / `.bgcode`) gelesen wird.

Mit **„Speichern & Verbinden“** startet die Verbindung; ein grüner Punkt zeigt, dass der Drucker
verbunden ist.

---

## Betrieb auf einem Server und eigene Flownt-Instanz

Die Bridge liest die folgenden optionalen Umgebungsvariablen. Sie liest **keine** `.env`-Datei;
die Werte müssen in der Umgebung des Prozesses stehen, z. B. über systemd `Environment=` bzw.
`EnvironmentFile=`. Eine kommentierte Vorlage ist [.env.example](.env.example).

| Variable | Standard | Zweck |
|---|---|---|
| `FLOWNT_EDGE_URL` | Backend von flownt.app | Edge-Functions-URL einer eigenen Flownt-Instanz, z. B. `https://<project-ref>.supabase.co/functions/v1` |
| `FLOWNT_BRIDGE_HOST` | `127.0.0.1` und `::1` | Bind-Adresse. Nur wenn sie gesetzt ist (z. B. `0.0.0.0`) **und** `FLOWNT_BRIDGE_ADMIN_PASSWORD` gesetzt ist, ist die Oberfläche aus dem LAN erreichbar. `0.0.0.0` bindet alle Schnittstellen inklusive IPv6 (Namen wie `flownt-bridge.local` lösen im Heimnetz auch auf IPv6 auf). Ohne Passwort ignoriert die Bridge den Wert, bindet nur an Loopback (die Drucker laufen weiter), meldet das als Fehler im Log und als `bind_fallback: true` in `/healthz` |
| `FLOWNT_BRIDGE_PORT` | `7432` | Port der Web-Oberfläche. Flownt spricht die Bridge im Browser unter Port 7432 an |
| `FLOWNT_BRIDGE_ADMIN_PASSWORD` | – | Passwort für die Oberfläche (Login mit Sitzung, die 12 Stunden nach der letzten Nutzung abläuft). Skripte senden es als `Authorization: Bearer …`. **Pflicht für `FLOWNT_BRIDGE_HOST`.** Nach 10 Fehlversuchen ist die Adresse 10 Minuten gesperrt (ab dem 10. Versuch gezählt), nach 50 Fehlversuchen von beliebigen Adressen alle Adressen, bei Wiederholung jeweils doppelt so lang |
| `FLOWNT_ALLOWED_ORIGINS` | – | Zusätzliche Browser-Origins, die die Bridge ansprechen dürfen (kommagetrennt, z. B. `https://flownt.example.com`). Platzhalter mit genau einem `*` direkt nach `https://`, z. B. `https://*-dein-team.vercel.app` oder `https://*.example.com` (siehe [Sicherheitsmodell](#sicherheitsmodell-der-lokalen-api)). `FLOWNT_CAMERA_ORIGINS` gilt weiter als Alias |
| `FLOWNT_BRIDGE_ALLOWED_HOSTS` | – | Zusätzliche Hostnamen, unter denen die Oberfläche aufgerufen werden darf (Schutz gegen DNS-Rebinding). Die 403-Seite nennt die passende Zeile für den abgelehnten Namen |
| `FLOWNT_PUBLIC_URL` | – | Öffentliche HTTPS-Adresse der Bridge, z. B. für einen Kamera-Tunnel. Wird bei jedem Abgleich an Flownt gemeldet; unter ihrem Hostnamen antwortet die Bridge nur auf `/camera/` |
| `FLOWNT_FFMPEG_PATH` | `ffmpeg` aus dem `PATH` | FFmpeg für RTSP-Kameras, siehe [CAMERA.md](CAMERA.md) |
| `FLOWNT_PAIRING_CODE` | – | Koppelt die Bridge beim Start einmalig mit Flownt, solange sie noch nicht gekoppelt ist |
| `FLOWNT_BRIDGE_NAME` | – | Name der Bridge bei der Kopplung über `FLOWNT_PAIRING_CODE` |
| `FLOWNT_LOG_FILE` / `--log-file <pfad>` | – | Log in eine Datei mit Rotation (5 MB × 3) statt nur auf stdout |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` oder `error` |

**Einstellungen über den Installer (nur Linux):** Der Installer speichert `FLOWNT_BRIDGE_HOST`,
`FLOWNT_BRIDGE_ADMIN_PASSWORD`, `FLOWNT_ALLOWED_ORIGINS`, `FLOWNT_EDGE_URL`,
`FLOWNT_BRIDGE_ALLOWED_HOSTS` und seine Antwort zu `FLOWNT_AUTO_UPDATE` (nur für den Installer
selbst, die Bridge liest sie nicht) in `flownt-bridge.env` neben der Binary (Dateirechte 0600). Die
Datei bleibt bei Updates erhalten. Alle anderen Variablen trägst du selbst in diese Datei ein.
Die Installer für macOS und Windows speichern keine Umgebungsvariablen.

```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh \
  | sudo FLOWNT_BRIDGE_HOST=0.0.0.0 FLOWNT_BRIDGE_ADMIN_PASSWORD='ein-langes-passwort' bash
```

Beide Variablen gehören zusammen: `FLOWNT_BRIDGE_HOST` ohne Passwort wird ignoriert (siehe
Tabelle), damit die Oberfläche mit Access Codes und Tokens nie ohne Login im Netz steht.

Ohne Freigabe im LAN erreichst du die Oberfläche per SSH-Tunnel:
`ssh -L 7432:127.0.0.1:7432 <user>@<server>` und dann `http://localhost:7432` öffnen.

**Beispiel für eine eigene systemd-Unit** mit eigenem Systembenutzer und einem selbst gebauten
Bundle:

```ini
[Unit]
Description=Flownt Bridge
After=network-online.target
Wants=network-online.target

[Service]
User=flownt-bridge
Environment=HOME=/var/lib/flownt-bridge
Environment=FLOWNT_BRIDGE_HOST=127.0.0.1
Environment=FLOWNT_EDGE_URL=https://<project-ref>.supabase.co/functions/v1
ExecStart=/usr/bin/node /opt/flownt-bridge/bundle.cjs
Restart=always
RestartSec=15
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/flownt-bridge

[Install]
WantedBy=multi-user.target
```

### Dateien und Logs

Konfiguration und Zustand liegen im Ordner `.flownt-bridge` im Home-Verzeichnis des Benutzers,
unter dem die Bridge läuft:

| Datei | Inhalt |
|---|---|
| `config.json` | Drucker, Tokens, Access Codes, Kopplung, Einstellungen, ggf. die Bambu-Cloud-Sitzung (Dateirechte 0600) |
| `outbox.json` | Druckende-Meldungen, die noch an Flownt zugestellt werden müssen |
| `outbox-rejected.json` | Druckende-Meldungen, die Flownt dauerhaft abgelehnt hat (Anzahl unter `/healthz`; auf der Statusseite über „Abgelehnte Meldungen erneut senden“ wieder in die Zustellung) |
| `jobs/` | Zustand laufender Druckaufträge, damit ein Neustart mitten im Druck nichts verliert |
| `bridge-key.pem` | Schlüssel der Bridge; Flownt verschlüsselt Access Codes für diese Bridge |

Logs:

| Installation | Logs |
|---|---|
| Linux, System-Dienst | `journalctl -fu flownt-bridge` |
| Linux, User-Dienst | `journalctl --user -fu flownt-bridge` |
| macOS | `~/.flownt-bridge/bridge.log` |
| Windows | `%LOCALAPPDATA%\flownt-bridge\bridge.log` |

Dienst steuern (Linux, System-Dienst): `sudo systemctl stop|restart flownt-bridge`.

### Bambu-Cloud-Sitzung auf dem Gerät

Wer in Flownt unter **Drucker & Geräte → Mit Bambu Lab anmelden** die Option „Cloud-Verlauf für
die Materialbuchung nutzen“ wählt, übergibt der Bridge eine **Sitzung des Bambu-Lab-Kontos**
(Access Token und Refresh Token). Flownt verschlüsselt sie für den Schlüssel dieser Bridge
(`bridge-key.pem`), hält selbst keinen Klartext und löscht den verschlüsselten Eintrag, sobald
die Bridge den Empfang bestätigt hat.

**Was auf dem Gerät liegt.** Die Bridge entschlüsselt die Sitzung und speichert sie je Drucker
in `config.json` (`bambuCloudToken`, Dateirechte 0600, nur der Benutzer, unter dem die Bridge
läuft). Sie liegt dort im Klartext, wie die Access Codes der Drucker und der Kopplungs-Token:
die Bridge muss sie bei jedem Abruf verwenden und erneuert sie selbst, bevor sie abläuft. Ein
Refresh Token ist ein dauerhafter Zugang zum Bambu-Konto, nicht nur zu einem Drucker. In
`/healthz`, im Diagnosepaket und in der Oberfläche erscheint die Sitzung nie.

**Warum so.** Der Cloud-Auftragsverlauf ist die einzige Quelle für den Materialverbrauch von
Aufträgen, deren Druckdatei nicht lesbar ist (z. B. interner Speicher bei H2C/X2D). Ein
Konto-Passwort in der Bridge-Konfiguration, wie es ältere Versionen erlaubten, ist dafür nicht
mehr nötig und wird nicht mehr angenommen: Beim ersten Start entfernt die Bridge gespeicherte
`bambuCloudEmail`/`bambuCloudPassword`-Felder aus `config.json`. Die einmalige Anmeldung in der
Bridge-Oberfläche zum Abholen der Access Codes bleibt; dabei durchläuft das Passwort die Bridge
nur für den Moment der Anmeldung und wird nie gespeichert.

**So sicherst du das Gerät ab.**

- Zugriff auf den Rechner der Bridge nur mit SSH-Schlüsseln (Passwort-Login in `sshd_config`
  abschalten); auf einem Pi das Standardkonto umbenennen bzw. mit Schlüssel versehen.
- Das Gerät physisch sichern (SD-Karte bzw. Festplatte sind ohne Verschlüsselung lesbar);
  für einen Server ist eine verschlüsselte Platte sinnvoll.
- Die Bridge unter einem eigenen Benutzer laufen lassen (macht der Linux-Installer mit `sudo`);
  `config.json` und `bridge-key.pem` gehören diesem Benutzer mit Rechten 0600.
- Backups des Ordners `.flownt-bridge` wie Zugangsdaten behandeln.
- Verdacht auf Missbrauch: das **Bambu-Konto-Passwort ändern** — damit werden alle Sitzungen,
  auch die der Bridge, ungültig. Danach in Flownt erneut anmelden, wenn der Cloud-Verlauf weiter
  genutzt werden soll. Die Sitzung lässt sich auch ohne Passwortwechsel loswerden: in Flownt die
  Bambu-Anmeldung entfernen oder die Bridge entkoppeln und `bambuCloudToken` aus `config.json`
  löschen.

### Deinstallation

Den Linux-System-Dienst entfernen:

```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/uninstall.sh | sudo bash
```

Das Skript stoppt den Dienst und den Update-Timer und löscht `/opt/flownt-bridge` samt
`flownt-bridge.env`, `update.sh` und `VERSION`. Der
Ordner `.flownt-bridge` mit der Konfiguration im Home-Verzeichnis des Dienst-Benutzers bleibt
erhalten. Für macOS, Windows und den Linux-User-Dienst gibt es kein Deinstallationsskript.

---

## Statusseite

Die Statusseite unter **http://localhost:7432** zeigt je Drucker:

- Status (z. B. bereit, druckt, offline) mit Dateiname, Fortschritt, Temperaturen und Restzeit
- AMS-Slots mit Farbe, Material, Füllstand und aktivem Slot
- AMS-Feuchte als Stufe von 1 bis 5 und die AMS-Temperatur. Den genauen Feuchtewert in Prozent
  meldet die Bridge nur an Flownt.
- die letzten Ereignisse, farblich nach Erfolg, Information und Warnung

Dazu, solange etwas ansteht, die Zustellung an Flownt: wie viele Druckende-Meldungen noch
unterwegs sind und wie viele Flownt abgelehnt hat (mit Knopf zum erneuten Senden, siehe
[Zuverlässigkeit](#zuverlässigkeit)).

Die Seite aktualisiert sich alle 8 Sekunden. Als JSON gibt es denselben Stand unter
`http://localhost:7432/api/state` (mit Login, wenn ein Admin-Passwort gesetzt ist).

---

## Zuverlässigkeit

- **Outbox:** Meldungen über das Druckende werden gespeichert und so lange wiederholt, bis Flownt
  sie angenommen hat, auch über Neustarts hinweg. Flownt erkennt doppelte Meldungen. Lehnt
  Flownt eine Meldung dauerhaft ab (z. B. Token in Flownt geändert, Drucker gelöscht), bleibt sie
  in `outbox-rejected.json` erhalten; nach der Korrektur in Flownt schickt **„Abgelehnte
  Meldungen erneut senden“** auf der Statusseite sie mit dem aktuellen Token noch einmal los.
- **Druckaufträge über Neustarts:** Der Zustand eines laufenden Drucks wird gespeichert, damit
  Dauer und Zuordnung nach einem Neustart erhalten bleiben.
- **Abgebrochene oder fehlgeschlagene Drucke** werden ohne vollen Materialabzug gemeldet; der
  Teilverbrauch wird aus Schichten bzw. Fortschritt geschätzt, mit Fehlergrund.
- **Drucke, die erst während des Drucks erkannt werden** (z. B. nach einem Neustart der Bridge):
  Wenn der Drucker keine Startzeit liefert, schätzt die Bridge sie aus Fortschritt und Restzeit.
- **Schutz vor versehentlichem Entfernen:** Würde ein Abgleich alle oder mehr als die Hälfte der
  von Flownt verwalteten Drucker entfernen, behält die Bridge sie zunächst und entfernt sie erst,
  wenn mehrere Abgleiche über einige Minuten dasselbe Ergebnis liefern. Access Codes entfernter
  Drucker bleiben 24 Stunden erhalten, damit ein zurückkehrender Drucker seinen Code wieder
  bekommt.

---

## Strommessung mit Shelly

Pro Drucker lässt sich optional die IP-Adresse eines Shelly-Zwischensteckers eintragen. Die
Bridge misst dann Leistung und Energie je Druck und meldet sie an Flownt.

---

## Etikettendruck (Dymo)

Mit der Rolle **Etiketten drucken** oder **Beides** druckt Flownt Etiketten direkt aus dem
Browser über die Bridge:

1. Flownt schickt den Druckauftrag an `http://localhost:7432/dymo/print`.
2. Die Bridge versucht zuerst die REST-API von Dymo Connect (Port 41951).
3. Klappt das nicht, druckt sie über den Systemdruckdienst (CUPS unter macOS).

Die Seite **Etikettendruck** in der Bridge listet die erkannten Systemdrucker und bietet einen
Testdruck.

**Wenn der Drucker nach einem Fehler offline ist (macOS):** Systemeinstellungen → Drucker &
Scanner → DYMO LabelWriter → Druckwarteschlange öffnen, hängende Aufträge löschen und den
Drucker wieder aktivieren.

---

## Kamera

Bambu-Kameras lassen sich über die Bridge in Flownt anzeigen. Einrichtung, Verhalten und
Sicherheit: [CAMERA.md](CAMERA.md).

---

## Sicherheitsmodell der lokalen API

| Endpunkt | Wer darf ihn aufrufen |
|---|---|
| Oberfläche (`/`, `/setup/*`, `/pair`, `/access-codes`, `/bambu-cloud`, `/outbox/redrive`, `/api/state` …) | Mit `FLOWNT_BRIDGE_ADMIN_PASSWORD` nur nach Login (Sperre nach Fehlversuchen, siehe Variablen-Tabelle). Jeder POST braucht ein CSRF-Token und denselben Origin wie die aufgerufene Adresse (funktioniert auch über SSH-Tunnel). Gespeicherte Tokens und Access Codes werden nie wieder angezeigt; leere Geheimnis-Felder behalten den gespeicherten Wert |
| `GET /api/version` | Alle; CORS nur für erlaubte Origins. Liefert `{ version, command_auth }` |
| `GET /healthz` | Dieser Rechner; von anderswo nur mit dem Admin-Passwort als Bearer-Token |
| `GET /diagnostics.zip` | Nur dieser Rechner, nach Login |
| `POST /printer/command` | Erlaubter Origin **und** `Authorization: Bearer <Flownt-Bridge-Token des Druckers>`. Ohne `Origin` (Skripte) nur von diesem Rechner. Nur Pause, Fortsetzen und Stopp, nur bei Bambu |
| `POST /dymo/print` | Erlaubter Origin aus einem Browser auf diesem Rechner, oder `Authorization: Bearer <Token eines Druckers dieser Bridge>` |
| `GET /camera/stream` | `Authorization: Bearer <Token des Druckers>`; für Browser zusätzlich ein erlaubter Origin |

**Erlaubte Origins:** `https://flownt.app`, `https://www.flownt.app`, `capacitor://localhost`,
`https://localhost`, `http://localhost:<port>` / `http://127.0.0.1:<port>` / `http://[::1]:<port>`,
dazu `FLOWNT_ALLOWED_ORIGINS` und die Adressen unter **Einstellungen → Weitere Flownt-Adressen**.
An beiden Stellen sind **Platzhalter** erlaubt, z. B. `https://*-dein-team.vercel.app` für
Vorschau-Deployments oder `https://*.example.com` für alle Subdomains: nur `https`, genau ein `*`
direkt nach `https://`, der Rest eine Endung, die mit `.` oder `-` beginnt und einen eigenen Punkt
enthält (`https://*.com` wird abgelehnt). Ein Origin passt, wenn er auf die Endung endet und davor
mindestens ein Zeichen steht. Die eingebauten Standard-Origins enthalten nie Platzhalter.

**Erlaubte Hostnamen (Schutz gegen DNS-Rebinding):** IP-Adressen, `localhost` und
`*.localhost`, einteilige Namen, Namen auf `.local`, `.lan`, `.internal`, `.home.arpa` und
`.fritz.box` (Namensraum von AVM-Routern, nur im LAN auflösbar), der Hostname dieses Rechners und
die Namen aus `FLOWNT_BRIDGE_ALLOWED_HOSTS`. Andere Hostnamen werden mit 403 abgewiesen; die
Fehlerseite nennt die passende Zeile `FLOWNT_BRIDGE_ALLOWED_HOSTS=<name>`. Abgewiesen wird auch
der Hostname von `FLOWNT_PUBLIC_URL`. Ausgenommen ist `/camera/`, das per Token geschützt ist: nur
dieser Pfad antwortet unter der öffentlichen Adresse.

Ein Reverse Proxy oder Tunnel auf demselben Rechner (cloudflared, nginx) lässt jede
weitergeleitete Anfrage so aussehen, als käme sie von diesem Rechner. Darüber nur `/camera/`
weiterleiten (wie in [CAMERA.md](CAMERA.md)), nie die ganze Bridge.

---

## Diagnose

- `GET /healthz` liefert JSON ohne Geheimnisse (auch Zugangsdaten in Drucker-URLs sind
  geschwärzt): Version, Laufzeit, `bind_fallback` (siehe `FLOWNT_BRIDGE_HOST`), Kopplungs- und
  Abgleichstatus mit `link.undecryptable_secrets`, die Outbox mit `pending` und `rejected` und je
  Drucker Verbindung, Status, Alter des letzten Druckerstands (letzte Abfrage des Adapters) und
  des letzten Pushs an Flownt. `status` ist `degraded`, solange ein Drucker nicht verbunden ist,
  der Abgleich fehlschlägt oder Codes nicht entschlüsselbar sind. Beispiel auf einem Server:
  `curl -s http://127.0.0.1:7432/healthz | jq`.
- `GET /diagnostics.zip` (unter **Einstellungen** → „Diagnosepaket herunterladen“) ist ein Support-Paket: Versionen,
  Health-Daten, die Konfiguration mit geschwärzten Geheimnissen, die letzten Ereignisse und die
  letzten Log-Zeilen.
- Weitere Module können über `registerHealthProvider(name, fn)` aus `src/health-registry.ts`
  eigene Daten zu `/healthz` beitragen.

---

## Architektur

```
Drucker (LAN)  ←MQTT/FTPS (Bambu), HTTP (Moonraker, Prusa)→  Bridge  ←HTTPS→  Flownt
Drucker (LAN)  →SSDP-Ankündigungen (nur empfangen)→           Bridge
Browser        ←HTTP (Port 7432): Etiketten, Befehle, Kamera→ Bridge  → Dymo / CUPS
```

Die Bridge baut alle Verbindungen zu Flownt selbst auf. Bambu-Drucker im LAN erkennt sie über
ihre SSDP-Ankündigungen. Eine Ankündigung ist nicht authentifiziert: Sie füllt nur eine Adresse,
die Flownt noch nicht kennt, und ersetzt nie eine bekannte (sonst ginge der Zugangscode an jeden,
der die Seriennummer ankündigt). Bekommt ein Drucker eine neue IP-Adresse, wird sie in Flownt
geändert; die Bridge meldet den Unterschied im Log.

---

## Entwicklung

```bash
npm install
npm start              # aus dem Quellcode starten
npm run dev            # mit Neustart bei Änderungen
npm test               # alle Tests
npm run typecheck
npm run build          # Bundle nach dist/bundle.cjs
npm run package        # Binaries für alle Plattformen nach dist/ (x64-Ziele brauchen auf Apple Silicon Rosetta 2)
npm run package:mac    # nur macOS arm64
```

`src/contract.ts` ist eine generierte Kopie des Datenvertrags aus Flownt und wird nicht von
Hand bearbeitet. Mehr dazu in [CONTRIBUTING.md](CONTRIBUTING.md).

### Versionierung und Releases

Die Version steht nur in `package.json`. `npm run build` übernimmt sie ins Bundle; beim Start aus
dem Quellcode liest die Bridge sie aus `package.json`. Sie erscheint in der Fußzeile der
Oberfläche, unter `GET /api/version` und `GET /healthz` und wird an Flownt gemeldet.

Release: Version erhöhen, committen und ein passendes Tag pushen
(`git tag v<x.y.z> && git push --tags`). Die GitHub-Action `release.yml` führt die Tests aus,
baut die Binaries, schreibt `SHA256SUMS` und hängt alles an das GitHub-Release. Sie läuft auf
einem Apple-Silicon-Runner (`macos-15`), damit pkg die macOS-Binaries ad hoc signieren kann, und
lädt vorab die Node-18-Basis-Binaries in den pkg-Cache, weil pkg-fetch 3.6 sie nicht mehr selbst
anbietet (lokal gilt dasselbe: fehlen sie in `~/.pkg-cache/v3.6/`, versucht pkg Node aus dem
Quellcode zu bauen).
Vor einem Release lässt sich derselbe Build ohne Veröffentlichung prüfen: in GitHub unter
**Actions → Release → Run workflow** (oder `gh workflow run release.yml --ref main`); das Ergebnis
liegt dann drei Tage als Workflow-Artefakt `flownt-bridge-dry-run` vor. `ci.yml` prüft Typen, Tests
und Build bei Pushes auf `main` und `develop` und bei Pull Requests.

---

## Mitwirken

Beiträge sind willkommen. Regeln und Rechte an Beiträgen: [CONTRIBUTING.md](CONTRIBUTING.md).

## Lizenz

Die Flownt Bridge ist quelloffen und steht unter der [Elastic License 2.0](LICENSE). Kurz
zusammengefasst:

- Nutzen, kopieren, verändern und weitergeben ist erlaubt, auch kommerziell und im eigenen
  Unternehmen.
- Nicht erlaubt ist, die Software Dritten als gehosteten oder verwalteten Dienst anzubieten,
  bei dem diese Zugriff auf einen wesentlichen Teil ihrer Funktionen erhalten.
- Lizenzschlüssel-Funktionen dürfen nicht umgangen und Lizenz-, Urheber- und andere Hinweise
  nicht entfernt werden.

Verbindlich ist allein der Lizenztext in [LICENSE](LICENSE).
