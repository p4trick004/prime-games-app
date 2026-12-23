// Guards the booking-wizard step rules that used to live inline in the Browse
// page. The modal must not let a customer advance past an incomplete step.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const portal = path.join(root, "portal");

const { build } = await import(pathToFileURL(path.join(portal, "node_modules/esbuild/lib/main.js")).href);
const outDir = await mkdtemp(path.join(os.tmpdir(), "prime-booking-"));
const outfile = path.join(outDir, "bookingFlow.mjs");
await build({
  entryPoints: [path.join(portal, "src/lib/bookingFlow.ts")],
  outfile,
  absWorkingDir: portal,
  bundle: true,
  format: "esm",
  platform: "node",
  logLevel: "silent",
});
const { BOOKING_STEPS, canAdvance, isDraftDirty, isFridayDate, nextFriday } = await import(pathToFileURL(outfile).href);

const today = "2026-11-28"; // Saturday
const friday = "2026-12-04";
const gate = (over = {}) => ({
  pkg: "starter",
  startDate: today,
  startTime: "10:00",
  today,
  customLocation: false,
  address: "",
  ...over,
});

test("the wizard is three stages: plan & schedule, payment & delivery, then confirm", () => {
  assert.deepEqual(BOOKING_STEPS.map((s) => s.key), ["plan", "payment", "confirm"]);
  assert.equal(BOOKING_STEPS.length, 3);
});

test("step 0 needs a package, a valid future date and time", () => {
  assert.equal(canAdvance(0, gate({ pkg: null })), false);
  assert.equal(canAdvance(0, gate()), true);
  assert.equal(canAdvance(0, gate({ startDate: "2026-11-27" })), false);
  assert.equal(canAdvance(0, gate({ startDate: today })), true);
  assert.equal(canAdvance(0, gate({ startTime: "" })), false);
  assert.equal(canAdvance(0, gate({ startTime: "25:00" })), false);
  assert.equal(canAdvance(0, gate({ startTime: "21:00" })), true);
});

test("weekend rentals may only start on a Friday", () => {
  assert.equal(canAdvance(0, gate({ pkg: "weekend", startDate: "2026-11-28" })), false);
  assert.equal(canAdvance(0, gate({ pkg: "weekend", startDate: "2026-12-01" })), false);
  assert.equal(canAdvance(0, gate({ pkg: "weekend", startDate: friday })), true);
  assert.equal(canAdvance(0, gate({ pkg: "night", startDate: "2026-11-28" })), true);
});

test("isFridayDate and nextFriday match the weekend rule", () => {
  assert.equal(isFridayDate(friday), true);
  assert.equal(isFridayDate("2026-11-28"), false);
  assert.equal(nextFriday("2026-11-28"), friday);
  assert.equal(nextFriday(friday), friday);
  assert.equal(nextFriday("2026-11-30"), friday);
});

test("step 1 only asks for an address when the location is not the default", () => {
  assert.equal(canAdvance(1, gate()), true, "saved address needs nothing");
  assert.equal(canAdvance(1, gate({ address: "ab", customLocation: false })), true);
  assert.equal(canAdvance(1, gate({ customLocation: true, address: "" })), false);
  assert.equal(canAdvance(1, gate({ customLocation: true, address: "  ab " })), false);
  assert.equal(canAdvance(1, gate({ customLocation: true, address: "abc" })), true);
  assert.equal(canAdvance(2, gate()), false, "confirm is the last step");
  assert.equal(canAdvance(-1, gate()), false);
});

test("a pristine first step is not dirty", () => {
  const clean = { pkg: null, customLocation: false, address: "" };
  assert.equal(isDraftDirty(clean), false);
});

test("any chosen plan or location change protects the draft", () => {
  const clean = { pkg: null, customLocation: false, address: "" };
  assert.equal(isDraftDirty({ ...clean, pkg: "starter" }), true);
  assert.equal(isDraftDirty({ ...clean, customLocation: true }), true);
  assert.equal(isDraftDirty({ ...clean, address: "Goba, near Kimara Corner" }), true);
});
