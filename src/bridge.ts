import { BridgeLang, loadMultiConfig, PrinterConfig } from './config.js';
import type { PrinterBridgeState } from './server.js';
import { Adapter, AmsSlot, FilamentWeight, PrinterSnapshot } from './adapters/types.js';
import { CONTRACT_VERSION, EventType, IngestBody, MaterialLine } from './contract.js';
import { BRIDGE_VERSION } from './version.js';
import { ShellyClient } from './smartplug/shelly.js';
import { addEvent } from './events.js';
import { defaultSender, Enricher, getOutbox, Outbox, PendingMaterial, Sender } from './outbox.js';
import { JobEnd, JobSession, JobSessionStore, JobTracker } from './job-session.js';
import { EXTERNAL_SLOT, isTrackedSlot, MaterialContext, ResolvedLine, resolveMaterials, slotIndex, slotLabel } from './job-materials.js';
import { amsRemainLines, cloudTaskLines, matchCloudTask, previewTask, templateCloudTask } from './material-sources.js';
import { cloudSourceFor } from './cloud-sources.js';
import { uploadJobFile } from './job-files.js';
import type { CloudTaskSource } from './bambu-cloud.js';

/** How long the usage lookup of a job logged with `material_pending` keeps trying. */
const MATERIAL_LOOKUP_MS = 30 * 60_000;
/** A job without a file preview asks the cloud after this long (the file may still come). */
const CLOUD_PREVIEW_AFTER_MS = 3 * 60_000;

interface CloudPreviewState { jobKey: string; preview: PrinterSnapshot['printPreview']; tries: number; nextAt: number }

/**
 * Plate thumbnail from the Bambu Cloud for a running job without a file preview (file in
 * internal storage, sent over LAN): the job's own cloud task or an earlier run of the same
 * plate. Tried up to 3 times per job, 5 min apart; the result is kept per job so the
 * preview goes out once.
 */
async function cloudPreview(
  st: CloudPreviewState | null, s: JobSession, cloud: CloudTaskSource, serial: string, t: number,
): Promise<CloudPreviewState> {
  const state = st && st.jobKey === s.jobKey ? st : { jobKey: s.jobKey, preview: null, tries: 0, nextAt: 0 };
  if (state.preview || state.tries >= 3 || t < state.nextAt || !s.printFile) return state;
  state.tries++;
  state.nextAt = t + 5 * 60_000;
  const tasks = await cloud.listTasks(serial);
  const ids = s.jobIds ? [s.jobIds.taskId, s.jobIds.subtaskId, s.jobIds.jobId].filter((x): x is string => !!x) : [];
  const task = tasks && previewTask(tasks, {
    serial, ids, startedAt: s.startedAt, finishedAt: t, title: s.printFile, estimatedMin: s.estimatedDurationMin,
  });
  const png = task?.cover && cloud.fetchCover ? await cloud.fetchCover(task.cover) : null;
  if (png) state.preview = { printFile: s.printFile, png };
  return state;
}

// Last preview delivered per printer config (object identity = one fetch of one job).
const sentPreviews = new Map<string, PrinterSnapshot['printPreview']>();

/** Injection points for tests; production uses the defaults. */
export interface BridgeDeps {
  send?: Sender;
  outbox?: Outbox;
  sessions?: JobSessionStore;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Cloud task source of the printer (default: from its config, see cloud-sources.ts). */
  cloudSource?: (cfg: PrinterConfig) => CloudTaskSource | null;
  /** Current config of the printer (default: the one runBridge was started with). */
  currentConfig?: () => PrinterConfig;
  /** How long a poll waits for the shared outbox before it pushes status (real time). */
  flushWaitMs?: number;
  /** UI language for adapter faults shown as the printer's error (default: the config). */
  language?: () => BridgeLang;
}

/** The adapter's configuration fault (e.g. a refused access code) as the UI error text. */
function faultMessage(adapter: Adapter, lang: BridgeLang): string | null {
  const fault = adapter.getFault?.();
  return fault ? fault.message[lang] : null;
}

/** A poll waits this long for job ends to go out first, then pushes status anyway. */
const FLUSH_WAIT_MS = 3_000;

/**
 * Lets the shared outbox deliver job ends before this printer's status push, but never
 * longer than `waitMs`: the outbox serves every printer, and one printer's slow material
 * lookup (FTPS refetch, Bambu Cloud) must not freeze the live status of the others.
 */
async function flushBriefly(outbox: Outbox, waitMs: number): Promise<void> {
  const flushing = outbox.flush();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); });
  flushing.catch(e => console.warn('[outbox] flush failed:', (e as Error)?.message ?? e));
  try {
    await Promise.race([flushing, cap]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fields every push carries: identity, version and the live printer state. */
function baseBody(cfg: PrinterConfig, snapshot: PrinterSnapshot, eventType: EventType): IngestBody {
  // Backend only accepts: idle, printing, maintenance, offline, error — paused → printing
  const status = snapshot.status === 'paused' ? 'printing' : snapshot.status;
  const body: IngestBody = {
    auth_token: cfg.flowntAuthToken,
    event_type: eventType,
    bridge_version: BRIDGE_VERSION,
    contract_version: CONTRACT_VERSION,
    printer_status: status,
    print_file: snapshot.printFile,
    progress_pct: snapshot.progressPct,
    temp_hotend: snapshot.tempHotend,
    temp_bed: snapshot.tempBed,
    eta_s: snapshot.etaSec,
  };
  if (snapshot.powerW != null) body.live_power_w = snapshot.powerW;
  if (snapshot.amsSlots?.length) body.ams_state = snapshot.amsSlots;
  if (snapshot.activeMqttSlot != null) body.ams_active_slot = snapshot.activeMqttSlot;
  if (snapshot.activeMqttSlot === EXTERNAL_SLOT && snapshot.activeExternalExtruder != null) body.ams_active_extruder = snapshot.activeExternalExtruder;
  if (snapshot.amsHumidity?.length) body.ams_humidity = snapshot.amsHumidity;
  if (snapshot.amsUnits?.length) body.ams_units = snapshot.amsUnits;
  if (snapshot.jobState) body.job_state = snapshot.jobState;
  if (snapshot.hms) body.hms = snapshot.hms;
  if (snapshot.printError !== undefined) body.print_error = snapshot.printError;
  return body;
}

async function pushStatus(cfg: PrinterConfig, snapshot: PrinterSnapshot, send: Sender): Promise<void> {
  const body = baseBody(cfg, snapshot, 'status_update');
  // The preview is sent once per job (the backend keeps it until the next job).
  if (snapshot.printPreview && sentPreviews.get(cfg.id) !== snapshot.printPreview) {
    body.print_preview = { print_file: snapshot.printPreview.printFile, png_base64: snapshot.printPreview.png.toString('base64') };
  }
  const res = await send(body);
  if (res.status < 200 || res.status >= 300) throw new Error(`bridge-ingest ${res.status}: ${(res.text ?? '').slice(0, 200)}`);
  if (body.print_preview && snapshot.printPreview) sentPreviews.set(cfg.id, snapshot.printPreview);
}

const HMS_RANK: Record<string, number> = { fatal: 0, serious: 1, common: 2, info: 3, unknown: 4 };

/** Why a job failed: the printer's error code, else the most severe active HMS code. */
export function failureReason(s: Pick<JobSession, 'printError' | 'hms'>): string | null {
  if (s.printError) return s.printError;
  const worst = [...s.hms].sort((a, b) => (HMS_RANK[a.severity] ?? 9) - (HMS_RANK[b.severity] ?? 9))[0];
  return worst?.code ?? null;
}

/**
 * Share of the job printed before it ended (0–1): by layers when the printer reported
 * them for this job, else by progress; null when unknown.
 */
export function printedFraction(s: Pick<JobSession, 'lastLayer' | 'totalLayers' | 'lastProgressPct'>): number | null {
  if (s.lastLayer != null && s.totalLayers) return Math.min(1, Math.max(0, s.lastLayer / s.totalLayers));
  if (s.lastProgressPct != null) return Math.min(1, Math.max(0, s.lastProgressPct / 100));
  return null;
}

/**
 * Material lines from slicer weights: physical slot per filament (job-materials.ts), the
 * RFID spool seen in that slot, and for a failed/cancelled job (`fraction` set) the share
 * printed so far.
 */
export function slicerLines(
  weights: FilamentWeight[], ctx: MaterialContext, fraction: number | null,
  note: (type: 'info' | 'warn', msg: string) => void = () => {},
): MaterialLine[] {
  const resolved = resolveMaterials(weights, ctx);
  for (const n of resolved.notes) note(n.type, n.msg);
  const trayUuid = (line: ResolvedLine): string | null => {
    if (line.source !== 'ams' || line.filamentIndex === EXTERNAL_SLOT) return null;
    return ctx.amsSlots.find(a => slotIndex(a.ams_unit, a.slot) === line.filamentIndex)?.tray_uuid ?? null;
  };
  return resolved.lines.map((l): MaterialLine => ({
    // filamentIndex stays as the compat field the backend reads.
    filamentIndex: l.filamentIndex,
    grams: fraction == null ? l.grams : Math.round(l.grams * fraction * 100) / 100,
    color: l.color,
    filament_type: l.filamentType ?? null,
    slotRef: l.extruder == null ? { source: l.source, value: l.filamentIndex } : { source: l.source, value: l.filamentIndex, extruder: l.extruder },
    measureSource: fraction == null ? 'slicer_file' : 'estimated_partial',
    estimated_grams: l.grams,
    tray_uuid: trayUuid(l),
  }));
}

export interface TerminalJob {
  body: IngestBody;
  /** Set when the usage is still to be looked up: the body goes out at once with
   *  `material_pending`, the lookup follows as a `job_material` event (materialBody). */
  pending?: PendingMaterial;
}

/** Body of the `job_material` event that delivers the usage of a job logged with `material_pending`. */
export function materialBody(cfg: PrinterConfig, terminal: IngestBody): IngestBody {
  return {
    auth_token: cfg.flowntAuthToken, event_type: 'job_material', bridge_version: BRIDGE_VERSION, contract_version: CONTRACT_VERSION,
    source_job_id: terminal.source_job_id, print_file: terminal.print_file,
  };
}

/** Terminal event body for a finished/failed job, built from its session. */
export function buildTerminalBody(
  cfg: PrinterConfig, snapshot: PrinterSnapshot, end: JobEnd, energyWh: number | null,
  lookup: { canRefetch: boolean; hasCloud: boolean },
): TerminalJob {
  const s = end.session;
  const eventType: EventType = end.outcome === 'completed' ? 'job_complete' : 'job_failed';
  const body = baseBody(cfg, { ...snapshot, printFile: snapshot.printFile ?? s.printFile }, eventType);
  body.print_file = s.printFile ?? body.print_file;
  if (s.lastProgressPct != null) body.progress_pct = s.lastProgressPct;
  body.source_job_id = s.sourceJobId;
  body.duration_min = Math.max(0, Math.round((end.finishedAt - s.startedAt) / 60_000));

  // Measured energy = meter(end) − meter(start) — also useful for aborted jobs.
  if (s.energyStartWh != null && energyWh != null) {
    const usedWh = energyWh - s.energyStartWh;
    if (usedWh >= 0 && usedWh < 100_000) { // guard against meter reset / outliers
      body.energy_wh = usedWh;
      addEvent(cfg.id, 'info', `Stromverbrauch: ${(usedWh / 1000).toFixed(3)} kWh`);
    }
  }

  body.started_at = new Date(s.startedAt).toISOString();
  body.finished_at = new Date(end.finishedAt).toISOString();
  if (s.estimatedDurationMin != null) body.estimated_duration_min = s.estimatedDurationMin;
  // The bridge did not watch the end: finished_at / duration_min are estimates capped at
  // the planned time (see unseenEnd); Flownt notes that on the print log.
  if (!end.seen) body.finished_unseen = true;
  body.outcome = end.outcome;
  if (s.lastProgressPct != null) body.last_progress_pct = s.lastProgressPct;
  if (eventType === 'job_failed') body.failure_reason = failureReason(s);
  // Slot the job printed from (the backend uses it for templates of single-filament jobs).
  if (s.lastActiveSlot != null) body.ams_active_slot = s.lastActiveSlot;
  if (s.lastActiveSlot === EXTERNAL_SLOT && s.lastActiveExtruder != null) body.ams_active_extruder = s.lastActiveExtruder;

  // AMS state as seen during the job (the live one may already belong to the next job).
  const jobSlots: AmsSlot[] = s.amsSlots.length ? s.amsSlots : snapshot.amsSlots ?? [];
  const ctx: MaterialContext = {
    mapping: s.filamentMapping, activeSlot: s.lastActiveSlot, amsSlots: jobSlots,
    dualNozzle: s.dualNozzle, activeExtruder: s.lastActiveExtruder,
  };
  // Failed / cancelled: only the part printed so far counts.
  const fraction = eventType === 'job_failed' ? printedFraction(s) : null;
  if (eventType === 'job_failed' && fraction === 0) return { body }; // nothing printed

  // The RFID remaining-% drop: the last resort after slicer weights, file and cloud. A
  // completed job printed everything (share 1); a failed one the share reached.
  const fallback = amsRemainLines(s.amsSlotsAtStart, jobSlots, s.amsStartProgressPct ?? 0, eventType === 'job_complete' ? 1 : fraction);
  if (s.parsedFilamentWeights.length) {
    if (eventType === 'job_complete' || fraction != null) {
      body.filament_weights = slicerLines(s.parsedFilamentWeights, ctx, fraction, (t, m) => addEvent(cfg.id, t, m));
    } else if (fallback.length) {
      body.filament_weights = fallback; // failed, printed share unknown: the measured drop
    } else {
      body.material_unknown = true;
    }
    return { body };
  }

  // No slicer weights yet: the job end goes out now, flagged material_pending (the log is
  // created as "material missing"); the file (still on the SD card) and the cloud task
  // history are tried from the outbox and delivered as job_material.
  // Also for jobs the printer reports in its own storage: X1C reprints say /data/ while the
  // file is still on the SD card. The enricher marks the file unreadable after one miss.
  const canRefetch = lookup.canRefetch && !!s.printFile;
  // A failed job with an unknown printed share can't use the whole job's weight.
  const shareKnown = eventType === 'job_complete' || fraction != null;
  if (shareKnown && (canRefetch || (lookup.hasCloud && !!cfg.adapterSerial))) {
    const ids = s.jobIds ? [s.jobIds.taskId, s.jobIds.subtaskId, s.jobIds.jobId].filter((x): x is string => !!x) : [];
    body.material_pending = true;
    return {
      body,
      pending: {
        until: end.finishedAt + MATERIAL_LOOKUP_MS, nextAt: end.finishedAt, attempts: 0,
        printFile: s.printFile, plateIndex: s.plateIndex ?? null, fileUnreadable: !canRefetch,
        serial: cfg.adapterSerial || undefined, jobIds: ids, cloudJob: !!(s.jobIds?.subtaskId || s.jobIds?.jobId),
        startedAt: s.startedAt, finishedAt: end.finishedAt,
        fraction, mapping: s.filamentMapping, activeSlot: s.lastActiveSlot, amsSlots: jobSlots, fallback,
        dualNozzle: s.dualNozzle, activeExtruder: s.lastActiveExtruder,
        estimatedMin: s.estimatedDurationMin,
      },
    };
  }
  if (fallback.length) body.filament_weights = fallback;
  else body.material_unknown = true;
  return { body };
}

/** Material lookup for a printer's pending job ends: print file again, then the cloud. */
export function materialEnricher(
  adapter: Adapter, getCfg: () => PrinterConfig, cloudFor: (cfg: PrinterConfig) => CloudTaskSource | null,
): Enricher {
  return async (pm) => {
    if (!pm.fileUnreadable && adapter.refetchJobWeights && pm.printFile) {
      const r = await adapter.refetchJobWeights(pm.printFile, pm.plateIndex);
      if (r.kind === 'ok') {
        const lines = slicerLines(r.weights, {
          mapping: pm.mapping, activeSlot: pm.activeSlot, amsSlots: pm.amsSlots, dualNozzle: pm.dualNozzle, activeExtruder: pm.activeExtruder,
        }, pm.fraction);
        if (lines.length) return { lines, source: 'Druckdatei' };
      } else if (r.kind === 'internal' || r.kind === 'missing') {
        pm.fileUnreadable = true;
      }
    }
    const cloud = cloudFor(getCfg());
    // File not on the card and no cloud access: nothing left to wait for.
    if (pm.fileUnreadable && (!cloud || !pm.serial)) return 'exhausted';
    if (cloud && pm.serial) {
      const tasks = await cloud.listTasks(pm.serial);
      // Only a cloud job has its own task in the history. A LAN job (task_id only) goes
      // straight to the template lookup below; matching it by time would hand it the
      // grams of whatever cloud print ended nearby.
      const task = tasks && (pm.cloudJob ?? true) ? matchCloudTask(tasks, {
        serial: pm.serial, ids: pm.jobIds, startedAt: pm.startedAt, finishedAt: pm.finishedAt, title: pm.printFile,
      }) : null;
      if (task) {
        const lines = cloudTaskLines(task, pm.amsSlots, pm.fraction);
        if (lines.length) return { lines, source: 'Bambu Cloud' };
      }
      // Not a cloud job (sent over LAN, reprinted on the display): an earlier cloud run of
      // the same plate gives its slicer weight.
      const tpl = tasks && pm.estimatedMin && pm.printFile && templateCloudTask(tasks, {
        serial: pm.serial, title: pm.printFile, estimatedMin: pm.estimatedMin, before: pm.startedAt,
      });
      if (tpl) {
        const lines = cloudTaskLines(tpl, pm.amsSlots, pm.fraction, { template: true, activeSlot: pm.activeSlot });
        if (lines.length) return { lines, source: 'früherer gleicher Auftrag (Bambu Cloud)' };
      }
      // The cloud answered: nothing more to expect from waiting.
      if (tasks && pm.fileUnreadable) return 'exhausted';
    }
    return null;
  };
}

export async function runBridge(
  adapter: Adapter,
  cfg: PrinterConfig,
  state: PrinterBridgeState,
  isCancelled: () => boolean,
  deps: BridgeDeps = {},
): Promise<void> {
  const send = deps.send ?? defaultSender;
  const outbox = deps.outbox ?? getOutbox();
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  console.log(`[${cfg.name}] Verbindung wird aufgebaut…`);

  const cloudFor = deps.cloudSource ?? cloudSourceFor;
  // Current config (e.g. a Bambu Cloud session delivered after the start), not the one
  // this loop was started with.
  const getCfg = deps.currentConfig ?? (() => loadMultiConfig().printers.find(p => p.id === cfg.id) ?? cfg);
  const language = deps.language ?? (() => loadMultiConfig().language);
  const enricher = materialEnricher(adapter, getCfg, cloudFor);
  outbox.setEnricher(cfg.id, enricher);

  const smartPlug = (cfg.smartPlugType === 'shelly' && cfg.smartPlugUrl)
    ? new ShellyClient(cfg.smartPlugUrl)
    : null;
  if (smartPlug) addEvent(cfg.id, 'info', `Smart-Plug aktiv: ${cfg.smartPlugUrl}`);

  // Initial heartbeat to verify token
  try {
    const heartbeat: IngestBody = { auth_token: cfg.flowntAuthToken, event_type: 'heartbeat', bridge_version: BRIDGE_VERSION, contract_version: CONTRACT_VERSION };
    const res = await send(heartbeat);
    // A rejected token (401) or wrong backend URL (404) must not be reported as OK.
    if (res.status < 200 || res.status >= 300) throw new Error(`bridge-ingest ${res.status}: ${(res.text ?? '').slice(0, 200)}`);
    console.log(`[${cfg.name}] Auth OK ✓`);
    state.error = null;
    addEvent(cfg.id, 'success', 'Verbindung zu Flownt hergestellt ✓');
  } catch (e) {
    console.error(`[${cfg.name}] Heartbeat fehlgeschlagen:`, e);
    state.error = 'Keine Verbindung zu Flownt. Bitte Token und Server-URL prüfen.';
    addEvent(cfg.id, 'warn', `Heartbeat fehlgeschlagen — Token oder Verbindung prüfen (${(e as Error)?.message ?? e})`);
  }

  // Job start, energy start reading, mapping and weights live in a persisted session, so
  // a restart or reconnect mid-print keeps them (see job-session.ts).
  const tracker = new JobTracker(cfg.id, deps.sessions ?? new JobSessionStore(), now);
  let consecutiveErrors = 0;
  let lastEnergyWh: number | null = null;     // last smart-plug meter reading (Wh)
  let lastLoggedSlot: number | null = tracker.session?.lastActiveSlot ?? null;
  let previewState: CloudPreviewState | null = null;

  while (!isCancelled()) {
    try {
      let snapshot = await adapter.getSnapshot();

      // Smart-Plug (Shelly): Momentanleistung lesen und in den Snapshot mergen.
      // Fehlertolerant — ein nicht erreichbarer Plug darf den Druckerstatus nicht stören.
      if (smartPlug) {
        const reading = await smartPlug.read();
        if (reading) {
          snapshot = { ...snapshot, powerW: Math.round(reading.powerW) };
          lastEnergyWh = reading.energyWh;
        }
      }

      state.snapshot = snapshot;

      // Job start / end. The terminal event goes to the persistent outbox first; only
      // then is the session closed — a failed push can no longer lose a job end.
      for (let i = 0; i < 2; i++) {
        const { ended, started } = tracker.observe(snapshot, lastEnergyWh);
        if (started) {
          lastLoggedSlot = null;
          addEvent(cfg.id, 'info', `Druck gestartet: ${started.printFile ?? '–'}`);
        }
        if (!ended) break;
        const { body, pending } = buildTerminalBody(cfg, snapshot, ended, lastEnergyWh, {
          canRefetch: typeof adapter.refetchJobWeights === 'function', hasCloud: cloudFor(getCfg()) != null,
        });
        // Two phases: the job end is sent right away; the usage lookup is its own entry
        // that goes out as job_material after it (file / cloud, 30 min window).
        const terminal = outbox.enqueue(cfg.id, cfg.name, body);
        if (pending) outbox.enqueue(cfg.id, cfg.name, materialBody(cfg, body), pending, { after: terminal.id });
        tracker.endJob();
        if (pending) addEvent(cfg.id, 'info', `Materialverbrauch wird ermittelt (Druckdatei / Bambu Cloud): ${body.print_file ?? '–'}`);
        if (body.event_type === 'job_failed') {
          const partial = body.filament_weights?.length ? 'Teilverbrauch gebucht' : 'kein Materialabzug';
          addEvent(cfg.id, 'warn', `Druck ${ended.outcome === 'cancelled' ? 'abgebrochen' : 'fehlgeschlagen'} — ${partial}`);
          console.log(`[${cfg.name}] Job ${ended.outcome} → Abbruch-Log (${body.duration_min ?? '?'} min, ${partial})`);
        } else {
          console.log(`[${cfg.name}] Job abgeschlossen → Drucklog-Eintrag (${body.duration_min ?? '?'} min)`);
        }
      }

      // Visible diagnosis in the event log: which slot would be booked right now?
      const active = tracker.session?.lastActiveSlot ?? null;
      if (active != null && isTrackedSlot(active) && active !== lastLoggedSlot) {
        lastLoggedSlot = active;
        addEvent(cfg.id, 'info', `Aktiver Filament-Slot: ${slotLabel(active)}`);
      }

      // Print file downloaded for this job: store it in Flownt for the print log (background).
      const jobFile = adapter.takeJobFile?.();
      const fileSession = tracker.session;
      if (jobFile && fileSession && jobFile.printFile === fileSession.printFile) {
        const jobId = fileSession.sourceJobId;
        void uploadJobFile(send, cfg, jobId, jobFile)
          .then(r => {
            if (r === 'stored') addEvent(cfg.id, 'info', `Druckdatei in Flownt gespeichert: ${jobFile.fileName}`);
            else if (r === 'failed') console.warn(`[${cfg.name}] print file not stored: ${jobFile.fileName}`);
          })
          .catch(e => console.warn(`[${cfg.name}] print file upload:`, (e as Error).message));
      }

      // No preview from the print file: the plate thumbnail of the cloud task.
      const sess = tracker.session;
      if (sess && !snapshot.printPreview && (snapshot.status === 'printing' || snapshot.status === 'paused')
          && (sess.fileInternal || now() - sess.startedAt > CLOUD_PREVIEW_AFTER_MS)) {
        const c = getCfg();
        const cloud = cloudFor(c);
        if (cloud && c.adapterSerial) {
          try {
            previewState = await cloudPreview(previewState, sess, cloud, c.adapterSerial, now());
          } catch (e) {
            console.warn(`[${cfg.name}] cloud preview:`, (e as Error).message);
          }
          if (previewState?.jobKey === sess.jobKey && previewState.preview) snapshot = { ...snapshot, printPreview: previewState.preview };
        }
      }

      await flushBriefly(outbox, deps.flushWaitMs ?? FLUSH_WAIT_MS);
      await pushStatus(cfg, snapshot, send);
      state.lastPushAt = new Date();
      // Pushing works; what remains is a problem the adapter found (wrong access code).
      state.error = faultMessage(adapter, language());
      consecutiveErrors = 0;

      const progress = snapshot.progressPct != null ? ` ${snapshot.progressPct}%` : '';
      const file = snapshot.printFile ? ` "${snapshot.printFile}"` : '';
      console.log(`[${cfg.name}] ${new Date().toISOString()} → ${snapshot.status.toUpperCase()}${file}${progress}${snapshot.stale ? ' (stale)' : ''}`);
    } catch (err) {
      consecutiveErrors++;
      const backoff = Math.min(consecutiveErrors * 5_000, 60_000);
      state.error = `Verbindungsfehler (${consecutiveErrors}×). Nächster Versuch in ${backoff / 1000}s.`;
      console.error(`[${cfg.name}] Fehler (${consecutiveErrors}×):`, err);
      if (consecutiveErrors === 1) addEvent(cfg.id, 'warn', `Verbindungsfehler: ${String(err).slice(0, 80)}`);
      await sleep(backoff);
      continue;
    }

    // Wait for the next poll, but push right away when the AMS contents change.
    const amsSig = adapter.amsSignature?.();
    const until = now() + cfg.pollingIntervalMs;
    while (now() < until && !isCancelled()) {
      await sleep(Math.min(1_000, until - now()));
      if (amsSig !== undefined && adapter.amsSignature?.() !== amsSig) break;
    }
  }
  outbox.clearEnricher(cfg.id, enricher);
}
