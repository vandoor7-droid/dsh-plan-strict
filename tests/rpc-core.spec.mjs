import test from "node:test";
import assert from "node:assert/strict";
import { parseClientRequest, planStrictRpc, RPC_METHOD } from "../lib/rpc-core.js";

const envelope = (endpoint, payload) => ({ type: "client-request", rpcId: "r1", method: RPC_METHOD, payload: { endpoint, payload } });

test("parseClientRequest accepts valid envelope", () => {
  const r = parseClientRequest(envelope("status", {}));
  assert.equal(r.ok, true);
  assert.equal(r.endpoint, "status");
});

test("parseClientRequest rejects bad envelopes", () => {
  assert.equal(parseClientRequest(null).ok, false);
  assert.equal(parseClientRequest({ type: "x" }).ok, false);
  assert.equal(parseClientRequest(envelope("status", {}).method && { type: "client-request", rpcId: "r", method: "other", payload: { endpoint: "status" } }).ok, false);
  assert.equal(parseClientRequest({ type: "client-request", rpcId: "r", method: RPC_METHOD, payload: { endpoint: "status", extra: 1 } }).ok, false);
  assert.equal(parseClientRequest({ type: "client-request", rpcId: "r", method: RPC_METHOD, payload: { payload: {} } }).ok, false);
});

test("endpoints: status / set / unknown", async () => {
  let asked = null;
  const rpc = planStrictRpc({
    status: () => ({ purgeInstalled: true }),
    set: (strict) => { asked = strict; return { ok: true, value: { restartRequired: true } }; },
  });
  const s = await rpc("status", {});
  assert.equal(s.ok, true);
  assert.equal(s.value.purgeInstalled, true);
  assert.equal((await rpc("status", { x: 1 })).ok, false);
  const set = await rpc("set", { strict: true });
  assert.equal(set.ok, true);
  assert.equal(asked, true);
  assert.equal((await rpc("set", { strict: "yes" })).ok, false);
  assert.equal((await rpc("nope", {})).error.code, "unknown-endpoint");
});

test('endpoints: features / setFeature validate payloads', async () => {
  const calls = []
  const rpc = planStrictRpc({
    status: () => ({ ok: true }),
    set: (s) => { calls.push(['set', s]); return { ok: true } },
    features: () => ({ approvalNotice: true, planGuard: false }),
    setFeatures: (patch) => { calls.push(['features', patch]); return { ok: true, value: { features: { ...patch } } } },
  })
  assert.deepEqual(await rpc('features', {}), { ok: true, value: { approvalNotice: true, planGuard: false } })
  assert.equal((await rpc('features', { x: 1 })).ok, false, 'features rejects a payload')
  assert.equal((await rpc('setFeature', {})).ok, false, 'empty patch is refused')
  assert.equal((await rpc('setFeature', { nope: true })).ok, false, 'unknown key is refused')
  assert.equal((await rpc('setFeature', { approvalNotice: 'yes' })).ok, false, 'non-boolean is refused')
  const applied = await rpc('setFeature', { features: { planGuard: true } })
  assert.equal(applied.ok, true)
  assert.deepEqual(calls.at(-1), ['features', { planGuard: true }])
  const reminder = await rpc('setFeature', { features: { planReminder: false } })
  assert.equal(reminder.ok, true, 'planReminder is an accepted key')
  assert.deepEqual(calls.at(-1), ['features', { planReminder: false }])
  assert.equal((await rpc('setFeature', { planGate: true })).ok, false, 'planGate is never accepted')
})

test('features: absent implementation returns all three defaults on', async () => {
  const rpc = planStrictRpc({ status: () => ({}), set: () => ({ ok: true }) })
  const result = await rpc('features', {})
  assert.equal(result.ok, true)
  assert.deepEqual(result.value, { approvalNotice: true, planGuard: true, planReminder: true })
})

test('setFeature: absent implementation fails soft with unsupported', async () => {
  const rpc = planStrictRpc({ status: () => ({}), set: () => ({ ok: true }) })
  const result = await rpc('setFeature', { approvalNotice: false })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'unsupported')
})
