// Imported first by every test: env.ts reads the environment when loaded and requires these variables.
import { Logger } from "@nestjs/common";

process.env.LISTENBRAINZ_TOKEN = "test";
process.env.PICKARR_API_KEY = "test";
process.env.PLEX_TOKEN = "admin-token";
for (const name of ["LISTENBRAINZ_USER", "DRY_RUN", "DISCOVERR_CRON", "DISCORD_WEBHOOK_URL", "PICKARR_SUBFOLDER", "ALLOW_DELETE_IN_PICKARR_LIBRARY"]) {
  delete process.env[name];
}

Logger.overrideLogger(false);
