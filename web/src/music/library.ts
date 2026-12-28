import { Lrc } from "lrc-kit";

import { compareNames } from "../lib/fileNames";
import { relativeTime as formatRelativeTime } from "../lib/time";
import type { MusicSource, Track } from "./api";

export const unknownAlbum = "未知专辑";
export const unknownArtist = "未知歌手";
export const variousArtists = "群星";

// Chinese collation orders Hanzi by pinyin, so 陈奕迅 sorts beside Chen; a
// missing title or name sorts as empty.
export const compareText = (left = "", right = "") => compareNames(left, right);

export interface Album {
  id: string;
  title: string;
  artist: string;
  year?: number;
  tracks: Track[];
  coverId?: string;
  durationMs: number;
  addedAt: string;
}

export interface Artist {
  key: string;
  name: string;
  tracks: Track[];
  albums: Album[];
  coverId?: string;
}

export interface Genre {
  key: string;
  name: string;
  tracks: Track[];
  coverIds: string[];
}

export interface Folder {
  key: string;
  spaceId: string;
  path: string;
  name: string;
  folders: Folder[];
  tracks: Track[];
  // Tracks in this folder and every folder below it.
  total: number;
}

export interface LibraryIndex {
  tracks: Track[];
  byId: Map<string, Track>;
  albums: Album[];
  albumsById: Map<string, Album>;
  artists: Artist[];
  artistsByKey: Map<string, Artist>;
  genres: Genre[];
  genresByKey: Map<string, Genre>;
  folders: Map<string, Folder>;
}

export const artistKey = (name: string) => name.trim().toLocaleLowerCase("zh-CN");
export const folderKey = (spaceId: string, path: string) => `${spaceId}\u0000${path}`;
export const artistsOf = (track: Track) => (track.artists?.length ? track.artists : [track.artist || unknownArtist]);
export const artistLine = (track: Track) =>
  track.artists?.length ? track.artists.join(" / ") : track.artist || unknownArtist;

export const byAlbumOrder = (left: Track, right: Track) =>
  (left.discNo ?? 1) - (right.discNo ?? 1) ||
  (left.trackNo ?? 0) - (right.trackNo ?? 0) ||
  compareText(left.name, right.name);

// UTC timestamps from Go omit trailing fractional zeroes. Normalize the
// fraction without losing nanosecond precision.
function addedOrderKey(addedAt: string): string {
  return addedAt.replace(
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/,
    (_, seconds: string, fraction = "") => `${seconds}.${fraction.padEnd(9, "0")}Z`,
  );
}

function addedOrderKeys(rows: readonly { addedAt: string }[]): Map<string, string> {
  const keys = new Map<string, string>();
  for (const { addedAt } of rows) {
    if (!keys.has(addedAt)) keys.set(addedAt, addedOrderKey(addedAt));
  }
  return keys;
}

function latestAddedAt(tracks: Track[]): string {
  let latest = "";
  let latestKey = "";
  for (const { addedAt } of tracks) {
    const key = addedOrderKey(addedAt);
    if (key > latestKey) {
      latest = addedAt;
      latestKey = key;
    }
  }
  return latest;
}

export function buildIndex(tracks: Track[]): LibraryIndex {
  // Bound temporary keys for catalogs with mostly unique credits.
  const keyLimit = 4096;
  const keys = new Map<string, string>();
  const normalizedKey = (name: string) => {
    let key = keys.get(name);
    if (key === undefined) {
      key = artistKey(name);
      if (keys.size < keyLimit) keys.set(name, key);
    }
    return key;
  };
  const byId = new Map<string, Track>();
  const albumTracks = new Map<string, Track[]>();
  for (const track of tracks) {
    byId.set(track.id, track);
    const list = albumTracks.get(track.albumId);
    if (list) list.push(track);
    else albumTracks.set(track.albumId, [track]);
  }
  const albums: Album[] = [];
  for (const [id, list] of albumTracks) {
    list.sort(byAlbumOrder);
    const first = list[0];
    const credited = new Set(list.map((track) => artistsOf(track)[0]));
    const unknown = id === "album:unknown";
    albums.push({
      id,
      title: unknown ? unknownAlbum : (first.album ?? unknownAlbum),
      artist: unknown
        ? variousArtists
        : first.albumArtist || (credited.size === 1 ? artistsOf(first)[0] : variousArtists),
      year: list.find((track) => track.year)?.year,
      tracks: list,
      coverId: list.find((track) => track.coverId)?.coverId,
      durationMs: list.reduce((sum, track) => sum + (track.durationMs ?? 0), 0),
      addedAt: latestAddedAt(list),
    });
  }
  albums.sort(
    (left, right) =>
      Number(left.id === "album:unknown") - Number(right.id === "album:unknown") ||
      compareText(left.title, right.title),
  );
  const albumsById = new Map(albums.map((album) => [album.id, album]));

  const artistsByKey = new Map<string, Artist>();
  // Distinct raw credits can normalize to the same group. Count each track
  // once per group while keeping the original display spelling.
  const memberKeys = new Set<string>();
  for (const track of tracks) {
    memberKeys.clear();
    for (const name of artistsOf(track)) {
      const key = normalizedKey(name);
      if (memberKeys.has(key)) continue;
      memberKeys.add(key);
      let artist = artistsByKey.get(key);
      if (!artist) {
        artist = { key, name, tracks: [], albums: [] };
        artistsByKey.set(key, artist);
      }
      artist.tracks.push(track);
    }
  }
  // Visit each album's credits once, including guests on individual tracks.
  for (const album of albums) {
    if (album.id === "album:unknown") continue;
    const credited = new Set<string>();
    for (const track of album.tracks) {
      for (const name of artistsOf(track)) credited.add(normalizedKey(name));
    }
    for (const key of credited) artistsByKey.get(key)!.albums.push(album);
  }
  for (const artist of artistsByKey.values()) {
    artist.albums.sort((left, right) => (right.year ?? 0) - (left.year ?? 0) || compareText(left.title, right.title));
    artist.coverId =
      artist.albums.find((album) => album.coverId)?.coverId ?? artist.tracks.find((track) => track.coverId)?.coverId;
    artist.tracks.sort((left, right) => compareText(left.title, right.title));
  }
  const artists = [...artistsByKey.values()].sort(
    (left, right) =>
      Number(left.name === unknownArtist) - Number(right.name === unknownArtist) || compareText(left.name, right.name),
  );

  const genresByKey = new Map<string, Genre>();
  for (const track of tracks) {
    memberKeys.clear();
    for (const name of track.genres ?? []) {
      const key = normalizedKey(name);
      if (memberKeys.has(key)) continue;
      memberKeys.add(key);
      let genre = genresByKey.get(key);
      if (!genre) {
        genre = { key, name, tracks: [], coverIds: [] };
        genresByKey.set(key, genre);
      }
      genre.tracks.push(track);
      if (track.coverId && genre.coverIds.length < 4 && !genre.coverIds.includes(track.coverId))
        genre.coverIds.push(track.coverId);
    }
  }
  const genres = [...genresByKey.values()].sort(
    (left, right) => right.tracks.length - left.tracks.length || compareText(left.name, right.name),
  );

  return {
    tracks,
    byId,
    albums,
    albumsById,
    artists,
    artistsByKey,
    genres,
    genresByKey,
    folders: buildFolders(tracks),
  };
}

// buildFolders makes the folder tree of every space that holds music; the
// key "" path is each space's root.
function buildFolders(tracks: Track[]): Map<string, Folder> {
  const folders = new Map<string, Folder>();
  const parentFirst: Folder[] = [];
  const ensure = (spaceId: string, path: string): Folder => {
    const key = folderKey(spaceId, path);
    let folder = folders.get(key);
    if (folder) return folder;
    const slash = path.lastIndexOf("/");
    folder = { key, spaceId, path, name: path.slice(slash + 1), folders: [], tracks: [], total: 0 };
    folders.set(key, folder);
    if (path) {
      const parent = ensure(spaceId, path.slice(0, Math.max(0, slash)));
      parent.folders.push(folder);
    }
    parentFirst.push(folder);
    return folder;
  };
  for (const track of tracks) {
    const folder = ensure(track.spaceId, track.folder);
    folder.tracks.push(track);
  }
  // Creation finishes after the parent, even when another child comes later.
  // Count the children once, rather than walking all ancestors for each song.
  for (let at = parentFirst.length - 1; at >= 0; at -= 1) {
    const folder = parentFirst[at];
    folder.total = folder.tracks.length;
    for (const child of folder.folders) folder.total += child.total;
    folder.folders.sort((left, right) => compareText(left.name, right.name));
    folder.tracks.sort(byAlbumOrder);
  }
  return folders;
}

// sourceFolder is the folder a music source starts at, if it holds music.
export const sourceFolder = (index: LibraryIndex, source: MusicSource) =>
  index.folders.get(folderKey(source.spaceId, source.path));

// folderTracks lists every track in a folder and below it, in folder order.
export function folderTracks(folder: Folder): Track[] {
  const tracks = [...folder.tracks];
  const pending = [...folder.folders].reverse();
  // A stack visits each folder once, keeping the sorted siblings in order.
  while (pending.length) {
    const current = pending.pop()!;
    for (const track of current.tracks) tracks.push(track);
    for (let i = current.folders.length - 1; i >= 0; i -= 1) pending.push(current.folders[i]);
  }
  return tracks;
}

export type SongSort = "title" | "artist" | "album" | "added" | "duration";

export function sortAlbumsByAdded(albums: Album[]): Album[] {
  const keys = addedOrderKeys(albums);
  return [...albums].sort((left, right) => keys.get(right.addedAt)!.localeCompare(keys.get(left.addedAt)!));
}

export function sortTracks(tracks: Track[], sort: SongSort, descending = false): Track[] {
  const addedKeys = sort === "added" ? addedOrderKeys(tracks) : new Map<string, string>();
  const compare: Record<SongSort, (left: Track, right: Track) => number> = {
    title: (left, right) => compareText(left.title, right.title),
    artist: (left, right) =>
      compareText(artistLine(left), artistLine(right)) ||
      compareText(left.album, right.album) ||
      byAlbumOrder(left, right),
    album: (left, right) => compareText(left.album, right.album) || byAlbumOrder(left, right),
    added: (left, right) => addedKeys.get(left.addedAt)!.localeCompare(addedKeys.get(right.addedAt)!),
    duration: (left, right) => (left.durationMs ?? 0) - (right.durationMs ?? 0),
  };
  const sorted = [...tracks].sort(compare[sort]);
  return descending ? sorted.reverse() : sorted;
}

interface FoldedField {
  raw: string;
  value: string;
  han: boolean | undefined;
}

type FoldSearchField = (text?: string) => FoldedField | undefined;
const fieldFoldCountLimit = 32_768;
const fieldFoldUnitLimit = 1_048_576;
let searchFieldFolds: WeakMap<LibraryIndex, FoldSearchField> | undefined;

// Only a nonempty search prepares text, and only the current library index
// owns its folds. A full cache keeps its entries and folds misses normally;
// a scan larger than the budget cannot churn the entire cache on each query.
function foldFieldsFor(index: LibraryIndex): FoldSearchField {
  const indexes = (searchFieldFolds ??= new WeakMap());
  const existing = indexes.get(index);
  if (existing) return existing;
  const fields = new Map<string, FoldedField>();
  let units = 0;
  const fold: FoldSearchField = (text) => {
    if (!text) return undefined;
    const cached = fields.get(text);
    if (cached) return cached;
    const value = normalize(text);
    const field: FoldedField = { raw: text, value: value === text ? text : value, han: undefined };
    const added = text.length + value.length;
    if (fields.size < fieldFoldCountLimit && added <= fieldFoldUnitLimit - units) {
      fields.set(text, field);
      units += added;
    }
    return field;
  };
  indexes.set(index, fold);
  return fold;
}

// PinyinMatch tells whether Hanzi text matches a pinyin query such as "zjl"
// or "zhoujielun"; search loads it on first use.
export type PinyinMatch = (text: string, query: string) => boolean;

const normalize = (value = "") => value.normalize("NFKC").toLocaleLowerCase("zh-CN");
const hasHan = (value: string) => /\p{Script=Han}/u.test(value);
const pinyinText = /^[a-z\s]+$/;

function searchTerms(rawQuery: string) {
  const query = normalize(rawQuery.trim());
  return { query, words: query.split(/\s+/) };
}

// A single word can need pinyin even if the others match by text.
export function canMatchPinyin(rawQuery: string): boolean {
  return searchTerms(rawQuery).words.some((word) => pinyinText.test(word));
}

interface SearchTerm {
  text: string;
  romanized?: string;
}

// A folded field keeps the original spelling for pinyin. Even the Han check
// uses the original text, not the normalized compatibility characters.
function matchScore(field: FoldedField | undefined, term: SearchTerm, pinyin?: PinyinMatch): number {
  if (!field) return 0;
  const { value } = field;
  if (value === term.text) return 4;
  if (value.startsWith(term.text)) return 3;
  if (value.includes(term.text)) return 2;
  if (term.romanized !== undefined && (field.han ??= hasHan(field.raw)) && pinyin?.(field.raw, term.romanized))
    return 1;
  return 0;
}

export interface SearchResults {
  tracks: Track[];
  albums: Album[];
  artists: Artist[];
}

// search matches every word of the query against titles, artists and albums,
// by text or, for Hanzi, by pinyin, and orders closer matches first.
export function search(index: LibraryIndex, rawQuery: string, pinyin?: PinyinMatch): SearchResults {
  const { query, words } = searchTerms(rawQuery);
  if (!query) return { tracks: [], albums: [], artists: [] };
  const prepare = (text: string): SearchTerm => ({
    text,
    romanized: pinyin && pinyinText.test(text) ? text.replace(/\s+/g, "") : undefined,
  });
  const terms = words.map(prepare);
  const whole = pinyin && terms.length > 1 ? prepare(query) : undefined;
  const fold = foldFieldsFor(index);
  const scoreAll = (title?: string, credit?: string, album?: string) => {
    const heading = fold(title),
      artist = fold(credit),
      collection = fold(album);
    let total = 0;
    for (const term of terms) {
      const best = Math.max(
        matchScore(heading, term, pinyin) * 3,
        matchScore(artist, term, pinyin) * 2,
        matchScore(collection, term, pinyin),
      );
      if (!best) {
        // A whole query in pinyin may span words: "zhou jie lun".
        if (
          whole &&
          (matchScore(heading, whole, pinyin) ||
            matchScore(artist, whole, pinyin) ||
            matchScore(collection, whole, pinyin))
        )
          return 1;
        return 0;
      }
      total += best;
    }
    return total;
  };
  const rank = <T>(items: T[], score: (item: T) => number, name: (item: T) => string) => {
    const matched: Array<{ item: T; score: number }> = [];
    for (const item of items) {
      const value = score(item);
      if (value > 0) matched.push({ item, score: value });
    }
    return matched
      .sort((left, right) => right.score - left.score || compareText(name(left.item), name(right.item)))
      .map((entry) => entry.item);
  };
  return {
    tracks: rank(
      index.tracks,
      (track) => scoreAll(track.title, artistLine(track), track.album),
      (track) => track.title,
    ),
    albums: rank(
      index.albums,
      (album) => (album.id === "album:unknown" ? 0 : scoreAll(album.title, album.artist)),
      (album) => album.title,
    ),
    artists: rank(
      index.artists,
      (artist) => scoreAll(artist.name),
      (artist) => artist.name,
    ),
  };
}

// formatDuration shows a length or position; undefined means unknown.
export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "--:--";
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function formatTotal(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分钟` : `${hours} 小时`;
}

export const totalDuration = (tracks: Track[]) => tracks.reduce((sum, track) => sum + (track.durationMs ?? 0), 0);

export function summary(tracks: Track[]): string {
  const count = `${tracks.length} 首`;
  const unknown = tracks.reduce((n, track) => (track.durationMs === undefined ? n + 1 : n), 0);
  if (unknown > 0 && unknown === tracks.length) return `${count} · 时长未知`;
  const total = totalDuration(tracks);
  if (unknown > 0) return `${count} · 已知时长 ${total ? formatTotal(total) : "0 秒"} · ${unknown} 首时长未知`;
  return total ? `${count} · ${formatTotal(total)}` : count;
}

export function relativeTime(iso: string, now = Date.now()): string {
  return formatRelativeTime(iso, now, { dateAfterDays: 7 });
}

export const formatLabel: Record<string, string> = {
  mp3: "MP3",
  flac: "FLAC",
  m4a: "AAC",
  aac: "AAC",
  ogg: "OGG",
  opus: "OPUS",
  wav: "WAV",
  ape: "APE",
  wma: "WMA",
  wv: "WavPack",
  aiff: "AIFF",
  dsf: "DSD",
  dff: "DSD",
};
export const qualityOf = (track: Track) =>
  track.codec === "alac" ? "ALAC" : (formatLabel[track.format] ?? track.format.toUpperCase());
const losslessFormats = new Set(["flac", "wav", "ape", "wv", "aiff", "dsf", "dff"]);
// WMA Lossless shares the .wma extension with lossy WMA.
export const lossless = (track: Track) =>
  losslessFormats.has(track.format) || track.codec === "alac" || track.codec === "wmalossless";

export interface LyricLine {
  time: number;
  text: string;
}
export interface Lyrics {
  synced: boolean;
  offsetApplied?: boolean;
  lines: LyricLine[];
}

// parseLyrics reads LRC text with lrc-kit; text without time tags is shown
// as plain lyrics. Times are in seconds.
export function parseLyrics(text: string): Lyrics {
  const parsed = Lrc.parse(text);
  const rawOffset = parsed.info.offset;
  const milliseconds = rawOffset && /^[+-]?\d+$/.test(rawOffset) ? Number(rawOffset) : 0;
  const offsetApplied = Number.isSafeInteger(milliseconds) && milliseconds !== 0;
  // A positive offset brings the lyrics forward; lrc-kit adds what it is given.
  if (offsetApplied) parsed.offset(-milliseconds / 1000);
  const lines = parsed.lyrics
    .map((lyric) => ({ time: lyric.timestamp, text: lyric.content.trim() }))
    .sort((left, right) => left.time - right.time);
  if (lines.length) return { synced: true, ...(offsetApplied && { offsetApplied }), lines };
  const plain = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\[[a-z]+:.*\]$/i.test(line));
  return { synced: false, lines: plain.map((line) => ({ time: -1, text: line })) };
}

export function canSeekLyric(lyrics: Lyrics, line: LyricLine, duration: number): boolean {
  return !lyrics.offsetApplied || (Number.isFinite(duration) && duration > 0 && line.time < duration);
}

// activeLine is the index of the synced line playing at time, or -1.
export function activeLine(lyrics: Lyrics, time: number, duration = 0): number {
  if (!lyrics.synced) return -1;
  let found = -1;
  for (let index = 0; index < lyrics.lines.length; index++) {
    if (canSeekLyric(lyrics, lyrics.lines[index], duration) && lyrics.lines[index].time <= time + 0.15) found = index;
    else break;
  }
  return found;
}

export function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

// hue gives a name a stable colour for covers and genre cards.
export function hue(name: string): number {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.codePointAt(0)!) % 360;
  return hash;
}
