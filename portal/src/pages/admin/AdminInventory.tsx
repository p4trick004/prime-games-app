import { useEffect, useMemo, useRef, useState } from "react";
import { adminApi } from "../../lib/adminApi";
import type {
  AdminStats, ConsoleDetail, ConsoleLocation, ConsoleMedia, ConsoleUnit, MaintenanceRecord,
} from "../../lib/adminTypes";
import { supabase } from "../../lib/supabase";
import {
  CONDITION_LABEL, CONDITION_TONE, CONSOLE_STATUS_LABEL, CONSOLE_STATUS_TONE,
  MAINT_STATUS_TONE, PRIORITY_TONE, PS5_MODELS, fmtDay, titleCase,
} from "../../lib/adminLabels";
import { Badge, Ic, StatCard } from "../../components/ui";
import { Field, Modal, pingAlerts, useAsync, useToast } from "../../components/admin/AdminUi";
import { fmtTZS } from "../../lib/format";

const FLEET_IMG = "/assets/ps5-hero.jpg";
const CONDITION_OPTIONS = ["excellent", "good", "fair", "poor"] as const;
const PRIORITY_OPTIONS = ["low", "medium", "high", "critical"] as const;

const TRACKER_ERRORS: Record<string, string> = {
  tracker_not_configured: "Tracker API is not configured. Set TRACKER_API_URL (and TRACKER_API_KEY) in Supabase secrets, then retry.",
  tracker_not_linked: "No tracker device is linked to this unit. Add its device ID in Edit unit.",
  tracker_unreachable: "The tracker service did not respond. Check the device is powered and online, then retry.",
  tracker_invalid_response: "The tracker replied without usable coordinates.",
};

function fmtSeen(iso: string | null): string {
  if (!iso) return "Provider sent no timestamp";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

function LocationModal({ unit, onClose }: { unit: ConsoleUnit; onClose: () => void }) {
  const loc = useAsync(
    () => adminApi<{ location: ConsoleLocation }>("admin_console_location", { params: { id: unit.id } }).then((r) => r.location),
    [unit.id],
  );
  const l = loc.data;
  const bbox = l
    ? `${(l.lng - 0.008).toFixed(5)},${(l.lat - 0.006).toFixed(5)},${(l.lng + 0.008).toFixed(5)},${(l.lat + 0.006).toFixed(5)}`
    : "";
  return (
    <Modal open title={`Live location — ${unit.unit_code}`} sub={unit.tracker_id ? `Tracker ${unit.tracker_id}` : "No tracker linked"} onClose={onClose}
      footer={<>
        {l ? (
          <a className="btn btn-ghost" href={`https://www.google.com/maps/search/?api=1&query=${l.lat},${l.lng}`} target="_blank" rel="noreferrer">
            Open in Google Maps
          </a>
        ) : null}
        <button className="btn btn-ghost" type="button" onClick={loc.reload} disabled={loc.loading}>
          {loc.loading ? "Locating…" : "Refresh"}
        </button>
        <button className="btn btn-primary" type="button" onClick={onClose}>Close</button>
      </>}>
      {loc.loading ? <div className="spinner" /> : null}
      {!loc.loading && loc.error ? (
        <div className="empty">
          <strong>Location unavailable</strong>
          {TRACKER_ERRORS[loc.error] ?? `Tracker error: ${loc.error}`}
        </div>
      ) : null}
      {l ? (
        <>
          <div className="tracker-map">
            <iframe
              title={`Map for ${unit.unit_code}`}
              src={`https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${l.lat}%2C${l.lng}`}
              loading="lazy"
              referrerPolicy="no-referrer"
            />
          </div>
          <div className="meta">
            <span>Coordinates:</span><b className="mono">{l.lat.toFixed(5)}, {l.lng.toFixed(5)}</b>
            <span>Last seen:</span><b>{fmtSeen(l.last_seen)}</b>
          </div>
        </>
      ) : null}
    </Modal>
  );
}

function TechLogsModal({ unit, onClose }: { unit: ConsoleUnit; onClose: () => void }) {
  const logs = useAsync(
    () => adminApi<{ items: MaintenanceRecord[] }>("admin_maintenance", { params: { console_id: unit.id } }).then((r) => r.items),
    [unit.id],
  );
  return (
    <Modal open title={`Tech logs — ${unit.unit_code}`} sub={unit.model} onClose={onClose}>
      {logs.loading ? <div className="spinner" /> : null}
      {!logs.loading && logs.error ? <p className="form-error">{logs.error}</p> : null}
      {!logs.loading && logs.data && logs.data.length === 0 ? (
        <div className="empty"><strong>No service history</strong>This unit has no logged repairs yet.</div>
      ) : null}
      {!logs.loading && logs.data && logs.data.length > 0 ? (
        <div className="update-list">
          {logs.data.map((m) => (
            <div className="update" key={m.id}>
              <span className={`ico ${m.status === "resolved" ? "green" : "gold"}`}>
                <Ic name="box" size={15} />
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <strong>{m.issue}</strong>
                <span>{titleCase(m.priority)} priority · {m.engineer ?? "unassigned"} · opened {fmtDay(m.opened_at)}</span>
              </span>
              <Badge tone={MAINT_STATUS_TONE[m.status]}>{titleCase(m.status)}</Badge>
            </div>
          ))}
        </div>
      ) : null}
    </Modal>
  );
}

function EditConsoleModal({ unit, onClose, onSaved }: { unit: ConsoleUnit; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(unit.name ?? "");
  const [model, setModel] = useState(unit.model);
  const [serial, setSerial] = useState(unit.serial_number ?? "");
  const [tracker, setTracker] = useState(unit.tracker_id ?? "");
  const [condition, setCondition] = useState(unit.condition_grade);
  const [notes, setNotes] = useState(unit.notes ?? "");
  const [busy, setBusy] = useState(false);
  const [retiring, setRetiring] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await adminApi("admin_console_update", {
        method: "POST",
        body: {
          id: unit.id, name: name.trim() || null, model, serial_number: serial.trim() || null,
          tracker_id: tracker.trim() || null,
          condition_grade: condition, notes: notes.trim() || null,
        },
      });
      toast(`${unit.unit_code} updated.`);
      onSaved(); onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Update failed.", "err");
    } finally {
      setBusy(false);
    }
  }

  async function toggleRetire() {
    const retired = unit.status !== "retired";
    if (retired && !window.confirm(`Retire ${unit.unit_code}? It will be pulled from the rentable fleet.`)) return;
    setRetiring(true);
    try {
      await adminApi("admin_console_retire", { method: "POST", body: { id: unit.id, retired } });
      toast(retired ? `${unit.unit_code} retired.` : `${unit.unit_code} returned to service.`);
      onSaved(); onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      toast(msg === "console_in_use" ? "Return the active rental before retiring this unit." : "Could not change retirement state.", "err");
    } finally {
      setRetiring(false);
    }
  }

  const modelOptions = PS5_MODELS.includes(model as (typeof PS5_MODELS)[number]) ? [...PS5_MODELS] : [model, ...PS5_MODELS];
  return (
    <Modal open title={`Edit — ${unit.unit_code}`} sub="Unit code is permanent; status follows rentals and repairs." onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={toggleRetire} disabled={busy || retiring} style={{ marginRight: "auto" }}>
          {unit.status === "retired" ? "Return to service" : "Retire unit"}
        </button>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy || model.trim().length < 2}>{busy ? "Saving…" : "Save changes"}</button>
      </>}>
      <Field label="Console name"><input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Living room unit" maxLength={80} /></Field>
      <div className="field-row">
        <Field label="Model">
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </Field>
        <Field label="Serial number"><input value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="FC348821990" /></Field>
      </div>
      <div className="field-row">
        <Field label="Condition">
          <select value={condition} onChange={(e) => setCondition(e.target.value as ConsoleUnit["condition_grade"])}>
            {CONDITION_OPTIONS.map((o) => <option key={o} value={o}>{CONDITION_LABEL[o]}</option>)}
          </select>
        </Field>
        <Field label="Tracker device ID"><input value={tracker} onChange={(e) => setTracker(e.target.value)} placeholder="e.g. TK-4821" /></Field>
      </div>
      <Field label="Notes"><input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Purchase batch, accessories, quirks…" /></Field>
      <Field label="Status">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Badge tone={CONSOLE_STATUS_TONE[unit.status]}>{CONSOLE_STATUS_LABEL[unit.status]}</Badge>
          <span style={{ color: "var(--dim)", fontSize: ".8rem" }}>Automatic — set by active rentals and open repair tickets.</span>
        </div>
      </Field>
    </Modal>
  );
}

const ACCESSORY_PRESETS = ["DualSense controller", "USB-C cable", "HDMI 2.1 cable", "Power cable", "Vertical stand"];
const PHOTO_MIME = ["image/jpeg", "image/png", "image/webp"];
const DOC_MIME = ["image/jpeg", "image/png", "application/pdf"];
const MEDIA_MAX_BYTES = 10 * 1024 * 1024;

type AccessoryDraft = { name: string; quantity: string; notes: string };

function fmtBytes(n: number | null): string {
  if (n == null) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function ConsoleAssetsModal({ unit, onClose, onSaved }: { unit: ConsoleUnit; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [detail, setDetail] = useState<ConsoleDetail | null>(null);
  const [acc, setAcc] = useState<AccessoryDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<"" | "photo" | "document">("");
  const photoInput = useRef<HTMLInputElement>(null);
  const docInput = useRef<HTMLInputElement>(null);

  const load = async () => {
    try {
      const d = await adminApi<ConsoleDetail>("admin_console_detail", { params: { id: unit.id } });
      setDetail(d);
      setAcc(d.accessories.map((a) => ({ name: a.name, quantity: String(a.quantity), notes: a.notes ?? "" })));
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not load assets.", "err");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, [unit.id]);

  async function saveAccessories() {
    const items = acc
      .map((a) => ({ name: a.name.trim(), quantity: Number(a.quantity || "1"), notes: a.notes.trim() || null }))
      .filter((a) => a.name.length > 0);
    setSaving(true);
    try {
      await adminApi("admin_console_accessories_set", { method: "POST", body: { console_id: unit.id, items } });
      toast("Accessories saved.");
      onSaved();
      await load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      toast(
        msg === "duplicate_accessory" ? "Each accessory name can appear only once."
          : msg === "too_many_accessories" ? "Up to 40 accessories per console."
            : "Could not save accessories.",
        "err",
      );
    } finally {
      setSaving(false);
    }
  }

  async function upload(kind: "photo" | "document", list: FileList | null) {
    if (!list || list.length === 0) return;
    const allowed = kind === "photo" ? PHOTO_MIME : DOC_MIME;
    const label = kind === "photo" ? "photo" : "document";
    setUploading(kind);
    let done = 0;
    for (const file of Array.from(list)) {
      if (!allowed.includes(file.type)) { toast(`${file.name}: unsupported file type.`, "err"); continue; }
      if (file.size > MEDIA_MAX_BYTES) { toast(`${file.name}: larger than 10 MB.`, "err"); continue; }
      try {
        const slot = await adminApi<{ bucket: string; path: string; storage_path: string; token: string }>(
          "admin_console_media_upload_url",
          { method: "POST", body: { console_id: unit.id, kind, mime_type: file.type } },
        );
        const { error } = await supabase.storage.from(slot.bucket).uploadToSignedUrl(slot.path, slot.token, file, { contentType: file.type });
        if (error) throw new Error("storage_upload_failed");
        await adminApi("admin_console_media_register", {
          method: "POST",
          body: {
            console_id: unit.id, kind, storage_path: slot.storage_path,
            mime_type: file.type, size_bytes: file.size, file_name: file.name,
          },
        });
        done += 1;
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        toast(
          msg === "media_limit_reached" ? "This console already has 30 files. Remove one before uploading more."
            : `${file.name}: upload failed.`,
          "err",
        );
        break;
      }
    }
    setUploading("");
    if (photoInput.current) photoInput.current.value = "";
    if (docInput.current) docInput.current.value = "";
    if (done > 0) {
      toast(`${done} ${label}${done === 1 ? "" : "s"} uploaded.`);
      onSaved();
      await load();
    }
  }

  async function removeMedia(m: ConsoleMedia) {
    if (!window.confirm(`Remove ${m.kind === "photo" ? "this photo" : m.label ?? m.file_name ?? "this document"}?`)) return;
    try {
      await adminApi("admin_console_media_remove", { method: "POST", body: { media_id: m.id } });
      onSaved();
      await load();
    } catch {
      toast("Could not remove the file.", "err");
    }
  }

  const photos = (detail?.media ?? []).filter((m) => m.kind === "photo");
  const docs = (detail?.media ?? []).filter((m) => m.kind === "document");
  const present = new Set(acc.map((a) => a.name.trim().toLowerCase()));
  const presets = ACCESSORY_PRESETS.filter((p) => !present.has(p.toLowerCase()));
  const busyFiles = uploading !== "";

  return (
    <Modal
      open
      title={`Unit assets — ${unit.unit_code}`}
      sub={[detail?.item.name ?? unit.name, unit.model, unit.serial_number ?? "No serial"].filter(Boolean).join(" · ")}
      onClose={onClose}
      footer={<button className="btn btn-primary" type="button" onClick={onClose}>Done</button>}
    >
      {loading ? <div className="spinner" /> : (
        <>
          <div className="adm-section" style={{ margin: "0 0 10px" }}>
            <div>
              <h2>Accessories</h2>
              <span className="hint">Controllers, cables and mounts bundled with this unit (up to 40).</span>
            </div>
            <button className="btn btn-primary btn-sm" type="button" onClick={saveAccessories} disabled={saving}>
              {saving ? "Saving…" : "Save accessories"}
            </button>
          </div>
          {acc.map((a, i) => (
            <div className="asset-acc-row" key={i}>
              <input value={a.name} maxLength={80} placeholder="Accessory name"
                onChange={(e) => setAcc(acc.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <input type="number" min={1} max={100} value={a.quantity} aria-label="Quantity"
                onChange={(e) => setAcc(acc.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} />
              <input value={a.notes} maxLength={300} placeholder="Notes (optional)"
                onChange={(e) => setAcc(acc.map((x, j) => (j === i ? { ...x, notes: e.target.value } : x)))} />
              <button className="btn btn-ghost btn-sm" type="button" aria-label="Remove accessory"
                onClick={() => setAcc(acc.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <div className="asset-chips">
            <button className="btn btn-ghost btn-sm" type="button"
              onClick={() => setAcc([...acc, { name: "", quantity: "1", notes: "" }])}>+ Add accessory</button>
            {presets.map((p) => (
              <button key={p} className="asset-chip" type="button"
                onClick={() => setAcc([...acc, { name: p, quantity: "1", notes: "" }])}>{p}</button>
            ))}
          </div>

          <div className="adm-section" style={{ margin: "22px 0 10px" }}>
            <div>
              <h2>Photos</h2>
              <span className="hint">Multiple images of the console, ports and condition.</span>
            </div>
            <input ref={photoInput} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden
              onChange={(e) => void upload("photo", e.target.files)} />
            <button className="btn btn-ghost btn-sm" type="button" disabled={busyFiles}
              onClick={() => photoInput.current?.click()}>
              {uploading === "photo" ? "Uploading…" : "Upload photos"}
            </button>
          </div>
          {photos.length === 0 ? (
            <div className="empty"><strong>No photos yet</strong>Upload images of the console and its accessories.</div>
          ) : (
            <div className="asset-gallery">
              {photos.map((m) => (
                <figure className="asset-photo" key={m.id}>
                  {m.url
                    ? <a href={m.url} target="_blank" rel="noreferrer"><img src={m.url} alt={m.label ?? "Console photo"} loading="lazy" /></a>
                    : <div className="asset-photo-missing">Preview unavailable</div>}
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void removeMedia(m)}>Remove</button>
                </figure>
              ))}
            </div>
          )}

          <div className="adm-section" style={{ margin: "22px 0 10px" }}>
            <div>
              <h2>Documents</h2>
              <span className="hint">Proof of ownership, invoices and warranty papers (PDF or image).</span>
            </div>
            <input ref={docInput} type="file" accept="image/jpeg,image/png,application/pdf" multiple hidden
              onChange={(e) => void upload("document", e.target.files)} />
            <button className="btn btn-ghost btn-sm" type="button" disabled={busyFiles}
              onClick={() => docInput.current?.click()}>
              {uploading === "document" ? "Uploading…" : "Upload documents"}
            </button>
          </div>
          {docs.length === 0 ? (
            <div className="empty"><strong>No documents yet</strong>Attach proof of ownership or purchase invoices.</div>
          ) : (
            <div className="asset-docs">
              {docs.map((m) => (
                <div className="asset-doc" key={m.id}>
                  <div className="asset-doc-info">
                    <b>{m.label ?? m.file_name ?? "Document"}</b>
                    <span>{[m.mime_type ?? "", fmtBytes(m.size_bytes), fmtDay(m.created_at)].filter(Boolean).join(" · ")}</span>
                  </div>
                  {m.url ? <a className="btn btn-ghost btn-sm" href={m.url} target="_blank" rel="noreferrer">Open</a> : null}
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => void removeMedia(m)}>Remove</button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

function ResolveModal({ record, onClose, onSaved }: { record: MaintenanceRecord; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [cost, setCost] = useState(record.cost != null ? String(record.cost) : "");
  const [resolution, setResolution] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await adminApi("admin_maintenance_update", {
        method: "POST",
        body: {
          id: record.id, status: "resolved", resolved_at: new Date().toISOString(),
          cost: cost.trim() === "" ? null : Number(cost),
          notes: resolution.trim() || null,
        },
      });
      toast("Repair resolved and recorded.");
      onSaved(); onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Update failed.", "err");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open title={`Resolve — ${record.unit_code}`} sub={record.issue} onClose={onClose}
      footer={<>
        <button className="btn btn-ghost" type="button" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" type="button" onClick={submit} disabled={busy}>{busy ? "Saving…" : "Mark resolved"}</button>
      </>}>
      <Field label="Repair cost (TSh)"><input type="number" min={0} value={cost} onChange={(e) => setCost(e.target.value)} placeholder="e.g. 45000" /></Field>
      <Field label="Resolution notes"><input value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder="What was fixed / replaced…" /></Field>
    </Modal>
  );
}

export function AdminInventory() {
  const toast = useToast();
  const [nonce, setNonce] = useState(0);
  const [addOpen, setAddOpen] = useState(false);
  const [schedOpen, setSchedOpen] = useState(false);
  const [logsFor, setLogsFor] = useState<ConsoleUnit | null>(null);
  const [editFor, setEditFor] = useState<ConsoleUnit | null>(null);
  const [locateFor, setLocateFor] = useState<ConsoleUnit | null>(null);
  const [assetsFor, setAssetsFor] = useState<ConsoleUnit | null>(null);
  const [resolveFor, setResolveFor] = useState<MaintenanceRecord | null>(null);
  const [busy, setBusy] = useState(false);

  const [unit, setUnit] = useState({ name: "", unit_code: "", model: PS5_MODELS[0] as string, serial_number: "", tracker_id: "", condition_grade: "excellent" });
  const [sched, setSched] = useState({ console_id: "", issue: "", priority: "medium", engineer: "", cost: "" });

  const reload = () => setNonce((n) => n + 1);

  const stats = useAsync(() => adminApi<{ stats: AdminStats }>("admin_stats").then((r) => r.stats), [nonce]);
  const consoles = useAsync(() => adminApi<{ items: ConsoleUnit[] }>("admin_consoles").then((r) => r.items), [nonce]);
  const maint = useAsync(() => adminApi<{ items: MaintenanceRecord[] }>("admin_maintenance").then((r) => r.items), [nonce]);

  const overdue = useMemo(
    () => (maint.data ?? []).filter((m) => m.status !== "resolved" && (m.priority === "high" || m.priority === "critical")),
    [maint.data],
  );

  async function dispatchEngineers() {
    if (busy || overdue.length === 0) return;
    setBusy(true);
    try {
      await Promise.all(overdue.map((m) => adminApi("admin_maintenance_update", { method: "POST", body: { id: m.id, status: "in_progress" } })));
      toast(`Dispatched engineers for ${overdue.length} unit${overdue.length === 1 ? "" : "s"}.`);
      reload();
      pingAlerts();
    } catch {
      toast("Could not dispatch engineers.", "err");
    } finally {
      setBusy(false);
    }
  }

  async function submitAdd() {
    if (busy) return;
    setBusy(true);
    try {
      await adminApi("admin_console_create", {
        method: "POST",
        body: {
          unit_code: unit.unit_code, name: unit.name.trim() || null, model: unit.model,
          serial_number: unit.serial_number || null,
          tracker_id: unit.tracker_id.trim() || null,
          condition_grade: unit.condition_grade,
        },
      });
      toast(`Console ${unit.unit_code} added to fleet.`);
      setAddOpen(false);
      setUnit({ name: "", unit_code: "", model: PS5_MODELS[0] as string, serial_number: "", tracker_id: "", condition_grade: "excellent" });
      reload();
    } catch (e) {
      toast(e instanceof Error && e.message === "duplicate_unit_code" ? "That unit code already exists." : "Could not add console.", "err");
    } finally {
      setBusy(false);
    }
  }

  async function submitSchedule() {
    if (busy || !sched.console_id) return;
    setBusy(true);
    try {
      await adminApi("admin_maintenance_create", {
        method: "POST",
        body: {
          console_id: sched.console_id, issue: sched.issue,
          priority: sched.priority, engineer: sched.engineer || null, status: "open",
          cost: sched.cost.trim() === "" ? null : Number(sched.cost),
        },
      });
      toast("Maintenance scheduled.");
      setSchedOpen(false);
      setSched({ console_id: "", issue: "", priority: "medium", engineer: "", cost: "" });
      reload();
      pingAlerts();
    } catch {
      toast("Could not schedule maintenance.", "err");
    } finally {
      setBusy(false);
    }
  }

  const fleetRef = useRef<HTMLDivElement>(null);

  function scrollFleet(dir: 1 | -1) {
    const el = fleetRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth, behavior: "smooth" });
  }

  const s = stats.data;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>PS5 Inventory &amp; Asset Command</h1>
          <p>Audit physical devices, follow rental and repair status, and locate consoles through their tracker.</p>
        </div>
        <button className="btn btn-primary" type="button" onClick={() => setAddOpen(true)}>
          <Ic name="plus" size={16} /> Add Console Unit
        </button>
      </div>

      <div className="grid stats5">
        <StatCard label="Total units" value={s?.consoles_total ?? "—"} sub="All managed assets" />
        <StatCard label="Available now" value={s?.consoles_available ?? "—"} sub="Ready for dispatch" tone="green" border="green" />
        <StatCard label="Rented out" value={s?.consoles_rented ?? "—"} sub="Generating active revenue" tone="cyan" />
        <StatCard label="In maintenance" value={s?.consoles_maintenance ?? "—"} sub="Awaiting service clearance" tone="gold" border="gold" />
        <StatCard label="Retired assets" value={s?.consoles_retired ?? "—"} sub="End-of-life catalog archive" tone="gray" />
      </div>

      {overdue.length > 0 ? (
        <div className="banner gold">
          <span className="ico">⚠️</span>
          <p className="grow">
            <strong>Overdue maintenance flag:</strong>{" "}
            {overdue.length} console unit{overdue.length === 1 ? "" : "s"} ({overdue.map((m) => m.unit_code).join(" & ")}) require critical safety review.
          </p>
          <button className="btn btn-gold btn-sm" type="button" onClick={dispatchEngineers} disabled={busy}>
            Dispatch Engineers
          </button>
        </div>
      ) : null}

      <div className="adm-section">
        <div>
          <h2>Fleet Status Grid</h2>
          <span className="hint">{consoles.data?.length ?? 0} units tracked — scroll sideways to view other units</span>
        </div>
        {(consoles.data?.length ?? 0) > 1 ? (
          <div className="fleet-nav">
            <button className="btn btn-ghost btn-sm" type="button" aria-label="Previous console" onClick={() => scrollFleet(-1)}>‹</button>
            <button className="btn btn-ghost btn-sm" type="button" aria-label="Next console" onClick={() => scrollFleet(1)}>›</button>
          </div>
        ) : null}
      </div>

      {consoles.loading ? <div className="spinner" /> : null}
      {!consoles.loading && consoles.error ? <p className="form-error">{consoles.error}</p> : null}
      {!consoles.loading && consoles.data && consoles.data.length === 0 ? (
        <div className="empty"><strong>No consoles yet</strong>Add your first PS5 unit to start tracking the fleet.</div>
      ) : null}

      <div className="fleet-grid" ref={fleetRef}>
        {(consoles.data ?? []).map((c) => (
          <div className={`fleet-card ${c.status}`} key={c.id}>
            <div className="fc-img"><img src={FLEET_IMG} alt="" loading="lazy" /></div>
            <div className="fc-top">
              <span className="unit">{c.unit_code}</span>
              <Badge tone={CONSOLE_STATUS_TONE[c.status]}>{CONSOLE_STATUS_LABEL[c.status]}</Badge>
            </div>
            {c.name ? <div className="fc-name">{c.name}</div> : null}
            <div className="meta">
              <span>Model:</span><b>{c.model}</b>
              <span>S/N:</span><b className="mono">{c.serial_number ?? "—"}</b>
            </div>
            <div className="meta">
              <span>Cond:</span><b style={{ color: `var(--${CONDITION_TONE[c.condition_grade] === "gray" ? "dim" : CONDITION_TONE[c.condition_grade]})` }}>{CONDITION_LABEL[c.condition_grade]}</b>
              <span>Last audit:</span><b>{fmtDay(c.last_audit_at)}</b>
              <span>Tracker:</span><b className="mono">{c.tracker_id ?? "Not linked"}</b>
              <span>Renter:</span><b>{c.current_renter ?? "None"}</b>
              <span>Rentals:</span><b className="mono gold">{c.rentals_count}</b>
            </div>
            <div className="fc-actions" style={{ flexWrap: "wrap" }}>
              <button className="btn btn-ghost btn-sm" style={{ flex: "1 1 30%" }} type="button" onClick={() => setAssetsFor(c)}>
                Assets
              </button>
              <button className="btn btn-ghost btn-sm" style={{ flex: "1 1 30%" }} type="button" onClick={() => setLocateFor(c)}>
                Locate
              </button>
              <button className="btn btn-ghost btn-sm" style={{ flex: "1 1 30%" }} type="button" onClick={() => setLogsFor(c)}>
                Tech logs
              </button>
              <button className="btn btn-ghost btn-sm" style={{ flex: "1 1 30%" }} type="button" onClick={() => setEditFor(c)}>
                Edit unit
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="card" style={{ marginTop: 26 }}>
        <div className="adm-section" style={{ margin: "0 0 16px" }}>
          <div>
            <h2>Active Engineering &amp; Repair Registry</h2>
            <span className="hint">Track repair cycles, fan thermal performance, and optical block replacements.</span>
          </div>
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setSchedOpen(true)}>
            <Ic name="plus" size={14} /> Schedule Maintenance
          </button>
        </div>

        {maint.loading ? <div className="spinner" /> : null}
        {!maint.loading && maint.data && maint.data.length === 0 ? (
          <div className="empty"><strong>No open repairs</strong>The fleet is healthy — nothing in the repair registry.</div>
        ) : null}
        {!maint.loading && maint.data && maint.data.length > 0 ? (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr><th>Unit ID</th><th>Issue description</th><th>Priority</th><th>Assigned tech</th><th>Cost</th><th>Cycle status</th><th>Opened</th><th></th></tr>
              </thead>
              <tbody>
                {maint.data.map((m) => (
                  <tr key={m.id}>
                    <td className="mono cyan">{m.unit_code}</td>
                    <td>{m.issue}{m.status === "resolved" && m.notes ? <div style={{ color: "var(--dim)", fontSize: ".78rem" }}>Fix: {m.notes}</div> : null}</td>
                    <td><Badge tone={PRIORITY_TONE[m.priority]}>{m.priority}</Badge></td>
                    <td>{m.engineer ?? "—"}</td>
                    <td className="mono">{m.cost != null ? fmtTZS(m.cost) : "—"}</td>
                    <td><Badge tone={MAINT_STATUS_TONE[m.status]}>{titleCase(m.status)}</Badge></td>
                    <td className="mono">{fmtDay(m.opened_at)}</td>
                    <td>
                      {m.status !== "resolved" ? (
                        <button className="btn btn-ghost btn-sm" type="button" onClick={() => setResolveFor(m)} disabled={busy}>Resolve</button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>

      <Modal
        open={addOpen}
        title="Add console unit"
        sub="Register a new PS5 in the managed fleet."
        onClose={() => setAddOpen(false)}
        footer={<>
          <button className="btn btn-ghost" type="button" onClick={() => setAddOpen(false)}>Cancel</button>
          <button className="btn btn-primary" type="button" onClick={submitAdd} disabled={busy || !unit.unit_code || !unit.model}>Add unit</button>
        </>}
      >
        <Field label="Console name (optional)"><input value={unit.name} onChange={(e) => setUnit({ ...unit, name: e.target.value })} placeholder="e.g. Living room unit" maxLength={80} /></Field>
        <div className="field-row">
          <Field label="Unit code"><input value={unit.unit_code} onChange={(e) => setUnit({ ...unit, unit_code: e.target.value })} placeholder="PS5-009" /></Field>
          <Field label="Model">
            <select value={unit.model} onChange={(e) => setUnit({ ...unit, model: e.target.value })}>
              {PS5_MODELS.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </Field>
        </div>
        <div className="field-row">
          <Field label="Serial number"><input value={unit.serial_number} onChange={(e) => setUnit({ ...unit, serial_number: e.target.value })} placeholder="FC348821990" /></Field>
          <Field label="Tracker device ID"><input value={unit.tracker_id} onChange={(e) => setUnit({ ...unit, tracker_id: e.target.value })} placeholder="e.g. TK-4821 (optional)" /></Field>
        </div>
        <Field label="Condition">
          <select value={unit.condition_grade} onChange={(e) => setUnit({ ...unit, condition_grade: e.target.value })}>
            {CONDITION_OPTIONS.map((o) => <option key={o} value={o}>{CONDITION_LABEL[o]}</option>)}
          </select>
        </Field>
        <p style={{ color: "var(--dim)", fontSize: ".82rem", marginTop: 4 }}>
          New units start as Available. Status switches to Rented during a rental and to Maintenance while a repair ticket is open.
        </p>
      </Modal>

      <Modal
        open={schedOpen}
        title="Schedule maintenance"
        sub="Open a repair ticket against a fleet unit."
        onClose={() => setSchedOpen(false)}
        footer={<>
          <button className="btn btn-ghost" type="button" onClick={() => setSchedOpen(false)}>Cancel</button>
          <button className="btn btn-primary" type="button" onClick={submitSchedule} disabled={busy || !sched.console_id || sched.issue.trim().length < 2}>Schedule</button>
        </>}
      >
        <Field label="Console unit">
          <select value={sched.console_id} onChange={(e) => setSched({ ...sched, console_id: e.target.value })}>
            <option value="">Select a unit…</option>
            {(consoles.data ?? []).map((c) => <option key={c.id} value={c.id}>{c.unit_code} — {c.model}</option>)}
          </select>
        </Field>
        <Field label="Issue description"><input value={sched.issue} onChange={(e) => setSched({ ...sched, issue: e.target.value })} placeholder="Controller stick drift & optical drive cleaning" /></Field>
        <div className="field-row">
          <Field label="Priority">
            <select value={sched.priority} onChange={(e) => setSched({ ...sched, priority: e.target.value })}>
              {PRIORITY_OPTIONS.map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}
            </select>
          </Field>
          <Field label="Assigned tech"><input value={sched.engineer} onChange={(e) => setSched({ ...sched, engineer: e.target.value })} placeholder="Nassor J." /></Field>
        </div>
        <Field label="Estimated cost (TSh, optional)"><input type="number" min={0} value={sched.cost} onChange={(e) => setSched({ ...sched, cost: e.target.value })} placeholder="e.g. 45000" /></Field>
      </Modal>

      {logsFor ? <TechLogsModal unit={logsFor} onClose={() => setLogsFor(null)} /> : null}
      {editFor ? <EditConsoleModal unit={editFor} onClose={() => setEditFor(null)} onSaved={reload} /> : null}
      {locateFor ? <LocationModal unit={locateFor} onClose={() => setLocateFor(null)} /> : null}
      {assetsFor ? <ConsoleAssetsModal unit={assetsFor} onClose={() => setAssetsFor(null)} onSaved={reload} /> : null}
      {resolveFor ? <ResolveModal record={resolveFor} onClose={() => setResolveFor(null)} onSaved={() => { reload(); pingAlerts(); }} /> : null}
    </>
  );
}
