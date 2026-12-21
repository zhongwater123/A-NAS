import { APIError, call, client } from "../api/client";
import type { MusicSources, MusicStatus, MusicTrack } from "../api.generated";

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

export const getMusicStatus = (signal: AbortSignal) => call(client.GET("/api/v1/music/library", { signal }));
export const scanMusic = (signal?: AbortSignal) => call(client.POST("/api/v1/music/library/scan", { signal }));
export const readTracks = (signal?: AbortSignal) => call(client.GET("/api/v1/music/tracks", { signal }));
export const listTracks = () => readTracks();
export const getLyrics = async (trackId: string) =>
  (await call(client.GET("/api/v1/music/tracks/{trackId}/lyrics", track(trackId)))).text;
export const streamURL = (trackId: string, start = 0) =>
  `/api/v1/music/tracks/${id(trackId)}/stream${start > 0 ? `?start=${start.toFixed(3)}` : ""}`;
export const coverURL = (coverId: string, size: "small" | "large" = "small") =>
  `/api/v1/music/covers/${id(coverId)}?size=${size}`;

async function checkedSources(result: { data?: MusicSources; error?: unknown; response: Response }) {
  if (result.response.ok) {
    const { validateMusicSources } = await import("../music-sources.validators.generated");
    if (result.response.status !== 200 || !validateMusicSources(result.data)) {
      throw new APIError(result.response.status, "malformed_response");
    }
  }
  return result;
}

export const listSources = (signal?: AbortSignal) =>
  call(client.GET("/api/v1/music/sources", { signal }).then(checkedSources));
export const setSources = (
  custom: boolean,
  items: Array<{ spaceId: string; folderId?: string }>,
  signal?: AbortSignal,
) => call(client.PUT("/api/v1/music/sources", { body: { custom, items }, signal }).then(checkedSources));

export const listFavorites = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/favorites", { signal }))).items;
export const setFavorite = (trackId: string, favorite: boolean, signal?: AbortSignal) =>
  call(
    favorite
      ? client.PUT("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal })
      : client.DELETE("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal }),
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

export const listPlaylists = async (signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/playlists", { signal }))).items;
export const createPlaylist = (name: string, trackIds: string[] = [], signal?: AbortSignal) =>
  call(client.POST("/api/v1/music/playlists", { body: { name, trackIds }, signal }));
export const updatePlaylist = (
  playlistId: string,
  change: { name?: string; trackIds?: string[] },
  signal?: AbortSignal,
) => call(client.PATCH("/api/v1/music/playlists/{playlistId}", { ...playlist(playlistId), body: change, signal }));
export const addToPlaylist = (playlistId: string, trackIds: string[], signal?: AbortSignal) =>
  call(
    client.POST("/api/v1/music/playlists/{playlistId}/tracks", { ...playlist(playlistId), body: { trackIds }, signal }),
  );
export const deletePlaylist = (playlistId: string, signal?: AbortSignal) =>
  call(client.DELETE("/api/v1/music/playlists/{playlistId}", { ...playlist(playlistId), signal }));
