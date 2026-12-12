# v0.10.0 — Kopplung mit Flownt, Kamera, abgesicherte Oberfläche

Das größte Update der Bridge bisher: Drucker werden jetzt zentral in Flownt eingerichtet und
per Kopplungscode an die Bridge verteilt, Bambu-Kameras lassen sich in Flownt anzeigen, und
die lokale Web-Oberfläche ist mit Passwort, Prüfsummen und einer Host-Prüfung abgesichert.

**Update:** Installer-Befehl erneut ausführen. Drucker, Kopplung und Access Codes bleiben
erhalten.

```bash
# macOS und Linux
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
```
```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.ps1 | iex
```

Dateien dieses Releases: `flownt-bridge-macos-arm64`, `flownt-bridge-macos-x64`,
`flownt-bridge-win-x64.exe`, `flownt-bridge-linux-arm64`, `flownt-bridge-linux-x64` und
`SHA256SUMS` (Prüfsummen, die der Installer automatisch prüft).

---

## Wichtig beim Update auf dem Raspberry Pi

Die Bridge ist ab dieser Version **standardmäßig nur noch auf dem Gerät selbst erreichbar**
(`127.0.0.1`). Bisher lauschte sie auf allen Netzwerkschnittstellen, also war
`http://<pi-adresse>:7432` von jedem Gerät im Heimnetz aus zu öffnen. Nach einem Update ohne
weitere Angaben ist das nicht mehr so: Die Statusseite, die Kamera-Adresse in Flownt und
`/healthz` antworten dann nur noch auf dem Pi selbst.

**Soll die Bridge weiterhin aus dem Netzwerk erreichbar sein**, beim Update die Adresse und ein
Admin-Passwort (frei wählbar, mindestens 8 Zeichen) mitgeben:

```bash
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh \
  | sudo FLOWNT_BRIDGE_HOST=0.0.0.0 FLOWNT_BRIDGE_ADMIN_PASSWORD='ein-langes-passwort' bash
```

Der Installer speichert beides in `/opt/flownt-bridge/flownt-bridge.env` (nur für root lesbar);
spätere Updates übernehmen die Werte automatisch. Wer den Installer in einem Terminal startet
und noch nichts gespeichert hat, wird gefragt: „Soll die Bridge weiterhin aus dem Netzwerk
erreichbar sein (z. B. vom Laptop auf den Pi)? [j/N]“. Bei „j“ fragt der Installer das
Passwort ab. Eine Freigabe ohne Passwort lehnt er ab.

Danach zeigt `http://<pi-adresse>:7432` zuerst eine **Login-Seite**; nach der Anmeldung bleibt
die Sitzung 12 Stunden nach der letzten Nutzung gültig. Auf dem Pi selbst (oder per
SSH-Tunnel `ssh -L 7432:127.0.0.1:7432 pi@<pi-adresse>`) ist kein Login nötig.

Rückgängig machen: Zeile `FLOWNT_BRIDGE_HOST=…` aus `/opt/flownt-bridge/flownt-bridge.env`
löschen und `sudo systemctl restart flownt-bridge`.

Auf Mac und Windows gilt dieselbe Voreinstellung; dort läuft die Oberfläche in der Regel ohnehin
auf demselben Rechner, es ist nichts zu tun.

---

## Neu

- **Kopplung mit Flownt und zentrale Drucker-Einrichtung.** In Flownt unter **Drucker &
  Geräte → Bridge koppeln** einen Kopplungscode erzeugen und in der Bridge unter **Mit Flownt
  koppeln** eingeben. Danach kommen Drucker, Tokens und Access Codes aus Flownt; die Bridge
  gleicht sich laufend ab, in der Bridge muss nichts mehr eingetragen werden. Bambu-Drucker im
  Netz erkennt die Bridge über ihre Ankündigungen und meldet sie an Flownt. Auf Rechnern ohne
  Browser koppelt `FLOWNT_PAIRING_CODE` beim Start.
- **Access Codes verschlüsselt, Anmeldung bei der Bambu Cloud.** Flownt verschlüsselt Access
  Codes mit dem Schlüssel der jeweiligen Bridge (`bridge-key.pem`); im Klartext liegen sie nur
  auf dem Bridge-Rechner. Fehlt ein Code, bietet die Statusseite an, sich einmalig bei der
  Bambu Cloud anzumelden (E-Mail-Bestätigungscode oder Zwei-Faktor-Code) und die Codes der
  passenden Drucker zu übernehmen. Passwort und Anmelde-Token werden nicht gespeichert.
- **Kamera-Livebild in Flownt.** Auf der Druckerkarte **Live-Kamera öffnen**. P1/A1 brauchen
  keine Zusatzsoftware, X1/H2/P2 FFmpeg auf dem Bridge-Rechner (`brew install ffmpeg` bzw.
  `sudo apt install ffmpeg`). Läuft die Bridge auf einem anderen Rechner, dessen Adresse
  eingeben, z. B. `http://192.168.1.50:7432`. Details in `CAMERA.md`.
- **Materialverbrauch auch ohne lesbare Druckdatei.** Kann die Bridge die Druckdatei nicht
  lesen (z. B. Aufträge im internen Speicher von H2C/X2D), nimmt sie der Reihe nach den
  Bambu-Cloud-Auftragsverlauf, einen früheren gleichen Auftrag derselben Platte oder die
  RFID-Restmenge. Liefert nichts etwas, erscheint der Druck in Flownt als „Material fehlt“ und
  lässt sich im Drucklog nachtragen.
- **Druckende-Meldungen gehen nicht mehr verloren.** Sie werden gespeichert und so lange
  wiederholt, bis Flownt sie angenommen hat, auch über Neustarts hinweg. Abgebrochene Drucke
  werden mit Dauer, Ergebnis und geschätztem Teilverbrauch gemeldet statt mit vollem Abzug.
- **Prusa Link und Klipper/Moonraker.** Pausierte Drucke werden als pausiert gemeldet, auch
  wenn sie bereits pausiert waren, als die Bridge sie zum ersten Mal sah. Prusa Link liefert
  Drucklogs mit Filamentverbrauch aus `.gcode`/`.bgcode`-Dateien, nach bestem Bemühen.
- **Statusseite überarbeitet, neues Diagnosepaket.** Die Statusseite zeigt je Drucker Status,
  Datei, Fortschritt, Temperaturen, Restzeit, AMS-Slots mit Füllstand, AMS-Feuchte und die
  letzten Ereignisse, auf Deutsch und Englisch. Unter **Einstellungen → Diagnosepaket
  herunterladen** gibt es ein Support-Paket mit geschwärzten Geheimnissen.

## Geändert

- **Passwort und Login.** Mit `FLOWNT_BRIDGE_ADMIN_PASSWORD` verlangt die Oberfläche eine
  Anmeldung (Sitzung 12 Stunden). Sobald die Bridge im Netzwerk erreichbar ist, ist das
  Passwort Pflicht. Gespeicherte Tokens, Access Codes und Passwörter werden nie wieder
  angezeigt.
- **Prüfsummen.** Jedes Release enthält `SHA256SUMS`; der Installer prüft die Binary dagegen
  und bricht bei Abweichung ab. Ältere Releases ohne Prüfsummen lassen sich nur noch mit
  `FLOWNT_SKIP_CHECKSUM=1` installieren.
- **Host-Prüfung** gegen DNS-Rebinding. Die Oberfläche antwortet unter IP-Adressen,
  `localhost`, einteiligen Namen, Namen auf `.local`, `.lan`, `.internal`, `.home.arpa`,
  `.fritz.box` und dem Rechnernamen. Andere Namen (z. B. eine eigene Domain) in
  `FLOWNT_BRIDGE_ALLOWED_HOSTS` eintragen, sonst antwortet die Bridge mit „Host not allowed“.
- **Erlaubte Browser-Adressen (CORS-Allowlist)** statt Freigabe für alle: `flownt.app`, die
  Flownt-App und `localhost`. Eine eigene Flownt-Instanz unter **Einstellungen → Weitere
  Flownt-Adressen** oder per `FLOWNT_ALLOWED_ORIGINS` eintragen (`FLOWNT_CAMERA_ORIGINS` gilt
  weiter).
- **AMS-Nummer (`ams_unit`) ist jetzt die Drucker-interne AMS-ID**, nicht mehr die Position in
  der Liste. Bei Druckern, deren AMS-IDs nicht bei 0 beginnen (z. B. nach dem Tausch oder
  Umstecken einer AMS-Einheit), bitte nach dem Update in Flownt unter **Drucker & Geräte** die
  Zuordnung AMS-Slot → Lagerort prüfen und bei Bedarf einmal neu setzen.
- **Neue IP-Adresse eines Bambu-Druckers** (DHCP-Wechsel) wird nicht mehr automatisch
  übernommen. Die Bridge meldet den Unterschied im Log; die Adresse in Flownt ändern. Am
  einfachsten dem Drucker im Router eine feste IP-Adresse geben.
- **Logs.** Neues Zeilenformat `Zeitstempel STUFE [modul] Meldung`, `LOG_LEVEL`
  (`debug`/`info`/`warn`/`error`). macOS und Windows schreiben in eine Log-Datei mit Rotation
  (5 MB × 3), Linux weiter ins Journal (`journalctl -fu flownt-bridge`).
- **`/healthz`** liefert Version, Laufzeit, Kopplung, Outbox und je Drucker den
  Verbindungsstand als JSON ohne Geheimnisse. Aus dem Netzwerk nur mit dem Admin-Passwort als
  `Authorization: Bearer …`; `/api/state` nur nach Login; `/diagnostics.zip` nur auf dem
  Bridge-Rechner.
- **Abgleich-Schutz.** Würde ein Abgleich alle oder mehr als die Hälfte der Drucker entfernen,
  wartet die Bridge, bis mehrere Abgleiche über einige Minuten dasselbe melden. Das Entfernen
  eines Druckers in Flownt kann deshalb bis zu 5 Minuten dauern.
- **Installer.** Lehnt 32-Bit-Betriebssysteme ab (auch auf 64-Bit-Prozessoren), prüft nach dem
  Start, ob der Dienst läuft, und zeigt sonst die letzten Log-Zeilen. Die systemd-Unit wird
  neu geschrieben und liest `flownt-bridge.env`.
- **Lizenz:** Elastic License 2.0 (siehe `LICENSE`).

## Behoben

- Buchung auf AMS-HT-Einheiten und die externe Spule; Slots werden nur beansprucht, wenn sie
  eindeutig aufgelöst sind.
- Druckaufträge überleben Verbindungsabbrüche und Neustarts ohne doppelten oder neuen Auftrag;
  Teil-Statusmeldungen des Druckers werden mit dem letzten Stand zusammengeführt.
- Drucker-Routinen (z. B. Kalibrierung) erzeugen keine Drucklogs mehr.
- Druckdateien von Druckern, die TLS-Sitzungswiederverwendung verlangen, werden geladen; jede
  FTPS-Operation hat eine Zeitgrenze.
- `config.json` wird geschützt und bei Fehlern nie stillschweigend zurückgesetzt (eine defekte
  Datei wird als `.corrupt-<zeit>` beiseitegelegt).
- Startzeit eines Drucks, der erst während des Drucks erkannt wurde, wird aus Fortschritt und
  Restzeit geschätzt.
- Fehlgeschlagene Heartbeats werden gemeldet statt als „Auth OK“ geloggt.

## Bekannte Einschränkungen

- Das Kamera-Livebild wurde in dieser Version nicht am physischen Drucker getestet; Rückmeldung
  zu P1/A1 und X1/H2 willkommen.
- Aufträge im internen Speicher von X2D und H2C: Die Druckdatei ist für die Bridge nicht
  lesbar, der Materialverbrauch kommt aus dem Bambu-Cloud-Verlauf (in Flownt unter
  **Drucker & Geräte → Mit Bambu Lab anmelden** die Option „Cloud-Verlauf für die
  Materialbuchung nutzen“ wählen), einem früheren gleichen Auftrag oder der RFID-Schätzung.
- Pause, Fortsetzen und Stopp aus Flownt funktionieren bei Bambu weiterhin nur mit LAN-only-Modus
  und Developer Mode am Drucker.

## Für Betreiber eigener Instanzen

- `FLOWNT_EDGE_URL=https://<project-ref>.supabase.co/functions/v1` zeigt die Bridge auf die
  eigene Instanz (ältere Bridges meldeten fest an flownt.app). Den Browser-Origin der eigenen
  Instanz per `FLOWNT_ALLOWED_ORIGINS` oder unter **Einstellungen → Weitere Flownt-Adressen**
  erlauben.
- Pflicht-Migrationen auf der Flownt-Seite, bevor diese Bridge-Version gekoppelt wird (Reihenfolge
  und vollständige Liste in `SETUP.md` des Flownt-Repos): `migration_bridges.sql`,
  `migration_bridge_device_serial.sql`, `migration_bridge_version.sql`,
  `migration_print_logs_source_job.sql`, `migration_print_logs_job_details.sql`,
  `migration_ingest_print_job.sql`, `migration_print_material_v3.sql` und
  `migration_print_material_template.sql`. Ohne die letzte lehnt Flownt Material aus dem
  Cloud-Verlauf dauerhaft ab, und die Bridge wiederholt die Meldung endlos.
- Edge Functions `bridge-sync`, `bridge-ingest` und `bambu-cloud` auf dem aktuellen Stand
  deployen (`bridge-ingest` mit `verify_jwt = false`).
