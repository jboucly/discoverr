import { Injectable, Logger } from "@nestjs/common";
import { fetchJson, HttpError } from "../common/http";
import { artistKey, isMixCut, mainArtist, normalize, now, shuffle, sleep, trackKey } from "../common/text";
import { DatabaseService } from "../db/database.service";
import { env } from "../env";
import { allocate, balancedTake, canonicalGenre, describeGenres, groupByGenre, isExcluded, mainGenre, UNKNOWN_GENRE } from "./genres";

export interface Candidate {
  artist: string;
  title: string;
  key: string;
  score: number;
  kind: "similar" | "new-artist";
  /**
   * @description Main genre of the artist (canonical MusicBrainz tag), `UNKNOWN_GENRE` when it has none.
   */
  genre: string;
  /**
   * @description MusicBrainz id of the main artist, used to fetch its tags; null when ListenBrainz gave none.
   */
  artistMbid?: string | null;
  /**
   * @description MusicBrainz id of the recording, used to find the artist when the similarity dataset omits it.
   */
  recordingMbid?: string | null;
}

export interface PickOptions {
  user: string;
  count: number;
  newArtistRatio: number;
  maxPerArtist: number;
  /**
   * @description 0: genres weighted like the listening; 1: every genre of the user gets the same share.
   */
  genreDiversity: number;
  /**
   * @description Genres (MusicBrainz tags) never suggested.
   */
  excludedGenres: string[];
  /**
   * @description Extra filter: already suggested, blocked artist, already in Plex…
   */
  exclude: (c: Candidate) => Promise<boolean>;
}

/**
 * @description Track metadata as ListenBrainz returns it in listens and feedback.
 */
interface LbTrackMetadata {
  artist_name?: string;
  track_name?: string;
  mbid_mapping?: {
    recording_mbid?: string;
    artist_mbids?: string[];
    artists?: { artist_credit_name: string; artist_mbid: string }[];
  } | null;
  additional_info?: { recording_mbid?: string; artist_mbids?: string[] } | null;
}

interface LbListen {
  listened_at: number;
  track_metadata: LbTrackMetadata;
}

interface Seed {
  artist: string;
  title: string;
  weight: number;
  genre: string;
  recordingMbid: string | null;
  artistMbid: string | null;
}

/**
 * @description An artist of the user's history or a suggested one, with its MusicBrainz id when known.
 */
interface ArtistRef {
  name: string;
  mbid: string | null;
}

/**
 * @description What the user has already played, from the local copy of their listens.
 */
interface Played {
  tracks: Set<string>;
  artists: Set<string>;
  artistMbids: Set<string>;
}

/**
 * @description What a run needs to balance genres: the listening weight of each genre, the diversity, the exclusions.
 */
interface GenreContext {
  weights: Map<string, number>;
  diversity: number;
  excluded: Set<string>;
}

const API = "https://api.listenbrainz.org";
const LABS = "https://labs.api.listenbrainz.org";

/**
 * @description Similarity datasets of ListenBrainz Labs (the ones its own pages use, listed on the labs forms).
 */
const SIMILAR_RECORDINGS_ALGORITHM = "session_based_days_9000_session_300_contribution_5_threshold_15_limit_50_skip_30";
const SIMILAR_ARTISTS_ALGORITHM = "session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30";

/**
 * @description Largest page of listens ListenBrainz returns.
 */
const LISTENS_PAGE = 1000;

/**
 * @description Safety cap on a full sync (500 000 listens).
 */
const MAX_LISTEN_PAGES = 500;

/**
 * @description Artists or recordings per metadata call.
 */
const METADATA_BATCH = 50;

/**
 * @description Seeds kept from the listening history, then tagged.
 */
const SEED_POOL = 150;

/**
 * @description Seeds sent to the similar recordings dataset, split between genres.
 */
const SEED_COUNT = 40;

/**
 * @description Artist tags are refreshed after 90 days.
 */
const TAG_TTL_MS = 90 * 24 * 3600 * 1000;

const DAY_S = 24 * 3600;

const asArray = <T>(value: T[] | undefined | null): T[] => (Array.isArray(value) ? value : []);

/**
 * @description Adds `score` to the share of `genre` in the score of the item `key`.
 */
function addScore(byGenre: Map<string, Map<string, number>>, key: string, genre: string, score: number) {
  const shares = byGenre.get(key) ?? new Map<string, number>();
  shares.set(genre, (shares.get(genre) ?? 0) + score);
  byGenre.set(key, shares);
}

/**
 * @description Number of items per genre, for the logs.
 */
function countByGenre(items: { genre: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.genre, (counts.get(item.genre) ?? 0) + 1);
  return counts;
}

/**
 * @description Genre with the largest share, `UNKNOWN_GENRE` when there is none.
 */
function topGenre(shares: Map<string, number> | undefined): string {
  let best = UNKNOWN_GENRE;
  let max = -1;
  for (const [genre, score] of shares ?? []) {
    if (score > max) [best, max] = [genre, score];
  }
  return best;
}

/**
 * @description Row of the local `listens` table built from a ListenBrainz track, or null without artist or title.
 */
function listenRow(meta: LbTrackMetadata) {
  const artist = meta.artist_name?.trim();
  const title = meta.track_name?.trim();
  if (!artist || !title) return null;
  const mapping = meta.mbid_mapping ?? {};
  return {
    artist,
    title,
    artistKey: artistKey(artist),
    trackKey: trackKey(artist, title),
    mainArtist: mapping.artists?.[0]?.artist_credit_name || mainArtist(artist),
    artistMbid: mapping.artist_mbids?.[0] ?? meta.additional_info?.artist_mbids?.[0] ?? null,
    recordingMbid: mapping.recording_mbid ?? meta.additional_info?.recording_mbid ?? null,
  };
}

/**
 * @description Taste source: the user's ListenBrainz listens (mirrored in the database), ListenBrainz Labs similarity
 * and MusicBrainz tags for the genres.
 */
@Injectable()
export class ListenbrainzService {
  private readonly logger = new Logger(ListenbrainzService.name);
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: DatabaseService) {}

  /**
   * @description Queued calls, ~3 requests/s (ListenBrainz allows about 30 per 10 s). The token is only sent to the
   * main API, which requires it for some endpoints.
   * @param base `api` or `labs`.
   * @param path Path of the endpoint, starting with a slash.
   * @param params Query parameters.
   * @returns The JSON body, undefined on 204 (stats not computed yet).
   */
  private call<T>(base: "api" | "labs", path: string, params: Record<string, string | number> = {}): Promise<T | undefined> {
    const task = this.queue.then(async () => {
      await sleep(350);
      const query = new URLSearchParams(Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])));
      const url = `${base === "api" ? API : LABS}${path}${query.size ? `?${query}` : ""}`;
      const headers: Record<string, string> = { "User-Agent": "discoverr" };
      if (base === "api") headers.Authorization = `Token ${env.listenbrainzToken}`;
      return fetchJson<T>(url, { headers });
    });
    this.queue = task.catch(() => undefined);
    return task;
  }

  /**
   * @description Number of listens of a ListenBrainz account.
   * @throws Error with a readable message when the account does not exist.
   */
  private async listenCount(user: string): Promise<number> {
    try {
      const data = await this.call<{ payload: { count: number } }>("api", `/1/user/${encodeURIComponent(user)}/listen-count`);
      return Number(data?.payload?.count ?? 0);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) throw new Error(`Compte ListenBrainz « ${user} » introuvable`);
      throw err;
    }
  }

  /**
   * @description Checks that the account exists and has listens.
   */
  async checkUser(user: string): Promise<{ playcount: number }> {
    return { playcount: await this.listenCount(user) };
  }

  /**
   * @description Checks that LISTENBRAINZ_TOKEN is accepted.
   * @returns The account the token belongs to.
   */
  async checkToken(): Promise<string> {
    const data = await this.call<{ valid: boolean; user_name?: string }>("api", "/1/validate-token");
    if (!data?.valid) throw new Error("LISTENBRAINZ_TOKEN refusé par ListenBrainz");
    return data.user_name ?? "";
  }

  /**
   * @description Brings the local copy of the user's listens up to date: the new listens only, or everything again
   * when the counts still differ (listens imported or deleted in the past, e.g. a Last.fm history import).
   */
  private async syncListens(user: string): Promise<void> {
    const owner = user.toLowerCase();
    const local = () =>
      this.db.get<{ n: number; latest: number | null }>("SELECT COUNT(*) AS n, MAX(listened_at) AS latest FROM listens WHERE username = ?", [owner])!;
    const remote = await this.listenCount(user);
    const before = local();
    if (before.n === remote) return;
    if (before.n < remote) await this.fetchListens(user, before.latest ?? -1);
    const after = local();
    if (after.n === remote) return;
    this.logger.log(`[${user}] ${after.n} écoutes en local, ${remote} sur ListenBrainz : synchronisation complète`);
    this.db.run("DELETE FROM listens WHERE username = ?", [owner]);
    await this.fetchListens(user, -1);
    const full = local();
    if (full.n !== remote) this.logger.warn(`[${user}] ${full.n} écoutes récupérées sur ${remote} annoncées`);
  }

  /**
   * @description Stores the listens more recent than `after`, newest first, page by page.
   * @param after Timestamp (seconds) of the latest listen already stored, -1 for the whole history.
   */
  private async fetchListens(user: string, after: number): Promise<void> {
    const owner = user.toLowerCase();
    const seen = new Set<string>();
    const rows: { ts: number; row: NonNullable<ReturnType<typeof listenRow>> }[] = [];
    let maxTs: number | undefined;
    for (let page = 0; page < MAX_LISTEN_PAGES; page++) {
      const data = await this.call<{ payload: { listens: LbListen[] } }>("api", `/1/user/${encodeURIComponent(user)}/listens`, {
        count: LISTENS_PAGE,
        ...(maxTs === undefined ? {} : { max_ts: maxTs }),
      });
      const listens = asArray(data?.payload?.listens);
      let added = 0;
      for (const listen of listens) {
        if (listen.listened_at <= after) continue;
        const row = listenRow(listen.track_metadata ?? {});
        // max_ts is exclusive: the next page starts at the last timestamp + 1, so listens sharing it come twice.
        const id = `${listen.listened_at}|${row?.trackKey ?? ""}`;
        if (seen.has(id)) continue;
        seen.add(id);
        added++;
        if (row) rows.push({ ts: listen.listened_at, row });
      }
      const oldest = listens.at(-1)?.listened_at;
      if (oldest === undefined || oldest <= after || listens.length < LISTENS_PAGE) break;
      // Same timestamp on a whole page: step past it instead of asking for the same page again.
      maxTs = added === 0 ? oldest : oldest + 1;
    }
    this.db.transaction(() => {
      for (const { ts, row } of rows) {
        this.db.run(
          `INSERT INTO listens (username, listened_at, artist, title, artist_key, track_key, main_artist, artist_mbid, recording_mbid)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [owner, ts, row.artist, row.title, row.artistKey, row.trackKey, row.mainArtist, row.artistMbid, row.recordingMbid],
        );
      }
    });
  }

  /**
   * @description Everything the user has played, to never suggest it.
   */
  private played(user: string): Played {
    const rows = this.db.all<{ track_key: string; artist_key: string; artist_mbid: string | null }>(
      "SELECT DISTINCT track_key, artist_key, artist_mbid FROM listens WHERE username = ?",
      [user.toLowerCase()],
    );
    const played: Played = { tracks: new Set(), artists: new Set(), artistMbids: new Set() };
    for (const r of rows) {
      played.tracks.add(r.track_key);
      played.artists.add(r.artist_key);
      if (r.artist_mbid) played.artistMbids.add(r.artist_mbid);
    }
    return played;
  }

  /**
   * @description Start of a window of `days` days ending at the user's latest listen (not now: someone who stopped
   * listening a while ago still has favourites).
   */
  private since(user: string, days: number): number {
    const row = this.db.get<{ latest: number | null }>("SELECT MAX(listened_at) AS latest FROM listens WHERE username = ?", [user.toLowerCase()]);
    return Math.min(row?.latest ?? Infinity, Math.floor(Date.now() / 1000)) - days * DAY_S;
  }

  /**
   * @description Most played tracks over the `days` days before the latest listen, from the local listens.
   */
  private topTracks(user: string, days: number, limit: number): Omit<Seed, "weight" | "genre">[] {
    return this.db
      .all<{ artist: string; title: string; recording_mbid: string | null; artist_mbid: string | null }>(
        `SELECT MAX(artist) AS artist, MAX(title) AS title, MAX(recording_mbid) AS recording_mbid, MAX(artist_mbid) AS artist_mbid
         FROM listens WHERE username = ? AND listened_at >= ?
         GROUP BY track_key ORDER BY COUNT(*) DESC, MAX(listened_at) DESC LIMIT ?`,
        [user.toLowerCase(), this.since(user, days), limit],
      )
      .map((r) => ({ artist: r.artist, title: r.title, recordingMbid: r.recording_mbid, artistMbid: r.artist_mbid }));
  }

  /**
   * @description Most played artists over the `days` days before the latest listen, from the local listens.
   */
  private topArtists(user: string, days: number, limit: number): ArtistRef[] {
    return this.db
      .all<{ name: string; mbid: string | null }>(
        `SELECT MAX(main_artist) AS name, MAX(artist_mbid) AS mbid
         FROM listens WHERE username = ? AND listened_at >= ?
         GROUP BY artist_key ORDER BY COUNT(*) DESC LIMIT ?`,
        [user.toLowerCase(), this.since(user, days), limit],
      )
      .map((r) => ({ name: r.name, mbid: r.mbid }));
  }

  /**
   * @description Tracks the user marked as loved on ListenBrainz.
   */
  private async loved(user: string): Promise<Omit<Seed, "weight" | "genre">[]> {
    const data = await this.call<{ feedback: { recording_mbid?: string; track_metadata?: LbTrackMetadata | null }[] }>(
      "api",
      `/1/feedback/user/${encodeURIComponent(user)}/get-feedback`,
      { score: 1, count: 100, metadata: "true" },
    );
    return asArray(data?.feedback).flatMap((f) => {
      const row = listenRow(f.track_metadata ?? {});
      if (!row) return [];
      return [{ artist: row.artist, title: row.title, recordingMbid: row.recordingMbid ?? f.recording_mbid ?? null, artistMbid: row.artistMbid }];
    });
  }

  /**
   * @description Fetches the MusicBrainz tags of the artists missing from the cache (or stale), by batches.
   * Artists without an MBID are left untagged. On an error the stale cache, if any, stays.
   */
  private async loadTags(artists: ArtistRef[]): Promise<void> {
    const fresh = new Set(
      this.db
        .all<{ artist_key: string; fetched_at: string }>("SELECT artist_key, fetched_at FROM artist_tags")
        .filter((r) => Date.now() - Date.parse(r.fetched_at) < TAG_TTL_MS)
        .map((r) => r.artist_key),
    );
    const keysByMbid = new Map<string, Set<string>>();
    for (const artist of artists) {
      const key = artistKey(artist.name);
      if (!artist.mbid || !key || fresh.has(key)) continue;
      keysByMbid.set(artist.mbid, (keysByMbid.get(artist.mbid) ?? new Set()).add(key));
    }
    const mbids = [...keysByMbid.keys()];
    for (let i = 0; i < mbids.length; i += METADATA_BATCH) {
      const batch = mbids.slice(i, i + METADATA_BATCH);
      try {
        const data = await this.call<{ artist_mbid: string; tag?: { artist?: { tag: string; count: number; genre_mbid?: string }[] } }[]>(
          "api",
          "/1/metadata/artist/",
          { artist_mbids: batch.join(","), inc: "tag" },
        );
        const tagsByMbid = new Map<string, string[]>();
        for (const a of asArray(data)) {
          const tags = asArray(a.tag?.artist)
            // Most voted first; on a tie, the MusicBrainz genres before the free tags.
            .sort((x, y) => y.count - x.count || Number(!!y.genre_mbid) - Number(!!x.genre_mbid))
            .slice(0, 5)
            .map((t) => t.tag);
          tagsByMbid.set(a.artist_mbid, tags);
        }
        this.db.transaction(() => {
          for (const mbid of batch) {
            // An artist without tags is cached too, so it is not asked for again on every run.
            const tags = JSON.stringify(tagsByMbid.get(mbid) ?? []);
            for (const key of keysByMbid.get(mbid)!) {
              this.db.run(
                "INSERT INTO artist_tags (artist_key, tags, fetched_at) VALUES (?, ?, ?) ON CONFLICT(artist_key) DO UPDATE SET tags = excluded.tags, fetched_at = excluded.fetched_at",
                [key, tags, now()],
              );
            }
          }
        });
      } catch (err) {
        this.logger.warn(`tags MusicBrainz ignorés pour ${batch.length} artistes : ${(err as Error).message}`);
      }
    }
  }

  /**
   * @description Fills in the artist MBID of the candidates that only have a recording MBID (the similar recordings
   * dataset leaves `artist_credit_mbids` empty), by batches. On an error they stay untagged.
   */
  private async resolveArtists(candidates: Candidate[]): Promise<void> {
    const missing = candidates.filter((c) => !c.artistMbid && c.recordingMbid);
    const mbids = [...new Set(missing.map((c) => c.recordingMbid!))];
    const artistByRecording = new Map<string, string>();
    for (let i = 0; i < mbids.length; i += METADATA_BATCH) {
      const batch = mbids.slice(i, i + METADATA_BATCH);
      try {
        const data = await this.call<Record<string, { artist?: { artists?: { artist_mbid?: string }[] } }>>("api", "/1/metadata/recording/", {
          recording_mbids: batch.join(","),
          inc: "artist",
        });
        for (const [recording, meta] of Object.entries(data ?? {})) {
          const artist = meta.artist?.artists?.[0]?.artist_mbid;
          if (artist) artistByRecording.set(recording, artist);
        }
      } catch (err) {
        this.logger.warn(`artistes MusicBrainz ignorés pour ${batch.length} titres : ${(err as Error).message}`);
      }
    }
    for (const c of missing) c.artistMbid = artistByRecording.get(c.recordingMbid!) ?? null;
  }

  /**
   * @description Cached tags of an artist, most used first (see `loadTags`); none when unknown.
   */
  private artistTags(artist: string): string[] {
    const row = this.db.get<{ tags: string }>("SELECT tags FROM artist_tags WHERE artist_key = ?", [artistKey(artist)]);
    return row ? (JSON.parse(row.tags) as string[]) : [];
  }

  /**
   * @description Quotas for a pool of candidates: genres weighted like the seeds; a genre unknown to the seeds gets
   * the weight of the lightest one.
   */
  private quotas(pools: Map<string, unknown[]>, total: number, genres: GenreContext): Map<string, number> {
    const lightest = Math.min(...genres.weights.values(), 1);
    const weights = new Map([...pools.keys()].map((genre) => [genre, genres.weights.get(genre) ?? lightest]));
    return allocate(weights, total, genres.diversity);
  }

  /**
   * @description Seeds from the history: loved tracks, top tracks over 1, 3 and 12 months, recent listens.
   */
  private async seeds(user: string): Promise<Map<string, Seed>> {
    const recent = this.db
      .all<{ artist: string; title: string; recording_mbid: string | null; artist_mbid: string | null }>(
        "SELECT artist, title, recording_mbid, artist_mbid FROM listens WHERE username = ? ORDER BY listened_at DESC LIMIT 50",
        [user.toLowerCase()],
      )
      .map((r) => ({ artist: r.artist, title: r.title, recordingMbid: r.recording_mbid, artistMbid: r.artist_mbid }));
    const result = new Map<string, Seed>();
    const add = (tracks: Omit<Seed, "weight" | "genre">[], weight: number) => {
      for (const t of tracks) {
        const key = trackKey(t.artist, t.title);
        const seed = result.get(key);
        if (seed) {
          seed.weight += weight;
          seed.recordingMbid ??= t.recordingMbid;
          seed.artistMbid ??= t.artistMbid;
        } else result.set(key, { ...t, weight, genre: UNKNOWN_GENRE });
      }
    };
    add(await this.loved(user), 2);
    add(this.topTracks(user, 30, 30), 1.5);
    add(this.topTracks(user, 90, 30), 1);
    // Longer history: the genres listened to less lately are still the user's.
    add(this.topTracks(user, 365, 50), 0.75);
    add(recent, 0.5);
    return result;
  }

  /**
   * @description Tracks close to the seeds; each one takes the genre of the seeds that brought it the most score.
   * The scores of a dataset are counts, scaled here to 0–1 per seed (the best match is 1).
   */
  private async similarTracks(seeds: Seed[]): Promise<Candidate[]> {
    const scores = new Map<string, Candidate>();
    const byGenre = new Map<string, Map<string, number>>();
    for (const seed of seeds) {
      if (!seed.recordingMbid) continue;
      try {
        const data = await this.call<
          { recording_mbid?: string; recording_name: string; artist_credit_name: string; artist_credit_mbids?: string[] | null; score: number }[]
        >(
          "labs",
          "/similar-recordings/json",
          { recording_mbids: seed.recordingMbid, algorithm: SIMILAR_RECORDINGS_ALGORITHM },
        );
        const similar = asArray(data)
          .sort((a, b) => b.score - a.score)
          .slice(0, 20);
        const best = similar[0]?.score || 1;
        for (const t of similar) {
          if (!t.artist_credit_name || !t.recording_name) continue;
          const key = trackKey(t.artist_credit_name, t.recording_name);
          const score = (seed.weight * t.score) / best;
          const existing = scores.get(key);
          if (existing) existing.score += score;
          else {
            scores.set(key, {
              artist: t.artist_credit_name,
              title: t.recording_name,
              key,
              score,
              kind: "similar",
              genre: UNKNOWN_GENRE,
              artistMbid: t.artist_credit_mbids?.[0] ?? null,
              recordingMbid: t.recording_mbid ?? null,
            });
          }
          addScore(byGenre, key, seed.genre, score);
        }
      } catch (err) {
        this.logger.warn(`titres similaires ignorés pour ${seed.artist} - ${seed.title} : ${(err as Error).message}`);
      }
    }
    for (const c of scores.values()) c.genre = topGenre(byGenre.get(c.key));
    return [...scores.values()].sort((a, b) => b.score - a.score);
  }

  /**
   * @description Top tracks of never-played artists close to the user's favourites. The favourites (top artists over
   * 3 and 12 months) and the new artists are both split between genres, so that one genre does not take them all.
   */
  private async newArtistTracks(user: string, knownArtists: Set<string>, played: Played, genres: GenreContext): Promise<Candidate[]> {
    // Rank weight from each period, summed: an artist in both lists comes first.
    const ranked = new Map<string, ArtistRef & { weight: number; genre: string }>();
    for (const list of [this.topArtists(user, 90, 20), this.topArtists(user, 365, 30)]) {
      for (const [index, artist] of list.entries()) {
        const key = artistKey(artist.name);
        knownArtists.add(key);
        const entry = ranked.get(key) ?? { ...artist, weight: 0, genre: UNKNOWN_GENRE };
        entry.mbid ??= artist.mbid;
        entry.weight += 1 - index / (list.length * 2);
        ranked.set(key, entry);
      }
    }
    const candidates = [...ranked.values()].sort((a, b) => b.weight - a.weight);
    await this.loadTags(candidates);
    for (const favourite of candidates) {
      const tags = this.artistTags(favourite.name);
      if (isExcluded(tags, genres.excluded)) favourite.weight = 0;
      else favourite.genre = mainGenre(tags);
    }
    const kept = candidates.filter((f) => f.weight > 0 && f.mbid);
    const favouritePools = groupByGenre(kept, (f) => f.genre);
    const favourites = await balancedTake(favouritePools, this.quotas(favouritePools, 20, genres), 20, () => true);

    const scores = new Map<string, ArtistRef & { score: number }>();
    const byGenre = new Map<string, Map<string, number>>();
    for (const favourite of favourites) {
      try {
        const data = await this.call<{ artist_mbid: string; name: string; score: number }[]>("labs", "/similar-artists/json", {
          artist_mbids: favourite.mbid!,
          algorithm: SIMILAR_ARTISTS_ALGORITHM,
        });
        const similar = asArray(data)
          .sort((a, b) => b.score - a.score)
          .slice(0, 15);
        const best = similar[0]?.score || 1;
        for (const a of similar) {
          const key = artistKey(a.name);
          if (!key || knownArtists.has(key)) continue;
          const score = (favourite.weight * a.score) / best;
          const entry = scores.get(key) ?? { name: a.name, mbid: a.artist_mbid, score: 0 };
          entry.score += score;
          scores.set(key, entry);
          addScore(byGenre, key, favourite.genre, score);
        }
      } catch (err) {
        this.logger.warn(`artistes similaires ignorés pour ${favourite.name} : ${(err as Error).message}`);
      }
    }

    const artists = [...scores.entries()]
      .map(([key, a]) => ({ ...a, genre: topGenre(byGenre.get(key)) }))
      .sort((a, b) => b.score - a.score);
    const artistPools = groupByGenre(artists, (a) => a.genre);
    const fresh = await balancedTake(
      artistPools,
      this.quotas(artistPools, 25, genres),
      25,
      (artist) => !played.artists.has(artistKey(artist.name)) && !played.artistMbids.has(artist.mbid ?? ""),
    );

    const result: Candidate[] = [];
    for (const artist of fresh) {
      try {
        const data = await this.call<{ artist_name?: string; recording_name?: string }[]>(
          "api",
          `/1/popularity/top-recordings-for-artist/${artist.mbid}`,
        );
        for (const t of asArray(data).slice(0, 3)) {
          if (!t.recording_name) continue;
          const name = t.artist_name || artist.name;
          result.push({
            artist: name,
            title: t.recording_name,
            key: trackKey(name, t.recording_name),
            score: artist.score,
            kind: "new-artist",
            genre: artist.genre,
            artistMbid: artist.mbid,
          });
        }
      } catch (err) {
        this.logger.warn(`titres populaires ignorés pour ${artist.name} : ${(err as Error).message}`);
      }
    }
    return result;
  }

  /**
   * @description Never-played tracks: a share from new artists, the rest close to the user's tracks, with a cap per
   * artist. Seeds and picks are split between the user's genres according to `genreDiversity`, and the excluded
   * genres are left out.
   */
  async pickCandidates(options: PickOptions): Promise<Candidate[]> {
    const { user, count } = options;
    await this.syncListens(user);
    const seedMap = await this.seeds(user);
    if (seedMap.size === 0) throw new Error(`Aucune écoute ListenBrainz pour ${user} : l'envoi des écoutes est-il actif ?`);
    const played = this.played(user);

    const excluded = new Set(options.excludedGenres.map(canonicalGenre).filter(Boolean));
    const pool = [...seedMap.values()].sort((a, b) => b.weight - a.weight).slice(0, SEED_POOL);
    await this.loadTags(pool.map((seed) => ({ name: seed.artist, mbid: seed.artistMbid })));
    const tagged: Seed[] = [];
    for (const seed of pool) {
      const tags = this.artistTags(seed.artist);
      if (isExcluded(tags, excluded)) continue;
      seed.genre = mainGenre(tags);
      tagged.push(seed);
    }
    const weights = new Map<string, number>();
    for (const seed of tagged) weights.set(seed.genre, (weights.get(seed.genre) ?? 0) + seed.weight);
    const genres: GenreContext = { weights, diversity: options.genreDiversity, excluded };

    // Only the seeds known to MusicBrainz have similar tracks.
    const seedPools = groupByGenre(
      tagged.filter((seed) => seed.recordingMbid),
      (seed) => seed.genre,
    );
    const seeds = await balancedTake(seedPools, allocate(weights, SEED_COUNT, genres.diversity), SEED_COUNT, () => true);
    this.logger.log(`[${user}] ${seedMap.size} graines, ${seeds.length} utilisées`);
    this.logger.log(`[${user}] genres écoutés : ${describeGenres(weights)}`);
    this.logger.log(`[${user}] genres des graines : ${describeGenres(countByGenre(seeds))}`);

    const knownArtists = new Set(seeds.map((s) => artistKey(s.artist)));
    const similar = await this.similarTracks(seeds);
    const fresh = options.newArtistRatio > 0 ? await this.newArtistTracks(user, knownArtists, played, genres) : [];
    this.logger.log(`[${user}] ${similar.length} titres similaires, ${fresh.length} de nouveaux artistes`);
    await this.resolveArtists(similar);
    await this.loadTags([...similar, ...fresh].map((c) => ({ name: c.artist, mbid: c.artistMbid ?? null })));

    const picked: Candidate[] = [];
    const perArtist = new Map<string, number>();
    const accept = async (c: Candidate) => {
      if (picked.length >= count) return false;
      const key = artistKey(c.artist);
      if ((perArtist.get(key) ?? 0) >= options.maxPerArtist) return false;
      if (seedMap.has(c.key) || picked.some((p) => p.key === c.key)) return false;
      if (played.tracks.has(c.key)) return false;
      if (!normalize(c.title) || isMixCut(c.title)) return false;
      if (await options.exclude(c)) return false;
      // The pool genre comes from the seeds; the artist's own tags decide the exclusion and the genre shown.
      const tags = this.artistTags(c.artist);
      if (isExcluded(tags, excluded)) return false;
      c.genre = mainGenre(tags) || c.genre;
      picked.push(c);
      perArtist.set(key, (perArtist.get(key) ?? 0) + 1);
      return true;
    };
    const take = async (pool: Candidate[], quota: number) => {
      const total = Math.min(quota, count - picked.length);
      if (total <= 0) return;
      const pools = groupByGenre(pool, (c) => c.genre);
      await balancedTake(pools, this.quotas(pools, total, genres), total, accept);
    };

    await take(fresh, Math.round(count * options.newArtistRatio));
    await take(similar, count - picked.length);
    if (picked.length < count) await take(fresh, count - picked.length);
    this.logger.log(`[${user}] genres choisis : ${describeGenres(countByGenre(picked))}`);
    return shuffle(picked);
  }
}
