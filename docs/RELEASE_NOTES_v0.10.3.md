# v0.10.3 — Zwei externe Spulen bei Doppeldüsen-Druckern

**Update:** Installer-Befehl erneut ausführen; Einstellungen, Drucker und Kopplung bleiben erhalten.
Raspberry Pis mit automatischen Updates (siehe unten) holen sich das Release nachts von selbst.

```bash
# macOS und Linux (Raspberry Pi: mit sudo)
curl -fsSL https://raw.githubusercontent.com/Buba2017/flownt-bridge/main/install.sh | bash
```

## Neu

- **Linke und rechte externe Spule getrennt (X2D, H2D).** Bisher landete alles, was von einer
  externen Spule gedruckt wurde, auf dem einen Lagerort „Externe Spule“. Die Bridge erkennt jetzt,
  von welcher der beiden Spulen ein Doppeldüsen-Drucker druckt, und meldet das an Flownt: live
  (die aktive Spule wird auf der Druckerkarte hervorgehoben) und in der Materialbuchung am Ende
  des Drucks. Flownt legt dafür beim ersten Druck von der rechten Spule den Lagerort
  „Externe Spule rechts“ an und benennt den vorhandenen in „Externe Spule links“ um, sofern er
  noch den Standardnamen trägt. Einzeldüsen-Drucker (X1C, P1, A1) ändern sich nicht.
  Grundlage sind zwei Testdrucke an einem X2D von Newmatik (danke an Jeremy, Issue #2); die
  technische Zuordnung steht in [BAMBU_LAN.md](BAMBU_LAN.md).
- **Statusseite der Bridge** zeigt bei Doppeldüsen-Druckern „Externe Spule links/rechts“ statt
  nur „Externe Spule“.
- **Installer (Raspberry Pi und Linux-Server mit `sudo`), unabhängig von diesem Release:**
  installiert FFmpeg für die Kamera von X1/P2/H2/X2 gleich mit (`FLOWNT_SKIP_FFMPEG=1` lässt es
  weg) und fragt einmal, ob die Bridge sich täglich nachts selbst aktualisieren soll. Das Update
  läuft nie während eines Drucks, prüft die Prüfsummen und stellt bei einem Fehlstart die vorherige
  Version wieder her. Abschalten mit `FLOWNT_AUTO_UPDATE=0`, Details in der
  [README](../README.md#automatische-updates).

## Bekannte Grenzen

- Materialzeilen aus dem **Bambu-Cloud-Verlauf** (Fallback, wenn die Druckdatei nicht mehr lesbar
  ist) tragen kein links/rechts und buchen weiter auf die linke bzw. einzige externe Spule.
- Bei Doppeldüsen-Druckern meldet der Drucker in `vir_slot` nur die Einstellung der externen Spule,
  nicht ob eine Spule hängt; die Bridge zeigt deshalb für externe Spulen weiter keine Live-Farbe
  oder Restmenge.

## Technisch

- Contract 5: `ams_active_extruder` (0 = links, 1 = rechts) neben `ams_active_slot` 254;
  `SlotRef.extruder` wird jetzt gesetzt. Bambu-Einheit 254 ist die linke, 255 die rechte externe
  Spule; die Extruder-IDs des Druckers zählen andersherum, deshalb zählt die Einheit.
- Neue Fixtures `tests/fixtures/bambu/x2d/running-external-{left,right}.json`.
- Braucht Flownt ab v0.117 (Migration `migration_external_spool_2.sql`); ältere Flownt-Stände
  ignorieren die neuen Felder und buchen wie bisher auf die eine externe Spule.

Dateien dieses Releases: `flownt-bridge-macos-arm64`, `flownt-bridge-macos-x64`, `flownt-bridge-win-x64.exe`, `flownt-bridge-linux-arm64`, `flownt-bridge-linux-x64`, `SHA256SUMS`.
