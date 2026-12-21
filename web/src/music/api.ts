import { APIError, call, client } from "../api/client";
import type { MusicSources, MusicStatus, MusicTrack } from "../api.generated";
import { validateMusicStatus } from "../music.validators.generated";
import { validateMusicFavorites } from "../music-favorites.validators.generated";
import { validateMusicPlaylists } from "../music-playlists.validators.generated";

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

function statusReceipt(
  pending: Promise<{ data?: MusicStatus; error?: unknown; response: Response }>,
  expected: 200 | 202,
) {
  return call(
    pending.then((reply) => {
      if (reply.response.ok && (reply.response.status !== expected || !validateMusicStatus(reply.data))) {
        throw new APIError(reply.response.status, "malformed_response");
      }
      return reply;
    }),
  );
}

export const getMusicStatus = (signal: AbortSignal) =>
  statusReceipt(client.GET("/api/v1/music/library", { signal }), 200);
export const scanMusic = (signal?: AbortSignal) =>
  statusReceipt(client.POST("/api/v1/music/library/scan", { signal }), 202);
export const readTracks = (signal?: AbortSignal) => call(client.GET("/api/v1/music/tracks", { signal }));
export const listTracks = () => readTracks();
export const getLyrics = async (trackId: string, signal?: AbortSignal) =>
  (await call(client.GET("/api/v1/music/tracks/{trackId}/lyrics", { ...track(trackId), signal }))).text;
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
export const readFavoriteStatus = async (signal?: AbortSignal) =>
  (
    await call(
      client.GET("/api/v1/music/favorites", { signal }).then((reply) => {
        if (reply.response.ok && (reply.response.status !== 200 || !validateMusicFavorites(reply.data))) {
          throw new APIError(reply.response.status, "malformed_response");
        }
        return reply;
      }),
    )
  ).items;

export const setFavorite = (trackId: string, favorite: boolean, signal?: AbortSignal) =>
  call(
    (favorite
      ? client.PUT("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal })
      : client.DELETE("/api/v1/music/favorites/{trackId}", { ...track(trackId), signal })
    ).then((reply) => {
      if (reply.response.ok && reply.response.status !== 204) {
        throw new APIError(reply.response.status, "malformed_response");
      }
      return reply;
    }),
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

function playlistReply<Data>(
  pending: Promise<{ data?: Data; error?: unknown; response: Response }>,
  status: 200 | 201 | 204,
  validate?: (data: unknown) => boolean,
) {
  return call(
    pending.then((reply) => {
      if (reply.response.ok && (reply.response.status !== status || (validate && !validate(reply.data)))) {
        throw new APIError(reply.response.status, "malformed_response");
      }
      return reply;
    }),
  );
}

const playlistRow = (data: unknown) => validateMusicPlaylists({ items: [data] });
export const listPlaylists = async (signal?: AbortSignal) =>
  (await playlistReply(client.GET("/api/v1/music/playlists", { signal }), 200, validateMusicPlaylists)).items;
export const createPlaylist = (name: string, trackIds: string[] = [], signal?: AbortSignal) =>
  playlistReply(client.POST("/api/v1/music/playlists", { body: { name, trackIds }, signal }), 201, playlistRow);
export const updatePlaylist = (listId: string, change: { name?: string; trackIds?: string[] }, signal?: AbortSignal) =>
  playlistReply(
    client.PATCH("/api/v1/music/playlists/{playlistId}", { ...playlist(listId), body: change, signal }),
    200,
    playlistRow,
  );
export const addToPlaylist = (listId: string, trackIds: string[], signal?: AbortSignal) =>
  playlistReply(
    client.POST("/api/v1/music/playlists/{playlistId}/tracks", { ...playlist(listId), body: { trackIds }, signal }),
    200,
    playlistRow,
  );
export const deletePlaylist = (listId: string, signal?: AbortSignal) =>
  playlistReply(client.DELETE("/api/v1/music/playlists/{playlistId}", { ...playlist(listId), signal }), 204);
