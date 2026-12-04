import "./support/env";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import * as text from "../src/common/text";
import { DatabaseService } from "../src/db/database.service";
import { env } from "../src/env";
import { ListenbrainzService, type Candidate } from "../src/integrations/listenbrainz.service";

mock.method(text as { sleep: (ms: number) => Promise<unknown> }, "sleep", async () => undefined);

const GENRES: Record<string, string> = { D: "drum and bass", H: "house", J: "jazz", N: "drum and bass" };
const DAY = 24 * 3600;
const artists = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);

interface FakeListen {
  listened_at: number;
  track_metadata: unknown;
}

/**
 * @description A listen as ListenBrainz returns it, mapped to MusicBrainz (fake MBIDs derived from the names).
 */
const listen = (artist: string, title: string, ageDays: number, offset = 0): FakeListen => ({
  listened_at: Math.floor(Date.now() / 1000) - ageDays * DAY - offset,
  track_metadata: {
    artist_name: artist,
    track_name: title,
    mbid_mapping: { recording_mbid: `rec:${artist}`, artist_mbids: [`art:${artist}`], artists: [{ artist_credit_name: artist, artist_mbid: `art:${artist}` }] },
  },
});

/**
 * @description Fake ListenBrainz: a user who mostly listens to drum and bass (20 artists, this month) and a bit of
 * house and jazz (200 days ago). Records every call.
 */
class FakeListenbrainz {
  listens: FakeListen[] = [
    ...artists("D", 20).map((a, i) => listen(a, "Song", 1, i)),
    ...artists("H", 4).map((a, i) => listen(a, "Song", 200, i)),
    ...artists("J", 3).map((a, i) => listen(a, "Song", 200, 10 + i)),
  ];
  /** Similar artists of each favourite (new-artist path). */
  similarArtists: Record<string, string[]> = {};
  calls: string[] = [];

  handle(base: string, urlPath: string, params: Record<string, string | number>): unknown {
    this.calls.push(`${urlPath} ${params.recording_mbids ?? params.artist_mbids ?? ""}`.trim());
    if (urlPath.endsWith("/listen-count")) return { payload: { count: this.listens.length } };
    if (urlPath.endsWith("/listens")) {
      const max = params.max_ts === undefined ? Infinity : Number(params.max_ts);
      const page = [...this.listens]
        .sort((a, b) => b.listened_at - a.listened_at)
        .filter((l) => l.listened_at < max)
        .slice(0, Number(params.count));
      return { payload: { count: page.length, listens: page } };
    }
    if (urlPath.endsWith("/get-feedback")) return { count: 0, feedback: [] };
    if (urlPath === "/1/metadata/artist/") {
      return String(params.artist_mbids)
        .split(",")
        .map((mbid) => ({
          artist_mbid: mbid,
          tag: { artist: [{ tag: "seen live", count: 5 }, { tag: GENRES[mbid.slice(4)[0]!]!, count: 3, genre_mbid: "g" }] },
        }));
    }
    if (base === "labs" && urlPath === "/similar-recordings/json") {
      const seed = String(params.recording_mbids).slice(4);
      // Drum and bass seeds have strong matches: without balancing, they take everything.
      const score = seed.startsWith("D") ? 100 : 30;
      // Like the real dataset: no artist MBIDs, they come from the recording metadata.
      return [1, 2, 3].map((i) => ({
        recording_mbid: `rec:${seed}-S${i}`,
        recording_name: `Similar ${i}`,
        artist_credit_name: `${seed}-S${i}`,
        artist_credit_mbids: null,
        score: score - i,
      }));
    }
    if (urlPath === "/1/metadata/recording/") {
      return Object.fromEntries(
        String(params.recording_mbids)
          .split(",")
          .map((mbid) => [mbid, { artist: { artists: [{ artist_mbid: `art:${mbid.slice(4)}` }] } }]),
      );
    }
    if (base === "labs" && urlPath === "/similar-artists/json") {
      const favourite = String(params.artist_mbids).slice(4);
      return (this.similarArtists[favourite] ?? []).map((name, i) => ({ artist_mbid: `art:${name}`, name, score: 100 - i }));
    }
    if (urlPath.startsWith("/1/popularity/top-recordings-for-artist/")) {
      const artist = urlPath.split("/").at(-1)!.slice(4);
      return [1, 2, 3, 4].map((i) => ({ artist_name: artist, recording_name: `Hit ${i}` }));
    }
    throw new Error(`Appel ListenBrainz inattendu : ${base} ${urlPath}`);
  }
}

describe("sélection ListenBrainz", () => {
  let root: string;
  let database: DatabaseService;
  let listenbrainz: ListenbrainzService;
  let fake: FakeListenbrainz;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "discoverr-listenbrainz-"));
    env.dataDir = root;
    database = new DatabaseService();
    listenbrainz = new ListenbrainzService(database);
    fake = new FakeListenbrainz();
    type Call = (base: string, urlPath: string, params?: Record<string, string | number>) => Promise<unknown>;
    mock.method(listenbrainz as unknown as { call: Call }, "call", async (base: string, urlPath: string, params: Record<string, string | number> = {}) =>
      fake.handle(base, urlPath, params),
    );
  });
  afterEach(() => {
    database.onModuleDestroy();
    rmSync(root, { recursive: true, force: true });
  });

  const pick = (genreDiversity: number, excludedGenres: string[] = [], newArtistRatio = 0) =>
    listenbrainz.pickCandidates({
      user: "moi",
      count: 12,
      newArtistRatio,
      maxPerArtist: 2,
      genreDiversity,
      excludedGenres,
      exclude: async () => false,
    });
  const count = (picked: Candidate[]) => {
    const counts: Record<string, number> = {};
    for (const c of picked) counts[c.genre] = (counts[c.genre] ?? 0) + 1;
    return counts;
  };
  const storedListens = () => database.get<{ n: number }>("SELECT COUNT(*) AS n FROM listens")!.n;

  test("diversité à 0 : le genre le plus écouté domine", async () => {
    const picked = await pick(0);
    assert.equal(picked.length, 12);
    assert.ok((count(picked)["drum and bass"] ?? 0) >= 10, JSON.stringify(count(picked)));
  });

  test("diversité à 100 % : autant de chaque genre écouté", async () => {
    const picked = await pick(1);
    assert.deepEqual(count(picked), { "drum and bass": 4, house: 4, jazz: 4 });
  });

  test("genre exclu : jamais proposé, ses artistes ne servent pas de graines", async () => {
    const picked = await pick(0.5, ["DnB"]);
    assert.equal(picked.length, 12);
    assert.ok(picked.every((c) => c.genre !== "drum and bass"), JSON.stringify(count(picked)));
    assert.ok(!fake.calls.some((c) => c.startsWith("/similar-recordings/json rec:D")));
  });

  test("tags et écoutes en cache : rien n'est redemandé au lancement suivant", async () => {
    await pick(0.5);
    const tagCalls = fake.calls.filter((c) => c.startsWith("/1/metadata/artist/")).length;
    fake.calls = [];
    await pick(0.5);
    assert.ok(tagCalls > 0);
    assert.equal(fake.calls.filter((c) => c.startsWith("/1/metadata/artist/")).length, 0);
    assert.equal(fake.calls.filter((c) => c.endsWith("/listens")).length, 0);
  });

  test("titre déjà écouté : jamais proposé", async () => {
    // Played long ago and pushed out of the recent listens: only the played check can leave it out.
    fake.listens.push(listen("D1-S1", "Similar 1", 400), ...Array.from({ length: 50 }, (_, i) => listen("D1", "Song", 0, i)));
    const picked = await pick(0);
    assert.ok(!picked.some((c) => c.artist === "D1-S1" && c.title === "Similar 1"));
  });

  test("écoutes : seules les nouvelles sont téléchargées, tout est repris quand un import ajoute du passé", async () => {
    // Over two pages, with several listens on the same second at the page boundary.
    fake.listens = Array.from({ length: 2500 }, (_, i) => listen(`D${(i % 20) + 1}`, `Song ${i}`, 1, Math.floor(i / 3)));
    await pick(0.5);
    assert.equal(storedListens(), 2500);

    fake.calls = [];
    fake.listens.push(listen("D1", "Brand new", 0));
    await pick(0.5);
    assert.equal(storedListens(), 2501);
    assert.equal(fake.calls.filter((c) => c.endsWith("/listens")).length, 1);

    // A history import: older listens appear, the latest one does not change.
    fake.listens.push(listen("J1", "Old song", 1000), listen("J2", "Old song", 1001));
    await pick(0.5);
    assert.equal(storedListens(), 2503);
  });

  test("titres similaires : le genre affiché est celui de leur artiste, retrouvé par le titre", async () => {
    // House seeds bring drum and bass artists: their own tags win over the seed's genre.
    fake.listens = artists("H", 4).map((a, i) => listen(a, "Song", 1, i));
    const original = fake.handle.bind(fake);
    fake.handle = (base, urlPath, params) =>
      urlPath === "/1/metadata/artist/" && String(params.artist_mbids).includes("-S")
        ? String(params.artist_mbids)
            .split(",")
            .map((mbid) => ({ artist_mbid: mbid, tag: { artist: [{ tag: mbid.includes("-S") ? "drum and bass" : "house", count: 3 }] } }))
        : original(base, urlPath, params);
    const picked = await pick(0.5);
    assert.ok(picked.length > 0);
    assert.ok(picked.every((c) => c.genre === "drum and bass"), JSON.stringify(count(picked)));
  });

  test("plus d'écoute depuis un an : les favoris viennent de la dernière année d'écoute", async () => {
    fake.listens = fake.listens.map((l) => ({ ...l, listened_at: l.listened_at - 800 * DAY }));
    fake.similarArtists = { D1: ["N1"] };
    fake.listens.push(...[1, 2, 3].map((i) => listen("D1", "Song", 802, i)));
    const picked = await pick(0.5, [], 0.5);
    assert.ok(picked.some((c) => c.kind === "new-artist" && c.artist === "N1"), JSON.stringify(picked.map((c) => c.artist)));
  });

  test("nouveaux artistes : les titres populaires d'artistes jamais écoutés", async () => {
    fake.similarArtists = { D1: ["N1", "D2", "N2"], H1: ["N3"] };
    // D1 and H1 are the favourites of their genre.
    fake.listens.push(...[1, 2, 3].flatMap((i) => [listen("D1", "Song", 2, i), listen("H1", "Song", 200, 20 + i)]));
    fake.listens.push(listen("N2", "Already heard", 400));
    const picked = await pick(0.5, [], 0.5);
    const fresh = picked.filter((c) => c.kind === "new-artist");
    assert.ok(fresh.length > 0);
    // D2 is a favourite and N2 was already played: neither comes as a new artist.
    assert.ok(fresh.every((c) => ["N1", "N3"].includes(c.artist)), JSON.stringify(fresh.map((c) => c.artist)));
    assert.ok(fresh.every((c) => c.title.startsWith("Hit ")));
  });
});
