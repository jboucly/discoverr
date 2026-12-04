/** Migrations applied in order at startup. Never edit a released migration: add a new one. */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    lastfm_user TEXT NOT NULL,
    plex_token TEXT,
    playlist_title TEXT NOT NULL,
    tracks INTEGER NOT NULL DEFAULT 30,
    liked_subdir TEXT NOT NULL DEFAULT 'pickarr',
    review_mode INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE blocked_artists (
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    normalized TEXT NOT NULL,
    PRIMARY KEY (profile_id, normalized)
  );

  -- status : review (en attente de validation) -> downloading -> active (playlist en place) -> cleaned
  CREATE TABLE weeks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    activated_at TEXT,
    cleaned_at TEXT
  );
  CREATE INDEX weeks_profile ON weeks(profile_id, status);

  -- status : candidate, rejected, queued, imported, failed, liked, deleted, pending (ménage reporté)
  CREATE TABLE tracks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    week_id INTEGER NOT NULL REFERENCES weeks(id) ON DELETE CASCADE,
    artist TEXT NOT NULL,
    title TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    score REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL,
    link TEXT,
    preview_url TEXT,
    cover_url TEXT,
    pick_id INTEGER,
    file TEXT,
    rating_key TEXT,
    rating INTEGER,
    keep INTEGER NOT NULL DEFAULT 0,
    lossless INTEGER,
    origin TEXT,
    quality TEXT,
    error TEXT,
    position INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX tracks_week ON tracks(week_id);
  CREATE INDEX tracks_key ON tracks(key);
  CREATE INDEX tracks_file ON tracks(file);

  CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    profile_id INTEGER REFERENCES profiles(id) ON DELETE SET NULL,
    trigger TEXT NOT NULL,
    dry_run INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    ok INTEGER,
    step TEXT,
    error TEXT
  );
  `,
  // Genre diversity: Last.fm tag cache, per-profile settings, genre shown on each track.
  `
  CREATE TABLE artist_tags (
    artist_key TEXT PRIMARY KEY,
    tags TEXT NOT NULL,
    fetched_at TEXT NOT NULL
  );
  ALTER TABLE profiles ADD COLUMN genre_diversity REAL NOT NULL DEFAULT 0.5;
  ALTER TABLE profiles ADD COLUMN excluded_genres TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tracks ADD COLUMN genre TEXT;
  `,
  // ListenBrainz replaces Last.fm (its API became Pro-only): profiles name a ListenBrainz account, the tags now come
  // from MusicBrainz (the Last.fm ones are dropped), and the listens are mirrored locally because ListenBrainz cannot
  // say per track whether a user has played it.
  `
  ALTER TABLE profiles RENAME COLUMN lastfm_user TO listenbrainz_user;
  DELETE FROM artist_tags;
  CREATE TABLE listens (
    username TEXT NOT NULL,
    listened_at INTEGER NOT NULL,
    artist TEXT NOT NULL,
    title TEXT NOT NULL,
    artist_key TEXT NOT NULL,
    track_key TEXT NOT NULL,
    main_artist TEXT NOT NULL,
    artist_mbid TEXT,
    recording_mbid TEXT
  );
  CREATE INDEX listens_by_user ON listens (username, listened_at);
  `,
];
