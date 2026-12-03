import { ConnectorError } from "./errors.js";
import { clip, connectorJson, connectorWrite } from "./http.js";

const API = "https://api.spotify.com/v1";
const SPOTIFY_ID = /^[A-Za-z0-9]{1,64}$/;
const SPOTIFY_URI = /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/;
const MAX_NAME = 256;
const MAX_DESCRIPTION = 4_000;
const ACTIONS = new Set(["play", "pause", "next", "previous", "shuffle", "repeat", "volume", "seek"] as const);
const REPEAT_STATES = new Set(["off", "context", "track"]);

export type SpotifyClientOptions = {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
};

export type SpotifyTrack = {
  readonly id: string;
  readonly name: string;
  readonly artists: readonly string[];
  readonly album: string;
  readonly uri: string;
};

export type SpotifyPlayback = {
  readonly playing: boolean;
  readonly device: string;
  readonly track: string;
  readonly artists: readonly string[];
  readonly shuffle: boolean;
  readonly repeat: string;
  readonly progressMs: number | null;
};

export type SpotifyPlaylist = {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly trackCount: number;
  readonly public: boolean | null;
  readonly url: string;
};

export type SpotifyControlInput = {
  readonly action: "play" | "pause" | "next" | "previous" | "shuffle" | "repeat" | "volume" | "seek";
  readonly shuffle?: boolean;
  readonly repeat?: string;
  readonly volumePercent?: number;
  readonly positionMs?: number;
};

/** Spotify Web API client. Playback and playlist read + modify; a 204 player means no active device. */
export class SpotifyClient {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: SpotifyClientOptions) {
    this.#fetch = options.fetch;
    this.#timeoutMs = options.timeoutMs;
  }

  async search(token: string, query: string, options: { readonly type?: string; readonly limit?: number } = {}): Promise<SpotifyTrack[]> {
    const q = query.trim();
    if (q === "" || q.length > 256) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "query must be 1-256 characters");
    const types = (options.type ?? "track").split(",").map((part) => part.trim());
    if (types.some((part) => !/^(track|artist|album|playlist)$/.test(part)) || types.length === 0) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "type must be track, artist, album or playlist");
    }
    const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 10)));
    const body = await this.#get(token,
      `/search?q=${encodeURIComponent(q)}&type=${encodeURIComponent(types.join(","))}&limit=${limit}`);
    const tracks = isRecord(body) && isRecord(body.tracks) && Array.isArray(body.tracks.items)
      ? body.tracks.items
      : [];
    return tracks.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") return [];
      return [{
        id: entry.id,
        name: clip(entry.name, 200),
        artists: artistNames(entry.artists),
        album: isRecord(entry.album) && typeof entry.album.name === "string" ? clip(entry.album.name, 200) : "",
        uri: typeof entry.uri === "string" ? entry.uri : "",
      }];
    });
  }

  async getPlayback(token: string): Promise<SpotifyPlayback> {
    const response = await this.#fetch(`${API}/me/player`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });
    if (response.status === 204) {
      return { playing: false, device: "", track: "", artists: [], shuffle: false, repeat: "off", progressMs: null };
    }
    if (response.status === 401) throw new ConnectorError("CONNECTOR_AUTH_EXPIRED", "connector authorization expired; reauthorize it");
    if (response.status === 403) throw new ConnectorError("CONNECTOR_SCOPE_DENIED", "the connector is missing a required scope");
    if (!response.ok) throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream is unavailable");
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "connector upstream returned invalid JSON");
    }
    const record = isRecord(body) ? body : {};
    const item = isRecord(record.item) ? record.item : {};
    return {
      playing: record.is_playing === true,
      device: isRecord(record.device) && typeof record.device.name === "string" ? record.device.name : "",
      track: typeof item.name === "string" ? clip(item.name, 200) : "",
      artists: artistNames(item.artists),
      shuffle: record.shuffle_state === true,
      repeat: typeof record.repeat_state === "string" ? record.repeat_state : "off",
      progressMs: typeof record.progress_ms === "number" ? record.progress_ms : null,
    };
  }

  async controlPlayback(token: string, input: SpotifyControlInput): Promise<{ action: string; applied: boolean }> {
    if (!ACTIONS.has(input.action)) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "action must be play, pause, next, previous, shuffle, repeat, volume or seek");
    }
    let path: string;
    let method: "PUT" | "POST" = "PUT";
    switch (input.action) {
      case "play": path = "/me/player/play"; break;
      case "pause": path = "/me/player/pause"; break;
      case "next": path = "/me/player/next"; method = "POST"; break;
      case "previous": path = "/me/player/previous"; method = "POST"; break;
      case "shuffle":
        if (input.shuffle === undefined) throw new ConnectorError("CONNECTOR_INVALID_INPUT", "shuffle requires shuffle=true|false");
        path = `/me/player/shuffle?state=${input.shuffle ? "true" : "false"}`;
        break;
      case "repeat":
        if (input.repeat === undefined || !REPEAT_STATES.has(input.repeat)) {
          throw new ConnectorError("CONNECTOR_INVALID_INPUT", "repeat requires repeat=off|context|track");
        }
        path = `/me/player/repeat?state=${input.repeat}`;
        break;
      case "volume": {
        const volume = input.volumePercent;
        if (typeof volume !== "number" || !Number.isInteger(volume) || volume < 0 || volume > 100) {
          throw new ConnectorError("CONNECTOR_INVALID_INPUT", "volume requires volumePercent 0-100");
        }
        path = `/me/player/volume?volume_percent=${volume}`;
        break;
      }
      case "seek": {
        const position = input.positionMs;
        if (typeof position !== "number" || !Number.isInteger(position) || position < 0 || position > 3_600_000) {
          throw new ConnectorError("CONNECTOR_INVALID_INPUT", "seek requires positionMs 0-3600000");
        }
        path = `/me/player/seek?position_ms=${position}`;
        break;
      }
    }
    await this.#write(token, method, path);
    return { action: input.action, applied: true };
  }

  async listPlaylists(token: string, options: { readonly limit?: number } = {}): Promise<SpotifyPlaylist[]> {
    const limit = Math.min(50, Math.max(1, Math.trunc(options.limit ?? 20)));
    const body = await this.#get(token, `/me/playlists?limit=${limit}`);
    const items = isRecord(body) && Array.isArray(body.items) ? body.items : [];
    return items.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") return [];
      return [playlistFrom(entry)];
    });
  }

  async createPlaylist(
    token: string,
    input: { readonly name: string; readonly description?: string; readonly isPublic?: boolean },
  ): Promise<SpotifyPlaylist> {
    const name = input.name.trim();
    if (name === "" || name.length > MAX_NAME) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "name must be 1-256 characters");
    }
    const body = await this.#write(token, "POST", "/me/playlists", {
      name,
      ...(input.description === undefined ? {} : { description: clip(input.description, MAX_DESCRIPTION) }),
      ...(input.isPublic === undefined ? {} : { public: input.isPublic }),
    });
    if (!isRecord(body) || typeof body.id !== "string" || typeof body.name !== "string") {
      throw new ConnectorError("CONNECTOR_UPSTREAM_UNAVAILABLE", "Spotify response was invalid");
    }
    return playlistFrom(body);
  }

  /** Edit playlist details and/or append items; at least one change is required. */
  async updatePlaylist(
    token: string,
    playlistId: string,
    input: {
      readonly name?: string;
      readonly description?: string;
      readonly isPublic?: boolean;
      readonly addUris?: readonly string[];
    },
  ): Promise<{ id: string; updated: boolean; added: number }> {
    if (!SPOTIFY_ID.test(playlistId)) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "playlistId must be a Spotify playlist id");
    }
    const detail: Record<string, unknown> = {};
    if (input.name !== undefined) {
      if (input.name.trim() === "" || input.name.length > MAX_NAME) {
        throw new ConnectorError("CONNECTOR_INVALID_INPUT", "name must be 1-256 characters");
      }
      detail.name = input.name.trim();
    }
    if (input.description !== undefined) detail.description = clip(input.description, MAX_DESCRIPTION);
    if (input.isPublic !== undefined) detail.public = input.isPublic;
    const uris = input.addUris;
    if (uris !== undefined) {
      if (uris.length === 0 || uris.length > 100 || uris.some((uri) => !SPOTIFY_URI.test(uri))) {
        throw new ConnectorError("CONNECTOR_INVALID_INPUT", "addUris must be 1-100 spotify:track|episode uris");
      }
    }
    if (Object.keys(detail).length === 0 && uris === undefined) {
      throw new ConnectorError("CONNECTOR_INVALID_INPUT", "name, description, isPublic or addUris is required");
    }
    if (Object.keys(detail).length > 0) {
      await this.#write(token, "PUT", `/playlists/${encodeURIComponent(playlistId)}`, detail);
    }
    if (uris !== undefined) {
      await this.#write(token, "POST", `/playlists/${encodeURIComponent(playlistId)}/items`, { uris: [...uris] });
    }
    return { id: playlistId, updated: Object.keys(detail).length > 0, added: uris?.length ?? 0 };
  }

  async #get(token: string, path: string): Promise<unknown> {
    return connectorJson(`${API}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    }, { fetch: this.#fetch, timeoutMs: this.#timeoutMs, notFound: true });
  }

  async #write(token: string, method: "PUT" | "POST", path: string, payload?: unknown): Promise<unknown> {
    return connectorWrite(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    }, { fetch: this.#fetch, timeoutMs: this.#timeoutMs });
  }
}

function artistNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    isRecord(entry) && typeof entry.name === "string" ? [clip(entry.name, 100)] : []);
}

function playlistFrom(entry: Record<string, unknown>): SpotifyPlaylist {
  return {
    id: entry.id as string,
    name: clip(entry.name as string, 200),
    owner: isRecord(entry.owner) && typeof entry.owner.display_name === "string" ? entry.owner.display_name : "",
    trackCount: isRecord(entry.tracks) && typeof entry.tracks.total === "number" ? entry.tracks.total : 0,
    public: typeof entry.public === "boolean" ? entry.public : null,
    url: isRecord(entry.external_urls) && typeof entry.external_urls.spotify === "string" ? entry.external_urls.spotify : "",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
