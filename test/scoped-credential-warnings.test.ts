import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyScopedCredentialExpiry,
  evaluateScopedCredentialWarnings,
  formatScopedCredentialExpiryDetail,
  SCOPED_CREDENTIAL_CRITICAL_WINDOW_MS,
  SCOPED_CREDENTIAL_WARNING_WINDOW_MS,
} from "../src/client/src/scoped-credential-warnings.js";
import type { ScopedCredentialMetadata } from "../src/shared/protocol.js";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const NOW = Date.UTC(2026, 11, 13, 23, 0, 0);

const cred = (
  kind: ScopedCredentialMetadata["kind"],
  deltaMs: number,
  rotatable = true,
): ScopedCredentialMetadata => ({
  kind,
  issuedAt: NOW - 30 * DAY_MS,
  expiresAt: NOW + deltaMs,
  rotatable,
});

test("evaluateScopedCredentialWarnings returns null when credentials are absent or healthy", () => {
  assert.equal(evaluateScopedCredentialWarnings(undefined, NOW).level, null);
  assert.equal(evaluateScopedCredentialWarnings([], NOW).level, null);

  const healthy = evaluateScopedCredentialWarnings(
    [
      cred("helper", SCOPED_CREDENTIAL_WARNING_WINDOW_MS + HOUR_MS),
      cred("automation", 365 * DAY_MS),
    ],
    NOW,
  );
  assert.equal(healthy.level, null);
  assert.deepEqual(healthy.items, []);
  assert.equal(healthy.signature, "");
});

test("evaluateScopedCredentialWarnings classifies warning, critical, and expired windows", () => {
  const warning = evaluateScopedCredentialWarnings([cred("helper", 10 * DAY_MS)], NOW);
  assert.equal(warning.level, "warning");
  assert.match(warning.headline, /Scoped helper credential expires in 10 days/);
  assert.equal(warning.items.length, 1);

  const critical = evaluateScopedCredentialWarnings(
    [cred("helper", SCOPED_CREDENTIAL_CRITICAL_WINDOW_MS - 12 * HOUR_MS)],
    NOW,
  );
  assert.equal(critical.level, "critical");
  assert.match(critical.headline, /Scoped helper credential expires in 3 days/);

  const expiredHelper = evaluateScopedCredentialWarnings([cred("helper", -6 * HOUR_MS)], NOW);
  assert.equal(expiredHelper.level, "expired");
  assert.equal(expiredHelper.headline, "Scoped helper credential expired");
  assert.match(expiredHelper.detail, /Agent hooks and sidebar status updates fail/);

  const expiredBoth = evaluateScopedCredentialWarnings(
    [cred("automation", -2 * DAY_MS), cred("helper", -4 * HOUR_MS)],
    NOW,
  );
  assert.equal(expiredBoth.level, "expired");
  assert.equal(expiredBoth.headline, "Scoped automation and helper credentials expired");
  assert.match(expiredBoth.detail, /CLI automation/);
});

test("evaluateScopedCredentialWarnings prioritizes expired items and changes signature on escalation", () => {
  const expiring = cred("helper", 5 * DAY_MS);
  const atWarning = evaluateScopedCredentialWarnings([expiring], NOW);
  const atCritical = evaluateScopedCredentialWarnings([expiring], NOW + 3 * DAY_MS);
  const atExpired = evaluateScopedCredentialWarnings([expiring], NOW + 6 * DAY_MS);

  assert.equal(atWarning.level, "warning");
  assert.equal(atCritical.level, "critical");
  assert.equal(atExpired.level, "expired");
  assert.notEqual(atWarning.signature, atCritical.signature);
  assert.notEqual(atCritical.signature, atExpired.signature);

  const mixed = evaluateScopedCredentialWarnings(
    [cred("automation", 10 * DAY_MS), cred("helper", -30 * 60_000)],
    NOW,
  );
  assert.equal(mixed.level, "expired");
  assert.equal(mixed.items[0]!.credential.kind, "helper");
  assert.equal(mixed.headline, "Scoped helper credential expired");
});

test("classifyScopedCredentialExpiry and formatScopedCredentialExpiryDetail format clear status copy", () => {
  assert.equal(classifyScopedCredentialExpiry(cred("helper", -1), NOW), "expired");
  assert.equal(classifyScopedCredentialExpiry(cred("helper", 2 * DAY_MS), NOW), "critical");
  assert.equal(classifyScopedCredentialExpiry(cred("helper", 10 * DAY_MS), NOW), "warning");
  assert.equal(classifyScopedCredentialExpiry(cred("helper", 30 * DAY_MS), NOW), "ok");

  assert.equal(
    formatScopedCredentialExpiryDetail(cred("helper", -5 * HOUR_MS, true), "2026-12-13", NOW, true),
    "EXPIRED 5 hours ago (2026-12-13)",
  );
  assert.equal(
    formatScopedCredentialExpiryDetail(cred("helper", -5 * HOUR_MS, true), "2026-12-13", NOW, false),
    "EXPIRED 5 hours ago (2026-12-13) / sign in with password to rotate",
  );
  assert.equal(
    formatScopedCredentialExpiryDetail(cred("automation", 4 * DAY_MS, false), "2026-12-17", NOW, true),
    "expires in 4 days (2026-12-17) / environment-backed",
  );
  assert.equal(
    formatScopedCredentialExpiryDetail(cred("helper", 90 * DAY_MS, true), "2027-03-13", NOW, true),
    "expires 2027-03-13",
  );
});
