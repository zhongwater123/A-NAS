import { APIError, call, client } from "../api/client";
import type { MusicSources, MusicStatus, MusicTrack } from "../api.generated";
import { validateMusicStatus } from "../music.validators.generated";
import { validateMusicFavorites } from "../music-favorites.validators.generated";
import { validateMusicPlaylists } from "../music-playlists.validators.generated";
import { validateMusicSources } from "../music-sources.validators.generated";

export type {
  MusicFavorite as Favorite,
  MusicLibrary,
  MusicPlay as Play,
  MusicPlaylist as Playlist,
  MusicSources,
  MusicStatus,
  MusicTrack as Track,
} from "../api.generated";
export type TrackFormat = MusicTrack["format"];
export type ScanStatus = MusicStatus["scan"];
export type MusicSource = MusicSources["items"][number];

const id = encodeURIComponent;
const track = (trackId: string) => ({ params: { path: { trackId } } });
const playlist = (playlistId: string) => ({ params: { path: { playlistId } } });

// reply takes only the documented status and a body that fits the contract as
// an answer; any other success is no answer.
function reply<Data>(
  pending: Promise<{ data?: Data; error?: unknown; response: Response }>,
  status: 200 | 201 | 202 | 204,
  validate?: (data: unknown) => boolean,
) {
  return call(
    pending.then((result) => {
      const { response, data } = result;
      if (response.ok && (response.status !== status || (validate && !validate(data)))) {
        throw new APIError(response.status, "malformed_response");
      }
      return result;
    }),
  );
}

export const getMusicStatus = (signal: AbortSignal) =>
  reply(client.GET("/api/v1/music/library", { signal }), 200, validateMusicStatus);
export const scanMusic = (signal?: AbortSignal) =>
  reply(client.POST("/api/v1/music/library/scan", { signal }), 202, validateMusicStatus);
export const readTracks = (signal?: AbortSignal) => call(client.GET("/api/v1/music/tracks", { signal }));
export const listTracks = () => readTracks();
export const getLyrics = async (trackId: string, signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/tracks/{trackId}/lyrics", { ...track(trackId), signal }))).text;
export const streamURL = (trackId: string, start = 0) =>
  `/api/v1/music/tracks/${id(trackId)}/stream${start > 0 ? `?start=${start.toFixed(3)}` : ""}`;
export const coverURL = (coverId: string, size: "small" | "large" = "small") =>
  `/api/v1/music/covers/${id(coverId)}?size=${size}`;

export const listSources = (signal?: AbortSignal) =>
  reply(client.GET("/api/v1/music/sources", { signal }), 200, validateMusicSources);
export const setSources = (
  custom: boolean,
  items: Array<{ spaceId: string; folderId?: string }>,
  signal?: AbortSignal,
) => reply(client.PUT("/api/v1/music/sources", { body: { custom, items }, signal }), 200, validateMusicSources);

export const listFavorites = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/favorites", { signal }))).items;
export const readFavoriteStatus = async (signal?: AbortSignal) =>
  (await reply(client.GET("/api/v1/music/favorites", { signal }), 200, validateMusicFavorites)).items;

export const setFavorite = (trackId: string, favorite: boolean, signal?: AbortSignal) =>
  reply(
    favorite
      ? client.PUT("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal })
      : client.DELETE("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal }),
    204,
  );

export const listRecent = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/recent", { signal }))).items;
export const clearRecent = async (signal?: AbortSignal) => {
  const pending = client.DELETE("/api/v1/music/recent", { signal });
  await call(pending);
  return (await pending).response.status === 204;
};
export const recordPlay = async (trackId: string, signal?: AbortSignal) => {
  const pending = client.POST("/api/v1/music/plays", { body: { trackId }, signal });
  await call(pending);
  return (await pending).response.status === 204;
};

const playlistRow = (data: unknown) => validateMusicPlaylists({ items: [data] });
export const listPlaylists = async (signal?: AbortSignal) =>
  (await reply(client.GET("/api/v1/music/playlists", { signal }), 200, validateMusicPlaylists)).items;
export const createPlaylist = (name: string, trackIds: string[] = [], signal?: AbortSignal) =>
  reply(client.POST("/api/v1/music/playlists", { body: { name, trackIds }, signal }), 201, playlistRow);
export const updatePlaylist = (listId: string, change: { name?: string; trackIds?: string[] }, signal?: AbortSignal) =>
  reply(
    client.PATCH("/api/v1/music/playlists/{playlistId}", { ...playlist(listId), body: change, signal }),
    200,
    playlistRow,
  );
export const addToPlaylist = (listId: string, trackIds: string[], signal?: AbortSignal) =>
  reply(
    client.POST("/api/v1/music/playlists/{playlistId}/tracks", { ...playlist(listId), body: { trackIds }, signal }),
    200,
    playlistRow,
  );
export const deletePlaylist = (listId: string, signal?: AbortSignal) =>
  reply(client.DELETE("/api/v1/music/playlists/{playlistId}", { ...playlist(listId), signal }), 204);
