/**
 * Beehive Bot — Environment configuration
 */

import dotenv from 'dotenv';
import { readFileSync } from 'node:fs';
dotenv.config({ path: '../../.env' });

function envOrFile(value: string | undefined, filePath: string | undefined): string {
  if (filePath) {
    try {
      const fileValue = readFileSync(filePath, 'utf8').trim();
      if (fileValue) return fileValue;
    } catch {
      // Fall back to the explicit environment value for non-Docker setups.
    }
  }
  return value || '';
}

function resolveWebHost(url: string): string {
  try {
    return new URL(url).host || 'beehive.kiducode.com';
  } catch {
    return 'beehive.kiducode.com';
  }
}

const rawWebUrl = (process.env.FRONTEND_URL || 'https://beehive.kiducode.com').trim().replace(/\/+$/, '');
const webHost = resolveWebHost(rawWebUrl);

function parseClusterNodes(): Array<{
  name: string;
  label: string;
  url: string;
  auth: string;
  secure?: boolean;
  group?: string;
  agentUrl?: string;
  region: 'au' | 'in' | 'na' | 'eu' | 'local';
  country: string;
  location: string;
  dataCenter: string;
  maxPlayers: number;
  capacityWeight: number;
  isResidential?: boolean;
}> {
  const raw = (process.env.LAVALINK_NODES_JSON || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((n) => ({
          name: String(n.name),
          label: String(n.label || n.name),
          url: String(n.url),
          auth: String(n.auth || process.env.LAVALINK_PASSWORD || 'youshallnotpass'),
          secure: Boolean(n.secure),
          group: n.group ? String(n.group) : String(n.region || 'primary'),
          agentUrl: n.agentUrl ? String(n.agentUrl) : undefined,
          region: (n.region || 'local') as 'au' | 'in' | 'na' | 'eu' | 'local',
          country: String(n.country || 'XX'),
          location: String(n.location || n.label || n.name),
          dataCenter: String(n.dataCenter || 'Cluster'),
          maxPlayers: Number(n.maxPlayers || 20),
          capacityWeight: Number(n.capacityWeight || 0.85),
          isResidential: Boolean(n.isResidential),
        }));
      }
    } catch (err) {
      console.warn('[Config] Failed to parse LAVALINK_NODES_JSON, falling back to single node:', err);
    }
  }

  const host = process.env.LAVALINK_HOST || 'lavalink';
  const port = parseInt(process.env.LAVALINK_PORT || '2333', 10);
  const password = process.env.LAVALINK_PASSWORD || 'youshallnotpass';
  return [
    {
      name: 'local',
      label: 'Local Lavalink',
      url: `${host}:${port}`,
      auth: password,
      secure: false,
      group: 'primary',
      region: 'local',
      country: process.env.HOST_COUNTRY || 'IN',
      location: process.env.HOST_LOCATION || 'Local Host',
      dataCenter: process.env.HOST_DATA_CENTER || 'HomeLab',
      maxPlayers: 20,
      capacityWeight: 1.0,
    },
  ];
}

export const config = {
  // Discord
  discordToken: process.env.DISCORD_BOT_TOKEN || '',
  discordClientId: process.env.DISCORD_CLIENT_ID || '',
  discordDevGuildId: process.env.DISCORD_DEV_GUILD_ID || '',
  adminDiscordIds: (process.env.ADMIN_DISCORD_IDS || '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean),

  // Lavalink
  lavalink: {
    host: process.env.LAVALINK_HOST || 'lavalink',
    port: parseInt(process.env.LAVALINK_PORT || '2333'),
    password: process.env.LAVALINK_PASSWORD || 'youshallnotpass',
  },
  lavalinkNodes: parseClusterNodes(),
  nodeAgentToken: envOrFile(
    process.env.NODE_AGENT_TOKEN,
    process.env.NODE_AGENT_TOKEN_FILE
  ),

  // Redis
  redisUrl: process.env.REDIS_URL || 'redis://redis:6379/0',

  // API
  apiBaseUrl: process.env.API_BASE_URL || 'http://api:8001',
  internalApiToken: envOrFile(
    process.env.INTERNAL_API_TOKEN,
    process.env.INTERNAL_API_TOKEN_FILE
  ),

  // Audio Cache
  audioCacheDir: process.env.AUDIO_CACHE_DIR || '',
  audioCacheMaxFiles: parseInt(process.env.AUDIO_CACHE_MAX_FILES || '120', 10),
  audioCacheMaxBytes: parseInt(process.env.AUDIO_CACHE_MAX_BYTES || String(1536 * 1024 * 1024), 10),

  // App
  webUrl: rawWebUrl,
  webHost,
  nodeEnv: process.env.NODE_ENV || 'development',
  logLevel: process.env.LOG_LEVEL || 'debug',
};
