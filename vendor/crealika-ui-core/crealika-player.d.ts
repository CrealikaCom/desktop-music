export declare const PLAYER_TONES: readonly string[];
export declare function formatTime(seconds: number): string;

/** A track without `src` (not ready yet) has a disabled play button. Duration is in seconds. */
export interface PlayerTrack {
  id: string;
  src?: string;
  duration?: number;
  loop?: boolean;
  /** The app's own data comes back in `onShow` and `player.track`. */
  [key: string]: unknown;
}

export interface Player {
  readonly element: HTMLElement;
  readonly track: PlayerTrack | null;
  /** Puts a track into the player; null empties it. */
  show(track: PlayerTrack | null): void;
  /** Plays the track, or pauses it when it is playing. */
  toggle(track: PlayerTrack): void;
  /** Sets the colour, one of PLAYER_TONES, without onTone. */
  setTone(tone: string): void;
  setLocale(locale: string): void;
  /** Status of the current job. A live one is shown even while a track plays. */
  setStatus(label?: string, live?: boolean): void;
  /** Row of a track list: play, time, a title that opens the track, and the app's action buttons. */
  createRow(options: { track: PlayerTrack; title: string; note?: string; onOpen: () => void; actions?: HTMLElement[] }): HTMLElement;
}

export declare function createPlayer(options?: {
  locale?: string;
  tone?: string;
  onTone?: (tone: string) => void;
  onShow?: (track: PlayerTrack | null) => void;
}): Player;
