import { describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { FakeHost } from "./fakehost.ts";
import { makeZip, man } from "./helpers.ts";
import { Manager } from "../src/core/manager.ts";
import { openIndex } from "../src/core/trust.ts";
import { revokes } from "../src/core/revoke.ts";
import type { ModIndex } from "../src/core/types.ts";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const SERVER = "http://127.0.0.1:8790";
const V2 = SERVER + "/api/mods/index-v2";
const V1 = SERVER + "/api/mods/index";
const HOME = "C:\\Users\\t\\AppData\\Local\\SirFallenModManagerNext";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function signed(idx: unknown) {
  const text = JSON.stringify(idx);
  return JSON.stringify({ index: text, sig: nodeSign("sha256", Buffer.from(text), privateKey).toString("base64") });
}
const v2man = (id: string, extra = {}) => man(id, "1.0.0", { manifest: 2, sf_api: 2, description: "A mod.", authors: ["me"], requires: { modapi: ">=1.0.0" }, ...extra });
const tasZip = makeZip({ "sfmods/tas/manifest.json": JSON.stringify(v2man("tas")) });
function v2index(seq: number, extra: Partial<ModIndex> = {}): ModIndex {
  return {
    format: 2,
    seq,
    generated: "2026-12-11T12:00:00Z",
    mods: [{ id: "tas", version: "1.0.0", type: "code", sha256: sha(tasZip), size: tasZip.length, urls: ["https://mirror.example/tas.zip", "http://evil.example/tas.zip"], manifest: v2man("tas"), changelog: "" }],
    revoked: [],
    ...extra,
  };
}
function mgr(h: FakeHost) {
  const m = new Manager(h, "B");
  m.indexKey = PEM;
  return m;
}

describe("index v2: opening (SPEC 9.1, 9.2)", () => {
  it("checks every entry and drops download URLs the edition doesn't allow", async () => {
    const idx = await openIndex(JSON.parse(signed(v2index(1))), PEM);
    if (typeof idx === "string") throw new Error(idx);
    expect(idx.mods[0].urls).toEqual(["https://mirror.example/tas.zip"]);
    const bad = (e: object) => openIndex(JSON.parse(signed(v2index(1, { mods: [{ ...v2index(1).mods[0], ...e }] }))), PEM);
    expect(await bad({ version: "2.0.0" })).toMatch(/bad entry/);
    expect(await bad({ manifest: man("tas", "1.0.0") })).toMatch(/bad entry/); // not a v2 manifest
    expect(await bad({ type: "pack" })).toMatch(/bad entry/);
    expect(await bad({ sha256: "nope" })).toMatch(/bad entry/);
    expect(await bad({ id: "..\\x", manifest: v2man("..\\x") })).toMatch(/bad entry/); // becomes a path
    expect(await bad({ version: "1.0.0\\..\\..", manifest: v2man("tas", { version: "1.0.0\\..\\.." }) })).toMatch(/bad entry/);
    const revs = await openIndex(JSON.parse(signed(v2index(1, { revoked: [{ sha256: 5, reason: "x" }, { id: "tas", versions: "*", reason: "y" }] as never }))), PEM);
    if (typeof revs === "string") throw new Error(revs);
    expect(revs.revoked).toEqual([{ id: "tas", versions: "*", reason: "y" }]); // a non-text sha256 would crash revokes()
    expect(await openIndex(JSON.parse(signed({ ...v2index(1), seq: "x" })), PEM)).toMatch(/seq/);
  });
});

describe("index v2: fetching (SPEC 9.1-9.4)", () => {
  it("fetches v2, caches it, stores seq, and sends no game key in the next edition", async () => {
    const h = new FakeHost();
    h.http.set(V2, { status: 200, text: signed(v2index(5)) });
    const m = mgr(h);
    const r = await m.fetchIndex();
    if (typeof r === "string") throw new Error(r);
    expect(r).toMatchObject({ fresh: true, note: "" });
    expect(await m.storedSeq()).toBe(5);
    expect(h.httpCalls[0]).toEqual({ url: V2, headers: {} });
    expect(await h.exists(`${HOME}\\index_cache.json`)).toBe(true);
  });
  it("refuses an older seq (keeps the cache), and v1 once a v2 list was accepted", async () => {
    const h = new FakeHost();
    h.http.set(V2, { status: 200, text: signed(v2index(5)) });
    const m = mgr(h);
    await m.fetchIndex();
    h.http.set(V2, { status: 200, text: signed(v2index(4)) });
    h.http.set(V1, { status: 200, text: signed({ format: 1, generated: 1, mods: [] }) });
    const r = await m.fetchIndex();
    if (typeof r === "string") throw new Error(r);
    expect(r.fresh).toBe(false);
    expect(r.index.seq).toBe(5);
    expect(r.note).toMatch(/Offline: using the mod list from 2026-12-11/);
    expect(h.httpCalls.some((c) => c.url === V1)).toBe(false);
  });
  it("falls back to the v1 endpoint when there is no v2 yet and none was ever accepted", async () => {
    const h = new FakeHost();
    h.http.set(V1, { status: 200, text: signed({ format: 1, generated: 1, mods: [{ id: "tas", version: "1.0.0", sha256: "a".repeat(64), size: 1, manifest: man("tas", "1.0.0"), changelog: "" }] }) });
    const r = await mgr(h).fetchIndex();
    if (typeof r === "string") throw new Error(r);
    expect(r.index.format).toBe(1);
  });
  it("says the server is busy on 429/503, and uses the cache offline", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    h.http.set(V2, { status: 503, text: "" });
    expect(await m.fetchIndex()).toBe("The server is busy. Try again later.");
    h.http.set(V2, { status: 200, text: signed(v2index(2)) });
    await m.fetchIndex();
    h.http.set(V2, { status: -1, text: "" }); // connection refused
    const r = await m.fetchIndex();
    expect(typeof r !== "string" && r.note).toMatch(/^Offline/);
    h.http.set(V2, { status: 429, text: "" });
    const r2 = await m.fetchIndex();
    expect(typeof r2 !== "string" && r2.note).toMatch(/busy.*Offline/);
  });
  it("a tampered cache isn't used", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    h.http.set(V2, { status: 200, text: signed(v2index(2)) });
    await m.fetchIndex();
    const c = JSON.parse(h.text(`${HOME}\\index_cache.json`));
    c.index = c.index.replace('"seq":2', '"seq":9');
    h.put(`${HOME}\\index_cache.json`, JSON.stringify(c));
    expect(await m.cachedIndex()).toBeNull();
  });
});

describe("downloads (SPEC 9.2)", () => {
  it("tries the entry's URLs in order, then the server's blob URL; a wrong file is deleted and the next tried", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    h.urls.set("https://mirror.example/tas.zip", makeZip({ evil: "x" }));
    h.blobs.set(sha(tasZip), tasZip);
    const idx = await openIndex(JSON.parse(signed(v2index(1))), PEM);
    if (typeof idx === "string") throw new Error(idx);
    const a = (await m.available(idx)).find((x) => x.id === "tas")!;
    const p = await m.ensureDownloaded(a);
    expect(sha(await h.readBytes(p))).toBe(sha(tasZip));
    expect(h.downloads.map((d) => d.url)).toEqual(["https://mirror.example/tas.zip", `${SERVER}/api/mods/blob/${sha(tasZip)}`]);
    expect(h.downloads.every((d) => !("X-Game-Key" in d.headers))).toBe(true);
  });
  it("sends the game key only to the server's own host", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    await m.saveSettings({ ...(await m.settings()), serverUrl: "https://my.server:8443", gameKey: "k" });
    h.urls.set("https://mirror.example/tas.zip", 404);
    h.blobs.set(sha(tasZip), tasZip);
    const idx = await openIndex(JSON.parse(signed(v2index(1))), PEM);
    if (typeof idx === "string") throw new Error(idx);
    await m.ensureDownloaded((await m.available(idx)).find((x) => x.id === "tas")!);
    expect(h.downloads.map((d) => d.headers)).toEqual([{}, { "X-Game-Key": "k" }]);
  });
  it("refuses a download with the right hash but an unsafe zip", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    const bad = makeZip({ "sfmods/tas/manifest.json": JSON.stringify(v2man("tas")), "x/run.dll": "MZ" });
    h.blobs.set(sha(bad), bad);
    const idx = await openIndex(JSON.parse(signed(v2index(1, { mods: [{ ...v2index(1).mods[0], sha256: sha(bad), size: bad.length, urls: [] }] }))), PEM);
    if (typeof idx === "string") throw new Error(idx);
    await expect(m.ensureDownloaded((await m.available(idx)).find((x) => x.id === "tas")!)).rejects.toThrow(/isn't a safe mod zip/);
  });
});

describe("revocation, and mods the list dropped (SPEC 9.4)", () => {
  it("matches by sha256, or by id and version range", () => {
    expect(revokes({ sha256: "AB", reason: "x" }, { id: "a", version: "1.0.0", sha256: "ab" })).toBe(true);
    expect(revokes({ id: "a", versions: "*", reason: "x" }, { id: "a", version: "3.0.0" })).toBe(true);
    expect(revokes({ id: "a", versions: "<1.0.0", reason: "x" }, { id: "a", version: "1.0.0" })).toBe(false);
    expect(revokes({ sha256: "cd", id: "a", version: "1.0.0", reason: "x" }, { id: "a", version: "1.0.0", sha256: "ab" })).toBe(false);
    expect(revokes({ id: "a", version: "1.0.0", reason: "x" }, { id: "a", version: "1.0.0" })).toBe(true);
  });
  it("turns withdrawn mods off everywhere, deletes their zips, removes local copies, says so once", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    h.put(`${HOME}\\mods\\tas\\1.0.0.zip`, tasZip);
    const evil = makeZip({ "sfmods/evil_mod/manifest.json": JSON.stringify(v2man("evil_mod", { name: "Evil" })) });
    h.put("C:\\dl\\evil.zip", evil);
    expect(typeof (await m.importLocalZip("C:\\dl\\evil.zip"))).toBe("object");
    await m.saveProfiles({
      active: "A",
      profiles: [
        { name: "A", mods: { tas: { enabled: true }, evil_mod: { enabled: true }, bhop_fix: { enabled: true } }, configs: { bhop_fix: {} } },
        { name: "B", mods: { evil_mod: { enabled: true } }, configs: {} },
      ],
    });
    const idx = v2index(3, { mods: [], revoked: [{ id: "evil_mod", versions: "*", reason: "Malware", at: "2026-12-12" }, { sha256: sha(tasZip), id: "tas", version: "1.0.0", reason: "Crashes on load" }] });
    const notices = await m.applyIndexRules(idx);
    expect(notices.sort()).toEqual([
      "Evil 1.0.0 was withdrawn: Malware. It has been turned off.",
      "tas 1.0.0 was withdrawn: Crashes on load. It has been turned off.",
    ]);
    const { profiles } = await m.profiles();
    // none of them is in the list any more, so they leave the profiles too
    expect(profiles[0].mods).toEqual({});
    expect(profiles[0].configs).toEqual({});
    expect(profiles[1].mods).toEqual({});
    expect(await h.exists(`${HOME}\\mods\\tas\\1.0.0.zip`)).toBe(false);
    expect(await m.localMods()).toEqual([]);
    expect(await m.importLocalZip("C:\\dl\\evil.zip")).toMatch(/withdrawn: Malware/);
    expect(await m.applyIndexRules(idx)).toEqual([]); // once
  });
  it("drops mods the list no longer has: out of every profile, downloads deleted, no notice", async () => {
    const h = new FakeHost();
    const m = mgr(h);
    h.put(`${HOME}\\mods\\tas\\1.0.0.zip`, tasZip);
    h.put(`${HOME}\\mods\\unlock_everything\\1.0.0.zip`, tasZip);
    await m.saveProfiles({
      active: "A",
      profiles: [{ name: "A", mods: { tas: { enabled: true }, unlock_everything: { enabled: true } }, configs: { unlock_everything: { x: 1 } } }],
    });
    const idx = v2index(4); // lists tas only
    expect(await m.applyIndexRules(idx)).toEqual([]);
    const { profiles } = await m.profiles();
    expect(profiles[0].mods).toEqual({ tas: { enabled: true } });
    expect(profiles[0].configs).toEqual({});
    expect(await h.exists(`${HOME}\\mods\\unlock_everything\\1.0.0.zip`)).toBe(false);
    expect(await h.exists(`${HOME}\\mods\\tas\\1.0.0.zip`)).toBe(true);
    // without a list (offline, nothing cached) nothing is dropped
    await m.saveProfiles({ active: "A", profiles: [{ name: "A", mods: { gone: { enabled: true } }, configs: {} }] });
    await m.applyIndexRules(null);
    expect((await m.profiles()).profiles[0].mods).toEqual({ gone: { enabled: true } });
  });
});
