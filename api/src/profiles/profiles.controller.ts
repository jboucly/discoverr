import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Post, Put } from "@nestjs/common";
import type { ProfileDto } from "../contracts";
import { ListenbrainzService } from "../integrations/listenbrainz.service";
import { DEFAULT_GENRE_DIVERSITY, ProfilesService, type Profile, type ProfileInput } from "./profiles.service";

/** The Plex token is never sent back to the browser. */
const toDto = ({ plexToken, ...rest }: Profile): ProfileDto => ({ ...rest, hasPlexToken: !!plexToken });

function parseInput(body: Record<string, unknown>, partial: boolean): Partial<ProfileInput> {
  const out: Partial<ProfileInput> = {};
  const str = (k: keyof ProfileInput) => {
    if (body[k] === undefined) return;
    if (typeof body[k] !== "string") throw new BadRequestException(`${k} doit être un texte`);
    (out as Record<string, unknown>)[k] = body[k];
  };
  (["name", "listenbrainzUser", "playlistTitle", "likedSubdir"] as const).forEach(str);
  if (body.plexToken !== undefined) {
    if (body.plexToken !== null && typeof body.plexToken !== "string") throw new BadRequestException("plexToken invalide");
    out.plexToken = (body.plexToken as string | null) || null;
  }
  if (body.tracks !== undefined) out.tracks = Number(body.tracks);
  if (body.reviewMode !== undefined) out.reviewMode = body.reviewMode === true;
  if (body.enabled !== undefined) out.enabled = body.enabled === true;
  if (body.genreDiversity !== undefined) out.genreDiversity = Number(body.genreDiversity);
  if (body.excludedGenres !== undefined) {
    if (!Array.isArray(body.excludedGenres) || body.excludedGenres.some((g) => typeof g !== "string")) {
      throw new BadRequestException("excludedGenres doit être une liste de textes");
    }
    out.excludedGenres = body.excludedGenres as string[];
  }
  if (!partial) {
    out.plexToken ??= null;
    out.reviewMode ??= false;
    out.enabled ??= true;
    out.tracks ??= 30;
    out.likedSubdir ??= "pickarr";
    out.genreDiversity ??= DEFAULT_GENRE_DIVERSITY;
    out.excludedGenres ??= [];
  }
  return out;
}

@Controller("profiles")
export class ProfilesController {
  constructor(
    private readonly profiles: ProfilesService,
    private readonly listenbrainz: ListenbrainzService,
  ) {}

  @Get()
  list() {
    return this.profiles.list().map(toDto);
  }

  @Post()
  create(@Body() body: Record<string, unknown>) {
    return toDto(this.profiles.create(parseInput(body ?? {}, false) as ProfileInput));
  }

  @Put(":id")
  update(@Param("id", ParseIntPipe) id: number, @Body() body: Record<string, unknown>) {
    return toDto(this.profiles.update(id, parseInput(body ?? {}, true)));
  }

  @Delete(":id")
  @HttpCode(204)
  remove(@Param("id", ParseIntPipe) id: number) {
    this.profiles.remove(id);
  }

  @Post("check-listenbrainz")
  async checkListenbrainz(@Body() body: { user?: string }) {
    if (!body?.user) throw new BadRequestException("Compte manquant");
    try {
      return await this.listenbrainz.checkUser(body.user);
    } catch (err) {
      throw new BadRequestException((err as Error).message);
    }
  }

  @Get(":id/blocked")
  blocked(@Param("id", ParseIntPipe) id: number) {
    return this.profiles.blocked(id);
  }

  @Post(":id/blocked")
  block(@Param("id", ParseIntPipe) id: number, @Body() body: { artist?: string }) {
    this.profiles.block(id, String(body?.artist ?? ""));
    return this.profiles.blocked(id);
  }

  @Delete(":id/blocked")
  unblock(@Param("id", ParseIntPipe) id: number, @Body() body: { artist?: string }) {
    this.profiles.unblock(id, String(body?.artist ?? ""));
    return this.profiles.blocked(id);
  }
}
