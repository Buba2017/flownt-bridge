import express from 'express';
import https from 'https';
import http from 'http';
import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import {
  loadMultiConfig, saveMultiConfig,
  PrinterConfig, BridgeLang, BridgeRole, newPrinterId, needsAccessCode,
} from './config.js';
import {
  cloudLogin, cloudLoginWithEmailCode, cloudLoginWithTfa, fetchBoundDevices,
  type CloudLoginStep, type CloudDevice,
} from './bambu-cloud.js';
import { Adapter, PrinterCommand, PrinterSnapshot } from './adapters/types.js';
import { getEventLog } from './events.js';
import { BRIDGE_VERSION } from './version.js';
import { linkStatus } from './link/sync.js';
import { CameraRelay } from './camera/relay.js';
import { registerCameraRoutes } from './camera/routes.js';
import {
  AdminAuth, CSRF_FIELD, bearerToken, hostName, hostPolicy, isLoopbackAddress, isLoopbackBind, publicHostName,
  isSameOriginRequest, newSecret, normalizeOriginEntry, originPolicy, safeEqual,
} from './http-auth.js';
import { createLogger } from './logger.js';
import { buildDiagnosticsZip, healthReport, knownSecrets, redactText, setBindFallback } from './diagnostics.js';
import { getOutbox, type Outbox } from './outbox.js';

const log = createLogger('server');
const PORT = Number(process.env.FLOWNT_BRIDGE_PORT) || 7432;

/** One listener of the web server. */
export interface BindTarget {
  host: string;
  /** IPv6-only socket (no IPv4 mapping), so it can sit next to the IPv4 wildcard on the same port. */
  ipv6Only?: boolean;
  /** May fail (e.g. IPv6 disabled on the system) without stopping the bridge. */
  optional?: boolean;
}

const LOOPBACK_TARGETS: readonly BindTarget[] = [{ host: '127.0.0.1' }, { host: '::1', optional: true }];
/**
 * "All interfaces": IPv4 wildcard plus an IPv6-only wildcard. A `.local` or `.fritz.box`
 * name resolves to the IPv6 addresses of the Pi as well, and Chrome does not fall back to
 * IPv4 when the IPv6 connection is refused (ERR_ADDRESS_UNREACHABLE) — an IPv4-only bind
 * made http://<name>:7432 unreachable from browsers in dual-stack home networks.
 */
const ALL_INTERFACES_TARGETS: readonly BindTarget[] = [{ host: '0.0.0.0' }, { host: '::', ipv6Only: true, optional: true }];

export interface BindPlan {
  targets: BindTarget[];
  /** FLOWNT_BRIDGE_HOST asked for network exposure without an admin password: bound to loopback instead. */
  fallback: boolean;
  /** The host that was ignored (only with `fallback`). */
  ignoredHost?: string;
}

/**
 * Bind address from FLOWNT_BRIDGE_HOST. Unset = loopback only (127.0.0.1 and ::1), so
 * only this computer can reach the UI and API. LAN exposure (e.g. a Raspberry Pi
 * reached from other devices) must be enabled explicitly, e.g. FLOWNT_BRIDGE_HOST=0.0.0.0,
 * and only together with FLOWNT_BRIDGE_ADMIN_PASSWORD: without a password the setup UI
 * (access codes, tokens, printer commands) would be open to everyone on the network, so
 * the bridge falls back to loopback and keeps the printers running instead of either
 * exposing the UI or refusing to start.
 */
export function resolveBind(env: NodeJS.ProcessEnv = process.env): BindPlan {
  const host = env.FLOWNT_BRIDGE_HOST?.trim();
  if (!host) return { targets: LOOPBACK_TARGETS.map(t => ({ ...t })), fallback: false };
  if (!isLoopbackBind(host) && !env.FLOWNT_BRIDGE_ADMIN_PASSWORD?.trim()) {
    return { targets: LOOPBACK_TARGETS.map(t => ({ ...t })), fallback: true, ignoredHost: host };
  }
  if (host === '0.0.0.0') return { targets: ALL_INTERFACES_TARGETS.map(t => ({ ...t })), fallback: false };
  // "::" (or "[::]") is a dual-stack wildcard on its own; any other address is taken as is.
  return { targets: [{ host: host.replace(/^\[|\]$/g, '') }], fallback: false };
}

// Per-process state the HTML shell needs: the CSRF token injected into every form and
// whether the admin password (and thus a logout button) is active.
let csrfToken = newSecret();
let adminEnabled = false;

// ── Shared state ──────────────────────────────────────────────────────────────

export interface PrinterBridgeState {
  snapshot: PrinterSnapshot | null;
  lastPushAt: Date | null;
  running: boolean;
  error: string | null;
  adapter: Adapter | null;
  /** When the adapter last produced a snapshot (set by the state's snapshot setter). */
  lastSnapshotAt?: Date | null;
}

export const printerStates = new Map<string, PrinterBridgeState>();

export interface ServerCallbacks {
  onAdd(cfg: PrinterConfig): void;
  onUpdate(cfg: PrinterConfig): void;
  onDelete(id: string): void;
  /** Pair with Flownt using a one-time code; resolves to an error message or null. */
  onPair(code: string, name?: string): Promise<string | null>;
}

// ── Translations ──────────────────────────────────────────────────────────────

interface Tr {
  bridge: string; status: string; settings: string; addPrinter: string;
  editPrinter: string; myPrinters: string; printerName: string;
  printerNamePlaceholder: string; printerType: string; authToken: string;
  authTokenHint: string; prefilledFromFlownt: string; ipAddress: string; serial: string;
  serialPlaceholder: string; accessCode: string; accessCodePlaceholder: string; accessCodeHint: string;
  printerUrl: string; apiKey: string; bambuCloud: string; cloudSessionHint: string;
  save: string; cancel: string; delete: string; edit: string;
  backToStatus: string; noPrinters: string; language: string;
  printing: string; idle: string; error: string; offline: string;
  paused: string; lastUpdate: string; noEvents: string; events: string;
  bed: string; tokenRequired: string; tokenInvalid: string; bambuFieldsRequired: string;
  moonrakerUrlRequired: string; prusaFieldsRequired: string; prusaApiKeyHint: string;
  nameRequired: string; confirmDelete: string;
  smartPlug: string; smartPlugIp: string; smartPlugHint: string;
  roleQ: string; roleHint: string; roleMonitor: string; roleMonitorD: string;
  roleLabel: string; roleLabelD: string; roleBoth: string; roleBothD: string;
  changeRole: string; labelTitle: string; labelPrinterLbl: string;
  labelNone: string; labelTest: string; labelReady: string; refresh: string;
  extSpool: string; extSpoolLeft: string; extSpoolRight: string; extSpoolActive: string;
  originsTitle: string; originsHint: string; originsPattern: string; originsPlaceholder: string;
  originsInvalid: string; saveBtn: string; diagnosticsDownload: string;
  outboxTitle: string; outboxPending: string; outboxAwaiting: string; outboxRejected: string;
  outboxRejectedHint: string; outboxRedrive: string; outboxRedriven: (n: number) => string;
}

const T: Record<BridgeLang, Tr> = {
  de: {
    bridge: 'Flownt Bridge',
    status: 'Status',
    settings: 'Einstellungen',
    addPrinter: '+ Drucker',
    editPrinter: 'Drucker bearbeiten',
    myPrinters: 'Meine Drucker',
    printerName: 'Name',
    printerNamePlaceholder: 'z.B. X1C Werkstatt',
    printerType: 'Drucker-Typ',
    authToken: 'Flownt Auth-Token',
    authTokenHint: 'In Flownt → Drucker bearbeiten → Bridge → Token kopieren',
    prefilledFromFlownt: '✓ Von Flownt vorausgefüllt — nur noch den Access Code bzw. API Key eintragen und speichern.',
    ipAddress: 'IP-Adresse',
    serial: 'Seriennummer',
    serialPlaceholder: '00M09A123456789',
    accessCode: 'Access Code',
    accessCodePlaceholder: '8-stelliger Code',
    accessCodeHint: 'Alle drei Werte auf dem Druckerdisplay unter Einstellungen → Netzwerk.',
    printerUrl: 'Drucker-URL',
    apiKey: 'API-Key (optional)',
    bambuCloud: 'Bambu Cloud',
    cloudSessionHint: 'Der Cloud-Auftragsverlauf (Materialverbrauch bei nicht lesbarer Druckdatei) kommt über die Kopplung aus Flownt: dort unter „Drucker & Geräte“ → „Mit Bambu Lab anmelden“. Hier werden keine Bambu-Zugangsdaten mehr eingetragen oder gespeichert.',
    save: 'Speichern & Verbinden',
    cancel: 'Abbrechen',
    delete: 'Löschen',
    edit: 'Bearbeiten',
    backToStatus: '← Status',
    noPrinters: 'Noch keine Drucker konfiguriert.',
    language: 'Sprache',
    printing: 'Druckt',
    idle: 'Bereit',
    error: 'Fehler',
    offline: 'Offline',
    paused: 'Pausiert',
    lastUpdate: 'Letztes Update',
    noEvents: 'Noch keine Ereignisse.',
    events: 'Ereignisse',
    bed: 'Bett',
    tokenRequired: 'Bitte Auth-Token eingeben.',
    tokenInvalid: 'Der Auth-Token hat nicht das richtige Format (erwartet: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx). Bitte in Flownt unter Drucker bearbeiten → Bridge auf „Token kopieren" klicken und hier einmal einfügen — Feld vorher komplett leeren.',
    bambuFieldsRequired: 'Bitte IP-Adresse, Seriennummer und Access Code eingeben.',
    moonrakerUrlRequired: 'Bitte Drucker-URL eingeben.',
    prusaFieldsRequired: 'Bitte Drucker-URL und API Key eingeben.',
    prusaApiKeyHint: 'IP und API Key findest du am Drucker-Display unter Einstellungen → Netzwerk → PrusaLink.',
    nameRequired: 'Bitte einen Namen eingeben.',
    confirmDelete: 'Drucker wirklich löschen?',
    smartPlug: 'Smart-Plug / Strommessung (optional)',
    smartPlugIp: 'Shelly IP-Adresse',
    smartPlugHint: 'Optional — Shelly (Gen 1/2/3) im LAN für echte Strommessung. Leer lassen, wenn keiner vorhanden.',
    roleQ: 'Was soll diese Bridge tun?',
    roleHint: 'Du kannst das jederzeit ändern.',
    roleMonitor: 'Drucker überwachen',
    roleMonitorD: 'Live-Status & automatische Drucklogs (z. B. dauerhaft auf dem Pi).',
    roleLabel: 'Etiketten drucken',
    roleLabelD: 'Lokaler Etikettendruck (Dymo & Co.) von diesem Gerät.',
    roleBoth: 'Beides',
    roleBothD: 'Überwachen und Etiketten drucken auf diesem Gerät.',
    changeRole: 'Rolle ändern',
    labelTitle: 'Etikettendruck',
    labelPrinterLbl: 'Etikettendrucker',
    labelNone: 'Kein Drucker erkannt. Ist er angeschlossen & eingeschaltet?',
    labelTest: 'Test-Druck',
    labelReady: 'Bereit für Etikettendruck aus Flownt.',
    refresh: 'Aktualisieren',
    extSpool: 'Externe Spule',
    extSpoolLeft: 'Externe Spule links',
    extSpoolRight: 'Externe Spule rechts',
    extSpoolActive: 'Aktiv — Filamentverbrauch wird der externen Spule zugeordnet.',
    originsTitle: 'Weitere Flownt-Adressen',
    originsHint: 'flownt.app ist immer erlaubt. Nutzt du eine eigene Flownt-Instanz im Browser (z. B. https://flownt.example.com), trage ihre Adresse hier ein — eine pro Zeile. Andere Webseiten können die Bridge nicht ansprechen.',
    originsPattern: 'Platzhalter: genau ein * direkt nach https://, z. B. https://*-dein-team.vercel.app für Vorschau-Deployments oder https://*.example.com für alle Subdomains. Nur https; ein Platzhalter für eine ganze Endung (https://*.com) wird abgelehnt.',
    originsPlaceholder: 'https://flownt.example.com\nhttps://*-dein-team.vercel.app',
    originsInvalid: 'Ungültige Adresse',
    saveBtn: 'Speichern',
    diagnosticsDownload: 'Diagnosepaket herunterladen (ohne Tokens & Codes)',
    outboxTitle: 'Meldungen an Flownt',
    outboxPending: 'in Zustellung',
    outboxAwaiting: 'davon warten auf Materialdaten',
    outboxRejected: 'von Flownt abgelehnt',
    outboxRejectedHint: 'Flownt hat diese Druckende-Meldungen dauerhaft abgelehnt (z. B. Token geändert, Drucker in Flownt gelöscht). Sie bleiben in der Bridge. Nach der Korrektur in Flownt erneut senden — gesendet wird mit dem aktuellen Token.',
    outboxRedrive: 'Abgelehnte Meldungen erneut senden',
    outboxRedriven: (n: number) => n === 1 ? '1 Meldung wird erneut gesendet.' : `${n} Meldungen werden erneut gesendet.`,
  },
  en: {
    bridge: 'Flownt Bridge',
    status: 'Status',
    settings: 'Settings',
    addPrinter: '+ Printer',
    editPrinter: 'Edit Printer',
    myPrinters: 'My Printers',
    printerName: 'Name',
    printerNamePlaceholder: 'e.g. X1C Workshop',
    printerType: 'Printer Type',
    authToken: 'Flownt Auth Token',
    authTokenHint: 'Open Flownt → Edit printer → Bridge Connection → Copy token',
    prefilledFromFlownt: '✓ Pre-filled from Flownt — just enter the access code / API key and save.',
    ipAddress: 'IP Address',
    serial: 'Serial Number',
    serialPlaceholder: '00M09A123456789',
    accessCode: 'Access Code',
    accessCodePlaceholder: '8-character code',
    accessCodeHint: 'Find all three values on the printer display under Settings → Network.',
    printerUrl: 'Printer URL',
    apiKey: 'API Key (optional)',
    bambuCloud: 'Bambu Cloud',
    cloudSessionHint: 'The cloud task history (material usage when the print file is unreadable) comes from Flownt through the pairing: "Printers & Devices" → "Sign in with Bambu Lab" there. No Bambu credentials are entered or stored here any more.',
    save: 'Save & Connect',
    cancel: 'Cancel',
    delete: 'Delete',
    edit: 'Edit',
    backToStatus: '← Status',
    noPrinters: 'No printers configured yet.',
    language: 'Language',
    printing: 'Printing',
    idle: 'Ready',
    error: 'Error',
    offline: 'Offline',
    paused: 'Paused',
    lastUpdate: 'Last update',
    noEvents: 'No events yet.',
    events: 'Events',
    bed: 'Bed',
    tokenRequired: 'Please enter the auth token.',
    tokenInvalid: 'The auth token has the wrong format (expected: xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx). In Flownt, open Edit printer → Bridge, click "Copy token" and paste it here once — clear the field first.',
    bambuFieldsRequired: 'Please fill in IP address, serial number and access code.',
    moonrakerUrlRequired: 'Please enter the printer URL.',
    prusaFieldsRequired: 'Please enter the printer URL and API key.',
    prusaApiKeyHint: 'Find IP and API key on the printer display under Settings → Network → PrusaLink.',
    nameRequired: 'Please enter a name.',
    confirmDelete: 'Really delete this printer?',
    smartPlug: 'Smart plug / power metering (optional)',
    smartPlugIp: 'Shelly IP address',
    smartPlugHint: 'Optional — a Shelly (Gen 1/2/3) on your LAN for real power metering. Leave empty if you don\'t have one.',
    roleQ: 'What should this bridge do?',
    roleHint: 'You can change this anytime.',
    roleMonitor: 'Monitor printers',
    roleMonitorD: 'Live status & automatic print logs (e.g. always-on the Pi).',
    roleLabel: 'Print labels',
    roleLabelD: 'Local label printing (Dymo etc.) from this device.',
    roleBoth: 'Both',
    roleBothD: 'Monitor and print labels on this device.',
    changeRole: 'Change role',
    labelTitle: 'Label printing',
    labelPrinterLbl: 'Label printer',
    labelNone: 'No printer detected. Is it connected & powered on?',
    labelTest: 'Test print',
    labelReady: 'Ready for label printing from Flownt.',
    refresh: 'Refresh',
    extSpool: 'External spool',
    extSpoolLeft: 'External spool left',
    extSpoolRight: 'External spool right',
    extSpoolActive: 'Active — filament usage will be booked to the external spool.',
    originsTitle: 'Additional Flownt addresses',
    originsHint: 'flownt.app is always allowed. If you use your own Flownt instance in the browser (e.g. https://flownt.example.com), enter its address here — one per line. Other websites cannot talk to the bridge.',
    originsPattern: 'Placeholder: exactly one * right after https://, e.g. https://*-your-team.vercel.app for preview deployments or https://*.example.com for all subdomains. https only; a placeholder for a whole ending (https://*.com) is refused.',
    originsPlaceholder: 'https://flownt.example.com\nhttps://*-your-team.vercel.app',
    originsInvalid: 'Invalid address',
    saveBtn: 'Save',
    diagnosticsDownload: 'Download diagnostics (no tokens or codes)',
    outboxTitle: 'Reports to Flownt',
    outboxPending: 'being delivered',
    outboxAwaiting: 'of them waiting for material data',
    outboxRejected: 'rejected by Flownt',
    outboxRejectedHint: 'Flownt rejected these job-end reports for good (e.g. token changed, printer deleted in Flownt). They are kept in the bridge. After fixing the cause in Flownt, send them again — they go out with the current token.',
    outboxRedrive: 'Resend rejected reports',
    outboxRedriven: (n: number) => n === 1 ? '1 report is being resent.' : `${n} reports are being resent.`,
  },
} as const;

// Strings for the access-code flow (manual entry or one-off Bambu Cloud lookup).
const TA = {
  de: {
    missing: 'Access Code fehlt',
    bannerTitle: (n: number) => n === 1 ? '1 Drucker wartet auf seinen Access Code' : `${n} Drucker warten auf ihren Access Code`,
    bannerHint: 'Ohne Access Code kann sich die Bridge nicht mit dem Drucker verbinden. Wähle, wie du ihn hinterlegen möchtest:',
    viaCloud: 'Mit Bambu Cloud anmelden',
    viaManual: 'Codes manuell eingeben',
    manualTitle: 'Access Codes eingeben',
    manualHint: 'Den 8-stelligen Access Code zeigt jeder Drucker am Display unter Einstellungen → Netzwerk (bzw. WLAN). Leere Felder bleiben unverändert.',
    saveCodes: 'Codes speichern & verbinden',
    cloudTitle: 'Access Codes aus der Bambu Cloud',
    cloudHint: 'Die Bridge meldet sich einmalig bei deinem Bambu-Lab-Konto an und übernimmt die Access Codes der Drucker, deren Seriennummer übereinstimmt. Passwort und Anmelde-Token werden nicht gespeichert — die Verbindung zu den Druckern läuft danach ausschließlich lokal im Netzwerk.',
    email: 'E-Mail des Bambu-Lab-Kontos',
    password: 'Passwort',
    signIn: 'Anmelden & Codes abrufen',
    emailCodeTitle: 'Bestätigungscode',
    emailCodeHint: 'Bambu Lab hat dir einen Code per E-Mail geschickt.',
    tfaTitle: 'Zwei-Faktor-Code',
    tfaHint: 'Gib den Code aus deiner Authenticator-App ein.',
    confirm: 'Bestätigen',
    expired: 'Die Anmeldung ist abgelaufen — bitte erneut versuchen.',
    resultTitle: 'Ergebnis',
    applied: 'Code übernommen',
    unchanged: 'unverändert',
    notInAccount: 'nicht im Bambu-Konto',
    notInBridge: 'Weitere Drucker in deinem Bambu-Konto (noch nicht in dieser Bridge):',
    done: 'Fertig',
    noneMissing: 'Alle Bambu-Drucker haben einen Access Code.',
    pairTitle: 'Mit Flownt koppeln',
    pairHint: 'Erzeuge in Flownt unter „Drucker & Geräte" → „Bridge koppeln" einen Kopplungscode. Danach kommen Drucker und Access Codes automatisch aus Flownt — hier muss nichts mehr eingetragen werden.',
    pairCode: 'Kopplungscode',
    pairName: 'Name dieser Bridge (optional)',
    pairBtn: 'Koppeln',
    pairBanner: 'Diese Bridge ist noch nicht mit Flownt gekoppelt.',
    linkedAs: (n: string) => `Mit Flownt gekoppelt als „${n}"`,
    lastSync: 'letzter Abgleich',
    alreadyPaired: (n: string) => `Diese Bridge ist bereits mit Flownt gekoppelt („${n}"). Das ist nur nötig, wenn sie in Flownt entfernt wurde — ein neuer Code ersetzt die Kopplung, Drucker und Access Codes bleiben erhalten.`,
    undecryptable: (n: number) => `${n === 1 ? 'Ein Zugangscode konnte' : `${n} Zugangscodes konnten`} nicht entschlüsselt werden — Bridge in Flownt neu koppeln. Flownt hat sie für einen anderen Schlüssel dieser Bridge verschlüsselt (z. B. nach einer Neuinstallation); sie bleiben in Flownt erhalten, bis die Bridge sie lesen kann.`,
  },
  en: {
    missing: 'Access code missing',
    bannerTitle: (n: number) => n === 1 ? '1 printer is waiting for its access code' : `${n} printers are waiting for their access code`,
    bannerHint: 'Without an access code the bridge cannot connect to the printer. Choose how to provide it:',
    viaCloud: 'Sign in with Bambu Cloud',
    viaManual: 'Enter codes manually',
    manualTitle: 'Enter access codes',
    manualHint: 'Every printer shows its 8-character access code on the display under Settings → Network (or WLAN). Empty fields stay unchanged.',
    saveCodes: 'Save codes & connect',
    cloudTitle: 'Access codes from Bambu Cloud',
    cloudHint: 'The bridge signs in to your Bambu Lab account once and takes over the access codes of printers whose serial number matches. Password and sign-in token are not stored — afterwards the printers are reached purely over the local network.',
    email: 'Bambu Lab account e-mail',
    password: 'Password',
    signIn: 'Sign in & fetch codes',
    emailCodeTitle: 'Verification code',
    emailCodeHint: 'Bambu Lab has e-mailed you a code.',
    tfaTitle: 'Two-factor code',
    tfaHint: 'Enter the code from your authenticator app.',
    confirm: 'Confirm',
    expired: 'The sign-in has expired — please try again.',
    resultTitle: 'Result',
    applied: 'code applied',
    unchanged: 'unchanged',
    notInAccount: 'not in the Bambu account',
    notInBridge: 'More printers in your Bambu account (not in this bridge yet):',
    done: 'Done',
    noneMissing: 'All Bambu printers have an access code.',
    pairTitle: 'Pair with Flownt',
    pairHint: 'Create a pairing code in Flownt under "Printers & Devices" → "Pair bridge". After that, printers and access codes come from Flownt automatically — nothing needs to be entered here.',
    pairCode: 'Pairing code',
    pairName: 'Name of this bridge (optional)',
    pairBtn: 'Pair',
    pairBanner: 'This bridge is not paired with Flownt yet.',
    linkedAs: (n: string) => `Paired with Flownt as "${n}"`,
    lastSync: 'last sync',
    alreadyPaired: (n: string) => `This bridge is already paired with Flownt ("${n}"). Pairing again is only needed if it was removed in Flownt — a new code replaces the pairing, printers and access codes are kept.`,
    undecryptable: (n: number) => `${n === 1 ? 'An access code' : `${n} access codes`} could not be decrypted — pair the bridge again in Flownt. Flownt encrypted them for a different key of this bridge (e.g. after a reinstall); they stay in Flownt until the bridge can read them.`,
  },
} as const;
function ta() { return TA[getLang()]; }

// Pairing state: prompt to pair, or show which Flownt bridge this is.
function linkBanner(): string {
  const a = ta();
  const { link, lastSyncAt, lastSyncError, pendingRemoval, undecryptableSecrets } = linkStatus();
  if (!link) {
    return `<div class="card card-sm" style="margin-bottom:1rem;">
      <div style="font-weight:700;margin-bottom:0.35rem;">🔗 ${a.pairBanner}</div>
      <a href="/pair" class="btn">${a.pairTitle}</a></div>`;
  }
  const unreadable = undecryptableSecrets > 0
    ? `<div class="err-banner" style="max-width:960px;width:100%;">🔑 ${escAttr(a.undecryptable(undecryptableSecrets))} <a href="/pair" style="color:inherit;">${a.pairTitle} →</a></div>`
    : '';
  const when = lastSyncAt ? lastSyncAt.toLocaleTimeString(getLang() === 'de' ? 'de-DE' : 'en-GB') : '–';
  const held = pendingRemoval
    ? `<div class="err-banner" style="max-width:960px;width:100%;">⚠ ${getLang() === 'de'
      ? `Flownt meldet ${pendingRemoval.printerIds.length} Drucker als entfernt. Zum Schutz vor Fehlern bleiben sie erhalten, bis sich das über mehrere Abgleiche (≥ 5 min) bestätigt.`
      : `Flownt reports ${pendingRemoval.printerIds.length} printers as removed. To guard against errors they are kept until repeated syncs (≥ 5 min) confirm it.`}</div>`
    : '';
  return `<p class="hint" style="margin:0 0 1rem;">🔗 ${escAttr(a.linkedAs(link.name))} · ${a.lastSync}: ${when}${lastSyncError ? ` · ⚠ ${escAttr(lastSyncError)}` : ''}</p>${unreadable}${held}`;
}

function pairPage(error?: string): string {
  const a = ta();
  return simplePage(a.pairTitle, `
  <h1>${a.pairTitle}</h1>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  ${linkStatus().link ? `<div class="ok-banner">${escAttr(a.alreadyPaired(linkStatus().link!.name))}</div>` : ''}
  <p class="hint">${a.pairHint}</p>
  <form method="POST" action="/pair">
    <label>${a.pairCode}</label>
    <input name="code" placeholder="XXXXX-XXXXX" autocomplete="off" required autofocus/>
    <label>${a.pairName}</label>
    <input name="name" placeholder="z. B. Fertigung / Werkstatt"/>
    <button class="btn btn-full" type="submit" style="margin-top:0.75rem;">${a.pairBtn}</button>
  </form>`);
}

// Banner on status/setup pages when Bambu printers still lack an access code.
function accessCodeBanner(printers: PrinterConfig[]): string {
  const pending = printers.filter(needsAccessCode);
  if (pending.length === 0) return '';
  const a = ta();
  return `<div class="card card-sm" style="border-color:#ff7a2f;margin-bottom:1rem;">
    <div style="font-weight:700;margin-bottom:0.35rem;">🔑 ${a.bannerTitle(pending.length)}</div>
    <p class="hint" style="margin-bottom:0.75rem;">${a.bannerHint} ${pending.map(p => escAttr(p.name)).join(', ')}</p>
    <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
      <a href="/bambu-cloud" class="btn">${a.viaCloud}</a>
      <a href="/access-codes" class="btn btn-ghost">${a.viaManual}</a>
    </div>
  </div>`;
}

function getLang(): BridgeLang { return loadMultiConfig().language; }
function tr(): Tr { return T[getLang()]; }

// Delivery queue to Flownt on the status page: shown while something is pending or was
// rejected; rejected reports can be re-queued (POST /outbox/redrive).
function outboxCard(outbox: Outbox, redriven?: number): string {
  const t = tr();
  const s = outbox.stats();
  const done = redriven ? `<div class="ok-banner">${t.outboxRedriven(redriven)}</div>` : '';
  if (!s.pending && !s.rejected) return done;
  return `${done}<div class="card card-sm" style="margin-bottom:1rem;${s.rejected ? 'border-color:#ef444460;' : ''}">
    <div style="font-weight:700;margin-bottom:0.35rem;">📨 ${t.outboxTitle}</div>
    <div class="info-row">${s.pending} ${t.outboxPending}${s.awaitingMaterial ? ` (${s.awaitingMaterial} ${t.outboxAwaiting})` : ''} · ${s.rejected} ${t.outboxRejected}</div>
    ${s.rejected ? `<p class="hint" style="margin:0.75rem 0;">${t.outboxRejectedHint}</p>
    <form method="POST" action="/outbox/redrive"><button type="submit" class="btn">${t.outboxRedrive}</button></form>` : ''}
  </div>`;
}

// ── HTML shell ─────────────────────────────────────────────────────────────────

// Every POST form of the setup UI carries the CSRF token (checked in createApp).
function withCsrf(body: string): string {
  return body.replace(/(<form\b[^>]*\bmethod="POST"[^>]*>)/gi,
    `$1<input type="hidden" name="${CSRF_FIELD}" value="${csrfToken}"/>`);
}

function html(title: string, rawBody: string, autoRefresh = false): string {
  const lang = getLang();
  const logout = adminEnabled
    ? ` · <form method="POST" action="/logout" style="display:inline;"><button type="submit" style="background:none;border:none;color:#666;cursor:pointer;font-size:0.72rem;padding:0;">${lang === 'de' ? 'Abmelden' : 'Sign out'}</button></form>`
    : '';
  const body = withCsrf(rawBody + '\n<div class="ver-footer">Flownt Bridge v' + BRIDGE_VERSION + logout + '</div>');
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} – Flownt Bridge</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0f0f0f; color: #e5e5e5; min-height: 100vh; display: flex; flex-direction: column; align-items: center; padding: 1.5rem 1rem; gap: 1rem; }
  .topbar { width: 100%; max-width: 960px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.25rem; }
  .logo { font-size: 1.1rem; font-weight: 700; color: #ff7a2f; letter-spacing: -0.5px; }
  .topbar-right { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; }
  .card { background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 16px; padding: 1.5rem; width: 100%; max-width: 960px; }
  .card-sm { max-width: 480px; }
  .printer-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(400px, 1fr)); gap: 1rem; width: 100%; max-width: 960px; }
  h1 { font-size: 1.05rem; font-weight: 600; margin-bottom: 1rem; }
  p.hint { color: #555; font-size: 0.75rem; margin-top: -0.75rem; margin-bottom: 1rem; }
  label { display: block; font-size: 0.75rem; color: #888; margin-bottom: 0.375rem; font-weight: 500; }
  input, select { width: 100%; background: #111; border: 1px solid #333; border-radius: 8px; padding: 0.625rem 0.875rem; color: #e5e5e5; font-size: 0.9rem; margin-bottom: 1rem; outline: none; }
  input:focus, select:focus { border-color: #ff7a2f; }
  .btn { background: #ff7a2f; color: #fff; border: none; border-radius: 8px; padding: 0.5rem 1rem; font-size: 0.85rem; font-weight: 600; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; }
  .btn:hover { background: #e06820; }
  .btn-ghost { background: transparent; border: 1px solid #333; color: #999; }
  .btn-ghost:hover { border-color: #555; color: #e5e5e5; }
  .btn-danger { background: #ef444415; border: 1px solid #ef444430; color: #ef4444; }
  .btn-danger:hover { background: #ef444425; }
  .btn-full { width: 100%; justify-content: center; margin-top: 0.25rem; }
  .badge { display: inline-block; background: #ff7a2f22; color: #ff7a2f; border-radius: 6px; padding: 2px 8px; font-size: 0.72rem; font-weight: 600; }
  .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  .green { background: #10b981; } .gray { background: #444; } .red { background: #ef4444; } .yellow { background: #f59e0b; }
  .row { display: flex; gap: 1rem; }
  .row > div { flex: 1; }
  #adapter-bambu, #adapter-moonraker, #adapter-prusa { display: none; }
  .printer-header { display: flex; align-items: center; gap: 0.625rem; margin-bottom: 1rem; }
  .printer-name { font-size: 0.95rem; font-weight: 700; flex: 1; }
  .stat-box { background: #111; border-radius: 10px; padding: 0.875rem; margin-bottom: 0.75rem; }
  .info-row { font-size: 0.8rem; color: #888; margin-top: 0.35rem; }
  .section-label { font-size: 0.68rem; color: #555; text-transform: uppercase; letter-spacing: 0.08em; margin-bottom: 0.5rem; }
  .ev-list { max-height: 150px; overflow-y: auto; }
  .ev-row { display: flex; gap: 0.4rem; padding: 0.25rem 0; border-bottom: 1px solid #1c1c1c; font-size: 0.73rem; }
  .ev-row:last-child { border-bottom: none; }
  .ev-icon { flex-shrink: 0; width: 12px; }
  .ev-time { color: #444; flex-shrink: 0; white-space: nowrap; }
  .ev-msg { color: #aaa; word-break: break-word; }
  .list-row { display: flex; align-items: center; padding: 0.7rem 0; border-bottom: 1px solid #1c1c1c; gap: 0.75rem; }
  .list-row:last-child { border-bottom: none; }
  .list-name { flex: 1; font-weight: 500; font-size: 0.9rem; }
  .list-sub { font-size: 0.73rem; color: #555; margin-top: 2px; }
  .lang-wrap { display: flex; align-items: center; gap: 0.375rem; }
  .lang-wrap label { margin: 0; font-size: 0.75rem; color: #555; }
  .lang-wrap select { margin: 0; width: auto; padding: 0.3rem 0.5rem; font-size: 0.78rem; }
  hr.sep { border: none; border-top: 1px solid #222; margin: 0.875rem 0; }
  .empty { color: #333; font-size: 0.85rem; text-align: center; padding: 1.5rem 0; }
  .err-banner { color: #ef4444; background: #ef444415; border: 1px solid #ef444430; border-radius: 8px; padding: 0.625rem 0.875rem; margin-bottom: 1rem; font-size: 0.85rem; }
  .ok-banner { color: #10b981; background: #10b98115; border: 1px solid #10b98130; border-radius: 8px; padding: 0.625rem 0.875rem; margin-bottom: 1rem; font-size: 0.85rem; }
  .ver-footer { color: #444; font-size: 0.72rem; margin-top: auto; padding-top: 1rem; }
</style>
</head>
<body>
${body}
${autoRefresh ? '<script>setTimeout(() => location.replace(location.pathname), 8000);</script>' : ''}
</body>
</html>`;
}

// ── Language selector ──────────────────────────────────────────────────────────

function langSelector(returnUrl: string): string {
  const lang = getLang();
  const t = tr();
  return `<form class="lang-wrap" method="POST" action="/language">
    <input type="hidden" name="returnUrl" value="${escAttr(returnUrl)}"/>
    <label>${t.language}:</label>
    <select name="lang" onchange="this.form.submit()">
      <option value="de" ${lang === 'de' ? 'selected' : ''}>Deutsch</option>
      <option value="en" ${lang === 'en' ? 'selected' : ''}>English</option>
    </select>
  </form>`;
}

// ── Role selection + label dashboard (Phase 2) ──────────────────────────────────

function escAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Erkannte System-Drucker auflisten (CUPS auf macOS/Linux, Get-Printer auf Windows).
function listSystemPrinters(): Promise<string[]> {
  return new Promise((resolve) => {
    const parse = (out: string) => resolve([...new Set(out.split('\n').map(s => s.trim()).filter(Boolean))]);
    if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'],
        (err, stdout) => parse(err ? '' : stdout));
    } else {
      execFile('lpstat', ['-e'], (err, stdout) => parse(err ? '' : stdout));
    }
  });
}

function rolePage(): string {
  const t = tr();
  const opt = (role: string, title: string, desc: string) => `
    <form method="POST" action="/role" style="margin-bottom:0.75rem;">
      <input type="hidden" name="role" value="${role}"/>
      <button type="submit" class="btn btn-ghost btn-full" style="flex-direction:column;align-items:flex-start;padding:1rem;gap:0.25rem;text-align:left;">
        <span style="font-weight:700;color:#e5e5e5;font-size:0.95rem;">${title}</span>
        <span style="font-size:0.78rem;color:#888;">${desc}</span>
      </button>
    </form>`;
  return html(t.roleQ, `
    <div class="topbar"><span class="logo">Flownt Bridge</span>${langSelector('/role')}</div>
    <div class="card card-sm">
      <h1>${t.roleQ}</h1>
      <p class="hint">${t.roleHint}</p>
      ${opt('monitor', t.roleMonitor, t.roleMonitorD)}
      ${opt('label', t.roleLabel, t.roleLabelD)}
      ${opt('both', t.roleBoth, t.roleBothD)}
    </div>`);
}

function labelPage(printers: string[], saved = false): string {
  const t = tr();
  const cfg = loadMultiConfig();
  const sel = cfg.labelPrinter ?? '';
  const saveTxt = getLang() === 'de' ? 'Speichern' : 'Save';
  const body = `
    <div class="topbar">
      <span class="logo">Flownt Bridge</span>
      <div class="topbar-right">
        <a href="/role" class="btn btn-ghost">${t.changeRole}</a>
        ${langSelector('/label')}
      </div>
    </div>
    <div class="card card-sm">
      <h1>${t.labelTitle}</h1>
      ${saved ? `<span class="badge" style="margin-bottom:1rem;">✓</span>` : ''}
      ${printers.length === 0
        ? `<p class="empty">${t.labelNone}</p><a href="/label" class="btn btn-ghost btn-full">${t.refresh}</a>`
        : `<form method="POST" action="/label">
             <label>${t.labelPrinterLbl}</label>
             <select name="labelPrinter">
               ${printers.map(p => `<option value="${escAttr(p)}" ${p === sel ? 'selected' : ''}>${escAttr(p)}</option>`).join('')}
             </select>
             <button type="submit" class="btn btn-full">${saveTxt}</button>
           </form>
           <hr class="sep"/>
           <form method="POST" action="/label/test">
             <input type="hidden" name="printer" value="${escAttr(sel)}"/>
             <button type="submit" class="btn btn-ghost btn-full" ${sel ? '' : 'disabled'}>${t.labelTest}</button>
           </form>
           <p class="hint" style="margin-top:1rem;margin-bottom:0;">${t.labelReady}</p>`}
    </div>`;
  return html(t.labelTitle, body);
}

// ── Status page ────────────────────────────────────────────────────────────────

/** Colour of a printer's status dot (status page and printer list). */
function statusDot(state: PrinterBridgeState | undefined): string {
  const status = state?.running ? state.snapshot?.status : undefined;
  return status === 'printing' || status === 'idle' ? 'green'
    : status === 'paused' ? 'yellow'
    : status === 'error' ? 'red' : 'gray';
}

function statusPage(outbox: Outbox, redriven?: number): string {
  const cfg = loadMultiConfig();
  const t = tr();

  const cards = cfg.printers.map(printer => {
    const state   = printerStates.get(printer.id);
    const snap    = state?.snapshot ?? null;
    const running = state?.running ?? false;

    const dotClass = statusDot(state);

    const statusLabel =
      needsAccessCode(printer)     ? ta().missing :
      !running                     ? t.offline  :
      snap?.status === 'printing'  ? t.printing :
      snap?.status === 'paused'    ? t.paused   :
      snap?.status === 'error'     ? t.error    :
      snap?.status === 'idle'      ? t.idle     : t.offline;

    const lastPush = state?.lastPushAt
      ? state.lastPushAt.toLocaleTimeString(cfg.language === 'de' ? 'de-DE' : 'en-GB')
      : '–';

    const adapterLabel = printer.adapterType === 'bambu' ? 'Bambu Lab' : printer.adapterType === 'prusa' ? 'Prusa Link' : 'Moonraker';

    // ETA
    let etaStr = '';
    if (snap?.etaSec != null && snap.etaSec > 0) {
      const h = Math.floor(snap.etaSec / 3600);
      const m = Math.floor((snap.etaSec % 3600) / 60);
      etaStr = ` · ⏱ ${h > 0 ? `${h}h ${m}m` : `${m}m`}`;
    }

    // AMS slots grouped by unit
    let amsHtml = '';
    const slots    = snap?.amsSlots ?? [];
    const humidity = snap?.amsHumidity ?? [];
    if (slots.length > 0) {
      const unitMap = new Map<number, typeof slots>();
      for (const sl of slots) {
        if (!unitMap.has(sl.ams_unit)) unitMap.set(sl.ams_unit, []);
        unitMap.get(sl.ams_unit)!.push(sl);
      }
      const unitRows = [...unitMap.entries()].sort(([a], [b]) => a - b).map(([unitIdx, unitSlots]) => {
        const hum = humidity.find(h => h.ams_unit === unitIdx);
        const humStr = hum ? `<span style="font-size:0.68rem;color:#555;">💧 ${hum.humidity}/5 · ${hum.temp.toFixed(0)}°C</span>` : '';
        const slotDivs = unitSlots.map(sl => {
          const globalIdx = sl.ams_unit * 4 + sl.slot;
          const isActive  = snap?.activeMqttSlot === globalIdx;
          const ring      = isActive ? 'box-shadow:0 0 0 2px #ff7a2f;' : '';
          return `<div style="text-align:center;flex:1;min-width:0;">
            <div style="width:30px;height:30px;border-radius:50%;background:${escAttr(sl.color)};margin:0 auto 3px;${ring}border:1.5px solid rgba(128,128,128,0.5);"></div>
            <div style="font-size:0.63rem;color:#888;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escAttr(sl.material || '–')}</div>
            <div style="font-size:0.63rem;color:#555;">${sl.remain ?? 0}%</div>
          </div>`;
        }).join('');
        return `<div style="margin-bottom:${unitMap.size > 1 ? '0.75rem' : '0'};">
          ${(unitMap.size > 1 || humStr) ? `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.4rem;">
            ${unitMap.size > 1 ? `<span style="font-size:0.68rem;color:#444;">AMS ${unitIdx + 1}</span>` : '<span></span>'}
            ${humStr}
          </div>` : ''}
          <div style="display:flex;gap:0.625rem;">${slotDivs}</div>
        </div>`;
      }).join('');
      amsHtml = `<div class="stat-box" style="margin-bottom:0.75rem;">
        <div class="section-label">AMS</div>
        ${unitRows}
      </div>`;
    }

    // Aktive externe Spule (254) sichtbar machen — der Verbrauch des laufenden/nächsten
    // Drucks würde der externen Spule zugeordnet, nicht einem AMS-Slot.
    if (snap?.activeMqttSlot === 254) {
      const extLabel = snap.activeExternalExtruder === 0 ? t.extSpoolLeft : snap.activeExternalExtruder === 1 ? t.extSpoolRight : t.extSpool;
      amsHtml += `<div class="stat-box" style="margin-bottom:0.75rem;">
        <div class="section-label">${extLabel}</div>
        <div style="display:flex;align-items:center;gap:0.5rem;">
          <div style="width:16px;height:16px;border-radius:50%;background:#888;box-shadow:0 0 0 2px #ff7a2f;border:1.5px solid rgba(128,128,128,0.5);"></div>
          <span style="font-size:0.78rem;">${t.extSpoolActive}</span>
        </div>
      </div>`;
    }

    // Event log (last 8)
    const evLog = getEventLog(printer.id);
    const evRows = evLog.length === 0
      ? `<div style="color:#333;font-size:0.78rem;padding:0.25rem 0;">${t.noEvents}</div>`
      : evLog.slice(0, 8).map(ev => {
          const icon  = ev.type === 'success' ? '✓' : ev.type === 'warn' ? '⚠' : 'ℹ';
          const color = ev.type === 'success' ? '#10b981' : ev.type === 'warn' ? '#f59e0b' : '#6b7280';
          const time  = ev.ts.toLocaleTimeString(cfg.language === 'de' ? 'de-DE' : 'en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          return `<div class="ev-row">
            <span class="ev-icon" style="color:${color};">${icon}</span>
            <span class="ev-time">${time}</span>
            <span class="ev-msg">${escAttr(ev.msg)}</span>
          </div>`;
        }).join('');

    const errHtml = state?.error
      ? `<div style="color:#ef4444;font-size:0.75rem;margin-bottom:0.5rem;">⚠ ${escAttr(state.error.slice(0, 80))}</div>`
      : '';

    return `<div class="card">
      <div class="printer-header">
        <span class="dot ${dotClass}"></span>
        <span class="printer-name">${escAttr(printer.name)}</span>
        <span class="badge">${adapterLabel}</span>
        <a href="/setup/${printer.id}" class="btn btn-ghost" style="padding:0.3rem 0.625rem;font-size:0.78rem;">${t.edit}</a>
      </div>
      <div class="stat-box">
        <div style="font-size:1.1rem;font-weight:700;">${statusLabel}</div>
        ${snap?.printFile ? `<div class="info-row">📄 ${escAttr(snap.printFile)}${snap.progressPct != null ? ` · ${snap.progressPct}%` : ''}${etaStr}</div>` : ''}
        ${snap?.tempHotend != null ? `<div class="info-row">🌡 ${snap.tempHotend}°C${snap.tempBed != null ? ` · ${t.bed} ${snap.tempBed}°C` : ''}</div>` : ''}
      </div>
      ${amsHtml}
      ${errHtml}
      <div style="font-size:0.73rem;color:#555;margin-bottom:0.625rem;">${t.lastUpdate}: ${lastPush}</div>
      <div class="section-label">${t.events}</div>
      <div class="ev-list">${evRows}</div>
    </div>`;
  }).join('');

  return html(t.status, `
<div class="topbar">
  <span class="logo">⬡ ${t.bridge}</span>
  <div class="topbar-right">
    ${langSelector('/')}
    <a href="/setup" class="btn btn-ghost">${t.settings}</a>
    <a href="/setup/new" class="btn">${t.addPrinter}</a>
  </div>
</div>
${linkBanner()}
${accessCodeBanner(cfg.printers)}
${outboxCard(outbox, redriven)}
<div class="printer-grid">${cards}</div>`, true);
}

// ── Setup list page ────────────────────────────────────────────────────────────

function setupListPage(): string {
  const cfg = loadMultiConfig();
  const t = tr();

  const rows = cfg.printers.length === 0
    ? `<div class="empty">${t.noPrinters}</div>`
    : cfg.printers.map(p => {
        const adapterLabel = p.adapterType === 'bambu' ? 'Bambu Lab' : p.adapterType === 'prusa' ? 'Prusa Link' : 'Moonraker';
        const state = printerStates.get(p.id);
        const dotClass = statusDot(state);
        return `<div class="list-row">
          <span class="dot ${dotClass}"></span>
          <div style="flex:1;">
            <div class="list-name">${escAttr(p.name)}</div>
            <div class="list-sub">${adapterLabel} · ${escAttr(p.adapterUrl || '–')}</div>
          </div>
          <div style="display:flex;gap:0.375rem;">
            <a href="/setup/${p.id}" class="btn btn-ghost" style="padding:0.3rem 0.625rem;font-size:0.78rem;">${t.edit}</a>
            <form method="POST" action="/setup/${p.id}/delete" onsubmit="return confirm('${t.confirmDelete}')">
              <button type="submit" class="btn btn-danger" style="padding:0.3rem 0.625rem;font-size:0.78rem;">${t.delete}</button>
            </form>
          </div>
        </div>`;
      }).join('');

  return html(t.settings, `
<div class="topbar">
  <span class="logo">⬡ ${t.bridge}</span>
  <div class="topbar-right">
    ${langSelector('/setup')}
    <a href="/role" class="btn btn-ghost">${t.changeRole}</a>
    ${cfg.printers.length > 0 ? `<a href="/" class="btn btn-ghost">${t.backToStatus}</a>` : ''}
  </div>
</div>
${accessCodeBanner(cfg.printers)}
<div class="card card-sm">
  <h1>${t.myPrinters}</h1>
  ${rows}
  <div style="margin-top:1rem;">
    <a href="/setup/new" class="btn btn-full">${t.addPrinter}</a>
  </div>
</div>
${originsCard(cfg.allowedOrigins ?? [])}`);
}

// Extra Flownt web addresses (e.g. a self-hosted instance) that may use label printing,
// printer commands and the camera through this bridge.
function originsCard(origins: string[], error?: string): string {
  const t = tr();
  return `<div class="card card-sm">
  <h1>${t.originsTitle}</h1>
  <p class="hint">${t.originsHint}</p>
  <p class="hint">${t.originsPattern}</p>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  <form method="POST" action="/settings/origins">
    <textarea name="origins" rows="3" style="width:100%;background:#111;border:1px solid #333;border-radius:8px;padding:0.625rem 0.875rem;color:#e5e5e5;font-size:0.85rem;margin-bottom:0.75rem;" placeholder="${escAttr(t.originsPlaceholder)}">${escAttr(origins.join('\n'))}</textarea>
    <button class="btn btn-full" type="submit">${t.saveBtn}</button>
  </form>
  <hr class="sep"/>
  <a href="/diagnostics.zip" class="btn btn-ghost btn-full">${t.diagnosticsDownload}</a>
</div>`;
}

function loginPage(next: string, error?: string): string {
  const de = getLang() === 'de';
  return html(de ? 'Anmelden' : 'Sign in', `
<div class="topbar"><span class="logo">⬡ Flownt Bridge</span></div>
<div class="card card-sm">
  <h1>${de ? 'Anmelden' : 'Sign in'}</h1>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  <form method="POST" action="/login">
    <input type="hidden" name="next" value="${escAttr(next)}"/>
    <label>${de ? 'Admin-Passwort der Bridge' : 'Bridge admin password'}</label>
    <input name="password" type="password" autocomplete="current-password" required autofocus/>
    <button class="btn btn-full" type="submit">${de ? 'Anmelden' : 'Sign in'}</button>
  </form>
</div>`);
}

function securityErrorPage(): string {
  const de = getLang() === 'de';
  return simplePage(de ? 'Sicherheitsprüfung' : 'Security check', `
  <h1>${de ? 'Sicherheitsprüfung fehlgeschlagen' : 'Security check failed'}</h1>
  <p class="hint" style="margin-top:0;">${de
    ? 'Die Anfrage kam nicht von dieser Bridge-Oberfläche oder die Seite ist veraltet (z. B. nach einem Neustart der Bridge). Bitte die Seite neu laden und erneut versuchen.'
    : 'The request did not come from this bridge UI or the page is outdated (e.g. after the bridge restarted). Reload the page and try again.'}</p>
  <a href="/" class="btn btn-full">OK</a>`);
}

/** Only same-origin paths ("/x", never "//host" or "/\\host") for redirects. */
function safePath(p: string | undefined): string {
  return p && /^\/(?![/\\])/.test(p) ? p : '/';
}

// ── Add / Edit form ────────────────────────────────────────────────────────────

// Vorbefüllung per Deep-Link aus Flownt („In Bridge öffnen"): Name/Token/Adapter/IP/Serial
// kommen als Query-Parameter. Der Access Code bleibt bewusst leer (Secret nur lokal).
// Vorbefüllung reflektiert URL-Parameter in HTML → alle Werte über das bestehende
// escAttr() (Reflected-XSS-Schutz). Der Access Code bleibt bewusst leer (Secret nur lokal).
export interface FormPrefill { token?: string; name?: string; adapter?: string; url?: string; serial?: string; }

function printerFormPage(printer?: PrinterConfig, error?: string, prefill?: FormPrefill): string {
  const t = tr();
  const cfg = loadMultiConfig();
  const isEdit  = !!printer;
  const title   = isEdit ? t.editPrinter : t.addPrinter;
  const action  = isEdit ? `/setup/${printer!.id}` : '/setup/new';
  // Aktiver Adapter: bestehender Drucker → sonst Vorbefüllung → sonst Bambu.
  const adapter = printer?.adapterType ?? (prefill?.adapter as PrinterConfig['adapterType'] | undefined) ?? 'bambu';
  const isBambu = adapter === 'bambu';
  // Feldwerte: bestehender Drucker gewinnt; sonst Vorbefüllung (nur passend zum Adapter).
  const vName   = escAttr(printer?.name ?? prefill?.name ?? '');
  // Stored secrets are never rendered back: the fields stay empty with a "set" marker
  // and an empty submission keeps the stored value (see parseForm). Only a token that
  // arrives with Flownt's deep link (the user's own URL) is prefilled.
  const vToken  = printer ? '' : escAttr(prefill?.token ?? '');
  const keepHint = getLang() === 'de' ? '•••• gespeichert – leer lassen = unverändert' : '•••• set – leave empty to keep';
  const ph = (stored: string | undefined, fallback: string) => escAttr(stored?.trim() ? keepHint : fallback);
  const vBambuUrl    = escAttr(printer?.adapterType === 'bambu' ? printer.adapterUrl : (!printer && isBambu ? prefill?.url ?? '' : ''));
  const vBambuSerial = escAttr(printer?.adapterType === 'bambu' ? printer.adapterSerial : (!printer && isBambu ? prefill?.serial ?? '' : ''));
  const vMoonUrl = escAttr(printer?.adapterType === 'moonraker' ? printer.adapterUrl : (!printer && adapter === 'moonraker' ? prefill?.url ?? '' : ''));
  const vPrusaUrl = escAttr(printer?.adapterType === 'prusa' ? printer.adapterUrl : (!printer && adapter === 'prusa' ? prefill?.url ?? '' : ''));
  const prefilled = !isEdit && !!(prefill?.token || prefill?.name);

  return html(title, `
<div class="topbar">
  <span class="logo">⬡ ${t.bridge}</span>
  <div class="topbar-right">
    ${langSelector(action)}
    <a href="/setup" class="btn btn-ghost">${t.cancel}</a>
  </div>
</div>
<div class="card card-sm">
  <h1>${title}</h1>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  ${prefilled ? `<div class="ok-banner">${t.prefilledFromFlownt}</div>` : ''}
  <form method="POST" action="${action}">

    <label>${t.printerName}</label>
    <input name="name" placeholder="${t.printerNamePlaceholder}" value="${vName}" required/>

    <label>${t.authToken}</label>
    <input name="token" type="password" autocomplete="off" placeholder="${ph(printer?.flowntAuthToken, 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')}" value="${vToken}"${printer?.flowntAuthToken ? '' : ' required'}/>
    <p class="hint">${t.authTokenHint}</p>

    <label>${t.printerType}</label>
    <select name="adapterType" id="adapterTypeSelect" onchange="switchAdapter(this.value)">
      <option value="bambu"      ${isBambu ? 'selected' : ''}>Bambu Lab (X1, P1, A1, H2D, …)</option>
      <option value="moonraker"  ${adapter === 'moonraker' ? 'selected' : ''}>Moonraker / Klipper</option>
      <option value="prusa"      ${adapter === 'prusa' ? 'selected' : ''}>Prusa Link (MK4, XL, MINI, Core One)</option>
    </select>

    <div id="adapter-bambu">
      <label>${t.ipAddress}</label>
      <input name="bambuUrl" placeholder="192.168.1.100" value="${vBambuUrl}"/>
      <label>${t.serial}</label>
      <input name="bambuSerial" placeholder="${t.serialPlaceholder}" value="${vBambuSerial}"/>
      <label>${t.accessCode}</label>
      <input name="bambuCode" type="password" autocomplete="off" placeholder="${ph(printer?.adapterType === 'bambu' ? printer.adapterApiKey : '', t.accessCodePlaceholder)}" value=""${prefilled ? ' autofocus' : ''}/>
      <p class="hint">${t.accessCodeHint}</p>
      <label>${t === T.de ? 'Kamera-Verbindung' : 'Camera connection'}</label>
      <select name="cameraTransport">
        <option value="auto"${!printer?.cameraTransport || printer.cameraTransport === 'auto' ? ' selected' : ''}>${t === T.de ? 'Automatisch' : 'Automatic'}</option>
        <option value="jpeg"${printer?.cameraTransport === 'jpeg' ? ' selected' : ''}>P1 / A1 (JPEG)</option>
        <option value="rtsp"${printer?.cameraTransport === 'rtsp' ? ' selected' : ''}>X1 / H2 / P2 (RTSP)</option>
      </select>
      <p class="hint">${t === T.de ? 'Die Kamera startet nur beim Ansehen in Flownt. Für RTSP wird FFmpeg auf diesem Computer benötigt. Am Drucker ggf. LAN-Liveview aktivieren; Bambu Cloud kann verbunden bleiben.' : 'The camera starts only while viewing in Flownt. RTSP requires FFmpeg on this computer. Enable LAN Liveview on the printer if needed; Bambu Cloud can stay connected.'}</p>
      <hr class="sep"/>
      <div class="section-label" style="margin-bottom:0.625rem;">${t.bambuCloud}</div>
      <p class="hint" style="margin-top:0;">${t.cloudSessionHint}</p>
    </div>

    <div id="adapter-moonraker">
      <label>${t.printerUrl}</label>
      <input name="moonrakerUrl" placeholder="http://192.168.1.100" value="${vMoonUrl}"/>
      <label>${t.apiKey}</label>
      <input name="moonrakerKey" type="password" autocomplete="off" placeholder="${ph(printer?.adapterType === 'moonraker' ? printer.adapterApiKey : '', '')}" value=""/>
    </div>

    <div id="adapter-prusa">
      <label>${t.printerUrl}</label>
      <input name="prusaUrl" placeholder="http://192.168.1.100" value="${vPrusaUrl}"/>
      <label>${t.apiKey}</label>
      <input name="prusaKey" type="password" autocomplete="off" placeholder="${ph(printer?.adapterType === 'prusa' ? printer.adapterApiKey : '', '')}" value=""${prefilled ? ' autofocus' : ''}/>
      <p class="hint">${t.prusaApiKeyHint}</p>
    </div>

    <hr class="sep"/>
    <div class="section-label" style="margin-bottom:0.625rem;">${t.smartPlug}</div>
    <label>${t.smartPlugIp}</label>
    <input name="shellyUrl" placeholder="192.168.1.50" value="${escAttr(printer?.smartPlugUrl ?? '')}"/>
    <p class="hint">${t.smartPlugHint}</p>

    <button class="btn btn-full" type="submit" style="margin-top:0.5rem;">${t.save}</button>
  </form>
</div>
<script>
  function switchAdapter(val) {
    document.getElementById('adapter-bambu').style.display     = val === 'bambu'      ? 'block' : 'none';
    document.getElementById('adapter-moonraker').style.display = val === 'moonraker'  ? 'block' : 'none';
    document.getElementById('adapter-prusa').style.display     = val === 'prusa'      ? 'block' : 'none';
  }
  switchAdapter(document.getElementById('adapterTypeSelect').value);
</script>`);
}

// ── Form parser ────────────────────────────────────────────────────────────────

export function parseForm(
  body: Record<string, string>,
  id: string,
  existing?: PrinterConfig,
): { cfg: PrinterConfig | null; error?: string } {
  const t = tr();
  const { name, adapterType, bambuUrl, bambuSerial, moonrakerUrl, prusaUrl, shellyUrl, cameraTransport } = body;
  // Secret fields are rendered empty; an empty submission keeps the stored value
  // (only for the same adapter type, so a key never moves to another printer type).
  const keep = (submitted: string | undefined, type: PrinterConfig['adapterType']) =>
    submitted?.trim() || (existing?.adapterType === type ? existing.adapterApiKey : '');
  const token = body.token?.trim() || existing?.flowntAuthToken || '';
  const bambuCode = keep(body.bambuCode, 'bambu');
  const moonrakerKey = keep(body.moonrakerKey, 'moonraker');
  const prusaKey = keep(body.prusaKey, 'prusa');
  if (!name?.trim())   return { cfg: null, error: t.nameRequired };
  if (!token?.trim())  return { cfg: null, error: t.tokenRequired };
  // Der Flownt-Auth-Token ist eine UUID (DB-Spalte uuid). Das Passwortfeld ist blind —
  // ein Doppel-Paste/Verstümmeln fiel bisher erst serverseitig als 401 auf (Live-Fall:
  // 64-Hex-Token ohne Bindestriche). Darum hier klar ablehnen statt still speichern.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token.trim()))
    return { cfg: null, error: t.tokenInvalid };
  const isBambu = adapterType === 'bambu';
  const isPrusa = adapterType === 'prusa';
  if (isBambu  && (!bambuUrl?.trim() || !bambuSerial?.trim() || !bambuCode?.trim()))
    return { cfg: null, error: t.bambuFieldsRequired };
  if (isPrusa  && (!prusaUrl?.trim() || !prusaKey?.trim()))
    return { cfg: null, error: t.prusaFieldsRequired };
  if (!isBambu && !isPrusa && !moonrakerUrl?.trim())
    return { cfg: null, error: t.moonrakerUrlRequired };

  return {
    cfg: {
      id,
      name:              name.trim(),
      flowntAuthToken:   token.trim(),
      adapterType:       isBambu ? 'bambu' : isPrusa ? 'prusa' : 'moonraker',
      adapterUrl:        isBambu ? bambuUrl.trim() : isPrusa ? prusaUrl.trim() : moonrakerUrl.trim(),
      adapterApiKey:     isBambu ? bambuCode.trim() : isPrusa ? prusaKey.trim() : (moonrakerKey ?? '').trim(),
      adapterSerial:     isBambu ? bambuSerial.trim() : '',
      pollingIntervalMs: existing?.pollingIntervalMs ?? 30_000,
      ...(isBambu ? { cameraTransport: cameraTransport === 'jpeg' || cameraTransport === 'rtsp' ? cameraTransport : 'auto' as const } : {}),
      ...(shellyUrl?.trim() ? { smartPlugType: 'shelly' as const, smartPlugUrl: shellyUrl.trim() } : {}),
      // Editing a printer assigned in Flownt keeps that link, and the Bambu Cloud session
      // Flownt delivered (not part of the form).
      ...(existing?.flowntPrinterId ? { flowntPrinterId: existing.flowntPrinterId } : {}),
      ...(existing?.managed ? { managed: true } : {}),
      ...(isBambu && existing?.bambuCloudToken ? { bambuCloudToken: existing.bambuCloudToken } : {}),
    },
  };
}

// ── Access codes: manual entry and one-off Bambu Cloud lookup ──────────────────

function simplePage(title: string, inner: string): string {
  return html(title, `
<div class="topbar">
  <span class="logo">⬡ ${tr().bridge}</span>
  <div class="topbar-right"><a href="/" class="btn btn-ghost">${tr().backToStatus}</a></div>
</div>
<div class="card card-sm">${inner}</div>`);
}

function manualCodesPage(error?: string): string {
  const a = ta();
  const pending = loadMultiConfig().printers.filter(needsAccessCode);
  if (pending.length === 0) return simplePage(a.manualTitle, `<h1>${a.manualTitle}</h1><p class="hint">${a.noneMissing}</p>`);
  const rows = pending.map(p => `
    <label>${escAttr(p.name)} <span class="hint" style="display:inline;">· ${escAttr(p.adapterUrl)} · ${escAttr(p.adapterSerial)}</span></label>
    <input name="code_${escAttr(p.id)}" type="password" autocomplete="off" placeholder="${tr().accessCodePlaceholder}"/>`).join('');
  return simplePage(a.manualTitle, `
  <h1>${a.manualTitle}</h1>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  <p class="hint">${a.manualHint}</p>
  <form method="POST" action="/access-codes">${rows}
    <button class="btn btn-full" type="submit" style="margin-top:0.75rem;">${a.saveCodes}</button>
  </form>
  <p class="hint" style="margin-top:1rem;"><a href="/bambu-cloud">${a.viaCloud} →</a></p>`);
}

// Pending multi-step cloud sign-ins (e-mail code / 2FA). In memory only, short-lived.
interface CloudPending { email: string; tfaKey?: string; expires: number; }
const cloudPending = new Map<string, CloudPending>();
const CLOUD_PENDING_TTL_MS = 10 * 60 * 1000;

function cloudLoginPage(error?: string, email = ''): string {
  const a = ta();
  return simplePage(a.cloudTitle, `
  <h1>${a.cloudTitle}</h1>
  ${error ? `<div class="err-banner">${escAttr(error)}</div>` : ''}
  <p class="hint">${a.cloudHint}</p>
  <form method="POST" action="/bambu-cloud">
    <label>${a.email}</label>
    <input name="email" type="email" autocomplete="username" value="${escAttr(email)}" required/>
    <label>${a.password}</label>
    <input name="password" type="password" autocomplete="current-password" required/>
    <button class="btn btn-full" type="submit" style="margin-top:0.75rem;">${a.signIn}</button>
  </form>
  <p class="hint" style="margin-top:1rem;"><a href="/access-codes">${a.viaManual} →</a></p>`);
}

function cloudCodePage(sessionId: string, kind: 'verifyCode' | 'tfa'): string {
  const a = ta();
  const title = kind === 'tfa' ? a.tfaTitle : a.emailCodeTitle;
  return simplePage(title, `
  <h1>${title}</h1>
  <p class="hint">${kind === 'tfa' ? a.tfaHint : a.emailCodeHint}</p>
  <form method="POST" action="/bambu-cloud/verify">
    <input type="hidden" name="session" value="${escAttr(sessionId)}"/>
    <input name="code" inputmode="numeric" autocomplete="one-time-code" required autofocus/>
    <button class="btn btn-full" type="submit" style="margin-top:0.75rem;">${a.confirm}</button>
  </form>`);
}

// Match cloud devices to configured Bambu printers by serial and take over their codes.
function applyCloudCodes(devices: CloudDevice[], onUpdate: (cfg: PrinterConfig) => void): string {
  const a = ta();
  const multi = loadMultiConfig();
  const bySerial = new Map(devices.map(d => [d.serial.toUpperCase(), d]));
  const updated: PrinterConfig[] = [];
  const rows = multi.printers.filter(p => p.adapterType === 'bambu').map(p => {
    const d = bySerial.get(p.adapterSerial.toUpperCase());
    let result: string = a.notInAccount;
    if (d?.accessCode) {
      if (d.accessCode !== p.adapterApiKey) {
        p.adapterApiKey = d.accessCode;
        updated.push(p);
        result = `✓ ${a.applied}`;
      } else {
        result = a.unchanged;
      }
    }
    return `<div class="list-row"><div style="flex:1;"><div class="list-name">${escAttr(p.name)}</div>
      <div class="list-sub">${escAttr(p.adapterSerial)}</div></div><span class="badge">${escAttr(result)}</span></div>`;
  }).join('');
  if (updated.length) {
    saveMultiConfig(multi);
    for (const p of updated) onUpdate(p);
  }
  const known = new Set(multi.printers.map(p => p.adapterSerial.toUpperCase()));
  const extra = devices.filter(d => !known.has(d.serial.toUpperCase()));
  const extraHtml = extra.length
    ? `<p class="hint" style="margin-top:1rem;">${a.notInBridge}</p>` + extra.map(d =>
        `<div class="list-sub">${escAttr(d.name)} · ${escAttr(d.model)} · ${escAttr(d.serial)}</div>`).join('')
    : '';
  return simplePage(a.resultTitle, `<h1>${a.resultTitle}</h1>${rows}${extraHtml}
    <a href="/" class="btn btn-full" style="margin-top:1rem;">${a.done}</a>`);
}

// ── Dymo Connect proxy ─────────────────────────────────────────────────────────

function callDymoConnect(body: string): Promise<string> {
  const candidates: Array<{ mod: typeof https | typeof http; port: number; proto: string }> = [
    { mod: http,  port: 41951, proto: 'http'  },
    { mod: https, port: 41951, proto: 'https' },
    { mod: http,  port: 41952, proto: 'http'  },
  ];
  const tryNext = (i: number): Promise<string> => {
    if (i >= candidates.length) return Promise.reject(new Error('Dymo Connect nicht erreichbar'));
    const { mod, port, proto } = candidates[i];
    return new Promise<string>((resolve, reject) => {
      const options = {
        hostname: 'localhost', port,
        path: '/DYMO/DLS/Printing/PrintLabel',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(body),
        },
        rejectUnauthorized: false,
      };
      const req = mod.request(options, (res) => {
        let data = '';
        res.on('data', (chunk: Buffer) => { data += chunk.toString(); });
        res.on('end', () => { console.log(`[dymo] ${proto}:${port} → "${data.trim()}"`); resolve(data); });
      });
      req.on('error', () => tryNext(i + 1).then(resolve, reject));
      req.write(body);
      req.end();
    });
  };
  return tryNext(0);
}

// ── Express server ─────────────────────────────────────────────────────────────

export interface AppOptions {
  /** Setup-UI password (FLOWNT_BRIDGE_ADMIN_PASSWORD); unset = no login. */
  adminPassword?: string;
  port?: number;
  /** FLOWNT_BRIDGE_HOST was ignored for lack of a password (shown in /healthz as bind_fallback). */
  bindFallback?: boolean;
  /** Override for tests; defaults to the camera relay used in production. */
  cameraRelay?: CameraRelay;
  /** Override for tests; defaults to the bridge's shared outbox. */
  outbox?: Outbox;
}

/** The local printer whose Flownt token matches (constant-time), if any. */
function printerByToken(token: string | null): PrinterConfig | undefined {
  if (!token) return undefined;
  const supplied = token.toLowerCase();
  let match: PrinterConfig | undefined;
  // Compare against every printer (no early exit) to keep timing independent of position.
  for (const p of loadMultiConfig().printers) {
    if (p.flowntAuthToken && safeEqual(p.flowntAuthToken.toLowerCase(), supplied) && !match) match = p;
  }
  return match;
}

// Paths the Flownt web app calls from the browser. They have their own CORS + token
// checks and never see the setup-UI login or CSRF guard.
const API_PATHS = new Set(['/api/version', '/printer/command', '/dymo/print', '/healthz']);

export function createApp(callbacks: ServerCallbacks, options: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  const admin = new AdminAuth(
    options.adminPassword || undefined, options.port ?? PORT, undefined, t => !!printerByToken(t),
  );
  adminEnabled = admin.enabled;
  setBindFallback(!!options.bindFallback);
  csrfToken = newSecret();
  const isAllowedOrigin = originPolicy(() => loadMultiConfig().allowedOrigins ?? []);
  const isAllowedHost = hostPolicy();
  const cameraRelay = options.cameraRelay ?? new CameraRelay();
  const outbox = options.outbox ?? getOutbox();

  // DNS-rebinding defence: a page on an attacker's domain that resolves to this machine
  // must not be able to read the UI. The camera is exempt: it is token-protected and may
  // be served through a tunnel under a public name.
  app.use((req, res, next) => {
    if (req.path.startsWith('/camera/') || isAllowedHost(req.headers.host)) return next();
    const name = hostName(req.headers.host);
    log.warn(`Rejected request for unknown host "${req.headers.host ?? ''}" (${req.method} ${req.path})`);
    // The exact line to put in the environment; only a plain host name is echoed back.
    const suggestion = name && /^[a-z0-9.-]+$/.test(name) ? `FLOWNT_BRIDGE_ALLOWED_HOSTS=${name}` : 'FLOWNT_BRIDGE_ALLOWED_HOSTS=<name>';
    res.status(403).type('text/plain').send(name && name === publicHostName()
      ? 'Under FLOWNT_PUBLIC_URL the bridge serves /camera/ only. Forward only /camera/ through the tunnel.'
      : `Host not allowed. If you reach the bridge under this name on purpose, set ${suggestion} (comma-separated for several names) and restart the bridge.`);
  });

  app.use(express.urlencoded({ extended: true, limit: '200kb' }));
  app.use(express.json({ limit: '10mb' }));

  registerCameraRoutes(app, {
    printers: () => loadMultiConfig().printers,
    reportedUrl: id => printerStates.get(id)?.adapter?.getCameraRtspUrl?.(),
    relay: cameraRelay,
    isAllowedOrigin,
  });

  // CORS for the browser API: only allowed origins get CORS (and Private Network
  // Access) headers; any other Origin is refused before the handler runs.
  const apiCors = (methods: string): express.RequestHandler => (req, res, next) => {
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!isAllowedOrigin(origin)) {
        log.warn(`Refused ${req.method} ${req.originalUrl} from origin ${origin} (not allowed; see FLOWNT_ALLOWED_ORIGINS)`);
        return res.status(403).json({ ok: false, code: 'origin_not_allowed', error: 'Origin not allowed' });
      }
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Methods', methods);
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
    }
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  };

  // ── Version probe (Flownt checks whether a bridge runs on this computer) ────

  app.use('/api/version', apiCors('GET, OPTIONS'));
  // command_auth tells the app that /printer/command expects the printer token.
  app.get('/api/version', (_req, res) => res.json({ version: BRIDGE_VERSION, command_auth: 'bearer' }));

  // ── Dymo proxy ─────────────────────────────────────────────────────────────
  // Label printing is not tied to a printer, and a label-only bridge has no Flownt
  // token the app could send. A browser call from this computer with an allowed Origin
  // is therefore enough; everything else (other machines, scripts without Origin)
  // needs `Authorization: Bearer <token of any printer on this bridge>`.

  app.use('/dymo/print', apiCors('POST, OPTIONS'));
  app.post('/dymo/print', async (req, res) => {
    const token = bearerToken(req);
    const fromLocalBrowser = req.headers.origin !== undefined && isLoopbackAddress(req.socket.remoteAddress);
    if (token ? !printerByToken(token) : !fromLocalBrowser) {
      return res.status(401).json({ ok: false, code: 'unauthorized', error: 'Bridge token required' });
    }
    const { printerName, labelXml, pngBase64, widthMm, heightMm } = req.body as {
      printerName?: string; labelXml?: string;
      pngBase64?: string; widthMm?: number; heightMm?: number;
    };
    if (!printerName || !labelXml) {
      return res.status(400).json({ ok: false, error: 'printerName and labelXml are required' });
    }
    try {
      const body = new URLSearchParams({
        printerName, printParamsXml: '', labelXml,
        labelSetXml: '<LabelSet><LabelSetRecord/></LabelSet>',
      }).toString();
      const result = await callDymoConnect(body);
      const norm = result.trim().toLowerCase();
      if (!norm || norm === 'true') return res.json({ ok: true });
      if (norm.includes('error') || norm.includes('exception')) return res.json({ ok: false, error: `Dymo: ${result.slice(0, 200)}` });
    } catch { /* fall through to CUPS fallback */ }

    if (!pngBase64) {
      return res.json({ ok: false, error: 'Dymo REST API rejected. No PNG fallback provided.' });
    }
    const tmpFile = `/tmp/dymo_${randomUUID()}.png`;
    try {
      await fs.writeFile(tmpFile, Buffer.from(pngBase64, 'base64'));
      const DYMO_PPD: Record<string, { name: string; wPts: number; hPts: number }> = {
        '57x32': { name: 'w162h90',  wPts: 162, hPts: 90  },
        '54x25': { name: 'w154h64',  wPts: 154, hPts: 64  },
        '89x28': { name: 'w79h252',  wPts: 79,  hPts: 252 },
      };
      const sizeKey  = `${Math.round(widthMm ?? 57)}x${Math.round(heightMm ?? 32)}`;
      const dymo     = DYMO_PPD[sizeKey];
      const mediaName = dymo ? dymo.name : `Custom.${Math.round((widthMm ?? 57) / 25.4 * 72)}x${Math.round((heightMm ?? 32) / 25.4 * 72)}`;
      const wPx = dymo ? Math.round(dymo.wPts / 72 * 300) : Math.round((widthMm ?? 57) / 25.4 * 300);
      const hPx = dymo ? Math.round(dymo.hPts / 72 * 300) : Math.round((heightMm ?? 32) / 25.4 * 300);
      await new Promise<void>((resolve, reject) => {
        execFile('sips', ['-z', String(hPx), String(wPx), tmpFile],
          (err) => { if (err) reject(err); else resolve(); });
      });
      const cupsName = printerName.replace(/ /g, '_');
      log.info(`dymo lp: ${cupsName} media=${mediaName} ppi=300 (${wPx}x${hPx}px)`);
      await new Promise<void>((resolve, reject) => {
        execFile('lp', ['-d', cupsName, '-o', `media=${mediaName}`, '-o', 'ppi=300', tmpFile],
          (err) => { if (err) reject(err); else resolve(); });
      });
      return res.json({ ok: true });
    } catch (e) {
      log.error('dymo lp failed:', e);
      return res.status(500).json({ ok: false, error: `lp: ${String(e)}` });
    } finally {
      fs.unlink(tmpFile).catch(() => {});
    }
  });

  // ── Printer command (pause / resume / stop) ─────────────────────────────────
  // Requires `Authorization: Bearer <Flownt bridge token of that printer>` — the same
  // per-printer token the camera uses (printer_bridge_configs.auth_token in Flownt). The
  // token identifies the printer; printerId / flowntPrinterId, if sent, must match it.
  // From another computer only with an allowed Origin; see the check below.

  app.use('/printer/command', apiCors('POST, OPTIONS'));
  app.post('/printer/command', async (req, res) => {
    const body = req.body as PrinterCommand & { printerId?: string; flowntPrinterId?: string };
    const { printerId, flowntPrinterId, ...cmd } = body;
    const printer = printerByToken(bearerToken(req));
    if (!printer) return res.status(401).json({ ok: false, code: 'unauthorized', error: 'Printer token required' });
    // The printer token is the credential. Origin is a browser header: apiCors refuses
    // other websites, and a call from another machine must at least look like the Flownt
    // app (an allowed Origin). That keeps plain scripts on the LAN out, but it is not
    // authentication: a client holding the token can send any header.
    if (!isLoopbackAddress(req.socket.remoteAddress) && !isAllowedOrigin(req.headers.origin)) {
      return res.status(403).json({ ok: false, code: 'forbidden', error: 'From another computer, commands need an allowed Origin (the Flownt app)' });
    }
    if ((printerId && printerId !== printer.id)
      || (flowntPrinterId && printer.flowntPrinterId && flowntPrinterId !== printer.flowntPrinterId)) {
      return res.status(403).json({ ok: false, code: 'token_mismatch', error: 'Token does not belong to this printer' });
    }
    const type = (cmd as { type?: string }).type;
    if (type !== 'pause' && type !== 'resume' && type !== 'stop') {
      return res.status(400).json({ ok: false, error: 'Missing or unknown command type' });
    }
    const adapter = printerStates.get(printer.id)?.adapter;
    if (!adapter) return res.status(404).json({ ok: false, code: 'printer_not_found', error: 'Printer is not connected to this bridge' });
    if (!adapter.sendCommand) {
      return res.status(503).json({ ok: false, error: 'Connected adapter does not support commands' });
    }
    try {
      log.info(`Command "${type}" for ${printer.name} (origin ${req.headers.origin ?? 'none'})`);
      await adapter.sendCommand({ type });
      res.json({ ok: true });
    } catch (e) {
      const rejected = (e as { code?: string }).code === 'command_rejected';
      res.status(rejected ? 409 : 500).json({ ok: false, code: rejected ? 'command_rejected' : 'error', error: (e as Error).message ?? String(e) });
    }
  });

  // ── Health ──────────────────────────────────────────────────────────────────
  // No secrets. Open from this computer (monitoring via SSH, systemd checks); from
  // elsewhere only with the admin password (`Authorization: Bearer <password>`).

  app.get('/healthz', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLoopbackAddress(req.socket.remoteAddress) && !(admin.enabled && admin.check(req))) {
      return res.status(403).json({ error: 'forbidden', hint: 'Only from this computer, or with FLOWNT_BRIDGE_ADMIN_PASSWORD as Bearer token.' });
    }
    // Free-text fields (printers[].error, sync errors) can quote URLs with credentials or
    // tokens: scrub the whole document like the diagnostics bundle.
    const report = JSON.stringify(await healthReport(printerStates));
    res.type('application/json').send(redactText(report, knownSecrets(loadMultiConfig())));
  });

  // ── Setup UI: headers, optional login, CSRF ─────────────────────────────────

  app.use((req, res, next) => {
    if (API_PATHS.has(req.path)) return next();
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use((req, res, next) => {
    if (!admin.enabled || req.path === '/login' || admin.check(req)) return next();
    if (req.method === 'GET' && !req.path.startsWith('/api/') && req.accepts(['html', 'json']) === 'html') {
      return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    res.status(401).json({ error: 'login_required' });
  });

  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const supplied = (req.body as Record<string, unknown> | undefined)?.[CSRF_FIELD];
    if (isSameOriginRequest(req) && typeof supplied === 'string' && safeEqual(supplied, csrfToken)) return next();
    log.warn(`Rejected ${req.method} ${req.path}: CSRF check failed (origin ${req.headers.origin ?? 'none'})`);
    res.status(403).send(securityErrorPage());
  });

  app.get('/login', (req, res) => {
    if (!admin.enabled) return res.redirect('/');
    res.send(loginPage(safePath(req.query.next as string | undefined)));
  });
  app.post('/login', (req, res) => {
    const { password, next } = req.body as { password?: string; next?: string };
    const remote = req.socket.remoteAddress ?? '';
    if (!admin.enabled) return res.redirect('/');
    if (admin.locked(remote)) {
      return res.status(429).send(loginPage(safePath(next), getLang() === 'de' ? 'Zu viele Fehlversuche — bitte später erneut versuchen.' : 'Too many failed attempts — try again later.'));
    }
    const session = admin.login(password ?? '', remote);
    if (!session) {
      log.warn(`Failed setup-UI login from ${remote}`);
      return res.status(401).send(loginPage(safePath(next), getLang() === 'de' ? 'Falsches Passwort.' : 'Wrong password.'));
    }
    res.setHeader('Set-Cookie', admin.cookie(session));
    res.redirect(safePath(next));
  });
  app.post('/logout', (req, res) => {
    admin.logout(req);
    res.setHeader('Set-Cookie', admin.clearCookie());
    res.redirect(admin.enabled ? '/login' : '/');
  });

  // ── Diagnostics bundle (redacted) ───────────────────────────────────────────
  // Setup-UI login applies (above); additionally only from this computer (SSH tunnels
  // count) and never from another site.

  app.get('/diagnostics.zip', async (req, res) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      return res.status(403).type('text/plain').send('Diagnostics are only available on this computer (use an SSH tunnel).');
    }
    if (!isSameOriginRequest(req)) return res.status(403).send(securityErrorPage());
    try {
      const zip = await buildDiagnosticsZip(printerStates);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="flownt-bridge-diagnostics-${stamp}.zip"`);
      res.send(Buffer.from(zip));
    } catch (e) {
      log.error('Building diagnostics failed:', e);
      res.status(500).type('text/plain').send('Building diagnostics failed — see the bridge log.');
    }
  });

  // ── API state ───────────────────────────────────────────────────────────────

  app.get('/api/state', (_req, res) => {
    const cfg = loadMultiConfig();
    res.json(cfg.printers.map(p => {
      const state = printerStates.get(p.id);
      return {
        printerId: p.id,
        name:      p.name,
        running:   state?.running   ?? false,
        error:     state?.error     ?? null,
        lastPushAt: state?.lastPushAt ?? null,
        snapshot:  state?.snapshot  ?? null,
        events:    getEventLog(p.id),
      };
    }));
  });

  // ── Language ────────────────────────────────────────────────────────────────

  app.post('/language', (req, res) => {
    const { lang, returnUrl } = req.body as { lang?: string; returnUrl?: string };
    if (lang === 'de' || lang === 'en') {
      const cfg = loadMultiConfig();
      cfg.language = lang;
      saveMultiConfig(cfg);
    }
    res.redirect(safePath(returnUrl));
  });

  // ── Allowed origins ─────────────────────────────────────────────────────────
  // Exact origins or placeholders (https://*<suffix>), see normalizeOriginEntry.

  app.post('/settings/origins', (req, res) => {
    const lines = String((req.body as { origins?: string }).origins ?? '').split(/[\s,]+/).filter(Boolean);
    const origins: string[] = [];
    for (const line of lines) {
      const o = normalizeOriginEntry(line);
      if (!o) {
        return res.status(400).send(html(tr().settings, `<div class="topbar"><span class="logo">⬡ ${tr().bridge}</span>
          <div class="topbar-right"><a href="/setup" class="btn btn-ghost">${tr().cancel}</a></div></div>
          ${originsCard(lines, `${tr().originsInvalid}: ${line}`)}`));
      }
      if (!origins.includes(o)) origins.push(o);
    }
    const cfg = loadMultiConfig();
    if (origins.length) cfg.allowedOrigins = origins; else delete cfg.allowedOrigins;
    saveMultiConfig(cfg);
    log.info(`Allowed origins updated: ${origins.join(', ') || '(defaults only)'}`);
    res.redirect('/setup');
  });

  // ── Pages ───────────────────────────────────────────────────────────────────

  app.get('/', (req, res) => {
    const cfg = loadMultiConfig();
    const redriven = Number(req.query.redriven) || undefined;
    // Role not chosen yet: existing installs with printers (e.g. a Pi) keep the status
    // page; fresh installs without printers go to the role choice.
    if (!cfg.role) {
      if (cfg.printers.length > 0) return res.send(statusPage(outbox, redriven));
      return res.redirect('/role');
    }
    if (cfg.role === 'label') return res.redirect('/label');
    if (cfg.printers.length === 0) return res.redirect('/setup');
    res.send(statusPage(outbox, redriven));
  });

  // ── Outbox: re-queue rejected job events ────────────────────────────────────
  app.post('/outbox/redrive', (req, res) => {
    let n = 0;
    try {
      n = outbox.redrive();
    } catch (e) {
      log.error('Re-queueing rejected job events failed:', e);
      return res.status(500).type('text/plain').send('Re-queueing failed — see the bridge log.');
    }
    if (n) {
      log.info(`${n} rejected job event(s) re-queued from the setup UI (${req.socket.remoteAddress ?? ''})`);
      outbox.flush().catch(e => log.warn('Outbox flush after re-queue failed:', (e as Error)?.message ?? e));
    }
    res.redirect(n ? `/?redriven=${n}` : '/');
  });

  // ── Role choice ─────────────────────────────────────────────────────────────
  app.get('/role', (_req, res) => res.send(rolePage()));
  app.post('/role', (req, res) => {
    const role = (req.body as { role?: string }).role;
    if (role === 'monitor' || role === 'label' || role === 'both') {
      const cfg = loadMultiConfig();
      cfg.role = role as BridgeRole;
      saveMultiConfig(cfg);
      if (role === 'label') return res.redirect('/label');
      return res.redirect(cfg.printers.length ? '/' : '/setup');
    }
    res.redirect('/role');
  });

  // ── Label printing dashboard ────────────────────────────────────────────────
  app.get('/label', async (req, res) => {
    const printers = await listSystemPrinters();
    res.send(labelPage(printers, req.query.saved === '1'));
  });
  app.post('/label', (req, res) => {
    const cfg = loadMultiConfig();
    cfg.labelPrinter = ((req.body as { labelPrinter?: string }).labelPrinter || '').trim() || undefined;
    if (!cfg.role) cfg.role = 'label';
    saveMultiConfig(cfg);
    res.redirect('/label?saved=1');
  });
  app.post('/label/test', async (req, res) => {
    const cfg = loadMultiConfig();
    const printer = ((req.body as { printer?: string }).printer || cfg.labelPrinter || '').trim();
    if (printer) {
      try {
        if (process.platform === 'win32') {
          await new Promise<void>((resolve) => execFile('powershell',
            ['-NoProfile', '-Command', `'Flownt Bridge — Test' | Out-Printer -Name '${printer.replace(/'/g, "''")}'`],
            () => resolve()));
        } else {
          const tmp = `/tmp/flownt_test_${randomUUID()}.txt`;
          await fs.writeFile(tmp, 'Flownt Bridge — Test\n');
          await new Promise<void>((resolve) => execFile('lp', ['-d', printer.replace(/ /g, '_'), tmp], () => resolve()));
          fs.unlink(tmp).catch(() => {});
        }
      } catch { /* best effort */ }
    }
    res.redirect('/label?saved=1');
  });

  app.get('/setup', (_req, res) => res.send(setupListPage()));

  // ── Access codes ───────────────────────────────────────────────────────────
  app.get('/access-codes', (_req, res) => res.send(manualCodesPage()));

  app.post('/access-codes', (req, res) => {
    const body = req.body as Record<string, string>;
    const multi = loadMultiConfig();
    const updated: PrinterConfig[] = [];
    for (const p of multi.printers.filter(needsAccessCode)) {
      const code = body[`code_${p.id}`]?.trim();
      if (code) { p.adapterApiKey = code; updated.push(p); }
    }
    if (updated.length) {
      saveMultiConfig(multi);
      for (const p of updated) callbacks.onUpdate(p);
    }
    res.redirect('/');
  });

  app.get('/pair', (_req, res) => res.send(pairPage()));
  app.post('/pair', async (req, res) => {
    const { code, name } = req.body as { code?: string; name?: string };
    if (!code?.trim()) return res.send(pairPage());
    const error = await callbacks.onPair(code, name);
    if (error) return res.send(pairPage(error));
    res.redirect('/');
  });

  app.get('/bambu-cloud', (_req, res) => res.send(cloudLoginPage()));

  const finishCloud = async (step: CloudLoginStep, email: string, res: express.Response) => {
    if (step.kind === 'token') {
      try {
        const devices = await fetchBoundDevices(step.token);
        return res.send(applyCloudCodes(devices, callbacks.onUpdate));
      } catch (e) {
        return res.send(cloudLoginPage(String((e as Error).message ?? e), email));
      }
    }
    if (step.kind === 'verifyCode' || step.kind === 'tfa') {
      const id = randomUUID();
      cloudPending.set(id, { email, tfaKey: step.kind === 'tfa' ? step.tfaKey : undefined, expires: Date.now() + CLOUD_PENDING_TTL_MS });
      return res.send(cloudCodePage(id, step.kind));
    }
    return res.send(cloudLoginPage(step.message, email));
  };

  app.post('/bambu-cloud', async (req, res) => {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email?.trim() || !password) return res.send(cloudLoginPage(undefined, email ?? ''));
    try {
      await finishCloud(await cloudLogin(email.trim(), password), email.trim(), res);
    } catch (e) {
      res.send(cloudLoginPage(String((e as Error).message ?? e), email));
    }
  });

  app.post('/bambu-cloud/verify', async (req, res) => {
    const { session, code } = req.body as { session?: string; code?: string };
    const pending = session ? cloudPending.get(session) : undefined;
    if (session) cloudPending.delete(session);
    for (const [k, v] of cloudPending) if (v.expires < Date.now()) cloudPending.delete(k);
    if (!pending || pending.expires < Date.now() || !code?.trim()) return res.send(cloudLoginPage(ta().expired));
    try {
      const step = pending.tfaKey
        ? await cloudLoginWithTfa(pending.tfaKey, code.trim())
        : await cloudLoginWithEmailCode(pending.email, code.trim());
      await finishCloud(step, pending.email, res);
    } catch (e) {
      res.send(cloudLoginPage(String((e as Error).message ?? e), pending.email));
    }
  });

  app.get('/setup/new', (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    // Prefill only with a token (deep link from Flownt).
    const prefill = q.token
      ? { token: q.token, name: q.name, adapter: q.adapter, url: q.url, serial: q.serial }
      : undefined;
    res.send(printerFormPage(undefined, undefined, prefill));
  });

  app.post('/setup/new', (req, res) => {
    const { cfg: newCfg, error } = parseForm(req.body as Record<string, string>, newPrinterId());
    if (!newCfg) return res.send(printerFormPage(undefined, error));
    const multi = loadMultiConfig();
    multi.printers.push(newCfg);
    saveMultiConfig(multi);
    callbacks.onAdd(newCfg);
    res.redirect('/');
  });

  app.get('/setup/:id', (req, res) => {
    const multi   = loadMultiConfig();
    const printer = multi.printers.find(p => p.id === req.params.id);
    if (!printer) return res.redirect('/setup');
    res.send(printerFormPage(printer));
  });

  app.post('/setup/:id', (req, res) => {
    const id = req.params.id;
    const multi = loadMultiConfig();
    const existing = multi.printers.find(p => p.id === id);
    if (!existing) return res.redirect('/setup');
    const { cfg: updated, error } = parseForm(req.body as Record<string, string>, id, existing);
    if (!updated) return res.send(printerFormPage(existing, error));
    multi.printers = multi.printers.map(p => p.id === id ? updated : p);
    saveMultiConfig(multi);
    cameraRelay.invalidate(id);
    callbacks.onUpdate(updated);
    res.redirect('/');
  });

  app.post('/setup/:id/delete', (req, res) => {
    const id = req.params.id;
    const multi = loadMultiConfig();
    multi.printers = multi.printers.filter(p => p.id !== id);
    saveMultiConfig(multi);
    cameraRelay.invalidate(id);
    callbacks.onDelete(id);
    res.redirect('/setup');
  });

  return { app, cameraRelay, admin };
}

export function startServer(callbacks: ServerCallbacks): void {
  const bind = resolveBind();
  const { targets } = bind;
  const adminPassword = process.env.FLOWNT_BRIDGE_ADMIN_PASSWORD?.trim() || undefined;
  const { app, cameraRelay } = createApp(callbacks, { adminPassword, port: PORT, bindFallback: bind.fallback });

  if (bind.fallback) {
    log.error(`FLOWNT_BRIDGE_HOST=${bind.ignoredHost} ignoriert: kein FLOWNT_BRIDGE_ADMIN_PASSWORD gesetzt. `
      + 'Die Oberfläche ist nur auf diesem Rechner erreichbar (127.0.0.1); die Drucker laufen weiter. '
      + 'Für den Zugriff aus dem Netzwerk FLOWNT_BRIDGE_ADMIN_PASSWORD setzen und die Bridge neu starten, '
      + 'oder per SSH-Tunnel auf localhost:' + PORT + ' zugreifen.');
  }
  const exposed = targets.filter(t => !isLoopbackBind(t.host));
  if (exposed.length) {
    log.warn(`Web UI and API are reachable from the network (FLOWNT_BRIDGE_HOST=${exposed.map(t => t.host).join(',')}). The setup UI requires the admin password.`);
  }

  const servers = targets.map(({ host, ipv6Only, optional }) => {
    const server = app.listen({ port: PORT, host, ipv6Only: ipv6Only ?? false });
    server.on('listening', () => {
      log.info(`Web UI running at http://${host.includes(':') ? `[${host}]` : host}:${PORT}`);
    });
    server.on('error', (e: NodeJS.ErrnoException) => {
      // The extra IPv6 listener is optional (IPv6 may be disabled on the system).
      if (optional) {
        log.debug(`Optional listener on ${host} not available: ${e.code ?? e.message}`);
        return;
      }
      // Without a handler a busy port crashes the process, and a service manager
      // restarts it in a loop without saying why.
      log.error(e.code === 'EADDRINUSE'
        ? `Port ${PORT} is already in use — set FLOWNT_BRIDGE_PORT to a free port.`
        : `Web UI failed to start on ${host}: ${e.message}`);
      process.exit(1);
    });
    return server;
  });

  const shutdown = () => { cameraRelay.dispose(); process.exit(0); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  servers[0].on('close', () => {
    cameraRelay.dispose();
    process.removeListener('SIGINT', shutdown);
    process.removeListener('SIGTERM', shutdown);
  });
}
