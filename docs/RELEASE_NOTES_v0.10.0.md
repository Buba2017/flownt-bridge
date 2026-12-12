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
  passenden Drucker zu übernehmen. Das Passwort wird nicht gespeichert; die Cloud-Sitzung
  liegt verschlüsselt übertragen und nur auf dem Bridge-Rechner (siehe README, „Bambu-Cloud-
  Sitzung auf dem Gerät“). Ein in der Bridge gespeichertes Bambu-Passwort aus älteren
  Versionen wird beim ersten Start entfernt. Kann die Bridge gelieferte Codes nicht
  entschlüsseln (z. B. nach einer Neuinstallation mit neuem Schlüssel), zeigt die Statusseite
  einen Hinweis „Bridge in Flownt neu koppeln“ statt die Codes still zu verwerfen.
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
  wiederholt, bis Flownt sie angenommen hat, auch über Neustarts hinweg. Vorübergehende
  Ablehnungen (z. B. abgelaufener Plan, falsche Backend-Adresse) werden bis zu 14 Tage
  wiederholt; endgültig abgelehnte Meldungen lassen sich auf der Statusseite mit **Abgelehnte
  Meldungen erneut senden** neu einreihen. Abgebrochene Drucke werden mit Dauer, Ergebnis und
  geschätztem Teilverbrauch gemeldet statt mit vollem Abzug.
- **Drucklog sofort, Material folgt.** Ist der Verbrauch beim Druckende noch nicht bekannt
  (Druckdatei nicht lesbar, Cloud-Abfrage läuft), erscheint der Drucklog in Flownt trotzdem
  sofort mit dem Hinweis „Material folgt“; die Bridge trägt den Verbrauch bis zu 30 Minuten
  später nach. Vorher wartete der gesamte Eintrag so lange.
- **Druckende verpasst?** War die Bridge beim Ende eines Drucks aus oder getrennt, wird die
  Dauer höchstens mit der geplanten Druckzeit angesetzt und der Drucklog entsprechend
  vermerkt, statt die Ausfallzeit als Druckzeit zu buchen.
- **Prusa Link und Klipper/Moonraker.** Pausierte Drucke werden als pausiert gemeldet, auch
  wenn sie bereits pausiert waren, als die Bridge sie zum ersten Mal sah. Prusa Link liefert
  Drucklogs mit Filamentverbrauch aus `.gcode`/`.bgcode`-Dateien, nach bestem Bemühen.
- **Statusseite überarbeitet, neues Diagnosepaket.** Die Statusseite zeigt je Drucker Status,
  Datei, Fortschritt, Temperaturen, Restzeit, AMS-Slots mit Füllstand, AMS-Feuchte und die
  letzten Ereignisse, auf Deutsch und Englisch. Unter **Einstellungen → Diagnosepaket
  herunterladen** gibt es ein Support-Paket mit geschwärzten Geheimnissen.

## Geändert

- **Passwort und Login.** Mit `FLOWNT_BRIDGE_ADMIN_PASSWORD` verlangt die Oberfläche eine
  Anmeldung (Sitzung 12 Stunden). Sobald die Bridge im Netzwerk erreichbar sein soll, ist das
  Passwort Pflicht: `FLOWNT_BRIDGE_HOST` ohne Passwort wird ignoriert, die Bridge lauscht dann
  nur auf dem Gerät selbst und meldet das im Log und unter `/healthz` (`bind_fallback`). Nach
  zehn falschen Passwörtern ist die Adresse zehn Minuten gesperrt. Gespeicherte Tokens, Access
  Codes und Passwörter werden nie wieder angezeigt.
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
  weiter). Einträge dürfen einen Platzhalter tragen, z. B. `https://*.example.com` oder
  `https://*-mein-team.vercel.app` (nur `https`, ein `*` direkt nach `https://`).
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
- Externe Spule bei Einzeldüsen-Druckern (X1C, P1, A1): Ein Teil-Statusupdate konnte den
  aktiven Slot aus dem zwischengespeicherten Extruder-Block überdecken, die externe Spule
  verschwand und der Verbrauch landete auf einem AMS-Slot. `tray_now` ist dort wieder
  maßgeblich.
- Ein per LAN gestarteter Druck ohne lesbare Datei übernimmt nicht mehr die Gramm eines
  zeitlich benachbarten Cloud-Auftrags eines anderen Modells.
- Falscher Access Code: einmalige, klare Meldung „Access Code falsch“ und langsames
  Wiederverbinden statt Dauer-Reconnect mit vollem Ereignisprotokoll.
- MQTT-Wiederverbinden wieder mit den bewährten Abständen (15 s bis 2 min, 5 min Stille), damit
  P1/A1 mit ihrem einzigen lokalen Verbindungsplatz nicht blockiert werden.
- FTPS: Zeitgrenze je Operation statt für die gesamte Suche auf der SD-Karte; große Karten mit
  vielen Ordnern laufen nicht mehr in den Timeout.
- Zugangsdaten in Drucker- oder Steckdosen-Adressen (`http://user:passwort@…`) erscheinen nicht
  mehr in `/healthz` oder im Diagnosepaket.
- Mehrplatten-Druckdateien ohne erkannte Platte werden nicht mehr als Summe aller Platten
  gebucht.

## Bekannte Einschränkungen

- Das Kamera-Livebild wurde in dieser Version nicht am physischen Drucker getestet; Rückmeldung
  zu P1/A1 und X1/H2 willkommen.
- Aufträge im internen Speicher von X2D und H2C: Die Druckdatei ist für die Bridge nicht
  lesbar, der Materialverbrauch kommt aus dem Bambu-Cloud-Verlauf (in Flownt unter
  **Drucker & Geräte → Mit Bambu Lab anmelden** die Option „Cloud-Verlauf für die
  Materialbuchung nutzen“ wählen), einem früheren gleichen Auftrag oder der RFID-Schätzung.
- Pause, Fortsetzen und Stopp aus Flownt funktionieren bei Bambu weiterhin nur mit LAN-only-Modus
  und Developer Mode am Drucker.
- Zwei-Düsen-Drucker (X2D, H2D): Die beiden externen Spulen werden noch als eine behandelt und
  auf den Lagerort „Externe Spule“ gebucht. Die getrennte Buchung folgt, sobald echte Daten
  eines Druckers mit zwei bestückten externen Spulen vorliegen.

## Für Betreiber eigener Instanzen

- `FLOWNT_EDGE_URL=https://<project-ref>.supabase.co/functions/v1` zeigt die Bridge auf die
  eigene Instanz (ältere Bridges meldeten fest an flownt.app). Den Browser-Origin der eigenen
  Instanz per `FLOWNT_ALLOWED_ORIGINS` oder unter **Einstellungen → Weitere Flownt-Adressen**
  erlauben.
- Pflicht-Migrationen auf der Flownt-Seite, bevor diese Bridge-Version gekoppelt wird (Reihenfolge
  und vollständige Liste in `SETUP.md` des Flownt-Repos): `migration_bridges.sql`,
  `migration_bridge_device_serial.sql`, `migration_bridge_version.sql`,
  `migration_print_logs_source_job.sql`, `migration_print_logs_job_details.sql`,
  `migration_ingest_print_job.sql`, `migration_print_material_v3.sql`,
  `migration_print_material_template.sql` und `migration_bridge_ingest_v4.sql` (Contract v4:
  „Material folgt“, Nachbuchung per `job_material`). Ohne die letzten beiden lehnt Flownt
  Material aus dem Cloud-Verlauf bzw. nachgereichtes Material ab, und die Bridge wiederholt
  die Meldung bis zu 14 Tage.
- Edge Functions `bridge-sync`, `bridge-ingest` und `bambu-cloud` auf dem aktuellen Stand
  deployen (`bridge-ingest` mit `verify_jwt = false`).
