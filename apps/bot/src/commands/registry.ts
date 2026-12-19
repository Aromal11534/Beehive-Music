/**
 * Single registry for all slash commands (used by both runtime bot and deploy-commands).
 */

import { MusicManager } from '../music/MusicManager';
import { BotCommand } from '../types';
import { favorites, setMusicManager as setFavoritesMM } from './favorites/favorites';
import { help, setMusicManager as setGeneralMM, status } from './general/help';
import {
  autoplay,
  filter,
  leave,
  nowplaying,
  pause,
  previous,
  replay,
  resume,
  search,
  seek,
  setMusicManager as setControlsMM,
  skip,
  stop,
  volume,
} from './music/controls';
import { join, play, playnext, setMusicManager as setPlayMM } from './music/play';
import { playlist, setMusicManager as setPlaylistMM } from './playlist/playlist';
import {
  clear,
  history,
  jump,
  loop,
  move,
  queue,
  remove,
  removedupes,
  setMusicManager as setQueueMM,
  shuffle,
} from './queue/queue';
import { serverPlayer } from './settings/serverPlayer';

export const ALL_COMMANDS: BotCommand[] = [
  play,
  playnext,
  join,
  pause,
  resume,
  stop,
  leave,
  skip,
  previous,
  replay,
  nowplaying,
  volume,
  seek,
  search,
  autoplay,
  filter,
  queue,
  history,
  shuffle,
  loop,
  clear,
  remove,
  move,
  jump,
  removedupes,
  playlist,
  favorites,
  help,
  status,
  serverPlayer,
];

export function bindCommandsMusicManager(musicManager: MusicManager): void {
  setPlayMM(musicManager);
  setControlsMM(musicManager);
  setQueueMM(musicManager);
  setPlaylistMM(musicManager);
  setFavoritesMM(musicManager);
  setGeneralMM(musicManager);
}
