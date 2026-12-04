import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit } from "@nestjs/common";
import { artistKey, now } from "../common/text";
import { DatabaseService } from "../db/database.service";
import { env } from "../env";
import { canonicalGenre } from "../integrations/genres";
import type { Profile, ProfileInput } from "../contracts";

export type { Profile, ProfileInput };

interface Row {
  id: number;
  name: string;
  listenbrainz_user: string;
  plex_token: string | null;
  playlist_title: string;
  tracks: number;
  liked_subdir: string;
  review_mode: number;
  genre_diversity: number;
  excluded_genres: string;
  enabled: number;
  created_at: string;
}

/**
 * @description Defaults of the genre settings, for a profile created without them (first boot, older scripts).
 */
export const DEFAULT_GENRE_DIVERSITY = 0.5;

/**
 * @description Excluded genres as stored: canonical, without duplicates or blanks.
 * @param genres Genres typed by the user.
 */
const cleanGenres = (genres: string[] | undefined) => [...new Set((genres ?? []).map(canonicalGenre).filter(Boolean))];

const toProfile = (r: Row): Profile => ({
  id: r.id,
  name: r.name,
  listenbrainzUser: r.listenbrainz_user,
  plexToken: r.plex_token,
  playlistTitle: r.playlist_title,
  tracks: r.tracks,
  likedSubdir: r.liked_subdir,
  reviewMode: r.review_mode === 1,
  genreDiversity: r.genre_diversity,
  excludedGenres: JSON.parse(r.excluded_genres) as string[],
  enabled: r.enabled === 1,
  createdAt: r.created_at,
});

@Injectable()
export class ProfilesService implements OnModuleInit {
  private readonly logger = new Logger(ProfilesService.name);

  constructor(private readonly db: DatabaseService) {}

  /** First boot: a profile created from LISTENBRAINZ_USER, so everything works without going through the UI. */
  onModuleInit() {
    const user = process.env.LISTENBRAINZ_USER?.trim();
    if (!user || this.list().length > 0) return;
    this.create({
      name: "Moi",
      listenbrainzUser: user,
      plexToken: null,
      playlistTitle: process.env.PLAYLIST_TITLE?.trim() || "Découvertes de la semaine",
      tracks: Number(process.env.DISCOVERR_TRACKS) || 30,
      likedSubdir: process.env.LIKED_SUBDIR?.trim() || "pickarr",
      reviewMode: false,
      genreDiversity: DEFAULT_GENRE_DIVERSITY,
      excludedGenres: [],
      enabled: true,
    });
    this.logger.log(`Profil « Moi » créé pour ${user}`);
  }

  list(): Profile[] {
    return this.db.all<Row>("SELECT * FROM profiles ORDER BY id").map(toProfile);
  }

  get(id: number): Profile {
    const row = this.db.get<Row>("SELECT * FROM profiles WHERE id = ?", [id]);
    if (!row) throw new NotFoundException("Profil introuvable");
    return toProfile(row);
  }

  private validate(input: ProfileInput, id?: number) {
    if (!input.name?.trim()) throw new BadRequestException("Nom manquant");
    if (!input.listenbrainzUser?.trim()) throw new BadRequestException("Compte ListenBrainz manquant");
    if (!input.playlistTitle?.trim()) throw new BadRequestException("Titre de playlist manquant");
    if (!Number.isInteger(input.tracks) || input.tracks < 1 || input.tracks > 100) throw new BadRequestException("Entre 1 et 100 titres");
    if (typeof input.genreDiversity !== "number" || !(input.genreDiversity >= 0 && input.genreDiversity <= 1)) {
      throw new BadRequestException("La diversité des genres doit être entre 0 et 1");
    }
    if (!Array.isArray(input.excludedGenres) || input.excludedGenres.some((g) => typeof g !== "string")) {
      throw new BadRequestException("Genres exclus invalides");
    }
    if (cleanGenres(input.excludedGenres).length > 30) throw new BadRequestException("30 genres exclus au maximum");
    const liked = input.likedSubdir?.trim() ?? "";
    const discovery = env.paths.discoverySubdir.toLowerCase();
    if (!liked || liked.startsWith("/") || liked.startsWith(".") || liked.split("/").includes("..")) {
      throw new BadRequestException("Dossier des titres aimés invalide (chemin relatif dans Musiques)");
    }
    // Liked tracks stored in the discoveries folder would be deleted by the next cleanup.
    if (liked.toLowerCase() === discovery || liked.toLowerCase().startsWith(`${discovery}/`)) {
      throw new BadRequestException(`Le dossier des titres aimés ne peut pas être dans ${env.paths.discoverySubdir}`);
    }
    const sameToken = (p: Profile) => (p.plexToken ?? "") === (input.plexToken?.trim() || "");
    if (this.list().some((p) => p.id !== id && p.playlistTitle === input.playlistTitle.trim() && sameToken(p))) {
      throw new BadRequestException("Un autre profil utilise déjà cette playlist pour ce compte Plex");
    }
  }

  create(input: ProfileInput): Profile {
    this.validate(input);
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO profiles (name, listenbrainz_user, plex_token, playlist_title, tracks, liked_subdir, review_mode, genre_diversity,
       excluded_genres, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.name.trim(),
        input.listenbrainzUser.trim(),
        input.plexToken?.trim() || null,
        input.playlistTitle.trim(),
        input.tracks,
        input.likedSubdir.trim(),
        input.reviewMode ? 1 : 0,
        input.genreDiversity,
        JSON.stringify(cleanGenres(input.excludedGenres)),
        input.enabled ? 1 : 0,
        now(),
      ],
    );
    return this.get(lastInsertRowid);
  }

  update(id: number, patch: Partial<ProfileInput>): Profile {
    const current = this.get(id);
    // Token not sent back by the UI (masked): keep the current one.
    const next: ProfileInput = { ...current, ...patch, plexToken: patch.plexToken === undefined ? current.plexToken : patch.plexToken };
    this.validate(next, id);
    this.db.run(
      `UPDATE profiles SET name = ?, listenbrainz_user = ?, plex_token = ?, playlist_title = ?, tracks = ?, liked_subdir = ?,
       review_mode = ?, genre_diversity = ?, excluded_genres = ?, enabled = ? WHERE id = ?`,
      [
        next.name.trim(),
        next.listenbrainzUser.trim(),
        next.plexToken?.trim() || null,
        next.playlistTitle.trim(),
        next.tracks,
        next.likedSubdir.trim(),
        next.reviewMode ? 1 : 0,
        next.genreDiversity,
        JSON.stringify(cleanGenres(next.excludedGenres)),
        next.enabled ? 1 : 0,
        id,
      ],
    );
    return this.get(id);
  }

  remove(id: number) {
    const open = this.db.get<{ n: number }>("SELECT COUNT(*) n FROM weeks WHERE profile_id = ? AND status != 'cleaned'", [id]);
    if (open && open.n > 0) {
      throw new BadRequestException("Ce profil a encore des semaines non nettoyées : désactive-le et attends le prochain ménage");
    }
    this.db.run("DELETE FROM profiles WHERE id = ?", [id]);
  }

  blocked(profileId: number): string[] {
    return this.db
      .all<{ name: string }>("SELECT name FROM blocked_artists WHERE profile_id = ? ORDER BY name COLLATE NOCASE", [profileId])
      .map((r) => r.name);
  }

  block(profileId: number, artist: string) {
    const name = artist.trim();
    if (!name) throw new BadRequestException("Artiste manquant");
    this.get(profileId);
    this.db.run("INSERT OR IGNORE INTO blocked_artists (profile_id, name, normalized) VALUES (?, ?, ?)", [profileId, name, artistKey(name)]);
  }

  unblock(profileId: number, artist: string) {
    this.db.run("DELETE FROM blocked_artists WHERE profile_id = ? AND normalized = ?", [profileId, artistKey(artist)]);
  }

  blockedKeys(profileId: number): Set<string> {
    return new Set(
      this.db.all<{ normalized: string }>("SELECT normalized FROM blocked_artists WHERE profile_id = ?", [profileId]).map((r) => r.normalized),
    );
  }
}
